import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { detectModuleSystem } from "@typed-clickhouse/lib/compiler-config";
import { rewriteImportExtensions } from "@typed-clickhouse/lib/rewrite-import-extensions";
import type { GeneratorWarning } from "../errors";
import { generateModels } from "../generate";
import {
  DEFAULT_OUT_DIR,
  getModuleOptions,
  readUserOutDir,
  TCH_COMPILER_OPTIONS,
} from "./compileConfig";

/** The temporary tsconfig `tch-build` compiles with, in the project root. */
const TEMP_TSCONFIG_NAME = "tsconfig.tch-build.json";

/** The first TypeScript major version `tch-build` compiles a project with. */
const MIN_TYPESCRIPT_MAJOR = 6;

/** `tsc` ran and reported errors, which it has already printed. */
export class CompileFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompileFailedError";
  }
}

/** The project's own TypeScript is older than `tch-build` supports. */
export class UnsupportedTypeScriptError extends Error {
  constructor(readonly version: string) {
    super(
      `typed-clickhouse 0.4.0 needs TypeScript ${MIN_TYPESCRIPT_MAJOR}.0 or later, found ${version}`,
    );
    this.name = "UnsupportedTypeScriptError";
  }
}

/** A `tsc` to compile with, and the version of the TypeScript it belongs to. */
interface Compiler {
  readonly tsc: string;
  readonly version: string;
}

/**
 * Generates `<source dir>/tch.generated.ts`, then compiles the project with
 * the project's own TypeScript (6.0 or later), or with the TypeScript 7.1 that
 * ships next to this code when the project has none. The output goes to
 * `outDir`, else the `outDir` of the project's tsconfig.json, else
 * `.tch/compiled`, and `.tch/.compile-config.json` records where.
 *
 * Hands the generator's warnings to `warn` once the models are generated.
 * Prints two lines through `log` once the models are generated and the
 * compiler is chosen, before compiling: `Read model types with TypeScript
 * <version>`, the version of the TypeScript the generator reads types with,
 * then `Compiling with TypeScript <version>`, the one that compiles the
 * project. They are not always the same.
 *
 * Fails with, in the order the steps run:
 * - a {@link GeneratorError} when the models cannot be generated, before
 *   anything is compiled;
 * - an {@link UnsupportedTypeScriptError} when the project's TypeScript is
 *   older than 6.0;
 * - a {@link CompileFailedError} when `tsc` reports errors. Nothing is
 *   emitted then (`noEmitOnError`), and `tsc` has already printed them.
 *
 * The temporary tsconfig it writes is removed on every path.
 */
export function buildProject(options: {
  projectRoot: string;
  outDir: string | undefined;
  /** Prints one line on stdout. */
  log: (line: string) => void;
  /** Prints one of the generator's warnings on stderr. */
  warn: (warning: GeneratorWarning) => void;
}): void {
  const root = path.resolve(options.projectRoot);

  const { warnings } = generateModels({ projectRoot: root, check: false });
  warnings.forEach(options.warn);

  const compiler = resolveCompiler(root);
  // The generator reads the model types with its own TypeScript, whichever one
  // compiles the project. Say which, and which compiles, before `tsc` starts
  // printing.
  options.log(`Read model types with TypeScript ${modelReaderVersion()}`);
  options.log(`Compiling with TypeScript ${compiler.version}`);
  const moduleSystem = detectModuleSystem(root);
  // The argument wins (Docker builds pass one), then the tsconfig, then the
  // default. `tsc` is only told an outDir the tsconfig does not already give.
  const requestedOutDir = options.outDir || undefined;
  const userOutDir = readUserOutDir(root);
  const outDir = requestedOutDir ?? userOutDir ?? DEFAULT_OUT_DIR;
  const passOutDir = requestedOutDir !== undefined || userOutDir === undefined;

  const tempTsconfig = path.join(root, TEMP_TSCONFIG_NAME);
  try {
    fs.writeFileSync(
      tempTsconfig,
      JSON.stringify(createBuildTsconfig(moduleSystem, outDir), null, 2),
    );

    const args = [compiler.tsc, "-p", tempTsconfig, "--rootDir", "."];
    if (passOutDir) args.push("--outDir", outDir);
    const result = spawnSync(process.execPath, args, {
      stdio: "inherit",
      cwd: root,
      // TypeScript 7 is a Go program, and Go takes its working directory from
      // $PWD when that names the directory it runs in. `cwd` does not update
      // it, so a shell that reached the project through a symlink (macOS's
      // /var/folders, a linked checkout) would hand `tsc` the symlinked path
      // for `--rootDir .` and the real one for every file: TS6059.
      env: { ...process.env, PWD: root },
    });
    if (result.error !== undefined) {
      throw new Error(
        `Could not run TypeScript ${compiler.version}: ${result.error.message}`,
      );
    }
    if (result.status !== 0) {
      throw new CompileFailedError(
        `TypeScript ${compiler.version} reported errors (${
          result.status === null ?
            `stopped by ${result.signal}`
          : `exit code ${result.status}`
        })`,
      );
    }

    // Node's ES modules need the extension on a relative import.
    if (moduleSystem === "esm") {
      rewriteImportExtensions(path.resolve(root, outDir));
    }

    // Tells the CLI where the compiled project is without it repeating this
    // logic.
    const internalDir = path.join(root, ".tch");
    fs.mkdirSync(internalDir, { recursive: true });
    fs.writeFileSync(
      path.join(internalDir, ".compile-config.json"),
      JSON.stringify({ outDir }, null, 2),
    );
  } finally {
    fs.rmSync(tempTsconfig, { force: true });
  }
}

/**
 * The `tsc` of the TypeScript installed for the project; when it has none, the
 * one this package depends on. The project's must be 6.0 or later.
 */
function resolveCompiler(projectRoot: string): Compiler {
  const manifest = findProjectTypeScript(projectRoot) ?? findOwnTypeScript();
  if (manifest === undefined) {
    throw new Error(
      "Could not find a TypeScript to compile with: neither the project nor typed-clickhouse has one installed.",
    );
  }
  const major = Number.parseInt(manifest.version.split(".")[0], 10);
  if (major < MIN_TYPESCRIPT_MAJOR) {
    throw new UnsupportedTypeScriptError(manifest.version);
  }
  return {
    tsc: path.join(path.dirname(manifest.file), manifest.tsc),
    version: manifest.version,
  };
}

/**
 * The version of the TypeScript the generator reads model types with
 * (`typescript/sync`): the one this package depends on.
 */
function modelReaderVersion(): string {
  const manifest = JSON.parse(
    fs.readFileSync(require.resolve("typescript/package.json"), "utf8"),
  ) as { version: string };
  return manifest.version;
}

/** A `typescript` package: its package.json, version and `tsc` entry. */
interface TypeScriptPackage {
  readonly file: string;
  readonly version: string;
  readonly tsc: string;
}

/**
 * The `typescript` in the nearest `node_modules` at or above `projectRoot`,
 * the way Node looks a package up, or `undefined`. It walks the directories
 * itself rather than calling `require.resolve` with `paths`: that also falls
 * back to `NODE_PATH`, which pnpm points at its private hoisting directory, so
 * a project with no TypeScript would be handed whichever one a dependency of
 * a dependency pulled in.
 */
function findProjectTypeScript(
  projectRoot: string,
): TypeScriptPackage | undefined {
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const file = path.join(dir, "node_modules", "typescript", "package.json");
    if (fs.existsSync(file)) return readTypeScriptPackage(file);
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** The `typescript` this package depends on, or `undefined`. */
function findOwnTypeScript(): TypeScriptPackage | undefined {
  try {
    return readTypeScriptPackage(require.resolve("typescript/package.json"));
  } catch {
    return undefined;
  }
}

function readTypeScriptPackage(file: string): TypeScriptPackage {
  // Real path: a package manager links node_modules/typescript to its store,
  // and `tsc` loads its own files relative to where it really is.
  const real = fs.realpathSync(file);
  const manifest = JSON.parse(fs.readFileSync(real, "utf8")) as {
    version: string;
    bin?: string | Record<string, string>;
  };
  const bin =
    typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.tsc;
  return { file: real, version: manifest.version, tsc: bin ?? "./bin/tsc" };
}

/**
 * The tsconfig `tch-build` compiles with: the project's own, plus what
 * typed-clickhouse needs and `noEmitOnError`, so a build and a dev run emit
 * under the same conditions.
 */
function createBuildTsconfig(
  moduleSystem: ReturnType<typeof detectModuleSystem>,
  outDir: string,
): object {
  return {
    extends: "./tsconfig.json",
    compilerOptions: {
      ...TCH_COMPILER_OPTIONS,
      ...getModuleOptions(moduleSystem),
      // Skip type checking of declaration files to avoid dual-package conflicts
      skipLibCheck: true,
      skipDefaultLibCheck: true,
      // Additional settings to handle module resolution conflicts
      allowSyntheticDefaultImports: true,
      // Block emission on errors so build and dev behave consistently
      noEmitOnError: true,
      // Enable incremental compilation for faster rebuilds
      incremental: true,
      tsBuildInfoFile: path.join(outDir, ".tsbuildinfo"),
    },
  };
}

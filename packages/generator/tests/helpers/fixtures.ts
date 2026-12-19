import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { API, ModuleKind, ScriptTarget } from "typescript/sync";

/** lib's source entry, which `@typed-clickhouse/core` maps to in fixtures. */
export const LIB_ENTRY = path.resolve(
  __dirname,
  "../../../lib/src/browserCompatible.ts",
);

/** lib's package directory, which {@link linkLibrary} links into a fixture. */
const LIB_DIR = path.dirname(path.dirname(LIB_ENTRY));

/**
 * Compiler options that give a fixture compiled with tsc Node's types: lib's
 * source, which `@typed-clickhouse/core` maps to, needs them.
 */
export const NODE_TYPES = {
  typeRoots: [path.resolve(__dirname, "../../node_modules/@types")],
  types: ["node"],
};

/**
 * A fixture's tsconfig.json: strict CommonJS, `@typed-clickhouse/core`
 * mapped to lib's source through `paths` (no `baseUrl`: TypeScript 7 removed
 * it).
 */
export function tsconfig(
  compilerOptions: Record<string, unknown> = {},
  rest: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "CommonJS",
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      paths: { "@typed-clickhouse/core": [LIB_ENTRY] },
      ...compilerOptions,
    },
    ...rest,
  });
}

/**
 * Writes `files` (paths relative to a fresh temporary directory), runs `fn`
 * on the directory and removes it afterwards, whether `fn` returns or throws.
 */
export function withTempDir<R>(
  files: Readonly<Record<string, string>>,
  fn: (root: string) => R,
): R {
  // realpath: on macOS the temp directory sits behind a symlink, and the
  // compiler reports files by their real path.
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "tch-generate-")),
  );
  try {
    writeFiles(root, files);
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Links lib into the project at `root` as `@typed-clickhouse/core`. Its
 * compiled code is never loaded by a compile, so the project only needs lib's
 * declarations (`pnpm --filter @typed-clickhouse/lib build`).
 */
export function linkLibrary(root: string): void {
  const scope = path.join(root, "node_modules/@typed-clickhouse");
  fs.mkdirSync(scope, { recursive: true });
  fs.symlinkSync(LIB_DIR, path.join(scope, "core"), "dir");
}

/** Writes `files`, paths relative to `root`, creating directories. */
export function writeFiles(
  root: string,
  files: Readonly<Record<string, string>>,
): void {
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents, "utf8");
  }
}

/**
 * What a generated file gets for `@typed-clickhouse/core` at run time: lib's
 * built CommonJS `serverless` entry, `dist/serverless.js`. Core re-exports
 * that entry and tsup builds both the same way, so this has core's exports
 * (all but core's own `configureClickHouse`), none of the lib exports core
 * leaves out, and the same `module.exports` shape: every export is a getter,
 * and one getter function (esbuild's `__copyProps`) serves all of them. A
 * generated file that read an export on every check would pay that getter on
 * every row, as it does in a project, and the benchmark would show it. A
 * getter written here would not: V8 optimises a lone getter away.
 *
 * It is loaded with `require`, as a project's `tsc` output loads core: an
 * `import` would hand over a copy of the exports made by the loader.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const CORE_AT_RUNTIME: object = require("@typed-clickhouse/lib/serverless");

/**
 * The `models` object a generated file exports, evaluated: the file
 * transpiled to CommonJS by TypeScript 7 and run. Its only runtime import is
 * `@typed-clickhouse/core`, which is `core`: by default
 * {@link CORE_AT_RUNTIME}, lib's built `serverless` entry. Any other module
 * it required would fail.
 */
export function loadModels(
  source: string,
  core: object = CORE_AT_RUNTIME,
): Record<string, any> {
  const api = new API({ cwd: os.tmpdir() });
  try {
    const { outputText } = api.transpileModule(source, {
      compilerOptions: {
        module: ModuleKind.CommonJS,
        target: ScriptTarget.ES2022,
      },
      fileName: "tch.generated.ts",
    });
    const module = { exports: {} as Record<string, any> };
    const requireCore = (id: string): object => {
      if (id === "@typed-clickhouse/core") return core;
      throw new Error(`the generated file required ${id} at runtime`);
    };
    new Function("exports", "require", "module", outputText)(
      module.exports,
      requireCore,
      module,
    );
    return module.exports.models;
  } finally {
    api.close();
  }
}

/**
 * The TypeScript versions {@link installTypeScript} installed from the npm
 * registry, each mapped to its package directory, until
 * {@link removeInstalledTypeScripts}.
 */
export const installed = new Map<string, string>();

/**
 * Installs `typescript@<version>` from the npm registry into a fresh
 * temporary directory and records it in {@link installed}. Throws when npm
 * fails, for instance with no network.
 */
export function installTypeScript(version: string): void {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "tch-build-ts-"));
  fs.writeFileSync(path.join(prefix, "package.json"), "{}");
  const result = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      prefix,
      `typescript@${version}`,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--loglevel=error",
    ],
    { encoding: "utf8", timeout: 240000 },
  );
  if (result.status !== 0) {
    fs.rmSync(prefix, { recursive: true, force: true });
    throw new Error(
      `npm install typescript@${version} failed: ${result.stderr || result.error}`,
    );
  }
  installed.set(version, path.join(prefix, "node_modules/typescript"));
}

/**
 * Whether the run is a CI one: `CI` is set, to anything but empty, `false` or
 * `0` (GitHub Actions sets `CI=true`).
 */
const inCi = (): boolean => {
  const ci = process.env.CI;
  return ci !== undefined && ci !== "" && ci !== "false" && ci !== "0";
};

/**
 * What {@link installOrSkip} takes of a mocha context: `this` in a hook.
 * `skip` throws in mocha, which ends the hook.
 */
export interface Skippable {
  skip(): unknown;
}

/**
 * Installs each of `versions` with `install`, for a `before` hook that needs
 * them. When an install fails, the hook fails in CI, where a missing proof
 * must not pass as a pending test: the error is rethrown. Elsewhere it
 * prints the error's first line on stderr and skips the hook's tests, as a
 * developer without a network would want.
 */
export function installOrSkip(
  context: Skippable,
  versions: readonly string[],
  install: (version: string) => void = installTypeScript,
): void {
  try {
    for (const version of versions) install(version);
  } catch (e) {
    if (inCi()) throw e;
    process.stderr.write(
      `skipping the tests that need TypeScript ${versions.join(", ")}: ${(e as Error).message.split("\n")[0]}\n`,
    );
    context.skip();
  }
}

/** Removes every TypeScript {@link installTypeScript} installed. */
export function removeInstalledTypeScripts(): void {
  for (const typescriptDir of installed.values()) {
    fs.rmSync(path.dirname(path.dirname(typescriptDir)), {
      recursive: true,
      force: true,
    });
  }
  installed.clear();
}

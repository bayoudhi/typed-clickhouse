import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { API, ModuleKind, ScriptTarget } from "typescript/sync";
import { INTERNAL_CHECKS } from "../../../lib/src/validation/internalChecks";

/** lib's source entry, which `@typed-clickhouse/core` maps to in fixtures. */
export const LIB_ENTRY = path.resolve(
  __dirname,
  "../../../lib/src/browserCompatible.ts",
);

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
 * What a generated file takes from `@typed-clickhouse/core` at run time: the
 * internal checks its row checks call, from lib's source.
 */
const CORE_AT_RUNTIME = { generatedChecks: INTERNAL_CHECKS };

/**
 * The `models` object a generated file exports, evaluated: the file
 * transpiled to CommonJS by TypeScript 7 and run. Its only runtime import is
 * `generatedChecks` from core, which gets lib's internal checks; any other
 * module it required would fail.
 */
export function loadModels(source: string): Record<string, any> {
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
    const requireCore = (id: string): typeof CORE_AT_RUNTIME => {
      if (id === "@typed-clickhouse/core") return CORE_AT_RUNTIME;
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

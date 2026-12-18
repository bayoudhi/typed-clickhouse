import {
  DEFAULT_OUT_DIR as LIB_DEFAULT_OUT_DIR,
  readUserOutDir as readUserOutDirOrNull,
  type ModuleSystem,
} from "@typed-clickhouse/lib/compiler-config";

/**
 * What `tch-build` compiles a project with, on top of the project's own
 * tsconfig.json. Only what typed-clickhouse needs is set, so a project's own
 * choices win everywhere else.
 */
export const TCH_COMPILER_OPTIONS = {
  experimentalDecorators: true,
  esModuleInterop: true,
  // Disable strict module syntax checking to avoid dual-package type conflicts
  // This prevents errors where the same type imported with different resolution
  // modes (CJS vs ESM) is treated as incompatible
  verbatimModuleSyntax: false,
} as const;

/**
 * Where compiled code goes when neither the command line nor the project's
 * tsconfig.json names an `outDir`: `.tch/compiled`.
 *
 * This is lib's own constant, not a copy: tch-runner looks for the compiled
 * project in the same place `tch-build` writes it, so both read one value.
 */
export const DEFAULT_OUT_DIR: string = LIB_DEFAULT_OUT_DIR;

/**
 * The `outDir` in the project's tsconfig.json, or `undefined` when it has no
 * tsconfig.json, cannot read it, or sets none.
 *
 * lib's `getOutDir` reads it the same way at runtime, to find the compiled
 * project, so this asks lib's reader rather than parsing the file again.
 */
export function readUserOutDir(projectRoot: string): string | undefined {
  return readUserOutDirOrNull(projectRoot) ?? undefined;
}

/**
 * The `module` and `moduleResolution` compiler options for a project's module
 * system.
 *
 * CommonJS uses `bundler` resolution: `node10` (what `Node` meant) is removed
 * in TypeScript 7.1, and `bundler` compiles on 6.0 and 7.1 alike without
 * `ignoreDeprecations`.
 */
export function getModuleOptions(system: ModuleSystem): {
  module: string;
  moduleResolution: string;
} {
  if (system === "esm") {
    return {
      module: "ES2022",
      moduleResolution: "bundler",
    };
  }
  return {
    module: "CommonJS",
    moduleResolution: "bundler",
  };
}

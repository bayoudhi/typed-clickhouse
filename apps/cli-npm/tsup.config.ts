import { defineConfig } from "tsup";

/**
 * Three programs, each one self-contained CommonJS file in dist/:
 *
 * - `index`: the `typed-clickhouse` wrapper that starts the platform binary;
 * - `tch-generate` and `tch-build`: the generator's bins
 *   (packages/generator), which the binary runs with `TCH_NODE`. They bundle
 *   the generator and lib's code it needs, and require `typescript` (7.1, a
 *   dependency of this package) at run time.
 *
 * CommonJS, not ESM: each bin starts itself with `require.main === module`.
 * The bins are entries, not imports of an entry, so that check is true for
 * the file being run.
 */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    "tch-generate": "../../packages/generator/src/bin/tch-generate.ts",
    "tch-build": "../../packages/generator/src/bin/tch-build.ts",
  },
  format: ["cjs"],
  target: "node20",
  outDir: "dist",
  splitting: false,
  clean: true,
  noExternal: ["@typed-clickhouse/generator", "@typed-clickhouse/lib"],
  external: ["typescript"],
  esbuildOptions(options) {
    // lib's readUserOutDir evaluates tsconfig.json, which is JSON with
    // comments, with a direct eval. It reads none of the surrounding
    // bundle's names, so esbuild renaming them cannot change it.
    options.logOverride = { ...options.logOverride, "direct-eval": "silent" };
  },
});

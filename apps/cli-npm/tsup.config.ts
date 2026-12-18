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
 * Each program checks the Node.js version first. A bin requires the rest of
 * its code with `require()` once the version passes, and esbuild bundles a
 * module reached that way so that it runs, and requires `typescript`, only
 * when that `require()` does.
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

import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/browserCompatible.ts",
    "src/serverless.ts",
    "src/tch-runner.ts",
    "src/dmv2/index.ts",
    "src/testing/index.ts",
    // The generator (packages/generator) imports getSourceDir and
    // detectModuleSystem from here: it imports only fs and path.
    "src/compiler-config.ts",
    // The generator (packages/generator) imports toInsertableNode,
    // compactColumns and NUMERIC_TYPE_BOUNDS from here, apart from the
    // library's index, which loads the ClickHouse client.
    "src/generator-runtime.ts",
    // tch-build (packages/generator) imports rewriteImportExtensions from
    // here, apart from commons.ts, which loads the ClickHouse client.
    "src/rewrite-import-extensions.ts",
  ],
  format: ["cjs", "esm"],
  dts: true, // Generate declaration file (.d.ts)
  outDir: "dist",
  splitting: false,
  sourcemap: true,
  clean: true,
});

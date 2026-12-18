import { expect } from "chai";
import {
  DEFAULT_OUT_DIR,
  getModuleOptions,
  readUserOutDir,
  TCH_COMPILER_OPTIONS,
} from "../src/build/compileConfig";
import { withTempDir } from "./helpers/fixtures";

describe("compileConfig", function () {
  it("compiles CommonJS with bundler resolution, which TypeScript 6.0 and 7.1 both accept", function () {
    expect(getModuleOptions("cjs")).to.deep.equal({
      module: "CommonJS",
      moduleResolution: "bundler",
    });
  });

  it("compiles ESM as ES2022 with bundler resolution", function () {
    expect(getModuleOptions("esm")).to.deep.equal({
      module: "ES2022",
      moduleResolution: "bundler",
    });
  });

  it("sets only what typed-clickhouse needs on top of the project's options", function () {
    expect(TCH_COMPILER_OPTIONS).to.deep.equal({
      experimentalDecorators: true,
      esModuleInterop: true,
      verbatimModuleSyntax: false,
    });
  });

  it("puts compiled code in .tch/compiled unless told otherwise", function () {
    expect(DEFAULT_OUT_DIR).to.equal(".tch/compiled");
  });

  describe("readUserOutDir", function () {
    it("reads outDir from a tsconfig.json with comments and a BOM", function () {
      const tsconfig = `\uFEFF{
  // compiled output
  "compilerOptions": { "outDir": "build", /* trailing */ },
}`;
      withTempDir({ "tsconfig.json": tsconfig }, (root) => {
        expect(readUserOutDir(root)).to.equal("build");
      });
    });

    it("is undefined when the tsconfig.json sets no outDir", function () {
      withTempDir(
        { "tsconfig.json": JSON.stringify({ compilerOptions: {} }) },
        (root) => {
          expect(readUserOutDir(root)).to.equal(undefined);
        },
      );
    });

    it("is undefined when there is no tsconfig.json, or it cannot be read", function () {
      withTempDir({}, (root) => {
        expect(readUserOutDir(root)).to.equal(undefined);
      });
      withTempDir({ "tsconfig.json": "{ not json" }, (root) => {
        expect(readUserOutDir(root)).to.equal(undefined);
      });
    });
  });
});

import { expect } from "chai";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { unsupportedNodeMessage } from "../src/bin/nodeVersion";
import { withTempDir } from "./helpers/fixtures";

const GENERATOR_DIR = path.resolve(__dirname, "..");

const refused = (version: string): string =>
  `typed-clickhouse needs Node.js 20.19 or later (or 22.12 or later), found ${version}`;

/**
 * A script for `--require` that makes Node report `version` and fails any
 * require of `typescript`: a bin that loads TypeScript before it checks the
 * version crashes on it.
 */
const OLD_NODE_PRELOAD = (version: string): string => `
Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });
const Module = require("node:module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "typescript" || request.startsWith("typescript/")) {
    throw new Error("required " + request);
  }
  return resolve.call(this, request, ...rest);
};
`;

describe("the Node.js version", function () {
  it("is refused where Node cannot require an ES module unflagged", function () {
    for (const version of [
      "18.20.4",
      "20.16.0",
      "20.18.2",
      "21.7.3",
      "22.11.0",
    ]) {
      expect(unsupportedNodeMessage(version), version).to.equal(
        refused(version),
      );
    }
  });

  it("is accepted from 20.19 on Node 20, and from 22.12 on", function () {
    for (const version of [
      "20.19.0",
      "20.20.1",
      "22.12.0",
      "23.0.0",
      "24.11.1",
    ]) {
      expect(unsupportedNodeMessage(version), version).to.equal(undefined);
    }
  });

  for (const bin of ["tch-generate", "tch-build"]) {
    it(`${bin} refuses an older Node before it loads TypeScript, and exits 2`, function () {
      this.timeout(60000);
      withTempDir({ "old-node.cjs": OLD_NODE_PRELOAD("20.18.2") }, (root) => {
        const result = spawnSync(
          path.join(GENERATOR_DIR, "node_modules/.bin/tsx"),
          [path.join(GENERATOR_DIR, `src/bin/${bin}.ts`)],
          {
            cwd: root,
            encoding: "utf8",
            env: {
              ...process.env,
              TSX_TSCONFIG_PATH: path.join(GENERATOR_DIR, "tsconfig.json"),
              NODE_OPTIONS: `--require ${path.join(root, "old-node.cjs")}`,
            },
          },
        );
        expect(result.stderr).to.equal(`${refused("20.18.2")}\n`);
        expect(result.stdout).to.equal("");
        expect(result.status).to.equal(2);
        expect(fs.existsSync(path.join(root, "app"))).to.equal(false);
      });
    });
  }
});

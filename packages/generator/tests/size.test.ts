import { expect } from "chai";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateModels } from "../src/generate";
import { tsconfig, withTempDir } from "./helpers/fixtures";

const FIXTURE = path.join(__dirname, "fixtures/size-project");

const read = (relativePath: string): string =>
  fs.readFileSync(path.join(FIXTURE, relativePath), "utf8");

describe("the size of the generated file", function () {
  // The fixture holds a wide row and a narrow one, and the file 0.4.0 wrote
  // for them. Writing each table's row check and compact columns into the
  // file must not make it bigger than that.
  it("is no bigger than the file 0.4.0 wrote for the size fixture", function () {
    const baseline = Buffer.byteLength(read("tch.generated.0.4.0.ts"));

    const size = withTempDir(
      {
        // The fixture's own tsconfig maps core by a path relative to itself.
        "tsconfig.json": tsconfig({}, { include: ["app"] }),
        "app/rows.ts": read("app/rows.ts"),
        "app/tables.ts": read("app/tables.ts"),
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        return Buffer.byteLength(
          fs.readFileSync(path.join(root, "app/tch.generated.ts"), "utf8"),
        );
      },
    );

    expect(
      size,
      `the generated file is ${size} bytes, 0.4.0's was ${baseline}`,
    ).to.be.at.most(baseline);
  });
});

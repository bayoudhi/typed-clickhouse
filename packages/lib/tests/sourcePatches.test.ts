import { strict as assert } from "assert";
import { readFileSync } from "fs";
import { join } from "path";

// Relative to the package: `pnpm test` runs mocha in packages/lib. Not
// `__dirname`: on Node 22+ mocha tries `import()` on a `.ts` spec first, and
// a spec that only imports Node built-ins then loads as an ES module, which
// has no `__dirname`.
const src = (f: string) => readFileSync(join(process.cwd(), "src", f), "utf-8");

describe("source-level patches", () => {
  it("does not shell out to determine its own version", () => {
    const r = src("tch-runner.ts");
    assert.ok(!r.includes("tch --version"));
    assert.ok(!r.includes("execSync"));
  });
});

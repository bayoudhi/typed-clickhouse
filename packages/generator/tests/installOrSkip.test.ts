import { expect } from "chai";
import { installOrSkip } from "./helpers/fixtures";

describe("installOrSkip", function () {
  const savedCi = process.env.CI;
  const savedWrite = process.stderr.write;
  let written: string;

  beforeEach(function () {
    written = "";
    process.stderr.write = ((text: string) => {
      written += text;
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(function () {
    process.stderr.write = savedWrite;
    if (savedCi === undefined) delete process.env.CI;
    else process.env.CI = savedCi;
  });

  /** A mocha context that counts the calls to `skip`. */
  function fakeContext() {
    const skips: number[] = [];
    return { skips, skip: () => skips.push(1) };
  }

  const failingInstall = (version: string): void => {
    throw new Error(
      `npm install typescript@${version} failed: ENOTFOUND\nmore`,
    );
  };

  it("rethrows the install error when CI is set, and does not skip", function () {
    process.env.CI = "true";
    const context = fakeContext();

    expect(() => installOrSkip(context, ["6.0.3"], failingInstall)).to.throw(
      "npm install typescript@6.0.3 failed: ENOTFOUND",
    );

    expect(context.skips).to.deep.equal([]);
  });

  it("skips, naming the versions and the first line of the error, when CI is unset", function () {
    delete process.env.CI;
    const context = fakeContext();

    installOrSkip(context, ["6.0.3", "5.9.3"], failingInstall);

    expect(context.skips).to.deep.equal([1]);
    expect(written).to.equal(
      "skipping the tests that need TypeScript 6.0.3, 5.9.3: npm install typescript@6.0.3 failed: ENOTFOUND\n",
    );
  });

  it("skips when CI is empty or false, as a developer's shell may set it", function () {
    for (const value of ["", "false", "0"]) {
      process.env.CI = value;
      const context = fakeContext();

      installOrSkip(context, ["6.0.3"], failingInstall);

      expect(context.skips, `CI=${value}`).to.deep.equal([1]);
    }
  });

  it("installs every version and neither skips nor throws when they install", function () {
    process.env.CI = "true";
    const context = fakeContext();
    const installed: string[] = [];

    installOrSkip(context, ["6.0.3", "5.9.3"], (v) => installed.push(v));

    expect(installed).to.deep.equal(["6.0.3", "5.9.3"]);
    expect(context.skips).to.deep.equal([]);
    expect(written).to.equal("");
  });
});

import { expect } from "chai";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main } from "../src/bin/tch-build-main";
import {
  LIB_ENTRY,
  NODE_TYPES,
  tsconfig,
  withTempDir,
} from "./helpers/fixtures";

const GENERATOR_DIR = path.resolve(__dirname, "..");
const LIB_DIR = path.dirname(path.dirname(LIB_ENTRY));
/** The temporary tsconfig `tch-build` compiles with, written in the project. */
const TEMP_TSCONFIG = "tsconfig.tch-build.json";
/** What a project on a TypeScript older than 6.0 is told, exactly. */
const tooOld = (version: string): string =>
  `typed-clickhouse 0.4.0 needs TypeScript 6.0 or later, found ${version}\n`;

/**
 * What a successful `tch-build` prints, and all it prints: the TypeScript the
 * model types were read with, always 7.1, then the one that compiles the
 * project, whose version matches `compiler` (a regular expression). The golden
 * gate and the hoisting regression check both lines.
 */
const built = (compiler: string): RegExp =>
  new RegExp(
    `^Read model types with TypeScript 7\\.1\\.\\d+\nCompiling with TypeScript ${compiler}\n$`,
  );
/** {@link built} when the project compiles with the bundled TypeScript 7.1. */
const BUILT_WITH_TS7 = built("7\\.1\\.\\d+");

const ROWS = `export interface EventRow {
  id: string;
  amount: number;
}
`;

const table = (
  config: string,
): string => `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { EventRow } from "./rows";

export const events = new OlapTable<EventRow>(
  "events",
  ${config},
  models.events,
);
`;

/**
 * A project with one table. `@typed-clickhouse/core` is lib's package, linked
 * in by {@link linkLibrary}; its compiled code is never loaded here, so the
 * build only needs lib's declarations (`pnpm --filter @typed-clickhouse/lib
 * build`).
 */
const PROJECT = {
  "package.json": JSON.stringify({ name: "fixture", private: true }),
  "tsconfig.json": tsconfig({ ...NODE_TYPES, paths: {} }, { include: ["app"] }),
  "app/rows.ts": ROWS,
  "app/tables.ts": table(`{ orderByFields: ["id"] }`),
  "app/index.ts": `export * from "./tables";\n`,
};

/** Links lib into the project as `@typed-clickhouse/core`. */
function linkLibrary(root: string): void {
  const scope = path.join(root, "node_modules/@typed-clickhouse");
  fs.mkdirSync(scope, { recursive: true });
  fs.symlinkSync(LIB_DIR, path.join(scope, "core"), "dir");
}

/** Gives the project the TypeScript installed in `typescriptDir`. */
function linkTypeScript(root: string, typescriptDir: string): void {
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.symlinkSync(
    typescriptDir,
    path.join(root, "node_modules/typescript"),
    "dir",
  );
}

/**
 * `tch-build [args]` run as a program in `root`: tsx runs the bin from
 * source. tsx reads the tsconfig of the directory it runs in, so the
 * generator's own is named.
 */
function tchBuild(
  root: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
) {
  const result = spawnSync(
    path.join(GENERATOR_DIR, "node_modules/.bin/tsx"),
    [path.join(GENERATOR_DIR, "src/bin/tch-build.ts"), ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: path.join(GENERATOR_DIR, "tsconfig.json"),
        ...env,
      },
    },
  );
  if (result.error) throw result.error;
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** The compiler version `tsc` recorded in the incremental build info. */
function compilerVersion(root: string, outDir: string): string {
  const info = fs.readFileSync(path.join(root, outDir, ".tsbuildinfo"), "utf8");
  return JSON.parse(info).version;
}

const readJson = (file: string): any =>
  JSON.parse(fs.readFileSync(file, "utf8"));

/**
 * One directory per TypeScript version, installed once for the whole run
 * from the npm registry. `undefined` until {@link installTypeScript}.
 */
const installed = new Map<string, string>();

function installTypeScript(version: string): void {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "tch-build-ts-"));
  fs.writeFileSync(path.join(prefix, "package.json"), "{}");
  const result = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      prefix,
      `typescript@${version}`,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--loglevel=error",
    ],
    { encoding: "utf8", timeout: 240000 },
  );
  if (result.status !== 0) {
    fs.rmSync(prefix, { recursive: true, force: true });
    throw new Error(
      `npm install typescript@${version} failed: ${result.stderr || result.error}`,
    );
  }
  installed.set(version, path.join(prefix, "node_modules/typescript"));
}

describe("tch-build", function () {
  // Compiles with TypeScript 7.1, the generator's own: no project TypeScript.
  describe("without a TypeScript of its own in the project", function () {
    it("compiles with the bundled TypeScript 7.1 into .tch/compiled", function () {
      this.timeout(180000);
      withTempDir(PROJECT, (root) => {
        linkLibrary(root);

        const result = tchBuild(root);

        expect(result.code, result.stdout + result.stderr).to.equal(0);
        expect(fs.existsSync(path.join(root, "app/tch.generated.ts"))).to.equal(
          true,
        );
        expect(
          fs.existsSync(path.join(root, ".tch/compiled/app/index.js")),
        ).to.equal(true);
        expect(compilerVersion(root, ".tch/compiled")).to.match(/^7\.1\./);
        expect(result.stdout).to.match(BUILT_WITH_TS7);
        expect(
          readJson(path.join(root, ".tch/.compile-config.json")),
        ).to.deep.equal({ outDir: ".tch/compiled" });
        expect(fs.existsSync(path.join(root, TEMP_TSCONFIG))).to.equal(false);
      });
    });

    it("prints a column order warning on stderr and builds as it would without it", function () {
      this.timeout(180000);
      const rows = `import { Key } from "@typed-clickhouse/core";
export interface Base { id: Key<string>; amount: Key<number>; x: number }
export type EventRow = Omit<Base, "x">;
`;
      withTempDir({ ...PROJECT, "app/rows.ts": rows }, (root) => {
        linkLibrary(root);

        const result = tchBuild(root);

        expect(result.code, result.stdout + result.stderr).to.equal(0);
        expect(result.stdout).to.match(BUILT_WITH_TS7);
        expect(result.stderr).to.match(
          /^app\/tables\.ts:\d+: warning: models\["events"\]: the order of its Key columns .*MIGRATION\.md#column-order\n$/,
        );
        expect(
          fs.existsSync(path.join(root, ".tch/compiled/app/index.js")),
        ).to.equal(true);
      });
    });

    it("takes the output directory from the argument, over the tsconfig's", function () {
      this.timeout(180000);
      withTempDir(
        {
          ...PROJECT,
          "tsconfig.json": tsconfig(
            { ...NODE_TYPES, paths: {}, outDir: "build" },
            { include: ["app"] },
          ),
        },
        (root) => {
          linkLibrary(root);

          const result = tchBuild(root, ["out"]);

          expect(result.code, result.stdout + result.stderr).to.equal(0);
          expect(fs.existsSync(path.join(root, "out/app/index.js"))).to.equal(
            true,
          );
          expect(fs.existsSync(path.join(root, "build"))).to.equal(false);
          expect(
            readJson(path.join(root, ".tch/.compile-config.json")),
          ).to.deep.equal({ outDir: "out" });
        },
      );
    });

    it("uses the outDir of the project's tsconfig when there is no argument", function () {
      this.timeout(180000);
      withTempDir(
        {
          ...PROJECT,
          "tsconfig.json": tsconfig(
            { ...NODE_TYPES, paths: {}, outDir: "build" },
            { include: ["app"] },
          ),
        },
        (root) => {
          linkLibrary(root);

          const result = tchBuild(root);

          expect(result.code, result.stdout + result.stderr).to.equal(0);
          expect(fs.existsSync(path.join(root, "build/app/index.js"))).to.equal(
            true,
          );
          expect(
            readJson(path.join(root, ".tch/.compile-config.json")),
          ).to.deep.equal({ outDir: "build" });
        },
      );
    });

    it("adds .js to the relative imports of an ES module project", function () {
      this.timeout(180000);
      withTempDir(
        {
          ...PROJECT,
          "package.json": JSON.stringify({ name: "fixture", type: "module" }),
        },
        (root) => {
          linkLibrary(root);

          const result = tchBuild(root);

          expect(result.code, result.stdout + result.stderr).to.equal(0);
          const index = fs.readFileSync(
            path.join(root, ".tch/compiled/app/index.js"),
            "utf8",
          );
          expect(index).to.include('from "./tables.js"');
        },
      );
    });

    it("compiles a project reached through a symlink, whatever $PWD says", function () {
      this.timeout(180000);
      // A shell that cd'ed through a symlink exports the symlinked path as
      // $PWD, and TypeScript 7 (a Go program) takes its working directory from
      // it, so `--rootDir .` must not be resolved against that path.
      withTempDir(PROJECT, (root) => {
        linkLibrary(root);
        const link = `${root}-link`;
        fs.symlinkSync(root, link, "dir");
        try {
          const result = tchBuild(link, [], { PWD: link });

          expect(result.code, result.stdout + result.stderr).to.equal(0);
          expect(
            fs.existsSync(path.join(root, ".tch/compiled/app/index.js")),
          ).to.equal(true);
        } finally {
          fs.unlinkSync(link);
        }
      });
    });

    it("does not take a TypeScript from NODE_PATH for the project's own", function () {
      this.timeout(180000);
      // pnpm points NODE_PATH at its private hoisting directory, which holds
      // whatever TypeScript a dependency pulled in.
      withTempDir(
        {
          ...PROJECT,
          "elsewhere/typescript/package.json": JSON.stringify({
            name: "typescript",
            version: "5.0.0",
          }),
        },
        (root) => {
          linkLibrary(root);

          const result = tchBuild(root, [], {
            NODE_PATH: path.join(root, "elsewhere"),
          });

          expect(result.code, result.stdout + result.stderr).to.equal(0);
          expect(compilerVersion(root, ".tch/compiled")).to.match(/^7\.1\./);
        },
      );
    });

    it("exits 1 on a type error, printing it, and removes its temporary tsconfig", function () {
      this.timeout(180000);
      withTempDir(
        {
          ...PROJECT,
          "app/tables.ts": table(`{ orderByFields: ["nope"] }`),
        },
        (root) => {
          linkLibrary(root);

          const result = tchBuild(root);

          expect(result.code).to.equal(1);
          expect(result.stdout).to.match(/app\/tables\.ts.*TS2322/);
          expect(result.stderr).to.match(
            /^tch-build: TypeScript 7\.1\.\d+ reported errors/,
          );
          expect(fs.existsSync(path.join(root, TEMP_TSCONFIG))).to.equal(false);
          // noEmitOnError: nothing is emitted, and nothing claims it was.
          expect(fs.existsSync(path.join(root, ".tch/compiled/app"))).to.equal(
            false,
          );
          expect(
            fs.existsSync(path.join(root, ".tch/.compile-config.json")),
          ).to.equal(false);
        },
      );
    });

    it("exits 2 on a GeneratorError, before any compile, printing <file>:<line>: <message>", function () {
      this.timeout(180000);
      const tables = table(`{ orderByFields: ["id"] }`).replace(
        "models.events",
        "models.audit",
      );
      const line = tables.split("\n").findIndex((l) => l.includes("new ")) + 1;
      withTempDir({ ...PROJECT, "app/tables.ts": tables }, (root) => {
        linkLibrary(root);

        const result = tchBuild(root);

        expect(result.code).to.equal(2);
        expect(result.stdout).to.equal("");
        expect(result.stderr).to.equal(
          `app/tables.ts:${line}: OlapTable "events" was given models["audit"]. Pass models["events"].\n`,
        );
        expect(fs.existsSync(path.join(root, TEMP_TSCONFIG))).to.equal(false);
        expect(fs.existsSync(path.join(root, ".tch"))).to.equal(false);
      });
    });
  });

  describe("with the project's own TypeScript", function () {
    let offline = false;
    before(function () {
      this.timeout(600000);
      try {
        installTypeScript("6.0.3");
        installTypeScript("5.9.3");
      } catch (e) {
        offline = true;
        process.stderr.write(
          `tch-build: skipping the project-TypeScript tests, the npm registry cannot be reached (${(e as Error).message.split("\n")[0]})\n`,
        );
      }
      if (offline) this.skip();
    });

    after(function () {
      for (const typescriptDir of installed.values()) {
        fs.rmSync(path.dirname(path.dirname(typescriptDir)), {
          recursive: true,
          force: true,
        });
      }
      installed.clear();
    });

    it("compiles with TypeScript 6.0 into .tch/compiled and records the outDir", function () {
      this.timeout(180000);
      withTempDir(PROJECT, (root) => {
        linkLibrary(root);
        linkTypeScript(root, installed.get("6.0.3")!);

        const result = tchBuild(root);

        expect(result.code, result.stdout + result.stderr).to.equal(0);
        expect(
          fs.existsSync(path.join(root, ".tch/compiled/app/index.js")),
        ).to.equal(true);
        expect(compilerVersion(root, ".tch/compiled")).to.equal("6.0.3");
        // The model types are read with the generator's TypeScript 7, even
        // though the project compiles with its own 6.0.
        expect(result.stdout).to.match(built("6\\.0\\.3"));
        expect(
          readJson(path.join(root, ".tch/.compile-config.json")),
        ).to.deep.equal({ outDir: ".tch/compiled" });
        expect(fs.existsSync(path.join(root, TEMP_TSCONFIG))).to.equal(false);
      });
    });

    it("exits 2 with the exact message for a TypeScript older than 6.0", function () {
      this.timeout(180000);
      withTempDir(PROJECT, (root) => {
        linkLibrary(root);
        linkTypeScript(root, installed.get("5.9.3")!);

        const result = tchBuild(root);

        expect(result.code).to.equal(2);
        expect(result.stdout).to.equal("");
        expect(result.stderr).to.equal(tooOld("5.9.3"));
        expect(fs.existsSync(path.join(root, TEMP_TSCONFIG))).to.equal(false);
        expect(fs.existsSync(path.join(root, ".tch/compiled"))).to.equal(false);
      });
    });

    it("exits 1 on a type error under TypeScript 6.0, and removes its temporary tsconfig", function () {
      this.timeout(180000);
      withTempDir(
        {
          ...PROJECT,
          "app/tables.ts": table(`{ orderByFields: ["nope"] }`),
        },
        (root) => {
          linkLibrary(root);
          linkTypeScript(root, installed.get("6.0.3")!);

          const result = tchBuild(root);

          expect(result.code).to.equal(1);
          expect(result.stdout).to.match(/app\/tables\.ts.*TS2322/);
          expect(fs.existsSync(path.join(root, TEMP_TSCONFIG))).to.equal(false);
        },
      );
    });
  });
});

describe("tch-build arguments", function () {
  /** `main`'s exit code and what it printed, for arguments it refuses. */
  function run(args: readonly string[]) {
    let stdout = "";
    let stderr = "";
    const code = main(args, process.cwd(), {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    });
    return { code, stdout, stderr };
  }

  it("prints its usage for --help and exits 0", function () {
    const result = run(["--help"]);
    expect(result.code).to.equal(0);
    expect(result.stdout).to.include("Usage: tch-build [outDir]");
  });

  it("exits 2 on an option or a second output directory", function () {
    for (const args of [["--watch"], ["out", "more"]]) {
      const result = run(args);
      expect(result.code).to.equal(2);
      expect(result.stdout).to.equal("");
      expect(result.stderr).to.include("Usage: tch-build [outDir]");
    }
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

const pkg = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "package.json"), "utf-8"),
);

test("is published under the @typed-clickhouse scope", () => {
  assert.equal(pkg.name, "@typed-clickhouse/cli");
});

test("exposes the typed-clickhouse bin and the generator's two", () => {
  assert.deepEqual(pkg.bin, {
    "typed-clickhouse": "dist/index.js",
    "tch-generate": "dist/tch-generate.js",
    "tch-build": "dist/tch-build.js",
  });
});

test("depends on TypeScript 7.1 for the generator and the bundled compile", () => {
  assert.equal(pkg.dependencies.typescript, "^7.1.2");
  assert.equal(pkg.devDependencies.typescript, undefined);
  // typescript@7 is an ES module, which the CommonJS bundles require():
  // Node does that unflagged from 20.19 on 20, and from 22.12.
  assert.equal(pkg.engines.node, "^20.19.0 || >=22.12.0");
});

// A script for --require that makes Node report 20.18.2, and fails any
// require of typescript: a program that loads TypeScript before it checks the
// version crashes on it.
const OLD_NODE_PRELOAD = `
Object.defineProperty(process.versions, "node", { value: "20.18.2" });
const Module = require("node:module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "typescript" || request.startsWith("typescript/")) {
    throw new Error("required " + request);
  }
  return resolve.call(this, request, ...rest);
};
`;

for (const program of ["index", "tch-generate", "tch-build"]) {
  test(`dist/${program}.js refuses an older Node before it loads anything, and exits 2`, () => {
    const file = join(import.meta.dirname, "..", "dist", `${program}.js`);
    assert.ok(existsSync(file), `${file} is missing: run pnpm build first`);
    const dir = mkdtempSync(join(tmpdir(), "tch-old-node-"));
    try {
      writeFileSync(join(dir, "old-node.cjs"), OLD_NODE_PRELOAD);
      const result = spawnSync(
        process.execPath,
        ["--require", join(dir, "old-node.cjs"), file, "--help"],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(
        result.stderr,
        "typed-clickhouse needs Node.js 20.19 or later (or 22.12 or later), found 20.18.2\n",
      );
      assert.equal(result.stdout, "");
      assert.equal(result.status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("hands the binary the node and the two programs it runs", () => {
  const src = readFileSync(join(import.meta.dirname, "index.ts"), "utf-8");
  assert.ok(src.includes("TCH_NODE: process.execPath"));
  assert.ok(
    src.includes('TCH_GENERATE_BIN: path.join(__dirname, "tch-generate.js")'),
  );
  assert.ok(
    src.includes('TCH_BUILD_BIN: path.join(__dirname, "tch-build.js")'),
  );
});

test("bundles tch-generate and tch-build next to the wrapper", () => {
  const config = readFileSync(
    join(import.meta.dirname, "..", "tsup.config.ts"),
    "utf-8",
  );
  assert.ok(config.includes('index: "src/index.ts"'));
  assert.ok(config.includes('"tch-generate": '));
  assert.ok(config.includes('"tch-build": '));
  assert.ok(config.includes('external: ["typescript"]'));
  assert.ok(
    config.includes(
      'noExternal: ["@typed-clickhouse/generator", "@typed-clickhouse/lib"]',
    ),
  );
});

// The platform packages are injected by release-cli.sh at publish time rather
// than committed here: they do not exist on the registry until a release
// publishes them, and a committed dependency on a nonexistent package makes
// `pnpm install --frozen-lockfile` unsatisfiable in CI.
const releaseScript = readFileSync(
  join(import.meta.dirname, "..", "scripts", "release-cli.sh"),
  "utf-8",
);

test("does not commit platform packages into the manifest", () => {
  assert.equal(pkg.optionalDependencies, undefined);
});

test("release-cli.sh declares exactly the three live platform packages", () => {
  const declared = [
    ...releaseScript.matchAll(/"(@typed-clickhouse\/cli-[a-z0-9-]+)"/g),
  ].map((m) => m[1]);
  assert.deepEqual(declared.sort(), [
    "@typed-clickhouse/cli-darwin-arm64",
    "@typed-clickhouse/cli-linux-arm64",
    "@typed-clickhouse/cli-linux-x64",
  ]);
});

test("does not reference the dead darwin-x64 package", () => {
  assert.ok(!releaseScript.includes("@typed-clickhouse/cli-darwin-x64"));
});

test("resolves the binary from the @typed-clickhouse scope", () => {
  const src = readFileSync(join(import.meta.dirname, "index.ts"), "utf-8");
  assert.ok(
    src.includes("@typed-clickhouse/cli-${os}-${arch}/bin/typed-clickhouse"),
  );
  assert.ok(!src.includes("@514labs/moose-cli-"));
});

test("keeps the template in the @typed-clickhouse scope", () => {
  const tmpl = readFileSync(
    join(import.meta.dirname, "..", "package.json.tmpl"),
    "utf-8",
  );
  assert.ok(tmpl.includes('"@typed-clickhouse/${node_pkg}"'));
  assert.ok(!tmpl.includes("@514labs"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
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
  assert.equal(pkg.engines.node, ">=20.16");
});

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

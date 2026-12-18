// NOTE: plain `require` on purpose, not `import`. Node >=22's native
// TypeScript support runs `.ts` mocha specs through a dynamic `import()`
// first; with no top-level `import`/`export` syntax in this file Node's
// module-format sniffing resolves it as CommonJS (so `__dirname` etc. are
// defined), and the same file still works via ts-node's CJS require hook
// on older Node runtimes.
const { strict: assert } = require("assert");
const { readFileSync, existsSync } = require("fs");
const { join } = require("path");

const root = join(__dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
const libPkg = JSON.parse(
  readFileSync(join(root, "..", "lib", "package.json"), "utf-8"),
);

describe("packaging", () => {
  it("has no @514labs dependency of any kind", () => {
    const all = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    };
    const offenders = Object.keys(all).filter((d) => d.startsWith("@514labs/"));
    assert.deepEqual(offenders, []);
  });

  it("does not load the TypeScript compiler from the main entry", () => {
    for (const file of ["index.js", "index.mjs"]) {
      const source = readFileSync(join(root, "dist", file), "utf-8");
      assert.doesNotMatch(source, /require\("typescript"\)|from "typescript"/);
    }
  });

  // The generated metadata replaces the compiler plugin: validators are built
  // at run time, so neither the compiler nor typia is needed to use core.
  it("depends on none of typescript, typia and ts-patch", () => {
    for (const field of ["dependencies", "peerDependencies"]) {
      const declared = Object.keys(pkg[field] ?? {});
      assert.deepEqual(
        declared.filter((d) => ["typescript", "typia", "ts-patch"].includes(d)),
        [],
        `${field} lists a package core must not need`,
      );
    }
  });

  // `typescript` stays a devDependency on purpose: tsup emits core's
  // declarations with it and ts-node runs these tests with it. Without the
  // entry pnpm resolves both against the generator's TypeScript 7, which has
  // neither a classic API nor a ts-node that can use it.
  it("builds with neither typia nor ts-patch", () => {
    const declared = Object.keys(pkg.devDependencies ?? {});
    assert.deepEqual(
      declared.filter((d) => ["typia", "ts-patch"].includes(d)),
      [],
    );
  });

  it("does not load typia from the main entry", () => {
    for (const file of ["index.js", "index.mjs"]) {
      const source = readFileSync(join(root, "dist", file), "utf-8");
      // A failed doesNotMatch would print the whole bundle: say which file.
      assert.ok(
        !/(?:require\(|from )"typia[^"]*"/.test(source),
        `dist/${file} loads typia`,
      );
    }
  });

  it("declares no typia import in its published types", () => {
    for (const file of ["index.d.ts", "index.d.mts"]) {
      const source = readFileSync(join(root, "dist", file), "utf-8");
      assert.ok(
        !/["']typia(\/[^"']*)?["']/.test(source),
        `dist/${file} imports typia`,
      );
    }
  });

  it("is published as @typed-clickhouse/core", () => {
    assert.equal(pkg.name, "@typed-clickhouse/core");
  });

  it("links the workspace library under the new scope", () => {
    assert.equal(pkg.devDependencies["@typed-clickhouse/lib"], "workspace:*");
  });

  it("ships the tch-prefixed bins", () => {
    assert.deepEqual(Object.keys(pkg.bin).sort(), ["tch-runner"]);
  });

  it("has no @bayoudhi dependency of any kind", () => {
    const all = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    };
    assert.deepEqual(
      Object.keys(all).filter((d) => d.startsWith("@bayoudhi/")),
      [],
    );
  });

  it("keeps the workspace library private", () => {
    assert.equal(libPkg.name, "@typed-clickhouse/lib");
    assert.equal(libPkg.private, true);
  });

  // The workspace library is inlined into this bundle, so any native
  // dependency it declares would end up as a top-level require() that
  // crashes in Lambda. `stubNativeModules` used to paper over exactly that;
  // it was retired once these dependencies were dropped, and this assertion
  // is what stops them coming back.
  it("the inlined workspace library declares no native dependency", () => {
    const native = [
      "@514labs/kafka-javascript",
      "@kafkajs/confluent-schema-registry",
      "@temporalio/activity",
      "@temporalio/client",
      "@temporalio/common",
      "@temporalio/worker",
      "@temporalio/workflow",
      "redis",
    ];
    const declared = Object.keys({
      ...libPkg.dependencies,
      ...libPkg.peerDependencies,
    });
    assert.deepEqual(
      native.filter((d) => declared.includes(d)),
      [],
    );
  });

  it("starts at the 0.1.0 baseline", () => {
    assert.equal(pkg.version, "0.1.0");
  });
});

describe("build config", () => {
  const cfg = readFileSync(join(root, "tsup.config.ts"), "utf-8");

  it("no longer reads upstream compiled output", () => {
    assert.ok(!cfg.includes("node_modules/@514labs/moose-lib/dist"));
  });

  it("no longer hand-rolls type declarations", () => {
    assert.ok(!cfg.includes("copyUpstreamTypes"));
  });

  it("inlines the workspace library", () => {
    // The library entry and tch-runner each inline it, alongside one more
    // package that must be bundled or dropped.
    assert.ok(cfg.includes('noExternal: ["@typed-clickhouse/lib",'));
  });

  it("no longer works around the typescript import or lists typia", () => {
    assert.ok(!cfg.includes("dropUnusedTypescriptImport"));
    assert.ok(!cfg.includes("typia"));
  });

  it("no longer stubs native modules", () => {
    assert.ok(!cfg.includes("stubNativeModules"));
  });

  it("injects the version for tch-runner print-version", () => {
    assert.ok(cfg.includes("__TCH_VERSION__"));
  });
});

# Read core's format checks once (0.4.1-rc.2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a generated file reads `generatedChecks` from core once, when it loads, and its checks call core's format checks through a constant of its own.

**Architecture:** the generator writes `const $tchChecks = generatedChecks;` after the file's imports and calls `$tchChecks.<name>(…)`. The tests and the benchmark load generated files with core's exports as getters, as bundlers define them.

**Tech Stack:** TypeScript (generator run with tsx), mocha and chai, TypeScript 7.1 `typescript/sync` in the tests.

**Spec:** `docs/superpowers/specs/2026-12-19-read-generated-checks-once-design.md`

## Global Constraints

- **Public repository.** No client or project name in code, tests, docs, commits or PRs. The project that measures the release is "the reference project".
- **No dynamic code** in lib, core or a generated file. Tests may use `new Function`, as `loadModels` already does.
- **Same verdicts.** Only how a format check is reached changes; every check's verdict stays the same.
- **Deterministic.** The same project gives a byte-identical file.
- **No bigger.** `size.test.ts` keeps passing: the file is at most 0.4.0's size.
- **The constant's name** is `$tchChecks`, exported once from `checks.ts` and used by `emit.ts`.

## Review Focus

- A row type named `$tchChecks`: imported under an alias, as `generatedChecks` is (Task 1 test).
- A file whose checks call no format check: no import of `generatedChecks` and no constant (the existing test, extended).
- ESM output (`esm: true`): the constant is plain `const`, valid in both module kinds; the existing ESM tests cover the file compiling.
- A file rc.1 wrote, loaded by rc.2's core: still works, since core keeps exporting `generatedChecks` (no change in lib).

---

### Task 1: Read core's format checks once

**Files:**
- Modify: `packages/generator/tests/helpers/fixtures.ts` (`CORE_AT_RUNTIME`, `loadModels`)
- Modify: `packages/generator/src/checks.ts` (the format call; export the constant's name)
- Modify: `packages/generator/src/emit.ts` (`RESERVED_NAMES`; write the constant after the imports)
- Test: `packages/generator/tests/emit.test.ts`, `packages/generator/tests/checks.test.ts`

**Interfaces:**
- Produces: `export const CHECKS_CONSTANT = "$tchChecks"` in `checks.ts`; `loadModels(source: string, core: object = CORE_AT_RUNTIME)` in the fixtures.

- [ ] **Step 1: Load generated files with core's exports as getters**

In `fixtures.ts`, `CORE_AT_RUNTIME` is core's built CommonJS package, `require("@typed-clickhouse/core")`, with core as a dev dependency of the generator and a CI step that builds core before the generator's tests. (Ruled during execution: a getter written in the fixture, and lib's `serverless` entry, showed no cost; built core did.) `loadModels` takes the core as a second parameter, defaulting to `CORE_AT_RUNTIME`.

Run: `pnpm --filter @typed-clickhouse/lib build && pnpm --filter @typed-clickhouse/generator test`
Expected: all pass (the getter changes no verdict).

- [ ] **Step 2: Benchmark before the change**

Run: `cd packages/generator && pnpm exec tsx scripts/bench-validate.ts` three times.
Expected: one line per row type; keep the output for the PR.

- [ ] **Step 3: Commit**

```bash
git add packages/generator/tests/helpers/fixtures.ts
git commit -m "test(generator): load generated files with lib's built package as core, as a project does"
```

- [ ] **Step 4: Write the failing tests** in `emit.test.ts`

- `it("reads generatedChecks from core once, when the file loads")`: emit a table whose `id` column has an `isFormatUuid` tag (the validation of the existing "imports generatedChecks…" test). Load it with a core whose `generatedChecks` getter counts its reads. Call `t.is({ id: UUID })` three times. Expect `true` each time and `reads` to equal `1`.
- `it("aliases a row type named like the checks' constant: $tchChecks")`: as the existing `generatedChecks` alias test; expect `import type { $tchChecks as $tchChecks_2 } from "./a";`.

- [ ] **Step 5: Run them to see them fail**

Run: `cd packages/generator && pnpm exec mocha --timeout 60000 --import=tsx tests/emit.test.ts`
Expected: the read-count test fails with `expected 3 to equal 1`; the alias test fails on the missing alias.

- [ ] **Step 6: Implement**

- `checks.ts`: `export const CHECKS_CONSTANT = "$tchChecks";`, and the format call becomes `` `${CHECKS_CONSTANT}.${tag.name}(${value})` ``.
- `emit.ts`: add `"$tchChecks"` to `RESERVED_NAMES` (sorted, as the set is). After the type imports, when `checks.usesGeneratedChecks`, push `"", "const $tchChecks = generatedChecks;"` before `export const models` (one blank line between the imports and the constant, as between the imports and `models` today).
- Update the docs comments that name the call (`emitGeneratedFile`'s, `usesGeneratedChecks`').

- [ ] **Step 7: Update the tests that pin the file's text**

`emit.test.ts` (the expected file text and the import test), `checks.test.ts` (the expected helper text; `load` hands the helpers `INTERNAL_CHECKS` as `$tchChecks`).

- [ ] **Step 8: Run the generator's tests**

Run: `pnpm --filter @typed-clickhouse/lib build && pnpm --filter @typed-clickhouse/generator test`
Expected: all pass, `size.test.ts` included.

- [ ] **Step 9: Benchmark after the change**

Run: `cd packages/generator && pnpm exec tsx scripts/bench-validate.ts` three times.
Expected: the generated check faster than in Step 2 for the row types with format checks.

- [ ] **Step 10: Commit**

```bash
git add packages/generator/src/checks.ts packages/generator/src/emit.ts packages/generator/tests/emit.test.ts packages/generator/tests/checks.test.ts
git commit -m "perf(generator): read core's format checks once, when the generated file loads"
```

### Task 2: Check the release and open the PR

- [ ] **Step 1: The rest of the suite**

Run: `pnpm --filter @typed-clickhouse/lib test`; `pnpm build`; `PROJECT_TS=6.0.3 bash packages/core/tests/golden.test.sh`; `PROJECT_TS=7.1.2 bash packages/core/tests/golden.test.sh`; `cargo build && cargo test && cargo clippy --all-targets -- -D warnings` (no Rust changes, run as AGENTS.md asks).
Expected: all pass; the golden gate prints its pass line for both compilers.

- [ ] **Step 2: Commit the spec and plan**

```bash
git add docs/superpowers/specs/2026-12-19-read-generated-checks-once-design.md docs/superpowers/plans/2026-12-19-read-generated-checks-once.md
git commit -m "docs: spec and plan for reading core's format checks once"
```

- [ ] **Step 3: Push and open the PR**

Title: `perf(generator): read core's format checks once per generated file (0.4.1-rc.2)`. Body: why (the getter on every format check), the change, the benchmark before and after (Steps 2 and 9), the reference project's numbers from the spec, and what is left (the `v0.4.1-rc.2` tag after the merge, on the maintainer's OK). Scan the title, body and commits for client names before sending.

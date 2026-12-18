# Generated row checks (0.4.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** valid rows are checked by plain code that the generator writes into `tch.generated.ts`, while the columns are written compactly. The result validates faster than 0.3.2's typia code and is no bigger than 0.4.0's file.

**Architecture:**
- The generator turns each table's validation tree into helper functions (`is`, and `insertIs` when inserting differs) and writes them into the generated file next to the tree.
- Core runs the generated check first. It compiles the tree into closures only when a row fails and errors must be reported, once per table.
- Columns are written without fields that hold their defaults. Core expands them back when the entry enters the library.

**Tech Stack:** TypeScript (lib and core built with tsup, generator run with tsx), mocha and chai, TypeScript 7.1 `typescript/sync` (generator), Rust (CLI), pnpm and turbo.

**Spec:** `docs/superpowers/specs/2026-12-18-generated-row-checks-design.md`

## Global Constraints

- **Public repository.** No client or project name may appear in code, tests, docs, commits or PRs. The project that measures the release is "the reference project".
- **No dynamic code.** No `eval`, no `new Function` and no code built at runtime in lib, core or a generated file. Tests may use them: the existing `loadModels` does.
- **Same verdicts.** The generated checks give the same verdict as `compileValidators(tree).is` on every input. Error output (`validate`, `assert`, `TypeGuardError`) does not change.
- **Deterministic.** The same project gives a byte-identical file: sorted keys, helpers numbered in emission order, `\n` line endings.
- **Compiles everywhere.** The generated file compiles with TypeScript 6.0 and 7.1 under `strict`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noImplicitOverride` and `exactOptionalPropertyTypes`, in CommonJS and nodenext, and under `target: ES2019` with `lib: ["es2019"]`. No `@ts-ignore`. No bigint literals (`10n`).
- **0.4.0 files keep working** on 0.4.1 core: no `is`, no `insertIs`, full columns.
- **Column defaults**, the only fields left out:

  | Field | Default |
  | --- | --- |
  | `unique`, `primary_key` | `false` |
  | `default`, `materialized`, `alias`, `ttl`, `codec`, `comment` | `null` |
  | `annotations` | `[]` |

  `name`, `data_type` and `required` are always written.
- **Expansion order.** Expanded columns have the 0.4.0 generator's key order, which is `toColumns`' order (`typeConvert.ts:1150`): `name, data_type, primary_key, required, unique, default, materialized, alias, ttl, codec, annotations, comment`.
- **Node** `>=20`. Commits are Conventional Commits. Work on branch `perf/generated-row-checks`. PRs merge with a merge commit, and releases get an annotated tag on that merge commit.

## Review Focus

1. **Property names that need bracket access or are special:** `__proto__`, `constructor`, `class`, `a-b`, `q'uote`, `"0"`, and a name holding U+2028. The generated read must read the same property as the closures' `input[name]`. Pinned in Task 4's differential test.
2. **Column text that breaks a single-quoted literal:** a comment or default holding `'`, `"`, `\`, a newline or U+2028. It must round-trip through the file unchanged. Pinned in Task 4.
3. **Name collisions:** an expression tag whose source names `input` or a local such as `$0`, and an exported row type named `generatedChecks` or `$tch0`. The first must fail with the entry's key; the second must be aliased. Pinned in Tasks 3 and 4.
4. **Checks that are always true:** an `any` property, a union that holds `any`, a table with no properties. They must emit no unused local, so the file still compiles under `noUnusedLocals`. Pinned in Task 5's compile fixture.
5. **The insert rule touches only the root:** a nested object with a property named like a DEFAULT column stays required in `insertIs`, as in `toInsertableNode`. Pinned in Task 4's differential test.

---

### Task 1: Compact columns in lib

**Files:**
- Create: `packages/lib/src/dataModels/compactColumns.ts`
- Modify: `packages/lib/src/dmv2/generated.ts` (column types), `packages/lib/src/dmv2/typedBase.ts:54-56`, `packages/lib/src/dmv2/sdk/olapTable.ts:787-790`, `packages/lib/src/dmv2/sdk/materializedView.ts:277`
- Test: `packages/lib/tests/compact-columns.test.ts`

**Interfaces:**
- Produces, from `compactColumns.ts`:
  - `type CompactColumn = Pick<Column, "name" | "data_type" | "required"> & Partial<Omit<Column, "name" | "data_type" | "required">>`
  - `const COLUMN_DEFAULTS` (the table above, `as const`)
  - `function compactColumns(columns: readonly Column[]): CompactColumn[]`
  - `function expandColumns(columns: readonly CompactColumn[]): Column[]`
- Produces: `GeneratedTable<T>.columns` and `GeneratedView<T>.columns` become `readonly CompactColumn[]`. A full `Column` is assignable to it, so 0.4.0 files still type-check.

- [ ] **Step 1: Write the failing tests** in `compact-columns.test.ts`:
  - `compactColumns` drops each default-valued field. A column with every default keeps exactly `{ name, data_type, required }`. A column with `default: "now()"`, `codec: "ZSTD(1)"`, `primary_key: true` and `annotations: [["LowCardinality", true]]` keeps those four.
  - `expandColumns(compactColumns(c))` equals `c`, checked as `JSON.stringify(...) ===` so key order counts. Use one column of every kind `toColumns` builds in this repo's tests: plain, nullable, keyed, default, materialized, alias, ttl, codec, comment, annotations, and a Nested `data_type` with its own columns.
  - `expandColumns(full)` equals `full` the same way.
  - Expanded columns don't share an `annotations` array with each other.
  - An `OlapTable` built with compact columns has `columnArray` deep-equal to the full columns. Its insert validator treats a compact DEFAULT column as optional and drops a compact ALIAS column.
- [ ] **Step 2: Run** `cd packages/lib && pnpm exec tsup --no-dts && pnpm exec mocha --timeout 15000 -r './ts-node-register-for-mocha.mjs' tests/compact-columns.test.ts`. Expected: FAIL, cannot find module `compactColumns`.
- [ ] **Step 3: Implement** `compactColumns.ts`. `expandColumns` builds each column as an object literal in the expansion order above, with `?? COLUMN_DEFAULTS.x` for each field and a fresh `[]` for missing `annotations`. It does not recurse into `data_type`: the Nested columns inside it are written in full. Wire it in:
  - `TypedBase` sets `this.columnArray = expandColumns(generated.columns)`.
  - `OlapTable` passes `this.columnArray`, not `generated.columns`, to `toInsertableNode`.
  - `MaterializedView` passes `expandColumns(generated.columns)` to `forMaterializedViewTarget`.
  - Change the two `columns` types in `generated.ts`.
- [ ] **Step 4: Run** the step-2 command, then `pnpm --filter @typed-clickhouse/lib test`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(lib): expand compact generated columns where an entry enters the library"`

### Task 2: Lazy validators and generated checks in lib

**Files:**
- Create: `packages/lib/src/validation/lazy.ts`, `packages/lib/src/generator-runtime.ts`
- Modify:
  - `packages/lib/src/validation/internalChecks.ts`: export the numeric bounds;
  - `packages/lib/src/validation/insertable.ts`: make it generic;
  - `packages/lib/src/dmv2/generated.ts`: `is?` and `insertIs?`;
  - `packages/lib/src/dmv2/typedBase.ts:64` and `packages/lib/src/dmv2/sdk/olapTable.ts:788-790`;
  - `packages/lib/src/browserCompatible.ts` and `packages/lib/src/serverless.ts`: export `generatedChecks`;
  - `packages/lib/tsup.config.ts` and `packages/lib/package.json` exports: the new `./generator-runtime` entry;
  - `packages/core/tests/golden/exports.json`.
- Test: `packages/lib/tests/validation-lazy.test.ts`, plus the existing `validation-compile.test.ts` and `internal-checks.test.ts`.

**Interfaces:**
- Produces:
  - `function lazyValidators<T>(is: ((input: unknown) => boolean) | undefined, tree: ValidationNode, compile?: (node: ValidationNode) => Required<TypiaValidators<T>>): Required<TypiaValidators<T>>`, with `compile` defaulting to `compileValidators`.
  - `GeneratedTable<T>` gains `readonly is?: (input: unknown) => boolean` and `readonly insertIs?: (input: unknown) => boolean`.
  - `export const generatedChecks: Readonly<Record<InternalCheckName, (input: unknown) => boolean>>`, the same object as `INTERNAL_CHECKS`. It is exported from lib's `browserCompatible.ts` and `serverless.ts`, and so from core.
  - `export const NUMERIC_TYPE_BOUNDS: Readonly<Record<"isTypeFloat" | "isTypeInt32" | "isTypeInt64" | "isTypeUint32" | "isTypeUint64", { readonly min: number; readonly max: number; readonly integer: boolean }>>` from `internalChecks.ts`. The five `isType*` checks are rewritten to read it, with unchanged behaviour.
  - `function toInsertableNode<E = ExpressionCheck>(node: ValidationNode<E>, columns: readonly Column[]): ValidationNode<E>`, the same logic, now generic.
  - `@typed-clickhouse/lib/generator-runtime`, a dist entry that re-exports `toInsertableNode`, `compactColumns`, `NUMERIC_TYPE_BOUNDS` and the `InternalCheckName` type. Add the tsup comment the other generator entries carry.

- [ ] **Step 1: Write the failing tests** in `validation-lazy.test.ts`. `compile` is a counting wrapper around `compileValidators`.
  - **Construction compiles nothing:** after `lazyValidators(is, tree, compile)`, the count is 0.
  - **A passing generated check compiles nothing:** `validate(row)` deep-equals `{ success: true, data: row }`, `assert(row) === row`, and the count is still 0.
  - **The first failure compiles once:** `validate(bad)` deep-equals `compileValidators(tree).validate(bad)`. A second failure, then an `assert(bad)` that throws a `TypeGuardError` equal to the closures' error, leave the count at 1.
  - **No `is` (a 0.4.0 entry):** construction compiles nothing. `is(row)` compiles once, and all three results equal the closures'.
  - **Tables:** an `OlapTable` built from an entry whose tree names an unknown internal check (`{ kind: "internal", name: "isNope" }`) constructs without throwing. Its first failing `validateRecord` throws `Unknown internal check "isNope"`.
  - **Insert validation:** a table whose entry has `is` and no `insertIs` uses `is` for inserts. One with both uses `insertIs`. Read the private `insertValidators` through a cast.
  - **Bounds:** each `isType*` check equals the comparison built from `NUMERIC_TYPE_BOUNDS`, on `[0, -0, 1.5, -1, 2**31, 2**31 - 1, -(2**31), 2**53, 2**64, NaN, Infinity, -Infinity]`.
- [ ] **Step 2: Run** the lib mocha command on `tests/validation-lazy.test.ts`. Expected: FAIL, missing `lazy`.
- [ ] **Step 3: Implement.**
  - `lazyValidators` keeps a `compiled` slot that starts `undefined`.
    - `is`: the generated check when given; otherwise `compiled().is`.
    - `validate`: on `true` from the generated check, returns `{ success: true, data: input }`; otherwise returns `compiled().validate(input)`.
    - `assert`: on `true`, returns `input`; otherwise returns `compiled().assert(input)`.
  - `TypedBase` sets `this.validators = lazyValidators<T>(generated.is, generated.validation)`.
  - `OlapTable` sets `this.insertValidators = lazyValidators<Insertable<T>>(generated.insertIs ?? generated.is, toInsertableNode(generated.validation, this.columnArray))`.
  - Export `generatedChecks`, add the `generator-runtime` entry, and add `generatedChecks` to `exports.json` in sorted position.
- [ ] **Step 4: Run** `pnpm --filter @typed-clickhouse/lib test`, then `pnpm --filter @typed-clickhouse/lib build && pnpm --filter @typed-clickhouse/core build && pnpm --filter @typed-clickhouse/core test`. Expected: all PASS, and the exports test sees `generatedChecks`.
- [ ] **Step 5: Commit:** `git commit -m "perf(lib): run the generated row check first and compile the tree only when a row fails"`

### Task 3: The check writer in the generator

**Files:**
- Create: `packages/generator/src/checks.ts`, `packages/generator/tests/fixtures/size-project/` (`tsconfig.json`, `app/rows.ts`, `app/tables.ts`), `packages/generator/tests/fixtures/size-project/tch.generated.0.4.0.ts`
- Modify: `packages/generator/src/emit.ts` (move the token rename out of `checkFunction` into `renameInput`)
- Test: `packages/generator/tests/checks.test.ts`

**Interfaces:**
- Consumes: `NUMERIC_TYPE_BOUNDS` and `InternalCheckName` from `@typed-clickhouse/lib/generator-runtime` (Task 2).
- Produces:
  - `function renameInput(source: string, name: string): string`, in `emit.ts`. It is the token rename `checkFunction` makes today, with the same `UnsafeExpression` rules. It also refuses a source that reads an identifier equal to `name`, or matching `/^\$\d+$/`. `checkFunction(source)` becomes ``(input: any) => (${renameInput(source, "input")})`` or `() => (...)`, with output identical to today's.
  - `class CheckWriter`:
    - `rootHelper(node: ValidationNode<ExpressionSource>): string` returns the name of the helper that checks `node`.
    - `declarations(): string[]` returns every helper written so far, as top-level `function` declarations, in creation order.
    - `usesGeneratedChecks: boolean` says whether any helper calls `generatedChecks`.
  - Helpers are named `$tch<N>`, numbered from 0 across one writer. A helper's locals are `$0`, `$1`, and so on.

Code shape, as decided (`input` is the helper's parameter; `v` is an identifier, never a member expression):

| Node | Code |
| --- | --- |
| `string`, `number`, `bigint`, `boolean` | `typeof v === "<kind>"`, then each tag `&& …` |
| internal format tag | `generatedChecks.<name>(v)` |
| internal `isType*` tag | from `NUMERIC_TYPE_BOUNDS`: `Math.floor(v) === v && ` if `integer`, then `<String(min)> <= v && v <= <String(max)>` |
| expression tag | `(<renameInput(source, v)>)` |
| `literal` | `v === <JSON literal>`. For a bigint: `typeof v === "bigint" && v.toString() === "<digits>"` |
| `date` / `null` / `undefined` / `any` | `v instanceof Date` / `v === null` / `v === undefined` / always true |
| `union` | `(<m1> \|\| <m2> …)`. Empty: `false`. Always true if any member is |
| `object` | its own helper, called as `$tchN(v)` |
| `array` | `Array.isArray(v) && <tags> && v.every($tchE)`, where `$tchE` is the element's helper |
| `tuple` | its own helper |

- **Object helper:**
  - It starts with `if (typeof input !== "object" || input === null) return false;`. When every property is optional or accepts `undefined` (the closures' `rejectsArrays`), the condition also includes `|| Array.isArray(input)`.
  - For each property in tree order, it reads `const $k = input<access>;` with typia's `accessExpression` rules. A required property gets `if (!(<check $k>)) return false;`. An optional one gets `if ($k !== undefined && !(<check $k>)) return false;`.
  - A property whose check is always true emits nothing, not even the read.
  - With an index signature, a loop follows:
    - `for (const $k of Object.keys(input))`;
    - skip declared names with a `===` chain;
    - read `const $v = input[$k]`;
    - skip `undefined`;
    - check the value.
  - It ends with `return true;`.
- **Tuple helper:** checks `Array.isArray`, then the exact length when there is no rest, then each element read into a local. It ends with `return input.slice(N).every($tchR);` with a rest, or `return true;` without one.

- [ ] **Step 1: Capture the 0.4.0 baseline before touching the emitter.**
  - Write the size fixture, `rows.ts` with two row interfaces:
    - a wide row of 70 fields: 40 strings (10 with `tags.Format<"date-time">`, 2 with `tags.Format<"uuid">`), 15 numbers with `tags.Type<"int32" | "uint32" | "float">`, 8 optional fields, a `Date`, 4 booleans;
    - a 20-field row with 6 string-literal unions and 2 nullable fields.
  - `tables.ts` declares one `OlapTable` for each row.
  - Run `generateModels` on it with today's emitter, and save the output as `tch.generated.0.4.0.ts`.
- [ ] **Step 2: Write the failing tests** in `checks.test.ts`, as exact-text assertions on small trees:
  - `{ kind: "string", tags: [uuid] }` as the root gives `function $tch0(input: any): boolean { return typeof input === "string" && generatedChecks.isFormatUuid(input); }`, and `usesGeneratedChecks` is `true`.
  - An object `{ id: string; n?: number & Type<"uint32">; x: any }` gives the helper with the `Array.isArray` clause absent (since `id` is required) and no read of `x`. The bounds are `0 <= $1 && $1 <= 4294967295`.
  - An all-optional object includes `|| Array.isArray(input)`.
  - `renameInput("$input.length >= 2", "$3")` gives `"$3.length >= 2"`. `renameInput("$input + $0", "$1")` and `renameInput("input", "$0")` throw `UnsafeExpression`.
  - `checkFunction` output is byte-identical to today's on the cases `emit.test.ts` already covers (run that file unchanged).
- [ ] **Step 3: Run** `pnpm --filter @typed-clickhouse/lib build && cd packages/generator && pnpm exec mocha --timeout 60000 --import=tsx tests/checks.test.ts`. Expected: FAIL, missing `checks`.
- [ ] **Step 4: Implement** `checks.ts` and `renameInput` per the table above. `acceptsUndefined` is computed as in `compile.ts`: `undefined` nodes, and unions holding one.
- [ ] **Step 5: Run** the step-3 command and `tests/emit.test.ts`. Expected: PASS, with `emit.test.ts` unchanged.
- [ ] **Step 6: Commit:** `git commit -m "feat(generator): write a validation tree as straight-line check functions"`

### Task 4: Emit compact columns and the checks

**Files:**
- Modify: `packages/generator/src/emit.ts` (`emitGeneratedFile`, `entryLines`, `RESERVED_NAMES`), `packages/generator/tests/helpers/fixtures.ts` (`loadModels`)
- Test: `packages/generator/tests/emit.test.ts`, `packages/generator/tests/parity.test.ts`, `packages/generator/tests/differential.test.ts` (new)

**Interfaces:**
- Consumes: `CheckWriter`, `renameInput` (Task 3); `compactColumns`, `toInsertableNode` from `@typed-clickhouse/lib/generator-runtime` (Task 2).
- Produces: the file format.
  - Each table entry is `columns: JSON.parse('<compact JSON>'),`, then `validation: …,`, then `is: $tchN,`, then `insertIs: $tchM,`. `insertIs` appears only when a column has `alias`, `materialized` or `default` not `null`. A view entry has only compact `columns`.
  - Helper declarations come after `models`.
  - `import { generatedChecks } from "@typed-clickhouse/core";` comes right after the `import type` from core, only when some helper uses it.
  - `RESERVED_NAMES` adds `generatedChecks`. Type imports also never take a name matching `/^\$tch\d+$/`.
  - `loadModels(source)` gives the file's runtime `require("@typed-clickhouse/core")` the object `{ generatedChecks: INTERNAL_CHECKS }` from lib's source, and refuses any other module as today.

- [ ] **Step 1: Write the failing tests.**
  - **`emit.test.ts`:**
    - The columns line of the existing `COLUMN` is exactly `columns: JSON.parse('[{"name":"id","data_type":"String","required":true,"primary_key":true}]'),`. `compactColumns` keeps the fields in the order it was given them.
    - A column whose comment is ``it's "quoted" \ back\nslash\u2028`` round-trips: `loadModels(file).t.columns[0].comment` equals it.
    - An entry with a DEFAULT column has `insertIs`; one without has none.
    - A file with no format tag has no runtime import. One with a format tag imports `generatedChecks`.
    - A row type exported as `generatedChecks` is imported as `generatedChecks_2`.
    - The existing determinism test still holds: two runs give identical bytes.
  - **`differential.test.ts`:**
    - **Trees:** every node kind and tag kind of `validation-compile.test.ts`, rebuilt as `ExpressionSource` trees with real sources: `"$input >= 0"` for Minimum, `"$input.length >= 2"` for MinItems, a Pattern source as the generator writes it.
    - **Special property names:** an object with properties named `__proto__`, `constructor`, `class`, `a-b`, `q'uote`, `0` and `a\u2028b`.
    - **The insert rule:** a nested object with a property named like a DEFAULT root column.
    - **Inputs:**
      - the inputs `validation-compile.test.ts` uses;
      - every `PARITY_ROWS` row;
      - an object with getters;
      - sparse arrays (`[1, , 3]`);
      - `Object.create(null)` with the fields;
      - a class instance with the fields;
      - a `Date` and a `Map` given to a `Record`;
      - `NaN`, `Infinity`, `-0`;
      - an array given to an all-optional object.
    - **The assertion:** for every tree and every input, the loaded `is` equals `compileValidators(toRuntimeNode(tree)).is`. The insert check (`insertIs`, or `is` when absent) equals the closures' check on `toInsertableNode(tree, columns)`.
  - **`parity.test.ts`:** next to the closures' verdicts, emit one file for the whole corpus (entries with `rowTypeImport: undefined`), load it, and assert that `is` and the insert check reproduce `verdicts-0.3.2.json` on every row.
- [ ] **Step 2: Run** `cd packages/generator && pnpm exec mocha --timeout 60000 --import=tsx tests/emit.test.ts tests/differential.test.ts tests/parity.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Columns:** `entryLines` writes `compactColumns(entry.columns)` through `singleQuotedLiteral(JSON.stringify(...))`, which escapes `\` as `\\`, `'` as `\'`, U+2028 as `\u2028` and U+2029 as `\u2029`.
  - **Checks:** for a table, it calls `writer.rootHelper(entry.validation)`, and also `writer.rootHelper(toInsertableNode(entry.validation, entry.columns))` when a column has `alias`, `materialized` or `default`.
  - **Errors:** an `UnsafeExpression` from the writer becomes the same `GeneratorError` with `models["<key>"]: ` that `nodeValue` gives today.
  - **Imports:** `loadModels` gains the core stub.
- [ ] **Step 4: Run** the step-2 command, then `pnpm --filter @typed-clickhouse/generator test` and `pnpm --filter @typed-clickhouse/generator typecheck`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "perf(generator): write each table's row check and compact columns into the generated file"`

### Task 5: Compile matrix and size gate

**Files:**
- Modify:
  - `packages/generator/tests/generate.test.ts` (fixture and compile legs);
  - `packages/generator/tests/helpers/fixtures.ts` (move `installTypeScript` here from `build.test.ts` and export it);
  - `packages/generator/tests/build.test.ts` (import it).
- Test: same files, plus `packages/generator/tests/size.test.ts` (new)

**Interfaces:**
- Consumes: the file format (Task 4), the size fixture and the 0.4.0 baseline (Task 3).

- [ ] **Step 1: Write the failing tests.**
  - **Compile fixture** (`generate.test.ts`): `EventRow` grows to hold one of each:
    - `id: string & tags.Format<"uuid">`;
    - `n: number & tags.Type<"uint32">`;
    - an expression check: a `TagBase` with `validate: "$input.length <= 10"`, as `tags.ts`'s tests build one;
    - a nested object;
    - a tuple with a rest: `[string, ...number[]]`;
    - a union of literals;
    - `scores: Record<string, number>`;
    - `anything: any`;
    - `nothing?: undefined`;
    - a DEFAULT column.

    An `EmptyRow {}` table is added too.
  - **TS7:** the existing "compiles under strict, noUnusedLocals and noUnusedParameters" test, and the nodenext test, run on that fixture.
  - **New, TS 6.0.3:** `installTypeScript("6.0.3")` in a `before`. Then `node <ts>/bin/tsc -p <root> --noEmit` under `tsconfig(STRICTEST)`, with `@typed-clickhouse/core` linked to lib's package as `build.test.ts` does, exits 0.
  - **New, ES2019:** `generatedFileDiagnostics` deep-equals `[]` under `tsconfig({ ...STRICTEST, target: "ES2019", lib: ["es2019"] })`.
  - **`size.test.ts`:** `generateModels` on the size fixture gives a file whose `Buffer.byteLength` is `<=` that of `tch.generated.0.4.0.ts`. The failure message prints both numbers.
- [ ] **Step 2: Run** `cd packages/generator && pnpm exec mocha --timeout 240000 --import=tsx tests/generate.test.ts tests/size.test.ts`. Expected: the new legs FAIL, or PASS if Task 4 already holds. A PASS here is still the gate.
- [ ] **Step 3: Fix the emitter** until every leg passes. If the size gate fails, deduplicate identical helpers: the same declaration text reuses one name. Make no other change.
- [ ] **Step 4: Run** `pnpm --filter @typed-clickhouse/generator test`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "test(generator): compile the checks under TypeScript 6.0 and ES2019, and gate the file size"`

### Task 6: Version check on `generate models`

**Files:**
- Modify: `apps/cli/src/framework/typescript/bin.rs`, `apps/cli/src/cli/routines/generate_models.rs`

**Interfaces:**
- Produces:
  - `pub fn library_version_matches(cli_version: &str, lib_version: &str) -> Result<(), String>`, in `bin.rs`. It is pure: `Ok` for a dev CLI (`"0.0.1"` or containing `"dev"`) or equal versions. Otherwise it returns `check_library_version`'s current mismatch message, which `check_library_version` then uses.
  - `pub fn installed_core_version(project_dir: &Path) -> Result<String, String>`. It reads `"version"` from `node_modules/@typed-clickhouse/core/package.json` in `project_dir` and each parent, as Node resolves a package. Without one, it returns ``@typed-clickhouse/core is not installed in <dir> or its parents. Install @typed-clickhouse/core@<CLI_VERSION>.`` It reads a file rather than spawning `tch-runner print-version`, so a build pays no extra Node start.
  - `generate_models` runs both before spawning the tool. On an `Err`, it fails with that message and exit code 2.
  - Ruling: the spec asks for "the same check the `tch-runner` commands run". This keeps that check's rule and message, but reads the installed version from the file instead of spawning `tch-runner print-version`, which costs a Node start (about 0.2 s) on every build. The `tch-runner` path itself is unchanged.

- [ ] **Step 1: Write the failing unit tests** in `bin.rs`:
  - `library_version_matches("0.4.1", "0.4.1")` is `Ok`, and `("0.0.1", "9.9.9")` is `Ok`.
  - `("0.4.1", "0.4.0")` is `Err`, with a message containing `0.4.0` and `0.4.1`.
  - `installed_core_version` finds a version two directories up in a temp tree, and errs on an empty one.
- [ ] **Step 2: Run** `cd apps/cli && cargo test library_version installed_core`. Expected: FAIL to compile.
- [ ] **Step 3: Implement** and wire it into `generate_models`.
- [ ] **Step 4: Run** `cd apps/cli && cargo test && cargo clippy --all-targets -- -D warnings`. Expected: PASS, no warnings.
- [ ] **Step 5: Commit:** `git commit -m "feat(cli): refuse to generate models for a core of another version"`

### Task 7: Benchmark script

**Files:**
- Create: `packages/generator/scripts/bench-validate.ts`

**Interfaces:**
- Consumes: the size fixture's rows (Task 3), `generateModels`, `loadModels`, `lazyValidators` and `compileValidators` (from lib's source).

- [ ] **Step 1: Write the script.**
  - It generates the size fixture into a temp directory and loads the file.
  - It builds 10,000 valid rows of each row type, each with a distinct id.
  - For each row type, it times `validate` over all rows with two validators: `lazyValidators(entry.is, tree)`, and `compileValidators(tree)`. Each gets 3 warm-up runs, then 7 timed runs.
  - It prints `<row type>  generated <median ms>  closures <median ms>`.
- [ ] **Step 2: Run** `pnpm --filter @typed-clickhouse/lib build && cd packages/generator && pnpm exec tsx scripts/bench-validate.ts`. Expected: two lines, with each generated median below its closures median. Paste the output into the PR body.
- [ ] **Step 3: Commit:** `git commit -m "chore(generator): add a validation benchmark script"`

### Task 7b: Date and date-time checks without a regex

Added during execution (ruling in the ledger). An early measurement on a reference project showed that a table whose rows hold seven date-time strings validates in about the same time as with 0.3.2. The generated check runs `generatedChecks.isFormatDateTime` seven times per row, and that function, like typia's, runs a regular expression that costs about 30 ns per call. That cost alone is about 85% of the row's time. Generated code cannot beat typia on such a table while both run the same regular expression. A spec bar of "faster than 0.3.2 on every table" needs a faster check that gives the same answer.

**Files:**
- Modify: `packages/lib/src/validation/internalChecks.ts` (`isFormatDate`, `isFormatDateTime`)
- Test: `packages/lib/tests/format-date-scan.test.ts` (new)

**Interfaces:**
- Produces:
  - `export function scanDate(str: string): boolean` and `export function scanDateTime(str: string): boolean` in `internalChecks.ts`. They are not exported from lib's public entries.
  - `isFormatDate` and `isFormatDateTime` keep their names, their signatures `(str: unknown) => boolean`, and their place in `INTERNAL_CHECKS`. Each calls its scanner when given a string, and its regular expression otherwise. So the generated checks, the trees and `generatedChecks` all use the new code, and nothing else changes.

**The rule:**
- For a string, each function walks the string's char codes and returns exactly what `FORMAT_DATE.test(str)` or `FORMAT_DATE_TIME.test(str)` returns.
- For anything that is not a string, it calls the regular expression as today, because `RegExp.prototype.test` turns its argument into a string first.
- Both regular expressions stay in the file. They are the reference, and they are what the tests compare against.
- The accepted language is that of the regular expressions:
  - Date: four ASCII digits, `-`, a month from `01` to `12`, `-`, a day from `01` to `31` (with no per-month check), then the end of the string.
  - Date-time:
    - the date, then a separator: `T`, `t`, or any character `/\s/` matches;
    - an hour from `00` to `23`, `:`, a minute from `00` to `59`, `:`, a second from `00` to `59`;
    - optionally `.` followed by 1 to 9 ASCII digits;
    - then `Z`, `z`, or `+`/`-` followed by an hour from `00` to `23`, `:`, and a minute from `00` to `59`;
    - then the end of the string.
  - The `i` flag is what lets `t` and `z` match.
- The separator set is the engine's `\s`. Write it as a list of code units, and pin it with the exhaustive test below rather than trusting the list.

- [ ] **Step 1: Write the failing tests** in `format-date-scan.test.ts`. Each one asserts, for every `s`, that `scanDate(s)` or `scanDateTime(s)` strictly equals `FORMAT_DATE.test(s)` or `FORMAT_DATE_TIME.test(s)`, and that `INTERNAL_CHECKS.isFormatDate(s)` or `INTERNAL_CHECKS.isFormatDateTime(s)` does too. Export the two regular expressions for the test if they are not exported already.
  - **Exhaustive single-position substitution.** Take the valid templates `2026-10-01`, `2026-10-01T00:00:00Z`, `2026-10-01T23:59:59.123456789+23:59` and `2026-10-01 00:00:00-00:00`. For every position, replace the character with each of the 65,536 UTF-16 code units in turn. Also insert one code unit at each position, and delete each position.
  - **Boundaries.** Months `00` to `13`. Days `00` to `32`. Hours `00` to `24`. Minutes and seconds `00` to `60`. Fractions of 0 to 11 digits. Every prefix of each template. Each template followed by `\n`, by ` ` and by `Z`.
  - **Fuzz.** One million strings from a seeded generator (seed 1), made by applying 1 to 3 random edits (replace, insert, delete) to the templates. The edits draw from digits, `-:+.TtZz`, the `\s` set, and random code units, lone surrogates included.
  - **Not a string.** `undefined`, `null`, `20261001`, `{ toString: () => "2026-10-01" }` and `["2026-10-01T00:00:00Z"]` give the regular expression's verdict.
  - Each group reports how many inputs were accepted and how many were refused, and asserts that both numbers are above zero.
- [ ] **Step 2: Run** `cd packages/lib && pnpm exec tsup --no-dts && pnpm exec mocha --timeout 120000 -r './ts-node-register-for-mocha.mjs' tests/format-date-scan.test.ts`. Expected: FAIL, because `scanDate` and `scanDateTime` do not exist yet.
- [ ] **Step 3: Implement** the two scanners in `internalChecks.ts`.
- [ ] **Step 4: Run** the step-2 command, then the lib suite, the generator suite (its differential and parity tests run these checks) and the core build and test. Expected: all PASS.
- [ ] **Step 5: Measure** the time per call on 1,000 distinct valid date-time strings, for the regular expression and for the scanner, with 3 warm-ups and 5 timed runs of 2,000,000 calls each. Report the median in ns per call. Expected: the scanner is faster.
- [ ] **Step 6: Commit:** `git commit -m "perf(lib): check dates and date-times without a regex, with the same verdicts"`

### Task 8: Generator speed (secondary, does not gate the release)

**Files:**
- Modify only if the 20% rule passes: `packages/generator/src/*`
- Modify: `docs/superpowers/specs/2026-12-18-generated-row-checks-design.md` (append a "Generator speed: findings" section)

- [ ] **Step 1: Measure.** Count the sync-API requests per run on the size fixture, by method, using a temporary counter that is not committed. Then time `tch-generate --check` 5 times, and take the median.
- [ ] **Step 2: Decide.** If one request kind per node or property dominates, batch or cache it. Keep it only if `--check`'s median drops by at least 20% and `pnpm --filter @typed-clickhouse/generator test` passes, with the size fixture's output byte-identical.
- [ ] **Step 3: Record** the counts, the timings and the decision in the findings section.
- [ ] **Step 4: Commit:** `git commit -m "docs: record what the generator spends its time on"`, or `perf(generator): …` if a fix ships.

### Task 9: Docs, the golden gate and the release candidate

**Files:**
- Modify: `MIGRATION.md` (a "0.4.0 to 0.4.1" section above "Upgrading from 0.3 to 0.4")

- [ ] **Step 1: Write the note.**
  - Upgrade the CLI and core together, then run `typed-clickhouse generate models`.
  - `--check` reports the file out of date until you do.
  - Old files keep working, at 0.4.0's speed.
  - `generate models` now refuses a core of another version.
  - Read a table's columns from `table.columnArray`, not from the generated entry, whose columns are compact.
- [ ] **Step 2: Run the full gate:**
  - `pnpm build`;
  - `pnpm --filter @typed-clickhouse/lib test`;
  - `pnpm --filter @typed-clickhouse/generator test`;
  - `pnpm --filter @typed-clickhouse/core test`;
  - `cd packages/core && ./tests/golden.test.sh && PROJECT_TS=7.1.2 ./tests/golden.test.sh`;
  - `pnpm --filter @typed-clickhouse/cli test`;
  - `cd apps/cli && cargo test`.

  Expected: all PASS. The golden schema is unchanged, which proves the compact columns expand back exactly.
- [ ] **Step 3: Commit** (`git commit -m "docs: how to move from 0.4.0 to 0.4.1"`) **and push the branch. Open the PR** with the benchmark output and the size numbers.
- [ ] **Step 4: Stop for the maintainer.** Merging the PR, tagging `v0.4.1-rc.1` (published under `next`) and later `v0.4.1` are each done only on the maintainer's explicit OK. The reference project measures the rc against 0.3.2. A missed bar comes back here as a fix and an `rc.2`.

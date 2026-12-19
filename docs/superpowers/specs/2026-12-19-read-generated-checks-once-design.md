# Read core's format checks once per generated file (0.4.1-rc.2)

Date: 2026-12-19
Status: approved 2026-12-19

## Why

0.4.1-rc.1 writes each table's row check into `tch.generated.ts` as code
(`2026-12-18-generated-row-checks-design.md`). A check for a column with a
format tag (uuid, date-time, email…) calls one of core's format checks:

```ts
import { generatedChecks } from "@typed-clickhouse/core";
// …
if (!(typeof $6 === "string" && generatedChecks.isFormatDateTime($6))) return false;
```

A project that compiles this file to CommonJS with `tsc` gets
`core_1.generatedChecks.isFormatDateTime($6)`. Core's published CommonJS build
is bundled by tsup, which defines every export as a getter (esbuild's
`__export`). An app that bundles core itself with esbuild gets getters too. So
every format check first calls a getter: one extra function call per
format-checked field, per row.

On the reference project, rc.1 beat 0.3.2 on every bar but one: the 20-field
row type, whose columns are mostly format-checked. Medians of 7 runs over
10,000 valid rows, 3 rounds each:

| 20-field row type | 0.3.2 | rc.1 | rc.1 with the checks read once |
| --- | --- | --- | --- |
| `validate` | 2.86–2.95 ms | 3.05–3.11 ms | 2.46–2.52 ms |
| an insert's validation | 2.52–2.59 ms | 2.86–2.92 ms | 2.28–2.34 ms |

The last column is rc.1's compiled file edited by hand to read
`generatedChecks` once into a constant, which is the change this spec makes.
The 73-field row type improved too (`validate` 9.78–10.30 ms to 9.13–9.42 ms,
0.3.2 20.1–20.7 ms).

The repository's own benchmark (`packages/generator/scripts/bench-validate.ts`)
did not see the cost. Its `loadModels` hands the generated file a plain object
for core, so `generatedChecks` is a plain property there.

## Goals

- A generated file reads `generatedChecks` from core once, when it loads. Its
  checks call core's format checks through a constant of the file's own,
  however the project compiles or bundles core.
- The generator's tests and benchmark load a generated file with core's
  exports as tsup's CommonJS build defines them: getters. A cost paid on every
  read of an export then shows up in the benchmark.
- On the reference project, rc.2 beats 0.3.2 on every validation bar: both row
  types, `validate` and an insert's validation. As for rc.1, this is judged
  outside this repository.
- The generated file stays no bigger than 0.4.0's (`size.test.ts`). Each call
  site is 5 characters shorter (`$tchChecks.` against `generatedChecks.`); the
  constant and the blank line after it add 37 bytes, so a file with 8 or more
  format checks is smaller than the one rc.1 wrote.

## Non-goals

- Changing how core is built. An app that bundles core itself wraps its
  exports in getters again, so a change to core's build would not reach it.
- A constant per format check (approach B below).

## Approaches

- **A. One constant for the checks (picked).** After the imports, the file
  writes `const $tchChecks = generatedChecks;`, and the helpers call
  `$tchChecks.isFormatDateTime($6)`. Core's getter runs once, when the file
  loads. Each check still reads a property, but a plain one, with no call.
  This is the edit measured above.
- **B. One constant per format check used** (`const $tchIsFormatUuid =
  generatedChecks.isFormatUuid;`). It saves that property read, but adds a
  name to reserve per check, and A already clears the bar with no overlap
  between the ranges.
- **C. Plain properties in core's CommonJS build**, through tsup or esbuild
  options or a hand-written entry. It would speed up every export for a
  project that compiles with `tsc`, but not for an app that bundles core
  itself, and it works against what the bundler emits.

## Design

- **`checks.ts`**: a format check is written as `$tchChecks.<name>(<value>)`.
  The name is one exported constant, so `emit.ts` and the checks agree on it.
  `usesGeneratedChecks` keeps its meaning.
- **`emit.ts`**: when a check calls a format check, the file imports
  `generatedChecks` as today, then writes `const $tchChecks = generatedChecks;`
  after the imports and before `export const models`. The helpers only run
  after the file has loaded, so a later line would work too, but a reader then
  sees the constant before its first use. `$tchChecks` joins `RESERVED_NAMES`,
  so a row type named `$tchChecks` is imported under an alias, as one named
  `generatedChecks` already is.
- **Tests**: `loadModels` hands the generated file core's built CommonJS
  package, loaded with `require` as a project's `tsc` output loads it. The
  file gets core's exports and no others, each a getter as tsup defines them.
  Neither a getter written in the test nor lib's `serverless` entry (which
  core re-exports, built the same way) showed the cost: the benchmark ran the
  same through them before and after the change. Built core did, as lib's
  main entry did, for reasons not pinned down. So the generator takes core as
  a dev dependency, and CI builds core before the generator's tests.
  `loadModels` can also be handed a core of the test's own. A new test
  loads a file whose check calls a format check, checks three rows, and
  expects `generatedChecks` to have been read once. The tests that pin the
  file's text change to the new line and call. `checks.test.ts`'s `load`
  hands the helpers lib's checks under the new name.
- **Benchmark**: `bench-validate.ts` loads the file through `loadModels`, so
  it now reaches core's checks as a project does. The PR gives its numbers
  before and after.
- **Docs**: `README.md` and `MIGRATION.md` do not show the generated file's
  checks, so they do not change. A file rc.1 wrote keeps working on rc.2's
  core, which still exports `generatedChecks`; `generate --check` fails on it
  until it is regenerated, as after any change to what the generator writes.

## How it is judged

- The generator's and lib's tests pass, and the golden gate reproduces the
  baseline on TypeScript 6.0.3 and 7.1.2.
- `bench-validate.ts`, run on main and on the branch, shows the generated check
  faster on the branch for the size fixture's row types.
- After the merge and the `v0.4.1-rc.2` tag, the reference project's
  validation bars, measured outside this repository.

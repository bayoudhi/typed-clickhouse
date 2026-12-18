# Generate each table's row check as code (0.4.1)

Date: 2026-12-18
Status: approved 2026-12-18

## Why

0.4.0 removed the compiler plugin. Since then, every table's validators come
from `compileValidators` (`packages/lib/src/validation/compile.ts`), which walks
the table's validation tree from `tch.generated.ts` into a tree of closures.
It reproduces typia 9.7.2's verdicts. But it is slower than the typia code 0.3.2
injected, because every field check is an indirect call through a closure.

The table's `validateRecord` was measured on a reference project: 10,000 valid
rows, median of 7 runs after 3 warm-up runs, Node 24, the same machine for both.

| Row type | 0.3.2 (typia) | 0.4.0 (closures) |
| --- | --- | --- |
| 73 fields: strings, numbers with `Type<…>` tags, dates, optional fields | 19.9 ms | 34.5 ms |
| 20 fields, including literal unions | 3.0 ms | 8.7 ms |

typia emitted straight-line code for each type, which V8 optimises well. 0.4.1
does the same at generation time. The generator writes each table's yes/no
check into `tch.generated.ts` as plain code. Error reporting stays on the tree,
since it only runs for a row that fails.

The aim: every release is at least as good as the one before. 0.4.0 already
beats 0.3.2 on bundle size, which is less than half, and on load time. 0.4.1
must also beat it on validation speed.

That includes size. The generated checks add code, so 0.4.1 also writes each
table's columns compactly, which pays for them: the generated file, and a
bundle that includes it, are no bigger than 0.4.0's.

## Goals

- `validate`, `is` and `assert` on a valid row are faster than 0.3.2's typia
  validators on the reference project's row types above. The same holds for an
  insert's own validation of valid rows.
  - **How this is judged:** on the reference project, outside this repository,
    since typia can no longer run here.
  - **Versions compared:** a `0.4.1-rc.1` published under the `next` dist-tag,
    as 0.4.0 did, against a fresh 0.3.2 run on the same machine. The fixed
    numbers in the table above are not the bar.
  - **What is timed:** the table's `validateRecord`, and the insert
    validators' `validate`, on 10,000 valid rows of each row type. Each gets 3
    warm-up runs, then the median of 7.
  - **What counts as faster:** a lower median.
  - **If it only ties:** the generated code is tuned before release, for
    example by inlining more or by specialising literal unions. A tie does
    not ship.
- The same verdicts as 0.4.0 on every input. Through 0.4.0's parity corpus,
  that means the same verdicts as 0.3.2.
- The same error output as 0.4.0 for a failing row: the same paths, `expected`
  strings, order, `TypeGuardError` and `data`.
- Loading a project stays at least as fast as with 0.4.0. Today building the
  tables compiles every tree up front. 0.4.1 compiles a tree only when a row
  fails.
- No `eval`, no `new Function`, and no code built at runtime, so it still runs
  on edge runtimes.
- **No bigger than 0.4.0.** On the reference project:
  - `tch.generated.ts` is no bigger than 0.4.0's, in bytes;
  - a minified Lambda bundle that imports the models is no bigger than 0.4.0's.
- A `tch.generated.ts` written by 0.4.0 keeps working on 0.4.1 core, using the
  closures as today. `generate models --check` reports it out of date, because
  the content differs.

## Non-goals

- Faster failing rows. Error reporting keeps today's code; its speed doesn't
  matter.
- Changing what any validator accepts or rejects, quirks included: the list at
  the top of `compile.ts` and `tests/parity/README.md`.
- Validators for views. Views have no validation today, and keep none.
- Any change to the `Column` model, the registry or migration planning. Only
  how the generated file stores columns changes, and core expands them back.
  The only Rust CLI change is the version check in `generate models`.

## Anti-goals

- **A generated check that disagrees with the tree on any input.** That would
  make `is` and `validate` contradict each other. Then `validate` would report
  a failure with no errors, which `compileValidators` guards against today.
- A generated file that is not deterministic. The same project must give a
  byte-identical file, or `--check` flaps.
- A generated file that fails to compile under the strictness matrix 0.4.0
  already tests: TypeScript 6.0 and 7.1, `strict`, `noUnusedLocals`,
  `noUnusedParameters` and `noImplicitReturns`, CommonJS and nodenext.

## Constraints

- The generated file is TypeScript that the user's own `tsc` compiles. The
  emitted code must type-check under that matrix without `@ts-ignore`, and lint
  is not run on it: projects list it in their eslint and prettier ignores.
- Tag checks come in two kinds today:
  - **Internal checks** (`InternalCheckName`): the formats and the numeric
    `Type<…>` checks, ported from typia into `internalChecks.ts`.
  - **Expression checks:** the generated file already writes these out as
    functions (`checkFunction` in `packages/generator/src/emit.ts`).
- Insert validation uses the tree for `Insertable<T>`. `toInsertableNode`
  derives it from `T`'s tree and the table's columns: ALIAS and MATERIALIZED
  properties are dropped, and DEFAULT properties become optional.

## Approaches considered

1. **Generate the yes/no check as code and keep the tree for errors (chosen).**
   Valid rows run straight-line code. A failing row still goes through
   today's closures, so error output cannot change. The generated file grows
   only by the checks: one short clause per field.
2. **Generate all three validators as code, like typia.** Valid rows get the
   same speed, failing rows get faster, and the file and bundle grow the most.
   It also means a second error-reporting implementation, which has to match
   the first exactly.
3. **Build the code at load time with `new Function`.** The generated file
   doesn't change. But it breaks edge runtimes and CSP, which 0.4.0
   deliberately supports, and it adds work to every cold start.
4. **Speed up the closures only.** Unlikely to close a gap of up to 2.9×, since
   the indirect calls are the cost.

## Design

### The generated file

Each table entry gains two functions next to `validation`:

```ts
"events": {
  kind: "table",
  key: "events",
  columns: JSON.parse("…"),
  validation: { … },            // unchanged; used for error reporting
  is: (input: any): boolean => …,        // the check for T
  insertIs: (input: any): boolean => …,  // the check for Insertable<T>
},
```

- Both are generated from the same tree that `validation` holds. For
  `insertIs`, the generator first applies the insertable rule to the tree with
  the entry's columns, reusing `toInsertableNode` from the library rather than
  a copy of it.
- `GeneratedTable<T>` gains `readonly is?: (input: unknown) => boolean` and
  `readonly insertIs?: (input: unknown) => boolean`. They are optional so that
  0.4.0 files still type-check.
- **Shape of the code:** straight-line expressions, with property reads such
  as `input.name` or `input["weird key"]` written as constants. A nested object,
  array element, tuple or union member that needs its own function gets a
  named helper. How helpers are laid out is the builder's call: per entry, or
  shared at the bottom of the file.
- **Tags:**
  - **Expression checks** are inlined as the expression with `$input`
    replaced. They already pass `checkFunction`'s safety rules.
  - **Numeric `Type<…>` checks** (`isTypeInt32`, `isTypeUint32` and the rest)
    are inlined as the same comparisons `internalChecks.ts` makes.
  - **Format checks** (regular expressions) call the library's function
    through a runtime import from `@typed-clickhouse/core`. Today the file
    imports only types from core. The export's name is the builder's call;
    it must not collide with names the file already reserves.
- **Semantics:** exactly those of the closures' `is`, quirk for quirk:
  - `typeof` for numbers, so `NaN` and `Infinity` pass;
  - extra and inherited properties are allowed;
  - an object with no required property rejects arrays;
  - an index signature checks only own enumerable keys;
  - holes in a sparse array are skipped, through `every`;
  - a `?` or `| undefined` property may be missing, but a `| null` one may not.

  For a property whose getter returns the same value on every read, the
  generated check gives the closures' verdict. How many times a property is
  read may differ: the closures re-read a property for each union member and
  again when reporting errors. Generated code may read it once.

### The library

- `TypedBase` and `OlapTable`'s insert validators use the entry's `is` and
  `insertIs` when present:
  - `is(input)` calls the generated check.
  - `validate(input)` calls the generated check. On `true` it returns
    `{ success: true, data: input }`. On `false` it compiles the tree, once per
    table and kind, the first time it is needed, then collects errors as
    today.
  - `assert` works the same way.
- When the entry has no `is` (a 0.4.0 file), the tree is used as today, but
  compiled lazily on first use instead of in the constructor.
- `compileValidators` keeps its behaviour and its exports.
- `isFormatDate` and `isFormatDateTime` check a string by walking its
  characters rather than running their regular expressions. They accept exactly
  the same strings, and a value that is not a string still goes to the
  regular expression. Added during the work: on a table whose rows hold
  several date-time strings, the regular expression, which is the same one typia
  runs, took most of each row's time, so the generated checks alone tied with
  0.3.2 there.

### Compact columns

The columns are what pay for the checks. On the reference project they are 196
KB of the 416 KB file: 791 columns, almost every one spelling out the same
defaults (`primary_key: false`, `unique: false`, `default`, `materialized`,
`alias`, `ttl` and `comment` null, `annotations: []`, and often `codec: null`).

- The generator leaves out every column field whose value equals its default.
  The defaults are one fixed table, exported from the library and used by both
  sides:

  | Field | Default |
  | --- | --- |
  | `unique` | `false` |
  | `primary_key` | `false` |
  | `default`, `materialized`, `alias`, `ttl`, `codec`, `comment` | `null` |
  | `annotations` | `[]` |

  `name`, `data_type` and `required` are always written.
- Core expands the columns once, where an entry enters the library (the
  `TypedBase` constructor, which `OlapTable` and the views use). It builds
  every column with all of `Column`'s fields, in the order the 0.4.0 generator
  wrote them. From there on, nothing in core sees the compact form: the
  insertable rule, the registry, the serializer and the query layer read the
  expanded columns as today.
- Expanding a 0.4.0 file's full columns returns them unchanged, so old files
  keep working.
- How the JSON is embedded is the builder's call. For example, a single-quoted
  string saves the escaping of every `"`. It must stay one `JSON.parse` per
  entry, which is faster to load than an object literal.

### Fewer insert checks

`insertIs` is written only when the `Insertable<T>` tree differs from `T`'s:
the table has an ALIAS, MATERIALIZED or DEFAULT column. Otherwise core uses
`is` for inserts too.

### Versions of the file and the library

- The generated checks and the tree are written by one CLI version, and
  checked against the core installed next to it. `generate models` (and
  `--check`) runs the same CLI-equals-core version check that the `tch-runner`
  commands already run (`check_library_version` in
  `apps/cli/src/framework/typescript/bin.rs`), so a 0.4.1 file is never
  written for a 0.4.0 core.
- The rule stays: upgrade the CLI and core together, then regenerate.
  `--check` fails until you do, because the file's content changes.
- Format checks are imported from core, not copied into the file. That keeps
  them identical to the error path's, including the stateful `g` flag on
  `FORMAT_BYTE`.

### The generator

`emit.ts` writes the two functions after `validation`. The output stays sorted
and deterministic. `generate models --check` compares the whole file as today,
so a 0.4.0 file reads as out of date, with the usual message.

### Generator speed (secondary)

On the reference project, `generate models --check` takes about 0.9 s. Most of
it (567 of 874 ms of CPU-profile samples) is the Node process waiting on
TypeScript 7's native process over the sync API.

- Measure the number of API requests per run.
- If one request per node or per property dominates, batch or cache it, keeping
  the output byte-identical.

This is secondary and does not gate the release. Ship a fix only if it cuts the
check's time by at least 20%. Either way, write down what was found.

## Testing

- **Parity:** the generated `is` and `insertIs` reproduce
  `verdicts-0.3.2.json` on every row of the parity corpus. The generator's
  parity test (`packages/generator/tests/parity.test.ts`) gains these
  assertions next to the existing ones.
- **Differential:** for every node kind and tag kind that the
  validation-compile tests cover (their expression checks first get real
  `$input` sources that match their `check` functions, since the generated
  code is written from the source), the generated check and
  `compileValidators(tree).is` agree on every input those tests use, plus the
  parity rows.
  - Include objects with getters, sparse arrays, `Object.create(null)`,
    class instances, a `Date` as a `Record`, `NaN` and `Infinity`, and `-0`.
  - Run it for both the full and the insertable tree.
- **Errors unchanged:** the existing validate and assert tests keep passing, on
  entries with and without the generated functions.
- **Compiles everywhere:** generated files that carry the functions compile
  under:
  - TypeScript 7.1 with the strict flags, in CommonJS and nodenext. A test
    already exists: `packages/generator/tests/generate.test.ts`.
  - TypeScript 6.0 with the same strict flags. This leg is new: today's 6.0
    test in `build.test.ts` uses a tsconfig without the unused-variable flags.
  - `target: ES2019` with `lib: ["es2019"]`, as the reference project compiles.
    The generated code uses no API newer than ES2019.

  The file used holds a tree with an expression check, a format check, a numeric tag, a nested object, a tuple with a rest,
  a union of literals and an index signature.
- **Compact columns:**
  - For every column shape the generator tests already build, expanding the
    compact form gives the full columns: deep-equal, with the same key order.
  - Expanding full columns returns them unchanged.
  - The serializer's golden baseline does not change.
- **Size:** a test generates the file for a fixture project with 0.4.0's
  emitter shape and with 0.4.1's, and asserts the new one is not larger.
  The reference project's file and bundle are checked by the reference project.
- **Laziness:** constructing a table compiles no tree. The first failing row
  compiles it once, and the second failing row doesn't compile it again.
- **0.4.0 files:** a fixture entry without `is` and `insertIs` validates and
  reports errors exactly as before.
- **Benchmark:** add a script, not run in CI, that times `validate` over 10,000
  valid rows of a wide synthetic row (about 70 fields, in the reference's mix),
  with the generated check and with the closures, and prints both. The
  comparison against 0.3.2's typia validators is made on the reference project.
  typia can no longer run in this repository.

## Release

- 0.4.1, a patch release. Nothing that worked on 0.4.0 breaks, and old
  generated files keep working.
- `MIGRATION.md` gains a short "0.4.0 to 0.4.1" note: regenerate to get the
  faster validators; `--check` will say the file is out of date until you do.

## Left to the builder

- The layout of helper functions in the generated file, and their names, within
  the reserved-name rules the emitter already enforces.
- The name of the runtime export the file imports from core for format checks.
- Whether `validate`'s success object is built the same way as today, as long
  as the result is the same shape.
- How the generator-speed investigation is done, and whether its fix ships,
  within the 20% rule above. Build time is judged on the reference project:
  its compile, the generated file included, must stay faster than with 0.3.2.

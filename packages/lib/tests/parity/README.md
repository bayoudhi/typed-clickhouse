# Validator parity corpus

What the typia validators injected by the 0.3.2 compiler plugin accept and
reject, row by row. The 0.4.0 generator builds its own validators and must give
the same verdict on every row here.

## What was captured

`verdicts-0.3.2.json` holds, for each interface in `models.ts`, two lists of
booleans with one entry per row of `PARITY_ROWS[<interface>]` in `rows.ts`, by
position:

```json
{ "<Interface>": { "full": [true, false], "insert": [true, true] } }
```

- `full` is `table.validators.is(row)`: the validator for `T`.
- `insert` is `table.insertValidators.is(row)`: the validator for
  `Insertable<T>` (ALIAS and MATERIALIZED columns dropped, DEFAULT columns
  optional). It differs from `full` only on `ComputedRow`, the one interface
  with computed or defaulted columns.

Interfaces: `ScalarRow`, `IntRow`, `StringRow`, `OptionalRow`, `CollectionRow`,
`EnumRow`, `ComputedRow`, `JsonRow`. Each has its valid row first, then
top-level non-rows, then per field the field missing, `undefined`, `null`, a
set of wrong primitives and the edge values of that field's type, then
hand-written rows. `rows.ts` documents the exact order.

`ScalarRow` has no `bigint` field: `toColumns` rejects `bigint` (`UnknownType`),
so no table can be built from it.

The row order is part of the data. Never reorder, insert into or delete from a
`PARITY_ROWS` list without re-reading this file: the verdicts would silently
point at different rows.

## Captured at

Base commit `e40f3df8e8ba199ee184935218d6c87a6468556e` (the code state the
verdicts came from: typia 9.7.2 through ts-patch 3.3.0 on TypeScript 5.9.3).

The capture script is not in the tree: it cannot compile once the `OlapTable`
constructors take the generated entry, and it must never run again. It lives in
commit `61ab816`, the commit that added it, which has the same plugin and typia
state as the base commit. Find it with:

```sh
git log --diff-filter=A --format=%H -- packages/lib/tests/parity/capture-verdicts.ts
git show 61ab816:packages/lib/tests/parity/capture-verdicts.ts
```

Command, run from `packages/lib` on that commit (or the base commit), with the
plugin-based `ts-node-patch-for-mocha.mjs` that existed then:

```sh
pnpm exec tsup --no-dts && \
  CAPTURE_PARITY_OUT=tests/parity/verdicts-0.3.2.json \
  pnpm exec mocha --timeout 15000 -r './ts-node-patch-for-mocha.mjs' \
  tests/parity/capture-verdicts.ts
```

The capture was deterministic: running it twice gave identical output. The
committed JSON has been through prettier (the commit hook), which puts one
verdict on each line, so compare parsed JSON, not bytes.

## Must not be regenerated

`verdicts-0.3.2.json` is a record of what 0.3.2 did, not output of the current
code. 0.4.0 has no typia, so the file cannot be rebuilt from the tree after the
plugin is removed, and a rebuild from any other validator would make the test
that reads it compare the new validators against themselves.

## Behaviours the corpus pins (so they are not mistaken for bugs)

- Plain `number` accepts `NaN`, `Infinity` and `-0`. `int8`, `int16`, `uint8`
  and `uint16` only range-check, so they accept `1.5` (but not `NaN`);
  `tags.Type<"int32" | "uint32">` also require an integer. The `int64` and
  `uint64` bounds are compared as doubles, so they round up: `2**63` passes
  `int64`, `2**64` passes `uint64`, and `2**64` fails `int64`.
- typia's `float` range is `-1.175494351e38 <= x <= 3.4028235e38`: `-3.4e38`
  fails, `-1` passes.
- Format checks are regular expressions, not date arithmetic: `2026-02-30`
  passes as `date`, and `date-time` accepts a space in place of `T` when a zone
  follows, accepts a lowercase `t`/`z`, and rejects `-0200` offsets, `24:00:00`
  and a `:60` second.
- A `Date` field accepts any `Date`, `Invalid Date` included.
- Object checks ignore unknown properties, read inherited properties and
  accept `Object.create(null)` and class instances. `Record<string, number>`
  accepts a `Map` and a `Date` (no own enumerable keys).
- Sparse arrays pass (holes are skipped), and so do arrays with extra
  properties.
- `T | undefined` and `?` fields may be missing; `T | null` may not.

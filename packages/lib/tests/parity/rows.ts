/**
 * Input rows for the validator parity corpus, keyed by interface name (see
 * ./models.ts). Row order is the contract: verdicts-0.3.2.json holds one
 * verdict per row, by position, so never reorder, insert into or delete from a
 * list. Everything here is deterministic (no clock, no randomness).
 *
 * Each interface gets, in this order:
 *   1. its fully valid row, then the valid row plus an unknown property;
 *   2. top-level values that are not rows, and rows in odd shapes;
 *   3. per field, in declaration order: the field missing, set to undefined,
 *      set to null, set to each of WRONG_VALUES, then set to the edge values
 *      listed for that field (a primitive already tried on that field, or
 *      equal to its valid value, is skipped);
 *   4. the interface's hand-written extra rows.
 */

import { Color, Level } from "./models";

type Obj = Record<string, unknown>;

interface Spec {
  readonly valid: Obj;
  readonly edges: Readonly<Record<string, readonly unknown[]>>;
  readonly extra: readonly unknown[];
}

/** Primitives and empty containers tried on every field. */
const WRONG_VALUES: readonly unknown[] = [
  "",
  "x",
  "1",
  0,
  1,
  -1,
  true,
  false,
  {},
  [],
];

const without = (row: Obj, key: string): Obj => {
  const copy = { ...row };
  delete copy[key];
  return copy;
};

class Instance {}

const topLevel = (valid: Obj): unknown[] => [
  { ...valid, unexpected: true },
  { ...valid, unexpected: undefined },
  null,
  undefined,
  0,
  1,
  "",
  "x",
  true,
  false,
  1n,
  [],
  [valid],
  {},
  new Date(0),
  () => valid,
  // own fields only, no prototype
  Object.assign(Object.create(null), valid),
  // fields reachable only through the prototype chain
  Object.create(valid),
  Object.assign(new Instance(), valid),
];

const isPrimitive = (value: unknown): boolean =>
  value === null || (typeof value !== "object" && typeof value !== "function");

const build = (spec: Spec): unknown[] => {
  const rows: unknown[] = [spec.valid, ...topLevel(spec.valid)];
  for (const key of Object.keys(spec.valid)) {
    rows.push(without(spec.valid, key));
    rows.push({ ...spec.valid, [key]: undefined });
    rows.push({ ...spec.valid, [key]: null });
    // Object.is, not ===, so that 0 and -0 stay two values and NaN one
    const tried: unknown[] = [spec.valid[key], undefined, null];
    for (const value of [...WRONG_VALUES, ...(spec.edges[key] ?? [])]) {
      if (isPrimitive(value)) {
        if (tried.some((seen) => Object.is(seen, value))) continue;
        tried.push(value);
      }
      rows.push({ ...spec.valid, [key]: value });
    }
  }
  rows.push(...spec.extra);
  return rows;
};

// ---------------------------------------------------------------------------
// Shared edge values
// ---------------------------------------------------------------------------

/** Not-quite-numbers and number-likes, for every numeric field. */
const NUMBER_EDGES: readonly unknown[] = [
  NaN,
  Infinity,
  -Infinity,
  -0,
  0.5,
  1.5,
  -1.5,
  2 ** 53,
  -(2 ** 53),
  Number.MAX_SAFE_INTEGER,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
  Number.EPSILON,
  1n,
  "1",
  "1.5",
  "NaN",
  "0x10",
  " 1",
  new Number(1),
];

const INT8_EDGES: readonly unknown[] = [127, 128, -128, -129, 0];
const INT16_EDGES: readonly unknown[] = [32767, 32768, -32768, -32769];
const INT32_EDGES: readonly unknown[] = [
  2 ** 31 - 1,
  2 ** 31,
  -(2 ** 31),
  -(2 ** 31) - 1,
  0,
];
const INT64_EDGES: readonly unknown[] = [
  2 ** 63,
  -(2 ** 63),
  2 ** 64,
  2 ** 53 + 2,
  0,
];
const UINT8_EDGES: readonly unknown[] = [0, 255, 256, -1];
const UINT16_EDGES: readonly unknown[] = [0, 65535, 65536, -1];
const UINT32_EDGES: readonly unknown[] = [0, 2 ** 32 - 1, 2 ** 32, -1];
const UINT64_EDGES: readonly unknown[] = [0, 2 ** 64, 2 ** 63, -1];
const FLOAT_EDGES: readonly unknown[] = [
  3.4028235e38, 3.5e38, -3.4028235e38, -3.5e38, 1e-38, 1e-50, 1e38, 0,
];

const STRING_EDGES: readonly unknown[] = [
  " ",
  "\u0000",
  "a".repeat(1000),
  "\u{1F600}",
  new String("x"),
  Symbol.for("x"),
];

const DATE_TIME_EDGES: readonly unknown[] = [
  " ",
  "2026-01-01T00:00:00Z",
  "2026-13-45T00:00:00Z",
  "2026-01-01T00:00:00.123Z",
  "2026-01-01T00:00:00.123456Z",
  "2026-01-01T00:00:00.1Z",
  "2026-01-01T00:00:00+02:00",
  "2026-01-01T00:00:00-0200",
  "2026-01-01T00:00:00",
  "2026-01-01 00:00:00",
  "2026-01-01 00:00:00Z",
  "2026-01-01",
  "2026-01-01T00:00Z",
  "2026-02-30T00:00:00Z",
  "2026-02-29T00:00:00Z",
  "2024-02-29T00:00:00Z",
  "2026-01-01T24:00:00Z",
  "2026-01-01T23:59:60Z",
  "2026-01-01T25:00:00Z",
  "2026-01-01T00:60:00Z",
  "2026-01-01t00:00:00z",
  "0000-01-01T00:00:00Z",
  "10000-01-01T00:00:00Z",
  "2026-1-1T0:0:0Z",
  " 2026-01-01T00:00:00Z",
  "2026-01-01T00:00:00Z ",
  "2026-01-01T00:00:00Z\n",
  new Date(0),
];

const DECIMAL_EDGES: readonly unknown[] = [
  "0",
  "-0",
  "1",
  "-1",
  "+1",
  "1.",
  ".5",
  "1.5",
  "-1.5",
  "00012.50",
  "1e5",
  "1E5",
  "1,5",
  " 1",
  "1 ",
  "1\n",
  "NaN",
  "Infinity",
  "-",
  "--1",
  "1.2.3",
  "1..2",
  "12345678901.12",
  "0.001",
  "\u0663",
  "\uFF11\uFF12",
  "0x10",
  1.5,
];

const COUNT_EDGES: readonly unknown[] = [NaN, Infinity, -0, "1", 1n];

// ---------------------------------------------------------------------------
// One spec per interface
// ---------------------------------------------------------------------------

const scalarRow: Spec = {
  valid: {
    text: "hello",
    count: 1,
    flag: true,
    at: new Date("2026-01-01T00:00:00.000Z"),
  },
  edges: {
    text: STRING_EDGES,
    count: NUMBER_EDGES,
    flag: ["true", "false", "yes", new Boolean(true), 2],
    at: [
      new Date(0),
      new Date("x"),
      new Date(8.64e15),
      Object.create(Date.prototype),
      "2026-01-01T00:00:00Z",
      1767225600000,
      { getTime: () => 0 },
    ],
  },
  extra: [
    { text: "", count: 0, flag: false, at: new Date(0) },
    { text: "x", count: -0, flag: true, at: new Date("x") },
    { text: "x", count: NaN, flag: true, at: new Date(0) },
    { text: "x", count: Infinity, flag: true, at: new Date(0) },
  ],
};

const intRow: Spec = {
  valid: {
    i8: -8,
    i16: 300,
    i32: 70000,
    i64: 2 ** 40,
    u8: 200,
    u16: 60000,
    u32: 3_000_000_000,
    u64: 2 ** 50,
    typedInt32: -5,
    typedUint32: 4_000_000_000,
    typedFloat: 0.5,
    f32: 1.5,
  },
  edges: {
    i8: [...NUMBER_EDGES, ...INT8_EDGES],
    i16: [...NUMBER_EDGES, ...INT16_EDGES],
    i32: [...NUMBER_EDGES, ...INT32_EDGES],
    i64: [...NUMBER_EDGES, ...INT64_EDGES],
    u8: [...NUMBER_EDGES, ...UINT8_EDGES],
    u16: [...NUMBER_EDGES, ...UINT16_EDGES],
    u32: [...NUMBER_EDGES, ...UINT32_EDGES],
    u64: [...NUMBER_EDGES, ...UINT64_EDGES],
    typedInt32: [...NUMBER_EDGES, ...INT32_EDGES],
    typedUint32: [...NUMBER_EDGES, ...UINT32_EDGES],
    typedFloat: [...NUMBER_EDGES, ...FLOAT_EDGES],
    f32: [...NUMBER_EDGES, ...FLOAT_EDGES],
  },
  extra: [
    // every column at its lowest and at its highest value (the float columns
    // at -1e38: typia's float range starts at -1.175494351e38, not -3.4e38)
    {
      i8: -128,
      i16: -32768,
      i32: -(2 ** 31),
      i64: -(2 ** 53),
      u8: 0,
      u16: 0,
      u32: 0,
      u64: 0,
      typedInt32: -(2 ** 31),
      typedUint32: 0,
      typedFloat: -1e38,
      f32: -1e38,
    },
    {
      i8: 127,
      i16: 32767,
      i32: 2 ** 31 - 1,
      i64: 2 ** 53,
      u8: 255,
      u16: 65535,
      u32: 2 ** 32 - 1,
      u64: 2 ** 53,
      typedInt32: 2 ** 31 - 1,
      typedUint32: 2 ** 32 - 1,
      typedFloat: 3.4028235e38,
      f32: 3.4028235e38,
    },
    // every column one past the top of its range
    {
      i8: 128,
      i16: 32768,
      i32: 2 ** 31,
      i64: 2 ** 64,
      u8: 256,
      u16: 65536,
      u32: 2 ** 32,
      u64: 2 ** 64,
      typedInt32: 2 ** 31,
      typedUint32: 2 ** 32,
      typedFloat: 3.5e38,
      f32: 3.5e38,
    },
    // every column set to the same non-integer
    {
      i8: 1.5,
      i16: 1.5,
      i32: 1.5,
      i64: 1.5,
      u8: 1.5,
      u16: 1.5,
      u32: 1.5,
      u64: 1.5,
      typedInt32: 1.5,
      typedUint32: 1.5,
      typedFloat: 1.5,
      f32: 1.5,
    },
  ],
};

const stringRow: Spec = {
  valid: {
    stamp: "2026-01-01T00:00:00Z",
    stamp3: "2026-01-01T00:00:00.123Z",
    day: "2026-01-01",
    id: "123e4567-e89b-12d3-a456-426614174000",
    mail: "user@example.com",
    amount: "12.50",
  },
  edges: {
    stamp: DATE_TIME_EDGES,
    stamp3: DATE_TIME_EDGES,
    day: [
      " ",
      "x",
      "2026-13-45",
      "2026-02-30",
      "2026-02-29",
      "2024-02-29",
      "2026-1-1",
      "20260101",
      "2026-01-01T00:00:00Z",
      "0000-01-01",
      "0000-00-00",
      "9999-12-31",
      "2026-00-10",
      "2026-01-00",
      "2026-01-32",
      " 2026-01-01",
      "2026-01-01 ",
      "2026-01-01\n",
      "+2026-01-01",
      new Date(0),
    ],
    id: [
      " ",
      "x",
      "123E4567-E89B-12D3-A456-426614174000",
      "123e4567e89b12d3a456426614174000",
      "{123e4567-e89b-12d3-a456-426614174000}",
      "urn:uuid:123e4567-e89b-12d3-a456-426614174000",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "123e4567-e89b-02d3-a456-426614174000",
      "123e4567-e89b-12d3-c456-426614174000",
      "g23e4567-e89b-12d3-a456-426614174000",
      "123e4567-e89b-12d3-a456-42661417400",
      "123e4567-e89b-12d3-a456-4266141740000",
      " 123e4567-e89b-12d3-a456-426614174000",
      "123e4567-e89b-12d3-a456-426614174000\n",
    ],
    mail: [
      " ",
      "x",
      "a@b",
      "a@b.c",
      "a@b.co",
      "@example.com",
      "user@",
      "user @example.com",
      "user@exam ple.com",
      "user@example..com",
      "user@.example.com",
      "user@example.com.",
      "User@Example.COM",
      "user+tag@example.com",
      "first.last@example.com",
      ".user@example.com",
      "user.@example.com",
      "us..er@example.com",
      '"quoted"@example.com',
      "user@[127.0.0.1]",
      "user@127.0.0.1",
      "\u65E5\u672C\u8A9E@example.com",
      "user@\u4F8B\u3048.jp",
      "user@example.com\n",
      " user@example.com",
      "user@-example.com",
      `${"a".repeat(64)}@example.com`,
      `${"a".repeat(65)}@example.com`,
      "user@@example.com",
      "user@example@com",
    ],
    amount: DECIMAL_EDGES,
  },
  extra: [
    {
      stamp: "2026-01-01T00:00:00+05:30",
      stamp3: "2026-12-31T23:59:59.999Z",
      day: "2024-02-29",
      id: "00000000-0000-0000-0000-000000000000",
      mail: "a@b.co",
      amount: "-0.01",
    },
    {
      stamp: "",
      stamp3: "",
      day: "",
      id: "",
      mail: "",
      amount: "",
    },
  ],
};

const optionalRow: Spec = {
  valid: {
    optText: "a",
    optCount: 1,
    nullableText: "b",
    nullableCount: 2,
    undefText: "c",
    undefCount: 3,
  },
  edges: {
    optText: STRING_EDGES,
    optCount: COUNT_EDGES,
    nullableText: STRING_EDGES,
    nullableCount: COUNT_EDGES,
    undefText: STRING_EDGES,
    undefCount: COUNT_EDGES,
  },
  extra: [
    // only what the type spells as required
    { nullableText: null, nullableCount: null },
    { nullableText: "b", nullableCount: 2 },
    {
      nullableText: null,
      nullableCount: null,
      undefText: undefined,
      undefCount: undefined,
    },
    {
      optText: undefined,
      optCount: undefined,
      nullableText: null,
      nullableCount: null,
      undefText: undefined,
      undefCount: undefined,
    },
    // everything set to null
    {
      optText: null,
      optCount: null,
      nullableText: null,
      nullableCount: null,
      undefText: null,
      undefCount: null,
    },
    // empty strings and zero are values, not absences
    {
      optText: "",
      optCount: 0,
      nullableText: "",
      nullableCount: 0,
      undefText: "",
      undefCount: 0,
    },
  ],
};

const collectionRow: Spec = {
  valid: {
    names: ["a", "b"],
    matrix: [[1, 2], [3]],
    point: [1, 2],
    scores: { a: 1, b: 2 },
    info: { label: "l", weight: 1 },
    items: [{ name: "n", qty: 1 }],
  },
  edges: {
    names: [
      [""],
      ["a", 1],
      [null],
      [undefined],
      [["a"]],
      ["a", {}],
      "a",
      { 0: "a", length: 1 },
      new Array(2),
      ["a", , "b"], // eslint-disable-line no-sparse-arrays
      new Set(["a"]),
      Object.assign(["a"], { extra: 1 }),
    ],
    matrix: [
      [[]],
      [1, 2],
      [[1], "x"],
      [["1"]],
      [[NaN]],
      [[Infinity]],
      [[1, null]],
      [[1, undefined]],
      [[[1]]],
      new Array(1),
      [new Array(1)],
      { 0: [1], length: 1 },
    ],
    point: [
      [1],
      [1, 2, 3],
      ["1", 2],
      [1, "2"],
      [NaN, 1],
      [1, Infinity],
      [-0, -0],
      [1, null],
      [1, undefined],
      [[1, 2]],
      { 0: 1, 1: 2, length: 2 },
      "ab",
      new Array(2),
      Object.assign([1, 2], { _clickhouse_mapped_type: "Point" }),
      Object.assign([1, 2], { _clickhouse_mapped_type: "Ring" }),
      Object.assign([1, 2], { extra: 1 }),
    ],
    scores: [
      { a: 1 },
      { a: "1" },
      { a: NaN },
      { a: Infinity },
      { a: null },
      { a: undefined },
      { a: 1, b: {} },
      { a: 1n },
      { "": 1 },
      [1],
      new Map([["a", 1]]),
      Object.assign(Object.create(null), { a: 1 }),
      // inherited keys are not enumerated
      Object.create({ a: "inherited" }),
      // an own key named __proto__
      JSON.parse('{"__proto__": 1}'),
      JSON.parse('{"__proto__": "x"}'),
      { a: 1, [Symbol.for("s")]: "x" },
      new Date(0),
    ],
    info: [
      { label: "x" },
      { weight: 1 },
      { label: "x", weight: 1 },
      { label: "x", weight: 1, extra: true },
      { label: 1, weight: 1 },
      { label: "x", weight: "1" },
      { label: "x", weight: NaN },
      { label: null, weight: 1 },
      { label: "x", weight: null },
      [{ label: "x", weight: 1 }],
      new Date(0),
    ],
    items: [
      [{ name: "n", qty: 1 }, { name: "m" }],
      [{}],
      [null],
      [undefined],
      [[]],
      [{ name: "n", qty: 1, extra: 1 }],
      [{ name: 1, qty: 1 }],
      [{ name: "n", qty: "1" }],
      [{ name: "n", qty: NaN }],
      [{ name: "n", qty: 1 }, 1],
      "x",
      new Array(1),
      { 0: { name: "n", qty: 1 }, length: 1 },
    ],
  },
  extra: [
    {
      names: [],
      matrix: [],
      point: [0, 0],
      scores: {},
      info: { label: "", weight: 0 },
      items: [],
    },
    {
      names: [""],
      matrix: [[]],
      point: [-1.5, 1e308],
      scores: { "": 0 },
      info: { label: "", weight: -0 },
      items: [{ name: "", qty: 0 }],
    },
  ],
};

const enumRow: Spec = {
  valid: { color: Color.Green, level: Level.Mid, mode: "auto" },
  edges: {
    color: [
      Color.Red,
      Color.Blue,
      "Red",
      "RED",
      "Green",
      "purple",
      " red",
      "red ",
      "red\n",
      "Color.Red",
      2,
      new String("red"),
    ],
    level: [
      Level.Low,
      Level.High,
      3,
      -1,
      1.5,
      NaN,
      Infinity,
      -0,
      2 ** 32,
      "0",
      "2",
      "Low",
      "Mid",
      "High",
      1n,
      new Number(1),
    ],
    mode: [
      "fast",
      "slow",
      "FAST",
      "Fast",
      "medium",
      " fast",
      "fast ",
      "fast|slow",
      "fast\n",
      new String("fast"),
    ],
  },
  extra: [
    { color: Color.Red, level: Level.Low, mode: "fast" },
    { color: Color.Blue, level: Level.High, mode: "slow" },
    { color: "x", level: 9, mode: "y" },
    { color: 0, level: "red", mode: 1 },
  ],
};

const computedRow: Spec = {
  valid: { id: "abc", withDefault: 1, aliased: "ABC", materialized: 3 },
  edges: {
    id: STRING_EDGES,
    withDefault: COUNT_EDGES,
    aliased: STRING_EDGES,
    materialized: COUNT_EDGES,
  },
  extra: [
    // what an insert looks like: only what the caller supplies
    { id: "abc" },
    { id: "abc", withDefault: 1 },
    { id: "abc", aliased: "ABC" },
    { id: "abc", materialized: 3 },
    // omit the DEFAULT field (the missing-field row above covers leaving it
    // out), or set it to undefined or null
    { id: "abc", aliased: "ABC", materialized: 3, withDefault: undefined },
    { id: "abc", aliased: "ABC", materialized: 3, withDefault: null },
    // the computed fields carry junk
    { id: "abc", aliased: 1, materialized: "x" },
    { id: "abc", aliased: null, materialized: null },
    { id: "abc", withDefault: 1, aliased: {}, materialized: [] },
    // the DEFAULT field carries junk, the computed ones are absent
    { id: "abc", withDefault: "x" },
    { id: "abc", withDefault: null },
    { id: "abc", withDefault: undefined },
    { id: "abc", withDefault: NaN },
    // the required field is absent
    { aliased: "ABC", materialized: 3 },
    { withDefault: 1 },
    { id: 1 },
    { id: null },
  ],
};

const jsonRow: Spec = {
  valid: { payload: { a: 1, b: ["x", { c: null }] } },
  edges: {
    payload: [
      { a: 1 },
      { a: undefined },
      { a: NaN },
      { a: { b: { c: { d: [] } } } },
      [1],
      "x",
      new Date(0),
      new Map(),
      new Set(),
      Object.create(null),
      Object.assign(new Instance(), { a: 1 }),
      () => ({}),
      1n,
      { _clickhouse_mapped_type: "JSON" },
      { _clickhouse_mapped_type: "nope" },
      { _clickhouse_mapped_type: 1 },
      { _clickhouse_mapped_type: null },
      { _clickhouse_mapped_type: undefined },
      { _clickhouse_json_settings: {} },
      { _clickhouse_json_settings: null },
      { _clickhouse_json_settings: "x" },
      { _clickhouse_json_settings: [] },
      { _clickhouse_json_settings: { maxDynamicPaths: 5 } },
      { _clickhouse_json_settings: { maxDynamicPaths: undefined } },
      { _clickhouse_json_settings: { maxDynamicTypes: 1 } },
      { _clickhouse_json_settings: { skipPaths: [] } },
      { _clickhouse_json_settings: { skipPaths: ["a"] } },
      { _clickhouse_json_settings: { skipRegexes: [] } },
      { _clickhouse_json_settings: { skipRegexes: ["a"] } },
      { _clickhouse_json_settings: { other: 1 } },
    ],
  },
  extra: [
    { payload: { _clickhouse_mapped_type: "JSON", a: 1 } },
    { payload: { nested: { list: [1, "2", null, true, {}] } }, other: 1 },
  ],
};

export const PARITY_ROWS: Readonly<Record<string, readonly unknown[]>> = {
  CollectionRow: build(collectionRow),
  ComputedRow: build(computedRow),
  EnumRow: build(enumRow),
  IntRow: build(intRow),
  JsonRow: build(jsonRow),
  OptionalRow: build(optionalRow),
  ScalarRow: build(scalarRow),
  StringRow: build(stringRow),
};

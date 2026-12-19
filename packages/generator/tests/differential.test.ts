import { expect } from "chai";
import * as path from "node:path";
import { inspect } from "node:util";
import type { Column } from "@typed-clickhouse/lib/dataModels/dataModelTypes";
// The closures the generated checks must agree with, from lib's source: the
// generator itself never loads them.
import {
  compileValidators,
  toInsertableNode,
  type ExpressionSource,
  type PropertyNode,
  type TagCheck,
  type ValidationNode,
} from "../../lib/src/validation";
import { PARITY_ROWS } from "../../lib/tests/parity/rows";
import { emitGeneratedFile, type GeneratedEntry } from "../src/emit";
import { loadModels } from "./helpers/fixtures";
import { toRuntimeNode } from "./helpers/runtimeNode";

// The generated `is` and `insertIs` must give the verdict of the closures
// `compileValidators` builds from the same tree, on every input: otherwise
// `is` and `validate` would contradict each other. The trees are the node and
// tag kinds lib's validation-compile tests cover, with real `$input` sources
// for their expression checks, since the generated code is written from the
// source.

type Node = ValidationNode<ExpressionSource>;

const str: Node = { kind: "string", tags: [] };
const num: Node = { kind: "number", tags: [] };
const bool: Node = { kind: "boolean", tags: [] };
const bigint: Node = { kind: "bigint", tags: [] };
const nullNode: Node = { kind: "null" };
const undef: Node = { kind: "undefined" };
const anyNode: Node = { kind: "any" };
const dateNode: Node = { kind: "date" };

const required = (
  name: string,
  node: Node,
): PropertyNode<ExpressionSource> => ({
  name,
  optional: false,
  node,
});
const optionalProp = (
  name: string,
  node: Node,
): PropertyNode<ExpressionSource> => ({ name, optional: true, node });
const obj = (
  properties: readonly PropertyNode<ExpressionSource>[],
  index: Node | undefined = undefined,
): Node => ({ kind: "object", properties, index });
const arr = (element: Node, tags: TagCheck<ExpressionSource>[] = []): Node => ({
  kind: "array",
  element,
  tags,
});
const tuple = (elements: Node[], rest: Node | undefined = undefined): Node => ({
  kind: "tuple",
  elements,
  rest,
});
const union = (...members: Node[]): Node => ({ kind: "union", members });
const literal = (value: string | number | boolean | bigint): Node => ({
  kind: "literal",
  value,
});
const expression = (source: string): TagCheck<ExpressionSource> => ({
  kind: "expression",
  source,
  expected: source,
});
const internal = (
  name: Extract<TagCheck<ExpressionSource>, { kind: "internal" }>["name"],
): TagCheck<ExpressionSource> => ({ kind: "internal", name, expected: name });

/** A column as the generator writes one, with the given fields. */
const column = (name: string, fields: Partial<Column> = {}): Column =>
  ({
    name,
    data_type: "String",
    primary_key: false,
    required: true,
    unique: false,
    default: null,
    materialized: null,
    alias: null,
    ttl: null,
    codec: null,
    annotations: [],
    comment: null,
    ...fields,
  }) as Column;

const PLAIN_COLUMNS = [column("id")];

/** { name: string; count?: number; items: [string, number][] } */
const rowNode = obj([
  required("name", str),
  optionalProp("count", num),
  required("items", arr(tuple([str, num]))),
]);
const validRow = { name: "a", count: 1, items: [["x", 1]] };

/**
 * Names that need bracket access, or that every object already has: a read of
 * `__proto__` or `constructor` finds the prototype's when the row has none of
 * its own.
 */
const SPECIAL_PROPERTIES = [
  required("__proto__", union(obj([]), nullNode)),
  optionalProp("constructor", str),
  required("class", num),
  required("a-b", str),
  required("q'uote", bool),
  required("0", num),
  required("a\u2028b", str),
];

/** Each special name as an own, enumerable property. */
function specialRow(fields: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(row, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return row;
}

// `["__proto__"]`, not `__proto__:`, which would set the prototype. The row
// needs a `constructor` of its own: the one every object inherits is a
// function, not a string.
const SPECIAL_VALID = {
  ["__proto__"]: {},
  constructor: "c",
  class: 1,
  "a-b": "x",
  "q'uote": true,
  "0": 2,
  "a\u2028b": "y",
};

interface Case {
  readonly name: string;
  readonly tree: Node;
  readonly columns: readonly Column[];
  /** Inputs this tree accepts, so its verdicts are not all `false`. */
  readonly accepts: readonly unknown[];
}

const plain = (
  name: string,
  tree: Node,
  accepts: readonly unknown[],
): Case => ({ name, tree, columns: PLAIN_COLUMNS, accepts });

/** `{ a, b, c ALIAS, d MATERIALIZED, e DEFAULT }`, as toInsertableNode's tests. */
const COMPUTED_COLUMNS = [
  column("a"),
  column("b"),
  column("c", { alias: "upper(a)" }),
  column("d", { materialized: "length(a)" }),
  column("e", { default: "0" }),
];

const CASES: readonly Case[] = [
  // compileValidators: is
  plain("row", rowNode, [validRow]),
  plain("one string", obj([required("a", str)]), [{ a: "x" }]),
  plain("empty object", obj([]), [{}]),
  plain(
    "keys that are not identifiers",
    obj([required("weird key", num), required("class", num)]),
    [{ "weird key": 1, class: 2 }],
  ),
  plain("array property", obj([required("list", arr(num))]), [{ list: [1] }]),
  plain(
    "three properties",
    obj([required("a", str), required("b", num), required("c", bool)]),
    [{ a: "x", b: 1, c: true }],
  ),
  plain("tuple property", obj([required("t", tuple([num, num]))]), [
    { t: [1, 2] },
  ]),
  plain(
    "int32 property",
    obj([required("n", { kind: "number", tags: [internal("isTypeInt32")] })]),
    [{ n: 1 }],
  ),
  plain("union property", obj([required("u", union(str, num))]), [{ u: 1 }]),
  plain(
    "format properties",
    obj([
      required("id", { kind: "string", tags: [internal("isFormatUuid")] }),
      optionalProp("at", {
        kind: "string",
        tags: [internal("isFormatDateTime")],
      }),
    ]),
    [
      {
        id: "123e4567-e89b-12d3-a456-426614174000",
        at: "2026-01-01T00:00:00Z",
      },
    ],
  ),
  plain(
    "T | null property",
    obj([required("n", union(nullNode, obj([required("a", num)])))]),
    [{ n: null }],
  ),
  // tag checks
  plain("Minimum<0>", { kind: "number", tags: [expression("$input >= 0")] }, [
    0,
  ]),
  plain("int32", { kind: "number", tags: [internal("isTypeInt32")] }, [1]),
  plain("uuid", { kind: "string", tags: [internal("isFormatUuid")] }, [
    "123e4567-e89b-12d3-a456-426614174000",
  ]),
  plain(
    "every tag, in order",
    {
      kind: "string",
      tags: [
        expression("$input.length >= 1"),
        expression("$input.length <= 3"),
        expression('$input !== "xx"'),
      ],
    },
    ["ab"],
  ),
  plain(
    "Pattern",
    {
      kind: "string",
      tags: [expression('RegExp("^[a-z]+\\\\d?$").test($input)')],
    },
    ["ab1"],
  ),
  plain("MinItems<2>", arr(num, [expression("$input.length >= 2")]), [[1, 2]]),
  // kinds
  plain("number", num, [1.5]),
  plain("uint32", { kind: "number", tags: [internal("isTypeUint32")] }, [1]),
  plain("float", { kind: "number", tags: [internal("isTypeFloat")] }, [1.5]),
  plain("uint64", { kind: "number", tags: [internal("isTypeUint64")] }, [1]),
  plain("string", str, [""]),
  plain("boolean", bool, [false]),
  plain("bigint", bigint, [1n]),
  plain("date", dateNode, [new Date(0)]),
  plain("null", nullNode, [null]),
  plain("undefined", undef, [undefined]),
  plain("any", anyNode, [0]),
  plain(
    "literals",
    union(literal("fast"), literal(1), literal(true), literal(10n)),
    ["fast", 10n],
  ),
  plain(
    "T | null and T | undefined properties",
    obj([
      required("a", union(str, nullNode)),
      required("b", union(str, undef)),
    ]),
    [{ a: null }],
  ),
  plain("array", arr(num), [[1, 2]]),
  plain("tuple", tuple([num, str]), [[1, "a"]]),
  plain("tuple with a rest", tuple([str], num), [["a", 1, 2]]),
  plain("tuple with an optional head", tuple([union(str, undef)], num), [[]]),
  plain("object", obj([required("a", num)]), [{ a: 1 }]),
  plain("length property", obj([required("length", num)]), [[]]),
  plain("optional property", obj([optionalProp("a", num)]), [{}]),
  plain(
    "required property that takes undefined",
    obj([required("a", union(num, undef))]),
    [{}],
  ),
  plain("index signature", obj([], num), [{ a: 1 }]),
  plain("index and a property", obj([required("id", str)], num), [
    { id: "x", a: 1 },
  ]),
  plain(
    "index of any and a property of any",
    obj([required("x", anyNode)], anyNode),
    [{}],
  ),
  plain("union", union(str, num, nullNode), ["a"]),
  plain(
    "union of objects",
    union(
      obj([required("kind", literal("a")), required("x", num)]),
      obj([required("kind", literal("b")), required("y", str)]),
    ),
    [{ kind: "b", y: "s" }],
  ),
  // property names
  plain("special names", obj(SPECIAL_PROPERTIES), [specialRow(SPECIAL_VALID)]),
  plain("special names and an index", obj(SPECIAL_PROPERTIES, str), [
    specialRow({ ...SPECIAL_VALID, other: "z" }),
  ]),
  // the insert rule
  {
    name: "computed and defaulted columns",
    tree: obj([
      required("a", str),
      required("b", num),
      required("c", str),
      required("d", num),
      required("e", num),
    ]),
    columns: COMPUTED_COLUMNS,
    accepts: [{ a: "x", b: 1, c: "y", d: 2, e: 3 }],
  },
  {
    name: "a nested property named like a DEFAULT root column",
    tree: obj([
      required("e", num),
      required("inner", obj([required("e", num)])),
    ]),
    columns: [column("e", { default: "0" }), column("inner")],
    accepts: [{ e: 1, inner: { e: 2 } }],
  },
  {
    name: "a union of objects with a DEFAULT column",
    tree: union(
      obj([required("kind", literal("a")), required("x", num)]),
      obj([required("kind", literal("b")), required("x", str)]),
    ),
    columns: [column("kind"), column("x", { default: "0" })],
    accepts: [{ kind: "a", x: 1 }],
  },
];

class Instance {}

class WithGetters {
  get name(): string {
    return "a";
  }
  get items(): unknown[] {
    return [["x", 1]];
  }
}

/** The inputs of lib's validation-compile tests, and the edge cases. */
const BASE_INPUTS: readonly unknown[] = [
  validRow,
  { count: 1, items: [] },
  { name: "a", items: [] },
  { name: "a", count: undefined, items: [] },
  { name: "a", count: null, items: [] },
  { ...validRow, extra: true },
  { ...validRow, count: "1" },
  { name: "a", items: [["x", "y"]] },
  { name: "a", items: [["x"]] },
  { name: "a", items: [["x", 1, 2]] },
  {
    name: "a",
    items: [
      ["x", 1],
      ["y", "z"],
    ],
  },
  { name: 1, items: [] },
  { name: "a", items: "no" },
  null,
  undefined,
  0,
  1,
  -1,
  2 ** 31,
  2 ** 32,
  2 ** 53,
  -(2 ** 31) - 1,
  1.5,
  0.5,
  3.5e38,
  -3.5e38,
  1e-50,
  NaN,
  Infinity,
  -Infinity,
  -0,
  "",
  "x",
  "xx",
  "ab",
  "abcd",
  "ab1",
  "ab12",
  "1",
  "fast",
  "slow",
  "nope",
  "123e4567-e89b-12d3-a456-426614174000",
  "2026-01-01T00:00:00Z",
  true,
  false,
  1n,
  10n,
  -10n,
  new Number(1),
  new String("x"),
  () => validRow,
  new Date(0),
  new Date("x"),
  Object.create(Date.prototype),
  { getTime: () => 0 },
  new Map([["a", "x"]]),
  new Set([1]),
  {},
  { a: 1 },
  { a: "x" },
  { a: 1, b: 2 },
  { a: 1, b: "x" },
  { a: undefined },
  { a: null },
  { a: null, b: undefined },
  { b: "x" },
  { a: "x", b: 1, c: true },
  { a: 1, b: "x", c: true },
  { a: "x", b: 1 },
  { a: "x", b: 1, e: 5 },
  { a: "x", b: 1, e: "no" },
  { a: "x", b: 1, c: 123 },
  { a: "x", b: 1, c: "y", d: 2, e: 3 },
  { b: 1 },
  { id: "123e4567-e89b-12d3-a456-426614174000" },
  { id: "123e4567-e89b-12d3-a456-426614174000", at: "nope" },
  { id: "123e4567-e89b-12d3-a456-426614174000", at: 1 },
  { "weird key": "x", class: "y" },
  { "weird key": 1, class: 2 },
  { list: [1, 2, "three", 4, "five"] },
  { list: [1, 2] },
  { list: [1, , 3] },
  { t: [1] },
  { t: [1, 2] },
  { t: [1, 2, 3] },
  { n: 1 },
  { n: 1.5 },
  { n: "x" },
  { n: NaN },
  { n: Infinity },
  { n: -0 },
  { n: 2 ** 31 },
  { n: null },
  { n: { a: 1 } },
  { n: { a: "x" } },
  { u: true },
  { u: "s" },
  { u: 1 },
  { kind: "a", x: 1 },
  { kind: "a", x: "s" },
  { kind: "b", y: "s" },
  { kind: "b", x: "s" },
  { kind: "a", y: "s" },
  { kind: "a" },
  { kind: "c" },
  { id: "x", a: 1 },
  { id: "x", a: "y" },
  { id: "x", a: undefined },
  { id: 1 },
  { x: undefined },
  { e: 1, inner: { e: 2 } },
  { e: 1, inner: {} },
  { inner: { e: 2 } },
  { inner: {} },
  { e: "x", inner: { e: 2 } },
  [],
  [1],
  [1, 2],
  [1, "2"],
  [1, , 3],
  [, "a"],
  ["a", , 1],
  [, ,],
  [1, "a"],
  [1, "a", 2],
  ["a", 1],
  ["a"],
  ["a", 1, 2, 3],
  ["a", 1, "x"],
  [undefined, 1],
  [["x", 1]],
  { length: 0 },
  { 0: 1, 1: "a", length: 2 },
  Object.assign([1], { extra: "x" }),
  Object.assign([], { a: 1 }),
  Object.assign([], { length: 3 }),
  Object.create({ a: 1 }),
  Object.create({ name: "a", items: [] }),
  Object.create(null),
  new Instance(),
  new WithGetters(),
  specialRow(SPECIAL_VALID),
  specialRow({ ...SPECIAL_VALID, other: "z" }),
  specialRow({ ...SPECIAL_VALID, other: 1 }),
  specialRow({ ...SPECIAL_VALID, ["__proto__"]: null }),
  specialRow({ ...SPECIAL_VALID, ["__proto__"]: 5 }),
  specialRow({ ...SPECIAL_VALID, constructor: undefined }),
  // no `constructor` of its own: the inherited one is read, and refused
  specialRow({
    ["__proto__"]: {},
    class: 1,
    "a-b": "x",
    "q'uote": true,
    "0": 2,
    "a\u2028b": "y",
  }),
  specialRow({ ...SPECIAL_VALID, constructor: 1 }),
  specialRow({ ...SPECIAL_VALID, "q'uote": "no" }),
  specialRow({ ...SPECIAL_VALID, "a\u2028b": 1 }),
  specialRow({ ...SPECIAL_VALID, "0": "2" }),
  { ...SPECIAL_VALID },
  Object.assign(Object.create(null), SPECIAL_VALID),
  Object.assign(Object.create(null), { class: 1 }),
];

/** Every row of the parity corpus, whatever interface it was written for. */
const PARITY_INPUTS: readonly unknown[] = Object.values(PARITY_ROWS).flat();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

/**
 * `value` and, for a plain object, the same fields on other shapes of object:
 * read through getters (that return the same value on every read), with no
 * prototype, on a class instance, and inherited.
 */
function shapes(value: unknown): unknown[] {
  if (!isPlainObject(value)) return [value];
  const entries = Object.entries(value);
  const getters = Object.defineProperties(
    {},
    Object.fromEntries(
      entries.map(([name, field]) => [
        name,
        { get: () => field, enumerable: true, configurable: true },
      ]),
    ),
  );
  const own = (target: object): object => {
    for (const [name, field] of entries) {
      Object.defineProperty(target, name, {
        value: field,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return target;
  };
  return [
    value,
    getters,
    own(Object.create(null)),
    own(new Instance()),
    Object.create(value),
  ];
}

const CASE_INPUTS: readonly unknown[] = CASES.flatMap((c) => c.accepts);

const INPUTS: readonly unknown[] = [
  ...BASE_INPUTS,
  ...CASE_INPUTS,
  ...PARITY_INPUTS,
].flatMap(shapes);

const describeInput = (input: unknown): string =>
  inspect(input, { depth: 4, breakLength: Infinity, compact: true });

describe("generated checks against the closures", function () {
  let models: Record<string, any>;

  before(function () {
    const entries: GeneratedEntry[] = CASES.map((c) => ({
      kind: "table",
      key: c.name,
      columns: c.columns,
      validation: c.tree,
      rowTypeImport: undefined,
    }));
    models = loadModels(
      emitGeneratedFile(entries, {
        generatedFilePath: path.resolve(
          "/tch-differential/app/tch.generated.ts",
        ),
        esm: false,
      }),
    );
  });

  for (const c of CASES) {
    it(`${c.name}: is and the insert check`, function () {
      const entry = models[c.name];
      const closures = {
        is: compileValidators<unknown>(toRuntimeNode(c.tree)).is,
        insert: compileValidators<unknown>(
          toRuntimeNode(toInsertableNode(c.tree, c.columns)),
        ).is,
      };
      const generated = {
        is: entry.is as (input: unknown) => unknown,
        insert: (entry.insertIs ?? entry.is) as (input: unknown) => unknown,
      };

      const mismatches: string[] = [];
      const verdicts = new Set<unknown>();
      for (const input of INPUTS) {
        for (const set of ["is", "insert"] as const) {
          const want = closures[set](input);
          const got = generated[set](input);
          verdicts.add(got);
          if (got !== want) {
            mismatches.push(
              `${set}: the closures said ${want}, the generated check ${String(got)}: ${describeInput(input)}`,
            );
          }
        }
      }
      expect(mismatches, mismatches.join("\n")).to.deep.equal([]);
      for (const input of c.accepts) {
        expect(generated.is(input), describeInput(input)).to.equal(true);
      }
      if (c.tree.kind !== "any") {
        expect(
          [...verdicts].sort(),
          "accepts some input and refuses some",
        ).to.deep.equal([false, true]);
      }
    });
  }

  it("writes insertIs exactly for the cases with a computed or defaulted column", function () {
    const withInsertIs = CASES.filter((c) => "insertIs" in models[c.name]).map(
      (c) => c.name,
    );
    expect(withInsertIs).to.deep.equal([
      "computed and defaulted columns",
      "a nested property named like a DEFAULT root column",
      "a union of objects with a DEFAULT column",
    ]);
  });

  it("keeps a nested property named like a DEFAULT root column required", function () {
    const { insertIs } =
      models["a nested property named like a DEFAULT root column"];
    expect(insertIs({ inner: { e: 2 } })).to.equal(true);
    expect(insertIs({ inner: {} })).to.equal(false);
    expect(insertIs({ e: 1, inner: {} })).to.equal(false);
  });
});

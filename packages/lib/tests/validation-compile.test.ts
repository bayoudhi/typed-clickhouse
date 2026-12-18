import { expect } from "chai";
import type { Column } from "../src/dataModels/dataModelTypes";
import type { ValidationNode } from "../src/validation/ir";
import { compileValidators } from "../src/validation/compile";
import { toInsertableNode } from "../src/validation/insertable";
import { TypeGuardError } from "../src/validation/typeGuardError";

// Hand-written trees: the generator that emits them comes later, so these pin
// the runtime half on its own.

const str: ValidationNode = { kind: "string", tags: [] };
const num: ValidationNode = { kind: "number", tags: [] };
const bool: ValidationNode = { kind: "boolean", tags: [] };
const nullNode: ValidationNode = { kind: "null" };
const undef: ValidationNode = { kind: "undefined" };
const anyNode: ValidationNode = { kind: "any" };
const dateNode: ValidationNode = { kind: "date" };

const required = (name: string, node: ValidationNode) => ({
  name,
  optional: false,
  node,
});
const optionalProp = (name: string, node: ValidationNode) => ({
  name,
  optional: true,
  node,
});
const obj = (
  properties: {
    name: string;
    optional: boolean;
    node: ValidationNode;
  }[],
  index: ValidationNode | undefined = undefined,
): ValidationNode => ({ kind: "object", properties, index });
const arr = (element: ValidationNode): ValidationNode => ({
  kind: "array",
  element,
  tags: [],
});
const union = (...members: ValidationNode[]): ValidationNode => ({
  kind: "union",
  members,
});

/** { name: string; count?: number; items: [string, number][] } */
const rowNode = obj([
  required("name", str),
  optionalProp("count", num),
  required(
    "items",
    arr({ kind: "tuple", elements: [str, num], rest: undefined }),
  ),
]);
const validRow = { name: "a", count: 1, items: [["x", 1]] };

describe("compileValidators", () => {
  describe("is", () => {
    const { is } = compileValidators<unknown>(rowNode);

    it("accepts a valid value", () => {
      expect(is(validRow)).to.equal(true);
    });

    it("rejects a missing required property", () => {
      expect(is({ count: 1, items: [] })).to.equal(false);
    });

    it("allows an optional property to be missing or undefined", () => {
      expect(is({ name: "a", items: [] })).to.equal(true);
      expect(is({ name: "a", count: undefined, items: [] })).to.equal(true);
    });

    it("rejects null for an optional property", () => {
      expect(is({ name: "a", count: null, items: [] })).to.equal(false);
    });

    it("allows extra properties", () => {
      expect(is({ ...validRow, extra: true })).to.equal(true);
    });

    it("rejects a malformed nested tuple", () => {
      expect(is({ name: "a", items: [["x", "y"]] })).to.equal(false);
      expect(is({ name: "a", items: [["x"]] })).to.equal(false);
      expect(is({ name: "a", items: [["x", 1, 2]] })).to.equal(false);
    });

    it("rejects values that are not objects", () => {
      for (const value of [null, undefined, 0, "x", true, 1n, () => validRow]) {
        expect(is(value), String(value)).to.equal(false);
      }
    });
  });

  describe("validate", () => {
    it("reports the path, expected type and value", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("a", str)]),
      );
      expect(validate({ a: 1 })).to.deep.equal({
        success: false,
        errors: [{ path: "$input.a", expected: "string", value: 1 }],
        data: { a: 1 },
      });
    });

    it("returns the input on failure too, as typia's IValidation.IFailure does", () => {
      const { validate } = compileValidators<unknown>(rowNode);
      const input = { ...validRow, count: "1" };
      const result = validate(input);
      expect(result.success).to.equal(false);
      expect(result.data).to.equal(input);
    });

    it("returns the input on success", () => {
      const { validate } = compileValidators<unknown>(rowNode);
      const result = validate(validRow);
      expect(result.success).to.equal(true);
      expect(result.data).to.equal(validRow);
      expect(result.errors).to.equal(undefined);
    });

    it("reports a root that is not an object at $input", () => {
      const { validate } = compileValidators<unknown>(obj([]));
      const result = validate(null);
      expect(result.success).to.equal(false);
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].path).to.equal("$input");
      expect(result.errors![0].value).to.equal(null);
    });

    it("quotes keys that are not identifiers", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("weird key", num), required("class", num)]),
      );
      const result = validate({ "weird key": "x", class: "y" });
      expect(result.errors!.map((e) => e.path)).to.deep.equal([
        '$input["weird key"]',
        '$input["class"]',
      ]);
    });

    it("indexes array items", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("list", arr(num))]),
      );
      const result = validate({ list: [1, 2, "three", 4, "five"] });
      expect(result.errors).to.deep.equal([
        { path: "$input.list[2]", expected: "number", value: "three" },
        { path: "$input.list[4]", expected: "number", value: "five" },
      ]);
    });

    it("reports every failing property, in declaration order", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("a", str), required("b", num), required("c", bool)]),
      );
      const result = validate({ a: 1, b: "x", c: true });
      expect(result.errors!.map((e) => e.path)).to.deep.equal([
        "$input.a",
        "$input.b",
      ]);
    });

    it("reports a missing property with an undefined value", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("a", str)]),
      );
      expect(validate({}).errors).to.deep.equal([
        { path: "$input.a", expected: "string", value: undefined },
      ]);
    });

    it("reports nested tuple elements by index", () => {
      const { validate } = compileValidators<unknown>(rowNode);
      const result = validate({
        name: "a",
        items: [
          ["x", 1],
          ["y", "z"],
        ],
      });
      expect(result.errors).to.deep.equal([
        { path: "$input.items[1][1]", expected: "number", value: "z" },
      ]);
    });

    it("reports a wrong tuple length at the tuple", () => {
      const { validate } = compileValidators<unknown>(
        obj([
          required("t", {
            kind: "tuple",
            elements: [num, num],
            rest: undefined,
          }),
        ]),
      );
      const result = validate({ t: [1] });
      expect(result.errors).to.have.length(1);
      expect(result.errors![0].path).to.equal("$input.t");
      expect(result.errors![0].expected).to.equal("[number, number]");
    });

    it("reports the failing tag, not the kind, when the kind matches", () => {
      const { validate } = compileValidators<unknown>(
        obj([
          required("n", {
            kind: "number",
            tags: [
              {
                kind: "internal",
                name: "isTypeInt32",
                expected: 'Type<"int32">',
              },
            ],
          }),
        ]),
      );
      expect(validate({ n: 1.5 }).errors).to.deep.equal([
        { path: "$input.n", expected: 'Type<"int32">', value: 1.5 },
      ]);
      expect(validate({ n: "x" }).errors).to.deep.equal([
        { path: "$input.n", expected: "number", value: "x" },
      ]);
    });

    it("describes a failed union with its members", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("u", union(str, num))]),
      );
      expect(validate({ u: true }).errors).to.deep.equal([
        { path: "$input.u", expected: "(string | number)", value: true },
      ]);
    });

    it("reports inside T | null instead of at the union", () => {
      const { validate } = compileValidators<unknown>(
        obj([required("n", union(nullNode, obj([required("a", num)])))]),
      );
      expect(validate({ n: null }).success).to.equal(true);
      expect(validate({ n: { a: "x" } }).errors).to.deep.equal([
        { path: "$input.n.a", expected: "number", value: "x" },
      ]);
    });

    it("agrees with is on every value", () => {
      const { is, validate } = compileValidators<unknown>(rowNode);
      for (const value of [
        validRow,
        { ...validRow, count: null },
        { name: 1, items: [] },
        null,
        [],
        { name: "a", items: "no" },
      ]) {
        expect(validate(value).success, JSON.stringify(value)).to.equal(
          is(value),
        );
      }
    });
  });

  describe("assert", () => {
    const { assert } = compileValidators<unknown>(obj([required("a", str)]));

    it("returns the input on success", () => {
      const input = { a: "x" };
      expect(assert(input)).to.equal(input);
    });

    it("throws a TypeGuardError carrying the first failure", () => {
      let thrown: unknown;
      try {
        assert({ a: 1 });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(TypeGuardError);
      expect(thrown).to.be.instanceOf(Error);
      const guard = thrown as TypeGuardError;
      expect(guard.path).to.equal("$input.a");
      expect(guard.expected).to.equal("string");
      expect(guard.value).to.equal(1);
      expect(guard.name).to.equal("TypeGuardError");
      expect(guard.message).to.equal(
        "invalid type on $input.a, expect to be string",
      );
    });

    it("throws for the first of several failures", () => {
      const both = compileValidators<unknown>(
        obj([required("a", str), required("b", num)]),
      );
      expect(() => both.assert({ a: 1, b: "x" }))
        .to.throw(TypeGuardError)
        .with.property("path", "$input.a");
    });
  });

  describe("tag checks", () => {
    it("rejects a value an expression tag refuses", () => {
      const { is } = compileValidators<unknown>({
        kind: "number",
        tags: [
          {
            kind: "expression",
            source: "(x) => x >= 0",
            expected: "Minimum<0>",
            check: (x: number) => x >= 0,
          },
        ],
      });
      expect(is(1)).to.equal(true);
      expect(is(0)).to.equal(true);
      expect(is(-1)).to.equal(false);
    });

    it("rejects a value an internal tag refuses", () => {
      const { is } = compileValidators<unknown>({
        kind: "number",
        tags: [{ kind: "internal", name: "isTypeInt32", expected: "int32" }],
      });
      expect(is(1)).to.equal(true);
      expect(is(1.5)).to.equal(false);
      expect(is(2 ** 31)).to.equal(false);
    });

    it("applies string format tags", () => {
      const { is } = compileValidators<unknown>({
        kind: "string",
        tags: [{ kind: "internal", name: "isFormatUuid", expected: "uuid" }],
      });
      expect(is("123e4567-e89b-12d3-a456-426614174000")).to.equal(true);
      expect(is("nope")).to.equal(false);
      expect(is(5)).to.equal(false);
    });

    it("applies every tag, in order", () => {
      const calls: string[] = [];
      const tag = (name: string, result: boolean) => ({
        kind: "expression" as const,
        source: name,
        expected: name,
        check: () => {
          calls.push(name);
          return result;
        },
      });
      const { is } = compileValidators<unknown>({
        kind: "string",
        tags: [tag("first", true), tag("second", false), tag("third", true)],
      });
      expect(is("x")).to.equal(false);
      expect(calls).to.deep.equal(["first", "second"]);
    });

    it("applies array tags before the elements", () => {
      const { validate } = compileValidators<unknown>({
        kind: "array",
        element: num,
        tags: [
          {
            kind: "expression",
            source: "(x) => x.length >= 2",
            expected: "MinItems<2>",
            check: (x: unknown[]) => x.length >= 2,
          },
        ],
      });
      expect(validate([1, 2]).success).to.equal(true);
      expect(validate([1]).errors).to.deep.equal([
        { path: "$input", expected: "MinItems<2>", value: [1] },
      ]);
    });
  });

  describe("kinds, matched to typia 0.3.2", () => {
    const isOf = (node: ValidationNode) => compileValidators<unknown>(node).is;

    it("number accepts NaN, Infinity and -0 (typia only checks typeof)", () => {
      const is = isOf(num);
      expect(is(1.5)).to.equal(true);
      expect(is(NaN)).to.equal(true);
      expect(is(Infinity)).to.equal(true);
      expect(is(-Infinity)).to.equal(true);
      expect(is(-0)).to.equal(true);
      expect(is("1")).to.equal(false);
      expect(is(1n)).to.equal(false);
      expect(is(new Number(1))).to.equal(false);
    });

    it("an integer tag still rejects NaN and fractions", () => {
      const is = isOf({
        kind: "number",
        tags: [{ kind: "internal", name: "isTypeUint32", expected: "uint32" }],
      });
      expect(is(NaN)).to.equal(false);
      expect(is(Infinity)).to.equal(false);
      expect(is(0.5)).to.equal(false);
      expect(is(-0)).to.equal(true);
    });

    it("string, boolean and bigint check typeof", () => {
      expect(isOf(str)("")).to.equal(true);
      expect(isOf(str)(1)).to.equal(false);
      expect(isOf(str)(new String("x"))).to.equal(false);
      expect(isOf(bool)(false)).to.equal(true);
      expect(isOf(bool)(0)).to.equal(false);
      expect(isOf({ kind: "bigint", tags: [] })(1n)).to.equal(true);
      expect(isOf({ kind: "bigint", tags: [] })(1)).to.equal(false);
    });

    it("date accepts any Date, Invalid Date included", () => {
      const is = isOf(dateNode);
      expect(is(new Date(0))).to.equal(true);
      expect(is(new Date("x"))).to.equal(true);
      expect(is(Object.create(Date.prototype))).to.equal(true);
      expect(is("2026-01-01T00:00:00Z")).to.equal(false);
      expect(is(0)).to.equal(false);
      expect(is({ getTime: () => 0 })).to.equal(false);
    });

    it("null, undefined and any", () => {
      expect(isOf(nullNode)(null)).to.equal(true);
      expect(isOf(nullNode)(undefined)).to.equal(false);
      expect(isOf(undef)(undefined)).to.equal(true);
      expect(isOf(undef)(null)).to.equal(false);
      for (const value of [null, undefined, 0, "x", {}, []]) {
        expect(isOf(anyNode)(value)).to.equal(true);
      }
    });

    it("literal compares strictly", () => {
      const is = isOf(
        union(
          { kind: "literal", value: "fast" },
          { kind: "literal", value: 1 },
          { kind: "literal", value: true },
        ),
      );
      expect(is("fast")).to.equal(true);
      expect(is(1)).to.equal(true);
      expect(is(true)).to.equal(true);
      expect(is("1")).to.equal(false);
      expect(is(0)).to.equal(false);
      expect(is("slow")).to.equal(false);
    });

    it("a T | null | undefined property must be present as null or a value", () => {
      const is = isOf(
        obj([
          required("a", union(str, nullNode)),
          required("b", union(str, undef)),
        ]),
      );
      expect(is({ a: null, b: undefined })).to.equal(true);
      expect(is({ a: null })).to.equal(true); // undefined is allowed
      expect(is({ b: "x" })).to.equal(false); // a missing, null is not undefined
    });

    it("arrays check every element and skip holes", () => {
      const is = isOf(arr(num));
      expect(is([])).to.equal(true);
      expect(is([1, 2])).to.equal(true);
      expect(is([1, "2"])).to.equal(false);
      // eslint-disable-next-line no-sparse-arrays
      expect(is([1, , 3])).to.equal(true);
      expect(is({ length: 0 })).to.equal(false);
      const withExtra = Object.assign([1], { extra: "x" });
      expect(is(withExtra)).to.equal(true);
    });

    it("tuples need the exact length without a rest", () => {
      const is = isOf({ kind: "tuple", elements: [num, str], rest: undefined });
      expect(is([1, "a"])).to.equal(true);
      expect(is([1])).to.equal(false);
      expect(is([1, "a", 2])).to.equal(false);
      expect(is(["a", 1])).to.equal(false);
      expect(is({ 0: 1, 1: "a", length: 2 })).to.equal(false);
    });

    it("tuple rest checks the tail and sets no minimum length", () => {
      const is = isOf({ kind: "tuple", elements: [str], rest: num });
      expect(is(["a"])).to.equal(true);
      expect(is(["a", 1, 2, 3])).to.equal(true);
      expect(is(["a", 1, "x"])).to.equal(false);
      expect(is([])).to.equal(false); // elements[0] is undefined, not a string
      const optionalHead = isOf({
        kind: "tuple",
        elements: [union(str, undef)],
        rest: num,
      });
      expect(optionalHead([])).to.equal(true);
    });

    it("tuple rest reports tail items at their real index", () => {
      const { validate } = compileValidators<unknown>({
        kind: "tuple",
        elements: [str],
        rest: num,
      });
      expect(validate(["a", 1, "x"]).errors).to.deep.equal([
        { path: "$input[2]", expected: "number", value: "x" },
      ]);
    });

    it("objects ignore unknown properties and accept unusual prototypes", () => {
      const is = isOf(obj([required("a", num)]));
      expect(is({ a: 1, b: 2 })).to.equal(true);
      expect(is(Object.assign(Object.create(null), { a: 1 }))).to.equal(true);
      class Instance {}
      expect(is(Object.assign(new Instance(), { a: 1 }))).to.equal(true);
      // inherited properties are read
      expect(is(Object.create({ a: 1 }))).to.equal(true);
      expect(is({ a: undefined })).to.equal(false);
    });

    it("an object with a required property lets an array through to its property checks", () => {
      const is = isOf(obj([required("length", num)]));
      expect(is([])).to.equal(true);
    });

    it("an object with no required named property rejects arrays", () => {
      expect(isOf(obj([]))([])).to.equal(false);
      expect(isOf(obj([]))({})).to.equal(true);
      expect(isOf(obj([optionalProp("a", num)]))([])).to.equal(false);
      expect(isOf(obj([required("a", union(num, undef))]))([])).to.equal(false);
      expect(isOf(obj([], num))([])).to.equal(false);
    });

    it("an index signature checks every own enumerable key, undefined allowed", () => {
      const is = isOf(obj([], num));
      expect(is({})).to.equal(true);
      expect(is({ a: 1, b: 2 })).to.equal(true);
      expect(is({ a: 1, b: "x" })).to.equal(false);
      expect(is({ a: undefined })).to.equal(true);
      expect(is({ a: null })).to.equal(false);
      // no own enumerable keys, so these pass like typia's Record check
      expect(is(new Map([["a", "x"]]))).to.equal(true);
      expect(is(new Date(0))).to.equal(true);
      expect(is([1, 2])).to.equal(false);
    });

    it("an index signature skips the declared properties", () => {
      const is = isOf(obj([required("id", str)], num));
      expect(is({ id: "x", a: 1 })).to.equal(true);
      expect(is({ id: "x", a: "y" })).to.equal(false);
      expect(is({ a: 1 })).to.equal(false);
    });

    it("an index signature reports each failing key", () => {
      const { validate } = compileValidators<unknown>(obj([], num));
      expect(validate({ a: 1, "b c": "x" }).errors).to.deep.equal([
        { path: '$input["b c"]', expected: "number", value: "x" },
      ]);
    });

    it("unions accept any member", () => {
      const is = isOf(union(str, num, nullNode));
      expect(is("a")).to.equal(true);
      expect(is(1)).to.equal(true);
      expect(is(null)).to.equal(true);
      expect(is(undefined)).to.equal(false);
      expect(is(true)).to.equal(false);
    });

    it("unions of objects accept a value matching any member", () => {
      const is = isOf(
        union(
          obj([
            required("kind", { kind: "literal", value: "a" }),
            required("x", num),
          ]),
          obj([
            required("kind", { kind: "literal", value: "b" }),
            required("y", str),
          ]),
        ),
      );
      expect(is({ kind: "a", x: 1 })).to.equal(true);
      expect(is({ kind: "b", y: "s" })).to.equal(true);
      expect(is({ kind: "a", y: "s" })).to.equal(false);
      expect(is({ kind: "c" })).to.equal(false);
    });
  });

  describe("compilation", () => {
    it("builds closures once and never rewalks the tree per row", () => {
      let reads = 0;
      const tree = {
        kind: "object" as const,
        index: undefined,
        get properties() {
          reads++;
          return [required("a", num)];
        },
      };
      const { is, validate, assert } = compileValidators<unknown>(
        tree as unknown as ValidationNode,
      );
      const afterCompile = reads;
      for (let i = 0; i < 50; i++) {
        is({ a: i });
        validate({ a: "x" });
        try {
          assert({ a: "x" });
        } catch {
          // expected
        }
      }
      expect(reads).to.equal(afterCompile);
    });

    it("keeps compiled validators independent", () => {
      const a = compileValidators<unknown>(obj([required("a", num)]));
      const b = compileValidators<unknown>(obj([required("b", str)]));
      expect(a.is({ a: 1 })).to.equal(true);
      expect(b.is({ a: 1 })).to.equal(false);
      expect(b.is({ b: "x" })).to.equal(true);
    });
  });
});

describe("toInsertableNode", () => {
  const column = (
    name: string,
    extra: Partial<Pick<Column, "alias" | "materialized" | "default">> = {},
  ): Column =>
    ({
      name,
      data_type: "String",
      required: true,
      unique: false,
      primary_key: false,
      default: null,
      materialized: null,
      alias: null,
      ttl: null,
      codec: null,
      annotations: [],
      comment: null,
      ...extra,
    }) as Column;

  const full = obj([
    required("a", str),
    required("b", num),
    required("c", str),
    required("d", num),
    required("e", num),
  ]);
  const columns = [
    column("a"),
    column("b"),
    column("c", { alias: "upper(a)" }),
    column("d", { materialized: "length(a)" }),
    column("e", { default: "0" }),
  ];

  it("drops alias and materialized columns and makes default columns optional", () => {
    const result = toInsertableNode(full, columns);
    expect(result).to.deep.equal(
      obj([required("a", str), required("b", num), optionalProp("e", num)]),
    );
  });

  it("leaves the other properties as they were", () => {
    const result = toInsertableNode(full, columns);
    if (result.kind !== "object") throw new Error("expected an object node");
    expect(result.properties[0]).to.equal(
      (full as Extract<ValidationNode, { kind: "object" }>).properties[0],
    );
    expect(result.index).to.equal(undefined);
  });

  it("does not modify the node it was given", () => {
    const before = JSON.stringify(full);
    toInsertableNode(full, columns);
    expect(JSON.stringify(full)).to.equal(before);
  });

  it("returns an equal tree when no column is computed or defaulted", () => {
    const plain = [
      column("a"),
      column("b"),
      column("c"),
      column("d"),
      column("e"),
    ];
    expect(toInsertableNode(full, plain)).to.deep.equal(full);
  });

  it("treats a column that is both computed and defaulted as computed", () => {
    const result = toInsertableNode(
      obj([required("a", str), required("b", num)]),
      [column("a"), column("b", { alias: "1", default: "2" })],
    );
    expect(result).to.deep.equal(obj([required("a", str)]));
  });

  it("only changes the top-level object, not nested ones with the same name", () => {
    const nested = obj([
      required("c", str),
      required("inner", obj([required("c", str)])),
    ]);
    const result = toInsertableNode(nested, [
      column("c", { alias: "x" }),
      column("inner"),
    ]);
    expect(result).to.deep.equal(
      obj([required("inner", obj([required("c", str)]))]),
    );
  });

  it("produces validators that match Insertable semantics", () => {
    const { is } = compileValidators<unknown>(toInsertableNode(full, columns));
    expect(is({ a: "x", b: 1 })).to.equal(true);
    expect(is({ a: "x", b: 1, e: 5 })).to.equal(true);
    expect(is({ a: "x", b: 1, e: "no" })).to.equal(false);
    // computed columns are no longer checked, present or not
    expect(is({ a: "x", b: 1, c: 123 })).to.equal(true);
    expect(is({ b: 1 })).to.equal(false);
  });
});

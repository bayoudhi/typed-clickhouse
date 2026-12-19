import { expect } from "chai";
import * as os from "node:os";
import { inspect } from "node:util";
import { API, ModuleKind, ScriptTarget } from "typescript/sync";
// The closures the generated checks must agree with, from lib's source: the
// generator itself never loads them.
import {
  compileValidators,
  type ExpressionSource,
  type PropertyNode,
  type TagCheck,
  type ValidationNode,
} from "../../lib/src/validation";
import { INTERNAL_CHECKS } from "../../lib/src/validation/internalChecks";
import { CheckWriter } from "../src/checks";
import { checkFunction, renameInput, UnsafeExpression } from "../src/emit";
import { toRuntimeNode } from "./helpers/runtimeNode";

type Node = ValidationNode<ExpressionSource>;

const UUID: TagCheck<ExpressionSource> = {
  kind: "internal",
  name: "isFormatUuid",
  expected: 'string & Format<"uuid">',
};

const tagged = (
  name: "isTypeInt32" | "isTypeUint32" | "isTypeFloat" | "isTypeUint64",
): TagCheck<ExpressionSource> => ({ kind: "internal", name, expected: name });

const expression = (source: string): TagCheck<ExpressionSource> => ({
  kind: "expression",
  source,
  expected: source,
});

const STRING: Node = { kind: "string", tags: [] };
const NUMBER: Node = { kind: "number", tags: [] };
const ANY: Node = { kind: "any" };
const UNDEFINED: Node = { kind: "undefined" };
const NEVER: Node = { kind: "union", members: [] };

const property = (
  name: string,
  node: Node,
  optional = false,
): PropertyNode<ExpressionSource> => ({ name, optional, node });

const object = (
  properties: readonly PropertyNode<ExpressionSource>[],
  index: Node | undefined = undefined,
): Node => ({ kind: "object", properties, index });

/** The helpers a fresh writer writes for `node`, and the root's name. */
function write(node: Node): { name: string; declarations: string[] } {
  const writer = new CheckWriter();
  const name = writer.rootHelper(node);
  return { name, declarations: writer.declarations() };
}

/**
 * The helper `name` of `writer`, evaluated: its declarations transpiled by
 * TypeScript 7, as `loadModels` does with a generated file, and run with
 * lib's internal checks as `$tchChecks`, the constant a generated file reads
 * core's `generatedChecks` into.
 */
function load(writer: CheckWriter, name: string): (input: unknown) => unknown {
  const api = new API({ cwd: os.tmpdir() });
  try {
    const { outputText } = api.transpileModule(
      writer.declarations().join("\n"),
      {
        compilerOptions: {
          module: ModuleKind.CommonJS,
          target: ScriptTarget.ES2022,
        },
        fileName: "checks.ts",
      },
    );
    return new Function("$tchChecks", `${outputText}\nreturn ${name};`)(
      INTERNAL_CHECKS,
    );
  } finally {
    api.close();
  }
}

describe("CheckWriter", function () {
  it("writes a scalar root as a one-line helper that calls a format check", function () {
    const writer = new CheckWriter();
    expect(writer.rootHelper({ kind: "string", tags: [UUID] })).to.equal(
      "$tch0",
    );
    expect(writer.declarations()).to.deep.equal([
      'function $tch0(input: any): boolean { return !!(typeof input === "string" && $tchChecks.isFormatUuid(input)); }',
    ]);
    expect(writer.usesGeneratedChecks).to.equal(true);
  });

  it("does not use generatedChecks without a format tag", function () {
    const writer = new CheckWriter();
    writer.rootHelper({ kind: "number", tags: [tagged("isTypeInt32")] });
    expect(writer.usesGeneratedChecks).to.equal(false);
  });

  it("writes an object: a read per checked property, numeric tags inlined, no read of an any", function () {
    const { name, declarations } = write(
      object([
        property("id", STRING),
        property("n", { kind: "number", tags: [tagged("isTypeUint32")] }, true),
        property("x", ANY),
      ]),
    );
    expect(name).to.equal("$tch0");
    expect(declarations).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null) return false;',
        "  const $0 = input.id;",
        '  if (!(typeof $0 === "string")) return false;',
        "  const $1 = input.n;",
        '  if ($1 !== undefined && !(typeof $1 === "number" && Math.floor($1) === $1 && 0 <= $1 && $1 <= 4294967295)) return false;',
        "  return true;",
        "}",
      ].join("\n"),
    ]);
  });

  it("rejects arrays when no property is required: all optional", function () {
    const { declarations } = write(
      object([property("a", STRING, true), property("b", NUMBER, true)]),
    );
    expect(declarations).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;',
        "  const $0 = input.a;",
        '  if ($0 !== undefined && !(typeof $0 === "string")) return false;',
        "  const $1 = input.b;",
        '  if ($1 !== undefined && !(typeof $1 === "number")) return false;',
        "  return true;",
        "}",
      ].join("\n"),
    ]);
  });

  it("rejects arrays as the closures do: a union holding undefined accepts it, any does not", function () {
    const ARRAYS = "|| input === null || Array.isArray(input)) return false;";
    const orUndefined: Node = { kind: "union", members: [STRING, UNDEFINED] };
    const anyOrUndefined: Node = { kind: "union", members: [ANY, UNDEFINED] };

    expect(
      write(object([property("u", orUndefined)])).declarations[0],
    ).to.include(ARRAYS);
    expect(write(object([])).declarations[0]).to.include(ARRAYS);
    expect(write(object([property("x", ANY)])).declarations[0]).not.to.include(
      "Array.isArray",
    );
    // Always true, so not read; it still accepts undefined
    expect(
      write(object([property("y", anyOrUndefined)])).declarations,
    ).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;',
        "  return true;",
        "}",
      ].join("\n"),
    ]);
  });

  it("writes nested objects, arrays, tuples, unions and an index signature, numbered in order", function () {
    const { name, declarations } = write(
      object(
        [
          property("class", object([property("n", NUMBER)])),
          property("a-b", {
            kind: "array",
            element: STRING,
            tags: [expression("$input.length >= 2")],
          }),
          property("pair", {
            kind: "tuple",
            elements: [STRING],
            rest: NUMBER,
          }),
          property("status", {
            kind: "union",
            members: [
              { kind: "literal", value: "on" },
              { kind: "literal", value: "off" },
              { kind: "literal", value: 10n },
            ],
          }),
          property(
            "when",
            { kind: "union", members: [{ kind: "date" }, { kind: "null" }] },
            true,
          ),
        ],
        NUMBER,
      ),
    );
    expect(name).to.equal("$tch0");
    expect(declarations).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null) return false;',
        '  const $0 = input["class"];',
        "  if (!$tch1($0)) return false;",
        '  const $1 = input["a-b"];',
        "  if (!(Array.isArray($1) && ($1.length >= 2) && $1.every($tch2))) return false;",
        "  const $2 = input.pair;",
        "  if (!$tch3($2)) return false;",
        "  const $3 = input.status;",
        '  if (!($3 === "on" || $3 === "off" || typeof $3 === "bigint" && $3.toString() === "10")) return false;',
        "  const $4 = input.when;",
        "  if ($4 !== undefined && !($4 instanceof Date || $4 === null)) return false;",
        "  for (const $5 of Object.keys(input)) {",
        '    if ($5 === "class" || $5 === "a-b" || $5 === "pair" || $5 === "status" || $5 === "when") continue;',
        "    const $6 = input[$5];",
        "    if ($6 === undefined) continue;",
        '    if (!(typeof $6 === "number")) return false;',
        "  }",
        "  return true;",
        "}",
      ].join("\n"),
      [
        "function $tch1(input: any): boolean {",
        '  if (typeof input !== "object" || input === null) return false;',
        "  const $0 = input.n;",
        '  if (!(typeof $0 === "number")) return false;',
        "  return true;",
        "}",
      ].join("\n"),
      'function $tch2(input: any): boolean { return typeof input === "string"; }',
      [
        "function $tch3(input: any): boolean {",
        "  if (!Array.isArray(input)) return false;",
        "  const $0 = input[0];",
        '  if (!(typeof $0 === "string")) return false;',
        "  return input.slice(1).every($tch4);",
        "}",
      ].join("\n"),
      'function $tch4(input: any): boolean { return typeof input === "number"; }',
    ]);
  });

  it("writes a tuple without a rest with its exact length, skipping an any element", function () {
    expect(
      write({ kind: "tuple", elements: [STRING, ANY], rest: undefined })
        .declarations,
    ).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        "  if (!Array.isArray(input) || input.length !== 2) return false;",
        "  const $0 = input[0];",
        '  if (!(typeof $0 === "string")) return false;',
        "  return true;",
        "}",
      ].join("\n"),
    ]);
  });

  it("writes literals and an index signature without declared names", function () {
    expect(
      write({
        kind: "union",
        members: [
          { kind: "literal", value: "a\u2028b" },
          { kind: "literal", value: 1.5 },
          { kind: "literal", value: true },
          { kind: "literal", value: -2n },
        ],
      }).declarations,
    ).to.deep.equal([
      'function $tch0(input: any): boolean { return !!(input === "a\\u2028b" || input === 1.5 || input === true || typeof input === "bigint" && input.toString() === "-2"); }',
    ]);
    expect(write(object([], STRING)).declarations).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;',
        "  for (const $0 of Object.keys(input)) {",
        "    const $1 = input[$0];",
        "    if ($1 === undefined) continue;",
        '    if (!(typeof $1 === "string")) return false;',
        "  }",
        "  return true;",
        "}",
      ].join("\n"),
    ]);
  });

  it("writes checks that are always true or never true without reading their value", function () {
    expect(write(ANY).declarations).to.deep.equal([
      "function $tch0(): boolean { return true; }",
    ]);
    expect(write(NEVER).declarations).to.deep.equal([
      "function $tch0(): boolean { return false; }",
    ]);
    expect(
      write({
        kind: "union",
        members: [STRING, { kind: "union", members: [ANY] }],
      }).declarations,
    ).to.deep.equal(["function $tch0(): boolean { return true; }"]);
    expect(
      write({ kind: "array", element: ANY, tags: [] }).declarations,
    ).to.deep.equal([
      "function $tch0(input: any): boolean { return !!(Array.isArray(input)); }",
    ]);
    // A required property no value passes ends the check; later ones are
    // never reached, and get no helper.
    expect(
      write(
        object([
          property("a", STRING),
          property("b", NEVER),
          property("c", object([])),
        ]),
      ).declarations,
    ).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null) return false;',
        "  const $0 = input.a;",
        '  if (!(typeof $0 === "string")) return false;',
        "  return false;",
        "}",
      ].join("\n"),
    ]);
    expect(
      write(object([property("b", NEVER, true)], NEVER)).declarations,
    ).to.deep.equal([
      [
        "function $tch0(input: any): boolean {",
        '  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;',
        "  const $0 = input.b;",
        "  if ($0 !== undefined) return false;",
        "  for (const $1 of Object.keys(input)) {",
        '    if ($1 === "b") continue;',
        "    const $2 = input[$1];",
        "    if ($2 === undefined) continue;",
        "    return false;",
        "  }",
        "  return true;",
        "}",
      ].join("\n"),
    ]);
  });

  it("numbers helpers across one writer", function () {
    const writer = new CheckWriter();
    expect(writer.rootHelper(object([property("a", STRING)]))).to.equal(
      "$tch0",
    );
    expect(writer.rootHelper(object([property("a", STRING)]))).to.equal(
      "$tch1",
    );
    expect(writer.declarations()).to.have.length(2);
  });

  it("refuses an expression that would read a helper's own names, and keeps no helper of it", function () {
    const writer = new CheckWriter();
    writer.rootHelper(STRING);
    for (const source of ["$input === input", "$input.length > $0"]) {
      expect(() =>
        writer.rootHelper(
          object([
            property("a", object([property("b", STRING)])),
            property("c", { kind: "string", tags: [UUID, expression(source)] }),
          ]),
        ),
      ).to.throw(UnsafeExpression);
    }
    expect(writer.declarations()).to.deep.equal([
      'function $tch0(input: any): boolean { return !!(typeof input === "string"); }',
    ]);
    expect(writer.usesGeneratedChecks).to.equal(false);
    expect(writer.rootHelper(STRING)).to.equal("$tch1");
  });

  it("writes every internal check, with the closures' verdict", function () {
    const strings = [
      "1.2.3.4",
      "256.1.1.1",
      "::1",
      "2001:db8::8a2e:370:7334",
      "fe80::1::2",
      "2026-01-31",
      "2026-01-31T10:00:00Z",
      "10:00:00Z",
      "P1DT2H",
      "a@b.co",
      "\u00e9@b.co",
      "example.com",
      "-bad-.com",
      "https://example.com/a?b=1",
      "urn:isbn:0451450523",
      "/a/b",
      "0/a",
      "{x}",
      "QUJD",
      "123e4567-e89b-12d3-a456-426614174000",
      "[",
      "",
      "not a format",
      1,
    ];
    const numbers = [
      0,
      -1,
      1.5,
      2 ** 31,
      -(2 ** 31) - 1,
      2 ** 32,
      2 ** 63,
      2 ** 64,
      -(2 ** 63),
      3.5e38,
      NaN,
      Infinity,
      -0,
      "1",
    ];
    const names = Object.keys(
      INTERNAL_CHECKS,
    ) as (keyof typeof INTERNAL_CHECKS)[];
    expect(names).to.include.members(["isFormatIpv4", "isFormatIpv6"]);
    for (const name of names) {
      const numeric = name.startsWith("isType");
      const tree: Node = {
        kind: numeric ? "number" : "string",
        tags: [{ kind: "internal", name, expected: name }],
      };
      const writer = new CheckWriter();
      const generated = load(writer, writer.rootHelper(tree));
      expect(writer.usesGeneratedChecks, name).to.equal(!numeric);
      const closures = compileValidators(toRuntimeNode(tree));
      for (const input of numeric ? numbers : strings) {
        expect(generated(input), `${name} on ${inspect(input)}`).to.equal(
          closures.is(input),
        );
      }
    }
  });

  it("refuses an internal check it does not know", function () {
    const tree = {
      kind: "string",
      tags: [{ kind: "internal", name: "isFormatNothing", expected: "" }],
    } as unknown as Node;
    expect(() => new CheckWriter().rootHelper(tree)).to.throw(
      'Unknown internal check "isFormatNothing"',
    );
  });

  it("returns true or false from a root, whatever an expression tag returns", function () {
    const length = expression("$input.length");
    for (const { tree, inputs } of [
      { tree: { kind: "string", tags: [length] } as Node, inputs: ["abc", ""] },
      {
        tree: { kind: "array", element: ANY, tags: [length] } as Node,
        inputs: [[1, 2, 3], []],
      },
      {
        tree: {
          kind: "union",
          members: [{ kind: "string", tags: [length] }, NUMBER],
        } as Node,
        inputs: ["abc", "", 1],
      },
    ]) {
      const writer = new CheckWriter();
      const generated = load(writer, writer.rootHelper(tree));
      const closures = compileValidators(toRuntimeNode(tree));
      for (const input of inputs) {
        expect(generated(input), inspect(input)).to.equal(closures.is(input));
      }
    }
  });

  it("gives the closures' verdict on sample inputs", function () {
    class Row {
      constructor(
        readonly n: number,
        readonly s: string,
      ) {}
    }
    const nullProto = Object.assign(Object.create(null), { n: 1, s: "x" });
    const trees: readonly { tree: Node; inputs: readonly unknown[] }[] = [
      {
        tree: object(
          [
            property("class", object([property("n", NUMBER)])),
            property("a-b", {
              kind: "array",
              element: STRING,
              tags: [expression("$input.length >= 2")],
            }),
            property("pair", {
              kind: "tuple",
              elements: [STRING],
              rest: NUMBER,
            }),
            property("status", {
              kind: "union",
              members: [
                { kind: "literal", value: "on" },
                { kind: "literal", value: 10n },
              ],
            }),
            property(
              "when",
              { kind: "union", members: [{ kind: "date" }, { kind: "null" }] },
              true,
            ),
          ],
          { kind: "number", tags: [tagged("isTypeInt32")] },
        ),
        inputs: [
          { class: { n: 1 }, "a-b": ["x", "y"], pair: ["p"], status: "on" },
          {
            class: { n: NaN },
            "a-b": ["x", , "y"],
            pair: ["p", 1, Infinity],
            status: 10n,
            when: null,
            extra: -0,
            gone: undefined,
          },
          { class: { n: 1 }, "a-b": ["x"], pair: ["p"], status: "on" },
          { class: { n: 1 }, "a-b": ["x", 1], pair: ["p"], status: "on" },
          {
            class: { n: 1 },
            "a-b": ["x", "y"],
            pair: ["p", "q"],
            status: "on",
          },
          { class: { n: 1 }, "a-b": ["x", "y"], pair: [], status: "on" },
          { class: { n: 1 }, "a-b": ["x", "y"], pair: ["p"], status: 11n },
          { class: [], "a-b": ["x", "y"], pair: ["p"], status: "on" },
          {
            class: { n: 1 },
            "a-b": ["x", "y"],
            pair: ["p"],
            status: "on",
            when: "2026-01-01",
          },
          {
            class: { n: 1 },
            "a-b": ["x", "y"],
            pair: ["p"],
            status: "on",
            extra: 1.5,
          },
          {
            class: { n: 1 },
            "a-b": ["x", "y"],
            pair: ["p"],
            status: "on",
            when: new Date(0),
            extra: 2 ** 31,
          },
          [],
          null,
          "row",
        ],
      },
      {
        tree: object([
          property("n", NUMBER, true),
          property("s", STRING, true),
        ]),
        inputs: [{}, [], new Row(1, "x"), nullProto, { n: "1" }, new Date(0)],
      },
      {
        tree: object([], STRING),
        inputs: [
          {},
          { a: "x" },
          { a: 1 },
          new Map([["a", 1]]),
          new Date(0),
          [],
        ],
      },
      {
        tree: {
          kind: "array",
          element: { kind: "number", tags: [tagged("isTypeUint32")] },
          tags: [],
        },
        inputs: [
          [0, 4294967295],
          [4294967296],
          [-1],
          [1.5],
          [NaN],
          [, 1],
          [-0],
          "",
        ],
      },
      {
        tree: {
          kind: "tuple",
          elements: [
            { kind: "number", tags: [tagged("isTypeFloat")] },
            { kind: "number", tags: [tagged("isTypeUint64")] },
          ],
          rest: undefined,
        },
        inputs: [
          [1.5, 2 ** 64],
          [3.5e38, 0],
          [1, 2 ** 65],
          [1, 2.5],
          [1],
          [1, 2, 3],
        ],
      },
      {
        tree: { kind: "string", tags: [UUID] },
        inputs: ["123e4567-e89b-12d3-a456-426614174000", "not-a-uuid", 1],
      },
    ];

    for (const { tree, inputs } of trees) {
      const writer = new CheckWriter();
      const generated = load(writer, writer.rootHelper(tree));
      const closures = compileValidators(toRuntimeNode(tree));
      const verdicts = inputs.map((input) => {
        const verdict = generated(input);
        expect(verdict, `${inspect(tree)} on ${inspect(input)}`).to.equal(
          closures.is(input),
        );
        return verdict;
      });
      // Each tree is tried on a value it accepts and one it refuses
      expect(verdicts, inspect(tree)).to.include(true);
      expect(verdicts, inspect(tree)).to.include(false);
    }
  });
});

describe("renameInput", function () {
  it("renames $input", function () {
    expect(renameInput("$input.length >= 2", "$3")).to.equal("$3.length >= 2");
    expect(renameInput("RegExp(/^a\\x24b$/).test($input)", "input")).to.equal(
      "RegExp(/^a\\x24b$/).test(input)",
    );
  });

  it("refuses a source that reads input, the new name or a local", function () {
    for (const [source, name] of [
      ["$input + $0", "$1"],
      ["input", "$0"],
      ["$input + $1", "$1"],
      ["$input + value", "value"],
    ]) {
      expect(() => renameInput(source, name), source).to.throw(
        UnsafeExpression,
      );
    }
  });

  it("refuses $input as a property name, for checkFunction too", function () {
    for (const source of [
      "$input.$input === undefined",
      "$input?.$input === undefined",
      "Object.keys({ $input: $input }).length === 1",
      "[{ a: 1, $input: 2 }].length === $input",
      'Object.keys({ $input })[0] === "input"',
      "[{ a: 1, $input }].length > 0",
      "({ $input() { return 1; } }).$0 === $input",
      "(({ $input = 1 }) => $input)({}) === 1",
    ]) {
      expect(() => renameInput(source, "$0"), source).to.throw(
        UnsafeExpression,
        "has $input as a property name",
      );
      expect(() => checkFunction(source), source).to.throw(
        UnsafeExpression,
        "has $input as a property name",
      );
    }
  });

  it("renames $input as a value inside object literals and ternaries", function () {
    expect(
      renameInput(
        "({ a: $input, ...$input, b: [$input], c: $input ? 1 : $input }).a === $input",
        "$0",
      ),
    ).to.equal("({ a: $0, ...$0, b: [$0], c: $0 ? 1 : $0 }).a === $0");
    expect(
      renameInput("$input.every((x) => { return x === $input[0]; })", "$1"),
    ).to.equal("$1.every((x) => { return x === $1[0]; })");
  });

  it("allows those names as property names", function () {
    expect(renameInput("$input.$0 === $input.input", "$2")).to.equal(
      "$2.$0 === $2.input",
    );
  });
});

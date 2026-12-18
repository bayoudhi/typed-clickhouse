import { expect } from "chai";
import * as path from "node:path";
import { isInterfaceDeclaration } from "typescript/ast";
import { compileValidators } from "../../lib/src/validation";
import { GeneratorError, type SourceLocation } from "../src/errors";
import { toValidationNode } from "../src/validation/toValidationNode";
import { toRuntimeNode } from "./helpers/runtimeNode";
import { withTempProject } from "./helpers/tempProject";

const LIB_ENTRY = path.resolve(__dirname, "../../lib/src/browserCompatible.ts");

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022",
    module: "CommonJS",
    strict: true,
    esModuleInterop: true,
    skipLibCheck: true,
    paths: { "@typed-clickhouse/core": [LIB_ENTRY] },
  },
});

// typia's TagBase, declared in the model itself: tags are recognised by their
// shape, not by where they come from.
const TAG_BASE = `type TagBase<Props> = { "typia.tag"?: Props };`;

/** Where `export interface TestModel` starts in `source` (model.ts). */
function testModelLocation(source: string): SourceLocation {
  const line = source
    .split("\n")
    .findIndex((l) => l.includes("export interface TestModel"));
  return { file: "model.ts", line: line + 1 };
}

/** The validation tree of the `TestModel` interface declared in `source`. */
function testModelNode(source: string) {
  return withTempProject(
    { "model.ts": source, "tsconfig.json": TSCONFIG },
    (project, root) => {
      const sourceFile = project.program.getSourceFile(
        path.join(root, "model.ts"),
      );
      if (sourceFile === undefined) throw new Error("model.ts not found");
      const decl = sourceFile.statements.find(
        (s) => isInterfaceDeclaration(s) && s.name.text === "TestModel",
      );
      if (!decl) throw new Error("TestModel interface not found");
      return toValidationNode(
        project.checker.getTypeAtLocation(decl),
        project.checker,
        project.locate(decl),
      );
    },
  );
}

/** The node of the one property `TestModel` declares. */
function onlyPropertyNode(source: string) {
  const node = testModelNode(source);
  if (node.kind !== "object") throw new Error(`object expected: ${node.kind}`);
  expect(node.properties).to.have.length(1);
  return node.properties[0].node;
}

/** Whether `TestModel`'s tree, run through lib's runtime, accepts `row`. */
function accepts(source: string): (row: unknown) => boolean {
  const { is } = compileValidators(toRuntimeNode(testModelNode(source)));
  return (row) => is(row);
}

/** The GeneratorError `fn` throws. */
function generatorError(fn: () => unknown): GeneratorError {
  try {
    fn();
  } catch (e) {
    expect(e).to.be.instanceOf(GeneratorError);
    return e as GeneratorError;
  }
  throw new Error("expected a GeneratorError, nothing was thrown");
}

describe("toValidationNode", function () {
  it("gives a DateTimeString an internal isFormatDateTime check", function () {
    const node = onlyPropertyNode(`
      import { DateTimeString } from "@typed-clickhouse/core";

      export interface TestModel {
        stamp: DateTimeString;
      }
    `);

    expect(node).to.deep.equal({
      kind: "string",
      tags: [
        {
          kind: "internal",
          name: "isFormatDateTime",
          expected: 'string & Format<"date-time">',
        },
      ],
    });
  });

  it("gives core's own tags.Format and a local copy of typia's Format the same node", function () {
    const own = onlyPropertyNode(`
      import { tags } from "@typed-clickhouse/core";

      export interface TestModel {
        stamp: string & tags.Format<"date-time">;
      }
    `);

    // typia 9.7.2's declarations, as a model that still imports them has them.
    const copy = onlyPropertyNode(`
      ${TAG_BASE}
      type Format<Value extends "date-time" | "uuid"> = TagBase<{
        target: "string";
        kind: "format";
        value: Value;
        validate: \`$importInternal("isFormat\${PascalizeString<Value>}")($input)\`;
        exclusive: ["format", "pattern"];
        schema: { format: Value };
      }>;
      type PascalizeString<Key extends string> =
        Key extends \`-\${infer R}\` ? \`\${PascalizeString<R>}\`
        : Key extends \`\${infer _F}-\${infer _R}\` ? PascalizeSnakeString<Key>
        : Capitalize<Key>;
      type PascalizeSnakeString<Key extends string> =
        Key extends \`-\${infer R}\` ? PascalizeSnakeString<R>
        : Key extends \`\${infer F}\${infer M}-\${infer R}\`
          ? \`\${Uppercase<F>}\${Lowercase<M>}\${PascalizeSnakeString<R>}\`
        : Key extends \`\${infer F}\${infer R}\` ? \`\${Uppercase<F>}\${Lowercase<R>}\`
        : Key;

      export interface TestModel {
        stamp: string & Format<"date-time">;
      }
    `);

    expect(own).to.deep.equal({
      kind: "string",
      tags: [
        {
          kind: "internal",
          name: "isFormatDateTime",
          expected: 'string & Format<"date-time">',
        },
      ],
    });
    expect(own).to.deep.equal(copy);
  });

  it('gives ClickHouseInt<"int8"> one expression over $input', function () {
    const node = onlyPropertyNode(`
      import { ClickHouseInt } from "@typed-clickhouse/core";

      export interface TestModel {
        small: number & ClickHouseInt<"int8">;
      }
    `);

    expect(node.kind).to.equal("number");
    if (node.kind !== "number") return;
    expect(node.tags).to.have.length(1);
    const [tag] = node.tags;
    expect(tag.kind).to.equal("expression");
    if (tag.kind !== "expression") return;
    expect(tag.source).to.contain("$input");
    expect(tag.source).to.equal("-128 <= $input && $input <= 127");
    expect(tag.expected).to.match(/^number & /);
  });

  it("refuses a tag that calls an internal check that does not exist", function () {
    const error = generatorError(() =>
      testModelNode(`
        ${TAG_BASE}
        type Nope = TagBase<{
          target: "string";
          kind: "nope";
          value: undefined;
          validate: '$importInternal("nope")($input)';
        }>;

        export interface TestModel {
          code: string & Nope;
        }
      `),
    );

    expect(error.message).to.equal("unsupported tag nope on code");
  });

  it("refuses a property whose type does not resolve, at the model's file and line", function () {
    const source = `
      import { Gone } from "./gone";

      export interface TestModel {
        ok: string;
        missing: Gone;
      }
    `;

    const error = generatorError(() => testModelNode(source));

    expect(error.message).to.equal("could not resolve type of missing");
    expect(error.location).to.deep.equal({ file: "model.ts", line: 4 });
    expect(error.location).to.deep.equal(testModelLocation(source));
  });

  it("refuses an unresolved type nested in an array of objects", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          items: { name: string; owner: NotDeclared }[];
        }
      `),
    );

    expect(error.message).to.equal("could not resolve type of items[].owner");
  });
});

describe("toValidationNode tags", function () {
  it("picks the entry of a per-target validate record for the node's kind", function () {
    const node = testModelNode(`
      ${TAG_BASE}
      type Uint64 = TagBase<{
        target: "bigint" | "number";
        kind: "type";
        value: "uint64";
        validate: {
          number: '$importInternal("isTypeUint64")($input)';
          bigint: "BigInt(0) <= $input";
        };
      }>;

      export interface TestModel {
        asNumber: number & Uint64;
        asBigint: bigint & Uint64;
      }
    `);

    expect(node).to.deep.equal({
      kind: "object",
      index: undefined,
      properties: [
        {
          name: "asNumber",
          optional: false,
          node: {
            kind: "number",
            tags: [
              {
                kind: "internal",
                name: "isTypeUint64",
                expected: "number & Uint64",
              },
            ],
          },
        },
        {
          name: "asBigint",
          optional: false,
          node: {
            kind: "bigint",
            tags: [
              {
                kind: "expression",
                source: "BigInt(0) <= $input",
                expected: "bigint & Uint64",
              },
            ],
          },
        },
      ],
    });
  });

  it('adds no check for a validate of "true"', function () {
    const node = onlyPropertyNode(`
      import { Float64 } from "@typed-clickhouse/core";

      export interface TestModel {
        ratio: Float64;
      }
    `);

    expect(node).to.deep.equal({ kind: "number", tags: [] });
  });

  it("refuses an expression that calls an internal check inside it", function () {
    const error = generatorError(() =>
      testModelNode(`
        ${TAG_BASE}
        type Mixed = TagBase<{
          target: "string";
          kind: "mixed";
          value: undefined;
          validate: '$input.length > 0 && $importInternal("isFormatUuid")($input)';
        }>;

        export interface TestModel {
          id: string & Mixed;
        }
      `),
    );

    expect(error.message).to.equal("unsupported tag mixed on id");
  });

  it("refuses a validate record with no entry for the node's kind", function () {
    const error = generatorError(() =>
      testModelNode(`
        ${TAG_BASE}
        type NumberOnly = TagBase<{
          target: "number" | "bigint";
          kind: "numberOnly";
          value: undefined;
          validate: { number: "$input > 0" };
        }>;

        export interface TestModel {
          big: bigint & NumberOnly;
        }
      `),
    );

    expect(error.message).to.equal("unsupported tag numberOnly on big");
  });

  it("refuses a tag whose target is not the node's kind", function () {
    const error = generatorError(() =>
      testModelNode(`
        ${TAG_BASE}
        type Positive = TagBase<{
          target: "number";
          kind: "positive";
          value: undefined;
          validate: "0 < $input";
        }>;

        export interface TestModel {
          label: string & Positive;
        }
      `),
    );

    expect(error.message).to.equal("unsupported tag positive on label");
  });

  it("adds no check for a tag without a validate", function () {
    const node = onlyPropertyNode(`
      ${TAG_BASE}
      type Described = TagBase<{
        target: "string";
        kind: "described";
        value: undefined;
      }>;

      export interface TestModel {
        note: string & Described;
      }
    `);

    expect(node).to.deep.equal({ kind: "string", tags: [] });
  });
});

// Shapes typia 9 (0.3.2) accepted. Each verdict below is what its `is<T>`
// said about the same value; the tree must say the same.
describe("toValidationNode shapes typia accepted", function () {
  describe("template literal types", function () {
    it("checks a template literal with typia's regular expression", function () {
      const source = `
        export interface TestModel {
          id: \`evt_\${string}\`;
        }
      `;

      expect(onlyPropertyNode(source)).to.deep.equal({
        kind: "string",
        tags: [
          {
            kind: "expression",
            source: "RegExp(/^evt_(.*)/).test($input)",
            expected: "`evt_${string}`",
          },
        ],
      });
      const is = accepts(source);
      expect(is({ id: "evt_" })).to.equal(true);
      expect(is({ id: "evt_42" })).to.equal(true);
      expect(is({ id: "xevt_42" })).to.equal(false);
      expect(is({ id: "a\nevt_42" })).to.equal(false);
      expect(is({ id: 42 })).to.equal(false);
    });

    it("anchors only the ends a template fixes, and matches numbers", function () {
      const is = accepts(`
        export interface TestModel {
          suffix: \`\${string}_end\`;
          num: \`n\${number}x\${bigint}\`;
          whole: \`\${number}\`;
        }
      `);
      const row = { suffix: "a_end", num: "n1x2", whole: "12" };

      expect(is(row)).to.equal(true);
      expect(is({ ...row, suffix: "_end" })).to.equal(true);
      // No ^: typia's (.*) stops at a line break, and the match starts after it.
      expect(is({ ...row, suffix: "x\ny_end" })).to.equal(true);
      expect(is({ ...row, suffix: "a_endx" })).to.equal(false);
      expect(is({ ...row, num: "n-1.5e3x7" })).to.equal(true);
      expect(is({ ...row, num: "n1x" })).to.equal(false);
      expect(is({ ...row, num: "n1x2y" })).to.equal(false);
      expect(is({ ...row, whole: "1e5" })).to.equal(true);
      expect(is({ ...row, whole: "x1" })).to.equal(false);
      expect(is({ ...row, whole: "" })).to.equal(false);
    });

    it("matches a template's text literally, $input and regex characters included", function () {
      const is = accepts(`
        export interface TestModel {
          path: \`a.b/\${string}\`;
          dollar: \`$input\${string}\`;
        }
      `);
      const row = { path: "a.b/1", dollar: "$input1" };

      expect(is(row)).to.equal(true);
      expect(is({ ...row, path: "a.b/" })).to.equal(true);
      expect(is({ ...row, path: "aXb/1" })).to.equal(false);
      expect(is({ ...row, dollar: "input1" })).to.equal(false);
      expect(is({ ...row, dollar: "$inpu" })).to.equal(false);
    });

    it("accepts any string for Uppercase<string>, in a template or alone", function () {
      const is = accepts(`
        export interface TestModel {
          code: Uppercase<string>;
          prefixed: \`x_\${Uppercase<string>}\`;
        }
      `);

      expect(is({ code: "abc", prefixed: "x_abc" })).to.equal(true);
      expect(is({ code: 1, prefixed: "x_abc" })).to.equal(false);
      expect(is({ code: "abc", prefixed: "y_ABC" })).to.equal(false);
    });

    it("ignores tags on a template literal, as typia did", function () {
      const is = accepts(`
        ${TAG_BASE}
        type MinLength10 = TagBase<{
          target: "string";
          kind: "minLength";
          value: 10;
          validate: "10 <= $input.length";
        }>;

        export interface TestModel {
          id: \`evt_\${string}\` & MinLength10;
        }
      `);

      expect(is({ id: "evt_" })).to.equal(true);
      expect(is({ id: "evt" })).to.equal(false);
    });
  });

  describe("functions and methods", function () {
    it("accepts any value, or none, for a function-typed property", function () {
      const source = `
        export interface TestModel {
          id: string;
          cb: () => void;
        }
      `;
      const node = testModelNode(source);
      const is = accepts(source);

      expect(node.kind === "object" && node.properties[1]).to.deep.equal({
        name: "cb",
        optional: false,
        node: { kind: "any" },
      });
      expect(is({ id: "a", cb: () => undefined })).to.equal(true);
      expect(is({ id: "a", cb: 1 })).to.equal(true);
      expect(is({ id: "a", cb: null })).to.equal(true);
      expect(is({ id: "a" })).to.equal(true);
      expect(is({ id: 1 })).to.equal(false);
    });

    it("lets an array through an object whose only property is a function", function () {
      const is = accepts(`
        export interface TestModel {
          cb: () => void;
        }
      `);

      expect(is([])).to.equal(true);
      expect(is({})).to.equal(true);
      expect(is(null)).to.equal(false);
    });

    it("reads a function with null or undefined as typia did", function () {
      const withNull = accepts(`
        export interface TestModel {
          cb: (() => void) | null;
        }
      `);
      const withUndefined = accepts(`
        export interface TestModel {
          cb: (() => void) | undefined;
        }
      `);

      expect(withNull([])).to.equal(true);
      expect(withNull({ cb: 1 })).to.equal(true);
      expect(withUndefined([])).to.equal(false);
      expect(withUndefined({ cb: 1 })).to.equal(true);
      expect(withUndefined({})).to.equal(true);
    });

    it("skips methods and accessors", function () {
      const source = `
        export interface TestModel {
          id: string;
          toText(): string;
          get size(): number;
        }
      `;
      const node = testModelNode(source);
      const is = accepts(source);

      expect(
        node.kind === "object" && node.properties.map((p) => p.name),
      ).to.deep.equal(["id"]);
      expect(is({ id: "a", toText: 1, size: "big" })).to.equal(true);
      expect(is({ id: 1 })).to.equal(false);
    });

    it("rejects an array for an object that has only methods", function () {
      const is = accepts(`
        export interface TestModel {
          toText(): string;
        }
      `);

      expect(is({})).to.equal(true);
      expect(is({ toText: 1 })).to.equal(true);
      expect(is([])).to.equal(false);
    });
  });

  describe("optional tuple elements", function () {
    it("accepts a tuple with or without its optional element", function () {
      const is = accepts(`
        export interface TestModel {
          pair: [number, number?];
        }
      `);

      expect(is({ pair: [1] })).to.equal(true);
      expect(is({ pair: [1, 2] })).to.equal(true);
      expect(is({ pair: [1, undefined] })).to.equal(true);
      expect(is({ pair: [1, null] })).to.equal(false);
      expect(is({ pair: [1, "x"] })).to.equal(false);
      expect(is({ pair: [] })).to.equal(false);
      expect(is({ pair: [1, 2, 3] })).to.equal(false);
    });

    it("accepts every length from the required elements to all of them", function () {
      const is = accepts(`
        export interface TestModel {
          triple: [number, string?, boolean?];
        }
      `);

      expect(is({ triple: [1] })).to.equal(true);
      expect(is({ triple: [1, "a"] })).to.equal(true);
      expect(is({ triple: [1, "a", true] })).to.equal(true);
      expect(is({ triple: [1, undefined, true] })).to.equal(true);
      expect(is({ triple: [1, "a", true, 1] })).to.equal(false);
    });

    it("checks optional elements before a rest element", function () {
      const is = accepts(`
        export interface TestModel {
          list: [number, string?, ...boolean[]];
        }
      `);

      expect(is({ list: [1] })).to.equal(true);
      expect(is({ list: [1, undefined, true, false] })).to.equal(true);
      expect(is({ list: [1, "a", 1] })).to.equal(false);
      expect(is({ list: [1, null] })).to.equal(false);
      expect(is({ list: [] })).to.equal(false);
    });
  });

  describe("@internal properties", function () {
    it("skips a property tagged @internal", function () {
      const source = `
        export interface TestModel {
          id: string;
          /** @internal */
          secret: number;
        }
      `;
      const node = testModelNode(source);

      expect(
        node.kind === "object" && node.properties.map((p) => p.name),
      ).to.deep.equal(["id"]);
      expect(accepts(source)({ id: "a", secret: "x" })).to.equal(true);
    });

    it("keeps a property whose @internal comment TypeScript does not attach to it", function () {
      // A comment after another member on the same line documents nothing:
      // TypeScript gives \`secret\` no tags, so typia validated it.
      const is = accepts(`
        export interface TestModel {
          id: string; /** @internal */ secret: number;
        }
      `);

      expect(is({ id: "a", secret: 1 })).to.equal(true);
      expect(is({ id: "a", secret: "x" })).to.equal(false);
    });
  });
});

// A type the tree cannot check fails the walk: it never becomes a node that
// accepts everything, which would let through rows typia rejected.
describe("toValidationNode refusals", function () {
  it("refuses a recursive type", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          name: string;
          children: TestModel[];
        }
      `),
    );

    expect(error.message).to.equal(
      "recursive type TestModel on children[] is not supported by typed-clickhouse generate yet",
    );
  });

  it("refuses a type that recurses through an array", function () {
    const error = generatorError(() =>
      testModelNode(`
        type Tree = string | Tree[];

        export interface TestModel {
          value: Tree;
        }
      `),
    );

    expect(error.message).to.equal(
      "recursive type Tree[] on value[] is not supported by typed-clickhouse generate yet",
    );
  });

  it("refuses a recursive type inside a JSON column", function () {
    const error = generatorError(() =>
      testModelNode(`
        type Json = { _clickhouse_mapped_type?: "JSON" };
        interface TreeNode {
          name: string;
          children: TreeNode[];
        }

        export interface TestModel {
          id: string;
          payload: TreeNode & Json;
        }
      `),
    );

    expect(error.message).to.equal(
      "recursive type TreeNode[] on payload.children[].children is not supported by typed-clickhouse generate yet",
    );
  });

  for (const [declared, key] of [
    ["Record<number, string>", "number"],
    ["{ [k: number]: number }", "number"],
    ["Record<`a_${string}`, number>", "`a_${string}`"],
  ] as const) {
    it(`refuses the index signature of ${declared}`, function () {
      const error = generatorError(() =>
        testModelNode(`
          export interface TestModel {
            m: ${declared};
          }
        `),
      );

      expect(error.message).to.equal(
        `index signature [key: ${key}] on m is not supported by typed-clickhouse generate yet`,
      );
    });
  }

  it("refuses more than one index signature", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          m: { [k: string]: number; [k: number]: number };
        }
      `),
    );

    expect(error.message).to.equal(
      "index signatures [key: string], [key: number] on m are not supported by typed-clickhouse generate yet",
    );
  });

  it("refuses a function in a union with other types", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          cb: (() => void) | string;
        }
      `),
    );

    expect(error.message).to.equal(
      "union of a function and other types string | (() => void) on cb is not supported by typed-clickhouse generate yet",
    );
  });

  it("refuses a template literal with a hole typia had no pattern for", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          id: \`a\${any}\`;
        }
      `),
    );

    expect(error.message).to.equal(
      "template literal type `a${any}` on id is not supported by typed-clickhouse generate yet",
    );
  });

  it("still refuses a Map, whose methods are skipped", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          m: Map<string, number>;
        }
      `),
    );

    expect(error.message).to.equal("unsupported type Map<string, number> on m");
  });

  it("refuses an index signature whose value type does not resolve", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          scores: Record<string, Gone>;
        }
      `),
    );

    expect(error.message).to.equal("could not resolve type of scores[string]");
  });
});

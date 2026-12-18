import { expect } from "chai";
import * as path from "node:path";
import { isInterfaceDeclaration } from "typescript/ast";
import { GeneratorError, type SourceLocation } from "../src/errors";
import { toValidationNode } from "../src/validation/toValidationNode";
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

// A type the tree cannot check fails the walk: it never becomes a node that
// accepts everything, which would let through rows typia rejected.
describe("toValidationNode refusals", function () {
  it("refuses a type the tree has no node for", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          id: \`evt_\${string}\`;
        }
      `),
    );

    expect(error.message).to.equal("unsupported type `evt_${string}` on id");
  });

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
      "recursive type TestModel on children[] is not supported",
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
      "recursive type Tree[] on value[] is not supported",
    );
  });

  it("refuses a tuple with an optional element", function () {
    const error = generatorError(() =>
      testModelNode(`
        export interface TestModel {
          pair: [number, string?];
        }
      `),
    );

    expect(error.message).to.equal(
      "unsupported tuple [number, (string | undefined)?] on pair",
    );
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

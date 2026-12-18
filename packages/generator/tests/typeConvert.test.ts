import { expect } from "chai";
import * as path from "node:path";
import { isInterfaceDeclaration } from "typescript/ast";
import { toColumns } from "../src/columns/typeConvert";
import { UnresolvedType } from "../src/columns/unsupportedType";
import { GeneratorError } from "../src/errors";
import { withTempProject } from "./helpers/tempProject";

const LIB_ENTRY = path.resolve(__dirname, "../../lib/src/browserCompatible.ts");

function tsconfig(compilerOptions: Record<string, unknown>): string {
  return JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "CommonJS",
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      paths: { "@typed-clickhouse/core": [LIB_ENTRY] },
      ...compilerOptions,
    },
  });
}

/** The columns of the `TestModel` interface declared in `source`. */
function testModelColumns(
  source: string,
  compilerOptions: Record<string, unknown> = {},
) {
  return withTempProject(
    { "model.ts": source, "tsconfig.json": tsconfig(compilerOptions) },
    (project, root) => {
      const sourceFile = project.program.getSourceFile(
        path.join(root, "model.ts"),
      );
      if (sourceFile === undefined) throw new Error("model.ts not found");
      const interfaceDecl = sourceFile.statements.find(
        (s) => isInterfaceDeclaration(s) && s.name.text === "TestModel",
      );
      if (!interfaceDecl) throw new Error("TestModel interface not found");
      const type = project.checker.getTypeAtLocation(interfaceDecl);
      return toColumns(type, project.checker, { allowIndexSignatures: false });
    },
  );
}

describe("typeConvert mappings for helper types", function () {
  it("marks DateTime64String fields with the stringDate annotation", function () {
    // The CLI's live round-trip harness builds its date columns in this
    // shape. If the plugin stops emitting it, update that fixture too.
    const source = `
      import { DateTime64String } from "@typed-clickhouse/core";

      export interface TestModel {
        recordedAt: DateTime64String<3>;
      }
    `;

    const [recordedAt] = testModelColumns(source);

    expect(recordedAt.data_type).to.equal("DateTime(3)");
    expect(recordedAt.annotations).to.deep.include(["stringDate", true]);
  });

  it("maps DateTime, DateTime64, numeric aliases, Decimal and LowCardinality", function () {
    const source = `
      import { DateTime, DateTime64, Int8, UInt16, Float32, Float64, Decimal, LowCardinality } from "@typed-clickhouse/core";

      export interface TestModel {
        dt: DateTime;
        dtMs: DateTime64<3>;
        i8: Int8;
        u16: UInt16;
        f32: Float32;
        f64: Float64;
        price: Decimal<10, 2>;
        status: string & LowCardinality;
      }
    `;

    const columns = testModelColumns(source);
    const byName: Record<string, any> = Object.fromEntries(
      columns.map((c) => [c.name, c]),
    );

    expect(byName.dt.data_type).to.equal("DateTime");
    expect(byName.dtMs.data_type).to.equal("DateTime(3)");

    expect(byName.i8.data_type).to.equal("Int8");
    expect(byName.u16.data_type).to.equal("UInt16");
    expect(byName.f32.data_type).to.equal("Float32");
    expect(byName.f64.data_type).to.equal("Float64");

    expect(byName.price.data_type).to.equal("Decimal(10, 2)");

    expect(byName.status.data_type).to.equal("String");
    expect(byName.status.annotations).to.deep.include(["LowCardinality", true]);
  });

  it('maps Date & Aggregated<"argMax", [Date, Date]> to AggregateFunction(argMax, DateTime, DateTime)', () => {
    const source = `
      import { Aggregated } from "@typed-clickhouse/core";

      export interface TestModel {
        // return type is Date, but AggregateFunction argument types should be DateTime, DateTime
        created: Date & Aggregated<"argMax", [Date, Date]>;
      }
    `;

    const columns = testModelColumns(source);
    expect(columns).to.have.length(1);
    const col = columns[0];

    // Column data type for Date should remain DateTime (framework default)
    expect(col.data_type).to.equal("DateTime");

    // Aggregation annotation should be present and use DateTime for arguments
    const agg = col.annotations.find(([k]) => k === "aggregationFunction");
    expect(agg).to.not.be.undefined;
    const aggPayload = (agg as any)[1];

    expect(aggPayload.functionName).to.equal("argMax");
    expect(aggPayload.argumentTypes).to.deep.equal(["DateTime", "DateTime"]);
  });

  it('maps DateTime64<3> & Aggregated<"argMax", [DateTime64<3>, DateTime64<6>]> to preserve precision', () => {
    const source = `
      import { Aggregated, DateTime64 } from "@typed-clickhouse/core";

      export interface TestModel {
        // Test that DateTime64 with precision is preserved in aggregation arguments
        created: DateTime64<3> & Aggregated<"argMax", [DateTime64<3>, DateTime64<6>]>;
      }
    `;

    const columns = testModelColumns(source);
    expect(columns).to.have.length(1);
    const col = columns[0];

    // Column data type should be DateTime(3) for DateTime64<3>
    expect(col.data_type).to.equal("DateTime(3)");

    // Aggregation annotation should preserve the DateTime64 precisions
    const agg = col.annotations.find(([k]) => k === "aggregationFunction");
    expect(agg).to.not.be.undefined;
    const aggPayload = (agg as any)[1];

    expect(aggPayload.functionName).to.equal("argMax");
    expect(aggPayload.argumentTypes).to.deep.equal([
      "DateTime(3)",
      "DateTime(6)",
    ]);
  });

  it('maps UInt64 & SimpleAggregated<"sum", UInt64> to SimpleAggregateFunction annotation', () => {
    const source = `
      import { SimpleAggregated, UInt64 } from "@typed-clickhouse/core";

      export interface TestModel {
        row_count: UInt64 & SimpleAggregated<"sum", UInt64>;
      }
    `;

    const columns = testModelColumns(source);
    expect(columns).to.have.length(1);
    const col = columns[0];

    expect(col.name).to.equal("row_count");
    expect(col.data_type).to.equal("UInt64");

    const simpleAgg = col.annotations.find(
      ([k]) => k === "simpleAggregationFunction",
    );
    expect(simpleAgg).to.not.be.undefined;
    const simpleAggPayload = (simpleAgg as any)[1];
    expect(simpleAggPayload.functionName).to.equal("sum");
    expect(simpleAggPayload.argumentType).to.equal("UInt64");
  });

  it("handles multiple SimpleAggregated fields with different functions", () => {
    const source = `
      import { SimpleAggregated, DateTime } from "@typed-clickhouse/core";

      export interface TestModel {
        row_count: number & SimpleAggregated<"sum", number>;
        max_value: number & SimpleAggregated<"max", number>;
        min_value: number & SimpleAggregated<"min", number>;
        last_updated: Date & SimpleAggregated<"anyLast", Date>;
      }
    `;

    const columns = testModelColumns(source);
    expect(columns).to.have.length(4);

    // Test sum
    const sumCol = columns.find((c) => c.name === "row_count");
    expect(sumCol).to.not.be.undefined;
    const sumAgg = sumCol!.annotations.find(
      ([k]) => k === "simpleAggregationFunction",
    );
    expect(sumAgg).to.not.be.undefined;
    expect((sumAgg as any)[1].functionName).to.equal("sum");

    // Test max
    const maxCol = columns.find((c) => c.name === "max_value");
    expect(maxCol).to.not.be.undefined;
    const maxAgg = maxCol!.annotations.find(
      ([k]) => k === "simpleAggregationFunction",
    );
    expect(maxAgg).to.not.be.undefined;
    expect((maxAgg as any)[1].functionName).to.equal("max");

    // Test min
    const minCol = columns.find((c) => c.name === "min_value");
    expect(minCol).to.not.be.undefined;
    const minAgg = minCol!.annotations.find(
      ([k]) => k === "simpleAggregationFunction",
    );
    expect(minAgg).to.not.be.undefined;
    expect((minAgg as any)[1].functionName).to.equal("min");

    // Test anyLast with Date -> DateTime conversion
    const lastCol = columns.find((c) => c.name === "last_updated");
    expect(lastCol).to.not.be.undefined;
    expect(lastCol!.data_type).to.equal("DateTime");
    const lastAgg = lastCol!.annotations.find(
      ([k]) => k === "simpleAggregationFunction",
    );
    expect(lastAgg).to.not.be.undefined;
    expect((lastAgg as any)[1].functionName).to.equal("anyLast");
    expect((lastAgg as any)[1].argumentType).to.equal("DateTime");
  });

  it("maps FixedString with size parameter", function () {
    const source = `
      import { FixedString, Key, DateTime } from "@typed-clickhouse/core";

      export interface TestModel {
        id: Key<string>;
        created_at: DateTime;
        md5_hash: string & FixedString<16>;
        sha256_hash: string & FixedString<32>;
        ipv6_address: string & FixedString<16>;
      }
    `;

    const columns = testModelColumns(source);
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

    expect(byName.md5_hash.data_type).to.equal("FixedString(16)");
    expect(byName.sha256_hash.data_type).to.equal("FixedString(32)");
    expect(byName.ipv6_address.data_type).to.equal("FixedString(16)");

    // Verify other fields still work
    expect(byName.id.data_type).to.equal("String");
    expect(byName.created_at.data_type).to.equal("DateTime");
  });

  it("maps Codec annotations for compression", function () {
    const source = `
        import { ClickHouseCodec } from "@typed-clickhouse/core";

        export interface TestModel {
          id: string;
          log_blob: Record<string, any> & ClickHouseCodec<"ZSTD(3)">;
          timestamp: Date & ClickHouseCodec<"Delta, LZ4">;
          temperature: number & ClickHouseCodec<"Gorilla, ZSTD(3)">;
          user_agent: string & ClickHouseCodec<"ZSTD(3)">;
          tags: string[] & ClickHouseCodec<"ZSTD(1)">;
          no_codec: string;
        }
      `;
    const columns = testModelColumns(source);
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

    expect(byName.id.codec).to.equal(null);
    expect(byName.log_blob.codec).to.equal("ZSTD(3)");
    expect(byName.timestamp.codec).to.equal("Delta, LZ4");
    expect(byName.temperature.codec).to.equal("Gorilla, ZSTD(3)");
    expect(byName.user_agent.codec).to.equal("ZSTD(3)");
    expect(byName.tags.codec).to.equal("ZSTD(1)");
    expect(byName.no_codec.codec).to.equal(null);
  });

  it("maps Materialized annotations for computed columns", function () {
    const source = `
        import { ClickHouseMaterialized, UInt64 } from "@typed-clickhouse/core";

        export interface TestModel {
          timestamp: Date;
          userId: string;
          eventDate: Date & ClickHouseMaterialized<"toDate(timestamp)">;
          userHash: UInt64 & ClickHouseMaterialized<"cityHash64(userId)">;
          no_materialized: string;
        }
      `;
    const columns = testModelColumns(source);
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

    expect(byName.timestamp.materialized).to.equal(null);
    expect(byName.userId.materialized).to.equal(null);
    expect(byName.eventDate.materialized).to.equal("toDate(timestamp)");
    expect(byName.userHash.materialized).to.equal("cityHash64(userId)");
    expect(byName.no_materialized.materialized).to.equal(null);
  });

  it("extracts TSDoc comments from interface properties", function () {
    const source = `
        export interface TestModel {
          /** The unique identifier for the record */
          id: string;

          /** Unix timestamp when the event occurred */
          timestamp: number;

          /**
           * Multi-line comment describing the status.
           * Can be active, inactive, or pending.
           */
          status: string;

          // Regular comment - should NOT be extracted
          regularComment: string;

          noComment: boolean;
        }
      `;
    const columns = testModelColumns(source);
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

    // TSDoc comments should be extracted
    expect(byName.id.comment).to.equal("The unique identifier for the record");
    expect(byName.timestamp.comment).to.equal(
      "Unix timestamp when the event occurred",
    );

    // Multi-line TSDoc should be preserved
    expect(byName.status.comment).to.include(
      "Multi-line comment describing the status",
    );
    expect(byName.status.comment).to.include(
      "Can be active, inactive, or pending",
    );

    // Regular // comments should NOT be extracted
    expect(byName.regularComment.comment).to.equal(null);

    // Fields without comments should have null
    expect(byName.noComment.comment).to.equal(null);
  });

  it("extracts TSDoc comments with special characters", function () {
    const source = `
        export interface TestModel {
          /** User's email address (must be valid) */
          email: string;

          /** Price in USD ($) */
          price: number;

          /** Contains "quoted" text */
          quoted: string;

          /** SQL expression: SELECT * FROM users WHERE id = 1 */
          sqlExample: string;
        }
      `;
    const columns = testModelColumns(source);
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

    expect(byName.email.comment).to.equal(
      "User's email address (must be valid)",
    );
    expect(byName.price.comment).to.equal("Price in USD ($)");
    expect(byName.quoted.comment).to.equal('Contains "quoted" text');
    expect(byName.sqlExample.comment).to.equal(
      "SQL expression: SELECT * FROM users WHERE id = 1",
    );
  });

  it("extracts TSDoc comments alongside other column metadata", function () {
    const source = `
        import { Key, DateTime, ClickHouseDefault, ClickHouseCodec } from "@typed-clickhouse/core";

        export interface TestModel {
          /** Primary identifier for the record */
          id: Key<string>;

          /** When the record was created */
          createdAt: DateTime & ClickHouseDefault<"now()">;

          /** Compressed payload data */
          payload: string & ClickHouseCodec<"ZSTD(3)">;
        }
      `;
    const columns = testModelColumns(source);
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

    // Comments should be extracted alongside other metadata
    expect(byName.id.comment).to.equal("Primary identifier for the record");
    expect(byName.id.primary_key).to.equal(true);

    expect(byName.createdAt.comment).to.equal("When the record was created");
    expect(byName.createdAt.default).to.equal("now()");

    expect(byName.payload.comment).to.equal("Compressed payload data");
    expect(byName.payload.codec).to.equal("ZSTD(3)");
  });

  it("renders inline link tags and inherited comments as TypeScript 5.9 did", function () {
    // Every expected comment below is what lib's toColumns returned for this
    // source on TypeScript 5.9 (displayPartsToString of the property's
    // documentation comment), quirks included: the label runs into the name
    // when the link resolves, and an unresolved link keeps a trailing space.
    const source = `
      interface Address {
        street: string;
      }

      interface Undocumented {
        firstBase: string;
      }

      interface Documented {
        /** Only the second base describes it */
        firstBase: string;
        /** Described in the base */
        inheritDoc: string;
      }

      export interface TestModel extends Undocumented, Documented {
        /** Link to {@link Address} here */
        link: string;
        /** Code {@linkcode Address} */
        linkcode: string;
        /** Plain {@linkplain Address} */
        linkplain: string;
        /** Piped {@link Address | the address} */
        pipeLabel: string;
        /** Spaced {@link Address the address} */
        spaceLabel: string;
        /** Docs at {@link https://clickhouse.com/docs the manual} */
        url: string;
        /** Missing {@link NotDeclared} target */
        unresolved: string;
        /**
         * Mixed {@link Address.street} text with \`code\`.
         * @param value ignored {@link Address}
         * @deprecated use another column
         */
        mixed: string;
        /** @inheritDoc */
        inheritDoc: string;
        firstBase: string;
      }
    `;

    const columns = testModelColumns(source);

    expect(columns.map((c) => [c.name, c.comment])).to.deep.equal([
      ["link", "Link to {@link Address} here"],
      ["linkcode", "Code {@linkcode Address}"],
      ["linkplain", "Plain {@linkplain Address}"],
      ["pipeLabel", "Piped {@link Addressthe address}"],
      ["spaceLabel", "Spaced {@link Addressthe address}"],
      ["url", "Docs at {@link https://clickhouse.com/docs the manual}"],
      ["unresolved", "Missing {@link NotDeclared } target"],
      ["mixed", "Mixed {@link Address.street} text with `code`."],
      // @inheritDoc with no text of its own takes the base's comment
      ["inheritDoc", "Described in the base"],
      // 5.9 stops at the first base that has the property, even undescribed
      ["firstBase", null],
    ]);
  });
});

describe("typeConvert enums and literal unions", function () {
  // Expected values are what lib's toColumns returned on TypeScript 5.9. The
  // members keep their declaration order, which is the order of the Enum
  // column type in ClickHouse.
  it("maps numeric, string and non-sequential enums in declaration order", function () {
    const source = `
      export enum Level { Low, Mid, High }
      export enum Color { Red = "red", Green = "green", Blue = "blue" }
      export enum Sparse { Ten = 10, One = 1, Five = 5, Hundred = 100 }
      export enum Reversed { Z = "z", A = "a", M = "m" }

      export interface TestModel {
        level: Level;
        color: Color;
        sparse: Sparse;
        reversed: Reversed;
        sparseList: Sparse[];
      }
    `;

    const columns = testModelColumns(source);

    const sparse = {
      name: "Sparse",
      values: [
        { name: "Ten", value: { Int: 10 } },
        { name: "One", value: { Int: 1 } },
        { name: "Five", value: { Int: 5 } },
        { name: "Hundred", value: { Int: 100 } },
      ],
    };
    expect(columns.map((c) => [c.name, c.data_type])).to.deep.equal([
      [
        "level",
        {
          name: "Level",
          values: [
            { name: "Low", value: { Int: 0 } },
            { name: "Mid", value: { Int: 1 } },
            { name: "High", value: { Int: 2 } },
          ],
        },
      ],
      [
        "color",
        {
          name: "Color",
          values: [
            { name: "Red", value: { String: "red" } },
            { name: "Green", value: { String: "green" } },
            { name: "Blue", value: { String: "blue" } },
          ],
        },
      ],
      ["sparse", sparse],
      [
        "reversed",
        {
          name: "Reversed",
          values: [
            { name: "Z", value: { String: "z" } },
            { name: "A", value: { String: "a" } },
            { name: "M", value: { String: "m" } },
          ],
        },
      ],
      ["sparseList", { elementType: sparse, elementNullable: false }],
    ]);
  });

  it("maps a string literal union to a LowCardinality String", function () {
    const source = `
      export interface TestModel {
        status: "pending" | "active" | "inactive";
      }
    `;

    const [status] = testModelColumns(source);

    expect(status.data_type).to.equal("String");
    expect(status.annotations).to.deep.equal([["LowCardinality", true]]);
  });
});

describe("typeConvert unresolved types", function () {
  // TypeScript gives an unresolved type its error type, which is assignable
  // to Date: lib made such a field a DateTime column.
  it("throws UnresolvedType for a property whose type does not resolve", function () {
    const source = `
      import { Gone } from "./gone";

      export interface TestModel {
        ok: string;
        missing: Gone;
      }
    `;

    expect(() => testModelColumns(source))
      .to.throw(UnresolvedType)
      .with.property("fieldName", "missing");
  });

  it("throws UnresolvedType for an array element that does not resolve", function () {
    const source = `
      export interface TestModel {
        misspelt?: NotDeclared[];
      }
    `;

    expect(() => testModelColumns(source))
      .to.throw(UnresolvedType)
      .with.property("fieldName", "misspelt");
  });
});

// Ruling R18: a recursive type has no finite column list, in a JSON column
// too. The walk fails on it, with the wording the validation walk uses, in
// place of recursing until the stack is gone.
describe("typeConvert recursive types", function () {
  const NOT_YET = "is not supported by typed-clickhouse generate yet";

  /** The GeneratorError `toColumns` throws for `source`'s TestModel. */
  function refusal(source: string): GeneratorError {
    try {
      testModelColumns(source);
    } catch (e) {
      expect(e).to.be.instanceOf(GeneratorError);
      return e as GeneratorError;
    }
    throw new Error("expected a GeneratorError, nothing was thrown");
  }

  it("refuses a property that holds the row type again", function () {
    const error = refusal(`
      export interface TestModel {
        name: string;
        children: TestModel[];
      }
    `);

    expect(error.message).to.equal(
      `recursive type TestModel on children[] ${NOT_YET}`,
    );
  });

  it("refuses a nullable or optional property of the row type", function () {
    const message = (declared: string) =>
      refusal(`
        export interface TestModel {
          name: string;
          next: ${declared};
        }
      `).message;

    expect(message("TestModel | null")).to.equal(
      `recursive type TestModel on next ${NOT_YET}`,
    );
    expect(message("TestModel | undefined")).to.equal(
      `recursive type TestModel on next ${NOT_YET}`,
    );
  });

  it("refuses a recursion that goes through a nested object", function () {
    const error = refusal(`
      interface Inner {
        label: string;
        back: TestModel;
      }

      export interface TestModel {
        name: string;
        inner: Inner;
      }
    `);

    expect(error.message).to.equal(
      `recursive type TestModel on inner.back ${NOT_YET}`,
    );
  });

  it("refuses a recursion between two types that neither is the row type", function () {
    const error = refusal(`
      interface A {
        b: B;
      }
      interface B {
        a: A;
      }

      export interface TestModel {
        a: A;
      }
    `);

    expect(error.message).to.equal(`recursive type A on a.b.a ${NOT_YET}`);
  });

  it("refuses a recursion through a map value", function () {
    const error = refusal(`
      export interface TestModel {
        byName: Record<string, TestModel>;
      }
    `);

    expect(error.message).to.equal(
      `recursive type TestModel on byName[string] ${NOT_YET}`,
    );
  });

  it("refuses a recursion through a named tuple", function () {
    const error = refusal(`
      import { ClickHouseNamedTuple } from "@typed-clickhouse/core";

      interface Pair {
        left: string;
        rest: Pair & ClickHouseNamedTuple;
      }

      export interface TestModel {
        pair: Pair & ClickHouseNamedTuple;
      }
    `);

    expect(error.message).to.equal(
      `recursive type Pair & ClickHouseNamedTuple on pair.rest ${NOT_YET}`,
    );
  });

  it("refuses a recursion through a union alias", function () {
    const error = refusal(`
      type Tree = string | Tree[];

      export interface TestModel {
        value: Tree;
      }
    `);

    expect(error.message).to.equal(
      `recursive type Tree on value[number] ${NOT_YET}`,
    );
  });

  it("refuses an alias of an array of itself and a map of itself", function () {
    expect(
      refusal(`
        type Tree = Tree[];

        export interface TestModel {
          value: Tree;
        }
      `).message,
    ).to.equal(`recursive type Tree on value[] ${NOT_YET}`);

    expect(
      refusal(`
        interface Json {
          [key: string]: Json;
        }

        export interface TestModel {
          value: Json;
        }
      `).message,
    ).to.equal(`recursive type Json on value[string] ${NOT_YET}`);
  });

  it("refuses a recursion in an aggregate function's argument", function () {
    const error = refusal(`
      import { Aggregated } from "@typed-clickhouse/core";

      interface Node {
        latest: Aggregated<"argMax", [Node, Date]>;
      }

      export interface TestModel {
        node: Node;
      }
    `);

    expect(error.message).to.equal(
      `recursive type Node on node.latest ${NOT_YET}`,
    );
  });

  it("refuses a generic type that expands itself at every level, which never meets the same type twice", function () {
    const error = refusal(`
      interface Box<T> {
        value: T;
        inner: Box<T[]>;
      }

      export interface TestModel {
        box: Box<string>;
      }
    `);

    expect(error.message).to.match(
      /^recursive type nested more than 100 levels deep on box\.inner\.inner\S* \.\.\. \S+ is not supported by typed-clickhouse generate yet$/,
    );
  });

  it("refuses a recursive type inside a JSON column", function () {
    // getJsonMappedType reads the typed paths of the JSON column's interface
    // and used to give up silently when that failed.
    const error = refusal(`
      import { ClickHouseJson } from "@typed-clickhouse/core";

      interface TreeNode {
        name: string;
        children: TreeNode[];
      }

      export interface TestModel {
        id: string;
        payload: TreeNode & ClickHouseJson;
      }
    `);

    expect(error.message).to.equal(
      `recursive type TreeNode on payload.children[] ${NOT_YET}`,
    );
  });

  it("refuses a JSON column whose interface holds the row type", function () {
    const error = refusal(`
      import { ClickHouseJson } from "@typed-clickhouse/core";

      export interface TestModel {
        id: string;
        payload: TestModel & ClickHouseJson;
      }
    `);

    expect(error.message).to.equal(
      `recursive type TestModel on payload ${NOT_YET}`,
    );
  });

  it("does not take one type used twice side by side for a recursion", function () {
    const source = `
      interface Point {
        x: number;
        y: number;
      }

      export interface TestModel {
        a: Point;
        b: Point;
        path: Point[];
        byName: Record<string, Point>;
        maybe: Point | null;
      }
    `;

    const columns = testModelColumns(source);

    expect(columns.map((c) => c.name)).to.deep.equal([
      "a",
      "b",
      "path",
      "byName",
      "maybe",
    ]);
    const [a, b] = columns.map((c) => c.data_type as { columns: unknown[] });
    expect(a.columns).to.have.length(2);
    expect(b.columns).to.have.length(2);
  });

  it("does not take a bare JSON column for a recursion", function () {
    const columns = testModelColumns(`
      import { ClickHouseJson } from "@typed-clickhouse/core";

      export interface TestModel {
        plain: ClickHouseJson;
        limited: ClickHouseJson<10>;
        maybe: ClickHouseJson | null;
      }
    `);

    expect(columns.map((c) => c.name)).to.deep.equal([
      "plain",
      "limited",
      "maybe",
    ]);
  });

  it("does not take a type that is shared by two JSON columns for a recursion", function () {
    const columns = testModelColumns(`
      import { ClickHouseJson } from "@typed-clickhouse/core";

      interface Shape {
        kind: string;
      }

      export interface TestModel {
        first: Shape & ClickHouseJson;
        second: Shape & ClickHouseJson;
      }
    `);

    expect(columns.map((c) => c.name)).to.deep.equal(["first", "second"]);
  });
});

describe("openProject", function () {
  it('opens a project whose tsconfig sets "moduleResolution": "node"', function () {
    // TypeScript 7.1 removed node10 resolution (TS5108). The generator
    // overrides resolution in memory, so such a project still opens and its
    // imports still resolve.
    const source = `
      import { Int8 } from "@typed-clickhouse/core";

      export interface TestModel {
        small: Int8;
      }
    `;

    const columns = testModelColumns(source, { moduleResolution: "node" });

    expect(columns.map((c) => [c.name, c.data_type])).to.deep.equal([
      ["small", "Int8"],
    ]);
  });

  it("fails with a GeneratorError naming any other option TypeScript 7 removed", function () {
    const open = () =>
      withTempProject(
        {
          "model.ts": "export interface TestModel { id: string }",
          "tsconfig.json": tsconfig({ baseUrl: "." }),
        },
        () => undefined,
      );

    expect(open)
      .to.throw(GeneratorError)
      .with.property("message")
      .that.matches(/TS5102: Option 'baseUrl' has been removed/);
  });

  it("reports a tsconfig parse error once", function () {
    // The parse errors go to createProgram as configFileParsingDiagnostics;
    // the program's own diagnostics must not repeat them.
    const open = () =>
      withTempProject(
        {
          "model.ts": "export interface TestModel { id: string }",
          "tsconfig.json": tsconfig({ notARealOption: true }),
        },
        () => undefined,
      );

    expect(open).to.throw(GeneratorError);
    let message = "";
    try {
      open();
    } catch (e) {
      message = (e as GeneratorError).message;
    }
    expect(message.match(/TS5023/g)).to.have.length(1);
    expect(message).to.contain("Unknown compiler option 'notARealOption'");
  });

  it("fails with a GeneratorError naming the path when there is no tsconfig.json", function () {
    let error: unknown;
    try {
      withTempProject(
        { "model.ts": "export interface TestModel { id: string }" },
        () => undefined,
      );
    } catch (e) {
      error = e;
    }
    expect(error).to.be.instanceOf(GeneratorError);
    const { message, location } = error as GeneratorError;
    expect(location).to.equal(undefined);
    const dir = message.match(/^No tsconfig\.json in (.*?)\. /)?.[1];
    expect(dir, message).to.match(/tch-generator-/);
    expect(message).to.include(
      "typed-clickhouse reads the tsconfig.json of the project directory",
    );
    expect(message).not.to.include("api: client error");
  });

  it("fails with a GeneratorError on a tsconfig.json that includes no files", function () {
    // A solution-style tsconfig: no files of its own, only references to
    // the configs that have them. The generator reads that one file, so it
    // would find no tables and write an empty `models`.
    const open = () =>
      withTempProject(
        {
          "app/model.ts": "export interface TestModel { id: string }",
          "tsconfig.app.json": JSON.stringify({
            compilerOptions: { composite: true, strict: true },
            include: ["app"],
          }),
          "tsconfig.json": JSON.stringify({
            files: [],
            references: [{ path: "./tsconfig.app.json" }],
          }),
        },
        () => undefined,
      );

    expect(open)
      .to.throw(GeneratorError)
      .with.property("message")
      .that.matches(/^The project's tsconfig\.json includes no files/)
      .and.matches(/references/)
      .and.matches(/"include"/);
  });
});

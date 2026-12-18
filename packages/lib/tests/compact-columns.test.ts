import { expect } from "chai";
import type { Column } from "../src/dataModels/dataModelTypes";
import {
  COLUMN_DEFAULTS,
  compactColumns,
  expandColumns,
} from "../src/dataModels/compactColumns";
import { MaterializedView, OlapTable } from "../src/dmv2/index";
import { getInternalRegistry } from "../src/dmv2/internal";
import type { ValidationNode } from "../src/validation/ir";
import type { IdentifierBrandedString } from "../src/sqlHelpers";
import { testTable } from "./helpers/generated";

/**
 * A full column with its keys in the order the generator's `toColumns` writes
 * them, which is the order expansion has to reproduce. (`testColumn` in
 * helpers/generated.ts lists them in another order, and `JSON.stringify` sees
 * the difference.)
 */
function testColumn(
  name: string,
  data_type: Column["data_type"],
  overrides: Partial<Column> = {},
): Column {
  return {
    name: name as IdentifierBrandedString,
    data_type,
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
    ...overrides,
  };
}

/**
 * One column of every kind the generator's `toColumns` builds, each with its
 * keys in the order `toColumns` writes them (that order is what expansion has
 * to reproduce).
 */
const everyKind: Column[] = [
  testColumn("plain", "String"),
  testColumn("nullable", { nullable: "String" }, { required: false }),
  testColumn("keyed", "UInt64", { primary_key: true }),
  testColumn("defaulted", "DateTime", { default: "now()" }),
  testColumn("materialized", "UInt64", { materialized: "length(plain)" }),
  testColumn("aliased", "UInt64", { alias: "length(plain)" }),
  testColumn("expiring", "DateTime", { ttl: "expiring + INTERVAL 1 DAY" }),
  testColumn("compressed", "String", { codec: "ZSTD(1)" }),
  testColumn("commented", "String", { comment: "a note" }),
  testColumn("tagged", "String", {
    annotations: [["LowCardinality", true]],
  }),
  testColumn("nested", {
    name: "nested_row",
    jwt: false,
    columns: [testColumn("inner", "String", { default: "'x'" })],
  }),
  testColumn("everything", "String", {
    required: false,
    primary_key: true,
    default: "'x'",
    codec: "ZSTD(1)",
    ttl: "t + INTERVAL 1 DAY",
    comment: "all of it",
    annotations: [["LowCardinality", true]],
  }),
];

describe("compact columns", () => {
  describe("compactColumns", () => {
    it("keeps only name, data_type and required on a column with every default", () => {
      const [compact] = compactColumns([testColumn("id", "String")]);
      expect(compact).to.deep.equal({
        name: "id",
        data_type: "String",
        required: true,
      });
      expect(Object.keys(compact)).to.deep.equal([
        "name",
        "data_type",
        "required",
      ]);
    });

    it("keeps required whatever its value", () => {
      const [compact] = compactColumns([
        testColumn("id", { nullable: "String" }, { required: false }),
      ]);
      expect(compact).to.deep.equal({
        name: "id",
        data_type: { nullable: "String" },
        required: false,
      });
    });

    it("keeps each field that is not its default", () => {
      const [compact] = compactColumns([
        testColumn("at", "DateTime", {
          default: "now()",
          codec: "ZSTD(1)",
          primary_key: true,
          annotations: [["LowCardinality", true]],
        }),
      ]);
      expect(Object.keys(compact).sort()).to.deep.equal(
        [
          "annotations",
          "codec",
          "data_type",
          "default",
          "name",
          "primary_key",
          "required",
        ].sort(),
      );
      expect(compact.default).to.equal("now()");
      expect(compact.codec).to.equal("ZSTD(1)");
      expect(compact.primary_key).to.equal(true);
      expect(compact.annotations).to.deep.equal([["LowCardinality", true]]);
    });

    it("keeps the remaining fields in the order it receives them", () => {
      const [compact] = compactColumns([
        {
          name: "at",
          data_type: "DateTime",
          primary_key: true,
          required: true,
          unique: false,
          default: "now()",
          materialized: null,
          alias: null,
          ttl: null,
          codec: "ZSTD(1)",
          annotations: [],
          comment: null,
        } as Column,
      ]);
      expect(Object.keys(compact)).to.deep.equal([
        "name",
        "data_type",
        "primary_key",
        "required",
        "default",
        "codec",
      ]);
    });

    it("does not change the columns it is given", () => {
      const columns = [testColumn("id", "String", { default: "'x'" })];
      const before = JSON.stringify(columns);
      compactColumns(columns);
      expect(JSON.stringify(columns)).to.equal(before);
    });

    it("leaves the columns inside a Nested data_type as they are", () => {
      const nested = testColumn("nested", {
        name: "nested_row",
        jwt: false,
        columns: [testColumn("inner", "String")],
      });
      const [compact] = compactColumns([nested]);
      expect(compact.data_type).to.equal(nested.data_type);
    });
  });

  describe("expandColumns", () => {
    it("gives back, key order included, what compactColumns was given", () => {
      const expanded = expandColumns(compactColumns(everyKind));
      expect(JSON.stringify(expanded)).to.equal(JSON.stringify(everyKind));
    });

    it("returns full columns unchanged, key order included", () => {
      const expanded = expandColumns(everyKind);
      expect(JSON.stringify(expanded)).to.equal(JSON.stringify(everyKind));
    });

    it("writes every field in the order the generator wrote them", () => {
      const [column] = expandColumns([
        { name: "id" as Column["name"], data_type: "String", required: true },
      ]);
      expect(Object.keys(column)).to.deep.equal([
        "name",
        "data_type",
        "primary_key",
        "required",
        "unique",
        "default",
        "materialized",
        "alias",
        "ttl",
        "codec",
        "annotations",
        "comment",
      ]);
    });

    it("fills a missing field from COLUMN_DEFAULTS", () => {
      const [column] = expandColumns([
        { name: "id" as Column["name"], data_type: "String", required: true },
      ]);
      expect(column).to.deep.equal({
        name: "id",
        data_type: "String",
        primary_key: COLUMN_DEFAULTS.primary_key,
        required: true,
        unique: COLUMN_DEFAULTS.unique,
        default: COLUMN_DEFAULTS.default,
        materialized: COLUMN_DEFAULTS.materialized,
        alias: COLUMN_DEFAULTS.alias,
        ttl: COLUMN_DEFAULTS.ttl,
        codec: COLUMN_DEFAULTS.codec,
        annotations: [],
        comment: COLUMN_DEFAULTS.comment,
      });
    });

    it("does not share an annotations array between expanded columns", () => {
      const compact = compactColumns([
        testColumn("a", "String"),
        testColumn("b", "String"),
      ]);
      const [a, b] = expandColumns(compact);
      const [again] = expandColumns(compact);
      expect(a.annotations).to.not.equal(b.annotations);
      expect(a.annotations).to.not.equal(again.annotations);
      a.annotations.push(["LowCardinality", true]);
      expect(b.annotations).to.deep.equal([]);
      expect(again.annotations).to.deep.equal([]);
    });
  });

  describe("an OlapTable built from compact columns", () => {
    interface Row {
      id: string;
      at: string;
      doubled: number;
      label: string;
    }

    const full: Column[] = [
      testColumn("id", "String", { primary_key: true }),
      testColumn("at", "DateTime", { default: "now()" }),
      testColumn("doubled", "UInt64", { alias: "id * 2" }),
      testColumn("label", "String", { codec: "ZSTD(1)" }),
    ];

    const rowTree: ValidationNode = {
      kind: "object",
      properties: [
        { name: "id", optional: false, node: { kind: "string", tags: [] } },
        { name: "at", optional: false, node: { kind: "string", tags: [] } },
        {
          name: "doubled",
          optional: false,
          node: { kind: "number", tags: [] },
        },
        { name: "label", optional: false, node: { kind: "string", tags: [] } },
      ],
      index: undefined,
    };

    beforeEach(() => {
      const registry = getInternalRegistry();
      registry.tables.clear();
      registry.materializedViews.clear();
    });

    const compactTable = () =>
      new OlapTable<Row>(
        "events",
        {},
        {
          kind: "table",
          key: "events",
          columns: compactColumns(full),
          validation: rowTree,
        },
      );

    it("has columnArray deep-equal to the full columns", () => {
      const table = compactTable();
      expect(JSON.stringify(table.columnArray)).to.equal(JSON.stringify(full));
    });

    it("indexes the expanded columns by name", () => {
      const table = compactTable();
      expect(table.columns.at).to.equal(table.columnArray[1]);
      expect(table.columns.at.default).to.equal("now()");
      expect(table.columns.doubled.alias).to.equal("id * 2");
    });

    it("treats a compact DEFAULT column as optional on insert", async () => {
      const table = compactTable();
      const insert = (record: unknown) =>
        (table as any).validateInsertRecords([record]);

      // `at` is DEFAULT: an insert may leave it out ...
      expect((await insert({ id: "1", label: "x" })).valid).to.have.length(1);
      // ... but if it is there, it is still checked.
      expect(
        (await insert({ id: "1", label: "x", at: "2024-01-01 00:00:00" }))
          .valid,
      ).to.have.length(1);
      expect(
        (await insert({ id: "1", label: "x", at: 5 })).invalid,
      ).to.have.length(1);
    });

    it("drops a compact ALIAS column on insert", async () => {
      const table = compactTable();
      const insert = (record: unknown) =>
        (table as any).validateInsertRecords([record]);

      // `doubled` is ALIAS: ClickHouse computes it, so an insert is not checked
      // for it, whether it is missing or carries a value of the wrong type.
      expect((await insert({ id: "1", label: "x" })).valid).to.have.length(1);
      expect(
        (await insert({ id: "1", label: "x", doubled: "not a number" })).valid,
      ).to.have.length(1);
      // `label` is neither DEFAULT nor ALIAS: it stays required.
      expect((await insert({ id: "1" })).invalid).to.have.length(1);
    });

    it("still takes full columns, as a 0.4.0 file has them", () => {
      const table = new OlapTable<Row>(
        "events",
        {},
        testTable<Row>("events", full, rowTree),
      );
      expect(JSON.stringify(table.columnArray)).to.equal(JSON.stringify(full));
    });
  });

  describe("a MaterializedView built from compact columns", () => {
    it("gives its target table the expanded columns", () => {
      const registry = getInternalRegistry();
      registry.tables.clear();
      registry.materializedViews.clear();
      const full: Column[] = [
        testColumn("id", "String", { primary_key: true }),
        testColumn("at", "DateTime", { default: "now()" }),
      ];
      const view = new MaterializedView<{ id: string; at: string }>(
        {
          selectStatement: "SELECT id, at FROM src",
          selectTables: [],
          targetTable: { name: "events_by_id", orderByFields: ["id"] },
          materializedViewName: "events_by_id_mv",
        } as any,
        {
          kind: "view",
          key: "events_by_id_mv",
          columns: compactColumns(full),
        } as any,
      );
      expect(JSON.stringify(view.targetTable.columnArray)).to.equal(
        JSON.stringify(full),
      );
    });
  });
});

import { expect } from "chai";
import { MaterializedView, OlapTable } from "../src/dmv2/index";
import { GeneratedMetadataError } from "../src/dmv2/generated";
import { getInternalRegistry } from "../src/dmv2/internal";
import type { ValidationNode } from "../src/validation/ir";
import { testColumn, testTable, testView } from "./helpers/generated";

interface Row {
  id: string;
  status: string;
}

// Structurally the same as Row, declared apart.
interface SameRow {
  id: string;
  status: string;
}

// A supertype of Row: every Row is an Other, but a table of one is not a table
// of the other.
interface Other {
  id: string;
}

const columns = [
  testColumn("id", "String"),
  testColumn("status", "String", { default: "'new'" }),
];

const rowTree: ValidationNode = {
  kind: "object",
  properties: [
    { name: "id", optional: false, node: { kind: "string", tags: [] } },
    { name: "status", optional: false, node: { kind: "string", tags: [] } },
  ],
  index: undefined,
};

describe("generated metadata", () => {
  beforeEach(() => {
    const registry = getInternalRegistry();
    registry.tables.clear();
    registry.materializedViews.clear();
  });

  describe("OlapTable", () => {
    it("throws when no generated entry is given", () => {
      expect(() => new OlapTable<Row>("events", {}, undefined as any)).to.throw(
        GeneratedMetadataError,
        'OlapTable "events" has no generated metadata. Run `typed-clickhouse generate models` and pass models["events"] as the last constructor argument.',
      );
    });

    it("throws when the entry belongs to another key", () => {
      expect(
        () => new OlapTable<Row>("events", {}, testTable("audit", columns)),
      ).to.throw(
        GeneratedMetadataError,
        'OlapTable "events" was given models["audit"]. Pass models["events"].',
      );
    });

    it("registers nothing when the entry is refused", () => {
      expect(
        () => new OlapTable<Row>("events", {}, testTable("audit", columns)),
      ).to.throw(GeneratedMetadataError);
      expect(getInternalRegistry().tables.size).to.equal(0);
    });

    it("keys a versioned table as <name>_<version>", () => {
      expect(
        () =>
          new OlapTable<Row>(
            "events",
            { version: "1.0" },
            testTable("events", columns),
          ),
      ).to.throw(
        GeneratedMetadataError,
        'OlapTable "events_1.0" was given models["events"]. Pass models["events_1.0"].',
      );

      expect(
        () =>
          new OlapTable<Row>("events", { version: "1.0" }, undefined as any),
      ).to.throw(
        GeneratedMetadataError,
        'OlapTable "events_1.0" has no generated metadata.',
      );

      const table = new OlapTable<Row>(
        "events",
        { version: "1.0" },
        testTable("events_1.0", columns),
      );
      expect(getInternalRegistry().tables.get("events_1.0")).to.equal(table);
    });

    it("takes its columns from the entry", () => {
      const table = new OlapTable<Row>(
        "events",
        {},
        testTable("events", columns),
      );
      expect(table.columnArray).to.deep.equal(columns);
      expect(Object.keys(table.columns)).to.deep.equal(["id", "status"]);
    });

    it("validates records with the entry's tree", () => {
      const table = new OlapTable<Row>(
        "events",
        {},
        testTable("events", columns, rowTree),
      );

      expect(table.validateRecord({ id: "a", status: "ok" }).success).to.equal(
        true,
      );

      const result = table.validateRecord({ id: 1, status: "ok" });
      expect(result.success).to.equal(false);
      expect(result.errors).to.have.length(1);
      expect(result.errors![0]).to.include("$input.id");

      expect(table.isValidRecord({ id: 1, status: "ok" })).to.equal(false);
      expect(() => table.assertValidRecord({ id: 1, status: "ok" })).to.throw();
    });

    it("makes DEFAULT columns optional for insert, not for a full record", async () => {
      const table = new OlapTable<Row>(
        "events",
        {},
        testTable("events", columns, rowTree),
      );

      // Missing `status`, which has a DEFAULT.
      expect(table.isValidRecord({ id: "a" })).to.equal(false);
      const result = await (table as any).validateInsertRecords([
        { id: "a" },
        { status: "ok" },
      ]);
      expect(result.valid).to.deep.equal([{ id: "a" }]);
      expect(result.invalid).to.have.length(1);
      expect(result.invalid[0].index).to.equal(1);
    });

    it("drops computed columns from the insert validators", async () => {
      const computed = [
        testColumn("id", "String"),
        testColumn("day", "Date", { alias: "toDate(ts)" }),
      ];
      const tree: ValidationNode = {
        kind: "object",
        properties: [
          { name: "id", optional: false, node: { kind: "string", tags: [] } },
          { name: "day", optional: false, node: { kind: "date" } },
        ],
        index: undefined,
      };
      const table = new OlapTable<{ id: string; day: Date }>(
        "computed",
        {},
        testTable("computed", computed, tree),
      );

      const result = await (table as any).validateInsertRecords([{ id: "a" }]);
      expect(result.valid).to.deep.equal([{ id: "a" }]);
    });

    it("has no schema and no allowExtraFields any more", () => {
      const table = new OlapTable<Row>(
        "events",
        {},
        testTable("events", columns),
      );
      expect(table).to.not.have.property("schema");
      expect(table).to.not.have.property("allowExtraFields");
    });
  });

  describe("MaterializedView", () => {
    const base = {
      selectStatement: "SELECT 1",
      selectTables: [],
      materializedViewName: "agg_mv",
    };

    it("throws when no generated entry is given", () => {
      expect(
        () =>
          new MaterializedView<Row>(
            { ...base, targetTable: { name: "agg" } },
            undefined as any,
          ),
      ).to.throw(
        GeneratedMetadataError,
        'MaterializedView "agg_mv" has no generated metadata. Run `typed-clickhouse generate models` and pass models["agg_mv"] as the last constructor argument.',
      );
    });

    it("throws when the entry belongs to another key", () => {
      expect(
        () =>
          new MaterializedView<Row>(
            { ...base, targetTable: { name: "agg" } },
            testView("other_mv", columns),
          ),
      ).to.throw(
        GeneratedMetadataError,
        'MaterializedView "agg_mv" was given models["other_mv"]. Pass models["agg_mv"].',
      );
      expect(getInternalRegistry().tables.size).to.equal(0);
      expect(getInternalRegistry().materializedViews.size).to.equal(0);
    });

    it("registers the target table with the view's columns and no validators", () => {
      const view = new MaterializedView<Row>(
        { ...base, targetTable: { name: "agg" } },
        testView("agg_mv", columns),
      );

      const target = getInternalRegistry().tables.get("agg");
      expect(target).to.equal(view.targetTable);
      expect(target!.columnArray).to.deep.equal(columns);
      expect(target!.validators).to.equal(undefined);
      expect((target as any).insertValidators).to.equal(undefined);
      expect(getInternalRegistry().materializedViews.get("agg_mv")).to.equal(
        view,
      );
    });

    it("says why the target table it made cannot validate a record", () => {
      const view = new MaterializedView<Row>(
        { ...base, targetTable: { name: "agg" } },
        testView("agg_mv", columns),
      );
      const message =
        'Table "agg" has no validators: it is a materialized view\'s target table, which is not validated.';

      expect(() => view.targetTable.validateRecord({ id: "a" })).to.throw(
        Error,
        message,
      );
      expect(() => view.targetTable.isValidRecord({ id: "a" })).to.throw(
        Error,
        message,
      );
      expect(() => view.targetTable.assertValidRecord({ id: "a" })).to.throw(
        Error,
        message,
      );
    });

    it("uses a target table that is already built", () => {
      const target = new OlapTable<Row>(
        "agg",
        {},
        testTable("agg", columns, rowTree),
      );
      const view = new MaterializedView<Row>(
        { ...base, targetTable: target },
        testView("agg_mv", columns),
      );
      expect(view.targetTable).to.equal(target);
    });
  });

  // The checks below are made by the compiler, when this file is loaded (ts-node)
  // and by `pnpm typecheck`: an unused `@ts-expect-error` is an error.
  describe("types", () => {
    it("requires the generated entry", () => {
      expect(() => {
        // @ts-expect-error metadata argument is required
        new OlapTable<Row>("events", {});
      }).to.throw(GeneratedMetadataError);
    });

    it("refuses an entry for another row type", () => {
      expect(() => {
        // @ts-expect-error a GeneratedTable<Other> is not a GeneratedTable<Row>
        new OlapTable<Row>("events", {}, testTable<Other>("events", columns));
      }).to.not.throw();
    });

    it("refuses a view entry where a table entry goes", () => {
      // Never called: a view entry has no validation tree to build from.
      const notCalled = (): void => {
        // @ts-expect-error a GeneratedView is not a GeneratedTable
        new OlapTable<Row>("a", {}, testView<Row>("a", columns));
      };
      expect(notCalled).to.be.a("function");
    });

    it("refuses a table entry where a view entry goes", () => {
      const notCalled = (): void => {
        new MaterializedView<Row>(
          {
            selectStatement: "SELECT 1",
            selectTables: [],
            materializedViewName: "a",
          },
          // @ts-expect-error a GeneratedTable is not a GeneratedView
          testTable<Row>("a", columns),
        );
      };
      expect(notCalled).to.be.a("function");
    });

    it("accepts an entry for a structurally identical row type", () => {
      const table = new OlapTable<Row>(
        "events",
        {},
        testTable<SameRow>("events", columns),
      );
      expect(table.name).to.equal("events");
    });
  });
});

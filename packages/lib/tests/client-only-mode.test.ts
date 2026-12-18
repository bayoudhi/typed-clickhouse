/**
 * Test suite for TCH_CLIENT_ONLY mode
 *
 * When TCH_CLIENT_ONLY=true, resource registration should be permissive:
 * - Duplicate registrations silently overwrite instead of throwing
 * - This enables Next.js HMR to re-execute modules without errors
 * - Applies to OlapTable, SqlResource (View, MaterializedView), and other resources
 */

import { expect } from "chai";
import {
  OlapTable,
  getTables,
  SqlResource,
  getSqlResources,
} from "../src/dmv2/index";
import { getInternalRegistry, isClientOnlyMode } from "../src/dmv2/internal";
import { testColumn, testTable } from "./helpers/generated";

const idValueColumns = [
  testColumn("id", "String"),
  testColumn("value", "Float64"),
];
const idColumns = [testColumn("id", "String")];

describe("Client-Only Mode", () => {
  let originalEnvValue: string | undefined;

  beforeEach(() => {
    // Clear the registry before each test
    const registry = getInternalRegistry();
    registry.tables.clear();
    registry.sqlResources.clear();
  });

  describe("isClientOnlyMode function", () => {
    beforeEach(() => {
      originalEnvValue = process.env.TCH_CLIENT_ONLY;
    });

    afterEach(() => {
      // Restore original value
      if (originalEnvValue !== undefined) {
        process.env.TCH_CLIENT_ONLY = originalEnvValue;
      } else {
        delete process.env.TCH_CLIENT_ONLY;
      }
    });

    it("should return false when TCH_CLIENT_ONLY is not set", () => {
      delete process.env.TCH_CLIENT_ONLY;
      expect(isClientOnlyMode()).to.equal(false);
    });

    it("should return false when TCH_CLIENT_ONLY is set to 'false'", () => {
      process.env.TCH_CLIENT_ONLY = "false";
      expect(isClientOnlyMode()).to.equal(false);
    });

    it("should return true when TCH_CLIENT_ONLY is set to 'true'", () => {
      process.env.TCH_CLIENT_ONLY = "true";
      expect(isClientOnlyMode()).to.equal(true);
    });

    it("should return false for other values", () => {
      process.env.TCH_CLIENT_ONLY = "1";
      expect(isClientOnlyMode()).to.equal(false);

      process.env.TCH_CLIENT_ONLY = "yes";
      expect(isClientOnlyMode()).to.equal(false);
    });
  });

  describe("OlapTable registration", () => {
    beforeEach(() => {
      originalEnvValue = process.env.TCH_CLIENT_ONLY;
    });

    afterEach(() => {
      if (originalEnvValue !== undefined) {
        process.env.TCH_CLIENT_ONLY = originalEnvValue;
      } else {
        delete process.env.TCH_CLIENT_ONLY;
      }
    });

    describe("when TCH_CLIENT_ONLY is not set (default behavior)", () => {
      beforeEach(() => {
        delete process.env.TCH_CLIENT_ONLY;
      });

      it("should throw error on duplicate table registration", () => {
        interface TestData {
          id: string;
          value: number;
        }

        // First registration should succeed
        new OlapTable<TestData>(
          "DuplicateTable",
          {
            orderByFields: ["id"],
          },
          testTable("DuplicateTable", idValueColumns),
        );

        // Second registration should throw
        expect(() => {
          new OlapTable<TestData>(
            "DuplicateTable",
            {
              orderByFields: ["id"],
            },
            testTable("DuplicateTable", idValueColumns),
          );
        }).to.throw(
          "OlapTable with name DuplicateTable and version unversioned already exists",
        );
      });

      it("should throw error on duplicate versioned table registration", () => {
        interface TestData {
          id: string;
          value: number;
        }

        // First registration should succeed
        new OlapTable<TestData>(
          "VersionedTable",
          {
            orderByFields: ["id"],
            version: "1.0",
          },
          testTable("VersionedTable_1.0", idValueColumns),
        );

        // Second registration with same version should throw
        expect(() => {
          new OlapTable<TestData>(
            "VersionedTable",
            {
              orderByFields: ["id"],
              version: "1.0",
            },
            testTable("VersionedTable_1.0", idValueColumns),
          );
        }).to.throw(
          "OlapTable with name VersionedTable and version 1.0 already exists",
        );
      });

      it("should allow different versions of the same table", () => {
        interface TestData {
          id: string;
        }

        new OlapTable<TestData>(
          "MultiVersionTable",
          {
            orderByFields: ["id"],
            version: "1.0",
          },
          testTable("MultiVersionTable_1.0", idColumns),
        );

        // Different version should succeed
        new OlapTable<TestData>(
          "MultiVersionTable",
          {
            orderByFields: ["id"],
            version: "2.0",
          },
          testTable("MultiVersionTable_2.0", idColumns),
        );

        const tables = getTables();
        expect(tables.size).to.equal(2);
        expect(tables.has("MultiVersionTable_1.0")).to.be.true;
        expect(tables.has("MultiVersionTable_2.0")).to.be.true;
      });
    });

    describe("when TCH_CLIENT_ONLY=true (permissive mode)", () => {
      beforeEach(() => {
        process.env.TCH_CLIENT_ONLY = "true";
      });

      it("should allow duplicate table registration without throwing", () => {
        interface TestData {
          id: string;
          value: number;
        }

        // First registration
        const table1 = new OlapTable<TestData>(
          "ClientOnlyDupeTable",
          {
            orderByFields: ["id"],
          },
          testTable("ClientOnlyDupeTable", idValueColumns),
        );

        // Second registration should NOT throw in client-only mode
        const table2 = new OlapTable<TestData>(
          "ClientOnlyDupeTable",
          {
            orderByFields: ["id"],
          },
          testTable("ClientOnlyDupeTable", idValueColumns),
        );

        // Registry should have the second table (overwrite)
        const tables = getTables();
        expect(tables.size).to.equal(1);
        expect(tables.get("ClientOnlyDupeTable")).to.equal(table2);
        expect(tables.get("ClientOnlyDupeTable")).to.not.equal(table1);
      });

      it("should allow duplicate versioned table registration", () => {
        interface TestData {
          id: string;
        }

        const table1 = new OlapTable<TestData>(
          "VersionedDupeTable",
          {
            orderByFields: ["id"],
            version: "1.0",
          },
          testTable("VersionedDupeTable_1.0", idColumns),
        );

        const table2 = new OlapTable<TestData>(
          "VersionedDupeTable",
          {
            orderByFields: ["id"],
            version: "1.0",
          },
          testTable("VersionedDupeTable_1.0", idColumns),
        );

        const tables = getTables();
        expect(tables.size).to.equal(1);
        expect(tables.get("VersionedDupeTable_1.0")).to.equal(table2);
        expect(tables.get("VersionedDupeTable_1.0")).to.not.equal(table1);
      });

      it("should still support getTables introspection", () => {
        interface TestData {
          id: string;
        }

        new OlapTable<TestData>(
          "IntrospectionTable1",
          {
            orderByFields: ["id"],
          },
          testTable("IntrospectionTable1", idColumns),
        );
        new OlapTable<TestData>(
          "IntrospectionTable2",
          {
            orderByFields: ["id"],
          },
          testTable("IntrospectionTable2", idColumns),
        );

        const tables = getTables();
        expect(tables.size).to.equal(2);
        expect(tables.has("IntrospectionTable1")).to.be.true;
        expect(tables.has("IntrospectionTable2")).to.be.true;
      });
    });
  });

  describe("SqlResource registration", () => {
    beforeEach(() => {
      originalEnvValue = process.env.TCH_CLIENT_ONLY;
    });

    afterEach(() => {
      if (originalEnvValue !== undefined) {
        process.env.TCH_CLIENT_ONLY = originalEnvValue;
      } else {
        delete process.env.TCH_CLIENT_ONLY;
      }
    });

    describe("when TCH_CLIENT_ONLY is not set (default behavior)", () => {
      beforeEach(() => {
        delete process.env.TCH_CLIENT_ONLY;
      });

      it("should throw error on duplicate SqlResource registration", () => {
        // First registration should succeed
        new SqlResource(
          "DuplicateSqlResource",
          ["CREATE VIEW test AS SELECT 1"],
          ["DROP VIEW test"],
        );

        // Second registration should throw
        expect(() => {
          new SqlResource(
            "DuplicateSqlResource",
            ["CREATE VIEW test AS SELECT 1"],
            ["DROP VIEW test"],
          );
        }).to.throw(
          "SqlResource with name DuplicateSqlResource already exists",
        );
      });
    });

    describe("when TCH_CLIENT_ONLY=true (permissive mode)", () => {
      beforeEach(() => {
        process.env.TCH_CLIENT_ONLY = "true";
      });

      it("should allow duplicate SqlResource registration without throwing", () => {
        // First registration
        const resource1 = new SqlResource(
          "ClientOnlyDupeSqlResource",
          ["CREATE VIEW test AS SELECT 1"],
          ["DROP VIEW test"],
        );

        // Second registration should NOT throw in client-only mode
        const resource2 = new SqlResource(
          "ClientOnlyDupeSqlResource",
          ["CREATE VIEW test2 AS SELECT 2"],
          ["DROP VIEW test2"],
        );

        // Registry should have the second resource (overwrite)
        const resources = getSqlResources();
        expect(resources.size).to.equal(1);
        expect(resources.get("ClientOnlyDupeSqlResource")).to.equal(resource2);
        expect(resources.get("ClientOnlyDupeSqlResource")).to.not.equal(
          resource1,
        );
      });

      it("should still support getSqlResources introspection", () => {
        new SqlResource(
          "IntrospectionResource1",
          ["CREATE VIEW r1 AS SELECT 1"],
          ["DROP VIEW r1"],
        );
        new SqlResource(
          "IntrospectionResource2",
          ["CREATE VIEW r2 AS SELECT 2"],
          ["DROP VIEW r2"],
        );

        const resources = getSqlResources();
        expect(resources.size).to.equal(2);
        expect(resources.has("IntrospectionResource1")).to.be.true;
        expect(resources.has("IntrospectionResource2")).to.be.true;
      });
    });
  });
});

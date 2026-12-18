/**
 * Test suite for the dmv2 registry functions
 */

import { expect } from "chai";
import {
  OlapTable,
  SqlResource,
  getTables,
  getTable,
  getSqlResources,
  getSqlResource,
} from "../src/dmv2/index";
import { getInternalRegistry, toInfraMap } from "../src/dmv2/internal";
import { testColumn, testTable } from "./helpers/generated";

const idValueColumns = [
  testColumn("id", "String"),
  testColumn("value", "Float64"),
];
const idColumns = [testColumn("id", "String")];

describe("Registry Functions", () => {
  beforeEach(() => {
    // Clear the registry before each test
    const registry = getInternalRegistry();
    registry.tables.clear();
    registry.sqlResources.clear();
  });

  describe("Tables", () => {
    it("should register and retrieve tables", () => {
      interface TestData {
        id: string;
        value: number;
      }

      const table = new OlapTable<TestData>(
        "TestTable",
        {
          orderByFields: ["id"],
        },
        testTable("TestTable", idValueColumns),
      );

      const tables = getTables();
      expect(tables.size).to.equal(1);
      expect(tables.get("TestTable")).to.equal(table);

      const retrieved = getTable("TestTable");
      expect(retrieved).to.equal(table);
      expect(retrieved?.name).to.equal("TestTable");
    });

    it("should return undefined for non-existent table", () => {
      expect(getTable("NonExistent")).to.be.undefined;
    });
  });

  describe("SQL Resources", () => {
    it("should register and retrieve SQL resources", () => {
      interface TestData {
        id: string;
      }

      const table = new OlapTable<TestData>(
        "TestTable",
        {},
        testTable("TestTable", idColumns),
      );
      const resource = new SqlResource(
        "TestResource",
        ["CREATE VIEW test AS SELECT * FROM TestTable"],
        ["DROP VIEW test"],
        {
          pullsDataFrom: [table],
        },
      );

      const resources = getSqlResources();
      expect(resources.size).to.equal(1);
      expect(resources.get("TestResource")).to.equal(resource);

      const retrieved = getSqlResource("TestResource");
      expect(retrieved).to.equal(resource);
      expect(retrieved?.name).to.equal("TestResource");
    });

    it("should return undefined for non-existent SQL resource", () => {
      expect(getSqlResource("NonExistent")).to.be.undefined;
    });
  });

  describe("WebApp removal", () => {
    it("serializes webApps as an empty object, so the infrastructure map keeps its shape", () => {
      new OlapTable<{ id: string }>(
        "TestTable",
        {},
        testTable("TestTable", idColumns),
      );

      const infraMap = toInfraMap(getInternalRegistry());

      expect(Object.keys(infraMap.tables)).to.deep.equal(["TestTable"]);
      expect(infraMap.webApps).to.deep.equal({});
    });

    it("does not export WebApp, getWebApp or getWebApps from the serverless entry", () => {
      // The built entry is what a consumer gets: tsup --no-dts runs before this suite.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const serverless = require("../dist/serverless") as Record<
        string,
        unknown
      >;

      const webAppExports = Object.keys(serverless).filter((key) =>
        ["WebApp", "getWebApp", "getWebApps"].includes(key),
      );

      expect(webAppExports).to.deep.equal([]);
    });
  });
});

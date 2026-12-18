/**
 * Tests for MaterializedView lifeCycle serialization behavior.
 */

import { expect } from "chai";
import { MaterializedView } from "../src/dmv2/sdk/materializedView";
import { OlapTable } from "../src/dmv2/sdk/olapTable";
import { LifeCycle } from "../src/dmv2/sdk/lifeCycle";
import { getInternalRegistry, toInfraMap } from "../src/dmv2/internal";
import { testColumn, testView } from "./helpers/generated";

interface TestData {
  id: string;
  value: number;
}

const columns = [testColumn("id", "String"), testColumn("value", "String")];

describe("MaterializedView lifeCycle serialization", () => {
  beforeEach(() => {
    const registry = getInternalRegistry();
    registry.tables.clear();
    registry.materializedViews.clear();
  });

  it("should serialize DELETION_PROTECTED lifeCycle to infra map", () => {
    new MaterializedView<TestData>(
      {
        selectStatement: "SELECT id, value FROM source_table",
        selectTables: [],
        targetTable: { name: "target_table" },
        materializedViewName: "test_mv",
        lifeCycle: LifeCycle.DELETION_PROTECTED,
      },
      testView("test_mv", columns),
    );

    const infraMap = toInfraMap(getInternalRegistry());
    expect(infraMap.materializedViews["test_mv"].lifeCycle).to.equal(
      LifeCycle.DELETION_PROTECTED,
    );
  });

  it("should serialize EXTERNALLY_MANAGED lifeCycle to infra map", () => {
    new MaterializedView<TestData>(
      {
        selectStatement: "SELECT id, value FROM source_table",
        selectTables: [],
        targetTable: { name: "target_table_ext" },
        materializedViewName: "external_mv",
        lifeCycle: LifeCycle.EXTERNALLY_MANAGED,
      },
      testView("external_mv", columns),
    );

    const infraMap = toInfraMap(getInternalRegistry());
    expect(infraMap.materializedViews["external_mv"].lifeCycle).to.equal(
      LifeCycle.EXTERNALLY_MANAGED,
    );
  });

  it("should omit lifeCycle from infra map when not specified", () => {
    new MaterializedView<TestData>(
      {
        selectStatement: "SELECT id, value FROM source_table",
        selectTables: [],
        targetTable: { name: "target_table_default" },
        materializedViewName: "default_mv",
      },
      testView("default_mv", columns),
    );

    const infraMap = toInfraMap(getInternalRegistry());
    expect(infraMap.materializedViews["default_mv"].lifeCycle).to.be.undefined;
  });

  it("should serialize FULLY_MANAGED lifeCycle to infra map", () => {
    new MaterializedView<TestData>(
      {
        selectStatement: "SELECT id, value FROM source_table",
        selectTables: [],
        targetTable: { name: "target_table_fully_managed" },
        materializedViewName: "fully_managed_mv",
        lifeCycle: LifeCycle.FULLY_MANAGED,
      },
      testView("fully_managed_mv", columns),
    );

    const infraMap = toInfraMap(getInternalRegistry());
    expect(infraMap.materializedViews["fully_managed_mv"].lifeCycle).to.equal(
      LifeCycle.FULLY_MANAGED,
    );
  });
});

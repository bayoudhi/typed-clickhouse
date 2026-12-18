import { expect } from "chai";
import { OlapTable, ClickHouseEngines } from "../src/index";
import { testColumn, testTable } from "./helpers/generated";

interface TestModel {
  id: string;
  value: number;
}

// Columns for the generated entry; the tests below are about the config
const columns = [testColumn("id", "String"), testColumn("value", "String")];

// Helper function to create OlapTable with a generated entry for testing
const createTestOlapTable = <T>(name: string, config: any) => {
  return new OlapTable<T>(name, config, testTable<T>(name, columns));
};

describe("OlapTable Cluster Validation", () => {
  it("should allow cluster without explicit replication params", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestClusterOnly", {
        engine: ClickHouseEngines.ReplicatedMergeTree,
        orderByFields: ["id"],
        cluster: "test_cluster",
      });
    }).to.not.throw();
  });

  it("should allow explicit keeperPath and replicaName without cluster", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestExplicitOnly", {
        engine: ClickHouseEngines.ReplicatedMergeTree,
        orderByFields: ["id"],
        keeperPath: "/clickhouse/tables/{database}/{table}",
        replicaName: "{replica}",
      });
    }).to.not.throw();
  });

  it("should throw error when both cluster and keeperPath are specified", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestBothClusterAndKeeper", {
        engine: ClickHouseEngines.ReplicatedMergeTree,
        orderByFields: ["id"],
        cluster: "test_cluster",
        keeperPath: "/clickhouse/tables/{database}/{table}",
      });
    }).to.throw(
      /Cannot specify both 'cluster' and explicit replication params/,
    );
  });

  it("should throw error when both cluster and replicaName are specified", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestBothClusterAndReplica", {
        engine: ClickHouseEngines.ReplicatedMergeTree,
        orderByFields: ["id"],
        cluster: "test_cluster",
        replicaName: "{replica}",
      });
    }).to.throw(
      /Cannot specify both 'cluster' and explicit replication params/,
    );
  });

  it("should throw error when cluster, keeperPath, and replicaName are all specified", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestAll", {
        engine: ClickHouseEngines.ReplicatedMergeTree,
        orderByFields: ["id"],
        cluster: "test_cluster",
        keeperPath: "/clickhouse/tables/{database}/{table}",
        replicaName: "{replica}",
      });
    }).to.throw(
      /Cannot specify both 'cluster' and explicit replication params/,
    );
  });

  it("should allow non-replicated engines with cluster", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestMergeTreeWithCluster", {
        engine: ClickHouseEngines.MergeTree,
        orderByFields: ["id"],
        cluster: "test_cluster",
      });
    }).to.not.throw();
  });

  it("should allow ReplicatedMergeTree without cluster or explicit params (ClickHouse Cloud mode)", () => {
    expect(() => {
      createTestOlapTable<TestModel>("TestCloudMode", {
        engine: ClickHouseEngines.ReplicatedMergeTree,
        orderByFields: ["id"],
        // No cluster, no keeperPath, no replicaName
      });
    }).to.not.throw();
  });
});

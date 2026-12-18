// Fixture for the golden-output baseline, ClickHouse resources only.
//
// `tch-build` generates `./tch.generated` from the row types below, and each
// resource is handed its entry from `models`. OlapTable and MaterializedView
// are the only resources that survive the narrowing to a ClickHouse-only
// product; Stream, DeadLetterQueue, IngestPipeline, IngestApi, Api and Task
// are all removed, so none of them may appear here.
import { Key, MaterializedView, OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface EventRow {
  id: Key<string>;
  createdAt: Date;
  count: number;
  label: string;
  optionalNote?: string;
  tags: string[];
}

export interface AggregateRow {
  bucket: Key<string>;
  total: number;
  updatedAt: Date;
}

// name + config + models entry
export const eventTable = new OlapTable<EventRow>(
  "events",
  {
    orderByFields: ["id", "createdAt"],
  },
  models.events,
);

// name only (an empty config) + models entry
export const auditTable = new OlapTable<AggregateRow>(
  "audit",
  {},
  models.audit,
);

// A MaterializedView takes its config, then its models entry, which is keyed by
// materializedViewName.
export const aggregateMv = new MaterializedView<AggregateRow>(
  {
    selectStatement:
      "SELECT label AS bucket, count() AS total, max(createdAt) AS updatedAt FROM events GROUP BY label",
    selectTables: [eventTable],
    targetTable: { name: "aggregates" },
    materializedViewName: "aggregates_mv",
  },
  models.aggregates_mv,
);

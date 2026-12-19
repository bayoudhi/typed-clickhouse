export type Key<T extends string | number | Date> = T;

export type JWT<T extends object> = T;

export {
  ClickHouseEngines,
  Aggregated,
  SimpleAggregated,
  OlapTable,
  OlapConfig,
  S3QueueTableSettings,
  TypeGuardError,
  SqlResource,
  View,
  MaterializedView,
  SelectRowPolicy,
  SelectRowPolicyConfig,
  LifeCycle,
  // Registry functions
  getTables,
  getTable,
  getSqlResources,
  getSqlResource,
  getView,
  getViews,
  getMaterializedView,
  getMaterializedViews,
  getSelectRowPolicies,
  getSelectRowPolicy,
} from "./dmv2";

// What the generated file uses: the entries it builds tables and views from,
// the tree that describes a row type's validators, and the error a table or
// view throws when it is not given its own entry.
export type { GeneratedTable, GeneratedView, ValidationNode } from "./dmv2";
export { GeneratedMetadataError, generatedChecks } from "./dmv2";

export {
  ClickHousePrecision,
  ClickHouseDecimal,
  ClickHouseByteSize,
  ClickHouseFixedStringSize,
  ClickHouseFloat,
  ClickHouseInt,
  ClickHouseJson,
  LowCardinality,
  ClickHouseNamedTuple,
  ClickHouseDefault,
  ClickHouseTTL,
  ClickHouseMaterialized,
  ClickHouseAlias,
  WithDefault,
  ClickHouseCodec,
  // Added friendly aliases and numeric helpers
  DateTime,
  DateTime64,
  DateTimeString,
  DateTime64String,
  FixedString,
  Float32,
  Float64,
  Int8,
  Int16,
  Int32,
  Int64,
  UInt8,
  UInt16,
  UInt32,
  UInt64,
  Decimal,
} from "./dataModels/types";
export type { Insertable } from "./dataModels/types";

// The tags a model puts on a field (`string & tags.Format<"uuid">`). A type-only
// namespace: it adds nothing to the runtime exports.
export type { tags } from "./dataModels/tags";

export type { ApiUtil, ConsumptionUtil } from "./consumption-apis/helpers";

export * from "./sqlHelpers";

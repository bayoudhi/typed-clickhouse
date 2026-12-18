import { IdentifierBrandedString } from "../sqlHelpers";

type EnumValues =
  | { name: string; value: { Int: number } }[]
  | { name: string; value: { String: string } }[];
export type DataEnum = { name: string; values: EnumValues };
export type Nested = { name: string; columns: Column[]; jwt: boolean };
export type ArrayType = { elementType: DataType; elementNullable: boolean };
export type NamedTupleType = { fields: Array<[string, DataType]> };
export type MapType = { keyType: DataType; valueType: DataType };
type JsonOptions = {
  max_dynamic_paths?: number;
  max_dynamic_types?: number;
  typed_paths?: Array<[string, DataType]>;
  skip_paths?: string[];
  skip_regexps?: string[];
};
export type DataType =
  | string
  | DataEnum
  | ArrayType
  | Nested
  | NamedTupleType
  | MapType
  | JsonOptions
  | { nullable: DataType };
export interface Column {
  name: IdentifierBrandedString;
  data_type: DataType;
  required: boolean;
  unique: false; // what is this for?
  primary_key: boolean;
  default: string | null;
  materialized: string | null;
  alias: string | null;
  ttl: string | null;
  codec: string | null;
  annotations: [string, any][];
  comment: string | null;
}

export interface DataModel {
  columns: Column[];
  name: string;
}

/**
 * The `aggregationFunction` annotation of a column: what the generator writes
 * for an `AggregateFunction(...)` column, and `sqlHelpers` reads back.
 */
export interface AggregationFunction {
  functionName: string;
  argumentTypes: DataType[];
}

/**
 * Type guard: is this DataType an Array(Nested(...))?
 * Uses the ArrayType and Nested types for type safety.
 */
export function isArrayNestedType(
  dt: DataType,
): dt is ArrayType & { elementType: Nested } {
  return (
    typeof dt === "object" &&
    dt !== null &&
    (dt as ArrayType).elementType !== null &&
    typeof (dt as ArrayType).elementType === "object" &&
    (dt as ArrayType).elementType.hasOwnProperty("columns") &&
    Array.isArray(((dt as ArrayType).elementType as Nested).columns)
  );
}

/**
 * Type guard: is this DataType a Nested struct (not array)?
 */
export function isNestedType(dt: DataType): dt is Nested {
  return (
    typeof dt === "object" &&
    dt !== null &&
    Array.isArray((dt as Nested).columns)
  );
}

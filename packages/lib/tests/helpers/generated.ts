import type { Column } from "../../src/dataModels/dataModelTypes";
import type { GeneratedTable, GeneratedView } from "../../src/dmv2/generated";
import type { ValidationNode } from "../../src/validation/ir";
import type { IdentifierBrandedString } from "../../src/sqlHelpers";

/**
 * Stands in for one entry of the generated file's `models`, so a test can build
 * an `OlapTable` without running the generator. `validation` defaults to a tree
 * that accepts anything: most tests are about registration, not validation.
 */
export function testTable<T>(
  key: string,
  columns: Column[],
  validation: ValidationNode = { kind: "any" },
): GeneratedTable<T> {
  return { kind: "table", key, columns, validation };
}

/** The same for a materialized view's row type. */
export function testView<T>(key: string, columns: Column[]): GeneratedView<T> {
  return { kind: "view", key, columns };
}

/** A column with everything but its name and type left empty. */
export function testColumn(
  name: string,
  data_type: Column["data_type"],
  overrides: Partial<Column> = {},
): Column {
  return {
    name: name as IdentifierBrandedString,
    data_type,
    required: true,
    unique: false,
    primary_key: false,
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

import type { Column } from "./dataModelTypes";

/**
 * A column as the generated file writes it: `name`, `data_type` and `required`
 * always, and any other field only when it is not its default (see
 * `COLUMN_DEFAULTS`). A full `Column` is a `CompactColumn` too, so a file
 * generated before columns were compacted still type-checks.
 */
export type CompactColumn = Pick<Column, "name" | "data_type" | "required"> &
  Partial<Omit<Column, "name" | "data_type" | "required">>;

/**
 * What a column field is when the generated file leaves it out. The generator
 * (which omits a field equal to its default) and `expandColumns` (which puts it
 * back) both read this one table. `name`, `data_type` and `required` have no
 * default: they are always written.
 */
export const COLUMN_DEFAULTS = {
  unique: false,
  primary_key: false,
  default: null,
  materialized: null,
  alias: null,
  ttl: null,
  codec: null,
  annotations: [],
  comment: null,
} as const;

type DefaultedField = keyof typeof COLUMN_DEFAULTS;

const isDefault = (field: DefaultedField, value: unknown): boolean =>
  field === "annotations" ?
    Array.isArray(value) && value.length === 0
  : value === COLUMN_DEFAULTS[field];

/**
 * Drops every field of each column that equals its default. The fields that
 * remain keep the order they had, and the columns given are not modified. The
 * columns inside a Nested `data_type` are not compacted: they are written in
 * full.
 */
export function compactColumns(columns: readonly Column[]): CompactColumn[] {
  return columns.map((column) => {
    const compact: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(column)) {
      if (
        field in COLUMN_DEFAULTS &&
        isDefault(field as DefaultedField, value)
      ) {
        continue;
      }
      compact[field] = value;
    }
    return compact as unknown as CompactColumn;
  });
}

/**
 * Builds a full `Column` from each compact one, putting back every field that
 * was left out. Fields come out in the order the generator wrote them before
 * columns were compacted, so a full column is returned as it was. Each column
 * that has no `annotations` gets an array of its own. The columns inside a
 * Nested `data_type` are already in full and are not visited.
 */
export function expandColumns(columns: readonly CompactColumn[]): Column[] {
  return columns.map((column) => ({
    name: column.name,
    data_type: column.data_type,
    primary_key: column.primary_key ?? COLUMN_DEFAULTS.primary_key,
    required: column.required,
    unique: column.unique ?? COLUMN_DEFAULTS.unique,
    default: column.default ?? COLUMN_DEFAULTS.default,
    materialized: column.materialized ?? COLUMN_DEFAULTS.materialized,
    alias: column.alias ?? COLUMN_DEFAULTS.alias,
    ttl: column.ttl ?? COLUMN_DEFAULTS.ttl,
    codec: column.codec ?? COLUMN_DEFAULTS.codec,
    annotations: column.annotations ?? [],
    comment: column.comment ?? COLUMN_DEFAULTS.comment,
  }));
}

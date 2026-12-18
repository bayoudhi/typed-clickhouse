/**
 * Row interfaces for the validator parity corpus.
 *
 * Interfaces only, no tables: the capture script builds one OlapTable per
 * interface, and the 0.4.0 parity test builds the same tables from generated
 * metadata. Every field type below is one the validators have to get right.
 */
import type { tags } from "../../src/dataModels/tags";
import type {
  ClickHouseAlias,
  ClickHouseDefault,
  ClickHouseFloat,
  ClickHouseInt,
  ClickHouseJson,
  ClickHouseMaterialized,
  ClickHousePoint,
  DateTime64String,
  DateTimeString,
  Decimal,
} from "../../src/dataModels/types";

export interface ScalarRow {
  text: string;
  count: number;
  flag: boolean;
  at: Date;
}

export interface IntRow {
  i8: number & ClickHouseInt<"int8">;
  i16: number & ClickHouseInt<"int16">;
  i32: number & ClickHouseInt<"int32">;
  i64: number & ClickHouseInt<"int64">;
  u8: number & ClickHouseInt<"uint8">;
  u16: number & ClickHouseInt<"uint16">;
  u32: number & ClickHouseInt<"uint32">;
  u64: number & ClickHouseInt<"uint64">;
  typedInt32: number & tags.Type<"int32">;
  typedUint32: number & tags.Type<"uint32">;
  typedFloat: number & tags.Type<"float">;
  f32: number & ClickHouseFloat<"float32">;
}

export interface StringRow {
  stamp: DateTimeString;
  stamp3: DateTime64String<3>;
  day: string & tags.Format<"date">;
  id: string & tags.Format<"uuid">;
  mail: string & tags.Format<"email">;
  amount: Decimal<10, 2>;
}

export interface OptionalRow {
  optText?: string;
  optCount?: number;
  nullableText: string | null;
  nullableCount: number | null;
  undefText: string | undefined;
  undefCount: number | undefined;
}

export enum Color {
  Red = "red",
  Green = "green",
  Blue = "blue",
}

export enum Level {
  Low = 0,
  Mid = 1,
  High = 2,
}

export interface CollectionRow {
  names: string[];
  matrix: number[][];
  point: ClickHousePoint;
  scores: Record<string, number>;
  info: { label: string; weight: number };
  items: { name: string; qty: number }[];
}

export interface EnumRow {
  color: Color;
  level: Level;
  mode: "fast" | "slow" | "auto";
}

export interface ComputedRow {
  id: string;
  withDefault: number & ClickHouseDefault<"0">;
  aliased: string & ClickHouseAlias<"upper(id)">;
  materialized: number & ClickHouseMaterialized<"length(id)">;
}

export interface JsonRow {
  payload: ClickHouseJson;
}

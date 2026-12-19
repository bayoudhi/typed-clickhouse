import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { NarrowRow, WideRow } from "./rows";

export const wide = new OlapTable<WideRow>(
  "wide",
  { orderByFields: ["id"] },
  models.wide,
);

export const narrow = new OlapTable<NarrowRow>(
  "narrow",
  { orderByFields: ["id"] },
  models.narrow,
);

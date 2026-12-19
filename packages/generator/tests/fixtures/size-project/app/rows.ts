import type { tags } from "@typed-clickhouse/core";

/**
 * A wide row, in the mix of a large table: 40 strings (2 UUIDs, 10 date-times),
 * 15 numbers with a `Type<…>` tag, 8 optional fields, a `Date`, 4 booleans and
 * 2 nullable strings.
 */
export interface WideRow {
  id: string & tags.Format<"uuid">;
  parentId: string & tags.Format<"uuid">;
  createdAt: string & tags.Format<"date-time">;
  updatedAt: string & tags.Format<"date-time">;
  startsAt: string & tags.Format<"date-time">;
  endsAt: string & tags.Format<"date-time">;
  placedAt: string & tags.Format<"date-time">;
  confirmedAt: string & tags.Format<"date-time">;
  shippedAt: string & tags.Format<"date-time">;
  deliveredAt: string & tags.Format<"date-time">;
  openedAt: string & tags.Format<"date-time">;
  closedAt: string & tags.Format<"date-time">;
  name: string;
  title: string;
  description: string;
  currency: string;
  country: string;
  region: string;
  city: string;
  postalCode: string;
  street: string;
  externalId: string;
  externalRef: string;
  productId: string;
  ownerId: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  notes: string;
  channel: string;
  source: string;
  platform: string;
  timezone: string;
  language: string;
  skuCode: string;
  skuName: string;
  storeName: string;
  brand: string;
  segment: string;
  category: string;
  quantity: number & tags.Type<"int32">;
  attempts: number & tags.Type<"int32">;
  retries: number & tags.Type<"int32">;
  rank: number & tags.Type<"int32">;
  delta: number & tags.Type<"int32">;
  version: number & tags.Type<"uint32">;
  revision: number & tags.Type<"uint32">;
  items: number & tags.Type<"uint32">;
  parcels: number & tags.Type<"uint32">;
  sequence: number & tags.Type<"uint32">;
  price: number & tags.Type<"float">;
  fees: number & tags.Type<"float">;
  taxes: number & tags.Type<"float">;
  shipping: number & tags.Type<"float">;
  total: number & tags.Type<"float">;
  promoCode?: string;
  referrer?: string;
  campaign?: string;
  memo?: string;
  discount?: number & tags.Type<"float">;
  rating?: number & tags.Type<"uint32">;
  featured?: boolean;
  archived?: boolean;
  ingestedAt: Date;
  isActive: boolean;
  isTest: boolean;
  isRefundable: boolean;
  isGift: boolean;
  cancelReason: string | null;
  externalStatus: string | null;
}

/** A narrow row: 6 string-literal unions and 2 nullable fields among 20. */
export interface NarrowRow {
  id: string & tags.Format<"uuid">;
  status: "pending" | "confirmed" | "cancelled";
  channel: "direct" | "partner" | "marketplace";
  kind: "order" | "refund" | "adjustment";
  currency: "USD" | "EUR" | "GBP";
  tier: "basic" | "plus" | "premium";
  priority: "low" | "medium" | "high";
  note: string | null;
  amount: number | null;
  name: string;
  label: string;
  code: string;
  ownerId: string;
  region: string;
  createdAt: string & tags.Format<"date-time">;
  day: Date;
  count: number & tags.Type<"int32">;
  sequence: number & tags.Type<"uint32">;
  price: number & tags.Type<"float">;
  enabled: boolean;
}

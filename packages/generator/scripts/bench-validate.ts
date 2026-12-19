/**
 * Times row validation on the size fixture, with the table's generated row
 * check and with the closures 0.4.0 compiled.
 *
 * It generates the fixture into a temporary directory, loads the file, builds
 * valid rows of each row type and times `validate` over all of them with two
 * validators from lib's source:
 *
 *   - `lazyValidators(entry.is, tree)`: the generated check answers, and the
 *     closures are never compiled while every row is good;
 *   - `compileValidators(tree)`: the closures, as 0.4.0 ran them.
 *
 * The file is loaded with core's built package (see `loadModels`), so its
 * checks reach core's format checks as they do in a project.
 *
 * It prints one line per row type, the median of the timed runs for each:
 *
 *   <row type>  generated <median ms>  closures <median ms>
 *
 * Run it from this package, after building lib and core:
 *
 *   pnpm --filter @typed-clickhouse/lib build
 *   pnpm --filter @typed-clickhouse/core build
 *   cd packages/generator && pnpm exec tsx scripts/bench-validate.ts
 *
 * Every row is checked valid under both validators before any timing, and the
 * script exits non-zero when one is not: timing rows that fail would time the
 * closures on both sides.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { generateModels } from "../src/generate";
import { tsconfig, withTempDir, loadModels } from "../tests/helpers/fixtures";
import { compileValidators } from "../../lib/src/validation/compile";
import { lazyValidators } from "../../lib/src/validation/lazy";
import type { ValidationNode } from "../../lib/src/validation/ir";

const FIXTURE = path.join(__dirname, "../tests/fixtures/size-project");

/** How many rows of each type are validated in one run. */
const ROWS = 10_000;
/** Runs before timing starts, so the engine has optimised the validator. */
const WARM_UP_RUNS = 3;
/** Timed runs, of which the median is printed. */
const TIMED_RUNS = 7;

type Row = Record<string, unknown>;

type Validate = (row: unknown) => { success: boolean };

/** What a generated table entry holds of the validators' inputs. */
interface Entry {
  readonly is: ((input: unknown) => boolean) | undefined;
  readonly validation: ValidationNode;
}

/** A row type: its table in the generated file and a builder of valid rows. */
interface RowType {
  readonly name: string;
  readonly table: string;
  readonly build: (index: number) => Row;
}

/**
 * The sum of every `success` the timed runs saw. Reading it at the end keeps
 * the engine from dropping the validation as dead code.
 */
let sink = 0;

const read = (relativePath: string): string =>
  fs.readFileSync(path.join(FIXTURE, relativePath), "utf8");

/** The text of the generated file for the size fixture. */
function generate(): string {
  return withTempDir(
    {
      // The fixture's own tsconfig maps core by a path relative to itself.
      "tsconfig.json": tsconfig({}, { include: ["app"] }),
      "app/rows.ts": read("app/rows.ts"),
      "app/tables.ts": read("app/tables.ts"),
    },
    (root) => {
      generateModels({ projectRoot: root, check: false });
      return fs.readFileSync(path.join(root, "app/tch.generated.ts"), "utf8");
    },
  );
}

const hex = (value: number, width: number): string =>
  value.toString(16).padStart(width, "0");

/** A version 4 UUID that is different for every `index`. */
const uuid = (index: number): string =>
  `${hex(index, 8)}-0000-4000-8000-${hex(index, 12)}`;

/** The base of the date-times, 2026-01-01T00:00:00Z, in milliseconds. */
const EPOCH = Date.UTC(2026, 0, 1);

/** A date-time string `seconds` after the epoch, as ClickHouse clients send. */
const dateTime = (seconds: number): string =>
  new Date(EPOCH + seconds * 1000).toISOString();

const pick = <T>(values: readonly T[], index: number): T =>
  values[index % values.length];

const WIDE_DATE_TIMES = [
  "createdAt",
  "updatedAt",
  "startsAt",
  "endsAt",
  "placedAt",
  "confirmedAt",
  "shippedAt",
  "deliveredAt",
  "openedAt",
  "closedAt",
] as const;

const WIDE_STRINGS = [
  "name",
  "title",
  "description",
  "currency",
  "country",
  "region",
  "city",
  "postalCode",
  "street",
  "externalId",
  "externalRef",
  "productId",
  "ownerId",
  "contactName",
  "contactEmail",
  "contactPhone",
  "notes",
  "channel",
  "source",
  "platform",
  "timezone",
  "language",
  "skuCode",
  "skuName",
  "storeName",
  "brand",
  "segment",
  "category",
] as const;

const WIDE_INT32 = [
  "quantity",
  "attempts",
  "retries",
  "rank",
  "delta",
] as const;
const WIDE_UINT32 = [
  "version",
  "revision",
  "items",
  "parcels",
  "sequence",
] as const;
const WIDE_FLOAT = ["price", "fees", "taxes", "shipping", "total"] as const;
const WIDE_BOOLEANS = ["isActive", "isTest", "isRefundable", "isGift"] as const;

/**
 * A valid `WideRow`: the 70 fields of the fixture, every optional one set on
 * even rows and left out on odd ones, and the nullable ones alternating.
 */
function wideRow(index: number): Row {
  const row: Row = {
    id: uuid(index),
    parentId: uuid(index + ROWS),
  };
  WIDE_DATE_TIMES.forEach((field, i) => {
    row[field] = dateTime(index * 10 + i);
  });
  WIDE_STRINGS.forEach((field, i) => {
    row[field] = `${field}-${index}-${i}`;
  });
  WIDE_INT32.forEach((field, i) => {
    row[field] = index * (i + 1) - 5_000;
  });
  WIDE_UINT32.forEach((field, i) => {
    row[field] = index * (i + 1);
  });
  WIDE_FLOAT.forEach((field, i) => {
    row[field] = index * 0.25 + i;
  });
  if (index % 2 === 0) {
    row.promoCode = `promo-${index}`;
    row.referrer = `referrer-${index}`;
    row.campaign = `campaign-${index}`;
    row.memo = `memo-${index}`;
    row.discount = index * 0.01;
    row.rating = index % 6;
    row.featured = index % 4 === 0;
    row.archived = index % 8 === 0;
  }
  row.ingestedAt = new Date(EPOCH + index * 1000);
  WIDE_BOOLEANS.forEach((field, i) => {
    row[field] = (index + i) % 2 === 0;
  });
  row.cancelReason = index % 2 === 0 ? null : `reason-${index}`;
  row.externalStatus = index % 2 === 0 ? `status-${index}` : null;
  return row;
}

/** A valid `NarrowRow`: 20 fields, the 6 unions cycling through their values. */
function narrowRow(index: number): Row {
  return {
    id: uuid(index),
    status: pick(["pending", "confirmed", "cancelled"], index),
    channel: pick(["direct", "partner", "marketplace"], index + 1),
    kind: pick(["order", "refund", "adjustment"], index + 2),
    currency: pick(["USD", "EUR", "GBP"], index),
    tier: pick(["basic", "plus", "premium"], index + 1),
    priority: pick(["low", "medium", "high"], index + 2),
    note: index % 2 === 0 ? null : `note-${index}`,
    amount: index % 3 === 0 ? null : index * 1.5,
    name: `name-${index}`,
    label: `label-${index}`,
    code: `code-${index}`,
    ownerId: `owner-${index}`,
    region: `region-${index}`,
    createdAt: dateTime(index),
    day: new Date(EPOCH + index * 86_400_000),
    count: index - 5_000,
    sequence: index,
    price: index * 0.5,
    enabled: index % 2 === 0,
  };
}

const ROW_TYPES: readonly RowType[] = [
  { name: "WideRow", table: "wide", build: wideRow },
  { name: "NarrowRow", table: "narrow", build: narrowRow },
];

/** One run: the time `validate` takes over every row, in milliseconds. */
function timeRun(validate: Validate, rows: readonly Row[]): number {
  let succeeded = 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < rows.length; i++) {
    if (validate(rows[i]).success) succeeded++;
  }
  const end = process.hrtime.bigint();
  sink += succeeded;
  return Number(end - start) / 1e6;
}

/** The median of the timed runs of `validate`, after its warm-up runs. */
function median(validate: Validate, rows: readonly Row[]): number {
  for (let i = 0; i < WARM_UP_RUNS; i++) timeRun(validate, rows);
  const runs: number[] = [];
  for (let i = 0; i < TIMED_RUNS; i++) runs.push(timeRun(validate, rows));
  runs.sort((a, b) => a - b);
  return runs[Math.floor(runs.length / 2)];
}

/**
 * Throws unless every row is valid under the generated check and under both
 * validators: the benchmark times valid rows, or it times nothing.
 */
function assertValid(
  rowType: RowType,
  entry: Entry,
  rows: readonly Row[],
  validators: Readonly<Record<"generated" | "closures", Validate>>,
): void {
  if (entry.is === undefined) {
    throw new Error(`${rowType.name}: the generated file has no row check`);
  }
  const ids = new Set(rows.map((row) => row.id));
  if (ids.size !== rows.length) {
    throw new Error(`${rowType.name}: the rows do not all have a distinct id`);
  }
  rows.forEach((row, index) => {
    if (!entry.is!(row)) {
      throw new Error(
        `${rowType.name}: the generated check refuses row ${index}`,
      );
    }
    for (const [name, validate] of Object.entries(validators)) {
      if (!validate(row).success) {
        throw new Error(
          `${rowType.name}: the ${name} validator refuses row ${index}`,
        );
      }
    }
  });
}

function main(): void {
  const models = loadModels(generate());
  let totalRuns = 0;

  for (const rowType of ROW_TYPES) {
    const entry: Entry = models[rowType.table];
    const rows = Array.from({ length: ROWS }, (_, index) =>
      rowType.build(index),
    );
    const generated = lazyValidators<unknown>(entry.is, entry.validation);
    const closures = compileValidators<unknown>(entry.validation);

    assertValid(rowType, entry, rows, {
      generated: (row) => generated.validate!(row),
      closures: (row) => closures.validate!(row),
    });

    // The generated validators first, then the closures: the same order for
    // every row type.
    const generatedMs = median((row) => generated.validate!(row), rows);
    const closuresMs = median((row) => closures.validate!(row), rows);
    totalRuns += 2 * (WARM_UP_RUNS + TIMED_RUNS);

    console.log(
      `${rowType.name}  generated ${generatedMs.toFixed(2)} ms  ` +
        `closures ${closuresMs.toFixed(2)} ms`,
    );
  }

  if (sink !== totalRuns * ROWS) {
    throw new Error(
      `${sink} of ${totalRuns * ROWS} validations succeeded in the timed runs`,
    );
  }
}

try {
  main();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}

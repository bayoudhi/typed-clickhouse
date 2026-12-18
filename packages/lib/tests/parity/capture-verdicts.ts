/**
 * Records which rows the typia validators injected by the 0.3.2 compiler
 * plugin accept and reject. A mocha file that deliberately does not match
 * `*.test.ts`: it only runs on demand, and only on a tree that still has the
 * plugin. See ./README.md.
 *
 *   CAPTURE_PARITY_OUT=tests/parity/verdicts-0.3.2.json \
 *     pnpm exec mocha --timeout 15000 -r './ts-node-patch-for-mocha.mjs' \
 *     tests/parity/capture-verdicts.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { OlapTable } from "../../src/index";
import { getInternalRegistry } from "../../src/dmv2/internal";
import type {
  CollectionRow,
  ComputedRow,
  EnumRow,
  IntRow,
  JsonRow,
  OptionalRow,
  ScalarRow,
  StringRow,
} from "./models";
import { PARITY_ROWS } from "./rows";

interface Verdicts {
  full: boolean[];
  insert: boolean[];
}

// One constructor call per interface: the plugin reads the type argument.
const TABLES: Readonly<Record<string, () => unknown>> = {
  CollectionRow: () => new OlapTable<CollectionRow>("parity_CollectionRow"),
  ComputedRow: () => new OlapTable<ComputedRow>("parity_ComputedRow"),
  EnumRow: () => new OlapTable<EnumRow>("parity_EnumRow"),
  IntRow: () => new OlapTable<IntRow>("parity_IntRow"),
  JsonRow: () => new OlapTable<JsonRow>("parity_JsonRow"),
  OptionalRow: () => new OlapTable<OptionalRow>("parity_OptionalRow"),
  ScalarRow: () => new OlapTable<ScalarRow>("parity_ScalarRow"),
  StringRow: () => new OlapTable<StringRow>("parity_StringRow"),
};

const clearRegistry = (): void => {
  const registry = getInternalRegistry();
  registry.tables.clear();
  registry.sqlResources.clear();
  registry.webApps.clear();
  registry.materializedViews.clear();
  registry.views.clear();
};

const record = (
  name: string,
  rows: readonly unknown[],
  table: any,
): Verdicts => {
  const verdicts: Verdicts = { full: [], insert: [] };
  rows.forEach((row, index) => {
    for (const [kind, validators] of [
      ["full", table.validators],
      ["insert", table.insertValidators],
    ] as const) {
      const verdict: unknown = validators.is(row);
      if (typeof verdict !== "boolean") {
        throw new Error(`${name} row ${index} (${kind}): ${String(verdict)}`);
      }
      verdicts[kind].push(verdict);
    }
  });
  return verdicts;
};

/** Sorted keys, and one line per verdict list, so a re-run diffs cleanly. */
const format = (all: Record<string, Verdicts>): string => {
  const names = Object.keys(all).sort();
  const body = names.map(
    (name) =>
      `  ${JSON.stringify(name)}: {\n` +
      `    "full": ${JSON.stringify(all[name].full)},\n` +
      `    "insert": ${JSON.stringify(all[name].insert)}\n` +
      `  }`,
  );
  return `{\n${body.join(",\n")}\n}\n`;
};

describe("capture typia validator verdicts", () => {
  it("writes verdicts for every parity interface", () => {
    const out = process.env.CAPTURE_PARITY_OUT;
    if (!out) {
      throw new Error("Set CAPTURE_PARITY_OUT to the file to write");
    }
    expectSameInterfaces();

    const all: Record<string, Verdicts> = {};
    for (const name of Object.keys(TABLES).sort()) {
      clearRegistry();
      all[name] = record(name, PARITY_ROWS[name], TABLES[name]());
    }
    clearRegistry();

    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(path.resolve(out), format(all), "utf8");
  });
});

function expectSameInterfaces(): void {
  const tables = Object.keys(TABLES).sort().join(",");
  const rows = Object.keys(PARITY_ROWS).sort().join(",");
  if (tables !== rows) {
    throw new Error(`TABLES (${tables}) and PARITY_ROWS (${rows}) differ`);
  }
}

import { expect } from "chai";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { API, type Diagnostic } from "typescript/sync";
import { main } from "../src/bin/tch-generate-main";
import { GeneratorError } from "../src/errors";
import { generateModels } from "../src/generate";
import {
  installed,
  installOrSkip,
  LIB_ENTRY,
  linkLibrary,
  loadModels,
  NODE_TYPES,
  removeInstalledTypeScripts,
  tsconfig,
  withTempDir,
  writeFiles,
} from "./helpers/fixtures";

const GENERATOR_DIR = path.resolve(__dirname, "..");
/** TypeScript 7's tsc, the generator's own. */
const TSC = path.join(GENERATOR_DIR, "node_modules/typescript/bin/tsc");

/** The compiler options the generated file must compile cleanly under. */
const STRICTEST = {
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noImplicitOverride: true,
  exactOptionalPropertyTypes: true,
};

const ROWS = `export interface EventRow {
  id: string;
  amount: number;
}

export interface AggRow {
  day: string;
  total: number;
}
`;

const TABLES = `import { MaterializedView, OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { AggRow, EventRow } from "./rows";

export const events = new OlapTable<EventRow>(
  "events",
  { orderByFields: ["id"] },
  models.events,
);

export const aggregates = new MaterializedView<AggRow>(
  {
    materializedViewName: "aggregates_mv",
    selectStatement: "SELECT 1",
    selectTables: [events],
    targetTable: { name: "aggregates" },
  },
  models.aggregates_mv,
);
`;

const EVENTS_ONLY = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { EventRow } from "./rows";

export const events = new OlapTable<EventRow>("events", {}, models.events);
`;

/** A project whose models already pass `models.<key>`; nothing generated yet. */
const PROJECT = {
  "tsconfig.json": tsconfig(STRICTEST, { include: ["app"] }),
  "app/rows.ts": ROWS,
  "app/tables.ts": TABLES,
};

/**
 * The rows of the compile fixture: an `EventRow` with one of each shape the
 * generated row check writes a helper for (a format check, a number range, an
 * expression check, a nested object, a tuple with a rest, a union of
 * literals, an index signature, `any`, an optional `undefined` and a DEFAULT
 * column), an `AggRow` for a view and an `EmptyRow {}`. A bare tuple has no
 * ClickHouse column type, so the tuple with a rest sits inside a JSON column.
 */
const COMPILE_ROWS = `import type {
  ClickHouseDefault,
  ClickHouseJson,
  tags,
} from "@typed-clickhouse/core";

type Tag<Props> = { "typia.tag"?: Props };
type MaxLength10 = Tag<{
  target: "string";
  kind: "maxLength";
  value: 10;
  validate: "$input.length <= 10";
}>;

export interface EventRow {
  id: string & tags.Format<"uuid">;
  n: number & tags.Type<"uint32">;
  code: string & MaxLength10;
  place: { city: string; zip?: string };
  extra: { pair: [string, ...number[]] } & ClickHouseJson;
  kind: "click" | "view" | "purchase";
  scores: Record<string, number>;
  anything: any;
  nothing?: undefined;
  retries: number & ClickHouseDefault<"0">;
}

export interface AggRow {
  day: string;
  total: number;
}

export interface EmptyRow {}
`;

const COMPILE_TABLES = `import { MaterializedView, OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { AggRow, EmptyRow, EventRow } from "./rows";

export const events = new OlapTable<EventRow>(
  "events",
  { orderByFields: ["id"] },
  models.events,
);

export const empty = new OlapTable<EmptyRow>("empty", {}, models.empty);

export const aggregates = new MaterializedView<AggRow>(
  {
    materializedViewName: "aggregates_mv",
    selectStatement: "SELECT 1",
    selectTables: [events],
    targetTable: { name: "aggregates" },
  },
  models.aggregates_mv,
);
`;

/** A project holding the compile fixture, under `compilerOptions`. */
const compileProject = (
  compilerOptions: Record<string, unknown>,
): Record<string, string> => ({
  "tsconfig.json": tsconfig(compilerOptions, { include: ["app"] }),
  "app/rows.ts": COMPILE_ROWS,
  "app/tables.ts": COMPILE_TABLES,
});

const generatedPath = (root: string): string =>
  path.join(root, "app", "tch.generated.ts");

const readGenerated = (root: string): string =>
  fs.readFileSync(generatedPath(root), "utf8");

/** The GeneratorError `fn` throws. */
function generatorError(fn: () => unknown): GeneratorError {
  try {
    fn();
  } catch (e) {
    expect(e).to.be.instanceOf(GeneratorError);
    return e as GeneratorError;
  }
  throw new Error("expected a GeneratorError, nothing was thrown");
}

/** The 1-based line of the first line of `source` that includes `text`. */
function lineOf(source: string, text: string): number {
  const index = source.split("\n").findIndex((l) => l.includes(text));
  if (index === -1) throw new Error(`${text} not in source`);
  return index + 1;
}

/**
 * The compiler's errors in the generated file, under the project's own
 * tsconfig as written (no option overridden), with TypeScript 7.
 */
function generatedFileDiagnostics(root: string): string[] {
  const api = new API({ cwd: root });
  try {
    const parsed = api.parseConfigFile(path.join(root, "tsconfig.json"));
    expect(parsed.errors).to.deep.equal([]);
    const program = api.createProgram(parsed.fileNames, parsed.options);
    const file = generatedPath(root);
    const text = (d: Diagnostic) =>
      `${d.startPosition ? d.startPosition.line + 1 : "?"}: TS${d.code} ${d.text}`;
    return [
      ...program.getSyntacticDiagnostics(file),
      ...program.getSemanticDiagnostics(file),
    ].map(text);
  } finally {
    api.close();
  }
}

describe("generateModels", function () {
  it("first run: writes the file although the models already pass models.events", function () {
    withTempDir(PROJECT, (root) => {
      expect(fs.existsSync(generatedPath(root))).to.equal(false);

      const result = generateModels({ projectRoot: root, check: false });

      expect(result).to.deep.equal({
        status: "written",
        path: generatedPath(root),
        warnings: [],
      });
      const generated = readGenerated(root);
      expect(generated).to.include('  "events": {\n');
      expect(generated).to.include(
        'import type { AggRow, EventRow } from "./rows";\n',
      );
      const models = loadModels(generated);
      expect(models.events.kind).to.equal("table");
      expect(models.events.key).to.equal("events");
      expect(models.events.columns.map((c: any) => c.name)).to.deep.equal([
        "id",
        "amount",
      ]);
      expect(models.events.validation.kind).to.equal("object");
      expect(models.aggregates_mv).to.have.all.keys("kind", "key", "columns");
      expect(models.aggregates_mv.kind).to.equal("view");
    });
  });

  it("first run compiles: plain tsc --noEmit on the project exits 0", function () {
    this.timeout(120000);
    const project = {
      ...PROJECT,
      "tsconfig.json": tsconfig(NODE_TYPES, { include: ["app"] }),
    };
    withTempDir(project, (root) => {
      generateModels({ projectRoot: root, check: false });
      const result = spawnSync(
        process.execPath,
        [TSC, "-p", root, "--noEmit"],
        { encoding: "utf8" },
      );
      expect(result.status, result.stdout + result.stderr).to.equal(0);
    });
  });

  it("writes a file that compiles under strict, noUnusedLocals and noUnusedParameters", function () {
    withTempDir(compileProject(STRICTEST), (root) => {
      generateModels({ projectRoot: root, check: false });
      expect(generatedFileDiagnostics(root)).to.deep.equal([]);
    });
  });

  it("writes a file that compiles under ES2019, with no Node types", function () {
    withTempDir(
      compileProject({ ...STRICTEST, target: "ES2019", lib: ["es2019"] }),
      (root) => {
        generateModels({ projectRoot: root, check: false });
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("a second run leaves the file unchanged, byte for byte", function () {
    withTempDir(PROJECT, (root) => {
      generateModels({ projectRoot: root, check: false });
      const first = readGenerated(root);

      const result = generateModels({ projectRoot: root, check: false });

      expect(result.status).to.equal("unchanged");
      expect(readGenerated(root)).to.equal(first);
      expect(first).not.to.include("\r");
      expect(first).not.to.include(root);
      // The row checks' helpers follow `models`
      expect(first.endsWith("\n}\n")).to.equal(true);
      expect(
        generateModels({ projectRoot: root, check: true }).status,
      ).to.equal("unchanged");
    });
  });

  it("same-name row types: aliases the second Row, and the file still compiles", function () {
    const table = (
      key: string,
      fields: string,
    ) => `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface Row {
  ${fields}
}

export const ${key} = new OlapTable<Row>("${key}", {}, models.${key});
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(STRICTEST, { include: ["app"] }),
        "app/a.ts": table("first", "id: string;"),
        "app/b.ts": table("second", "count: number;"),
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        const generated = readGenerated(root);
        expect(generated).to.include(
          'import type { Row } from "./a";\nimport type { Row as Row_2 } from "./b";\n',
        );
        expect(generated).to.include(
          '  readonly "first": GeneratedTable<Row>;\n',
        );
        expect(generated).to.include(
          '  readonly "second": GeneratedTable<Row_2>;\n',
        );
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("row types named like the globals the checks use are aliased, and the file still compiles", function () {
    // `EventRow` makes the file use Array, BigInt, Date, JSON, Math, Object
    // and RegExp (a pattern tag and a template literal type write it); a
    // class of each name, each an import in the file, must not take the name
    // from the global (TS1361).
    const globals = [
      "Array",
      "BigInt",
      "Date",
      "JSON",
      "Math",
      "Object",
      "RegExp",
    ];
    const events = `import type { ClickHouseJson, tags } from "@typed-clickhouse/core";
import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface EventRow {
  id: string & tags.Format<"uuid">;
  n: number & tags.Type<"uint32">;
  at: Date;
  slug: string & tags.Pattern<"^[a-z]+$">;
  ref: \`id_\${string}\`;
  extra: { pair: [string, ...number[]]; big: 10n; scores: Record<string, number> } & ClickHouseJson;
}

export const events = new OlapTable<EventRow>("events", { orderByFields: ["id"] }, models.events);
`;
    const classTable = (
      name: string,
    ) => `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export class ${name} {
  id!: string;
}

export const t_${name.toLowerCase()} = new OlapTable<${name}>("t_${name.toLowerCase()}", { orderByFields: ["id"] }, models.t_${name.toLowerCase()});
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(STRICTEST, { include: ["app"] }),
        "app/events.ts": events,
        ...Object.fromEntries(
          globals.map((name) => [
            `app/${name.toLowerCase()}.ts`,
            classTable(name),
          ]),
        ),
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        const generated = readGenerated(root);
        for (const name of globals) {
          expect(generated).to.include(
            `import type { ${name} as ${name}_2 } from "./${name.toLowerCase()}";\n`,
          );
        }
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("check: reports a model edit as stale and leaves the file untouched", function () {
    withTempDir(PROJECT, (root) => {
      generateModels({ projectRoot: root, check: false });
      const before = readGenerated(root);
      writeFiles(root, {
        "app/rows.ts": ROWS.replace(
          "amount: number;",
          "amount: number;\n  note: string;",
        ),
      });

      const result = generateModels({ projectRoot: root, check: true });

      expect(result).to.deep.equal({
        status: "stale",
        path: generatedPath(root),
        warnings: [],
      });
      expect(readGenerated(root)).to.equal(before);
      expect(
        generateModels({ projectRoot: root, check: false }).status,
      ).to.equal("written");
      expect(readGenerated(root)).to.include("note");
    });
  });

  it("check: reports a missing file as stale and writes nothing", function () {
    withTempDir(PROJECT, (root) => {
      expect(
        generateModels({ projectRoot: root, check: true }).status,
      ).to.equal("stale");
      expect(fs.existsSync(generatedPath(root))).to.equal(false);
    });
  });

  it("extends+paths: resolves a row type imported through a paths alias defined in an extended tsconfig", function () {
    const base = JSON.parse(tsconfig(STRICTEST));
    // In an extended config, paths are relative to that config's directory.
    base.compilerOptions.paths["@rows/*"] = ["../app/rows/*"];
    withTempDir(
      {
        "config/tsconfig.base.json": JSON.stringify(base),
        "tsconfig.json": JSON.stringify({
          extends: "./config/tsconfig.base.json",
          include: ["app"],
        }),
        "app/rows/events.ts": `export interface EventRow {
  id: string;
  createdAt: Date;
}
`,
        "app/tables.ts": `import { OlapTable } from "@typed-clickhouse/core";
import { EventRow } from "@rows/events";
import { models } from "./tch.generated";

export const events = new OlapTable<EventRow>("events", {}, models.events);
`,
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        const generated = readGenerated(root);
        expect(generated).to.include(
          'import type { EventRow } from "./rows/events";\n',
        );
        const columns = loadModels(generated).events.columns;
        expect(
          columns.map((c: any) => [c.name, c.data_type, c.required]),
        ).to.deep.equal([
          ["id", "String", true],
          ["createdAt", "DateTime", true],
        ]);
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("imports a row type under a dot-prefixed directory by a relative path that compiles", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { EventRow } from "./.rows/events";

export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(STRICTEST, { include: ["app"] }),
        "app/.rows/events.ts": ROWS,
        "app/tables.ts": tables,
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        expect(readGenerated(root)).to.include(
          'import type { EventRow } from "./.rows/events";\n',
        );
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("unresolved import: fails at the line importing a row type from a missing module", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { EventRow } from "./missing";

export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      { "tsconfig.json": tsconfig(), "app/tables.ts": tables },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.location).to.deep.equal({
          file: "app/tables.ts",
          line: lineOf(tables, "./missing"),
        });
        expect(error.message).to.include("./missing");
        expect(fs.existsSync(generatedPath(root))).to.equal(false);
      },
    );
  });

  describe("an @typed-clickhouse/core import that does not resolve", function () {
    // Without the library, no class resolves to OlapTable: generate would
    // find no resource and write an empty models object over a good file.
    const GOOD = "// a good generated file, from an earlier run\n";

    for (const [label, compilerOptions] of [
      ["the package is not installed", { paths: {} }],
      [
        "a paths alias points nowhere",
        { paths: { "@typed-clickhouse/core": ["./nowhere.ts"] } },
      ],
    ] as const) {
      it(`fails at the import, and leaves the file alone: ${label}`, function () {
        withTempDir(
          {
            "tsconfig.json": tsconfig(compilerOptions, { include: ["app"] }),
            "app/rows.ts": ROWS,
            "app/tables.ts": EVENTS_ONLY,
            "app/tch.generated.ts": GOOD,
          },
          (root) => {
            for (const check of [false, true]) {
              const error = generatorError(() =>
                generateModels({ projectRoot: root, check }),
              );
              expect(error.location).to.deep.equal({
                file: "app/tables.ts",
                line: lineOf(EVENTS_ONLY, "@typed-clickhouse/core"),
              });
              expect(error.message).to.include('"@typed-clickhouse/core"');
            }
            expect(readGenerated(root)).to.equal(GOOD);
          },
        );
      });
    }

    it("fails on a type-only import in a file with no resource", function () {
      const rows = `import type { UInt32 } from "@typed-clickhouse/core";

export interface EventRow {
  id: string;
  count: UInt32;
}
`;
      withTempDir(
        {
          "tsconfig.json": tsconfig({ paths: {} }, { include: ["app"] }),
          "app/rows.ts": rows,
        },
        (root) => {
          const error = generatorError(() =>
            generateModels({ projectRoot: root, check: false }),
          );
          expect(error.location).to.deep.equal({
            file: "app/rows.ts",
            line: 1,
          });
          expect(fs.existsSync(generatedPath(root))).to.equal(false);
        },
      );
    });
  });

  it("rewrites a damaged generated file that no longer exports models", function () {
    withTempDir(
      { ...PROJECT, "app/tch.generated.ts": "export const nope = 1;\n" },
      (root) => {
        const result = generateModels({ projectRoot: root, check: false });

        expect(result.status).to.equal("written");
        expect(readGenerated(root)).to.include("export const models: {");
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("still fails on a missing name in the generated file's import of another module", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { Missing } from "./rows";

export const events = new OlapTable<Missing>("events", {}, models.events);
`;
    withTempDir(
      {
        ...PROJECT,
        "app/tables.ts": tables,
        "app/tch.generated.ts": "export const nope = 1;\n",
      },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.location).to.deep.equal({
          file: "app/tables.ts",
          line: lineOf(tables, "Missing }"),
        });
        expect(error.message).to.include("Missing");
      },
    );
  });

  it("fails on Record<Gone, number>, which TypeScript turns into a string index", function () {
    const rows = `export interface EventRow {
  id: string;
  counts: Record<Gone, number>;
}
`;
    withTempDir(
      { ...PROJECT, "app/rows.ts": rows, "app/tables.ts": EVENTS_ONLY },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.location).to.deep.equal({
          file: "app/rows.ts",
          line: lineOf(rows, "Gone"),
        });
        expect(error.message).to.include("Gone");
      },
    );
  });

  it("does not fail on a missing import in a file that declares no resource and no row type", function () {
    withTempDir(
      {
        ...PROJECT,
        "app/other.ts": `import { helper } from "./nowhere";
export const value = helper;
`,
      },
      (root) => {
        expect(
          generateModels({ projectRoot: root, check: false }).status,
        ).to.equal("written");
      },
    );
  });

  it("wraps a column error in a GeneratorError at the resource", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface EventRow {
  id: string;
  marker: symbol;
}

export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      { "tsconfig.json": tsconfig(), "app/tables.ts": tables },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.location).to.deep.equal({
          file: "app/tables.ts",
          line: lineOf(tables, "new "),
        });
        // UnknownType carries no message of its own.
        expect(error.message).to.equal(
          "Field 'marker' in EventRow has type symbol, which has no ClickHouse column type.",
        );
      },
    );
  });

  it("refuses a recursive row type at the resource, naming the property", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface EventRow {
  id: string;
  children: EventRow[];
}

export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      { "tsconfig.json": tsconfig(), "app/tables.ts": tables },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.location).to.deep.equal({
          file: "app/tables.ts",
          line: lineOf(tables, "new "),
        });
        expect(error.message).to.equal(
          "recursive type EventRow on children[] is not supported by typed-clickhouse generate yet",
        );
        expect(fs.existsSync(generatedPath(root))).to.equal(false);
      },
    );
  });

  it("refuses a recursive JSON column of a view, which has no validation tree to refuse it", function () {
    const tables = `import { ClickHouseJson, MaterializedView } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

interface TreeNode {
  name: string;
  children: TreeNode[];
}

export interface AggRow {
  day: string;
  tree: TreeNode & ClickHouseJson;
}

export const aggregates = new MaterializedView<AggRow>(
  {
    materializedViewName: "aggregates_mv",
    selectStatement: "SELECT 1",
    selectTables: [],
    targetTable: { name: "aggregates" },
  },
  models.aggregates_mv,
);
`;
    withTempDir(
      { "tsconfig.json": tsconfig(), "app/tables.ts": tables },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.location).to.deep.equal({
          file: "app/tables.ts",
          line: lineOf(tables, "new "),
        });
        expect(error.message).to.equal(
          "recursive type TreeNode on tree.children[] is not supported by typed-clickhouse generate yet",
        );
      },
    );
  });

  it("prints nothing, even on tags that have no column type of their own", function () {
    const rows = `type Tag<Props> = { "typia.tag"?: Props };
type Email = Tag<{
  target: "string";
  kind: "format";
  value: "email";
  validate: '$importInternal("isFormatEmail")($input)';
}>;
type Odd = Tag<{
  target: "number";
  kind: "type";
  value: "odd";
  validate: "$input % 2 === 1";
}>;

export interface EventRow {
  id: string;
  email: string & Email;
  odd: number & Odd;
}
`;
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const saved = methods.map((m) => console[m]);
    const printed: unknown[][] = [];
    for (const m of methods) console[m] = (...args) => printed.push(args);
    try {
      withTempDir(
        { ...PROJECT, "app/rows.ts": rows, "app/tables.ts": EVENTS_ONLY },
        (root) => {
          generateModels({ projectRoot: root, check: false });
          const columns = loadModels(readGenerated(root)).events.columns;
          expect(columns.map((c: any) => c.data_type)).to.deep.equal([
            "String",
            "String",
            "Float64",
          ]);
        },
      );
    } finally {
      methods.forEach((m, i) => (console[m] = saved[i]));
    }
    expect(printed).to.deep.equal([]);
  });

  it("esm imports: a type: module project gets .js imports that compile under nodenext", function () {
    const project = compileProject({
      ...STRICTEST,
      module: "NodeNext",
      moduleResolution: "NodeNext",
    });
    withTempDir(
      {
        ...project,
        "package.json": JSON.stringify({ name: "esm-app", type: "module" }),
        "app/tables.ts": COMPILE_TABLES.replace(
          '"./tch.generated"',
          '"./tch.generated.js"',
        ).replace('"./rows"', '"./rows.js"'),
      },
      (root) => {
        expect(
          generateModels({ projectRoot: root, check: false }).status,
        ).to.equal("written");
        expect(readGenerated(root)).to.include(
          'import type { AggRow, EmptyRow, EventRow } from "./rows.js";\n',
        );
        expect(generatedFileDiagnostics(root)).to.deep.equal([]);
      },
    );
  });

  it("writes to TCH_SOURCE_DIR when it is set", function () {
    const previous = process.env.TCH_SOURCE_DIR;
    process.env.TCH_SOURCE_DIR = "src";
    try {
      withTempDir(
        {
          "tsconfig.json": tsconfig({}, { include: ["src"] }),
          "src/rows.ts": ROWS,
          "src/tables.ts": TABLES,
        },
        (root) => {
          const result = generateModels({ projectRoot: root, check: false });
          expect(result.path).to.equal(
            path.join(root, "src", "tch.generated.ts"),
          );
          expect(fs.existsSync(result.path)).to.equal(true);
        },
      );
    } finally {
      if (previous === undefined) delete process.env.TCH_SOURCE_DIR;
      else process.env.TCH_SOURCE_DIR = previous;
    }
  });

  // The compiled project loads @typed-clickhouse/core at runtime, so the
  // fixture links it to lib's package: lib must be built with its declarations
  // (`pnpm --filter @typed-clickhouse/lib build`).
  it("the compiled output's validators reject a wrong row", function () {
    this.timeout(120000);
    const LIB_DIR = path.dirname(path.dirname(LIB_ENTRY));
    withTempDir(
      {
        ...PROJECT,
        "tsconfig.json": tsconfig(
          { ...NODE_TYPES, outDir: "dist", rootDir: ".", paths: {} },
          { include: ["app"] },
        ),
      },
      (root) => {
        fs.mkdirSync(path.join(root, "node_modules/@typed-clickhouse"), {
          recursive: true,
        });
        fs.symlinkSync(
          LIB_DIR,
          path.join(root, "node_modules/@typed-clickhouse/core"),
          "dir",
        );
        generateModels({ projectRoot: root, check: false });
        const result = spawnSync(process.execPath, [TSC, "-p", root], {
          encoding: "utf8",
        });
        expect(result.status, result.stdout + result.stderr).to.equal(0);
        const { events } = require(path.join(root, "dist/app/tables.js"));
        expect(events.validateRecord({ id: "a", amount: 1 }).success).to.equal(
          true,
        );
        expect(events.validateRecord({ id: 1, amount: 1 }).success).to.equal(
          false,
        );
      },
    );
  });
});

describe("generateModels, compiled with the project's own TypeScript", function () {
  before(function () {
    this.timeout(300000);
    installOrSkip(this, ["6.0.3"]);
  });

  after(removeInstalledTypeScripts);

  it("writes a file that compiles under TypeScript 6.0.3, strictest options, against lib's package", function () {
    this.timeout(180000);
    withTempDir(compileProject({ ...STRICTEST, paths: {} }), (root) => {
      linkLibrary(root);
      generateModels({ projectRoot: root, check: false });

      const result = spawnSync(
        process.execPath,
        [path.join(installed.get("6.0.3")!, "bin/tsc"), "-p", root, "--noEmit"],
        { encoding: "utf8" },
      );

      expect(result.status, result.stdout + result.stderr).to.equal(0);
    });
  });
});

describe("column order warnings", function () {
  const KEYED_BASE = `import { ClickHouseNamedTuple, Key } from "@typed-clickhouse/core";

export interface Base {
  tenant: Key<string>;
  region: Key<string>;
  id: Key<string>;
  x: number;
}

export interface Meta {
  a: string;
  b: number;
  c: string;
}
`;

  /** A tables.ts declaring `events`, a table of `row`. */
  const tablesOf = (
    row: string,
  ): string => `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
import { ${row} } from "./rows";

export const events = new OlapTable<${row}>("events", {}, models.events);
`;

  /** The warnings of a project whose rows.ts is `rows`, with `events`. */
  function warningsOf(rows: string, row = "EventRow") {
    return withTempDir(
      { ...PROJECT, "app/rows.ts": rows, "app/tables.ts": tablesOf(row) },
      (root) => generateModels({ projectRoot: root, check: false }).warnings,
    );
  }

  const EVENTS_LINE = lineOf(tablesOf("EventRow"), "new ");

  it("warns on a primary key ordered by Omit, at the resource", function () {
    const warnings = warningsOf(
      `${KEYED_BASE}export type EventRow = Omit<Base, "x">;\n`,
    );
    expect(warnings).to.have.length(1);
    expect(warnings[0].location).to.deep.equal({
      file: "app/tables.ts",
      line: EVENTS_LINE,
    });
    expect(warnings[0].message).to.include('models["events"]');
    expect(warnings[0].message).to.include("Key columns");
    expect(warnings[0].message).to.include("MIGRATION.md");
  });

  it("warns on the fields of a Nested or named-tuple column ordered by Pick", function () {
    const nested = warningsOf(`${KEYED_BASE}
export interface EventRow {
  id: Key<string>;
  meta: Pick<Meta, "c" | "a">;
}
`);
    expect(nested).to.have.length(1);
    expect(nested[0].message).to.include("the fields of meta");
    expect(nested[0].message).not.to.include("Key columns");

    const tuple = warningsOf(`${KEYED_BASE}
export interface EventRow {
  id: Key<string>;
  point: Pick<Meta, "c" | "a"> & ClickHouseNamedTuple;
}
`);
    expect(tuple).to.have.length(1);
    expect(tuple[0].message).to.include("the fields of point");
  });

  it("names the primary key and every column it warns on in one line", function () {
    const warnings = warningsOf(`${KEYED_BASE}
export interface Row {
  first: Pick<Meta, "a" | "b">;
  second: Omit<Meta, "b">[];
}
export type EventRow = Omit<Base, "x"> & Row;
`);
    expect(warnings).to.have.length(1);
    expect(warnings[0].message).to.include(
      "its Key columns (its primary key), the fields of first and the fields of second[]",
    );
  });

  it("says nothing on a plain interface, however many Key columns it has", function () {
    expect(
      warningsOf(`${KEYED_BASE}
export interface EventRow {
  tenant: Key<string>;
  region: Key<string>;
  id: Key<string>;
  meta: Meta;
}
`),
    ).to.deep.equal([]);
  });

  it("says nothing on a Pick with one Key column, nor on a mapped type over keyof", function () {
    // One key column: its order is the primary key's whatever it is.
    expect(
      warningsOf(
        `${KEYED_BASE}export type EventRow = Pick<Base, "x" | "id">;\n`,
      ),
    ).to.deep.equal([]);
    // Readonly<Base> lists Base's columns in Base's order, as 0.3 did.
    expect(
      warningsOf(`${KEYED_BASE}export type EventRow = Readonly<Base>;\n`),
    ).to.deep.equal([]);
  });
});

describe("tch-generate", function () {
  /** `main`'s exit code and what it printed. */
  function run(args: readonly string[], cwd: string) {
    let stdout = "";
    let stderr = "";
    const code = main(args, cwd, {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    });
    return { code, stdout, stderr };
  }

  it("exits 0 when it writes the file or finds it up to date", function () {
    withTempDir(PROJECT, (root) => {
      const written = run([], root);
      expect(written.code).to.equal(0);
      expect(written.stdout).to.equal("Wrote app/tch.generated.ts\n");
      expect(written.stderr).to.equal("");

      const unchanged = run([], root);
      expect(unchanged.code).to.equal(0);
      expect(unchanged.stdout).to.equal("app/tch.generated.ts is up to date\n");

      expect(run(["--check"], root).code).to.equal(0);
    });
  });

  it("--check exits 1 on a stale file and never writes", function () {
    withTempDir(PROJECT, (root) => {
      const missing = run(["--check"], root);
      expect(missing.code).to.equal(1);
      expect(missing.stderr).to.equal(
        "app/tch.generated.ts is out of date. Run `typed-clickhouse generate models`.\n",
      );
      expect(fs.existsSync(generatedPath(root))).to.equal(false);
    });
  });

  it("exits 2 on a GeneratorError, printing <file>:<line>: <message>", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface EventRow { id: string }
export const events = new OlapTable<EventRow>("events", {}, models.audit);
`;
    withTempDir(
      { "tsconfig.json": tsconfig(), "app/tables.ts": tables },
      (root) => {
        const failed = run([], root);
        expect(failed.code).to.equal(2);
        expect(failed.stdout).to.equal("");
        expect(failed.stderr).to.equal(
          `app/tables.ts:${lineOf(tables, "new ")}: OlapTable "events" was given models["audit"]. Pass models["events"].\n`,
        );
      },
    );
  });

  it("exits 2 on a recursive row type, printing <file>:<line>: <message>, not a stack overflow", function () {
    const tables = `import { OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";

export interface EventRow { id: string; children: EventRow[] }
export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      { "tsconfig.json": tsconfig(), "app/tables.ts": tables },
      (root) => {
        const failed = run([], root);
        expect(failed.code).to.equal(2);
        expect(failed.stdout).to.equal("");
        expect(failed.stderr).to.equal(
          `app/tables.ts:${lineOf(tables, "new ")}: recursive type EventRow on children[] is not supported by typed-clickhouse generate yet\n`,
        );
        expect(fs.existsSync(generatedPath(root))).to.equal(false);
      },
    );
  });

  it("exits 2 when @typed-clickhouse/core does not resolve, and writes nothing", function () {
    withTempDir(
      {
        "tsconfig.json": tsconfig({ paths: {} }, { include: ["app"] }),
        "app/rows.ts": ROWS,
        "app/tables.ts": EVENTS_ONLY,
      },
      (root) => {
        const { code, stdout, stderr } = run(["--check"], root);
        expect(code).to.equal(2);
        expect(stdout).to.equal("");
        expect(stderr).to.match(
          /^app\/tables\.ts:1: .*"@typed-clickhouse\/core"/,
        );
        const { code: writeCode } = run([], root);
        expect(writeCode).to.equal(2);
        expect(fs.existsSync(generatedPath(root))).to.equal(false);
      },
    );
  });

  it("prints a column order warning on stderr and exits as it would without it", function () {
    const rows = `import { Key } from "@typed-clickhouse/core";
export interface Base { a: Key<string>; b: Key<string>; x: number }
export type EventRow = Omit<Base, "x">;
`;
    withTempDir(
      { ...PROJECT, "app/rows.ts": rows, "app/tables.ts": EVENTS_ONLY },
      (root) => {
        const warning =
          `app/tables.ts:${lineOf(EVENTS_ONLY, "new ")}: warning: models["events"]: ` +
          "the order of its Key columns (its primary key) comes from Pick, Omit " +
          "or another mapped type over a list of keys, and may differ from " +
          "typed-clickhouse 0.3's: the first plan on 0.4 can drop and recreate " +
          "the table. Before the first migrate, see " +
          "https://github.com/bayoudhi/typed-clickhouse/blob/main/MIGRATION.md#column-order\n";

        const written = run([], root);
        expect(written.code).to.equal(0);
        expect(written.stdout).to.equal("Wrote app/tch.generated.ts\n");
        expect(written.stderr).to.equal(warning);

        const checked = run(["--check"], root);
        expect(checked.code).to.equal(0);
        expect(checked.stderr).to.equal(warning);
      },
    );
  });

  it("exits 2 on an argument it does not know", function () {
    const result = run(["--watch"], process.cwd());
    expect(result.code).to.equal(2);
    expect(result.stderr).to.include("Usage: tch-generate [--check]");
  });

  it("runs as a program: exit code 1 for a stale file", function () {
    this.timeout(60000);
    withTempDir(PROJECT, (root) => {
      const result = spawnSync(
        path.join(GENERATOR_DIR, "node_modules/.bin/tsx"),
        [path.join(GENERATOR_DIR, "src/bin/tch-generate.ts"), "--check"],
        {
          cwd: root,
          encoding: "utf8",
          // tsx reads the tsconfig of the directory it runs in; the
          // generator's own resolves its imports.
          env: {
            ...process.env,
            TSX_TSCONFIG_PATH: path.join(GENERATOR_DIR, "tsconfig.json"),
          },
        },
      );
      expect(result.status, result.stderr).to.equal(1);
      expect(result.stderr).to.include("is out of date");
      expect(fs.existsSync(generatedPath(root))).to.equal(false);
    });
  });
});

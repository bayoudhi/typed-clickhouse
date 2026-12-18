import { expect } from "chai";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  findResources,
  isLibraryFile,
  type DiscoveredResource,
} from "../src/discover";
import { GeneratorError } from "../src/errors";
import { generateModels } from "../src/generate";
import { LIB_ENTRY, tsconfig, withTempDir } from "./helpers/fixtures";
import { withTempProject } from "./helpers/tempProject";

const IMPORTS = `import { MaterializedView, OlapTable } from "@typed-clickhouse/core";
import { models } from "./tch.generated";
`;

/** What findResources reports, without the row type (a compiler handle). */
type Found = Omit<DiscoveredResource, "rowType">;

/** The resources in a project made of `files` plus a tsconfig. */
function found(files: Readonly<Record<string, string>>): Found[] {
  return withTempProject(
    { "tsconfig.json": tsconfig(), ...files },
    (project, root) =>
      findResources(project).map(({ rowType: _, ...rest }) => ({
        ...rest,
        rowTypeImport: rest.rowTypeImport && {
          ...rest.rowTypeImport,
          file: path.relative(root, rest.rowTypeImport.file),
        },
      })),
  );
}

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

describe("findResources", function () {
  it("reads a table's key from a const name", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
const NAME = "events";
export const events = new OlapTable<EventRow>(NAME, {}, models.events);
`;
    expect(found({ "app/models.ts": source })).to.deep.equal([
      {
        kind: "table",
        key: "events",
        rowTypeImport: { name: "EventRow", file: "app/models.ts" },
        location: { file: "app/models.ts", line: lineOf(source, "new ") },
        passedKey: "events",
      },
    ]);
  });

  it("reads version from a spread shared config: events_1.0", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
const shared = { version: "1.0" } as const;
export const events = new OlapTable<EventRow>(
  "events",
  { ...shared, orderByFields: ["id"] },
  models["events_1.0"],
);
`;
    const [events] = found({ "app/models.ts": source });
    expect(events.key).to.equal("events_1.0");
    expect(events.passedKey).to.equal("events_1.0");
  });

  it("reads version from an inline literal, which the checker widens to string", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
export const events = new OlapTable<EventRow>("events", { version: "2.0" });
`;
    const [events] = found({ "app/models.ts": source });
    expect(events.key).to.equal("events_2.0");
    expect(events.passedKey).to.equal(undefined);
  });

  it("treats an empty or undefined version as unversioned, as the constructor does", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
export const a = new OlapTable<EventRow>("a", { version: "" });
export const b = new OlapTable<EventRow>("b", { version: undefined });
export const c = new OlapTable<EventRow>("c");
`;
    expect(found({ "app/models.ts": source }).map((r) => r.key)).to.deep.equal([
      "a",
      "b",
      "c",
    ]);
  });

  it("fails on a version that is not a string literal type", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
const shared = { version: "1.0" };
export const events = new OlapTable<EventRow>("events", shared, models.events);
`;
    const error = generatorError(() => found({ "app/models.ts": source }));
    expect(error.location).to.deep.equal({
      file: "app/models.ts",
      line: lineOf(source, "new "),
    });
    expect(error.message).to.include("version");
    expect(error.message).to.include("as const");
  });

  it("fails on a name from a function call, with file and line", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
function tableName(): string {
  return "events";
}
export const events = new OlapTable<EventRow>(tableName(), {}, models.events);
`;
    const error = generatorError(() => found({ "app/models.ts": source }));
    expect(error.location).to.deep.equal({
      file: "app/models.ts",
      line: lineOf(source, "new "),
    });
    expect(error.message).to.include("not a string literal type");
  });

  it("reads a view's key from materializedViewName", function () {
    const source = `${IMPORTS}
export interface AggRow { day: string; total: number }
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
    expect(found({ "app/views.ts": source })).to.deep.equal([
      {
        kind: "view",
        key: "aggregates_mv",
        rowTypeImport: { name: "AggRow", file: "app/views.ts" },
        location: { file: "app/views.ts", line: lineOf(source, "new ") },
        passedKey: "aggregates_mv",
      },
    ]);
  });

  it("fails when a table is given another key's entry: models.audit on events", function () {
    const source = `${IMPORTS}
export interface EventRow { id: string }
export const events = new OlapTable<EventRow>("events", {}, models.audit);
`;
    const error = generatorError(() => found({ "app/models.ts": source }));
    expect(error.location).to.deep.equal({
      file: "app/models.ts",
      line: lineOf(source, "new "),
    });
    expect(error.message).to.equal(
      'OlapTable "events" was given models["audit"]. Pass models["events"].',
    );
  });

  it("names the row type's export, through import aliases and export renames", function () {
    const rows = `interface Hidden { id: string }
export { Hidden as AuditRow };
export interface EventRow { id: string }
`;
    const source = `${IMPORTS}
import { EventRow as Row } from "./rows";
import type { AuditRow } from "./rows";
interface LocalRow { id: string }
export const events = new OlapTable<Row>("events", {}, models.events);
export const audit = new OlapTable<AuditRow>("audit", {}, models.audit);
export const local = new OlapTable<LocalRow>("local", {}, models.local);
export const inline = new OlapTable<{ id: string }>("inline", {}, models.inline);
`;
    const resources = found({ "app/rows.ts": rows, "app/models.ts": source });
    expect(
      resources.map((r) => [r.key, r.rowTypeImport ?? null]),
    ).to.deep.equal([
      ["events", { name: "EventRow", file: "app/rows.ts" }],
      ["audit", { name: "AuditRow", file: "app/rows.ts" }],
      ["local", null],
      ["inline", null],
    ]);
  });

  it("ignores classes that only share the name, calls without a type argument, and skipped files", function () {
    const source = `${IMPORTS}
import { Shadow } from "./shadow";
export interface EventRow { id: string }
export const untyped = new OlapTable("untyped");
export const shadow = new Shadow<EventRow>("shadow");
`;
    const shadow = `export class Shadow<T> {
  constructor(readonly name: string, readonly row?: T) {}
}
class OlapTable<T> {
  constructor(readonly name: string, readonly row?: T) {}
}
export const local = new OlapTable<{ id: string }>("local");
`;
    // An older generated file in place: never read for resources.
    const generated = `${IMPORTS}
export const ghost = new OlapTable<{ id: string }>("ghost");
`;
    expect(
      found({
        "app/models.ts": source,
        "app/shadow.ts": shadow,
        "app/tch.generated.ts": generated,
      }),
    ).to.deep.equal([]);
  });
});

describe("the library's own files", function () {
  describe("isLibraryFile", function () {
    it("recognizes the published package", function () {
      expect(
        isLibraryFile("/x/node_modules/@typed-clickhouse/core/dist/index.d.ts"),
      ).to.equal(true);
    });

    it("recognizes the workspace's source and build", function () {
      expect(isLibraryFile("/x/packages/lib/src/index.ts")).to.equal(true);
      expect(isLibraryFile("/x/packages/lib/dist/index.d.ts")).to.equal(true);
    });

    it("does not match the retired @514labs path, or a project's own file", function () {
      expect(
        isLibraryFile("/x/node_modules/@514labs/moose-lib/dist/index.d.ts"),
      ).to.equal(false);
      expect(isLibraryFile("/x/app/models.ts")).to.equal(false);
    });
  });

  // The library compiled from source holds `new OlapTable<T>(...)` calls of
  // its own, whose names are not literals. They are not the project's
  // resources: reporting them fails every run, or fills the generated file
  // with entries nobody wrote.
  it("are never read for resources, though the project's tsconfig maps the package to them", function () {
    const library = `export class OlapTable<T> {
  constructor(readonly name: string, readonly config?: object) {}
  static copyOf<T>(name: string): OlapTable<T> {
    return new OlapTable<T>(name);
  }
}
`;
    const source = `import { OlapTable } from "@typed-clickhouse/core";
export interface EventRow { id: string }
export const events = new OlapTable<EventRow>("events");
`;
    const resources = withTempProject(
      {
        "tsconfig.json": tsconfig({
          paths: { "@typed-clickhouse/core": ["./packages/lib/src/index.ts"] },
        }),
        "packages/lib/src/index.ts": library,
        "app/models.ts": source,
      },
      (project) => {
        // The library file is in the program: only the skip keeps it out.
        expect(
          project.program
            .getSourceFileNames()
            .some((file) => file.endsWith("packages/lib/src/index.ts")),
        ).to.equal(true);
        return findResources(project);
      },
    );
    expect(resources.map((r) => r.key)).to.deep.equal(["events"]);
  });

  it("are skipped in lib's own source as well, which holds such a call", function () {
    // OlapTable.forMaterializedViewTarget is `new OlapTable<T>(name, ...)`.
    const olapTable = path.resolve(LIB_ENTRY, "../dmv2/sdk/olapTable.ts");
    expect(fs.readFileSync(olapTable, "utf8")).to.include("new OlapTable<T>(");
    const source = `${IMPORTS}
export interface EventRow { id: string }
export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    expect(found({ "app/models.ts": source }).map((r) => r.key)).to.deep.equal([
      "events",
    ]);
  });
});

describe("duplicate keys", function () {
  const ROWS = `export interface EventRow { id: string }
export interface OtherRow { id: number }
`;

  it("merges the same key with the same row type in two files into one entry", function () {
    const table = (file: string) => `${IMPORTS}
import { EventRow } from "./rows";
export const events_${file} = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(),
        "app/rows.ts": ROWS,
        "app/a.ts": table("a"),
        "app/b.ts": table("b"),
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        const generated = fs.readFileSync(
          path.join(root, "app/tch.generated.ts"),
          "utf8",
        );
        expect(generated.match(/^ {2}"events": \{$/gm)).to.have.length(1);
      },
    );
  });

  it("merges the same row type named through another export", function () {
    const a = `${IMPORTS}
import { EventRow } from "./rows";
export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    const b = `${IMPORTS}
import { Alias } from "./rows";
export const again = new OlapTable<Alias>("events", {}, models.events);
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(),
        "app/rows.ts": `${ROWS}export type Alias = EventRow;\n`,
        "app/a.ts": a,
        "app/b.ts": b,
      },
      (root) => {
        generateModels({ projectRoot: root, check: false });
        const generated = fs.readFileSync(
          path.join(root, "app/tch.generated.ts"),
          "utf8",
        );
        // Both are rows.ts exports: the first by name.
        expect(generated).to.include(
          '  readonly "events": GeneratedTable<Alias>;\n',
        );
        expect(generated).to.include('import type { Alias } from "./rows";\n');
      },
    );
  });

  it("merges row types declared apart with the same metadata, typed by the first by file, then name", function () {
    const a = `${IMPORTS}
import { EventRow } from "./rows";
export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    const b = `${IMPORTS}
export interface Twin { id: string }
export const twin = new OlapTable<Twin>("events", {}, models.events);
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(),
        "app/rows.ts": ROWS,
        "app/a.ts": a,
        "app/b.ts": b,
      },
      (root) => {
        const result = generateModels({ projectRoot: root, check: false });
        expect(result.status).to.equal("written");
        const generated = fs.readFileSync(result.path, "utf8");
        expect(generated.match(/^ {2}"events": \{$/gm)).to.have.length(1);
        // a.ts's resource comes first, but app/b.ts sorts before app/rows.ts.
        expect(generated).to.include(
          '  readonly "events": GeneratedTable<Twin>;\n',
        );
        expect(generated).to.include('import type { Twin } from "./b";\n');
        expect(generated).not.to.include("EventRow");
      },
    );
  });

  it("merges row types declared apart, preferring one it can import", function () {
    const a = `${IMPORTS}
interface Hidden { id: string }
export const events = new OlapTable<Hidden>("events", {}, models.events);
`;
    const b = `${IMPORTS}
import { EventRow } from "./rows";
export const again = new OlapTable<EventRow>("events", {}, models.events);
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(),
        "app/rows.ts": ROWS,
        "app/a.ts": a,
        "app/b.ts": b,
      },
      (root) => {
        const result = generateModels({ projectRoot: root, check: false });
        const generated = fs.readFileSync(result.path, "utf8");
        expect(generated).to.include(
          '  readonly "events": GeneratedTable<EventRow>;\n',
        );
        expect(generated).not.to.include("not type-checked");
      },
    );
  });

  it("fails on the same key with different row types, naming both files", function () {
    const a = `${IMPORTS}
import { EventRow } from "./rows";
export const events = new OlapTable<EventRow>("events", {}, models.events);
`;
    const b = `${IMPORTS}
import { OtherRow } from "./rows";

export const events = new OlapTable<OtherRow>("events", {}, models.events);
`;
    withTempDir(
      {
        "tsconfig.json": tsconfig(),
        "app/rows.ts": ROWS,
        "app/a.ts": a,
        "app/b.ts": b,
      },
      (root) => {
        const error = generatorError(() =>
          generateModels({ projectRoot: root, check: false }),
        );
        expect(error.message).to.include(`app/a.ts:${lineOf(a, "new ")}`);
        expect(error.message).to.include(`app/b.ts:${lineOf(b, "new ")}`);
        expect(error.location).to.deep.equal({
          file: "app/b.ts",
          line: lineOf(b, "new "),
        });
      },
    );
  });
});

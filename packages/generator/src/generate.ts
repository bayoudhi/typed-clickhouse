import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { detectModuleSystem } from "@typed-clickhouse/lib/compiler-config";
import type { Column } from "@typed-clickhouse/lib/dataModels/dataModelTypes";
import type {
  ExpressionSource,
  ValidationNode,
} from "@typed-clickhouse/lib/validation/ir";
import {
  isExportDeclaration,
  isExternalModuleReference,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isStringLiteral,
  type SourceFile,
} from "typescript/ast";
import type { Checker, Diagnostic } from "typescript/sync";
import { readRowColumns } from "./columns/typeConvert";
import {
  IndexType,
  NullType,
  UnknownType,
  UnresolvedType,
  UnsupportedEnum,
  UnsupportedFeature,
} from "./columns/unsupportedType";
import { findResources, type DiscoveredResource } from "./discover";
import {
  checkExpressions,
  emitGeneratedFile,
  GENERATED_FILE_NAME,
  generatedFilePath,
  UnsafeExpression,
  type GeneratedEntry,
} from "./emit";
import {
  GeneratorError,
  type GeneratorWarning,
  type SourceLocation,
} from "./errors";
import { openProject, type GeneratorProject } from "./project";
import { toValidationNode } from "./validation/toValidationNode";

export type GenerateResult = {
  /**
   * `written`: the file changed and was written. `unchanged`: it already
   * held what the project generates. `stale`: it does not, and `check` was
   * set, so nothing was written.
   */
  readonly status: "written" | "unchanged" | "stale";
  /** The generated file's absolute path. */
  readonly path: string;
  /**
   * What the user should know and nothing stops: whatever the status, and
   * the file is the same with or without them.
   */
  readonly warnings: readonly GeneratorWarning[];
};

/** Where the docs explain a column order that may differ from 0.3's. */
const COLUMN_ORDER_DOCS =
  "https://github.com/bayoudhi/typed-clickhouse/blob/main/MIGRATION.md#column-order";

/**
 * The diagnostics for a name or module the compiler could not find. In a
 * file that declares a row type they fail generate: TypeScript reads an
 * unresolved name as `any` or, as a `Record` key, as `string`, so the walk
 * alone would let `Record<Gone, number>` through as a string-keyed record.
 */
const MISSING_DECLARATION_CODES: ReadonlySet<number> = new Set([
  2304, // Cannot find name '{0}'.
  2305, // Module '{0}' has no exported member '{1}'.
  2306, // File '{0}' is not a module.
  2307, // Cannot find module '{0}' or its corresponding type declarations.
  2503, // Cannot find namespace '{0}'.
  2552, // Cannot find name '{0}'. Did you mean '{1}'?
  2580, // Cannot find name '{0}'. Do you need to install type definitions for node? …
  2581, // … for jQuery? …
  2582, // … for a test runner? …
  2583, // Cannot find name '{0}'. Do you need to change your target library? …
  2584, // … to include 'dom'.
  2591, // Cannot find name '{0}'. Do you need to install type definitions for node? … types field …
  2592, // … for jQuery? … types field …
  2593, // … for a test runner? … types field …
  2614, // Module '{0}' has no exported member '{1}'. Did you mean to use 'import {1} from {0}' instead?
  2694, // Namespace '{0}' has no exported member '{1}'.
  2724, // '{0}' has no exported member named '{1}'. Did you mean '{2}'?
  2792, // Cannot find module '{0}'. Did you mean to set the 'moduleResolution' option to 'nodenext', …
  2833, // Cannot find namespace '{0}'. Did you mean '{1}'?
  7016, // Could not find a declaration file for module '{0}'. '{1}' implicitly has an 'any' type.
]);

/**
 * Generates `<source dir>/tch.generated.ts` for the project whose
 * tsconfig.json is in `projectRoot`, and writes it unless it is already up to
 * date. With `check`, it never writes: a file that differs, or is missing, is
 * `stale`.
 *
 * Fails with a {@link GeneratorError} carrying the file and line, and
 * writes nothing:
 * - when an import of `@typed-clickhouse/core` does not resolve, a resource's
 *   key is not a literal, or a resource passes another key's entry (see
 *   {@link findResources});
 * - when a file declaring a resource or a row type names something the
 *   compiler cannot find, except on its import of the generated file, which
 *   is missing on the first run and may be damaged on a later one (other type
 *   errors are ignored: the first run has them, since the models already pass
 *   `models.x`);
 * - when a row type has no columns or validation tree, at the resource;
 * - when two resources share a key but generate different columns or
 *   validation.
 *
 * Warns, without failing, on a resource whose primary key (two `Key` columns
 * or more), or a Nested or named-tuple column, takes its column order from a
 * mapped type over a union of keys: typed-clickhouse 0.3 may have ordered it
 * otherwise, and ClickHouse compares those by position.
 */
export function generateModels(options: {
  projectRoot: string;
  check: boolean;
}): GenerateResult {
  const root = path.resolve(options.projectRoot);
  const generated = generatedFilePath(root);
  const project = openProject(root);
  let content: string;
  let warnings: readonly GeneratorWarning[];
  try {
    const resources = findResources(project);
    failOnMissingDeclarations(project, resources, generated);
    const built = buildEntries(project, resources);
    warnings = built.warnings;
    content = emitGeneratedFile(built.entries, {
      generatedFilePath: generated,
      esm: detectModuleSystem(root) === "esm",
    });
  } finally {
    project.dispose();
  }

  const existing =
    fs.existsSync(generated) ? fs.readFileSync(generated, "utf8") : undefined;
  if (existing === content) {
    return { status: "unchanged", path: generated, warnings };
  }
  if (options.check) return { status: "stale", path: generated, warnings };
  fs.mkdirSync(path.dirname(generated), { recursive: true });
  fs.writeFileSync(generated, content, "utf8");
  return { status: "written", path: generated, warnings };
}

function failOnMissingDeclarations(
  project: GeneratorProject,
  resources: readonly DiscoveredResource[],
  generated: string,
): void {
  const files = new Set<string>();
  for (const resource of resources) {
    files.add(path.resolve(project.root, resource.location.file));
    for (const file of declaringFiles(resource, project)) files.add(file);
  }
  const checked = [...files]
    .filter((file) => !file.split(path.sep).includes("node_modules"))
    .sort(compare);
  if (checked.length === 0) return;

  const missing = project.program
    .getSemanticDiagnostics(checked)
    .filter(
      (d) =>
        d.fileName !== undefined &&
        MISSING_DECLARATION_CODES.has(d.code) &&
        !importsGeneratedFile(project, d, generated),
    )
    .map((d) => ({ diagnostic: d, at: diagnosticLocation(project, d) }))
    .sort(
      (a, b) =>
        compare(a.at.file, b.at.file) || a.diagnostic.pos - b.diagnostic.pos,
    );
  if (missing.length > 0) {
    throw new GeneratorError(missing[0].diagnostic.text, missing[0].at);
  }
}

/** The files declaring the row type: its symbol's, and its alias's. */
function declaringFiles(
  resource: DiscoveredResource,
  project: GeneratorProject,
): string[] {
  const files: string[] = [];
  for (const symbol of [
    resource.rowType.getSymbol(),
    resource.rowType.getAliasSymbol(),
  ]) {
    for (const declaration of symbol?.declarations ?? []) {
      const node = declaration.resolve();
      if (node !== undefined)
        files.push(path.resolve(node.getSourceFile().fileName));
    }
  }
  return files;
}

/** Whether `diagnostic` is on an import of the generated file. */
function importsGeneratedFile(
  project: GeneratorProject,
  diagnostic: Diagnostic,
  generated: string,
): boolean {
  const sourceFile =
    diagnostic.fileName === undefined ?
      undefined
    : project.program.getSourceFile(diagnostic.fileName);
  if (sourceFile === undefined) return false;
  const specifier = moduleSpecifierAt(sourceFile, diagnostic.pos);
  if (specifier === undefined) return false;
  const withoutExtension = specifier.replace(/\.[cm]?[jt]s$/, "");
  const generatedWithoutExtension = generated.slice(0, -".ts".length);
  if (isRelativeSpecifier(withoutExtension)) {
    return (
      path.resolve(path.dirname(sourceFile.fileName), withoutExtension) ===
      generatedWithoutExtension
    );
  }
  // A paths alias (`@app/tch.generated`): the generated file by its name.
  return (
    path.posix.basename(withoutExtension) ===
    GENERATED_FILE_NAME.slice(0, -".ts".length)
  );
}

/** Whether a module specifier is a path relative to its file. */
const isRelativeSpecifier = (specifier: string): boolean =>
  specifier === "." ||
  specifier === ".." ||
  specifier.startsWith("./") ||
  specifier.startsWith("../");

/** The module specifier of the import or export at `position`, if any. */
function moduleSpecifierAt(
  sourceFile: SourceFile,
  position: number,
): string | undefined {
  for (const statement of sourceFile.statements) {
    if (position < statement.pos || position >= statement.end) continue;
    const specifier =
      isImportDeclaration(statement) || isExportDeclaration(statement) ?
        statement.moduleSpecifier
      : (
        isImportEqualsDeclaration(statement) &&
        isExternalModuleReference(statement.moduleReference)
      ) ?
        statement.moduleReference.expression
      : undefined;
    return specifier !== undefined && isStringLiteral(specifier) ?
        specifier.text
      : undefined;
  }
  return undefined;
}

function diagnosticLocation(
  project: GeneratorProject,
  diagnostic: Diagnostic,
): SourceLocation {
  // Filtered on fileName before this is called.
  const fileName = diagnostic.fileName!;
  let line = diagnostic.startPosition?.line;
  if (line === undefined) {
    const sourceFile = project.program.getSourceFile(fileName);
    line =
      sourceFile === undefined ? 0 : (
        sourceFile.getLineAndCharacterOfPosition(diagnostic.pos).line
      );
  }
  return {
    file: path.relative(project.root, fileName).split(path.sep).join("/"),
    line: line + 1,
  };
}

/**
 * One entry per key: each resource's columns and, for a table, its
 * validation tree. Resources sharing a key must generate the same columns and
 * validation tree; they then share one entry, typed with the first of their
 * importable row types by file (relative to the project root), then name.
 * Different columns or validation for one key fail, naming both resources.
 * Each key gets at most one {@link columnOrderWarning}, at its first resource.
 */
function buildEntries(
  project: GeneratorProject,
  resources: readonly DiscoveredResource[],
): { entries: GeneratedEntry[]; warnings: GeneratorWarning[] } {
  const built = new Map<
    string,
    {
      columns: readonly Column[];
      validation: ValidationNode<ExpressionSource> | undefined;
    }
  >();
  const keyUnionOrders = new Map<string, readonly string[]>();
  const warnings: GeneratorWarning[] = [];
  const byKey = new Map<
    string,
    {
      entry: Omit<GeneratedEntry, "rowTypeImport">;
      location: SourceLocation;
      rowTypeImports: RowTypeImport[];
    }
  >();
  for (const resource of resources) {
    const { checker } = project;
    const at = resource.location;
    const cacheKey = `${resource.kind}:${resource.rowType.id}`;
    let metadata = built.get(cacheKey);
    if (metadata === undefined) {
      // OlapTable's and MaterializedView's rows are both fixed ClickHouse
      // schemas, so neither allows an index signature (as the plugin did).
      const read = located(at, checker, () =>
        readRowColumns(resource.rowType, checker, {
          allowIndexSignatures: false,
        }),
      );
      keyUnionOrders.set(cacheKey, read.keyUnionOrders);
      metadata = {
        columns: read.columns,
        validation:
          resource.kind === "table" ?
            located(at, checker, () => {
              const node = toValidationNode(resource.rowType, checker, at);
              checkExpressions(node);
              return node;
            })
          : undefined,
      };
      built.set(cacheKey, metadata);
    }
    const entry = { kind: resource.kind, key: resource.key, ...metadata };
    const rowTypeImports =
      resource.rowTypeImport === undefined ? [] : [resource.rowTypeImport];

    const earlier = byKey.get(entry.key);
    if (earlier === undefined) {
      byKey.set(entry.key, { entry, location: at, rowTypeImports });
      const message = columnOrderWarning(
        entry.key,
        metadata.columns,
        keyUnionOrders.get(cacheKey) ?? [],
      );
      if (message !== undefined) warnings.push({ message, location: at });
    } else if (isDeepStrictEqual(earlier.entry, entry)) {
      earlier.rowTypeImports.push(...rowTypeImports);
    } else {
      throw new GeneratorError(
        duplicateMessage(earlier.entry, earlier.location, entry, at),
        at,
      );
    }
  }
  const entries = [...byKey.values()].map(({ entry, rowTypeImports }) => ({
    ...entry,
    rowTypeImport: firstRowTypeImport(rowTypeImports, project.root),
  }));
  return { entries, warnings };
}

/**
 * The warning for `models[key]` when its column order may differ from
 * typed-clickhouse 0.3's where ClickHouse depends on it, else `undefined`.
 *
 * `keyUnionOrders` are the paths whose order comes from a mapped type over a
 * union of keys (see `readRowColumns`): `""` for the row's own columns, which
 * matter when two `Key` columns or more make the primary key (and the ORDER
 * BY when none is given), and the paths of Nested and named-tuple columns,
 * whose fields ClickHouse compares by position.
 */
function columnOrderWarning(
  key: string,
  columns: readonly Column[],
  keyUnionOrders: readonly string[],
): string | undefined {
  const primaryKey =
    keyUnionOrders.includes("") &&
    columns.filter((c) => c.primary_key).length >= 2;
  const fields = keyUnionOrders
    .filter((p) => p !== "")
    .map((p) => `the fields of ${p}`);
  const subjects = [
    ...(primaryKey ? ["its Key columns (its primary key)"] : []),
    ...fields,
  ];
  if (subjects.length === 0) return undefined;
  const subject =
    subjects.length === 1 ?
      subjects[0]
    : `${subjects.slice(0, -1).join(", ")} and ${subjects[subjects.length - 1]}`;
  const consequence =
    primaryKey ? "drop and recreate the table" : "modify those columns";
  return `models[${JSON.stringify(key)}]: the order of ${subject} comes from Pick, Omit or another mapped type over a list of keys, and may differ from typed-clickhouse 0.3's: the first plan on 0.4 can ${consequence}. Before the first migrate, see ${COLUMN_ORDER_DOCS}`;
}

type RowTypeImport = NonNullable<GeneratedEntry["rowTypeImport"]>;

/**
 * The first of `candidates` by file, relative to `root` (so the choice does
 * not depend on where the project is checked out), then by name.
 */
function firstRowTypeImport(
  candidates: readonly RowTypeImport[],
  root: string,
): RowTypeImport | undefined {
  const file = (candidate: RowTypeImport): string =>
    path.relative(root, candidate.file).split(path.sep).join("/");
  return [...candidates].sort(
    (a, b) => compare(file(a), file(b)) || compare(a.name, b.name),
  )[0];
}

function duplicateMessage(
  first: Omit<GeneratedEntry, "rowTypeImport">,
  firstAt: SourceLocation,
  second: Omit<GeneratedEntry, "rowTypeImport">,
  secondAt: SourceLocation,
): string {
  const key = `models[${JSON.stringify(first.key)}]`;
  const where = (at: SourceLocation) => `${at.file}:${at.line}`;
  if (first.kind !== second.kind) {
    return `${key} would hold both a table (${where(first.kind === "table" ? firstAt : secondAt)}) and a view (${where(first.kind === "view" ? firstAt : secondAt)}). Give one of them another name.`;
  }
  return `${key} is declared at ${where(firstAt)} and at ${where(secondAt)} with different row types (their columns or validation differ). Declare it once, or give one of them another name${first.kind === "table" ? " or version" : ""}.`;
}

/**
 * `fn`'s result. The column reader's errors, which say what is wrong but not
 * where, and any {@link GeneratorError} without a location, become a
 * GeneratorError at `at`, with the same message.
 */
function located<T>(at: SourceLocation, checker: Checker, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof GeneratorError) {
      if (e.location !== undefined) throw e;
      throw new GeneratorError(e.message, at);
    }
    if (e instanceof UnsafeExpression) {
      throw new GeneratorError(e.message, at);
    }
    const message = columnErrorMessage(e, checker);
    if (message !== undefined) throw new GeneratorError(message, at);
    throw e;
  }
}

/** The message of one of the column reader's errors; most carry none. */
function columnErrorMessage(e: unknown, checker: Checker): string | undefined {
  if (e instanceof IndexType || e instanceof UnresolvedType) return e.message;
  if (e instanceof UnknownType) {
    return (
      e.message ||
      `Field '${e.fieldName}' in ${e.typeName} has type ${checker.typeToString(e.t)}, which has no ClickHouse column type.`
    );
  }
  if (e instanceof NullType) {
    return (
      e.message ||
      `Field '${e.fieldName}' in ${e.typeName} has type null, which has no ClickHouse column type.`
    );
  }
  if (e instanceof UnsupportedEnum) {
    return (
      e.message ||
      `Enum ${e.enumName} must have only integer members or only string members.`
    );
  }
  if (e instanceof UnsupportedFeature) return e.message || e.featureName;
  return undefined;
}

const compare = (a: string, b: string): number =>
  a < b ? -1
  : a > b ? 1
  : 0;

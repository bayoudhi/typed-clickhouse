import * as fs from "node:fs";
import * as path from "node:path";
import {
  isComputedPropertyName,
  isElementAccessExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSourceFile,
  isSpreadAssignment,
  isStringLiteral,
  isTypeReferenceNode,
  type Expression,
  type NewExpression,
  type Node,
  type PropertyName,
  type SourceFile,
  type StringLiteral,
  type TypeNode,
} from "typescript/ast";
import {
  SymbolFlags,
  TypeFlags,
  TypeFormatFlags,
  type Checker,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/sync";
import { generatedFilePath } from "./emit";
import { GeneratorError, type SourceLocation } from "./errors";
import type { GeneratorProject } from "./project";

/** One `new OlapTable<Row>(…)` or `new MaterializedView<Row>(…)`. */
export interface DiscoveredResource {
  readonly kind: "table" | "view";
  /** The registry key: the table's name (and version), or the view's name. */
  readonly key: string;
  readonly rowType: Type;
  /**
   * The row type's export: its name in the declaring module, and that
   * module's absolute path. `undefined` when the type argument is not a named,
   * exported declaration.
   */
  readonly rowTypeImport: { name: string; file: string } | undefined;
  /** Where the `new` expression starts. */
  readonly location: SourceLocation;
  /**
   * The key of the generated entry the call already passes, `models.x` or
   * `models["x"]`, if it passes one in that form.
   */
  readonly passedKey: string | undefined;
}

/** The classes whose construction is a resource, by the kind of resource. */
const RESOURCE_CLASSES: Readonly<Record<string, "table" | "view">> = {
  OlapTable: "table",
  MaterializedView: "view",
};

const CLASS_NAMES = { table: "OlapTable", view: "MaterializedView" } as const;

/**
 * Every `new OlapTable<Row>(…)` and `new MaterializedView<Row>(…)` in the
 * project's files, in file order (by path) and then source order.
 *
 * A resource is a `new` expression with exactly one type argument whose
 * class, followed through import aliases, is `OlapTable` or
 * `MaterializedView` declared by typed-clickhouse. It is found through the
 * symbol, not the resolved signature, so a call that does not type-check yet
 * (the first run passes `models.x`, which does not exist) is still found.
 * Files in `node_modules`, declaration files and the generated file are
 * skipped, and so are typed-clickhouse's own files: the library compiled from
 * source (a `paths` entry mapping the package to it) holds
 * `new OlapTable<T>(…)` calls of its own, which are not the project's
 * resources. Which files are the library's is decided by where
 * `@typed-clickhouse/core` resolves in this program (see {@link libraryRoots}),
 * never by what a path is called. Known limit: only a file that imports
 * `@typed-clickhouse/core` directly establishes that location, so a wrapper
 * package that re-exports `OlapTable` is not recognised.
 *
 * Keys come from literal types: an `OlapTable`'s name argument, with the
 * config's `version` appended (`events_1.0`) when it is a non-empty string
 * literal; a `MaterializedView`'s `materializedViewName`. A key that is not a
 * literal, or a `models.x` argument naming another key, fails with a
 * {@link GeneratorError} at the `new` expression.
 *
 * An import of `@typed-clickhouse/core` that does not resolve (the package is
 * not installed, or a tsconfig `paths` entry points nowhere) fails at that
 * import: no class would resolve to the library's, so every resource would
 * go unseen and the generated file would be emptied.
 */
export function findResources(project: GeneratorProject): DiscoveredResource[] {
  const generated = generatedFilePath(project.root);
  const sources = project.program
    .getSourceFileNames()
    .filter((file) => isScanned(file) && path.resolve(file) !== generated);
  const roots = libraryRoots(sources, project);
  const files = sources
    .filter((file) => !isUnder(file, roots))
    .map((file) => ({ file, relative: posixRelative(project.root, file) }))
    .sort((a, b) => compare(a.relative, b.relative));

  const resources: DiscoveredResource[] = [];
  for (const { file } of files) {
    const sourceFile = project.program.getSourceFile(file);
    if (sourceFile === undefined) continue;
    const candidates: NewExpression[] = [];
    const visit = (node: Node): void => {
      if (isNewExpression(node) && node.typeArguments?.length === 1) {
        candidates.push(node);
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    for (const node of candidates) {
      const kind = resourceKind(node, project.checker, roots);
      if (kind !== undefined) resources.push(discover(node, kind, project));
    }
  }
  return resources;
}

const LIBRARY_MODULE = "@typed-clickhouse/core";

/** The `"@typed-clickhouse/core"` specifiers a file imports or re-exports. */
function librarySpecifiers(sourceFile: SourceFile): StringLiteral[] {
  const specifiers: StringLiteral[] = [];
  for (const statement of sourceFile.statements) {
    const specifier =
      isImportDeclaration(statement) || isExportDeclaration(statement) ?
        statement.moduleSpecifier
      : (
        isImportEqualsDeclaration(statement) &&
        isExternalModuleReference(statement.moduleReference)
      ) ?
        statement.moduleReference.expression
      : undefined;
    if (
      specifier !== undefined &&
      isStringLiteral(specifier) &&
      specifier.text === LIBRARY_MODULE
    ) {
      specifiers.push(specifier);
    }
  }
  return specifiers;
}

/**
 * The directories that hold typed-clickhouse in this program: the package
 * root of every file an import of `@typed-clickhouse/core` resolves to.
 * Installed, that is `node_modules/@typed-clickhouse/core`; with a tsconfig
 * `paths` entry into the repo's source, it is `packages/lib`.
 *
 * An import that does not resolve (the package is not installed, or a
 * `paths` entry points nowhere) fails at that import: no class would resolve
 * to the library's, so every resource would go unseen and the generated file
 * would be emptied.
 */
function libraryRoots(
  files: readonly string[],
  project: GeneratorProject,
): string[] {
  const roots = new Set<string>();
  for (const file of files) {
    const sourceFile = project.program.getSourceFile(file);
    if (sourceFile === undefined) continue;
    for (const specifier of librarySpecifiers(sourceFile)) {
      // A resolved module specifier has the module's symbol.
      const module = project.checker.getSymbolAtLocation(specifier);
      if (module === undefined) {
        throw new GeneratorError(
          `Cannot find module "${LIBRARY_MODULE}" or its type declarations, so no OlapTable or MaterializedView can be found. Install it, or fix the tsconfig "paths" entry that maps it.`,
          project.locate(specifier),
        );
      }
      for (const declaration of module.declarations) {
        // Only the module's own file says where the library is. A
        // `declare module "@typed-clickhouse/core" { … }` augmentation merges
        // into the same symbol but sits in a user file.
        const node = declaration.resolve();
        if (node !== undefined && isSourceFile(node)) {
          roots.add(packageRoot(node.fileName, project.root));
        }
      }
    }
  }
  return [...roots];
}

/**
 * The directory of the nearest package.json above `file`, by real path. A
 * package.json at or above the project's own directory is the project's, not
 * the library's (a `paths` entry into a directory with no package.json of its
 * own): the library is then the directory the file sits in.
 */
function packageRoot(file: string, projectRoot: string): string {
  const real = realPath(file);
  const project = realPath(projectRoot);
  for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      return isInside(project, dir) ? path.dirname(real) : dir;
    }
    if (path.dirname(dir) === dir) return path.dirname(real);
  }
}

/** Is `file`, by real path, inside one of the library `roots`? */
function isUnder(file: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false;
  const real = realPath(file);
  return roots.some((root) => isInside(real, root));
}

/** Is `file` the directory `dir` or something inside it? */
const isInside = (file: string, dir: string): boolean =>
  file === dir ||
  file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

const realPath = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

/** The project's own TypeScript sources: no declaration files, no packages. */
function isScanned(file: string): boolean {
  const posix = file.split(path.sep).join("/");
  return (
    /\.[cm]?tsx?$/.test(posix) &&
    !/\.d\.([^/]+\.)?[cm]?ts$/.test(posix) &&
    !posix.split("/").includes("node_modules")
  );
}

function resourceKind(
  node: NewExpression,
  checker: Checker,
  roots: readonly string[],
): "table" | "view" | undefined {
  let symbol = checker.getSymbolAtLocation(node.expression);
  if (symbol === undefined) return undefined;
  if (symbol.flags & SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol);
  }
  if (!Object.hasOwn(RESOURCE_CLASSES, symbol.name)) return undefined;
  const declaredByLibrary = symbol.declarations.some((declaration) => {
    const file = declaration.resolve()?.getSourceFile().fileName;
    return file !== undefined && isUnder(file, roots);
  });
  return declaredByLibrary ? RESOURCE_CLASSES[symbol.name] : undefined;
}

function discover(
  node: NewExpression,
  kind: "table" | "view",
  project: GeneratorProject,
): DiscoveredResource {
  const { checker } = project;
  const location = project.locate(node);
  const args = node.arguments ?? [];
  const key =
    kind === "table" ?
      tableKey(args[0], args[1], checker, location)
    : viewKey(args[0], checker, location);
  const metadata = args[kind === "table" ? 2 : 1];
  const passedKey = metadata === undefined ? undefined : modelsKey(metadata);
  if (passedKey !== undefined && passedKey !== key) {
    throw new GeneratorError(
      `${CLASS_NAMES[kind]} ${JSON.stringify(key)} was given models[${JSON.stringify(passedKey)}]. Pass models[${JSON.stringify(key)}].`,
      location,
    );
  }
  // Checked above: findResources only takes calls with one type argument.
  const typeArgument = node.typeArguments![0];
  return {
    kind,
    key,
    rowType: checker.getTypeAtLocation(typeArgument),
    rowTypeImport: rowTypeImport(typeArgument, checker),
    location,
    passedKey,
  };
}

function tableKey(
  name: Expression | undefined,
  config: Expression | undefined,
  checker: Checker,
  at: SourceLocation,
): string {
  if (name === undefined) {
    throw new GeneratorError("This OlapTable has no name argument.", at);
  }
  const nameType = checker.getTypeAtLocation(name);
  if (!nameType.isStringLiteralType()) {
    throw new GeneratorError(
      `The name of this OlapTable is not a string literal type: it is ${typeText(nameType, checker)}. Pass a string literal, or a const holding one.`,
      at,
    );
  }
  const versionType =
    config === undefined ? undefined : propertyType(config, "version", checker);
  // Unversioned, as the constructor sees it: no version, undefined or "".
  if (versionType === undefined || versionType.flags & TypeFlags.Undefined) {
    return nameType.value;
  }
  if (!versionType.isStringLiteralType()) {
    throw new GeneratorError(
      `The version of OlapTable ${JSON.stringify(nameType.value)} is not a string literal type: it is ${typeText(versionType, checker)}. Write it as a string literal in the config, or declare a shared config without a type annotation: \`as const satisfies OlapConfig<Row>\` keeps both the literal and the check (an annotation, or \`satisfies\` alone, widens the version to string).`,
      at,
    );
  }
  return versionType.value === "" ?
      nameType.value
    : `${nameType.value}_${versionType.value}`;
}

function viewKey(
  options: Expression | undefined,
  checker: Checker,
  at: SourceLocation,
): string {
  const nameType =
    options === undefined ? undefined : (
      propertyType(options, "materializedViewName", checker)
    );
  if (nameType === undefined) {
    throw new GeneratorError(
      "This MaterializedView has no materializedViewName.",
      at,
    );
  }
  if (!nameType.isStringLiteralType()) {
    throw new GeneratorError(
      `The materializedViewName of this MaterializedView is not a string literal type: it is ${typeText(nameType, checker)}. Write it as a string literal, or a const holding one.`,
      at,
    );
  }
  return nameType.value;
}

/**
 * The type of property `name` of the object `expression` evaluates to, or
 * `undefined` when it has no such property.
 *
 * An object literal written in the call is read property by property (the
 * last one wins, spreads included): the checker widens `{ version: "1.0" }`
 * to `{ version: string }` there, but the value cannot change before the
 * constructor reads it. Any other expression is read through its type, so a
 * shared config keeps its literal only when it is declared `as const` with no
 * type annotation (`as const satisfies OlapConfig<Row>` keeps it typed).
 */
function propertyType(
  expression: Expression,
  name: string,
  checker: Checker,
): Type | undefined {
  let inner = expression;
  while (isParenthesizedExpression(inner) || isSatisfiesExpression(inner)) {
    inner = inner.expression;
  }
  if (
    isObjectLiteralExpression(inner) &&
    inner.properties.every(
      (p) => isSpreadAssignment(p) || propertyNameText(p.name) !== undefined,
    )
  ) {
    for (let i = inner.properties.length - 1; i >= 0; i--) {
      const property = inner.properties[i];
      if (isSpreadAssignment(property)) {
        const spread = propertyType(property.expression, name, checker);
        if (spread !== undefined) return spread;
        continue;
      }
      if (propertyNameText(property.name) !== name) continue;
      if (isPropertyAssignment(property)) {
        return checker.getTypeAtLocation(property.initializer);
      }
      if (isShorthandPropertyAssignment(property)) {
        const value = checker.getShorthandAssignmentValueSymbol(property);
        return value === undefined ?
            checker.getTypeAtLocation(property.name)
          : checker.getTypeOfSymbol(value);
      }
      // A method or an accessor: never a literal.
      return checker.getTypeAtLocation(property);
    }
    return undefined;
  }
  const symbol = checker.getPropertyOfType(
    checker.getTypeAtLocation(inner),
    name,
  );
  return symbol === undefined ? undefined : checker.getTypeOfSymbol(symbol);
}

/** A property's name as text, when it is written as a literal. */
function propertyNameText(name: PropertyName | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (
    isIdentifier(name) ||
    isStringLiteral(name) ||
    isNoSubstitutionTemplateLiteral(name) ||
    isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (
    isComputedPropertyName(name) &&
    (isStringLiteral(name.expression) ||
      isNoSubstitutionTemplateLiteral(name.expression))
  ) {
    return name.expression.text;
  }
  return undefined;
}

/** `x` for an argument written `models.x` or `models["x"]`. */
function modelsKey(expression: Expression): string | undefined {
  let inner = expression;
  while (isParenthesizedExpression(inner)) inner = inner.expression;
  const isModels = (e: Expression): boolean =>
    isIdentifier(e) && e.text === "models";
  if (
    isPropertyAccessExpression(inner) &&
    isModels(inner.expression) &&
    isIdentifier(inner.name)
  ) {
    return inner.name.text;
  }
  if (
    isElementAccessExpression(inner) &&
    isModels(inner.expression) &&
    (isStringLiteral(inner.argumentExpression) ||
      isNoSubstitutionTemplateLiteral(inner.argumentExpression))
  ) {
    return inner.argumentExpression.text;
  }
  return undefined;
}

/**
 * The export the generated file can import the row type by: set only when
 * the type argument names a declaration (`Row`, `ns.Row`, without type
 * arguments) that its module exports, outside `node_modules`. A renamed
 * export (`export { Row as EventRow }`) is imported by its exported name.
 */
function rowTypeImport(
  typeArgument: TypeNode,
  checker: Checker,
): { name: string; file: string } | undefined {
  if (
    !isTypeReferenceNode(typeArgument) ||
    (typeArgument.typeArguments?.length ?? 0) > 0
  ) {
    return undefined;
  }
  let symbol = checker.getSymbolAtLocation(typeArgument.typeName);
  if (symbol === undefined) return undefined;
  if (symbol.flags & SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol);
  }
  if (checker.isUnknownSymbol(symbol)) return undefined;
  const declaration = symbol.declarations[0]?.resolve();
  if (declaration === undefined) return undefined;
  const file = declaration.getSourceFile().fileName;
  if (file.split(path.sep).join("/").split("/").includes("node_modules")) {
    return undefined;
  }
  const module = checker.getSymbolOfSourceFile(file);
  if (module === undefined) return undefined;

  const target = exportSymbol(symbol, checker);
  const names = checker
    .getExportsOfModule(module)
    .filter(
      (exported) =>
        exportSymbol(
          exported.flags & SymbolFlags.Alias ?
            checker.getAliasedSymbol(exported)
          : exported,
          checker,
        ).id === target.id,
    )
    .map((exported) => exported.name)
    .filter((name) => name !== "default")
    .sort(compare);
  if (names.length === 0) return undefined;
  return {
    name: names.includes(symbol.name) ? symbol.name : names[0],
    file: path.resolve(file),
  };
}

/** A declaration's export symbol: a local `export interface` has two. */
const exportSymbol = (symbol: TsSymbol, checker: Checker): TsSymbol =>
  checker.getExportSymbolOfSymbol(symbol);

const typeText = (type: Type, checker: Checker): string =>
  checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation);

const posixRelative = (root: string, file: string): string =>
  path.relative(root, file).split(path.sep).join("/");

const compare = (a: string, b: string): number =>
  a < b ? -1
  : a > b ? 1
  : 0;

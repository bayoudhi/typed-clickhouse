import {
  ObjectFlags,
  type Checker,
  type Program,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/sync";

// A mapped type (Pick, Omit, Partial, `{ [K in ...]: ... }`) lists its
// properties in an order TypeScript chooses and has changed between releases:
// 5.9 used the order its key literal types happened to be created in. So the
// generator orders a mapped type's columns itself, by where each property is
// declared: the declaring file's place in the program, then the declaration's
// position in that file. A property with no declaration (keys from a string
// literal union) leaves TypeScript's order in place. Other types keep
// TypeScript's order, which matches lib's.

// toColumns receives a checker, not its program, so openProject records the
// program here and the file order is read from it the first time it is needed.
const programs = new WeakMap<Checker, Program>();
const fileOrders = new WeakMap<Checker, ReadonlyMap<string, number>>();

export const rememberProgram = (checker: Checker, program: Program): void => {
  programs.set(checker, program);
};

const fileOrder = (checker: Checker): ReadonlyMap<string, number> => {
  let order = fileOrders.get(checker);
  if (order === undefined) {
    const program = programs.get(checker);
    if (program === undefined) {
      throw new Error(
        "toColumns needs the checker of a project opened with openProject.",
      );
    }
    order = new Map(program.getSourceFileNames().map((name, i) => [name, i]));
    fileOrders.set(checker, order);
  }
  return order;
};

/** `t`'s properties, in the order its columns are generated. */
export const propertiesInColumnOrder = (
  t: Type,
  checker: Checker,
): readonly TsSymbol[] => {
  const properties = checker.getPropertiesOfType(t);
  if (!t.isObjectType() || !(t.objectFlags & ObjectFlags.Mapped)) {
    return properties;
  }
  return inDeclarationOrder(properties, checker) ?? properties;
};

/**
 * `properties` sorted by where they are declared, or `undefined` when one of
 * them has no declaration.
 */
export const inDeclarationOrder = (
  properties: readonly TsSymbol[],
  checker: Checker,
): readonly TsSymbol[] | undefined => {
  const order = fileOrder(checker);
  const keyed: { property: TsSymbol; file: number; start: number }[] = [];
  for (const property of properties) {
    const declaration = property.declarations[0]?.resolve();
    const file = declaration && order.get(declaration.getSourceFile().fileName);
    if (declaration === undefined || file === undefined) {
      return undefined;
    }
    keyed.push({ property, file, start: declaration.getStart() });
  }
  return keyed
    .sort((a, b) => a.file - b.file || a.start - b.start)
    .map((k) => k.property);
};

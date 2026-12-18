import {
  ObjectFlags,
  TypeFlags,
  type Checker,
  type IndexedAccessType,
  type IndexType,
  type MappedType,
  type Symbol as TsSymbol,
  type Type,
} from "typescript/sync";

// A mapped type (Partial, Required, Readonly, Pick, Omit, Record,
// `{ [K in ...]: ... }`) lists its properties in an order the checker derives.
// TypeScript 5.9, which lib used:
// - for a homomorphic mapped type (`{ [P in keyof S]: ... }`: Partial,
//   Required, Readonly), listed them in S's own property order;
// - for one over a union of keys (Pick, Omit, Record), in the order the key
//   literal types happened to be created, which is effectively arbitrary.
// TypeScript 7.1 has its own order, and it differs from 5.9's on homomorphic
// types: Partial<Child> lists an inherited base's members before Child's own.
//
// So a mapped type's columns follow the columns of the type S it maps: for a
// homomorphic type, the S of the `keyof S` its keys come from (5.9's order);
// for Pick and Omit, the S of the `S[P]` in its template. A mapped type with
// no such S (keys from a literal union, as in Record), or with a property S
// does not account for, keeps the checker's order. Other types keep the
// checker's order, which matches lib's.

/** `t`'s properties, in the order its columns are generated. */
export const propertiesInColumnOrder = (
  t: Type,
  checker: Checker,
): readonly TsSymbol[] => orderedProperties(t, checker, new Set());

const orderedProperties = (
  t: Type,
  checker: Checker,
  seen: Set<Type>,
): readonly TsSymbol[] => {
  const properties = checker.getPropertiesOfType(t);
  if (!isMappedType(t) || seen.has(t)) {
    return properties;
  }
  const source = sourceTypeOf(t);
  if (source === undefined) {
    return properties;
  }
  seen.add(t);
  const sourceProperties = orderedProperties(source, checker, seen);
  return inSourceOrder(properties, sourceProperties, checker) ?? properties;
};

/**
 * `properties` sorted by the position, in `sourceProperties`, of the property
 * each one maps; `undefined` when one of them maps none of `sourceProperties`.
 *
 * A mapped property has the same root symbols as the source property it was
 * made from, so the two are matched by root symbol. That holds when `as`
 * renames the key, as in `{ [K in keyof S as `x_${K}`]: S[K] }`.
 */
export const inSourceOrder = (
  properties: readonly TsSymbol[],
  sourceProperties: readonly TsSymbol[],
  checker: Checker,
): readonly TsSymbol[] | undefined => {
  const position = new Map<number, number>();
  sourceProperties.forEach((property, i) => {
    for (const root of checker.getRootSymbols(property)) {
      if (!position.has(root.id)) {
        position.set(root.id, i);
      }
    }
  });
  const keyed: { property: TsSymbol; index: number }[] = [];
  for (const property of properties) {
    const index = checker
      .getRootSymbols(property)
      .map((root) => position.get(root.id))
      .find((i) => i !== undefined);
    if (index === undefined) {
      return undefined;
    }
    keyed.push({ property, index });
  }
  return keyed.sort((a, b) => a.index - b.index).map((k) => k.property);
};

const isMappedType = (t: Type): t is MappedType =>
  t.isObjectType() && (t.objectFlags & ObjectFlags.Mapped) !== 0;

/** The type a mapped type takes its keys from, if it can be told. */
const sourceTypeOf = (t: MappedType): Type | undefined => {
  // `keyof S`. Once S is known, the checker resolves it to a union of S's keys
  // and keeps `keyof S` as the union's origin.
  const constraint = t.getConstraintType();
  const keyof =
    constraint.flags & TypeFlags.Index ? constraint
    : constraint.isUnionType() ? constraint.getOrigin()
    : undefined;
  if (keyof !== undefined && keyof.flags & TypeFlags.Index) {
    return (keyof as IndexType).getTarget();
  }
  // `S[P]`, or `S[P] | undefined` as Partial makes it.
  const template = t.getTemplateType();
  const access =
    template.isUnionType() ?
      template.getTypes().find((m) => m.flags & TypeFlags.IndexedAccess)
    : template;
  if (access !== undefined && access.flags & TypeFlags.IndexedAccess) {
    return (access as IndexedAccessType).getObjectType();
  }
  return undefined;
};

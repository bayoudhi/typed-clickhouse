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
// does not account for, keeps the checker's order.
//
// A mapped type reached through another type is ordered the same way. Both
// compilers list an interface's own members, then the ones it inherits, base
// by base in the order of its `extends` clause; and an intersection's members
// part by part. Those members keep their place, and each base or part lists
// its own in the order above. Other types keep the checker's order, which
// matches lib's.

/** A type's properties, in the order its columns are generated. */
export interface ColumnOrder {
  readonly properties: readonly TsSymbol[];
  /**
   * Whether that order comes, in whole or in part, from a mapped type over a
   * union of keys (Pick, Omit, Record, `{ [K in "a" | "b"]: ... }`), or from
   * one this file cannot put in its source's order. TypeScript 5.9, which
   * typed-clickhouse read types with until 0.3, ordered those by the order
   * their key literal types happened to be created in, so their columns may
   * come out in another order than 0.3's.
   */
  readonly fromKeyUnion: boolean;
}

/** `t`'s properties, in the order its columns are generated. */
export const propertiesInColumnOrder = (
  t: Type,
  checker: Checker,
): readonly TsSymbol[] => columnOrder(t, checker).properties;

/** `t`'s properties in column order, and where that order comes from. */
export const columnOrder = (t: Type, checker: Checker): ColumnOrder =>
  orderOf(t, checker, new Set());

const orderOf = (t: Type, checker: Checker, seen: Set<number>): ColumnOrder => {
  const properties = checker.getPropertiesOfType(t);
  if (seen.has(t.id)) {
    return { properties, fromKeyUnion: false };
  }
  seen.add(t.id);
  try {
    if (isMappedType(t)) {
      return mappedOrder(t, properties, checker, seen);
    }
    if (t.isIntersectionType()) {
      return intersectionOrder(t.getTypes(), properties, checker, seen);
    }
    if (t.isClassOrInterface()) {
      return inheritedOrder(t.getBaseTypes() ?? [], properties, checker, seen);
    }
    return { properties, fromKeyUnion: false };
  } finally {
    seen.delete(t.id);
  }
};

const mappedOrder = (
  t: MappedType,
  properties: readonly TsSymbol[],
  checker: Checker,
  seen: Set<number>,
): ColumnOrder => {
  const source = sourceTypeOf(t);
  if (source === undefined) {
    return { properties, fromKeyUnion: true };
  }
  const sourceOrder = orderOf(source.type, checker, seen);
  const ordered = inSourceOrder(properties, sourceOrder.properties, checker);
  if (ordered === undefined) {
    return { properties, fromKeyUnion: true };
  }
  return {
    properties: ordered,
    fromKeyUnion: !source.homomorphic || sourceOrder.fromKeyUnion,
  };
};

/**
 * An intersection's `properties`: the members of each part in turn, each
 * part's in its own column order, each member where it first appears.
 */
const intersectionOrder = (
  parts: readonly Type[],
  properties: readonly TsSymbol[],
  checker: Checker,
  seen: Set<number>,
): ColumnOrder => {
  const partOrders = parts.map((part) => orderOf(part, checker, seen));
  const fromKeyUnion = partOrders.some((order) => order.fromKeyUnion);
  const byName = new Map(properties.map((p) => [p.name, p]));
  const ordered = new Set<TsSymbol>();
  for (const order of partOrders) {
    for (const property of order.properties) {
      const own = byName.get(property.name);
      if (own === undefined) {
        return { properties, fromKeyUnion };
      }
      ordered.add(own);
    }
  }
  return ordered.size === properties.length ?
      { properties: [...ordered], fromKeyUnion }
    : { properties, fromKeyUnion };
};

/**
 * An interface's or class's `properties`: its own members where the checker
 * put them (first), then the ones it inherits, base by base in each base's
 * column order. A member it redeclares is its own.
 */
const inheritedOrder = (
  bases: readonly Type[],
  properties: readonly TsSymbol[],
  checker: Checker,
  seen: Set<number>,
): ColumnOrder => {
  if (bases.length === 0) {
    return { properties, fromKeyUnion: false };
  }
  const baseOrders = bases.map((base) => orderOf(base, checker, seen));
  const fromKeyUnion = baseOrders.some((order) => order.fromKeyUnion);
  // An inherited member is the base's own symbol.
  const inheritedIds = new Set(
    baseOrders.flatMap((order) => order.properties.map((p) => p.id)),
  );
  const ordered = new Set(properties.filter((p) => !inheritedIds.has(p.id)));
  const byId = new Map(properties.map((p) => [p.id, p]));
  for (const order of baseOrders) {
    for (const property of order.properties) {
      const inherited = byId.get(property.id);
      if (inherited !== undefined) ordered.add(inherited);
    }
  }
  return ordered.size === properties.length ?
      { properties: [...ordered], fromKeyUnion }
    : { properties, fromKeyUnion };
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

/**
 * The type a mapped type takes its keys from, if it can be told, and whether
 * it takes them as `keyof` that type (homomorphic) rather than as a union of
 * some of its keys (Pick, Omit).
 */
const sourceTypeOf = (
  t: MappedType,
): { type: Type; homomorphic: boolean } | undefined => {
  // `keyof S`. Once S is known, the checker resolves it to a union of S's keys
  // and keeps `keyof S` as the union's origin.
  const constraint = t.getConstraintType();
  const keyof =
    constraint.flags & TypeFlags.Index ? constraint
    : constraint.isUnionType() ? constraint.getOrigin()
    : undefined;
  if (keyof !== undefined && keyof.flags & TypeFlags.Index) {
    return { type: (keyof as IndexType).getTarget(), homomorphic: true };
  }
  // `S[P]`, or `S[P] | undefined` as Partial makes it.
  const template = t.getTemplateType();
  const access =
    template.isUnionType() ?
      template.getTypes().find((m) => m.flags & TypeFlags.IndexedAccess)
    : template;
  if (access !== undefined && access.flags & TypeFlags.IndexedAccess) {
    return {
      type: (access as IndexedAccessType).getObjectType(),
      homomorphic: false,
    };
  }
  return undefined;
};

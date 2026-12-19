import type { Checker, Symbol as TsSymbol, Type } from "typescript/sync";

/**
 * `cache.get(key)`, or `compute()` stored under `key` when there is none. A
 * stored `undefined` counts: a property a type does not have is asked about
 * once, not once per column.
 */
function remember<K, V>(cache: Map<K, V>, key: K, compute: () => V): V {
  const stored = cache.get(key);
  if (stored !== undefined || cache.has(key)) return stored as V;
  const value = compute();
  cache.set(key, value);
  return value;
}

/** The map `outer` holds under `key`, made when there is none. */
function inner<K, I, V>(outer: Map<K, Map<I, V>>, key: K): Map<I, V> {
  return remember(outer, key, () => new Map());
}

const isSymbols = (
  symbolOrSymbols: TsSymbol | readonly TsSymbol[],
): symbolOrSymbols is readonly TsSymbol[] => Array.isArray(symbolOrSymbols);

/**
 * `checker`, except that the questions the generator asks again and again are
 * put to TypeScript once each. Every call to the checker is a round trip to
 * TypeScript 7's native process, and the generator asks the same few things
 * of every column: whether the type has a marker property, what the `string`
 * type is, whether a type is assignable to `Date`. On a project of a
 * 70-column table and a 20-column one, three requests in four were repeats.
 *
 * The answers are kept in this checker, so they live as long as the project
 * it came from and no longer: the compiler's types and symbols are objects
 * made once per project, and a question about them has one answer for as long
 * as the project is open. Opening the project again, as the next run does,
 * starts with nothing remembered.
 *
 * Only the plain forms of the methods are kept. A `.gen` form, which the
 * generator does not call, is not.
 */
export function cacheChecker(checker: Checker): Checker {
  const propertyOfType = checker.getPropertyOfType;
  const properties = new Map<Type, Map<string, TsSymbol | undefined>>();

  const typeOfSymbol = checker.getTypeOfSymbol;
  const typesOfSymbols = new Map<TsSymbol, Type>();
  function getTypeOfSymbol(symbol: TsSymbol): Type;
  function getTypeOfSymbol(symbols: readonly TsSymbol[]): Type[];
  function getTypeOfSymbol(
    symbolOrSymbols: TsSymbol | readonly TsSymbol[],
  ): Type | Type[] {
    return isSymbols(symbolOrSymbols) ?
        typeOfSymbol(symbolOrSymbols)
      : remember(typesOfSymbols, symbolOrSymbols, () =>
          typeOfSymbol(symbolOrSymbols),
        );
  }

  const typeAssignableTo = checker.isTypeAssignableTo;
  const assignable = new Map<Type, Map<Type, boolean>>();

  const stringLiteralType = checker.getStringLiteralType;
  const stringLiterals = new Map<string, Type>();

  const intrinsics = {
    getStringType: checker.getStringType,
    getNumberType: checker.getNumberType,
    getBooleanType: checker.getBooleanType,
  };
  const intrinsicTypes = new Map<keyof typeof intrinsics, Type>();
  const intrinsic = (name: keyof typeof intrinsics) => (): Type =>
    remember(intrinsicTypes, name, () => intrinsics[name]());

  const nameResolver = checker.resolveName;
  const globalNames = new Map<string, TsSymbol | undefined>();

  const overrides: Partial<Record<keyof Checker, unknown>> = {
    getPropertyOfType: (type: Type, name: string): TsSymbol | undefined =>
      remember(inner(properties, type), name, () => propertyOfType(type, name)),
    getTypeOfSymbol,
    isTypeAssignableTo: (source: Type, target: Type): boolean =>
      remember(inner(assignable, source), target, () =>
        typeAssignableTo(source, target),
      ),
    getStringLiteralType: (value: string): Type =>
      remember(stringLiterals, value, () => stringLiteralType(value)),
    getStringType: intrinsic("getStringType"),
    getNumberType: intrinsic("getNumberType"),
    getBooleanType: intrinsic("getBooleanType"),
    // A name looked up with no location is a global one. One looked up at a
    // node depends on the node, and goes to TypeScript each time.
    resolveName: (
      ...[name, meaning, location, excludeGlobals]: Parameters<
        Checker["resolveName"]
      >
    ): TsSymbol | undefined =>
      location === undefined ?
        remember(globalNames, `${meaning}:${excludeGlobals}:${name}`, () =>
          nameResolver(name, meaning, location, excludeGlobals),
        )
      : nameResolver(name, meaning, location, excludeGlobals),
  };

  return new Proxy(checker, {
    get: (target, property): unknown =>
      Object.hasOwn(overrides, property) ?
        Reflect.get(overrides, property)
      : Reflect.get(target, property, target),
  });
}

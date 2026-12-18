import type {
  ArrayType,
  Column,
  DataType,
  MapType,
  NamedTupleType,
  Nested,
} from "@typed-clickhouse/lib/dataModels/dataModelTypes";
import type { DecimalRegex as LibDecimalRegex } from "@typed-clickhouse/lib/dataModels/types";
import type { STRING_DATE_ANNOTATION as LibStringDateAnnotation } from "@typed-clickhouse/lib/utilities/json";
import {
  isIdentifier,
  isLiteralTypeNode,
  isNumericLiteral,
  isStringLiteral as isStringLiteralNode,
  isTypeReferenceNode,
  type PropertyDeclaration,
  type TypeNode,
} from "typescript/ast";
import {
  SymbolFlags,
  TypeFlags,
  type Checker,
  type StringLiteralType,
  type Symbol as TsSymbol,
  type Type,
  type TypeReference,
} from "typescript/sync";
import { columnOrder } from "./columnOrder";
import { ColumnWalk } from "./columnWalk";
import { documentationComment } from "./docComment";
import { enumConvert, isEnum } from "./enumConvert";
import {
  IndexType,
  NullType,
  RecursiveType,
  UnknownType,
  UnresolvedType,
  UnsupportedFeature,
} from "./unsupportedType";

// Ported from lib's dataModels/typeConvert.ts to the TypeScript 7 API. The
// logic is unchanged; only the compiler calls differ. lib's runtime code is
// never imported, so its two constants are restated here, typed against lib's
// own so that any change there fails the type check.
const DecimalRegex: typeof LibDecimalRegex = "^-?\\d+(\\.\\d+)?$";
const STRING_DATE_ANNOTATION: typeof LibStringDateAnnotation = "stringDate";

const dateType = (checker: Checker) =>
  checker
    .getTypeOfSymbol(
      checker.resolveName("Date", SymbolFlags.Type, undefined, false)!,
    )
    .getConstructSignatures()[0]
    .getReturnType();

// making throws expressions so that they can be used in ternaries

const throwUnknownType = (
  t: Type,
  fieldName: string,
  typeName: string,
): never => {
  throw new UnknownType(t, fieldName, typeName);
};

const throwNullType = (fieldName: string, typeName: string): never => {
  throw new NullType(fieldName, typeName);
};

const throwIndexTypeError = (t: Type, checker: Checker): never => {
  const interfaceName = t.getSymbol()?.name || "unknown type";
  const indexInfos = checker.getIndexInfosOfType(t);
  const signatures = indexInfos.map((info) => {
    const keyType = checker.typeToString(info.keyType);
    const valueType = checker.typeToString(info.valueType);
    return `[${keyType}]: ${valueType}`;
  });

  throw new IndexType(interfaceName, signatures);
};

/** Recursively search for a property on a type, traversing intersections */
const getPropertyDeep = (
  t: Type,
  checker: Checker,
  name: string,
): TsSymbol | undefined => {
  const direct = checker.getPropertyOfType(t, name);
  if (direct !== undefined) return direct;
  // TODO: investigate if this logic is needed.
  //  the properties in types in intersection should be reachable by t.getProperty
  // Intersection constituents may carry the marker symbols
  if (t.isIntersectionType()) {
    for (const sub of t.getTypes()) {
      const found = getPropertyDeep(sub, checker, name);
      if (found) return found;
    }
  }
  return undefined;
};

const toArrayType = ([elementNullable, _, elementType]: [
  boolean,
  [string, any][],
  DataType,
]): ArrayType => {
  return {
    elementNullable,
    elementType,
  };
};

const isNumberType = (t: Type, checker: Checker): boolean => {
  return checker.isTypeAssignableTo(t, checker.getNumberType());
};

const handleAggregated = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  fieldName: string,
  typeName: string,
): AggregationFunction | undefined => {
  const functionSymbol = checker.getPropertyOfType(t, "_aggregationFunction");
  const argsTypesSymbol = checker.getPropertyOfType(t, "_argTypes");

  if (functionSymbol === undefined || argsTypesSymbol === undefined) {
    return undefined;
  }
  const functionStringLiteral = checker.getNonNullableType(
    checker.getTypeOfSymbol(functionSymbol),
  );
  const types = checker.getNonNullableType(
    checker.getTypeOfSymbol(argsTypesSymbol),
  );

  if (
    functionStringLiteral.isStringLiteralType() &&
    checker.isTupleType(types)
  ) {
    const argumentTypes = checker
      .getTypeArguments(types as TypeReference)
      .map((argT) => {
        return tsTypeToDataType(
          argT,
          checker,
          walk,
          fieldName,
          typeName,
          false,
        )[2];
      });
    return { functionName: functionStringLiteral.value, argumentTypes };
  } else {
    return undefined;
  }
};

const getTaggedType = (
  t: Type,
  checker: Checker,
  propertyName: string,
): Type | null => {
  // Ensure we check the non-nullable part so the tag property is there
  const nonNull = t.getNonNullableType();
  const ttlSymbol = checker.getPropertyOfType(nonNull, propertyName);
  if (ttlSymbol === undefined) return null;
  return checker.getNonNullableType(checker.getTypeOfSymbol(ttlSymbol));
};

// JSON mapping: recognize SomeInterface & ClickHouseJson<...>
const getJsonMappedType = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
): DataType | null => {
  const mappingSymbol = getPropertyDeep(t, checker, "_clickhouse_mapped_type");
  if (mappingSymbol === undefined) return null;
  const mappedType = checker.getNonNullableType(
    checker.getTypeOfSymbol(mappingSymbol),
  );
  if (!mappedType.isStringLiteralType() || mappedType.value !== "JSON") {
    return null;
  }

  // Extract settings from the type properties
  let maxDynamicPaths: number | undefined = undefined;
  let maxDynamicTypes: number | undefined = undefined;
  let skipPaths: string[] = [];
  let skipRegexes: string[] = [];

  const settingsSymbol = getPropertyDeep(
    t,
    checker,
    "_clickhouse_json_settings",
  );
  if (settingsSymbol !== undefined) {
    const settingsType = checker.getNonNullableType(
      checker.getTypeOfSymbol(settingsSymbol),
    );

    const maxPathsSymbol = getPropertyDeep(
      settingsType,
      checker,
      "maxDynamicPaths",
    );
    if (maxPathsSymbol !== undefined) {
      const maxPathsType = checker.getNonNullableType(
        checker.getTypeOfSymbol(maxPathsSymbol),
      );
      if (maxPathsType.isNumberLiteralType()) {
        maxDynamicPaths = maxPathsType.value;
      }
    }

    const maxTypesSymbol = getPropertyDeep(
      settingsType,
      checker,
      "maxDynamicTypes",
    );
    if (maxTypesSymbol !== undefined) {
      const maxTypesType = checker.getNonNullableType(
        checker.getTypeOfSymbol(maxTypesSymbol),
      );
      if (maxTypesType.isNumberLiteralType()) {
        maxDynamicTypes = maxTypesType.value;
      }
    }

    const skipPathsSymbol = getPropertyDeep(settingsType, checker, "skipPaths");
    if (skipPathsSymbol !== undefined) {
      const skipPathsType = checker.getNonNullableType(
        checker.getTypeOfSymbol(skipPathsSymbol),
      );
      if (checker.isTupleType(skipPathsType)) {
        const tuple = skipPathsType as TypeReference;
        skipPaths = checker
          .getTypeArguments(tuple)
          .filter((t) => t.isStringLiteralType())
          .map((t) => (t as StringLiteralType).value);
      }
    }

    const skipRegexesSymbol = getPropertyDeep(
      settingsType,
      checker,
      "skipRegexes",
    );
    if (skipRegexesSymbol !== undefined) {
      const skipRegexesType = checker.getNonNullableType(
        checker.getTypeOfSymbol(skipRegexesSymbol),
      );
      if (checker.isTupleType(skipRegexesType)) {
        const tuple = skipRegexesType as TypeReference;
        skipRegexes = checker
          .getTypeArguments(tuple)
          .filter((t) => t.isStringLiteralType())
          .map((t) => (t as StringLiteralType).value);
      }
    }
  }

  // For typed paths, try to find the interface part of the intersection
  let base: Type = t.getNonNullableType();
  if (base.isIntersectionType()) {
    const candidates = base.getTypes().filter((sub) => {
      const m = getPropertyDeep(sub, checker, "_clickhouse_mapped_type");
      if (!m) return true;
      const mt = checker.getNonNullableType(checker.getTypeOfSymbol(m));
      return !(mt.isStringLiteralType() && mt.value === "JSON");
    });
    if (candidates.length > 0) base = candidates[0];
  }

  // Build typed paths from the base interface's columns (top-level only)
  let typedPaths: Array<[string, DataType]> = [];
  try {
    const columnsOfBase = () =>
      readColumns(base, checker, walk, { allowIndexSignatures: false }, false);
    // A bare `ClickHouseJson` column is its own base, and already marked.
    const cols =
      base.id === t.id ? columnsOfBase() : walk.inside(base, columnsOfBase);
    typedPaths = cols.map((c) => [c.name, c.data_type]);
  } catch (e) {
    // A type that contains itself has no typed paths to fall back to: not in
    // lib, which gave it an untyped JSON column.
    if (e instanceof RecursiveType) throw e;
    // Fallback silently if we cannot derive columns
    typedPaths = [];
  }

  const hasAnyOption =
    typeof maxDynamicPaths === "number" ||
    typeof maxDynamicTypes === "number" ||
    typedPaths.length > 0 ||
    skipPaths.length > 0 ||
    skipRegexes.length > 0;

  if (!hasAnyOption) return "Json";

  const result: Record<string, any> = {
    typed_paths: typedPaths,
    skip_paths: skipPaths,
    skip_regexps: skipRegexes,
  };

  // Only include these fields if they have actual values
  if (typeof maxDynamicPaths === "number") {
    result.max_dynamic_paths = maxDynamicPaths;
  }
  if (typeof maxDynamicTypes === "number") {
    result.max_dynamic_types = maxDynamicTypes;
  }

  return result as unknown as DataType;
};

const handleSimpleAggregated = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  fieldName: string,
  typeName: string,
): SimpleAggregationFunction | undefined => {
  const functionSymbol = checker.getPropertyOfType(
    t,
    "_simpleAggregationFunction",
  );
  const argTypeSymbol = checker.getPropertyOfType(t, "_argType");

  if (functionSymbol === undefined || argTypeSymbol === undefined) {
    return undefined;
  }
  const functionStringLiteral = checker.getNonNullableType(
    checker.getTypeOfSymbol(functionSymbol),
  );
  const argType = checker.getNonNullableType(
    checker.getTypeOfSymbol(argTypeSymbol),
  );

  if (functionStringLiteral.isStringLiteralType()) {
    const argumentType = tsTypeToDataType(
      argType,
      checker,
      walk,
      fieldName,
      typeName,
      false,
    )[2];
    return { functionName: functionStringLiteral.value, argumentType };
  } else {
    return undefined;
  }
};
/** Detect ClickHouse default annotation on a type and return raw sql */
const handleDefault = (t: Type, checker: Checker): string | null => {
  const defaultType = getTaggedType(t, checker, "_clickhouse_default");
  if (defaultType === null) {
    return null;
  }
  if (!defaultType.isStringLiteralType()) {
    throw new UnsupportedFeature(
      'ClickHouseDefault must use a string literal, e.g. ClickHouseDefault<"now()">',
    );
  }
  return defaultType.value;
};

/** Detect ClickHouse materialized annotation on a type and return raw sql */
const handleMaterialized = (t: Type, checker: Checker): string | null => {
  const materializedType = getTaggedType(
    t,
    checker,
    "_clickhouse_materialized",
  );
  if (materializedType === null) {
    return null;
  }
  if (!materializedType.isStringLiteralType()) {
    throw new UnsupportedFeature(
      'ClickHouseMaterialized must use a string literal, e.g. ClickHouseMaterialized<"toDate(timestamp)">',
    );
  }
  return materializedType.value;
};

/** Detect ClickHouse alias annotation on a type and return raw sql */
const handleAlias = (t: Type, checker: Checker): string | null => {
  const aliasType = getTaggedType(t, checker, "_clickhouse_alias");
  if (aliasType === null) {
    return null;
  }
  if (!aliasType.isStringLiteralType()) {
    throw new UnsupportedFeature(
      'ClickHouseAlias must use a string literal, e.g. ClickHouseAlias<"toDate(timestamp)">',
    );
  }
  return aliasType.value;
};

/** Detect ClickHouse TTL annotation on a type and return raw sql */
const handleTtl = (t: Type, checker: Checker): string | null => {
  const ttlType = getTaggedType(t, checker, "_clickhouse_ttl");
  if (ttlType === null) {
    return null;
  }
  if (!ttlType.isStringLiteralType()) {
    throw new UnsupportedFeature(
      'ClickHouseTTL must use a string literal, e.g. ClickHouseTTL<"timestamp + INTERVAL 1 WEEK">',
    );
  }
  return ttlType.value;
};

const handleNumberType = (t: Type, checker: Checker): string => {
  // Detect Decimal(P, S) annotation on number via ClickHouseDecimal
  const decimalPrecisionSymbol = getPropertyDeep(
    t,
    checker,
    "_clickhouse_precision",
  );
  const decimalScaleSymbol = getPropertyDeep(t, checker, "_clickhouse_scale");
  if (
    decimalPrecisionSymbol !== undefined &&
    decimalScaleSymbol !== undefined
  ) {
    const precisionType = checker.getNonNullableType(
      checker.getTypeOfSymbol(decimalPrecisionSymbol),
    );
    const scaleType = checker.getNonNullableType(
      checker.getTypeOfSymbol(decimalScaleSymbol),
    );
    if (
      precisionType.isNumberLiteralType() &&
      scaleType.isNumberLiteralType()
    ) {
      return `Decimal(${precisionType.value}, ${scaleType.value})`;
    }
  }

  const tagSymbol = checker.getPropertyOfType(t, "typia.tag");
  if (tagSymbol === undefined) {
    return "Float64";
  } else {
    const typiaProps = checker.getNonNullableType(
      checker.getTypeOfSymbol(tagSymbol),
    );
    const props: readonly Type[] =
      typiaProps.isIntersectionType() ? typiaProps.getTypes() : [typiaProps];

    for (const prop of props) {
      const valueSymbol = checker.getPropertyOfType(prop, "value");
      if (valueSymbol !== undefined) {
        const valueTypeLiteral = checker.getTypeOfSymbol(valueSymbol);
        const numberTypeMappings = {
          float: "Float32",
          double: "Float64",
          int8: "Int8",
          int16: "Int16",
          int32: "Int32",
          int64: "Int64",
          uint8: "UInt8",
          uint16: "UInt16",
          uint32: "UInt32",
          uint64: "UInt64",
        };
        const match = Object.entries(numberTypeMappings).find(([k, _]) =>
          isStringLiteral(valueTypeLiteral, checker, k),
        );
        if (match) {
          return match[1];
        }
      }
    }

    return "Float64";
  }
};

export interface AggregationFunction {
  functionName: string;
  argumentTypes: DataType[];
}

interface SimpleAggregationFunction {
  functionName: string;
  argumentType: DataType;
}

const isStringLiteral = (t: Type, checker: Checker, lit: string): boolean =>
  checker.isTypeAssignableTo(t, checker.getStringLiteralType(lit));

const handleStringType = (
  t: Type,
  checker: Checker,
  annotations: [string, any][],
): string => {
  // Check for FixedString(N) annotation
  const fixedStringSizeSymbol = getPropertyDeep(
    t,
    checker,
    "_clickhouse_fixed_string_size",
  );
  if (fixedStringSizeSymbol !== undefined) {
    const sizeType = checker.getNonNullableType(
      checker.getTypeOfSymbol(fixedStringSizeSymbol),
    );
    if (sizeType.isNumberLiteralType()) {
      return `FixedString(${sizeType.value})`;
    }
  }

  const tagSymbol = checker.getPropertyOfType(t, "typia.tag");
  if (tagSymbol === undefined) {
    if (t.isUnionType() && t.getTypes().every((v) => v.isStringLiteralType())) {
      annotations.push(["LowCardinality", true]);
    }

    return "String";
  } else {
    const typiaProps = checker.getNonNullableType(
      checker.getTypeOfSymbol(tagSymbol),
    );
    const props: readonly Type[] =
      typiaProps.isIntersectionType() ? typiaProps.getTypes() : [typiaProps];

    for (const prop of props) {
      const valueSymbol = checker.getPropertyOfType(prop, "value");
      if (valueSymbol !== undefined) {
        const valueTypeLiteral = checker.getTypeOfSymbol(valueSymbol);
        if (isStringLiteral(valueTypeLiteral, checker, "uuid")) {
          return "UUID";
        } else if (isStringLiteral(valueTypeLiteral, checker, "date-time")) {
          let precision = 9;

          const precisionSymbol = checker.getPropertyOfType(
            t,
            "_clickhouse_precision",
          );
          if (precisionSymbol !== undefined) {
            const precisionType = checker.getNonNullableType(
              checker.getTypeOfSymbol(precisionSymbol),
            );
            if (precisionType.isNumberLiteralType()) {
              precision = precisionType.value;
            }
          }
          // Mark this as a string-based date field so it won't be parsed to Date at runtime
          annotations.push([STRING_DATE_ANNOTATION, true]);
          return `DateTime(${precision})`;
        } else if (isStringLiteral(valueTypeLiteral, checker, "date")) {
          let size = 4;
          const sizeSymbol = checker.getPropertyOfType(
            t,
            "_clickhouse_byte_size",
          );
          if (sizeSymbol !== undefined) {
            const sizeType = checker.getNonNullableType(
              checker.getTypeOfSymbol(sizeSymbol),
            );
            if (sizeType.isNumberLiteralType()) {
              size = sizeType.value;
            }
          }

          if (size === 4) {
            return "Date";
          } else if (size === 2) {
            return "Date16";
          } else {
            throw new UnsupportedFeature(`Date with size ${size}`);
          }
        } else if (isStringLiteral(valueTypeLiteral, checker, "ipv4")) {
          return "IPv4";
        } else if (isStringLiteral(valueTypeLiteral, checker, "ipv6")) {
          return "IPv6";
        } else if (isStringLiteral(valueTypeLiteral, checker, DecimalRegex)) {
          let precision = 10;
          let scale = 0;

          const precisionSymbol = checker.getPropertyOfType(
            t,
            "_clickhouse_precision",
          );
          if (precisionSymbol !== undefined) {
            const precisionType = checker.getNonNullableType(
              checker.getTypeOfSymbol(precisionSymbol),
            );
            if (precisionType.isNumberLiteralType()) {
              precision = precisionType.value;
            }
          }

          const scaleSymbol = checker.getPropertyOfType(t, "_clickhouse_scale");
          if (scaleSymbol !== undefined) {
            const scaleType = checker.getNonNullableType(
              checker.getTypeOfSymbol(scaleSymbol),
            );
            if (scaleType.isNumberLiteralType()) {
              scale = scaleType.value;
            }
          }

          return `Decimal(${precision}, ${scale})`;
        }
      }
    }

    return "String";
  }
};

const isStringAnyRecord = (t: Type, checker: Checker): boolean => {
  const indexInfos = checker.getIndexInfosOfType(t);
  if (indexInfos && indexInfos.length === 1) {
    const indexInfo = indexInfos[0];
    return (
      indexInfo.keyType == checker.getStringType() &&
      indexInfo.valueType == checker.getAnyType()
    );
  }

  return false;
};

/**
 * Check if a type is a Record<K, V> type (generic map/dictionary type)
 */
const isRecordType = (t: Type, checker: Checker): boolean => {
  const indexInfos = checker.getIndexInfosOfType(t);
  return indexInfos && indexInfos.length === 1;
};

/**
 * Detects a tag-like object type that only carries metadata, e.g. { _tag: ... }
 */
const isSingleUnderscoreMetaObject = (t: Type, checker: Checker): boolean => {
  const props = checker.getPropertiesOfType(t);
  if (props.length !== 1) return false;
  const onlyProp = props[0];
  const name = onlyProp.name;
  return typeof name === "string" && name.startsWith("_");
};

/**
 * Handle Record<K, V> types and convert them to Map types
 */
const handleRecordType = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  fieldName: string,
  typeName: string,
  isJwt: boolean,
): MapType => {
  const indexInfos = checker.getIndexInfosOfType(t);
  if (indexInfos && indexInfos.length !== 1) {
    throwIndexTypeError(t, checker);
  }
  const indexInfo = indexInfos[0];

  // Convert key type
  const [, , keyType] = tsTypeToDataType(
    indexInfo.keyType,
    checker,
    walk,
    `${fieldName}_key`,
    typeName,
    isJwt,
  );

  // Convert value type
  const [, , valueType] = tsTypeToDataType(
    indexInfo.valueType,
    checker,
    walk.index(checker.typeToString(indexInfo.keyType)),
    `${fieldName}_value`,
    typeName,
    isJwt,
  );

  return {
    keyType,
    valueType,
  };
};

/**
 * see `ClickHouseNamedTuple` in lib's dataModels/types.ts
 */
const isNamedTuple = (t: Type, checker: Checker) => {
  const mappingSymbol = checker.getPropertyOfType(t, "_clickhouse_mapped_type");
  if (mappingSymbol === undefined) {
    return false;
  }
  return isStringLiteral(
    checker.getNonNullableType(checker.getTypeOfSymbol(mappingSymbol)),
    checker,
    "namedTuple",
  );
};

// Validate that the underlying TS type matches the mapped geometry shape
const getGeometryMappedType = (t: Type, checker: Checker): string | null => {
  const mappingSymbol = getPropertyDeep(t, checker, "_clickhouse_mapped_type");
  if (mappingSymbol === undefined) return null;
  const mapped = checker.getNonNullableType(
    checker.getTypeOfSymbol(mappingSymbol),
  );

  // Helper: exact tuple [number, number]
  const isPointTuple = (candidate: Type): boolean => {
    if (candidate.isIntersectionType()) {
      return candidate.getTypes().some(isPointTuple);
    }
    if (!checker.isTupleType(candidate)) return false;
    const tuple = candidate as TypeReference;
    const args = checker.getTypeArguments(tuple);
    if (args.length !== 2) return false;
    return isNumberType(args[0], checker) && isNumberType(args[1], checker);
  };

  // Helper: Array<T> predicate
  const isArrayOf = (
    arrType: Type,
    elementPredicate: (elType: Type) => boolean,
  ): boolean => {
    if (arrType.isIntersectionType()) {
      return arrType.getTypes().some((t) => isArrayOf(t, elementPredicate));
    }
    if (!checker.isArrayType(arrType)) return false;
    const elementType = arrType.getNumberIndexType();
    if (!elementType) return false;
    return elementPredicate(elementType);
  };

  const expectAndValidate = (shapeName: string, validator: () => boolean) => {
    if (!validator()) {
      throw new UnsupportedFeature(
        `Type annotated as ${shapeName} must be assignable to the expected geometry shape`,
      );
    }
    return shapeName;
  };

  if (mapped.isStringLiteralType()) {
    const v = mapped.value;
    switch (v) {
      case "Point":
        return expectAndValidate("Point", () => isPointTuple(t));
      case "Ring":
      case "LineString":
        return expectAndValidate(v, () =>
          isArrayOf(t, (el) => isPointTuple(el)),
        );
      case "MultiLineString":
      case "Polygon":
        return expectAndValidate(v, () =>
          isArrayOf(t, (el) => isArrayOf(el, (inner) => isPointTuple(inner))),
        );
      case "MultiPolygon":
        return expectAndValidate(v, () =>
          isArrayOf(t, (el) =>
            isArrayOf(el, (inner) => isArrayOf(inner, isPointTuple)),
          ),
        );
    }
  }
  return null;
};

const checkColumnHasNoDefault = (c: Column) => {
  if (c.default !== null) {
    throw new UnsupportedFeature(
      "Default in inner field. Put ClickHouseDefault in top level field.",
    );
  }
};

const handleNested = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  fieldName: string,
  jwt: boolean,
): Nested => {
  const columns = readColumns(
    t,
    checker,
    walk,
    { allowIndexSignatures: false },
    true,
  );
  columns.forEach(checkColumnHasNoDefault);
  return {
    name: getNestedName(t, fieldName),
    columns,
    jwt,
  };
};

const handleNamedTuple = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
): NamedTupleType => {
  return {
    fields: readColumns(
      t,
      checker,
      walk,
      { allowIndexSignatures: false },
      true,
    ).flatMap((c) => {
      if (c.name === "_clickhouse_mapped_type") return [];

      checkColumnHasNoDefault(c);
      const t = c.required ? c.data_type : { nullable: c.data_type };
      return [[c.name, t]];
    }),
  };
};

/**
 * The nullability, annotations and data type of `t`. Not in lib: every type
 * that can hold others is marked while it is read, so that one reached again
 * from inside itself (`type Tree = string | Tree[]`, `{ [k: string]: Json }`,
 * as well as an interface with a property of its own type) fails with a
 * {@link RecursiveType} in place of a stack overflow.
 */
const tsTypeToDataType = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  fieldName: string,
  typeName: string,
  isJwt: boolean,
  typeNode?: TypeNode,
): [boolean, [string, any][], DataType] => {
  const nonNull = t.getNonNullableType();
  const canHoldItself =
    nonNull.isObjectType() ||
    nonNull.isIntersectionType() ||
    nonNull.isUnionType();
  const read = () =>
    readDataType(t, checker, walk, fieldName, typeName, isJwt, typeNode);
  return canHoldItself ? walk.inside(nonNull, read) : read();
};

const readDataType = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  fieldName: string,
  typeName: string,
  isJwt: boolean,
  typeNode?: TypeNode,
): [boolean, [string, any][], DataType] => {
  // Not in lib. A type TypeScript cannot resolve (a missing import, a
  // misspelt name) is the checker's error type, which is assignable to
  // anything, Date included, so lib turned it into a DateTime column. Every
  // property, element, key and argument type passes through here.
  if (t.isErrorType() || t.getNonNullableType().isErrorType()) {
    throw new UnresolvedType(fieldName, typeName);
  }

  const nonNull = t.getNonNullableType();
  const nullable = nonNull != t;

  const aggregationFunction = handleAggregated(
    t,
    checker,
    walk,
    fieldName,
    typeName,
  );
  const simpleAggregationFunction = handleSimpleAggregated(
    t,
    checker,
    walk,
    fieldName,
    typeName,
  );

  let withoutTags = nonNull;
  // clean up intersection type tags
  if (nonNull.isIntersectionType()) {
    const nonTagTypes = nonNull
      .getTypes()
      .filter((candidate) => !isSingleUnderscoreMetaObject(candidate, checker));

    if (nonTagTypes.length == 1) {
      withoutTags = nonTagTypes[0];
    }
  }

  // Recognize Date aliases (DateTime, DateTime64<P>) as DateTime-like
  let datePrecisionFromNode: number | undefined = undefined;
  if (typeNode && isTypeReferenceNode(typeNode)) {
    const tn = typeNode.typeName;
    const name = isIdentifier(tn) ? tn.text : tn.right.text;
    if (name === "DateTime64") {
      const arg = typeNode.typeArguments?.[0];
      if (arg && isLiteralTypeNode(arg) && isNumericLiteral(arg.literal)) {
        datePrecisionFromNode = Number(arg.literal.text);
      }
    } else if (name === "DateTime") {
      datePrecisionFromNode = undefined; // DateTime without explicit precision
    }
  }

  const annotations: [string, any][] = [];

  const typeSymbolName = nonNull.getSymbol()?.name || t.getSymbol()?.name;
  const isDateLike =
    typeSymbolName === "DateTime" ||
    typeSymbolName === "DateTime64" ||
    checker.isTypeAssignableTo(nonNull, dateType(checker));

  let dataType: DataType;
  if (isEnum(nonNull)) {
    dataType = enumConvert(nonNull);
  } else {
    const jsonCandidate = getJsonMappedType(nonNull, checker, walk);
    if (jsonCandidate !== null) {
      dataType = jsonCandidate;
    } else if (isStringAnyRecord(nonNull, checker)) {
      dataType = "Json";
    } else if (isDateLike) {
      // Prefer precision from AST (DateTime64<P>) if available
      if (datePrecisionFromNode !== undefined) {
        dataType = `DateTime(${datePrecisionFromNode})` as DataType;
      } else {
        // Add precision support for Date via ClickHousePrecision<P>
        const precisionSymbol =
          getPropertyDeep(nonNull, checker, "_clickhouse_precision") ||
          getPropertyDeep(t, checker, "_clickhouse_precision");
        if (precisionSymbol !== undefined) {
          const precisionType = checker.getNonNullableType(
            checker.getTypeOfSymbol(precisionSymbol),
          );
          if (precisionType.isNumberLiteralType()) {
            dataType = `DateTime(${precisionType.value})` as DataType;
          } else {
            dataType = "DateTime";
          }
        } else {
          dataType = "DateTime";
        }
      }
    } else if (checker.isTypeAssignableTo(nonNull, checker.getStringType())) {
      dataType = handleStringType(nonNull, checker, annotations);
    } else if (isNumberType(nonNull, checker)) {
      dataType = handleNumberType(nonNull, checker);
    } else if (checker.isTypeAssignableTo(nonNull, checker.getBooleanType())) {
      dataType = "Boolean";
    } else if (getGeometryMappedType(nonNull, checker) !== null) {
      dataType = getGeometryMappedType(nonNull, checker)!;
    } else if (checker.isArrayType(withoutTags)) {
      dataType = toArrayType(
        tsTypeToDataType(
          nonNull.getNumberIndexType()!,
          checker,
          walk.index(""),
          fieldName,
          typeName,
          isJwt,
          undefined,
        ),
      );
    } else if (isNamedTuple(nonNull, checker)) {
      dataType = handleNamedTuple(nonNull, checker, walk);
    } else if (isRecordType(nonNull, checker)) {
      dataType = handleRecordType(
        nonNull,
        checker,
        walk,
        fieldName,
        typeName,
        isJwt,
      );
    } else if (
      withoutTags.isClassOrInterface() ||
      (withoutTags.flags & TypeFlags.Object) !== 0
    ) {
      dataType = handleNested(withoutTags, checker, walk, fieldName, isJwt);
    } else if (nonNull == checker.getNeverType()) {
      dataType = throwNullType(fieldName, typeName);
    } else {
      dataType = throwUnknownType(t, fieldName, typeName);
    }
  }
  if (aggregationFunction !== undefined) {
    annotations.push(["aggregationFunction", aggregationFunction]);
  }
  if (simpleAggregationFunction !== undefined) {
    annotations.push(["simpleAggregationFunction", simpleAggregationFunction]);
  }

  const lowCardinalitySymbol = checker.getPropertyOfType(t, "_LowCardinality");
  if (lowCardinalitySymbol !== undefined) {
    const lowCardinalityType = checker.getNonNullableType(
      checker.getTypeOfSymbol(lowCardinalitySymbol),
    );

    if (lowCardinalityType == checker.getTrueType()) {
      annotations.push(["LowCardinality", true]);
    }
  }

  return [nullable, annotations, dataType];
};

const getNestedName = (t: Type, fieldName: string) => {
  const name = t.getSymbol()!.name;
  // replace default name
  return name === "__type" ? fieldName : name;
};

const hasWrapping = (typeNode: TypeNode | undefined, wrapperName: string) => {
  if (typeNode !== undefined && isTypeReferenceNode(typeNode)) {
    const typeName = typeNode.typeName;
    const name = isIdentifier(typeName) ? typeName.text : typeName.right.text;
    return name === wrapperName && typeNode.typeArguments?.length === 1;
  } else {
    return false;
  }
};

const hasKeyWrapping = (typeNode: TypeNode | undefined) => {
  return hasWrapping(typeNode, "Key");
};

const hasJwtWrapping = (typeNode: TypeNode | undefined) => {
  return hasWrapping(typeNode, "JWT");
};

const handleDefaultWrapping = (
  typeNode: TypeNode | undefined,
): string | undefined => {
  if (typeNode !== undefined && isTypeReferenceNode(typeNode)) {
    const typeName = typeNode.typeName;
    const name = isIdentifier(typeName) ? typeName.text : typeName.right.text;
    if (name === "WithDefault" && typeNode.typeArguments?.length === 2) {
      const defaultValueType = typeNode.typeArguments[1];
      if (
        isLiteralTypeNode(defaultValueType) &&
        isStringLiteralNode(defaultValueType.literal)
      ) {
        return defaultValueType.literal.text;
      }
    }
  }
  return undefined;
};

/** Detect ClickHouse Codec annotation on a type and return codec expression */
const handleCodec = (t: Type, checker: Checker): string | null => {
  const codecType = getTaggedType(t, checker, "_clickhouse_codec");
  if (codecType === null) {
    return null;
  }
  if (!codecType.isStringLiteralType()) {
    throw new UnsupportedFeature(
      'ClickHouseCodec must use a string literal, e.g. ClickHouseCodec<"ZSTD(3)">',
    );
  }
  return codecType.value;
};

export interface ToColumnsOptions {
  /**
   * When true, allows types with index signatures (e.g., [key: string]: any).
   * Only named properties will be extracted as columns.
   * This is useful for IngestApi where arbitrary fields should be accepted
   * and passed through to streaming functions.
   */
  allowIndexSignatures: boolean;
}

export const toColumns = (
  t: Type,
  checker: Checker,
  options: ToColumnsOptions,
): Column[] => readRowColumns(t, checker, options).columns;

/** A row type's columns, and which of them may be ordered unlike 0.3's. */
export interface RowColumns {
  readonly columns: Column[];
  /**
   * Where the order of columns comes from a mapped type over a union of keys
   * (Pick, Omit, Record; see `ColumnOrder`): `""` for the row's own columns,
   * else the path of a Nested or named-tuple column (`items`, `items[]`),
   * for its fields. ClickHouse keys and compares these by position.
   */
  readonly keyUnionOrders: readonly string[];
}

/** {@link toColumns}, with where their order may differ from 0.3's. */
export const readRowColumns = (
  t: Type,
  checker: Checker,
  options: ToColumnsOptions,
): RowColumns => {
  const walk = ColumnWalk.start(checker);
  const columns = walk.inside(t, () =>
    readColumns(t, checker, walk, options, true),
  );
  return { columns, keyUnionOrders: walk.keyUnionOrders };
};

/**
 * `t`'s columns. `t` is already marked in `walk` by the caller, which is the
 * one that knows whether `t` is a root (a row type, a JSON column's
 * interface) or a type {@link tsTypeToDataType} has marked. With
 * `notesOrder` (the row, a Nested or a named-tuple column: the ones whose
 * order ClickHouse depends on), a column order taken from a mapped type over
 * a union of keys is recorded in `walk`.
 */
const readColumns = (
  t: Type,
  checker: Checker,
  walk: ColumnWalk,
  options: ToColumnsOptions,
  notesOrder: boolean,
): Column[] => {
  // Only check for index signatures if not explicitly allowed
  if (
    !options.allowIndexSignatures &&
    checker.getIndexInfosOfType(t).length !== 0
  ) {
    throwIndexTypeError(t, checker);
  }

  const order = columnOrder(t, checker);
  if (notesOrder && order.fromKeyUnion) walk.noteKeyUnionOrder();

  return order.properties.map((prop) => {
    let declarations = prop.declarations;
    const node =
      declarations && declarations.length > 0 ?
        (declarations[0].resolve() as PropertyDeclaration | undefined)
      : undefined;
    const type =
      node !== undefined ?
        checker.getTypeOfSymbolAtLocation(prop, node)
      : checker.getTypeOfSymbol(prop);

    const isKey = hasKeyWrapping(node?.type);
    const isJwt = hasJwtWrapping(node?.type);

    const defaultExpression = handleDefaultWrapping(node?.type);

    const [nullable, annotations, dataType] = tsTypeToDataType(
      type,
      checker,
      walk.property(prop.name),
      prop.name,
      t.getSymbol()?.name || "inline_type",
      isJwt,
      node?.type,
    );

    const defaultValue = defaultExpression ?? handleDefault(type, checker);
    const materializedValue = handleMaterialized(type, checker);
    const aliasValue = handleAlias(type, checker);

    // Validate mutual exclusivity of DEFAULT, MATERIALIZED, and ALIAS
    const setCount = [defaultValue, materializedValue, aliasValue].filter(
      (v) => v != null,
    ).length;
    if (setCount > 1) {
      throw new UnsupportedFeature(
        `Column '${prop.name}' can only have one of ClickHouseDefault, ClickHouseMaterialized, or ClickHouseAlias.`,
      );
    }
    if (aliasValue != null && isKey) {
      throw new UnsupportedFeature(
        `Column '${prop.name}' cannot be a primary key when using ClickHouseAlias.`,
      );
    }

    // Extract TSDoc comment from the property
    const comment = documentationComment(prop, checker);

    return {
      name: prop.name,
      data_type: dataType,
      primary_key: isKey,
      required: !nullable,
      unique: false,
      default: defaultValue,
      materialized: materializedValue,
      alias: aliasValue,
      ttl: handleTtl(type, checker),
      codec: handleCodec(type, checker),
      annotations,
      comment,
    };
  });
};

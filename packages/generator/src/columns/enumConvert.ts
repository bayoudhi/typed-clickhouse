import type { DataEnum } from "@typed-clickhouse/lib/dataModels/dataModelTypes";
import {
  TypeFlags,
  type NumberLiteralType,
  type StringLiteralType,
  type Type,
} from "typescript/sync";
import { UnsupportedEnum } from "./unsupportedType";

export const isEnum = (t: Type): boolean => !!(t.flags & TypeFlags.EnumLiteral);

export const enumConvert = (enumType: Type): DataEnum => {
  const name = enumType.getSymbol()!.name;

  const values =
    enumType.isUnionType() ?
      // an enum is the union of the values
      enumType.getTypes()
      // unless there's only one element
    : [enumType];
  const allStrings = values.every((v) => v.isStringLiteralType());
  const allIntegers = values.every(
    (v) => v.isNumberLiteralType() && Number.isInteger(v.value),
  );

  if (!allIntegers && !allStrings) {
    throw new UnsupportedEnum(name);
  }

  const enumMember =
    allStrings ?
      values.map((v) => ({
        name: v.getSymbol()!.name,
        value: { String: (v as StringLiteralType).value },
      }))
    : values.map((v) => ({
        name: v.getSymbol()!.name,
        value: { Int: (v as NumberLiteralType).value },
      }));

  return { name, values: enumMember };
};

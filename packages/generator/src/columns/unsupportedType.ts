import type { Type } from "typescript/sync";
import { GeneratorError } from "../errors";

// The errors the column reader throws. Ported from lib's
// dataModels/dataModelTypes.ts; `UnknownType` now holds a TypeScript 7 `Type`.
// The generator never imports lib's runtime code, so the others are carried
// over unchanged rather than imported.

export class UnknownType extends Error {
  t: Type;
  fieldName: string;
  typeName: string;
  constructor(t: Type, fieldName: string, typeName: string) {
    super();
    this.t = t;
    this.fieldName = fieldName;
    this.typeName = typeName;
  }
}

export class NullType extends Error {
  fieldName: string;
  typeName: string;
  constructor(fieldName: string, typeName: string) {
    super();
    this.fieldName = fieldName;
    this.typeName = typeName;
  }
}

export class UnsupportedEnum extends Error {
  enumName: string;
  constructor(enumName: string) {
    super();
    this.enumName = enumName;
  }
}

export class UnsupportedFeature extends Error {
  featureName: string;
  constructor(featureName: string) {
    super();
    this.featureName = featureName;
  }
}

export class IndexType extends Error {
  typeName: string;
  indexSignatures: string[];

  constructor(typeName: string, indexSignatures: string[]) {
    const explanation =
      "Index signatures (e.g. [key: string]: value) are not supported in data models.";

    const suggestion =
      "Consider splitting this into separate types or using a single Record<K, V> type.";

    const signatures = `Found index signatures: ${indexSignatures.join(", ")}`;

    super(
      `${explanation}\n\nType: ${typeName}\n\n${signatures}\n\nSuggestion: ${suggestion}`,
    );

    this.typeName = typeName;
    this.indexSignatures = indexSignatures;
  }
}

// Not in lib: lib let an unresolved type through. See `tsTypeToDataType`.
export class UnresolvedType extends Error {
  fieldName: string;
  typeName: string;
  constructor(fieldName: string, typeName: string) {
    super(
      `Field '${fieldName}' in ${typeName} has a type TypeScript could not resolve. Check its imports and the spelling of its type names.`,
    );
    this.name = "UnresolvedType";
    this.fieldName = fieldName;
    this.typeName = typeName;
  }
}

// Not in lib: lib read a type that contains itself until the stack ran out.
// A GeneratorError, as the validation walk's refusal of the same type is, with
// no location: `located` in generate.ts gives it the resource's.
export class RecursiveType extends GeneratorError {
  constructor(message: string) {
    super(message, undefined);
    this.name = "RecursiveType";
  }
}

/**
 * The validation tree: a plain-data description of one row type, built by the
 * generator and turned into validators by `compileValidators`.
 *
 * It is data on purpose. The generated file holds it as an object literal, so
 * loading a project needs no compiler and no code generation at runtime.
 */

/**
 * The checks ported from typia 9.7.2's `lib/internal`, without the leading
 * underscore. Tags the generator cannot express as a plain comparison refer to
 * one of these by name.
 */
export type InternalCheckName =
  | "isFormatByte"
  | "isFormatDate"
  | "isFormatDateTime"
  | "isFormatDuration"
  | "isFormatEmail"
  | "isFormatHostname"
  | "isFormatIdnEmail"
  | "isFormatIdnHostname"
  | "isFormatIpv4"
  | "isFormatIpv6"
  | "isFormatIri"
  | "isFormatIriReference"
  | "isFormatJsonPointer"
  | "isFormatPassword"
  | "isFormatRegex"
  | "isFormatRelativeJsonPointer"
  | "isFormatTime"
  | "isFormatUri"
  | "isFormatUriReference"
  | "isFormatUriTemplate"
  | "isFormatUrl"
  | "isFormatUuid"
  | "isTypeFloat"
  | "isTypeInt32"
  | "isTypeInt64"
  | "isTypeUint32"
  | "isTypeUint64";

/** A tag check that calls one of the ported internal checks by name. */
export interface InternalCheck {
  readonly kind: "internal";
  readonly name: InternalCheckName;
  /** What a failure reports as the expected type, e.g. `number & Type<"int32">`. */
  readonly expected: string;
}

/** A tag check that is a plain expression, already compiled to a function. */
export interface ExpressionCheck {
  readonly kind: "expression";
  /** The expression as source text. Not evaluated here: `check` is the function. */
  readonly source: string;
  readonly expected: string;
  readonly check: (input: any) => boolean;
}

/**
 * The generator's view of an expression check: source text only. The generated
 * file writes the same expression out as code, which becomes `check`.
 */
export interface ExpressionSource {
  readonly kind: "expression";
  readonly source: string;
  readonly expected: string;
}

export type TagCheck<E = ExpressionCheck> = InternalCheck | E;

/** One property of an `object` node. */
export interface PropertyNode<E = ExpressionCheck> {
  readonly name: string;
  /** `name?: T`: the property may be missing or `undefined`. */
  readonly optional: boolean;
  readonly node: ValidationNode<E>;
}

export type ValidationNode<E = ExpressionCheck> =
  | {
      readonly kind: "string" | "number" | "bigint" | "boolean";
      readonly tags: readonly TagCheck<E>[];
    }
  | { readonly kind: "date" | "null" | "undefined" | "any" }
  | {
      readonly kind: "literal";
      readonly value: string | number | boolean | bigint;
    }
  | { readonly kind: "union"; readonly members: readonly ValidationNode<E>[] }
  | {
      readonly kind: "array";
      readonly element: ValidationNode<E>;
      readonly tags: readonly TagCheck<E>[];
    }
  | {
      readonly kind: "tuple";
      readonly elements: readonly ValidationNode<E>[];
      /** The `...T[]` tail, when the tuple has one. */
      readonly rest: ValidationNode<E> | undefined;
    }
  | {
      readonly kind: "object";
      readonly properties: readonly PropertyNode<E>[];
      /** The `[key: string]: T` value type, when the object has an index signature. */
      readonly index: ValidationNode<E> | undefined;
    };

import type {
  ExpressionSource,
  InternalCheckName,
  TagCheck,
} from "@typed-clickhouse/lib/validation/ir";
import {
  TypeFlags,
  TypeFormatFlags,
  type Checker,
  type Type,
} from "typescript/sync";
import { GeneratorError, type SourceLocation } from "../errors";

// Tags are typia's: an intersection member `{ "typia.tag"?: Props }` (typia's
// `TagBase<Props>`) whose Props say what the tag applies to (`target`), what
// it is (`kind`) and how to check it (`validate`, an expression over
// `$input`). They are recognised by that shape alone, wherever they are
// declared, so typia's own tags, typed-clickhouse's and a user's work alike.

/** The node kinds a tag check can sit on. */
export type TagTarget = "string" | "number" | "bigint" | "array";

/**
 * What a tag can be put on, as typia names it in a tag's `target`: the node
 * kinds that carry checks, and `boolean` and `object` for the ones that do not
 * (a boolean literal, a `Date`, an object).
 */
export type TagSubject = TagTarget | "boolean" | "object";

// lib's InternalCheckName, restated as data: the generator never loads lib's
// runtime code. The Record type makes the type check fail when lib adds or
// drops a name.
const INTERNAL_CHECK_NAMES: Readonly<Record<InternalCheckName, true>> = {
  isFormatByte: true,
  isFormatDate: true,
  isFormatDateTime: true,
  isFormatDuration: true,
  isFormatEmail: true,
  isFormatHostname: true,
  isFormatIdnEmail: true,
  isFormatIdnHostname: true,
  isFormatIpv4: true,
  isFormatIpv6: true,
  isFormatIri: true,
  isFormatIriReference: true,
  isFormatJsonPointer: true,
  isFormatPassword: true,
  isFormatRegex: true,
  isFormatRelativeJsonPointer: true,
  isFormatTime: true,
  isFormatUri: true,
  isFormatUriReference: true,
  isFormatUriTemplate: true,
  isFormatUrl: true,
  isFormatUuid: true,
  isTypeFloat: true,
  isTypeInt32: true,
  isTypeInt64: true,
  isTypeUint32: true,
  isTypeUint64: true,
};

const isInternalCheckName = (name: string): name is InternalCheckName =>
  Object.hasOwn(INTERNAL_CHECK_NAMES, name);

/** `$importInternal("<name>")($input)`: a call to one of typia's checks. */
const INTERNAL_CALL = /^\$importInternal\("([^"]*)"\)\(\$input\)$/;

const TAG_PROPERTY = "typia.tag";

/** Whether `t` is a tag: an object type with a `"typia.tag"` property. */
export const isTag = (t: Type, checker: Checker): boolean =>
  t.isObjectType() && checker.getPropertyOfType(t, TAG_PROPERTY) !== undefined;

/** The members of `type` that are tags (`type` itself, when it is one). */
export const tagMembers = (type: Type, checker: Checker): readonly Type[] =>
  (type.isIntersectionType() ? type.getTypes() : [type]).filter((member) =>
    isTag(member, checker),
  );

/**
 * The checks the tags on `type` add to a node of kind `kind`, in the order
 * the tags appear in the intersection.
 *
 * A tag's `validate` is a string, or a record keyed by target from which the
 * entry for `kind` is taken:
 * - `$importInternal("<name>")($input)` is a call to the ported check
 *   `<name>`, which must be one of lib's `InternalCheckName`s;
 * - `"true"` is no check;
 * - any other string is an expression over `$input`, as long as it does not
 *   call `$importInternal` some other way.
 *
 * A tag without a `validate` adds no check. Anything else, or a tag whose
 * `target` does not include `kind`, fails with a {@link GeneratorError} at
 * `at`: `unsupported tag <the tag's kind> on <property>`. `property` names
 * where the tags sit; it defaults to the type's text.
 */
export function readTagChecks(
  type: Type,
  checker: Checker,
  kind: TagTarget,
  at: SourceLocation,
  property?: string,
): TagCheck<ExpressionSource>[] {
  const on = property ?? typeText(type, checker);
  const checks: TagCheck<ExpressionSource>[] = [];
  for (const tag of tagMembers(type, checker)) {
    const check = tagCheck(tag, checker, kind, at, on);
    if (check !== undefined) checks.push(check);
  }
  return checks;
}

/**
 * Fails, as {@link readTagChecks} does, unless every tag on `type` fits
 * `subject` and adds no check: the node they sit on (a literal, a `Date`, an
 * object) has nowhere to put one.
 */
export function refuseTagChecks(
  type: Type,
  checker: Checker,
  subject: TagSubject,
  at: SourceLocation,
  property: string,
): void {
  for (const tag of tagMembers(type, checker)) {
    if (tagCheck(tag, checker, subject, at, property) !== undefined) {
      throw new GeneratorError(
        `unsupported tag ${tagKindOf(tag, checker)} on ${property}`,
        at,
      );
    }
  }
}

const tagCheck = (
  tag: Type,
  checker: Checker,
  kind: TagSubject,
  at: SourceLocation,
  property: string,
): TagCheck<ExpressionSource> | undefined => {
  const unsupported = (): never => {
    throw new GeneratorError(
      `unsupported tag ${tagKindOf(tag, checker)} on ${property}`,
      at,
    );
  };

  const props = propertyType(tag, TAG_PROPERTY, checker);
  const tagKind = props && propertyType(props, "kind", checker);
  if (props === undefined || !tagKind?.isStringLiteralType()) {
    return unsupported();
  }
  const targets = stringLiterals(propertyType(props, "target", checker));
  if (targets === undefined || !targets.includes(kind)) {
    return unsupported();
  }

  const validateSymbol = checker.getPropertyOfType(props, "validate");
  if (validateSymbol === undefined) return undefined;
  const validateType = checker.getTypeOfSymbol(validateSymbol);
  // `validate: undefined`, as `UniqueItems<false>` declares it.
  if (validateType.flags & TypeFlags.Undefined) return undefined;

  let validate = checker.getNonNullableType(validateType);
  if (!validate.isStringLiteralType() && validate.isObjectType()) {
    // `{ number: "...", bigint: "..." }`: the entry for this node's kind.
    const entry = propertyType(validate, kind, checker);
    if (entry === undefined) return unsupported();
    validate = entry;
  }
  if (!validate.isStringLiteralType()) return unsupported();

  const source = validate.value;
  if (source === "true") return undefined;
  const expected = `${kind === "array" ? "Array<>" : kind} & ${typeText(tag, checker)}`;
  const internal = INTERNAL_CALL.exec(source);
  if (internal !== null) {
    const name = internal[1];
    return isInternalCheckName(name) ?
        { kind: "internal", name, expected }
      : unsupported();
  }
  if (source.includes("$importInternal")) return unsupported();
  return { kind: "expression", source, expected };
};

/** A tag's `kind`, or its type's text when it has no literal kind. */
const tagKindOf = (tag: Type, checker: Checker): string => {
  const props = propertyType(tag, TAG_PROPERTY, checker);
  const kind = props && propertyType(props, "kind", checker);
  return kind?.isStringLiteralType() ? kind.value : typeText(tag, checker);
};

/** The type of `t`'s property `name` without `undefined`, if it has one. */
const propertyType = (
  t: Type,
  name: string,
  checker: Checker,
): Type | undefined => {
  const symbol = checker.getPropertyOfType(t, name);
  return symbol === undefined ? undefined : (
      checker.getNonNullableType(checker.getTypeOfSymbol(symbol))
    );
};

/** The values of a string literal type or a union of them. */
const stringLiterals = (t: Type | undefined): string[] | undefined => {
  if (t === undefined) return undefined;
  const members = t.isUnionType() ? t.getTypes() : [t];
  const values: string[] = [];
  for (const member of members) {
    if (!member.isStringLiteralType()) return undefined;
    values.push(member.value);
  }
  return values;
};

const typeText = (t: Type, checker: Checker): string =>
  checker.typeToString(t, undefined, TypeFormatFlags.NoTruncation);

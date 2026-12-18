import type {
  ExpressionSource,
  PropertyNode,
  ValidationNode,
} from "@typed-clickhouse/lib/validation/ir";
import {
  isFunctionLike,
  isParameterDeclaration,
  isPropertyAssignment,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isShorthandPropertyAssignment,
  isTypeLiteralNode,
} from "typescript/ast";
import {
  ElementFlags,
  SymbolFlags,
  TypeFlags,
  TypeFormatFlags,
  type Checker,
  type IntersectionType,
  type Symbol as TsSymbol,
  type TemplateLiteralType,
  type TupleTypeReference,
  type Type,
  type TypeReference,
} from "typescript/sync";
import { propertiesInColumnOrder } from "../columns/columnOrder";
import { GeneratorError, type SourceLocation } from "../errors";
import { isTag, readTagChecks, refuseTagChecks } from "./tags";

type Node = ValidationNode<ExpressionSource>;

/** The end of the messages for shapes a later version may support. */
const NOT_YET = "is not supported by typed-clickhouse generate yet";

/**
 * Global classes typia checked with `instanceof` (and Map and Set, which it
 * checked entry by entry). The tree has no node for them; walked as plain
 * objects, with their methods skipped, they would accept any object.
 */
const NATIVE_CLASSES: ReadonlySet<string> = new Set([
  "ArrayBuffer",
  "BigInt64Array",
  "BigUint64Array",
  "Blob",
  "Boolean",
  "DataView",
  "File",
  "Float32Array",
  "Float64Array",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "Map",
  "Number",
  "RegExp",
  "Set",
  "SharedArrayBuffer",
  "String",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "WeakMap",
  "WeakSet",
]);

/**
 * The validation tree of `type`: what typia 9's `is<T>` accepted, as data for
 * lib's `compileValidators`. The tree shapes are the ones that reproduce
 * typia's verdicts on the parity corpus (packages/lib/tests/parity).
 *
 * The walk takes each type in this order:
 * 1. a union: the union of its members (`true | false` is `boolean`);
 * 2. an intersection: its tags (see `tags.ts`) on its one base type, after
 *    dropping marker objects such as `ClickHouseDefault<"0">`, whose
 *    properties are all optional; an intersection of plain objects is one
 *    object;
 * 3. a function: `any`, since typia let any value through where a function
 *    was declared;
 * 4. an object: a tuple, an array, or a plain object with its properties
 *    (methods, accessors and `@internal` ones left out, as typia left them)
 *    and its `[key: string]` index signature;
 * 5. a primitive, a literal, a template literal (typia's regular expression)
 *    or `Date`.
 *
 * Anything else, and any tag that cannot become a check, fails with a
 * {@link GeneratorError} at `at`, as does a type TypeScript could not resolve
 * (a missing import, a misspelt name). Nothing else is skipped: a type the
 * tree cannot check is an error, never a node that accepts everything.
 */
export function toValidationNode(
  type: Type,
  checker: Checker,
  at: SourceLocation,
): ValidationNode<ExpressionSource> {
  return new Walk(checker, at).node(type, "");
}

class Walk {
  /** The id of the global `Date` interface type, if the program has one. */
  private readonly dateTypeId: number | undefined;
  /**
   * The object and intersection types the walk is inside: meeting one again
   * is a type that contains itself, whose tree would never end.
   */
  private readonly enclosing = new Set<number>();

  constructor(
    private readonly checker: Checker,
    private readonly at: SourceLocation,
  ) {
    const date = checker.resolveName(
      "Date",
      SymbolFlags.Type,
      undefined,
      false,
    );
    this.dateTypeId =
      date === undefined ? undefined : checker.getDeclaredTypeOfSymbol(date).id;
  }

  node(type: Type, path: string): Node {
    if (type.isErrorType()) {
      throw this.error(`could not resolve type of ${pathText(path)}`);
    }
    if (type.flags & TypeFlags.AnyOrUnknown) return { kind: "any" };
    if (type.isUnionType()) return this.union(type.getTypes(), path);
    if (type.isIntersectionType()) {
      return this.inside(type, path, () => this.intersection(type, path));
    }
    if (this.isFunction(type)) return { kind: "any" };
    if (type.isObjectType()) {
      return this.inside(type, path, () => this.object(type, path));
    }
    return this.scalar(type, path);
  }

  /** `build()`, with `type` marked as being walked while it runs. */
  private inside(type: Type, path: string, build: () => Node): Node {
    if (this.enclosing.has(type.id)) {
      throw this.error(
        `recursive type ${this.text(type)} on ${pathText(path)} ${NOT_YET}`,
      );
    }
    this.enclosing.add(type.id);
    try {
      return build();
    } finally {
      this.enclosing.delete(type.id);
    }
  }

  /** A union of `members`; `true` and `false` together are `boolean`. */
  private union(members: readonly Type[], path: string): Node {
    if (members.some((member) => this.isFunction(member))) {
      return this.functionUnion(members, path);
    }
    const nodes = members.map((member) => this.node(member, path));
    if (nodes.some((node) => node.kind === "any")) return { kind: "any" };
    const isBoolean = (node: Node, value: boolean | undefined = undefined) =>
      node.kind === "literal" &&
      (value === undefined ?
        typeof node.value === "boolean"
      : node.value === value);
    let merged = nodes;
    if (
      nodes.some((n) => isBoolean(n, true)) &&
      nodes.some((n) => isBoolean(n, false))
    ) {
      // `boolean` takes the place of the first of its two literals.
      merged = [];
      for (const node of nodes) {
        if (!isBoolean(node)) merged.push(node);
        else if (!merged.some((m) => m.kind === "boolean")) {
          merged.push({ kind: "boolean", tags: [] });
        }
      }
    }
    return merged.length === 1 ? merged[0] : { kind: "union", members: merged };
  }

  /**
   * A union with a function in it. typia let any value through for it when
   * the rest of the union was `null` and `undefined`, and the `undefined`
   * made the property one an array may leave out, as for any other type. A
   * union with anything more it checked with `typeof input === "function"`,
   * which the tree cannot express.
   */
  private functionUnion(members: readonly Type[], path: string): Node {
    const others = members.filter((member) => !this.isFunction(member));
    if (
      !others.every(
        (member) => member.flags & (TypeFlags.Null | TypeFlags.Undefined),
      )
    ) {
      throw this.error(
        `union of a function and other types ${this.unionText(members)} on ${pathText(path)} ${NOT_YET}`,
      );
    }
    return others.some((member) => member.flags & TypeFlags.Undefined) ?
        { kind: "union", members: [{ kind: "any" }, { kind: "undefined" }] }
      : { kind: "any" };
  }

  /**
   * typia's reading of an intersection: tags apart, the members left must be
   * all plain objects (one object, their properties merged) or come down to
   * exactly one type once the marker objects are dropped. That type carries
   * the tags.
   */
  private intersection(type: IntersectionType, path: string): Node {
    const members = type.getTypes();
    const isTagMember = members.map(isTag);
    const tags = members.filter((_, i) => isTagMember[i]);
    let bases = members.filter((_, i) => !isTagMember[i]);
    const plain = bases.map((member) => this.isPlainObject(member));

    if (tags.length === 0 && plain.every(Boolean)) {
      return this.plainObject(type, path);
    }
    if (bases.length > 1) {
      const markers = bases.filter(
        (member, i) => plain[i] && this.isMarker(member),
      );
      if (markers.length > 0 && markers.length < bases.length) {
        bases = bases.filter((member) => !markers.includes(member));
      }
    }
    if (bases.length !== 1) {
      throw this.error(
        `unsupported intersection ${this.text(type)} on ${pathText(path)}`,
      );
    }

    const base = this.node(bases[0], path);
    // typia kept a template literal's tags but never checked them.
    if (tags.length === 0 || bases[0].flags & TypeFlags.TemplateLiteral) {
      return base;
    }
    const on = pathText(path);
    switch (base.kind) {
      case "string":
      case "number":
      case "bigint":
      case "array":
        return {
          ...base,
          tags: [
            ...base.tags,
            ...readTagChecks(type, this.checker, base.kind, this.at, on),
          ],
        };
      case "literal":
        refuseTagChecks(
          type,
          this.checker,
          typeof base.value as "string" | "number" | "bigint" | "boolean",
          this.at,
          on,
        );
        return base;
      default:
        // A Date, an object, a tuple...: typia read their tags as an
        // object's, and the node has nowhere to put a check.
        refuseTagChecks(type, this.checker, "object", this.at, on);
        return base;
    }
  }

  private object(type: Type, path: string): Node {
    if (type.id === this.dateTypeId) return { kind: "date" };
    if (this.checker.isTupleType(type)) {
      return this.tuple(type as TupleTypeReference, path);
    }
    if (this.checker.isArrayType(type)) {
      const [element] = this.checker.getTypeArguments(type as TypeReference);
      return {
        kind: "array",
        element: this.node(element, `${path}[]`),
        tags: [],
      };
    }
    if (!this.isPlainObject(type) || this.isNativeClass(type)) {
      throw this.error(
        `unsupported type ${this.text(type)} on ${pathText(path)}`,
      );
    }
    return this.plainObject(type, path);
  }

  /**
   * A tuple, as typia checked it: each element at its index, an optional one
   * accepting `undefined` too, then a trailing rest. Without a rest, typia
   * checked the length was at least the required elements' and at most all
   * of them; the tree says so with one fixed-length tuple per length.
   */
  private tuple(type: TupleTypeReference, path: string): Node {
    const flags = type.getTarget().elementFlags;
    const types = this.checker.getTypeArguments(type);
    const elements: Node[] = [];
    let required = 0;
    let rest: Node | undefined;
    flags.forEach((flag, i) => {
      const elementPath = `${path}[${i}]`;
      if (flag & ElementFlags.Required && required === elements.length) {
        elements.push(this.node(types[i], elementPath));
        required++;
      } else if (flag & ElementFlags.Optional) {
        elements.push(orUndefined(this.optional(types[i], elementPath)));
      } else if (flag & ElementFlags.Rest && i === flags.length - 1) {
        rest = this.node(types[i], `${path}[]`);
      } else {
        // A variadic element or a rest in the middle: the tuple node has
        // elements at fixed indexes and a trailing rest, nothing else.
        throw this.error(
          `unsupported tuple ${this.text(type)} on ${pathText(path)}`,
        );
      }
    });
    if (rest !== undefined || required === elements.length) {
      return { kind: "tuple", elements, rest };
    }
    const lengths: Node[] = [];
    for (let length = required; length <= elements.length; length++) {
      lengths.push({
        kind: "tuple",
        elements: elements.slice(0, length),
        rest: undefined,
      });
    }
    return { kind: "union", members: lengths };
  }

  /** An object with its properties and its `[key: string]` signature. */
  private plainObject(type: Type, path: string): Node {
    const properties: PropertyNode<ExpressionSource>[] =
      propertiesInColumnOrder(type, this.checker)
        .filter((property) => this.isValidated(property))
        .map((property) => {
          const optional = (property.flags & SymbolFlags.Optional) !== 0;
          const propertyPath =
            path === "" ? property.name : `${path}.${property.name}`;
          const propertyType = this.checker.getTypeOfSymbol(property);
          return {
            name: property.name,
            optional,
            node:
              optional ?
                this.optional(propertyType, propertyPath)
              : this.node(propertyType, propertyPath),
          };
        });

    const indexInfos = this.checker.getIndexInfosOfType(type);
    const keys = indexInfos.map((info) => `[key: ${this.text(info.keyType)}]`);
    let index: Node | undefined;
    if (indexInfos.length > 1) {
      throw this.error(
        `index signatures ${keys.join(", ")} on ${pathText(path)} are not supported by typed-clickhouse generate yet`,
      );
    } else if (indexInfos.length === 1) {
      const [info] = indexInfos;
      if (!(info.keyType.flags & TypeFlags.String)) {
        throw this.error(
          `index signature ${keys[0]} on ${pathText(path)} ${NOT_YET}`,
        );
      }
      index = this.node(info.valueType, `${path}[string]`);
    }

    return { kind: "object", properties, index };
  }

  /**
   * An optional property's node. Its type has `undefined` added; the
   * property's `optional` flag already accepts that, so the node leaves it
   * out, unless `undefined` is all the type is.
   */
  private optional(type: Type, path: string): Node {
    if (!type.isUnionType()) return this.node(type, path);
    const members = type.getTypes();
    const defined = members.filter(
      (member) => !(member.flags & TypeFlags.Undefined),
    );
    return defined.length === 0 || defined.length === members.length ?
        this.node(type, path)
      : this.union(defined, path);
  }

  /**
   * Whether typia validated `property`: it skipped a method, an accessor and
   * anything else not declared as a property, and one whose doc comment has
   * an `@internal` tag.
   */
  private isValidated(property: TsSymbol): boolean {
    const [declaration] = property.declarations;
    if (
      declaration !== undefined &&
      !(
        isParameterDeclaration.Handle(declaration) ||
        isPropertyDeclaration.Handle(declaration) ||
        isPropertyAssignment.Handle(declaration) ||
        isPropertySignatureDeclaration.Handle(declaration) ||
        isTypeLiteralNode.Handle(declaration) ||
        isShorthandPropertyAssignment.Handle(declaration)
      )
    ) {
      return false;
    }
    return !property
      .getJsDocTags(this.checker)
      .some((tag) => tag.name === "internal");
  }

  private scalar(type: Type, path: string): Node {
    const flags = type.flags;
    if (flags & TypeFlags.String) return { kind: "string", tags: [] };
    // Uppercase<string> and the like: typia checked them as any string.
    if (flags & TypeFlags.StringMapping) return { kind: "string", tags: [] };
    if (flags & TypeFlags.TemplateLiteral) {
      return this.template(type as TemplateLiteralType, path);
    }
    if (flags & TypeFlags.Number) return { kind: "number", tags: [] };
    if (flags & TypeFlags.BigInt) return { kind: "bigint", tags: [] };
    if (flags & TypeFlags.Boolean) return { kind: "boolean", tags: [] };
    if (flags & TypeFlags.Null) return { kind: "null" };
    if (flags & TypeFlags.Undefined) return { kind: "undefined" };
    if (
      type.isStringLiteralType() ||
      type.isNumberLiteralType() ||
      type.isBigIntLiteralType() ||
      type.isBooleanLiteralType()
    ) {
      return { kind: "literal", value: type.value };
    }
    throw this.error(
      `unsupported type ${this.text(type)} on ${pathText(path)}`,
    );
  }

  /**
   * A template literal type as typia checked it: a string matching the
   * regular expression it built from the template (template_to_pattern).
   */
  private template(type: TemplateLiteralType, path: string): Node {
    const holes = type.getTypes();
    const pattern = type.texts
      .map(
        (text, i) =>
          escapePattern(text) +
          (i < holes.length ? this.holePattern(holes[i], type, path) : ""),
      )
      .join("");
    return {
      kind: "string",
      tags: [
        {
          kind: "expression",
          source: `RegExp(/${anchorPattern(pattern)}/).test($input)`,
          expected: this.text(type),
        },
      ],
    };
  }

  /** The pattern typia's metadata_to_pattern gave a template's `${hole}`. */
  private holePattern(
    hole: Type,
    template: TemplateLiteralType,
    path: string,
  ): string {
    if (hole.flags & (TypeFlags.String | TypeFlags.StringMapping)) {
      return STRING_PATTERN;
    }
    if (hole.flags & (TypeFlags.Number | TypeFlags.BigInt)) {
      return NUMBER_PATTERN;
    }
    if (hole.isIntersectionType()) {
      // `${string & Tag}`: typia read the one base type, tags and markers
      // apart.
      const bases = hole
        .getTypes()
        .filter(
          (member) =>
            !isTag(member) &&
            !(this.isPlainObject(member) && this.isMarker(member)),
        );
      if (bases.length === 1) {
        return this.holePattern(bases[0], template, path);
      }
    }
    throw this.error(
      `template literal type ${this.text(template)} on ${pathText(path)} ${NOT_YET}`,
    );
  }

  /**
   * typia's TypeFactory.getFunction: a type declared by a function-like node
   * (`() => void`, a method), or by a property assigned a function.
   */
  private isFunction(type: Type): boolean {
    if (!type.isObjectType()) return false;
    const declaration = type.getSymbol()?.declarations[0]?.resolve();
    if (declaration === undefined) return false;
    if (isFunctionLike(declaration)) return true;
    return (
      (isPropertyAssignment(declaration) ||
        isPropertyDeclaration(declaration)) &&
      isFunctionLike(declaration.initializer)
    );
  }

  /** An instance of one of the global {@link NATIVE_CLASSES}. */
  private isNativeClass(type: Type): boolean {
    const symbol = type.getSymbol();
    if (symbol === undefined || !NATIVE_CLASSES.has(symbol.name)) return false;
    const global = this.checker.resolveName(
      symbol.name,
      SymbolFlags.Type,
      undefined,
      false,
    );
    return global?.id === symbol.id;
  }

  /**
   * An object type that is not a tuple, an array, a `Date` or a function: a
   * row, a nested object, a record.
   */
  private isPlainObject(type: Type): boolean {
    return (
      type.isObjectType() &&
      type.id !== this.dateTypeId &&
      !this.checker.isTupleType(type) &&
      !this.checker.isArrayType(type) &&
      type.getCallSignatures().length === 0 &&
      type.getConstructSignatures().length === 0
    );
  }

  /**
   * A plain object whose properties are all optional and that has no index
   * signature, such as `{ _clickhouse_default?: "0" }`: a marker that only
   * annotates the type it is intersected with.
   */
  private isMarker(type: Type): boolean {
    return (
      this.checker.getIndexInfosOfType(type).length === 0 &&
      this.checker
        .getPropertiesOfType(type)
        .every((property) => (property.flags & SymbolFlags.Optional) !== 0)
    );
  }

  /** `members` as the union TypeScript would print. */
  private unionText(members: readonly Type[]): string {
    return members
      .map((member) => {
        const text = this.text(member);
        return this.isFunction(member) ? `(${text})` : text;
      })
      .join(" | ");
  }

  private text(type: Type): string {
    return this.checker.typeToString(
      type,
      undefined,
      TypeFormatFlags.NoTruncation,
    );
  }

  private error(message: string): GeneratorError {
    return new GeneratorError(message, this.at);
  }
}

/** A path for messages: `items[].name`, or the row itself. */
const pathText = (path: string): string =>
  path === "" ? "the row type" : path;

/** `node`, accepting `undefined` too. */
function orUndefined(node: Node): Node {
  if (node.kind === "any" || node.kind === "undefined") return node;
  const members = node.kind === "union" ? node.members : [node];
  return { kind: "union", members: [...members, { kind: "undefined" }] };
}

// typia's PatternUtil.
const STRING_PATTERN = "(.*)";
const NUMBER_PATTERN = "[+-]?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?";

/**
 * typia's PatternUtil.escape, for a template's text. Two changes that match
 * the same strings: `$` is written `\x24`, so the source never holds a
 * `$input` that is not the value, and a line break is escaped, so the source
 * stays one line.
 */
function escapePattern(text: string): string {
  return text
    .replace(/[|\\/{}()[\]^+*?.]/g, "\\$&")
    .replace(/\$/g, "\\x24")
    .replace(/-/g, "\\x2d")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * typia's PatternUtil.fix: `^` and `$` around the pattern, except at an end
 * where an unbounded `(.*)` makes the anchor pointless.
 */
function anchorPattern(pattern: string): string {
  const first = pattern.indexOf(STRING_PATTERN);
  const last = pattern.lastIndexOf(STRING_PATTERN);
  const other = (allowed: string, text: string): boolean =>
    [...text].some((ch) => ch !== allowed);
  const start = first === -1 || other("(", pattern.slice(0, first)) ? "^" : "";
  const end =
    last === -1 || other(")", pattern.slice(last + STRING_PATTERN.length)) ?
      "$"
    : "";
  return start + pattern + end;
}

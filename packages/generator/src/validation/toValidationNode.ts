import type {
  ExpressionSource,
  PropertyNode,
  ValidationNode,
} from "@typed-clickhouse/lib/validation/ir";
import {
  ElementFlags,
  SymbolFlags,
  TypeFlags,
  TypeFormatFlags,
  type Checker,
  type IntersectionType,
  type TupleTypeReference,
  type Type,
  type TypeReference,
} from "typescript/sync";
import { propertiesInColumnOrder } from "../columns/columnOrder";
import { GeneratorError, type SourceLocation } from "../errors";
import { isTag, readTagChecks, refuseTagChecks } from "./tags";

type Node = ValidationNode<ExpressionSource>;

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
 * 3. an object: a tuple, an array, or a plain object with its properties and
 *    its `[key: string]` index signature;
 * 4. a primitive, a literal or `Date`.
 *
 * Anything else, and any tag that cannot become a check, fails with a
 * {@link GeneratorError} at `at`, as does a type TypeScript could not resolve
 * (a missing import, a misspelt name). Nothing is skipped: a type the tree
 * cannot check is an error, never a node that accepts everything.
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
    if (type.isObjectType()) {
      return this.inside(type, path, () => this.object(type, path));
    }
    return this.scalar(type, path);
  }

  /** `build()`, with `type` marked as being walked while it runs. */
  private inside(type: Type, path: string, build: () => Node): Node {
    if (this.enclosing.has(type.id)) {
      throw this.error(
        `recursive type ${this.text(type)} on ${pathText(path)} is not supported`,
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
    if (tags.length === 0) return base;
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
    if (!this.isPlainObject(type)) {
      throw this.error(
        `unsupported type ${this.text(type)} on ${pathText(path)}`,
      );
    }
    return this.plainObject(type, path);
  }

  private tuple(type: TupleTypeReference, path: string): Node {
    const flags = type.getTarget().elementFlags;
    const types = this.checker.getTypeArguments(type);
    const elements: Node[] = [];
    let rest: Node | undefined;
    flags.forEach((flag, i) => {
      if (flag & ElementFlags.Required) {
        elements.push(this.node(types[i], `${path}[${i}]`));
      } else if (flag & ElementFlags.Rest && i === flags.length - 1) {
        rest = this.node(types[i], `${path}[]`);
      } else {
        // An optional element, a variadic one or a rest in the middle: the
        // tuple node has a fixed length or a trailing rest, nothing else.
        throw this.error(
          `unsupported tuple ${this.text(type)} on ${pathText(path)}`,
        );
      }
    });
    return { kind: "tuple", elements, rest };
  }

  /** An object with its properties and its `[key: string]` signature. */
  private plainObject(type: Type, path: string): Node {
    const properties: PropertyNode<ExpressionSource>[] =
      propertiesInColumnOrder(type, this.checker).map((property) => {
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
    let index: Node | undefined;
    if (indexInfos.length > 1) {
      throw this.error(
        `unsupported index signatures on ${pathText(path)}: ${this.text(type)}`,
      );
    } else if (indexInfos.length === 1) {
      const [info] = indexInfos;
      if (!(info.keyType.flags & TypeFlags.String)) {
        throw this.error(
          `unsupported index signature [key: ${this.text(info.keyType)}] on ${pathText(path)}`,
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

  private scalar(type: Type, path: string): Node {
    const flags = type.flags;
    if (flags & TypeFlags.String) return { kind: "string", tags: [] };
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

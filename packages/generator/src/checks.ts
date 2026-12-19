import {
  INTERNAL_CHECK_NAMES,
  NUMERIC_TYPE_BOUNDS,
  type InternalCheckName,
} from "@typed-clickhouse/lib/generator-runtime";
import type {
  ExpressionSource,
  TagCheck,
  ValidationNode,
} from "@typed-clickhouse/lib/validation/ir";
import { renameInput, stringLiteral } from "./expression";

type Node = ValidationNode<ExpressionSource>;
type ObjectNode = Extract<Node, { kind: "object" }>;
type TupleNode = Extract<Node, { kind: "tuple" }>;

/**
 * Code that checks a value: `code(value)` is an expression over `value`, an
 * identifier. `grouped` code is a call or is in parentheses, so `!` applies to
 * it as it is.
 */
interface Code {
  readonly code: (value: string) => string;
  readonly grouped: boolean;
}

/** How a node checks a value: it accepts every value, none, or code decides. */
type Check = "always" | "never" | Code;

/**
 * Writes validation trees as plain TypeScript functions, the yes/no check of
 * each tree written out as straight-line code. They give exactly the verdict
 * of the closures `compileValidators` builds from the same tree (lib's
 * `validation/compile.ts`), quirk for quirk; how many times they read a
 * property may differ.
 *
 * Each helper is a top-level `function $tch<N>(input: any): boolean`,
 * numbered from 0 across the writer in the order they are created: a node's
 * helper before the helpers its check calls. An object and a tuple get their
 * own helper, as does an array's element; everything else is inlined into the
 * helper that checks it. A helper reads each value it checks into a local
 * (`$0`, `$1`…), so an inlined check reads an identifier, never a property.
 *
 * A check that is always true is left out, its value not even read, and a
 * helper whose check does not depend on its argument takes none: the written
 * code has no unused local or parameter.
 *
 * A root helper returns `true` or `false`, as the closures' `is` does: an
 * object's or a tuple's always does, and another root's result is coerced
 * with `!!`, since an expression tag may return any value. Element and rest
 * helpers are only called through `every`, which reads the result as a
 * condition.
 */
export class CheckWriter {
  private readonly helpers: string[] = [];
  private callsGeneratedChecks = false;

  /**
   * Whether a helper written so far calls one of core's `generatedChecks`,
   * through {@link CHECKS_CONSTANT}: the file must then declare it.
   */
  get usesGeneratedChecks(): boolean {
    return this.callsGeneratedChecks;
  }

  /**
   * The name of the helper that checks `node`, writing it and the helpers it
   * calls. Throws the {@link renameInput} error of an expression tag that
   * cannot be written out, and then keeps none of the helpers it wrote.
   */
  rootHelper(node: Node): string {
    const written = this.helpers.length;
    const calledGeneratedChecks = this.callsGeneratedChecks;
    try {
      return node.kind === "object" || node.kind === "tuple" ?
          this.helper(node)
        : this.valueHelper(node, true);
    } catch (e) {
      this.helpers.length = written;
      this.callsGeneratedChecks = calledGeneratedChecks;
      throw e;
    }
  }

  /** Every helper written so far, as a `function` declaration, in order. */
  declarations(): string[] {
    return [...this.helpers];
  }

  /** The helper that checks `node`: an object's or a tuple's own. */
  private helper(node: Node): string {
    if (node.kind === "object") return this.objectHelper(node);
    if (node.kind === "tuple") return this.tupleHelper(node);
    return this.valueHelper(node, false);
  }

  /**
   * A one-line helper that returns `node`'s check of its argument, coerced to
   * a boolean when `boolean` is set.
   */
  private valueHelper(node: Node, boolean: boolean): string {
    const index = this.reserve();
    const name = helperName(index);
    const check = this.check(node);
    if (typeof check === "string") {
      this.helpers[index] =
        `function ${name}(): boolean { return ${check === "always"}; }`;
    } else {
      const result =
        !boolean ? check.code("input")
        : check.grouped ? `!!${check.code("input")}`
        : `!!(${check.code("input")})`;
      this.helpers[index] =
        `function ${name}(input: any): boolean { return ${result}; }`;
    }
    return name;
  }

  private objectHelper(node: ObjectNode): string {
    const index = this.reserve();
    const locals = new Locals();
    // compile.ts's rejectsArrays: typia let an array through as long as the
    // object has a required property to fail on.
    const rejectsArrays = node.properties.every(
      (property) => property.optional || acceptsUndefined(property.node),
    );
    const lines = [
      `if (typeof input !== "object" || input === null${rejectsArrays ? " || Array.isArray(input)" : ""}) return false;`,
    ];
    let ends = true;
    for (const property of node.properties) {
      const check = this.check(property.node);
      if (check === "always") continue;
      if (check === "never" && !property.optional) {
        // No value passes: the properties after it are never reached
        lines.push("return false;");
        ends = false;
        break;
      }
      const value = locals.next();
      // An optional property that is missing or undefined is not checked
      const fails =
        check === "never" ? `${value} !== undefined`
        : property.optional ? `${value} !== undefined && ${not(check, value)}`
        : not(check, value);
      lines.push(
        `const ${value} = input${accessExpression(property.name)};`,
        `if (${fails}) return false;`,
      );
    }
    if (ends && node.index !== undefined) {
      const check = this.check(node.index);
      if (check !== "always") {
        const key = locals.next();
        const value = locals.next();
        lines.push(`for (const ${key} of Object.keys(input)) {`);
        if (node.properties.length > 0) {
          const declared = node.properties.map(
            (property) => `${key} === ${stringLiteral(property.name)}`,
          );
          lines.push(`  if (${declared.join(" || ")}) continue;`);
        }
        lines.push(
          `  const ${value} = input[${key}];`,
          `  if (${value} === undefined) continue;`,
          check === "never" ? "  return false;" : (
            `  if (${not(check, value)}) return false;`
          ),
          "}",
        );
      }
    }
    if (ends) lines.push("return true;");
    return this.define(index, lines);
  }

  private tupleHelper(node: TupleNode): string {
    const index = this.reserve();
    const locals = new Locals();
    const size = node.elements.length;
    const lines = [
      `if (!Array.isArray(input)${node.rest === undefined ? ` || input.length !== ${size}` : ""}) return false;`,
    ];
    let ends = true;
    for (let i = 0; i < size; i++) {
      const check = this.check(node.elements[i]);
      if (check === "always") continue;
      if (check === "never") {
        lines.push("return false;");
        ends = false;
        break;
      }
      const value = locals.next();
      lines.push(
        `const ${value} = input[${i}];`,
        `if (${not(check, value)}) return false;`,
      );
    }
    if (ends) {
      lines.push(
        node.rest === undefined || isAlways(node.rest) ?
          "return true;"
        : `return input.slice(${size}).every(${this.helper(node.rest)});`,
      );
    }
    return this.define(index, lines);
  }

  private check(node: Node): Check {
    if (isAlways(node)) return "always";
    if (isNever(node)) return "never";
    switch (node.kind) {
      case "string":
      case "number":
      case "bigint":
      case "boolean": {
        const { kind, tags } = node;
        return expression((value) =>
          [
            `typeof ${value} === "${kind}"`,
            ...tags.map((tag) => this.tag(tag, value)),
          ].join(" && "),
        );
      }
      case "date":
        return expression((value) => `${value} instanceof Date`);
      case "null":
        return expression((value) => `${value} === null`);
      case "undefined":
        return expression((value) => `${value} === undefined`);
      case "literal": {
        const literal = node.value;
        return expression((value) => literalCheck(literal, value));
      }
      case "union": {
        // Not always (no member is) and not never (a member is not): each
        // member left is code
        const members = node.members
          .filter((member) => !isNever(member))
          .map((member) => this.check(member) as Code);
        return {
          code: (value) =>
            `(${members.map((member) => member.code(value)).join(" || ")})`,
          grouped: true,
        };
      }
      case "array": {
        const { element, tags } = node;
        const elementHelper =
          isAlways(element) ? undefined : this.helper(element);
        return expression((value) =>
          [
            `Array.isArray(${value})`,
            ...tags.map((tag) => this.tag(tag, value)),
            ...(elementHelper === undefined ?
              []
            : [`${value}.every(${elementHelper})`]),
          ].join(" && "),
        );
      }
      case "tuple":
        return call(this.tupleHelper(node));
      case "object":
        return call(this.objectHelper(node));
      case "any":
        // isAlways
        return "always";
    }
  }

  /** The check of `tag` on `value`, as an operand of `&&`. */
  private tag(tag: TagCheck<ExpressionSource>, value: string): string {
    if (tag.kind === "expression") {
      return `(${renameInput(tag.source, value)})`;
    }
    if (isNumericCheck(tag.name)) {
      // The comparisons internalChecks.ts makes, with its bounds
      const { min, max, integer } = NUMERIC_TYPE_BOUNDS[tag.name];
      return `${integer ? `Math.floor(${value}) === ${value} && ` : ""}${String(min)} <= ${value} && ${value} <= ${String(max)}`;
    }
    if (
      !INTERNAL_CHECK_NAMES.has(tag.name) ||
      !tag.name.startsWith("isFormat")
    ) {
      throw new Error(`Unknown internal check "${tag.name}"`);
    }
    this.callsGeneratedChecks = true;
    return `${CHECKS_CONSTANT}.${tag.name}(${value})`;
  }

  /** Takes the next helper's number; {@link define} writes it. */
  private reserve(): number {
    return this.helpers.push("") - 1;
  }

  /** Writes helper `index` with `lines` as its body, and returns its name. */
  private define(index: number, lines: readonly string[]): string {
    const name = helperName(index);
    this.helpers[index] = [
      `function ${name}(input: any): boolean {`,
      ...lines.map((line) => `  ${line}`),
      "}",
    ].join("\n");
    return name;
  }
}

/**
 * The constant a generated file reads core's `generatedChecks` into, once,
 * when it loads; the helpers call the format checks through it. Core's
 * CommonJS build defines each export as a getter (as does an app's bundler),
 * so calling `generatedChecks.<name>` would run that getter on every check.
 */
export const CHECKS_CONSTANT = "$tchChecks";

const helperName = (index: number): string => `$tch${index}`;

/** Whether `name` is one a helper may take: `$tch0`, `$tch1`… */
export const isHelperName = (name: string): boolean => /^\$tch\d+$/.test(name);

/** A helper's locals, `$0`, `$1`… in order. */
class Locals {
  private count = 0;

  next(): string {
    return `$${this.count++}`;
  }
}

const expression = (code: (value: string) => string): Code => ({
  code,
  grouped: false,
});

const call = (helper: string): Code => ({
  code: (value) => `${helper}(${value})`,
  grouped: true,
});

/** `check` of `value`, negated. */
const not = (check: Code, value: string): string =>
  check.grouped ? `!${check.code(value)}` : `!(${check.code(value)})`;

/** Whether every value passes `node`: `any`, or a union holding one. */
const isAlways = (node: Node): boolean =>
  node.kind === "any" || (node.kind === "union" && node.members.some(isAlways));

/** Whether no value passes `node`: a union with no member any value passes. */
const isNever = (node: Node): boolean =>
  node.kind === "union" && node.members.every(isNever);

/**
 * compile.ts's `acceptsUndefined`: `undefined`, and a union holding it. Not
 * `any`.
 */
const acceptsUndefined = (node: Node): boolean =>
  node.kind === "undefined" ||
  (node.kind === "union" && node.members.some(acceptsUndefined));

const literalCheck = (
  literal: string | number | boolean | bigint,
  value: string,
): string => {
  switch (typeof literal) {
    case "string":
      return `${value} === ${stringLiteral(literal)}`;
    case "bigint":
      // Not `<n>n`: bigint literals need an ES2020 target.
      return `typeof ${value} === "bigint" && ${value}.toString() === ${stringLiteral(literal.toString())}`;
    default:
      return `${value} === ${String(literal)}`;
  }
};

const isNumericCheck = (
  name: InternalCheckName,
): name is keyof typeof NUMERIC_TYPE_BOUNDS =>
  Object.hasOwn(NUMERIC_TYPE_BOUNDS, name);

// typia 9.7.2's _accessExpressionAsString, as compile.ts ports it: `.name`
// when it is an identifier and not a reserved word, `["name"]` otherwise.
// The name in brackets is written as emit.ts writes every string.
const RESERVED: ReadonlySet<string> = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
]);

const IDENTIFIER = /^[a-zA-Z_$][a-zA-Z_$0-9]*$/;

const accessExpression = (key: string): string =>
  !RESERVED.has(key) && IDENTIFIER.test(key) ?
    `.${key}`
  : `[${stringLiteral(key)}]`;

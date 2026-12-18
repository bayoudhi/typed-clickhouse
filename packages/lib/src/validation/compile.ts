/**
 * Turns a validation tree into the `is`, `validate` and `assert` functions of a
 * table.
 *
 * The behaviour is the behaviour of the validators typia 9.7.2 injected into
 * 0.3.x tables, because the 0.4.0 parity corpus holds 0.3.2's verdicts on
 * every row and the new validators must repeat them. The quirks are on
 * purpose (tests/parity/README.md lists them):
 *
 *   - `number` is `typeof input === "number"`, so NaN, Infinity and -0 pass;
 *   - extra properties are allowed, inherited ones are read, and class
 *     instances and `Object.create(null)` pass as objects;
 *   - an object with no required named property rejects arrays;
 *   - an index signature checks the object's own enumerable keys only, so a
 *     `Map` or a `Date` satisfies `Record<string, T>`;
 *   - array and tuple items are visited with `every`/`forEach`, which skip
 *     holes of a sparse array;
 *   - a `T | undefined` or `?` property may be missing, `T | null` may not.
 *
 * The tree is walked once, here, into a tree of closures; a row never touches
 * the tree again. No `eval`, no `new Function`: the closures are built from
 * the tree's data only, which is what lets this run on edge runtimes.
 *
 * `accessExpression` is ported from typia 9.7.2's `_accessExpressionAsString`
 * (MIT, Copyright (c) 2022 Jeongho Nam; see THIRD-PARTY-NOTICES.md), so error
 * paths read the way typia's did: `$input.a`, `$input["weird key"]`,
 * `$input.list[2]`.
 */
import type { TypiaValidators } from "../dmv2/typedBase";
import { INTERNAL_CHECKS } from "./internalChecks";
import type { TagCheck, ValidationNode } from "./ir";
import { TypeGuardError } from "./typeGuardError";

/** One failure, in the shape of typia's `IValidation.IError`. */
interface ValidationError {
  path: string;
  expected: string;
  value: unknown;
}

type Is = (input: any) => boolean;
type Check = (input: any, path: string, errors: ValidationError[]) => boolean;

interface Compiled {
  /** The pure yes/no check: what `is` runs, and `validate` runs first. */
  readonly is: Is;
  /** Reports every failure under `path` and returns whether there were none. */
  readonly check: Check;
  /** How a failure at this node names the expected type. */
  readonly expected: string;
  /** Whether `undefined` satisfies the node (a property of it is not "required"). */
  readonly acceptsUndefined: boolean;
}

interface CompiledTag {
  readonly check: (input: any) => boolean;
  readonly expected: string;
}

const RESERVED = new Set([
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
  : `[${JSON.stringify(key)}]`;

const compileTags = (tags: readonly TagCheck[]): readonly CompiledTag[] =>
  tags.map((tag) => {
    if (tag.kind === "internal") {
      const check = INTERNAL_CHECKS[tag.name];
      if (check === undefined) {
        throw new Error(`Unknown internal check "${tag.name}"`);
      }
      return { check, expected: tag.expected };
    }
    return { check: tag.check, expected: tag.expected };
  });

const passesAll = (tags: readonly CompiledTag[], input: unknown): boolean => {
  for (let i = 0; i < tags.length; i++) {
    if (!tags[i].check(input)) return false;
  }
  return true;
};

/** Reports the first tag `input` fails, and returns whether it passed them all. */
const checkTags = (
  tags: readonly CompiledTag[],
  input: unknown,
  path: string,
  errors: ValidationError[],
): boolean => {
  for (const tag of tags) {
    if (!tag.check(input)) {
      errors.push({ path, expected: tag.expected, value: input });
      return false;
    }
  }
  return true;
};

const compileScalar = (
  kind: "string" | "number" | "bigint" | "boolean",
  tagChecks: readonly TagCheck[],
): Compiled => {
  const tags = compileTags(tagChecks);
  const is: Is =
    tags.length === 0 ?
      (input) => typeof input === kind
    : (input) => typeof input === kind && passesAll(tags, input);
  return {
    is,
    check: (input, path, errors) => {
      if (typeof input !== kind) {
        errors.push({ path, expected: kind, value: input });
        return false;
      }
      return checkTags(tags, input, path, errors);
    },
    expected: kind,
    acceptsUndefined: false,
  };
};

const simple = (
  expected: string,
  is: Is,
  acceptsUndefined = false,
): Compiled => ({
  is,
  check: (input, path, errors) => {
    if (is(input)) return true;
    errors.push({ path, expected, value: input });
    return false;
  },
  expected,
  acceptsUndefined,
});

const literalName = (value: string | number | boolean | bigint): string =>
  typeof value === "string" ? JSON.stringify(value)
  : typeof value === "bigint" ? `${value}n`
  : String(value);

const compileUnion = (members: readonly ValidationNode[]): Compiled => {
  const compiled = members.map(compileNode);
  const memberIs = compiled.map((member) => member.is);
  const is: Is = (input) => {
    for (const memberCheck of memberIs) {
      if (memberCheck(input)) return true;
    }
    return false;
  };
  const expected =
    compiled.length === 0 ? "never"
    : compiled.length === 1 ? compiled[0].expected
    : `(${compiled.map((member) => member.expected).join(" | ")})`;

  // T | null | undefined: once null and undefined are ruled out, what is left
  // is one type, so report inside it rather than at the whole union, the way
  // typia does for an optional or nullable property.
  const nullish = compiled.filter((_, i) => isNullish(members[i]));
  const others = compiled.filter((_, i) => !isNullish(members[i]));
  const check: Check =
    others.length === 1 ?
      (input, path, errors) =>
        nullish.some((member) => member.is(input)) ||
        others[0].check(input, path, errors)
    : (input, path, errors) => {
        if (is(input)) return true;
        errors.push({ path, expected, value: input });
        return false;
      };

  return {
    is,
    check,
    expected,
    acceptsUndefined: compiled.some((member) => member.acceptsUndefined),
  };
};

const isNullish = (node: ValidationNode): boolean =>
  node.kind === "null" || node.kind === "undefined";

const compileArray = (
  element: ValidationNode,
  tagChecks: readonly TagCheck[],
): Compiled => {
  const item = compileNode(element);
  const tags = compileTags(tagChecks);
  const itemIs = item.is;
  // Built once so `every` is not handed a fresh closure per row
  const everyItem = (value: unknown): boolean => itemIs(value);
  const expected = `Array<${item.expected}>`;
  return {
    is: (input) =>
      Array.isArray(input) && passesAll(tags, input) && input.every(everyItem),
    check: (input, path, errors) => {
      if (!Array.isArray(input)) {
        errors.push({ path, expected, value: input });
        return false;
      }
      if (!checkTags(tags, input, path, errors)) return false;
      let ok = true;
      input.forEach((value, index) => {
        if (!item.check(value, `${path}[${index}]`, errors)) ok = false;
      });
      return ok;
    },
    expected,
    acceptsUndefined: false,
  };
};

const compileTuple = (
  elementNodes: readonly ValidationNode[],
  restNode: ValidationNode | undefined,
): Compiled => {
  const elements = elementNodes.map(compileNode);
  const rest = restNode === undefined ? undefined : compileNode(restNode);
  const size = elements.length;
  const expected = `[${[
    ...elements.map((element) => element.expected),
    ...(rest === undefined ? [] : [`...${rest.expected}[]`]),
  ].join(", ")}]`;
  const restIs = rest?.is;
  const everyRest =
    restIs === undefined ? undefined : (value: unknown) => restIs(value);

  return {
    is: (input) => {
      if (!Array.isArray(input)) return false;
      if (everyRest === undefined && input.length !== size) return false;
      for (let i = 0; i < size; i++) {
        if (!elements[i].is(input[i])) return false;
      }
      return everyRest === undefined || input.slice(size).every(everyRest);
    },
    check: (input, path, errors) => {
      if (
        !Array.isArray(input) ||
        (rest === undefined && input.length !== size)
      ) {
        errors.push({ path, expected, value: input });
        return false;
      }
      let ok = true;
      for (let i = 0; i < size; i++) {
        if (!elements[i].check(input[i], `${path}[${i}]`, errors)) ok = false;
      }
      if (!ok || rest === undefined) return ok;
      input.slice(size).forEach((value, index) => {
        if (!rest.check(value, `${path}[${size + index}]`, errors)) ok = false;
      });
      return ok;
    },
    expected,
    acceptsUndefined: false,
  };
};

const compileObject = (
  node: Extract<ValidationNode, { kind: "object" }>,
): Compiled => {
  const properties = node.properties.map((property) => ({
    name: property.name,
    optional: property.optional,
    access: accessExpression(property.name),
    compiled: compileNode(property.node),
  }));
  const index = node.index === undefined ? undefined : compileNode(node.index);
  const declared = new Set(properties.map((property) => property.name));
  // typia lets an array through the object check as long as the object has a
  // required named property to fail on; without one `[]` would pass.
  const rejectsArrays = properties.every(
    (property) => property.optional || property.compiled.acceptsUndefined,
  );
  const expected = "object";

  const isObject = (input: unknown): boolean =>
    typeof input === "object" &&
    input !== null &&
    !(rejectsArrays && Array.isArray(input));

  return {
    is: (input) => {
      if (!isObject(input)) return false;
      for (let i = 0; i < properties.length; i++) {
        const property = properties[i];
        const value = input[property.name];
        if (value === undefined && property.optional) continue;
        if (!property.compiled.is(value)) return false;
      }
      if (index !== undefined) {
        for (const key of Object.keys(input)) {
          if (declared.has(key)) continue;
          const value = input[key];
          if (value === undefined) continue;
          if (!index.is(value)) return false;
        }
      }
      return true;
    },
    check: (input, path, errors) => {
      if (!isObject(input)) {
        errors.push({ path, expected, value: input });
        return false;
      }
      let ok = true;
      for (const property of properties) {
        const value = input[property.name];
        if (value === undefined && property.optional) continue;
        if (!property.compiled.check(value, path + property.access, errors)) {
          ok = false;
        }
      }
      if (index !== undefined) {
        for (const key of Object.keys(input)) {
          if (declared.has(key)) continue;
          const value = input[key];
          if (value === undefined) continue;
          if (!index.check(value, path + accessExpression(key), errors)) {
            ok = false;
          }
        }
      }
      return ok;
    },
    expected,
    acceptsUndefined: false,
  };
};

const compileNode = (node: ValidationNode): Compiled => {
  switch (node.kind) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return compileScalar(node.kind, node.tags);
    case "date":
      return simple("Date", (input) => input instanceof Date);
    case "null":
      return simple("null", (input) => input === null);
    case "undefined":
      return simple("undefined", (input) => input === undefined, true);
    case "any":
      return simple("any", () => true);
    case "literal": {
      const { value } = node;
      return simple(literalName(value), (input) => input === value);
    }
    case "union":
      return compileUnion(node.members);
    case "array":
      return compileArray(node.element, node.tags);
    case "tuple":
      return compileTuple(node.elements, node.rest);
    case "object":
      return compileObject(node);
    default: {
      const unknownNode: never = node;
      throw new Error(
        `Unknown validation node kind "${(unknownNode as { kind: string }).kind}"`,
      );
    }
  }
};

const ROOT = "$input";

/**
 * Compiles a validation tree into validators for the row type it describes.
 * The tree is read once, here; the returned functions never look at it again.
 *
 * - `is` is the plain yes/no check.
 * - `validate` returns `{ success: true, data }`, or `{ success: false, errors,
 *   data }` with one entry per failing value, in the order typia listed them,
 *   and the input as `data`, as typia 9.7.2's `IValidation.IFailure` has it.
 * - `assert` returns the input, or throws a `TypeGuardError` for the first
 *   failure.
 */
export function compileValidators<T>(
  node: ValidationNode,
): Required<TypiaValidators<T>> {
  const root = compileNode(node);

  const collect = (input: unknown): ValidationError[] => {
    const errors: ValidationError[] = [];
    root.check(input, ROOT, errors);
    if (errors.length === 0) {
      // `is` refused the value but no node said why. The two are built from
      // the same tree, so this should not happen; never report a success `is`
      // would not.
      errors.push({ path: ROOT, expected: root.expected, value: input });
    }
    return errors;
  };

  return {
    is: (input: unknown): input is T => root.is(input),
    validate: (input: unknown) =>
      root.is(input) ?
        { success: true, data: input as T }
      : { success: false, errors: collect(input), data: input as T },
    assert: (input: unknown): T => {
      if (root.is(input)) return input as T;
      throw new TypeGuardError(collect(input)[0]);
    },
  };
}

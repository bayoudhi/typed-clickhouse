import type {
  ExpressionCheck,
  ExpressionSource,
  TagCheck,
  ValidationNode,
} from "../../../lib/src/validation";

/**
 * The tree the runtime takes: each expression's source turned into the
 * function the generated file would write out for it.
 */
export function toRuntimeNode(
  node: ValidationNode<ExpressionSource>,
): ValidationNode {
  const tag = (check: TagCheck<ExpressionSource>): TagCheck<ExpressionCheck> =>
    check.kind === "internal" ?
      check
    : {
        ...check,
        check: new Function(
          "input",
          "return " + check.source.replaceAll("$input", "input"),
        ) as (input: any) => boolean,
      };
  switch (node.kind) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return { kind: node.kind, tags: node.tags.map(tag) };
    case "array":
      return {
        kind: "array",
        element: toRuntimeNode(node.element),
        tags: node.tags.map(tag),
      };
    case "tuple":
      return {
        kind: "tuple",
        elements: node.elements.map(toRuntimeNode),
        rest: node.rest === undefined ? undefined : toRuntimeNode(node.rest),
      };
    case "object":
      return {
        kind: "object",
        properties: node.properties.map((property) => ({
          ...property,
          node: toRuntimeNode(property.node),
        })),
        index: node.index === undefined ? undefined : toRuntimeNode(node.index),
      };
    case "union":
      return { kind: "union", members: node.members.map(toRuntimeNode) };
    default:
      return node;
  }
}

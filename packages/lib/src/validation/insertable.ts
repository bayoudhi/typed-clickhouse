import type { Column } from "../dataModels/dataModelTypes";
import type { ValidationNode } from "./ir";

/**
 * The validation tree for `Insertable<T>`, derived from the tree for `T`:
 * ALIAS and MATERIALIZED columns are computed by ClickHouse, so an insert does
 * not supply them and their properties are dropped; DEFAULT columns have a
 * value to fall back on, so their properties become optional.
 *
 * Only the row's own properties change. A nested object that happens to have a
 * property of the same name is left alone. A column that is both computed and
 * defaulted counts as computed. The node it is given is not modified.
 */
export function toInsertableNode(
  node: ValidationNode,
  columns: readonly Column[],
): ValidationNode {
  const computed = new Set<string>(
    columns
      .filter((column) => column.alias != null || column.materialized != null)
      .map((column) => column.name),
  );
  const defaults = new Set<string>(
    columns.filter((column) => column.default != null).map((c) => c.name),
  );

  const patch = (current: ValidationNode): ValidationNode => {
    switch (current.kind) {
      case "object":
        return {
          ...current,
          properties: current.properties
            .filter((property) => !computed.has(property.name))
            .map((property) =>
              defaults.has(property.name) && !property.optional ?
                { ...property, optional: true }
              : property,
            ),
        };
      case "union":
        return { ...current, members: current.members.map(patch) };
      default:
        return current;
    }
  };

  return patch(node);
}

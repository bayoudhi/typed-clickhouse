import type { Column } from "../dataModels/dataModelTypes";
import type { ValidationNode } from "../validation/ir";

/**
 * What the generated file holds for a table: the key it is registered under,
 * its columns and the validation tree for its row type. `OlapTable` is built
 * from one of these.
 *
 * `__row` is a phantom, never set and never read. It makes `T` invariant, so a
 * `GeneratedTable<A>` cannot be handed to a table declared for another row
 * type `B` just because the two happen to have compatible fields.
 */
export interface GeneratedTable<T> {
  readonly kind: "table";
  readonly key: string;
  readonly columns: readonly Column[];
  readonly validation: ValidationNode;
  readonly __row?: (row: T) => T;
}

/** What the generated file holds for a view or materialized view's row type. */
export interface GeneratedView<T> {
  readonly kind: "view";
  readonly key: string;
  readonly columns: readonly Column[];
  readonly __row?: (row: T) => T;
}

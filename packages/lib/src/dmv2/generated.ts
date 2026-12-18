import type { CompactColumn } from "../dataModels/compactColumns";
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
  readonly columns: readonly CompactColumn[];
  readonly validation: ValidationNode;
  readonly __row?: (row: T) => T;
}

/** What the generated file holds for a view or materialized view's row type. */
export interface GeneratedView<T> {
  readonly kind: "view";
  readonly key: string;
  readonly columns: readonly CompactColumn[];
  readonly __row?: (row: T) => T;
}

/**
 * A table or materialized view was built without the entry the generated file
 * holds for it, or with another key's entry. Both mean `tch.generated.ts` and
 * the constructor call disagree, and re-running the generator is the way to
 * find out which one is stale.
 */
export class GeneratedMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeneratedMetadataError";
  }
}

/**
 * Checks that `generated` is the entry for `key` and returns it.
 * @internal
 */
export function requireGenerated<E extends { readonly key: string }>(
  resource: "OlapTable" | "MaterializedView",
  key: string,
  generated: E | undefined,
): E {
  if (generated === undefined || generated === null) {
    throw new GeneratedMetadataError(
      `${resource} "${key}" has no generated metadata. ` +
        `Run \`typed-clickhouse generate models\` and pass models["${key}"] ` +
        `as the last constructor argument.`,
    );
  }
  if (generated.key !== key) {
    throw new GeneratedMetadataError(
      `${resource} "${key}" was given models["${generated.key}"]. ` +
        `Pass models["${key}"].`,
    );
  }
  return generated;
}

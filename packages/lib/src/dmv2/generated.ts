import type { CompactColumn } from "../dataModels/compactColumns";
import { INTERNAL_CHECKS } from "../validation/internalChecks";
import type { InternalCheckName, ValidationNode } from "../validation/ir";

/**
 * The checks the validation tree's `internal` tags name, by name. A generated
 * row check calls the format checks (the regular expressions) through this, so
 * it and the closures built from the tree run the same code. It is the
 * library's own table, not a copy.
 */
export const generatedChecks: Readonly<
  Record<InternalCheckName, (input: unknown) => boolean>
> = INTERNAL_CHECKS;

/**
 * What the generated file holds for a table: the key it is registered under,
 * its columns, the validation tree for its row type and, from 0.4.1, a check
 * for it written out as code. `OlapTable` is built from one of these.
 *
 * `is` and `insertIs` are the yes/no check for `T` and for `Insertable<T>`.
 * They are what a row meets first: only a row they refuse is walked through
 * the tree, which is where the error messages come from. An entry from a 0.4.0
 * generated file has neither, and the table falls back to the tree.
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
  readonly is?: (input: unknown) => boolean;
  /** Only written when the check for an insert differs from `is`. */
  readonly insertIs?: (input: unknown) => boolean;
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

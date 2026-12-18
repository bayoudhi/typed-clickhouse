/**
 * @fileoverview What the generator (packages/generator) takes from the library
 * when it writes a generated file: the tree transform the library applies to
 * build the insert validators, the column compaction the library undoes, the
 * numeric ranges and the names of the internal checks. Taking them from here
 * keeps the written file and the validators built at run time on the same
 * definitions.
 *
 * Imports only pure modules: nothing here loads the ClickHouse client.
 *
 * @module generator-runtime
 */

export { compactColumns } from "./dataModels/compactColumns";
export type { InternalCheckName } from "./validation/ir";
export {
  INTERNAL_CHECK_NAMES,
  NUMERIC_TYPE_BOUNDS,
} from "./validation/internalChecks";
export { toInsertableNode } from "./validation/insertable";

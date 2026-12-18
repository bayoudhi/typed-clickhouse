import { expandColumns } from "../dataModels/compactColumns";
import { Column } from "../dataModels/dataModelTypes";
import { lazyValidators } from "../validation/lazy";
import type { GeneratedTable } from "./generated";
import { getSourceFileInfo } from "./utils/stackTrace";

/**
 * The validation functions built for a row type.
 */
export interface TypiaValidators<T> {
  /** Returns { success: boolean, data?: T, errors?: any[] } */
  validate?: (data: unknown) => { success: boolean; data?: T; errors?: any[] };
  /** Throws on validation failure, returns T on success */
  assert?: (data: unknown) => T;
  /** Returns boolean indicating if data matches type T */
  is?: (data: unknown) => data is T;
}

/**
 * Base class for all typed the library dmv2 resources (OlapTable, Stream, etc.).
 * Handles the storage of the schema information (the Column array and the
 * validators built from the validation tree) taken from the generated file.
 *
 * @template T The data type (interface or type alias) defining the schema of the resource.
 * @template C The specific configuration type for the resource (e.g., OlapConfig, StreamConfig).
 */
export class TypedBase<T, C> {
  /** The name assigned to this resource instance. */
  name: string;

  /** A dictionary mapping column names (keys of T) to their Column definitions. */
  columns: {
    [columnName in keyof Required<T>]: Column;
  };
  /** An array containing the Column definitions for this resource. */
  columnArray: Column[];

  /** The configuration object specific to this resource type. */
  config: C;

  /**
   * Validation functions for type T. Rows the generated check accepts never
   * touch the validation tree; the first row it refuses compiles the tree.
   */
  validators?: TypiaValidators<T>;

  /** Optional metadata for the resource, always present as an object. */
  metadata!: { [key: string]: any };

  /**
   * @internal Constructor intended for internal use by subclasses.
   *
   * @param name The name for the resource instance.
   * @param config The configuration object for the resource.
   * @param generated The generated file's entry for this resource: its columns
   *   and the validation tree for its row type T.
   */
  constructor(name: string, config: C, generated: GeneratedTable<T>) {
    this.columnArray = expandColumns(generated.columns);
    const columnsObj = {} as any;
    this.columnArray.forEach((column) => {
      columnsObj[column.name] = column;
    });
    this.columns = columnsObj;

    this.name = name;
    this.config = config;
    this.validators = lazyValidators<T>(generated.is, generated.validation);

    // Always ensure metadata is an object and attach stackTrace (last 10 lines only)
    this.metadata =
      (config as any)?.metadata ? { ...(config as any).metadata } : {};

    if (!this.metadata.source) {
      const stack = new Error().stack;
      if (stack) {
        const info = getSourceFileInfo(stack);
        this.metadata.source = { file: info.file, line: info.line };
      }
    }
  }
}

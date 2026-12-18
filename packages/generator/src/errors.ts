/** Where in the user's project a problem was found. */
export interface SourceLocation {
  /** POSIX path, relative to the project root. */
  readonly file: string;
  /** 1-based line number. */
  readonly line: number;
}

/** A problem the generator reports to the user, with where it was found. */
export class GeneratorError extends Error {
  constructor(
    message: string,
    readonly location: SourceLocation | undefined,
  ) {
    super(message);
    this.name = "GeneratorError";
  }
}

/** Something the user should know about a resource, at the resource. */
export interface GeneratorWarning {
  readonly message: string;
  readonly location: SourceLocation;
}

/** `warning` as printed: `<file>:<line>: warning: <message>`, one line. */
export function formatWarning({ location, message }: GeneratorWarning): string {
  return `${location.file}:${location.line}: warning: ${message}`;
}

/** The end of the messages for shapes a later version may support. */
export const NOT_YET = "is not supported by typed-clickhouse generate yet";

/**
 * What both walks (the column reader and the validation tree) say of a type
 * that contains itself: it has no finite list of columns, and no tree that
 * ends. `type` is the type as TypeScript prints it, `path` where in the row
 * it was met again (`items[].children`).
 */
export function recursiveTypeMessage(type: string, path: string): string {
  return `recursive type ${type} on ${path} ${NOT_YET}`;
}

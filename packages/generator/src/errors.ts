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

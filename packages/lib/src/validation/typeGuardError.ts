/**
 * Thrown by a table's `assert` validator when a value does not match its row
 * type. It carries the first failure only: the path to the offending value
 * (`$input.items[2].name`), the type that was expected there, and the value.
 */
export class TypeGuardError extends Error {
  readonly path: string;
  readonly expected: string;
  readonly value: unknown;

  constructor(props: {
    readonly path: string;
    readonly expected: string;
    readonly value: unknown;
  }) {
    super(`invalid type on ${props.path}, expect to be ${props.expected}`);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "TypeGuardError";
    this.path = props.path;
    this.expected = props.expected;
    this.value = props.value;
  }
}

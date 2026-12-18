import type { TypiaValidators } from "../dmv2/typedBase";
import { compileValidators } from "./compile";
import type { ValidationNode } from "./ir";

/**
 * Validators that run the table's generated check first and compile the
 * validation tree into closures only when a row fails it.
 *
 * A row the generated check accepts is a valid row: `validate` answers
 * `{ success: true, data }` and `assert` returns the row, neither touching the
 * tree. A row it refuses is handed to the closures, which hold the error
 * messages and the paths, so a failure reports exactly what `compileValidators`
 * reports. The closures are compiled once, on that first failure, and never
 * when every row is good. That keeps loading a project cheap: a generated file
 * with a hundred tables compiles none of them until a row is refused.
 *
 * When the entry carries no generated check (a 0.4.0 file), `is` is the
 * closures' too, so the first call of any of the three compiles the tree.
 *
 * The generated check and the tree must agree on every value: the generator
 * writes both from the same row type.
 *
 * @param is The generated check, or `undefined` for an entry without one.
 * @param tree The validation tree the closures are compiled from.
 * @param compile How a tree becomes closures. Replaceable so a test can count
 *   compilations.
 */
export function lazyValidators<T>(
  is: ((input: unknown) => boolean) | undefined,
  tree: ValidationNode,
  compile: (
    node: ValidationNode,
  ) => Required<TypiaValidators<T>> = compileValidators<T>,
): Required<TypiaValidators<T>> {
  let compiled: Required<TypiaValidators<T>> | undefined;
  const closures = (): Required<TypiaValidators<T>> => {
    if (compiled === undefined) compiled = compile(tree);
    return compiled;
  };

  if (is === undefined) {
    return {
      is: (input: unknown): input is T => closures().is(input),
      validate: (input: unknown) => closures().validate(input),
      assert: (input: unknown): T => closures().assert(input),
    };
  }

  return {
    is: is as (input: unknown) => input is T,
    validate: (input: unknown) =>
      is(input) ?
        { success: true, data: input as T }
      : closures().validate(input),
    assert: (input: unknown): T =>
      is(input) ? (input as T) : closures().assert(input),
  };
}

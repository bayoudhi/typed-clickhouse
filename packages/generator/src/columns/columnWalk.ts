import { TypeFormatFlags, type Checker, type Type } from "typescript/sync";
import { NOT_YET, recursiveTypeMessage } from "../errors";
import { RecursiveType } from "./unsupportedType";

/**
 * Where the column reader is in a row type. Not in lib, where a type that
 * contained itself was read until the stack ran out.
 *
 * `enclosing` holds the types the reader is inside (an object, an array, a
 * map, a union, an intersection), shared by every step of one read: meeting
 * one again is a type that contains itself, whose columns would never end. A
 * type is told by the checker's identity of it (`Type.id`), not by its name,
 * so two types sharing a name are two types, and one type used twice side by
 * side is not met "again": it leaves the set when its columns are done.
 *
 * `path` is where the reader is, for messages: `items[].name`.
 *
 * `keyUnionOrders`, also shared, collects the paths whose columns take their
 * order from a mapped type over a union of keys (see `ColumnOrder`).
 */
export class ColumnWalk {
  private constructor(
    private readonly checker: Checker,
    readonly path: string,
    private readonly enclosing: Set<number>,
    private readonly orders: string[],
  ) {}

  /** The start of a read of one row type. */
  static start(checker: Checker): ColumnWalk {
    return new ColumnWalk(checker, "", new Set(), []);
  }

  /** The walk one property further: `items`, then `items.name`. */
  property(name: string): ColumnWalk {
    const path = this.path === "" ? name : `${this.path}.${name}`;
    return new ColumnWalk(this.checker, path, this.enclosing, this.orders);
  }

  /** The walk into the elements of an array (`[]`) or the values of a map. */
  index(key: string): ColumnWalk {
    return new ColumnWalk(
      this.checker,
      `${this.path}[${key}]`,
      this.enclosing,
      this.orders,
    );
  }

  /**
   * Records that the columns read here take their order from a mapped type
   * over a union of keys.
   */
  noteKeyUnionOrder(): void {
    this.orders.push(this.path);
  }

  /** The paths {@link noteKeyUnionOrder} recorded so far, `""` the row's own. */
  get keyUnionOrders(): readonly string[] {
    return [...this.orders];
  }

  /**
   * `read()`, with `type` marked as being read while it runs. Fails with a
   * {@link RecursiveType} when `type` is already being read, or when reads
   * nest {@link MAX_NESTING} deep: a generic type that builds a new type from
   * itself at every level (`interface Box<T> { inner: Box<T[]> }`) never meets
   * the same type twice.
   */
  inside<T>(type: Type, read: () => T): T {
    if (this.enclosing.has(type.id)) {
      throw new RecursiveType(
        recursiveTypeMessage(
          this.checker.typeToString(
            type,
            undefined,
            TypeFormatFlags.NoTruncation,
          ),
          this.path === "" ? "the row type" : this.path,
        ),
      );
    }
    if (this.enclosing.size >= MAX_NESTING) {
      throw new RecursiveType(
        `recursive type nested more than ${MAX_NESTING} levels deep on ${elide(this.path)} ${NOT_YET}`,
      );
    }
    this.enclosing.add(type.id);
    try {
      return read();
    } finally {
      this.enclosing.delete(type.id);
    }
  }
}

/**
 * How many types a read may be inside at once. A row type nests a handful (a
 * nested object, its array, its map); a hundred is a type that does not end.
 */
const MAX_NESTING = 100;

/** `path`, cut in the middle when it is long enough to bury the message. */
const elide = (path: string): string =>
  path.length <= 80 ? path : `${path.slice(0, 40)} ... ${path.slice(-30)}`;

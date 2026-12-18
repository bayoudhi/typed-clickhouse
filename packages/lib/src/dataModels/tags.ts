/**
 * The tag types models annotate their fields with (`string & tags.Format<"uuid">`).
 *
 * Copied unchanged from typia 9.7.2 (`lib/tags/TagBase.d.ts`, `Format.d.ts`,
 * `Type.d.ts` and `Pattern.d.ts`), apart from this header, the imports between
 * the four files and the `export {};` that ended two of them: they are one
 * module here. MIT, Copyright (c) 2022 Jeongho Nam; see THIRD-PARTY-NOTICES.md.
 * The licence text:
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * The property is named `"typia.tag"` on purpose. The generator recognises a
 * tag by that property alone, so a model that still imports typia's tags and
 * one that imports these produce the same validators.
 */

/* eslint-disable @typescript-eslint/no-namespace */

/**
 * Base type for all validation tags in typia.
 *
 * TagBase provides the foundation for all typia's validation tags. It attaches
 * metadata to TypeScript types that typia's transformer processes at
 * compile-time to generate optimized runtime validation code.
 *
 * @author Jeongho Nam - https://github.com/samchon
 * @example
 *   ```typescript
 *   // Custom tag example
 *   type MyCustomTag<Value extends number> = TagBase<{
 *   target: "number";
 *   kind: "MyCustom";
 *   value: Value;
 *   validate: `$input === ${Value}`;
 *   }>;
 *   ```
 *
 * @template Props - Tag properties that define validation behavior
 */
export type TagBase<Props extends TagBase.IProps<any, any, any, any, any, any>> = {
    /**
     * This is a dummy property for compilation.
     *
     * It does not mean anything in runtime.
     */
    "typia.tag"?: Props;
};
export declare namespace TagBase {
    /**
     * Properties interface for validation tags.
     *
     * @author Jeongho Nam - https://github.com/samchon
     */
    interface IProps<Target extends "boolean" | "bigint" | "number" | "string" | "array" | "object", Kind extends string, Value extends boolean | bigint | number | string | undefined, Validate extends string | {
        [key in Target]?: string;
    }, Exclusive extends boolean | string[], Schema extends object | undefined> {
        /**
         * Target type.
         *
         * If user tries to adapt this tag to a different type, it would be a
         * compile error.
         *
         * For example, you've configured target type as `string`, but user adapted
         * it onto a `number` type (`number & YourCustomTag<Value>`), then it would
         * be blocked by TypeScript compiler.
         */
        target: Target;
        /** What kind of tag is this? */
        kind: Kind;
        /** Value to be configured by user. */
        value: Value;
        /**
         * Validation script.
         *
         * This script would be inserted into the generated validation function. In
         * here script, target variable name must be `$input`. The variable name
         * `$input` would be transformed to the suitable when compilation.
         *
         * Also, If you've take a mistake on this script, compile error would be
         * occurred. So, define it with confidence. Compiler will block all your
         * mistakes.
         */
        validate?: Validate;
        /**
         * Exclusive option.
         *
         * If this property configured as `true`, same {@link kind} tag cannot be
         * duplicated in the target type. Otherwise, if you've configured this
         * property as string array, all of the {@link kind} value assigned tags
         * cannot be compatible in the target type.
         *
         * @default false
         */
        exclusive?: Exclusive | string[];
        /** Additional schema info assigned to the {@link IJsonSchema} object. */
        schema?: Schema;
    }
}
/**
 * String format constraint tag.
 *
 * Validates strings against predefined formats for common use cases. This tag
 * provides built-in validation for standard string formats without needing to
 * write custom regular expressions.
 *
 * Examples:
 *
 * ```ts
 * Type Email = string & Format<"email">; // user@example.com
 * Type WebURL = string & Format<"url">; // https://example.com
 * Type DateTime = string & Format<"date-time">; // 2024-01-15T10:30:00Z
 * ```
 *
 * Supported formats include:
 *
 * - Network: email, url, hostname, ipv4, ipv6, uri
 * - Identifiers: uuid, byte, password
 * - Date/Time: date, time, date-time, duration
 * - Data: json-pointer, regex
 * - Internationalized: idn-email, idn-hostname, iri
 *
 * Note: This tag is mutually exclusive with the Pattern tag. You cannot use
 * both Format and Pattern on the same type.
 *
 * @author Jeongho Nam - https://github.com/samchon
 */
export type Format<Value extends Format.Value> = TagBase<{
    target: "string";
    kind: "format";
    value: Value;
    validate: `$importInternal("isFormat${PascalizeString<Value>}")($input)`;
    exclusive: ["format", "pattern"];
    schema: {
        format: Value;
    };
}>;
export declare namespace Format {
    type Value = "byte" | "password" | "regex" | "uuid" | "email" | "hostname" | "idn-email" | "idn-hostname" | "iri" | "iri-reference" | "ipv4" | "ipv6" | "uri" | "uri-reference" | "uri-template" | "url" | "date-time" | "date" | "time" | "duration" | "json-pointer" | "relative-json-pointer";
}
type PascalizeString<Key extends string> = Key extends `-${infer R}` ? `${PascalizeString<R>}` : Key extends `${infer _F}-${infer _R}` ? PascalizeSnakeString<Key> : Capitalize<Key>;
type PascalizeSnakeString<Key extends string> = Key extends `-${infer R}` ? PascalizeSnakeString<R> : Key extends `${infer F}${infer M}-${infer R}` ? `${Uppercase<F>}${Lowercase<M>}${PascalizeSnakeString<R>}` : Key extends `${infer F}${infer R}` ? `${Uppercase<F>}${Lowercase<R>}` : Key;
/**
 * Type tag for specifying numeric bit-width representations.
 *
 * Constrains numeric types to specific bit-width formats used in systems
 * programming and protocol buffers. Ensures numbers conform to
 * platform-specific representations.
 *
 * Supported types:
 *
 * - `int32`: 32-bit signed integer (-2^31 to 2^31-1)
 * - `uint32`: 32-bit unsigned integer (0 to 2^32-1)
 * - `int64`: 64-bit signed integer (supports both bigint and number)
 * - `uint64`: 64-bit unsigned integer (supports both bigint and number)
 * - `float`: 32-bit floating point (single precision)
 * - `double`: 64-bit floating point (double precision, default JS number)
 *
 * @author Jeongho Nam - https://github.com/samchon
 * @example
 *   ```typescript
 *   type Score = number & Type<"int32">;      // -2,147,483,648 to 2,147,483,647
 *   type UserId = number & Type<"uint32">;    // 0 to 4,294,967,295
 *   type FileSize = bigint & Type<"int64">;   // Large file sizes
 *   type Coordinate = number & Type<"double">; // High precision coordinates
 *   ```
 *
 * @template Value - The numeric type representation
 */
export type Type<Value extends "int32" | "uint32" | "int64" | "uint64" | "float" | "double"> = TagBase<{
    target: Value extends "int64" | "uint64" ? "bigint" | "number" : "number";
    kind: "type";
    value: Value;
    validate: Value extends "int32" ? `$importInternal("isTypeInt32")($input)` : Value extends "uint32" ? `$importInternal("isTypeUint32")($input)` : Value extends "int64" ? {
        number: `$importInternal("isTypeInt64")($input)`;
        bigint: `true`;
    } : Value extends "uint64" ? {
        number: `$importInternal("isTypeUint64")($input)`;
        bigint: `BigInt(0) <= $input`;
    } : Value extends "float" ? `$importInternal("isTypeFloat")($input)` : `true`;
    exclusive: true;
    schema: Value extends "uint32" | "uint64" ? {
        type: "integer";
        minimum: 0;
    } : {
        type: Value extends "int32" | "uint32" | "int64" | "uint64" ? "integer" : "number";
    };
}>;
/**
 * String pattern (regular expression) constraint tag.
 *
 * Validates that a string matches a specified regular expression pattern. Use
 * this tag to enforce custom string formats through regex validation.
 *
 * Examples:
 *
 * ```ts
 * type PhoneNumber = string & Pattern<"^\d{3}-\d{3}-\d{4}$">; // 123-456-7890
 * type HexColor = string & Pattern<"^#[0-9A-Fa-f]{6}$">; // #FF5733
 * ```
 *
 * Note: This tag is mutually exclusive with the Format tag. You cannot use both
 * Pattern and Format on the same type.
 *
 * @author Jeongho Nam - https://github.com/samchon
 */
export type Pattern<Value extends string> = TagBase<{
    target: "string";
    kind: "pattern";
    value: Value;
    validate: `RegExp("${Serialize<Value>}").test($input)`;
    exclusive: ["format", "pattern"];
    schema: {
        pattern: Value;
    };
}>;
type Serialize<T extends string, Output extends string = ""> = string extends T ? never : T extends "" ? Output : T extends `${infer P}${infer R}` ? Serialize<R, `${Output}${P extends keyof Escaper ? Escaper[P] : P}`> : never;
type Escaper = {
    '"': '\\"';
    "\\": "\\\\";
    "\b": "\\b";
    "\f": "\\f";
    "\n": "\\n";
    "\r": "\\r";
    "\t": "\\t";
};

// Everything above is typia's. What follows is not.
//
// typia exports the four tags as one namespace, `tags`, so that a model can
// write `string & tags.Format<"uuid">`. It is declared here, apart from the
// copy above, and not re-exported with `export * as tags`: the declaration
// bundler turns a re-exported namespace into values for the two tags that have
// a namespace of their own (`Format` and `TagBase`), and `tags.Format<...>`
// stops being a type in the published declarations. For the same reason there
// is no `import X = Format`, which that bundler refuses. Each member is a
// generic type over a helper declared above it, because inside the namespace
// `Format` is the member itself.
type FormatTag<Value extends Format.Value> = Format<Value>;
type PatternTag<Value extends string> = Pattern<Value>;
type TagBaseTag<Props extends TagBase.IProps<any, any, any, any, any, any>> =
  TagBase<Props>;
type TypeTag<
  Value extends "int32" | "uint32" | "int64" | "uint64" | "float" | "double",
> = Type<Value>;

export declare namespace tags {
  type Format<Value extends Format.Value> = FormatTag<Value>;
  type Pattern<Value extends string> = PatternTag<Value>;
  type TagBase<Props extends TagBase.IProps<any, any, any, any, any, any>> =
    TagBaseTag<Props>;
  type Type<
    Value extends "int32" | "uint32" | "int64" | "uint64" | "float" | "double",
  > = TypeTag<Value>;
}

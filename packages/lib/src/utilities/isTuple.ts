/**
 * Copied unchanged from typia 9.7.2 (`lib/typings/IsTuple.d.ts`), apart from this
 * header. MIT, Copyright (c) 2022 Jeongho Nam; see THIRD-PARTY-NOTICES.md.
 */

export type IsTuple<T extends readonly any[] | {
    length: number;
}> = [
    T
] extends [never] ? false : T extends readonly any[] ? number extends T["length"] ? false : true : false;

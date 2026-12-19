/**
 * The checks the validation tree refers to by name (`InternalCheckName`).
 *
 * Ported from typia 9.7.2 (`lib/internal/_is*.js`, MIT, Copyright (c) 2022
 * Jeongho Nam; see THIRD-PARTY-NOTICES.md). Every regular expression and
 * range is copied unchanged, because the 0.4.0 validators must give the same
 * verdict as the typia ones did on every value: the parity corpus under
 * tests/parity pins the quirks (a regex-only `date` accepts `2026-02-30`, the
 * 64-bit bounds are compared as doubles, ...). Do not tidy them.
 */

/* eslint-disable no-useless-escape, no-control-regex */

import type { InternalCheckName } from "./ir";

const FORMAT_BYTE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/gm;
export const FORMAT_DATE =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
export const FORMAT_DATE_TIME =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])(T|\s)([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/i;
const FORMAT_DURATION =
  /^P(?!$)((\d+Y)?(\d+M)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?|(\d+W)?)$/;
const FORMAT_EMAIL =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const FORMAT_HOSTNAME =
  /^(?=.{1,253}\.?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-0-9a-z]{0,61}[0-9a-z])?)*\.?$/i;
const FORMAT_IDN_EMAIL =
  /^(([^<>()[\]\.,;:\s@\"]+(\.[^<>()[\]\.,;:\s@\"]+)*)|(\".+\"))@(([^<>()[\]\.,;:\s@\"]+\.)+[^<>()[\]\.,;:\s@\"]{2,})$/i;
const FORMAT_IDN_HOSTNAME =
  /^([a-z0-9\u00a1-\uffff0-9]+(-[a-z0-9\u00a1-\uffff0-9]+)*\.)+[a-z\u00a1-\uffff]{2,}$/i;
const FORMAT_IPV4 =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const FORMAT_IPV6 =
  /^((([0-9a-f]{1,4}:){7}([0-9a-f]{1,4}|:))|(([0-9a-f]{1,4}:){6}(:[0-9a-f]{1,4}|((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})|:))|(([0-9a-f]{1,4}:){5}(((:[0-9a-f]{1,4}){1,2})|:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})|:))|(([0-9a-f]{1,4}:){4}(((:[0-9a-f]{1,4}){1,3})|((:[0-9a-f]{1,4})?:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(([0-9a-f]{1,4}:){3}(((:[0-9a-f]{1,4}){1,4})|((:[0-9a-f]{1,4}){0,2}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(([0-9a-f]{1,4}:){2}(((:[0-9a-f]{1,4}){1,5})|((:[0-9a-f]{1,4}){0,3}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(([0-9a-f]{1,4}:){1}(((:[0-9a-f]{1,4}){1,6})|((:[0-9a-f]{1,4}){0,4}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:))|(:(((:[0-9a-f]{1,4}){1,7})|((:[0-9a-f]{1,4}){0,5}:((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}))|:)))$/i;
const FORMAT_IRI = /^[A-Za-z][\d+-.A-Za-z]*:[^\u0000-\u0020"<>\\^`{|}]*$/u;
const FORMAT_IRI_REFERENCE =
  /^[A-Za-z][\d+-.A-Za-z]*:[^\u0000-\u0020"<>\\^`{|}]*$/u;
const FORMAT_JSON_POINTER = /^(?:\/(?:[^~/]|~0|~1)*)*$/;
const FORMAT_RELATIVE_JSON_POINTER =
  /^(?:0|[1-9][0-9]*)(?:#|(?:\/(?:[^~/]|~0|~1)*)*)$/;
const FORMAT_TIME =
  /^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/i;
const FORMAT_URI_REFERENCE =
  /^(?:[a-z][a-z0-9+\-.]*:)?(?:\/?\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\.[a-z0-9\-._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)|(?:[a-z0-9\-._~!$&'"()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'"()*+,;=:@]|%[0-9a-f]{2})*)*)?(?:\?(?:[a-z0-9\-._~!$&'"()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\-._~!$&'"()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;
const FORMAT_URI_TEMPLATE =
  /^(?:(?:[^\x00-\x20"'<>%\\^`{|}]|%[0-9a-f]{2})|\{[+#./;?&=,!@|]?(?:[a-z0-9_]|%[0-9a-f]{2})+(?::[1-9][0-9]{0,3}|\*)?(?:,(?:[a-z0-9_]|%[0-9a-f]{2})+(?::[1-9][0-9]{0,3}|\*)?)*\})*$/i;
const FORMAT_URL =
  /^(?:https?|ftp):\/\/(?:\S+(?::\S*)?@)?(?:(?!(?:10|127)(?:\.\d{1,3}){3})(?!(?:169\.254|192\.168)(?:\.\d{1,3}){2})(?!172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)(?:\.(?:[a-z0-9\u{00a1}-\u{ffff}]+-)*[a-z0-9\u{00a1}-\u{ffff}]+)*(?:\.(?:[a-z\u{00a1}-\u{ffff}]{2,})))(?::\d{2,5})?(?:\/[^\s]*)?$/iu;
const FORMAT_UUID =
  /^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const FORMAT_URI_NOT_FRAGMENT = /\/|:/;
const FORMAT_URI =
  /^(?:[a-z][a-z0-9+\-.]*:)(?:\/?\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\.[a-z0-9\-._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)|(?:[a-z0-9\-._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)(?:\?(?:[a-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;

const isFormatByte = (str: unknown): boolean => {
  // The pattern has the g flag, so it carries state between calls
  FORMAT_BYTE.lastIndex = 0;
  return FORMAT_BYTE.test(str as string);
};

/**
 * Whether a UTF-16 code unit is in `\s`: the white space and the line
 * terminators of the language. The tests pin this list against the engine's
 * own `\s` for every code unit.
 */
const isWhiteSpaceCode = (code: number): boolean =>
  (code >= 9 && code <= 13) ||
  code === 32 ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000 ||
  code === 0xfeff;

/**
 * The value of a digit from its char code; a number above 9 for anything
 * else, so one comparison tests "is a digit" and "is at most n". Read only
 * indexes inside the string: past the end `charCodeAt` gives NaN, and NaN
 * comes out of here as 0.
 */
const digit = (code: number): number => (code - 48) >>> 0;

/**
 * Whether the first 10 characters of `str` (which is at least 10 long) are a
 * date, as `FORMAT_DATE` reads one: four digits, a month from 01 to 12 and a
 * day from 01 to 31 (not checked against the month), with a `-` between them.
 */
const startsWithDate = (str: string): boolean => {
  if (
    digit(str.charCodeAt(0)) > 9 ||
    digit(str.charCodeAt(1)) > 9 ||
    digit(str.charCodeAt(2)) > 9 ||
    digit(str.charCodeAt(3)) > 9 ||
    str.charCodeAt(4) !== 45 ||
    str.charCodeAt(7) !== 45
  ) {
    return false;
  }
  const monthTens = digit(str.charCodeAt(5));
  const monthUnits = digit(str.charCodeAt(6));
  const dayTens = digit(str.charCodeAt(8));
  const dayUnits = digit(str.charCodeAt(9));
  // A tens digit that is no digit is a huge number, which the ranges refuse
  if (monthUnits > 9 || dayUnits > 9) {
    return false;
  }
  const month = monthTens * 10 + monthUnits;
  const day = dayTens * 10 + dayUnits;
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
};

/**
 * `FORMAT_DATE.test(str)` for a string, without a regular expression: the
 * same strings are accepted, and no others.
 */
export function scanDate(str: string): boolean {
  return str.length === 10 && startsWithDate(str);
}

/**
 * `FORMAT_DATE_TIME.test(str)` for a string, without a regular expression:
 * the same strings are accepted, and no others.
 *
 * A call to the regular expression costs the call into the regex engine on top
 * of its work on each character, and a row can hold several date-times. This
 * reads each char code once and calls nothing. V8 reads a char code in about a
 * nanosecond, so the walk saves the call, not the per-character work: the
 * gain is largest on the shortest strings.
 *
 * Layout, by index: `0-9` the date, `10` the separator, `11-18` the time
 * (`hh:mm:ss`), then from `19` an optional fraction (`.` and 1 to 9 digits)
 * and the zone (`Z` or `z`, or `+`/`-` and `hh:mm`). The shortest string has
 * a bare `Z` and is 20 long; the longest has 9 fraction digits and a numeric
 * zone: 19 + 10 + 6 = 35.
 */
export function scanDateTime(str: string): boolean {
  const length = str.length;
  if (length < 20 || length > 35 || !startsWithDate(str)) {
    return false;
  }
  // The separator: `T`, `t`, or anything `\s` matches. The `i` flag adds only
  // `t` and `z`: for a character above 127 the engine never folds case into
  // ASCII.
  const separator = str.charCodeAt(10);
  if (separator !== 84 && separator !== 116 && !isWhiteSpaceCode(separator)) {
    return false;
  }
  // The hour is 00 to 23, the minute and the second 00 to 59
  const hourTens = digit(str.charCodeAt(11));
  const hourUnits = digit(str.charCodeAt(12));
  if (
    hourUnits > 9 ||
    hourTens * 10 + hourUnits > 23 ||
    str.charCodeAt(13) !== 58 ||
    digit(str.charCodeAt(14)) > 5 ||
    digit(str.charCodeAt(15)) > 9 ||
    str.charCodeAt(16) !== 58 ||
    digit(str.charCodeAt(17)) > 5 ||
    digit(str.charCodeAt(18)) > 9
  ) {
    return false;
  }
  let at = 19;
  let code = str.charCodeAt(at);
  if (code === 46) {
    // 1 to 9 digits, and then the zone
    at++;
    const first = at;
    while (at < length && digit(str.charCodeAt(at)) <= 9) {
      at++;
    }
    const digits = at - first;
    if (digits < 1 || digits > 9 || at === length) {
      return false;
    }
    code = str.charCodeAt(at);
  }
  if (code === 90 || code === 122) {
    return at + 1 === length;
  }
  if ((code !== 43 && code !== 45) || at + 6 !== length) {
    return false;
  }
  const zoneTens = digit(str.charCodeAt(at + 1));
  const zoneUnits = digit(str.charCodeAt(at + 2));
  return (
    zoneUnits <= 9 &&
    zoneTens * 10 + zoneUnits <= 23 &&
    str.charCodeAt(at + 3) === 58 &&
    digit(str.charCodeAt(at + 4)) <= 5 &&
    digit(str.charCodeAt(at + 5)) <= 9
  );
}

// The scanners give the regular expression's verdict on a string. Anything
// else goes to the regular expression, which turns its argument into a string
// first (`test(undefined)` reads "undefined", an array reads its join).
const isFormatDate = (str: unknown): boolean =>
  typeof str === "string" ? scanDate(str) : FORMAT_DATE.test(str as string);

const isFormatDateTime = (str: unknown): boolean =>
  typeof str === "string" ?
    scanDateTime(str)
  : FORMAT_DATE_TIME.test(str as string);

const isFormatDuration = (str: unknown): boolean =>
  FORMAT_DURATION.test(str as string);

const isFormatEmail = (str: unknown): boolean =>
  FORMAT_EMAIL.test(str as string);

const isFormatHostname = (str: unknown): boolean =>
  FORMAT_HOSTNAME.test(str as string);

const isFormatIdnEmail = (str: unknown): boolean =>
  FORMAT_IDN_EMAIL.test(str as string);

const isFormatIdnHostname = (str: unknown): boolean =>
  FORMAT_IDN_HOSTNAME.test(str as string);

const isFormatIpv4 = (str: unknown): boolean => FORMAT_IPV4.test(str as string);

const isFormatIpv6 = (str: unknown): boolean => FORMAT_IPV6.test(str as string);

const isFormatIri = (str: unknown): boolean => FORMAT_IRI.test(str as string);

const isFormatIriReference = (str: unknown): boolean =>
  FORMAT_IRI_REFERENCE.test(str as string);

const isFormatJsonPointer = (str: unknown): boolean =>
  FORMAT_JSON_POINTER.test(str as string);

const isFormatPassword = (): boolean => true;

const isFormatRegex = (str: unknown): boolean => {
  try {
    new RegExp(str as string);
    return true;
  } catch {
    return false;
  }
};

const isFormatRelativeJsonPointer = (str: unknown): boolean =>
  FORMAT_RELATIVE_JSON_POINTER.test(str as string);

const isFormatTime = (str: unknown): boolean => FORMAT_TIME.test(str as string);

const isFormatUri = (str: unknown): boolean =>
  FORMAT_URI_NOT_FRAGMENT.test(str as string) && FORMAT_URI.test(str as string);

const isFormatUriReference = (str: unknown): boolean =>
  FORMAT_URI_REFERENCE.test(str as string);

const isFormatUriTemplate = (str: unknown): boolean =>
  FORMAT_URI_TEMPLATE.test(str as string);

const isFormatUrl = (str: unknown): boolean => FORMAT_URL.test(str as string);

const isFormatUuid = (str: unknown): boolean => FORMAT_UUID.test(str as string);

/**
 * The range of each numeric check, and whether the value must be a whole
 * number. The checks below read it, and so does the generator: it writes a
 * generated row check as a plain comparison, and takes the range from here so
 * the two cannot drift apart. The 64-bit bounds are doubles, on purpose (see
 * the header): `2 ** 64 - 1` is `2 ** 64` once stored.
 */
export const NUMERIC_TYPE_BOUNDS: Readonly<
  Record<
    | "isTypeFloat"
    | "isTypeInt32"
    | "isTypeInt64"
    | "isTypeUint32"
    | "isTypeUint64",
    { readonly min: number; readonly max: number; readonly integer: boolean }
  >
> = {
  isTypeFloat: { min: -1.175494351e38, max: 3.4028235e38, integer: false },
  isTypeInt32: {
    min: -Math.pow(2, 31),
    max: Math.pow(2, 31) - 1,
    integer: true,
  },
  isTypeInt64: {
    min: -Math.pow(2, 63),
    max: Math.pow(2, 63) - 1,
    integer: true,
  },
  isTypeUint32: { min: 0, max: Math.pow(2, 32) - 1, integer: true },
  isTypeUint64: { min: 0, max: Math.pow(2, 64) - 1, integer: true },
};

const isTypeFloat = (value: unknown): boolean =>
  NUMERIC_TYPE_BOUNDS.isTypeFloat.min <= (value as number) &&
  (value as number) <= NUMERIC_TYPE_BOUNDS.isTypeFloat.max;

const wholeNumberWithin =
  ({ min, max }: { readonly min: number; readonly max: number }) =>
  (value: unknown): boolean =>
    Math.floor(value as number) === value &&
    min <= (value as number) &&
    (value as number) <= max;

const isTypeInt32 = wholeNumberWithin(NUMERIC_TYPE_BOUNDS.isTypeInt32);
const isTypeInt64 = wholeNumberWithin(NUMERIC_TYPE_BOUNDS.isTypeInt64);
const isTypeUint32 = wholeNumberWithin(NUMERIC_TYPE_BOUNDS.isTypeUint32);
const isTypeUint64 = wholeNumberWithin(NUMERIC_TYPE_BOUNDS.isTypeUint64);

/** Each check takes the already type-checked value (a string or a number). */
export const INTERNAL_CHECKS: Readonly<
  Record<InternalCheckName, (input: unknown) => boolean>
> = {
  isFormatByte,
  isFormatDate,
  isFormatDateTime,
  isFormatDuration,
  isFormatEmail,
  isFormatHostname,
  isFormatIdnEmail,
  isFormatIdnHostname,
  isFormatIpv4,
  isFormatIpv6,
  isFormatIri,
  isFormatIriReference,
  isFormatJsonPointer,
  isFormatPassword,
  isFormatRegex,
  isFormatRelativeJsonPointer,
  isFormatTime,
  isFormatUri,
  isFormatUriReference,
  isFormatUriTemplate,
  isFormatUrl,
  isFormatUuid,
  isTypeFloat,
  isTypeInt32,
  isTypeInt64,
  isTypeUint32,
  isTypeUint64,
};

/**
 * The name of every internal check: `INTERNAL_CHECKS`' keys. The generator
 * writes a format check as a call to the check of that name, and refuses a
 * name that is not one of these, as `compileValidators` does.
 */
export const INTERNAL_CHECK_NAMES: ReadonlySet<InternalCheckName> = new Set(
  Object.keys(INTERNAL_CHECKS) as InternalCheckName[],
);

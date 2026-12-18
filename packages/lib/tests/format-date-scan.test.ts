import { expect } from "chai";
import {
  FORMAT_DATE,
  FORMAT_DATE_TIME,
  INTERNAL_CHECKS,
  scanDate,
  scanDateTime,
} from "../src/validation/internalChecks";

/**
 * `scanDate` and `scanDateTime` replace the regular expressions behind
 * `isFormatDate` and `isFormatDateTime`, so every test here asks the same
 * question: does the scanner give the regular expression's verdict, on this
 * input, as a `boolean`? The regular expressions stay in the library as the
 * reference.
 *
 * The cases are plain loops. Calling `expect` once per case would cost more
 * than the checks do, and the biggest groups run tens of millions of inputs:
 * each group counts its mismatches and asserts the count at the end.
 */

/**
 * What `/\s/` matches, as code units: the white space and the line
 * terminators of the language. It is only the list used to draw fuzz inputs
 * and to name the separators in the tests. The first test below proves it
 * against the running engine, and the exhaustive group proves the scanner on
 * every code unit, so neither trusts it.
 */
const WHITESPACE_CODES: readonly number[] = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000,
  0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009,
  0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];

/**
 * Valid strings that each reach a different path through the scanner: a date,
 * and date-times with a bare `Z`, a 9-digit fraction and a numeric zone, a
 * space and a negative zone, a lowercase `t` and `z` after a fraction, a
 * U+3000 separator with an 8-digit fraction and `Z`, a U+2028 separator with
 * a 1-digit fraction and a negative zone, and a lowercase `z` after the longest
 * fraction. A single change to a template cannot reach every combination of
 * these, so the pair pass below changes two things at once.
 */
const TEMPLATES: readonly string[] = [
  "2026-10-01",
  "2026-10-01T00:00:00Z",
  "2026-10-01T23:59:59.123456789+23:59",
  "2026-10-01 00:00:00-00:00",
  "2026-10-01t20:30:40.5z",
  "2026-12-31\u300019:09:59.12345678Z",
  "2026-01-09\u202823:00:00.1-23:00",
  "2026-02-29T00:00:00.123456789z",
];

/**
 * The characters the pair pass puts into a template: the digits and the
 * punctuation of the formats, both cases of the letters the `i` flag touches,
 * NUL, lone surrogates, members of `\s` and look-alikes that are not (U+180E,
 * U+200B), and non-ASCII digits and letters that fold to ASCII ones.
 */
const EDIT_ALPHABET: readonly string[] = [
  ..."0123456789-:+.TtZz/",
  "\u0000",
  "\ud800",
  "\udc00",
  "\ufeff",
  "\u180e",
  "\u00a0",
  "\u2029",
  "\u3000",
  "\u200a",
  "\u200b",
  "\t",
  "\r",
  " ",
  "\u0660",
  "\uff10",
  "\u212a",
  "\u017f",
];

const MISMATCHES_SHOWN = 5;

interface Tally {
  accepted: number;
  refused: number;
}

/** What one group saw: the verdicts of each function, and every disagreement. */
class Group {
  public readonly date: Tally = { accepted: 0, refused: 0 };
  public readonly dateTime: Tally = { accepted: 0, refused: 0 };
  public mismatches = 0;
  private readonly shown: string[] = [];
  private readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  /** Compares both scanners with both regular expressions on one input. */
  public check(input: unknown): void {
    const date = FORMAT_DATE.test(input as string);
    const dateTime = FORMAT_DATE_TIME.test(input as string);
    if (date) this.date.accepted++;
    else this.date.refused++;
    if (dateTime) this.dateTime.accepted++;
    else this.dateTime.refused++;

    if (
      INTERNAL_CHECKS.isFormatDate(input) !== date ||
      INTERNAL_CHECKS.isFormatDateTime(input) !== dateTime
    ) {
      this.disagree(input, "INTERNAL_CHECKS");
    }
    if (typeof input === "string") {
      if (scanDate(input) !== date) this.disagree(input, "scanDate");
      if (scanDateTime(input) !== dateTime) {
        this.disagree(input, "scanDateTime");
      }
    }
  }

  public finish(): void {
    console.log(
      `      ${this.name}: date accepted ${this.date.accepted}, refused ` +
        `${this.date.refused}; date-time accepted ${this.dateTime.accepted}, ` +
        `refused ${this.dateTime.refused}`,
    );
    expect(
      this.mismatches,
      `${this.name}: first mismatches ${this.shown.join(" ")}`,
    ).to.equal(0);
    for (const [fn, tally] of [
      ["date", this.date],
      ["date-time", this.dateTime],
    ] as const) {
      expect(tally.accepted, `${this.name}: ${fn} accepted`).to.be.greaterThan(
        0,
      );
      expect(tally.refused, `${this.name}: ${fn} refused`).to.be.greaterThan(0);
    }
  }

  private disagree(input: unknown, who: string): void {
    this.mismatches++;
    if (this.shown.length < MISMATCHES_SHOWN) {
      this.shown.push(`${who}(${JSON.stringify(input)})`);
    }
  }
}

/** The template with its character at `index` replaced by the code unit `code`. */
const substituted = (template: string, index: number, code: number): string =>
  template.slice(0, index) +
  String.fromCharCode(code) +
  template.slice(index + 1);

/** The template with the code unit `code` inserted before `index`. */
const inserted = (template: string, index: number, code: number): string =>
  template.slice(0, index) + String.fromCharCode(code) + template.slice(index);

const pad = (value: number, width: number): string =>
  String(value).padStart(width, "0");

/**
 * Calls `visit` with every string one edit away from `text`: each character
 * replaced by each of `EDIT_ALPHABET` or deleted, and each of `EDIT_ALPHABET`
 * inserted at each position, the end included.
 */
const forEachEdit = (text: string, visit: (edited: string) => void): void => {
  for (let index = 0; index < text.length; index++) {
    for (const character of EDIT_ALPHABET) {
      visit(text.slice(0, index) + character + text.slice(index + 1));
    }
    visit(text.slice(0, index) + text.slice(index + 1));
  }
  for (let index = 0; index <= text.length; index++) {
    for (const character of EDIT_ALPHABET) {
      visit(text.slice(0, index) + character + text.slice(index));
    }
  }
};

/** A 32-bit seeded generator (mulberry32), so the fuzz inputs never change. */
const seeded = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe("scanDate and scanDateTime", () => {
  it("name the separators the language of /\\s/ has", () => {
    const set = new Set(WHITESPACE_CODES);
    const wrong: string[] = [];
    for (let code = 0; code < 0x10000; code++) {
      if (/\s/.test(String.fromCharCode(code)) !== set.has(code)) {
        wrong.push(code.toString(16));
      }
    }
    expect(wrong, "code units where the list and /\\s/ differ").to.deep.equal(
      [],
    );
  });

  it("agree on every code unit at every position of the templates", function () {
    this.timeout(120000);
    const group = new Group("substitution, insertion, deletion");
    for (const template of TEMPLATES) {
      for (let index = 0; index < template.length; index++) {
        for (let code = 0; code < 0x10000; code++) {
          group.check(substituted(template, index, code));
        }
        group.check(template.slice(0, index) + template.slice(index + 1));
      }
      for (let index = 0; index <= template.length; index++) {
        for (let code = 0; code < 0x10000; code++) {
          group.check(inserted(template, index, code));
        }
      }
    }
    group.finish();
  });

  it("agree on every value of each two-digit field and at the edge of the other ranges", () => {
    const group = new Group("boundaries");
    const dateTime = (parts: {
      month?: string;
      day?: string;
      hour?: string;
      minute?: string;
      second?: string;
      fraction?: string;
      zone?: string;
    }): string =>
      `2026-${parts.month ?? "10"}-${parts.day ?? "01"}T${parts.hour ?? "00"}:` +
      `${parts.minute ?? "00"}:${parts.second ?? "00"}${parts.fraction ?? ""}` +
      `${parts.zone ?? "Z"}`;

    // Every two-digit field, 00 to 99: month, day (also in a short month),
    // hour, minute, second, and the hour and minute of a zone
    for (let value = 0; value <= 99; value++) {
      const two = pad(value, 2);
      group.check(`2026-${two}-01`);
      group.check(`2026-10-${two}`);
      group.check(`2026-02-${two}`);
      group.check(dateTime({ month: two }));
      group.check(dateTime({ day: two }));
      group.check(dateTime({ hour: two }));
      group.check(dateTime({ minute: two }));
      group.check(dateTime({ second: two }));
      group.check(dateTime({ zone: `+${two}:00` }));
      group.check(dateTime({ zone: `-${two}:30` }));
      group.check(dateTime({ zone: `+00:${two}` }));
      group.check(dateTime({ zone: `-23:${two}` }));
    }
    // Fractions of 0 to 11 digits, before every kind of zone
    for (let digits = 0; digits <= 11; digits++) {
      const fraction =
        digits === 0 ? "" : "." + "123456789012".slice(0, digits);
      for (const zone of ["Z", "z", "+05:30", "-23:59", "+00:00"]) {
        group.check(dateTime({ fraction, zone }));
      }
    }
    // A dot with no digit after it, and digits with no dot before them
    group.check(dateTime({ fraction: "." }));
    group.check(dateTime({ fraction: "123" }));
    for (const template of TEMPLATES) {
      for (let length = 0; length <= template.length; length++) {
        group.check(template.slice(0, length));
      }
      group.check(template + "\n");
      group.check(template + " ");
      group.check(template + "Z");
    }
    group.finish();
  });

  it("agree on a million seeded edits of the templates", () => {
    const group = new Group("fuzz");
    const random = seeded(1);
    const below = (limit: number): number => Math.floor(random() * limit);
    const alphabet = [
      ..."0123456789-:+.TtZz",
      ...WHITESPACE_CODES.map((code) => String.fromCharCode(code)),
    ];
    const character = (): string => {
      // Mostly characters the formats use, so many inputs stay near valid
      if (random() < 0.8) return alphabet[below(alphabet.length)];
      return String.fromCharCode(below(0x10000));
    };

    for (let n = 0; n < 1_000_000; n++) {
      let s = TEMPLATES[below(TEMPLATES.length)];
      const edits = 1 + below(3);
      for (let e = 0; e < edits; e++) {
        const kind = below(3);
        const at = below(s.length + 1);
        if (kind === 0 && at < s.length) {
          s = s.slice(0, at) + character() + s.slice(at + 1);
        } else if (kind === 1) {
          s = s.slice(0, at) + character() + s.slice(at);
        } else if (at < s.length) {
          s = s.slice(0, at) + s.slice(at + 1);
        }
      }
      group.check(s);
    }
    group.finish();
  });

  it("agree on every pair of edits to a template, over a small alphabet", function () {
    this.timeout(120000);
    const group = new Group("pairs of edits");
    const check = (input: string): void => group.check(input);
    for (const template of TEMPLATES) {
      forEachEdit(template, (once) => {
        group.check(once);
        forEachEdit(once, check);
      });
    }
    group.finish();
  });

  it("give the regular expression's verdict on anything that is not a string", () => {
    const group = new Group("not a string");
    for (const input of [
      undefined,
      null,
      20261001,
      { toString: () => "2026-10-01" },
      ["2026-10-01T00:00:00Z"],
    ]) {
      group.check(input);
    }
    group.finish();
  });
});

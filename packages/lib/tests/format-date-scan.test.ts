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
 * than the checks do, and the exhaustive group runs about 12 million inputs:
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

const TEMPLATES: readonly string[] = [
  "2026-10-01",
  "2026-10-01T00:00:00Z",
  "2026-10-01T23:59:59.123456789+23:59",
  "2026-10-01 00:00:00-00:00",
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

  it("agree at the edge of every range", () => {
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

    for (let month = 0; month <= 13; month++) {
      group.check(`2026-${pad(month, 2)}-01`);
      group.check(dateTime({ month: pad(month, 2) }));
    }
    for (let day = 0; day <= 32; day++) {
      group.check(`2026-10-${pad(day, 2)}`);
      group.check(dateTime({ day: pad(day, 2) }));
    }
    for (let hour = 0; hour <= 24; hour++) {
      group.check(dateTime({ hour: pad(hour, 2) }));
      group.check(dateTime({ zone: `+${pad(hour, 2)}:00` }));
      group.check(dateTime({ zone: `-${pad(hour, 2)}:30` }));
    }
    for (let value = 0; value <= 60; value++) {
      group.check(dateTime({ minute: pad(value, 2) }));
      group.check(dateTime({ second: pad(value, 2) }));
      group.check(dateTime({ zone: `+00:${pad(value, 2)}` }));
    }
    for (let digits = 0; digits <= 11; digits++) {
      const fraction =
        digits === 0 ? "" : "." + "123456789012".slice(0, digits);
      group.check(dateTime({ fraction }));
      group.check(dateTime({ fraction, zone: "+05:30" }));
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

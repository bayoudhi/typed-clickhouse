import { expect } from "chai";
import { INTERNAL_CHECKS } from "../src/validation/internalChecks";

/**
 * The 27 checks ported from the validator library the 0.3.x compiler plugin
 * injected. Each case below was chosen to catch a transcription slip in the
 * ported regular expression or range, and the parity corpus under
 * tests/parity pins the behaviour end to end.
 */
describe("INTERNAL_CHECKS", () => {
  it("has exactly the 27 checks", () => {
    expect(Object.keys(INTERNAL_CHECKS)).to.have.length(27);
  });

  it("checks date-time strings", () => {
    expect(INTERNAL_CHECKS.isFormatDateTime("2026-12-18T10:00:00Z")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatDateTime("2026-13-45T00:00:00Z")).to.equal(
      false,
    );
    // A regular expression, not date arithmetic: a space stands in for T,
    // case is ignored, and an offset needs its colon
    expect(INTERNAL_CHECKS.isFormatDateTime("2026-12-18 10:00:00Z")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatDateTime("2026-12-18t10:00:00z")).to.equal(
      true,
    );
    expect(
      INTERNAL_CHECKS.isFormatDateTime("2026-12-18T10:00:00+0200"),
    ).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatDateTime("2026-12-18T10:00:00")).to.equal(
      false,
    );
    expect(INTERNAL_CHECKS.isFormatDateTime("2026-12-18T24:00:00Z")).to.equal(
      false,
    );
  });

  it("checks dates, times and durations", () => {
    expect(INTERNAL_CHECKS.isFormatDate("2026-12-18")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatDate("2026-02-30")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatDate("2026-13-01")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatDate("2026-1-1")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatTime("10:00:00Z")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatTime("10:00:00.123+02:00")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatTime("10:00:00")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatDuration("P1Y2M3DT4H5M6S")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatDuration("P2W")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatDuration("P")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatDuration("PT")).to.equal(false);
  });

  it("checks uuids, emails and hostnames", () => {
    expect(
      INTERNAL_CHECKS.isFormatUuid("123e4567-e89b-12d3-a456-426614174000"),
    ).to.equal(true);
    expect(
      INTERNAL_CHECKS.isFormatUuid(
        "urn:uuid:123e4567-e89b-12d3-a456-426614174000",
      ),
    ).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatUuid("not-a-uuid")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatEmail("a.b+c@example.com")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatEmail("a@b")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatIdnEmail("用户@例子.广告")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatIdnEmail("no-at-sign")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatHostname("example.com")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatHostname("-bad.example.com")).to.equal(
      false,
    );
    expect(INTERNAL_CHECKS.isFormatIdnHostname("例子.广告")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatIdnHostname("single")).to.equal(false);
  });

  it("checks addresses", () => {
    expect(INTERNAL_CHECKS.isFormatIpv4("192.168.0.1")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatIpv4("256.1.1.1")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatIpv4("1.1.1")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatIpv6("::1")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatIpv6("2001:db8::8a2e:370:7334")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatIpv6("2001:db8:::1")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatIpv6("1.2.3.4")).to.equal(false);
  });

  it("checks uris, iris, urls and templates", () => {
    expect(INTERNAL_CHECKS.isFormatUri("https://example.com/a?b=1#c")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatUri("no-scheme-and-no-slash")).to.equal(
      false,
    );
    expect(INTERNAL_CHECKS.isFormatUriReference("/relative/path?x=1")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatUriReference("has space")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatIri("https://例子.广告/路径")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatIri("relative/path")).to.equal(false);
    expect(
      INTERNAL_CHECKS.isFormatIriReference("https://例子.广告/路径"),
    ).to.equal(true);
    expect(
      INTERNAL_CHECKS.isFormatUriTemplate("/users/{id}{?page,size}"),
    ).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatUriTemplate("/users/{id")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatUrl("https://example.com")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatUrl("ftp://example.com/file")).to.equal(
      true,
    );
    expect(INTERNAL_CHECKS.isFormatUrl("mailto:a@example.com")).to.equal(false);
    // Private ranges are excluded by the pattern
    expect(INTERNAL_CHECKS.isFormatUrl("http://192.168.1.1/")).to.equal(false);
  });

  it("checks pointers, regexes, bytes and passwords", () => {
    expect(INTERNAL_CHECKS.isFormatJsonPointer("")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatJsonPointer("/a/b~0c~1d")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatJsonPointer("a/b")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatJsonPointer("/a~2")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatRelativeJsonPointer("0")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatRelativeJsonPointer("1/a/b")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatRelativeJsonPointer("2#")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatRelativeJsonPointer("01")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatRegex("^a+$")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatRegex("(")).to.equal(false);
    expect(INTERNAL_CHECKS.isFormatByte("aGVsbG8=")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatByte("aGVsbG8")).to.equal(false);
    // The pattern carries the m flag and is reused, so repeated calls agree
    expect(INTERNAL_CHECKS.isFormatByte("aGVsbG8=")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatByte("aGVsbG8=")).to.equal(true);
    expect(INTERNAL_CHECKS.isFormatPassword("anything")).to.equal(true);
  });

  it("checks int32", () => {
    expect(INTERNAL_CHECKS.isTypeInt32(2 ** 31)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeInt32(2 ** 31 - 1)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeInt32(-(2 ** 31))).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeInt32(-(2 ** 31) - 1)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeInt32(1.5)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeInt32(NaN)).to.equal(false);
  });

  it("checks uint32", () => {
    expect(INTERNAL_CHECKS.isTypeUint32(-1)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeUint32(0)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeUint32(2 ** 32 - 1)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeUint32(2 ** 32)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeUint32(0.5)).to.equal(false);
  });

  it("checks int64 and uint64 against doubles", () => {
    expect(INTERNAL_CHECKS.isTypeInt64(2 ** 53)).to.equal(true);
    // 2**63 - 1 rounds up to 2**63 as a double, so the bound is inclusive
    expect(INTERNAL_CHECKS.isTypeInt64(2 ** 63)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeInt64(2 ** 64)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeInt64(-(2 ** 63))).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeInt64(1.5)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeUint64(0)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeUint64(-1)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeUint64(2 ** 64)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeUint64(2 ** 65)).to.equal(false);
  });

  it("checks the float range, which starts at -1.175494351e38", () => {
    expect(INTERNAL_CHECKS.isTypeFloat(-1)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeFloat(3.4028235e38)).to.equal(true);
    expect(INTERNAL_CHECKS.isTypeFloat(3.5e38)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeFloat(-3.4e38)).to.equal(false);
    expect(INTERNAL_CHECKS.isTypeFloat(NaN)).to.equal(false);
  });
});

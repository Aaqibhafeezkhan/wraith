import {
  DEFAULT_TOKEN_DECIMALS,
  MAX_TOKEN_DECIMALS,
  toDisplayAmount,
} from "../amount";
import { renderMetrics, _resetMetrics } from "../metrics";

// The i128 bounds a real token amount can occupy: 39 digits at the widest.
const I128_MAX = "170141183460469231731687303715884105727";
const I128_MIN = "-170141183460469231731687303715884105728";

/** The longest string a legitimate rendering of `amount` can produce. */
function longestPlausibleRendering(amount: string, decimals: number): number {
  // digits + optional sign + optional "." + decimals padding
  return amount.replace(/^[+-]/, "").length + 1 + Math.max(decimals, 0);
}

beforeEach(async () => {
  _resetMetrics();
});

describe("toDisplayAmount — valid inputs are byte-for-byte what they were", () => {
  it("uses a token's real decimals", () => {
    expect(toDisplayAmount("1000000", 6)).toBe("1.000000");
    expect(toDisplayAmount("1234567", 6)).toBe("1.234567");
  });

  it("preserves the historical 7-decimal output by default", () => {
    expect(DEFAULT_TOKEN_DECIMALS).toBe(7);
    expect(toDisplayAmount("10000000")).toBe("1.0000000");
    expect(toDisplayAmount("1")).toBe("0.0000001");
    expect(toDisplayAmount("-10000000")).toBe("-1.0000000");
  });

  it("supports zero decimals", () => {
    expect(toDisplayAmount("42", 0)).toBe("42");
  });

  it("renders the largest and smallest i128 without throwing", () => {
    // 39-digit magnitudes at the historical 7 decimals: 32 integer digits
    // and the last 7 digits after the point.
    expect(toDisplayAmount(I128_MAX)).toBe(
      "17014118346046923173168730371588.4105727",
    );
    expect(toDisplayAmount(I128_MIN)).toBe(
      "-17014118346046923173168730371588.4105728",
    );
  });

  it("renders a 39-digit amount at zero decimals", () => {
    expect(toDisplayAmount(I128_MAX, 0)).toBe(I128_MAX);
  });

  it("renders -0 exactly as it always did", () => {
    // BigInt("-0") is 0n, so the sign is dropped — unchanged behaviour.
    expect(toDisplayAmount("-0")).toBe("0.0000000");
  });
});

describe("toDisplayAmount — amounts that are not whole numbers never throw", () => {
  it.each([
    "",           // BigInt("") is 0n — must not be shown as a real zero
    "abc",
    "1.5",
    "[object Object]",
    "1e21",
    " 1000",
    "1000 ",
  ])("returns the stored text unchanged for %j", (amount) => {
    expect(toDisplayAmount(amount)).toBe(amount);
    expect(toDisplayAmount(amount, 6)).toBe(amount);
  });

  it("returns a short fixed marker rather than echoing absurdly long stored text", () => {
    const long = `${"x".repeat(200)}`;
    const out = toDisplayAmount(long);
    expect(out.length).toBeLessThanOrEqual(64);
    expect(out).not.toMatch(/[0-9]/);
  });

  it("treats a numeric string with more digits than an i128 can hold as a bad amount", () => {
    const fortyDigits = "1".padEnd(40, "0");
    expect(toDisplayAmount(fortyDigits)).toBe(fortyDigits);
  });

  it("keeps rendering leading-zero amounts exactly as before", () => {
    expect(toDisplayAmount("00010000000")).toBe("1.0000000");
  });
});

describe("toDisplayAmount — decimals are clamped to the i128-plausible range", () => {
  it("keeps 38 as a real setting", () => {
    expect(MAX_TOKEN_DECIMALS).toBe(38);
    // 1 followed by exactly 38 zeros: a full-width i128 magnitude whose
    // rendering at its own scale is 1 plus the full fractional field, the same
    // trailing-zeros shape the historical 7-decimal path prints.
    expect(toDisplayAmount("1".padEnd(39, "0"), 38)).toBe(
      `1.${"0".repeat(38)}`,
    );
  });

  it.each([-1, 1.5, NaN, 39, 2000000000])(
    "falls back to the default for decimals=%p without building a huge string",
    (decimals) => {
      const out = toDisplayAmount("10000000", decimals as number);
      expect(out).toBe("1.0000000");
      expect(out.length).toBeLessThanOrEqual(
        longestPlausibleRendering("10000000", DEFAULT_TOKEN_DECIMALS),
      );
    },
  );

  it("never returns a string longer than a real amount could be for a huge decimals value", () => {
    const out = toDisplayAmount(I128_MAX, 2000000000);
    expect(out.length).toBeLessThanOrEqual(
      longestPlausibleRendering(I128_MAX, DEFAULT_TOKEN_DECIMALS),
    );
  });
});

describe("rendered outputs are never longer than a real amount could be", () => {
  it.each([
    ["", 7],
    ["abc", 6],
    ["1.5", 0],
    ["[object Object]", 38],
    ["-0", 7],
    [I128_MAX, 7],
    [I128_MIN, 7],
    [I128_MAX, 38],
    ["10000000", 2000000000],
    [`${"x".repeat(5000)}`, 7],
  ])("bounds the output for amount=%j decimals=%p", (amount, decimals) => {
    const out = toDisplayAmount(amount as string, decimals as number);
    // The generous bound covers sign + 39 digits + "." + 38 decimals.
    expect(out.length).toBeLessThanOrEqual(39 + 1 + 1 + MAX_TOKEN_DECIMALS);
  });
});

describe("fallback counting (#446)", () => {
  it("counts bad_amount and bad_decimals separately in renderMetrics, and nothing else", async () => {
    toDisplayAmount("1.5");
    toDisplayAmount("");
    toDisplayAmount("10000000", 2000000000);
    toDisplayAmount("10000000", 2000000000);

    const text = await renderMetrics();

    expect(text).toContain("# TYPE display_amount_fallbacks_total counter");
    expect(text).toContain('display_amount_fallbacks_total{reason="bad_amount"} 2');
    expect(text).toContain('display_amount_fallbacks_total{reason="bad_decimals"} 2');
    // The reason label has exactly the two documented values and no other.
    const reasonLines = text
      .split("\n")
      .filter((line) => line.startsWith("display_amount_fallbacks_total{"));
    expect(reasonLines).toHaveLength(2);
    for (const line of reasonLines) {
      expect(line).toMatch(/reason="(bad_amount|bad_decimals)"/);
    }
  });

  it("does not count anything for valid input", async () => {
    toDisplayAmount("10000000");
    toDisplayAmount("1000000", 6);
    toDisplayAmount(I128_MAX, 38);

    const text = await renderMetrics();
    expect(text).toContain("# TYPE display_amount_fallbacks_total counter");
    // No sample line carries a non-zero fallback count.
    const counted = text
      .split("\n")
      .filter(
        (line) =>
          line.startsWith("display_amount_fallbacks_total{") &&
          !line.endsWith(" 0"),
      );
    expect(counted).toEqual([]);
  });
});

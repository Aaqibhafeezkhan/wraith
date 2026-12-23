/**
 * Note: Naira / NGN amount validation and webhook scale cross-checks live in
 * `src/linq/webhook.ts` (isPlausibleNgn, crossCheckAmountNgn).
 */
import {
  recordDisplayAmountFallback,
  type DisplayAmountFallbackReason,
} from "./metrics";

export const DEFAULT_TOKEN_DECIMALS = 7;

/**
 * The largest token `decimals` a real Soroban token can report.
 *
 * A token amount is an i128, whose magnitude has at most 39 digits; a scale
 * of 10^39 would render every stored amount as "0." followed by 39 zeros. A
 * `decimals()` answer above 38 therefore cannot be a real setting — it is a
 * misbehaving or malicious contract — and is treated like any other invalid
 * value: fall back to the default instead of building a 10^N string. The same
 * bound already governs `hasValidDecimals` in src/tokenCache.ts, so a cached
 * or freshly fetched metadata row can never smuggle a huge scale past it.
 */
export const MAX_TOKEN_DECIMALS = 38;

/**
 * A whole-number amount that can be parsed and formatted. Anything longer than
 * this (after a sign and leading zeros) cannot be an i128 either, so it is
 * treated as a bad amount rather than formatted.
 */
const MAX_AMOUNT_DIGITS = 39;

/**
 * Ceiling on the raw text returned for an unparseable amount. A legitimate
 * i128 rendering never reaches a third of this; anything longer is truncated
 * to a fixed marker so one poisoned row cannot make a response body huge.
 */
const MAX_RAW_AMOUNT_ECHO_CHARS = 64;
const UNPARSEABLE_AMOUNT_MARKER = "unparseable amount";

const WHOLE_NUMBER_AMOUNT = /^[+-]?[0-9]+$/;

function plausibleDecimals(decimals: number): boolean {
  return (
    Number.isInteger(decimals) && decimals >= 0 && decimals <= MAX_TOKEN_DECIMALS
  );
}

function countSignificantDigits(amount: string): number {
  return amount.replace(/^[+-]/, "").replace(/^0+(?=[0-9])/, "").length;
}

function recordFallback(reason: DisplayAmountFallbackReason): void {
  recordDisplayAmountFallback(reason);
}

/**
 * Render a stored i128 amount string at a token's decimals.
 *
 * This never throws (#446). It is called inside a `map` over a whole page of
 * transfers, so a single bad row used to turn the entire response into a 500.
 * Two inputs could do that, and both are handled here on the read side only —
 * the decoder keeps whatever it stored, and the counter below makes such rows
 * findable:
 *
 *  - An amount that is not a whole number. `BigInt("1.5")` and
 *    `BigInt("[object Object]")` throw a SyntaxError, and the second one is a
 *    real stored value (a decoder bug can write exactly that text, #365). An
 *    empty string is silently accepted by BigInt as 0n, which would render as
 *    a real "0.0000000" — a figure no client can distinguish from a true
 *    zero. So a non-numeric amount is returned as the stored text, unchanged:
 *    the caller sees that the row's amount is not a number rather than a
 *    fabricated figure, and the return type stays a string so no caller has to
 *    change. Text longer than {@link MAX_RAW_AMOUNT_ECHO_CHARS} is replaced by
 *    a fixed marker so one poisoned row cannot inflate a response body.
 *
 *  - A `decimals` value outside 0..38 (non-integer, negative, NaN, or a huge
 *    integer). It comes from the token contract's own `decimals()` answer, so
 *    nothing bounds it: `10n ** 2000000000n` throws a RangeError and a value
 *    like 1000000 builds a million-character string per row. Out of range, the
 *    default is used and `bad_decimals` is counted.
 */
export function toDisplayAmount(
  amount: string,
  decimals: number = DEFAULT_TOKEN_DECIMALS,
): string {
  const normalizedDecimals = plausibleDecimals(decimals)
    ? decimals
    : DEFAULT_TOKEN_DECIMALS;
  if (normalizedDecimals !== decimals) recordFallback("bad_decimals");

  if (
    typeof amount !== "string" ||
    !WHOLE_NUMBER_AMOUNT.test(amount) ||
    countSignificantDigits(amount) > MAX_AMOUNT_DIGITS
  ) {
    recordFallback("bad_amount");
    if (typeof amount !== "string") return UNPARSEABLE_AMOUNT_MARKER;
    return amount.length <= MAX_RAW_AMOUNT_ECHO_CHARS
      ? amount
      : UNPARSEABLE_AMOUNT_MARKER;
  }

  const scale = 10n ** BigInt(normalizedDecimals);
  const raw = BigInt(amount);
  const abs = raw < 0n ? -raw : raw;
  const integer = abs / scale;
  const remainder = abs % scale;
  const sign = raw < 0n ? "-" : "";

  if (normalizedDecimals === 0) return `${sign}${integer}`;

  return `${sign}${integer}.${String(remainder).padStart(normalizedDecimals, "0")}`;
}

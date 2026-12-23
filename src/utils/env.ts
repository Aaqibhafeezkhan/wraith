export interface ReadIntEnvOptions {
  /** Fallback returned when the variable is unset, empty, or invalid. */
  defaultValue: number;
  /** Minimum allowed whole number (inclusive). */
  min?: number;
  /** Maximum allowed whole number (inclusive). */
  max?: number;
  /** Environment object to read from (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Warning logger (defaults to `console.warn`). */
  warn?: (message: string) => void;
  /** Leave the value out of the warning and give only the name. */
  hideValue?: boolean;
}

function describeBounds(min?: number, max?: number): string {
  if (min !== undefined && max !== undefined) {
    return `a whole number between ${min} and ${max}`;
  }
  if (min !== undefined) {
    return `a whole number >= ${min}`;
  }
  if (max !== undefined) {
    return `a whole number <= ${max}`;
  }
  return "a whole number";
}

/**
 * Read a whole number from an environment variable with optional bounds.
 *
 * Rejects empty strings, partial numbers (e.g. `6s`, `10k`), decimals, and
 * out-of-range values by logging one warning naming the variable and returning
 * `defaultValue` without throwing.
 */
export function readIntEnv(name: string, options: ReadIntEnvOptions): number {
  const {
    defaultValue,
    min,
    max,
    env = process.env,
    warn = console.warn,
    hideValue = false,
  } = options;

  const raw = env[name];
  if (raw === undefined) {
    return defaultValue;
  }

  const setting = hideValue ? name : `${name}=${JSON.stringify(raw)}`;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    warn(
      `[env] Invalid ${setting} (expected ${describeBounds(min, max)}); using default ${defaultValue}.`,
    );
    return defaultValue;
  }

  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    (min !== undefined && parsed < min) ||
    (max !== undefined && parsed > max)
  ) {
    warn(
      `[env] Out-of-range ${setting} (expected ${describeBounds(min, max)}); using default ${defaultValue}.`,
    );
    return defaultValue;
  }

  return parsed;
}

/** A time window: one second to one day, in milliseconds. */
export const WINDOW_MS_RANGE = { min: 1_000, max: 86_400_000 } as const;

/** How many requests a window lets through. `0` lets none through. */
export const MAX_REQUESTS_RANGE = { min: 0, max: 10_000 } as const;

export interface ReadLimitEnvOptions {
  /** Used when the setting is missing, empty or wrong. */
  defaultValue: number;
  /** Lowest value that makes sense (inclusive). */
  min: number;
  /** Highest value that makes sense (inclusive). */
  max: number;
  /** Environment object to read from (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Warning logger (defaults to `console.warn`). */
  warn?: (message: string) => void;
}

/**
 * Read a limit, a window or another number the service depends on.
 *
 * It always gives a whole number from `min` to `max`, never `NaN`. That matters
 * most for `express-rate-limit`: it refuses a request when `hits > limit`, which
 * is never true for `NaN`, and a window of `NaN` milliseconds ends at once.
 *
 * A missing setting is normal and gives the default. An empty or wrong one gives
 * the default and one warning with the name of the setting, never its value.
 * Call it where the limiter is built, not on each request, so that a mistake is
 * one line in the log.
 */
export function readLimitEnv(name: string, options: ReadLimitEnvOptions): number {
  return readIntEnv(name, { ...options, hideValue: true });
}

/** Node fires a timer after 1 ms when its delay does not fit in 32 bits. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * How often a background job runs, in milliseconds, or `null` when it is
 * switched off with `0` or a negative number.
 *
 * Unset and empty both mean the default, without a warning: `docker-compose.yml`
 * passes a setting nobody made as an empty text. Anything else that is not a
 * whole number of milliseconds is a mistake, and gets one warning and the
 * default. A job must not stay off, or run every 30 ms, because of a typing
 * mistake such as `30s`.
 */
export function readJobIntervalMs(name: string, defaultValue: number): number | null {
  if (!process.env[name]?.trim()) return defaultValue;
  const intervalMs = readIntEnv(name, { defaultValue, max: MAX_TIMER_DELAY_MS });
  return intervalMs > 0 ? intervalMs : null;
}

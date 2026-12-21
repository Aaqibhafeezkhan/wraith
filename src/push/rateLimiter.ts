/**
 * Per-project rate limiter for the Expo push endpoint.
 *
 * Expo documents two limits:
 *   - 100 messages per HTTP request (enforced by chunking and by the API).
 *   - 600 notifications per second per project; above that Expo answers 429
 *     `MessageRateExceeded`.
 *
 * {@link ExpoRateLimiter} is a sliding-window gate that callers await before
 * each request, so a large send cannot burst past the per-second cap in the
 * first place. The 429 retry in `expoClient` remains the safety net for
 * anything this process shares with another sender.
 */

export type RateLimitCheck = {
  ok: boolean;
  /** When not ok: which rule was violated. */
  reason?: string;
};

/** Expo's documented per-project notifications-per-second cap. */
export const EXPO_MAX_NOTIFICATIONS_PER_SECOND = 600;

/** Expo's documented messages-per-request cap. */
export const EXPO_MAX_MESSAGES_PER_REQUEST = 100;

const WINDOW_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sliding-window limiter. Sleeping callers never lose their place: they retry
 * until the window has room, and a batch larger than the cap is admitted in
 * pieces.
 */
export class ExpoRateLimiter {
  private timestamps: number[] = [];

  constructor(
    private readonly maxPerWindow = EXPO_MAX_NOTIFICATIONS_PER_SECOND,
    private readonly windowMs = WINDOW_MS,
  ) {}

  /** Wait until `count` notifications fit inside the trailing window. */
  async acquire(count = 1): Promise<void> {
    let remaining = Math.max(0, Math.floor(count));
    if (remaining === 0) return;

    while (remaining > 0) {
      const now = Date.now();
      const cutoff = now - this.windowMs;
      while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
        this.timestamps.shift();
      }

      const room = this.maxPerWindow - this.timestamps.length;
      if (room > 0) {
        const admitted = Math.min(room, remaining);
        for (let i = 0; i < admitted; i++) this.timestamps.push(now);
        remaining -= admitted;
        continue;
      }

      const oldest = this.timestamps[0];
      await sleep(Math.max(1, oldest + this.windowMs - now + 1));
    }
  }
}

/** Process-wide limiter; one shared project rate budget per deployment. */
export const expoRateLimiter = new ExpoRateLimiter();

/**
 * Check whether a set of messages is within the per-request batch size limit.
 * Returns ok=false only when the caller is about to build an illegal request.
 */
export function checkBatchSize(messages: Array<{ length: number }>): RateLimitCheck {
  const total = messages.reduce((n, m) => n + m.length, 0);
  if (total === 0) return { ok: true };
  if (total > EXPO_MAX_MESSAGES_PER_REQUEST) {
    return {
      ok: false,
      reason: `batch exceeds ${EXPO_MAX_MESSAGES_PER_REQUEST} messages (got ${total})`,
    };
  }
  return { ok: true };
}

/**
 * Split messages into chunks of at most `batchSize`.
 * Returns one chunk per HTTP request we will make to Expo.
 */
export function chunkMessages<T>(messages: T[], batchSize = EXPO_MAX_MESSAGES_PER_REQUEST): T[][] {
  if (messages.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < messages.length; i += batchSize) {
    chunks.push(messages.slice(i, i + batchSize));
  }
  return chunks;
}

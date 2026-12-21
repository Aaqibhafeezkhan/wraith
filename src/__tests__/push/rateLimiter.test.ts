import { describe, it, expect } from "@jest/globals";
import {
  checkBatchSize,
  chunkMessages,
  ExpoRateLimiter,
  EXPO_MAX_MESSAGES_PER_REQUEST,
} from "../../push/rateLimiter";

describe("checkBatchSize", () => {
  it("accepts an empty batch", () => {
    expect(checkBatchSize([]).ok).toBe(true);
  });

  it("accepts exactly the per-request cap", () => {
    expect(checkBatchSize([{ length: EXPO_MAX_MESSAGES_PER_REQUEST }]).ok).toBe(true);
  });

  it("rejects a batch over the per-request cap", () => {
    const result = checkBatchSize([{ length: EXPO_MAX_MESSAGES_PER_REQUEST + 1 }]);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("batch exceeds 100 messages");
  });
});

describe("chunkMessages", () => {
  it("splits into 100-message chunks", () => {
    const chunks = chunkMessages(Array.from({ length: 250 }, (_, i) => i));
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);
  });

  it("returns no chunks for no messages", () => {
    expect(chunkMessages([])).toEqual([]);
  });
});

describe("ExpoRateLimiter", () => {
  it("admits up to the window capacity immediately", async () => {
    const limiter = new ExpoRateLimiter(2, 1000);
    const start = Date.now();
    await limiter.acquire(1);
    await limiter.acquire(1);
    expect(Date.now() - start).toBeLessThan(50);
  });

  it("waits for the window to slide before admitting over-capacity work", async () => {
    const limiter = new ExpoRateLimiter(2, 40);
    await limiter.acquire(2);
    const start = Date.now();
    await limiter.acquire(1);
    expect(Date.now() - start).toBeGreaterThanOrEqual(30);
  });

  it("admits a batch larger than the window in pieces", async () => {
    const limiter = new ExpoRateLimiter(2, 30);
    const start = Date.now();
    await limiter.acquire(5);
    expect(Date.now() - start).toBeGreaterThanOrEqual(30);
  });
});

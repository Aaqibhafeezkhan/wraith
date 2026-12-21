import { describe, it, expect } from "@jest/globals";
import { chunkMessages, checkBatchSize } from "../../push/rateLimiter";
import { shouldRetry, backoffForAttempt, isDeadTokenError, deadTokensFromTickets } from "../../push/retry";
import type { ExpoPushTicket } from "../../push/types";

// ─── rateLimiter ─────────────────────────────────────────────────────────────

describe("rateLimiter", () => {
  describe("checkBatchSize", () => {
    it("returns ok for an empty array", () => {
      expect(checkBatchSize([])).toEqual({ ok: true });
    });

    it("returns ok for exactly 100 messages", () => {
      const msgs = Array.from({ length: 100 }, (_, i) => ({ length: 1 }) as const);
      expect(checkBatchSize(msgs)).toEqual({ ok: true });
    });

    it("returns ok=false when batch exceeds 100", () => {
      const msgs = Array.from({ length: 101 }, (_, i) => ({ length: 1 }) as const);
      expect(checkBatchSize(msgs)).toEqual({ ok: false, reason: "batch exceeds 100 messages (got 101)" });
    });
  });

  describe("chunkMessages", () => {
    it("returns no chunks for an empty input", () => {
      expect(chunkMessages([])).toEqual([]);
    });

    it("returns one chunk for fewer than 100 messages", () => {
      const msgs = Array.from({ length: 3 }, (_, i) => ({ id: i }));
      expect(chunkMessages(msgs)).toEqual([msgs]);
    });

    it("splits 250 messages into three chunks of 100/100/50", () => {
      const msgs = Array.from({ length: 250 }, (_, i) => ({ id: i }));
      const chunks = chunkMessages(msgs);
      expect(chunks).toHaveLength(3);
      expect(chunks[0]).toHaveLength(100);
      expect(chunks[1]).toHaveLength(100);
      expect(chunks[2]).toHaveLength(50);
    });
  });
});

// ─── retry ───────────────────────────────────────────────────────────────────

describe("retry", () => {
  describe("shouldRetry", () => {
    it("retries 429", () => {
      expect(shouldRetry(429)).toBe(true);
    });

    it("retries 5xx", () => {
      expect(shouldRetry(500)).toBe(true);
      expect(shouldRetry(502)).toBe(true);
      expect(shouldRetry(503)).toBe(true);
    });

    it("does not retry 400", () => {
      expect(shouldRetry(400)).toBe(false);
    });

    it("does not retry 401", () => {
      expect(shouldRetry(401)).toBe(false);
    });

    it("does not retry on a successful HTTP with a DeviceNotRegistered ticket", () => {
      const ticket = { status: "error" as const, details: { error: "DeviceNotRegistered" } } as ExpoPushTicket;
      expect(shouldRetry(200, ticket)).toBe(false);
    });

    it("does not retry unknown status codes", () => {
      expect(shouldRetry(404)).toBe(false);
      expect(shouldRetry(403)).toBe(false);
      expect(shouldRetry(418)).toBe(false);
    });
  });

  describe("backoffForAttempt", () => {
    it("grows exponentially with jitter", () => {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const delay = backoffForAttempt(attempt);
        // First retry: ~1s + jitter, second: ~2s + jitter, etc., capped at 30s.
        if (attempt === 1) expect(delay).toBeGreaterThanOrEqual(1000);
        if (attempt === 2) expect(delay).toBeGreaterThanOrEqual(2000);
      }
    });

    it("caps at 30s for large attempts", () => {
      const delay = backoffForAttempt(10);
      expect(delay).toBeLessThanOrEqual(30000 + 200);
      expect(delay).toBeGreaterThanOrEqual(30000);
    });
  });

  describe("isDeadTokenError", () => {
    it("returns true for a DeviceNotRegistered ticket", () => {
      const ticket = { status: "error" as const, details: { error: "DeviceNotRegistered" } } as ExpoPushTicket;
      expect(isDeadTokenError(ticket)).toBe(true);
    });

    it("returns false for an ok ticket", () => {
      const ticket = { status: "ok" as const, id: "abc" } as ExpoPushTicket;
      expect(isDeadTokenError(ticket)).toBe(false);
    });

    it("returns false for an error ticket with a different error", () => {
      const ticket = { status: "error" as const, details: { error: "InvalidCredentials" } } as ExpoPushTicket;
      expect(isDeadTokenError(ticket)).toBe(false);
    });
  });

  describe("deadTokensFromTickets", () => {
    it("extracts only DeviceNotRegistered entries", () => {
      const tokens = ["tok-a", "tok-b", "tok-c"];
      const tickets: ExpoPushTicket[] = [
        { status: "ok" as const, id: "1" },
        { status: "error" as const, details: { error: "DeviceNotRegistered" } },
        { status: "error" as const, details: { error: "InvalidCredentials" } },
      ];
      expect(deadTokensFromTickets(tickets, tokens)).toEqual(["tok-b"]);
    });
  });
});

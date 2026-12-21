import { describe, it, expect } from "@jest/globals";
import { redactMessage, toRedacted, toAuditMessage, sanitizeReceipt } from "../../push/redact";
import { createHash } from "crypto";

// ─── redactMessage ─────────────────────────────────────────────────────────────
describe("redactMessage", () => {
  it("replaces the to field with a placeholder derived from the hash", () => {
    const message = {
      to: "ExponentPushToken[not-for-eyes]",
      title: "Test",
      body: "check",
    };
    const hash = createHash("sha256").update(message.to).digest("hex");
    const out = redactMessage(message as Record<string, unknown>, hash);
    expect(out.to).toMatch(/^<hashed:[0-9a-f]{8}/);
    expect(out.to).toBe(`<hashed:${hash.slice(0, 8)}…>`);
    expect(out.title).toBe("Test");
    expect(out.body).toBe("check");
  });

  it("does not mutate the original message", () => {
    const message = { to: "ExponentPushToken[orig]", title: "T" };
    const hash = "deadbeef";
    const out = redactMessage(message as Record<string, unknown>, hash);
    expect((message as Record<string, unknown>).to).toBe("ExponentPushToken[orig]");
    expect(out.to).toBe("<hashed:deadbeef…>");
  });

  it("leaves other fields intact when to is absent", () => {
    const message = { title: "No token" };
    const hash = "abcdef";
    const out = redactMessage(message as Record<string, unknown>, hash);
    expect(out.to).toBeUndefined();
    expect(out.title).toBe("No token");
  });

  it("handles a string to field of any length", () => {
    const message = { to: "a".repeat(200) };
    const hash = "feedface";
    const out = redactMessage(message as Record<string, unknown>, hash);
    expect(out.to).toBe("<hashed:feedface…>");
  });
});

// ─── toAuditMessage ───────────────────────────────────────────────────────────
describe("toAuditMessage", () => {
  it("keeps delivery metadata but drops the token and notification text", () => {
    const out = toAuditMessage(
      {
        to: "ExponentPushToken[secret]",
        title: "private title",
        body: "private body",
        data: { twoFactorCode: "123456" },
        badge: 1,
        channelId: "alerts",
        priority: "high",
        ttl: 300,
      },
      "abcdef0123456789",
    );

    expect(out).toEqual({
      to: "<hashed:abcdef01…>",
      badge: 1,
      channelId: "alerts",
      priority: "high",
      ttl: 300,
    });
    expect(JSON.stringify(out)).not.toContain("ExponentPushToken");
    expect(JSON.stringify(out)).not.toContain("private");
    expect(JSON.stringify(out)).not.toContain("123456");
  });

  it("leaves absent metadata out", () => {
    expect(toAuditMessage({ to: "ExponentPushToken[x]" }, "0123456789abcdef")).toEqual({
      to: "<hashed:01234567…>",
    });
  });
});

// ─── sanitizeReceipt ──────────────────────────────────────────────────────────
describe("sanitizeReceipt", () => {
  it("removes an echoed raw token from details", () => {
    const out = sanitizeReceipt({
      status: "error",
      details: { error: "DeviceNotRegistered", expoPushToken: "ExponentPushToken[dead]" },
    });
    expect(out).toEqual({ status: "error", details: { error: "DeviceNotRegistered" } });
  });

  it("leaves receipts without details unchanged", () => {
    expect(sanitizeReceipt({ status: "ok" })).toEqual({ status: "ok" });
  });

  it("does not mutate the original receipt", () => {
    const receipt = { status: "ok", details: { expoPushToken: "raw" } };
    sanitizeReceipt(receipt);
    expect(receipt.details.expoPushToken).toBe("raw");
  });
});

// ─── toRedacted ───────────────────────────────────────────────────────────────
describe("toRedacted", () => {
  it("returns a RedactedPushTicket with a redacted message and the token label", () => {
    const ticket = {
      id: 7,
      network: "mainnet",
      ticketId: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
      message: { to: "<hashed:old…>", title: "Hi", body: "body" },
      status: "ok",
      details: null,
      createdAt: new Date("2025-03-01T00:00:00Z"),
      receiptAt: null,
      receipt: null,
      tokenLabel: "alice",
    };
    const hash = createHash("sha256").update("ExponentPushToken[secret]").digest("hex");
    const out = toRedacted(ticket, hash);

    expect(out.id).toBe(7);
    expect(out.network).toBe("mainnet");
    expect(out.ticketId).toBe("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA");
    expect(out.message.to).toMatch(/^<hashed/);
    expect(out.message.title).toBe("Hi");
    expect(out.message.body).toBe("body");
    expect(out.status).toBe("ok");
    expect(out.tokenLabel).toBe("alice");
    expect(out.details).toBeNull();
  });

  it("keeps the details object when present", () => {
    const ticket = {
      id: 8,
      network: "testnet",
      ticketId: null,
      message: { to: "<hashed:err…>" },
      status: "error",
      details: { error: "DeviceNotRegistered" },
      createdAt: new Date(),
      receiptAt: new Date(),
      receipt: { status: "error", details: { error: "DeviceNotRegistered" } },
      tokenLabel: null,
    };
    const hash = "1234567890abcdef";
    const out = toRedacted(ticket, hash);
    expect(out.status).toBe("error");
    expect(out.details).toEqual({ error: "DeviceNotRegistered" });
    expect(out.receipt).toEqual({ status: "error", details: { error: "DeviceNotRegistered" } });
    expect(out.tokenLabel).toBeNull();
  });
});

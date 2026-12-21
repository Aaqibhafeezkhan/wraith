import {
  escapeHtml,
  formatMoneyFailureTelegramMessage,
  telegramAlertConfig,
  sendTelegramMoneyFailureAlert,
  resetTelegramStartupLoggedForTests,
  logTelegramAlertStartup,
} from "../linq/telegramAlert";
import { recordMoneyFailure } from "../linq/moneyFailures";
import { prisma } from "../db";
import { telegramAlertsTotal } from "../metrics";
import * as telegramAlertModule from "../linq/telegramAlert";

describe("telegramAlert module", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
  });

  describe("escapeHtml", () => {
    it("escapes &, <, > so provider messages cannot break HTML parse mode", () => {
      expect(escapeHtml("Provider <rejected> & failed > 0")).toBe(
        "Provider &lt;rejected&gt; &amp; failed &gt; 0",
      );
    });
  });

  describe("telegramAlertConfig", () => {
    it("returns null if TELEGRAM_BOT_TOKEN is missing", () => {
      delete process.env.TELEGRAM_BOT_TOKEN;
      process.env.TELEGRAM_ADMIN_CHAT_ID = "123456789";
      expect(telegramAlertConfig(process.env)).toBeNull();
    });

    it("returns null if TELEGRAM_ADMIN_CHAT_ID is missing", () => {
      process.env.TELEGRAM_BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
      delete process.env.TELEGRAM_ADMIN_CHAT_ID;
      expect(telegramAlertConfig(process.env)).toBeNull();
    });

    it("returns null if TELEGRAM_ADMIN_CHAT_ID is non-numeric or negative", () => {
      process.env.TELEGRAM_BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "@Web3Sultan";
      expect(telegramAlertConfig(process.env)).toBeNull();

      process.env.TELEGRAM_ADMIN_CHAT_ID = "-100123456";
      expect(telegramAlertConfig(process.env)).toBeNull();

      process.env.TELEGRAM_ADMIN_CHAT_ID = "0";
      expect(telegramAlertConfig(process.env)).toBeNull();
    });

    it("returns valid config when both variables are set and chat ID is a positive integer", () => {
      process.env.TELEGRAM_BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "987654321";
      expect(telegramAlertConfig(process.env)).toEqual({
        botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
        adminChatId: "987654321",
      });
    });
  });

  describe("formatMoneyFailureTelegramMessage", () => {
    it("formats message with HTML tags, escapes text, and avoids NDPA leaks", () => {
      const payload = {
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_xyz123",
        publicId: "pub_456",
        providerCode: "BANK_TIMEOUT",
        message: "Naira transfer failed: <bank route unavailable> & closed",
        firstSeen: new Date("2026-12-18T00:00:00.000Z"),
      };

      const msg = formatMoneyFailureTelegramMessage(payload);
      expect(msg).toContain("<b>🚨 Money Failure Alert</b>");
      expect(msg).toContain("<b>Network:</b> testnet");
      expect(msg).toContain("<b>Rail:</b> offramp");
      expect(msg).toContain("<b>Kind:</b> payout_rejected");
      expect(msg).toContain("<b>Order ID:</b> ord_xyz123");
      expect(msg).toContain("<b>Public ID:</b> pub_456");
      expect(msg).toContain("<b>Provider Code:</b> BANK_TIMEOUT");
      expect(msg).toContain("&lt;bank route unavailable&gt; &amp; closed");
      expect(msg).toContain("2026-12-18T00:00:00.000Z");

      // NDPA assertion: no NIN (11 digits), no bank account details, no amount
      expect(msg).not.toMatch(/\b\d{11}\b/);
      expect(msg).not.toContain("amount");
      expect(msg).not.toContain("bankCode");
    });

    it("caps message length at Telegram's 4096 character limit", () => {
      const longMessage = "A".repeat(6000);
      const msg = formatMoneyFailureTelegramMessage({
        network: "mainnet",
        rail: "onramp",
        kind: "order_failed",
        orderId: "ord_huge",
        message: longMessage,
      });

      expect(msg.length).toBeLessThanOrEqual(4096);

      const escapedLongMessage = formatMoneyFailureTelegramMessage({
        network: "&".repeat(1000),
        rail: "onramp",
        kind: "order_failed",
        orderId: "ord_escaped",
        message: "&<>💸".repeat(5000),
      });
      expect(escapedLongMessage.length).toBeLessThanOrEqual(4096);
      expect(escapedLongMessage).toMatch(/\.\.\.$/);
    });
  });

  describe("sendTelegramMoneyFailureAlert", () => {
    it("is a no-op when config is unset", async () => {
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_ADMIN_CHAT_ID;

      const fetchMock = jest.fn();
      globalThis.fetch = fetchMock;

      await sendTelegramMoneyFailureAlert({
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_1",
        message: "test",
      });

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sends POST request to Telegram API with correct chat_id and HTML body", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await sendTelegramMoneyFailureAlert({
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_1",
        message: "Payout failed",
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://api.telegram.org/bottest_token/sendMessage");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ "Content-Type": "application/json" });

      const body = JSON.parse(init.body as string);
      expect(body.chat_id).toBe("555123");
      expect(body.parse_mode).toBe("HTML");
      expect(body.link_preview_options).toEqual({ is_disabled: true });
      expect(body.text).toContain("Payout failed");
    });

    it("swallows Telegram 4xx/5xx errors and does not throw", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      const fetchMock = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ ok: false, description: "Bad Request: chat not found" }),
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        sendTelegramMoneyFailureAlert({
          network: "testnet",
          rail: "offramp",
          kind: "payout_rejected",
          orderId: "ord_1",
          message: "Payout failed",
        }),
      ).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("swallows network exceptions and does not throw", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      const fetchMock = jest.fn().mockRejectedValue(new Error("Network timeout"));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        sendTelegramMoneyFailureAlert({
          network: "testnet",
          rail: "offramp",
          kind: "payout_rejected",
          orderId: "ord_1",
          message: "Payout failed",
        }),
      ).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

    it("aborts the Telegram request after 10 seconds without throwing", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      jest.useFakeTimers();
      try {
        const fetchMock = jest.fn().mockImplementation((_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
        );
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const sending = sendTelegramMoneyFailureAlert({
          network: "testnet",
          rail: "offramp",
          kind: "payout_rejected",
          orderId: "ord_timeout",
          message: "Payout failed",
        });

        await jest.advanceTimersByTimeAsync(10_000);
        await expect(sending).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

  describe("recordMoneyFailure integration", () => {
    it("sends alert on first occurrence and does not repeat on subsequent occurrences", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      // Mock first occurrence: row created with occurrences: 1
      const upsertSpy = jest.spyOn(prisma.moneyFailure, "upsert").mockResolvedValueOnce({
        id: 1,
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_first",
        publicId: null,
        providerCode: null,
        message: "Failed",
        occurrences: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await recordMoneyFailure({
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_first",
        message: "Failed",
      });

      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second occurrence: row updated, occurrences: 2
      upsertSpy.mockResolvedValueOnce({
        id: 1,
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_first",
        publicId: null,
        providerCode: null,
        message: "Failed",
        occurrences: 2,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await recordMoneyFailure({
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_first",
        message: "Failed",
      });

      expect(upsertSpy).toHaveBeenCalledTimes(2);
      // Fetch still only called once! Repeat was silent.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not wait for Telegram delivery after recording the first occurrence", async () => {
      const sendSpy = jest
        .spyOn(telegramAlertModule, "sendTelegramMoneyFailureAlert")
        .mockImplementation(() => new Promise<void>(() => {}));

      jest.spyOn(prisma.moneyFailure, "upsert").mockResolvedValueOnce({
        id: 1,
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_non_blocking",
        publicId: null,
        providerCode: null,
        message: "Failed",
        occurrences: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await expect(
        recordMoneyFailure({
          network: "testnet",
          rail: "offramp",
          kind: "payout_rejected",
          orderId: "ord_non_blocking",
          message: "Failed",
        }),
      ).resolves.toBeUndefined();

      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it("sends alert even if database upsert throws an error (duplicate beats silence)", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      jest.spyOn(prisma.moneyFailure, "upsert").mockRejectedValueOnce(new Error("DB offline"));

      await expect(
        recordMoneyFailure({
          network: "testnet",
          rail: "offramp",
          kind: "payout_rejected",
          orderId: "ord_db_fail",
          message: "Failed",
        }),
      ).resolves.toBeUndefined();

      // Alert was still sent!
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("swallows Telegram alert errors during recordMoneyFailure", async () => {
      process.env.TELEGRAM_BOT_TOKEN = "test_token";
      process.env.TELEGRAM_ADMIN_CHAT_ID = "555123";

      const fetchMock = jest.fn().mockRejectedValue(new Error("Telegram outage"));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      jest.spyOn(prisma.moneyFailure, "upsert").mockResolvedValueOnce({
        id: 1,
        network: "testnet",
        rail: "offramp",
        kind: "payout_rejected",
        orderId: "ord_tg_fail",
        publicId: null,
        providerCode: null,
        message: "Failed",
        occurrences: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await expect(
        recordMoneyFailure({
          network: "testnet",
          rail: "offramp",
          kind: "payout_rejected",
          orderId: "ord_tg_fail",
          message: "Failed",
        }),
      ).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("logTelegramAlertStartup", () => {
    it("logs once and does not throw regardless of configuration state", () => {
      resetTelegramStartupLoggedForTests();
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_ADMIN_CHAT_ID;

      expect(() => logTelegramAlertStartup(process.env)).not.toThrow();

      // Second call is a no-op due to latch
      expect(() => logTelegramAlertStartup(process.env)).not.toThrow();
    });
  });
});

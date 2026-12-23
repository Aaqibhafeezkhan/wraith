import {
  escapeHtml,
  formatMoneyFailureTelegramMessage,
  telegramAlertConfig,
  sendTelegramMoneyFailureAlert,
  resetTelegramStartupLoggedForTests,
  logTelegramAlertStartup,
} from "../linq/telegramAlert";
import * as telegramAlert from "../linq/telegramAlert";
import { recordMoneyFailure } from "../linq/moneyFailures";
import { prisma } from "../db";

const originalEnv = { ...process.env };

const payload = {
  network: "testnet",
  rail: "offramp",
  kind: "payout_rejected",
  orderId: "ord_test_123",
  publicId: "public_test_123",
  providerCode: "BANK_TIMEOUT",
  message: "Provider <rejected> & transfer failed > 0",
  firstSeen: new Date("2026-12-18T00:00:00.000Z"),
};

const configuredEnv = {
  ...originalEnv,
  TELEGRAM_BOT_TOKEN: "test-bot-token",
  TELEGRAM_ADMIN_CHAT_ID: "987654321",
} as NodeJS.ProcessEnv;

describe("Telegram money-failure alerts", () => {
  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
    resetTelegramStartupLoggedForTests();
  });

  afterAll(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it("escapes HTML control characters in dynamic text", () => {
    expect(escapeHtml("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
  });

  it("requires both variables and a positive safe-integer private chat ID", () => {
    expect(telegramAlertConfig({ TELEGRAM_BOT_TOKEN: "token" } as NodeJS.ProcessEnv)).toBeNull();
    expect(
      telegramAlertConfig({ TELEGRAM_ADMIN_CHAT_ID: "123" } as NodeJS.ProcessEnv),
    ).toBeNull();
    expect(
      telegramAlertConfig({
        TELEGRAM_BOT_TOKEN: "token",
        TELEGRAM_ADMIN_CHAT_ID: "0",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
    expect(
      telegramAlertConfig({
        TELEGRAM_BOT_TOKEN: "token",
        TELEGRAM_ADMIN_CHAT_ID: "-123",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
    expect(
      telegramAlertConfig({
        TELEGRAM_BOT_TOKEN: "token",
        TELEGRAM_ADMIN_CHAT_ID: "12.3",
      } as NodeJS.ProcessEnv),
    ).toBeNull();
    expect(telegramAlertConfig(configuredEnv)).toEqual({
      botToken: "test-bot-token",
      adminChatId: "987654321",
    });
  });

  it("formats only operational failure fields, escapes provider text and respects Telegram's limit", () => {
    const message = formatMoneyFailureTelegramMessage(payload);
    expect(message).toContain("<b>Network:</b> testnet");
    expect(message).toContain("<b>Rail:</b> offramp");
    expect(message).toContain("<b>Kind:</b> payout_rejected");
    expect(message).toContain("<b>Order ID:</b> ord_test_123");
    expect(message).toContain("<b>Public ID:</b> public_test_123");
    expect(message).toContain("<b>Provider Code:</b> BANK_TIMEOUT");
    expect(message).toContain("Provider &lt;rejected&gt; &amp; transfer failed &gt; 0");
    expect(message).not.toMatch(/\b\d{11}\b/);
    expect(message).not.toMatch(/\bamount\b/i);

    const longMessage = formatMoneyFailureTelegramMessage({
      ...payload,
      message: "<&>".repeat(5000),
    });
    expect(longMessage.length).toBeLessThanOrEqual(4096);
    expect(longMessage).not.toMatch(/&(?!amp;|lt;|gt;)/);
  });

  it("does not call Telegram when either setting is absent", async () => {
    const fetchFn = jest.fn() as unknown as typeof fetch;
    await sendTelegramMoneyFailureAlert(
      payload,
      { env: { TELEGRAM_BOT_TOKEN: "token" } as NodeJS.ProcessEnv, fetchFn },
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("sends only to the configured chat with HTML parsing and link previews disabled", async () => {
    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "",
    }) as unknown as typeof fetch;

    await sendTelegramMoneyFailureAlert(payload, { env: configuredEnv, fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as jest.Mock).mock.calls[0];
    expect(url).toBe("https://api.telegram.org/bottest-bot-token/sendMessage");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body.chat_id).toBe("987654321");
    expect(body.parse_mode).toBe("HTML");
    expect(body.link_preview_options).toEqual({ is_disabled: true });
  });

  it("swallows Telegram HTTP and network failures", async () => {
    const failedResponse = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    }) as unknown as typeof fetch;
    await expect(
      sendTelegramMoneyFailureAlert(payload, { env: configuredEnv, fetchFn: failedResponse }),
    ).resolves.toBeUndefined();

    const rejectedFetch = jest
      .fn()
      .mockRejectedValue(new Error("request failed")) as unknown as typeof fetch;
    await expect(
      sendTelegramMoneyFailureAlert(payload, { env: configuredEnv, fetchFn: rejectedFetch }),
    ).resolves.toBeUndefined();
  });


  it("aborts Telegram requests after the 10-second deadline", async () => {
    jest.useFakeTimers();
    const fetchFn = jest.fn((...args: Parameters<typeof fetch>) =>
      new Promise<Response>((_resolve, reject) => {
        args[1]?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      }),
    ) as unknown as typeof fetch;

    try {
      const request = sendTelegramMoneyFailureAlert(payload, { env: configuredEnv, fetchFn });
      await Promise.resolve();
      jest.advanceTimersByTime(10_000);
      await expect(request).resolves.toBeUndefined();
      expect((fetchFn as unknown as jest.Mock).mock.calls[0][1].signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("alerts only on the first occurrence of an incident", async () => {
    const upsert = jest.spyOn(prisma.moneyFailure, "upsert");
    upsert
      .mockResolvedValueOnce({ occurrences: 1, createdAt: payload.firstSeen } as never)
      .mockResolvedValueOnce({ occurrences: 2, createdAt: payload.firstSeen } as never);
    const send = jest
      .spyOn(telegramAlert, "sendTelegramMoneyFailureAlert")
      .mockResolvedValue(undefined);

    await recordMoneyFailure({
      network: payload.network,
      rail: "offramp",
      kind: "payout_rejected",
      orderId: payload.orderId,
      message: payload.message,
    });
    await recordMoneyFailure({
      network: payload.network,
      rail: "offramp",
      kind: "payout_rejected",
      orderId: payload.orderId,
      message: payload.message,
    });

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not wait for the Telegram request to finish", async () => {
    jest
      .spyOn(prisma.moneyFailure, "upsert")
      .mockResolvedValueOnce({ occurrences: 1, createdAt: payload.firstSeen } as never);
    const send = jest
      .spyOn(telegramAlert, "sendTelegramMoneyFailureAlert")
      .mockReturnValue(new Promise<void>(() => undefined));

    await expect(
      recordMoneyFailure({
        network: payload.network,
        rail: "offramp",
        kind: "payout_rejected",
        orderId: payload.orderId,
        message: payload.message,
      }),
    ).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends an alert when the durable database write fails", async () => {
    jest.spyOn(prisma.moneyFailure, "upsert").mockRejectedValueOnce(new Error("database unavailable"));
    const send = jest
      .spyOn(telegramAlert, "sendTelegramMoneyFailureAlert")
      .mockResolvedValue(undefined);

    await expect(
      recordMoneyFailure({
        network: payload.network,
        rail: "onramp",
        kind: "order_failed",
        orderId: payload.orderId,
        message: payload.message,
      }),
    ).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("logs startup status once without exposing the bot token or chat ID", () => {
    const { logger } = require("../logger") as typeof import("../logger");
    const info = jest.spyOn(logger, "info").mockImplementation(() => ({ timestamp: "", level: "info", event: "" }));
    logTelegramAlertStartup({} as NodeJS.ProcessEnv);
    logTelegramAlertStartup({} as NodeJS.ProcessEnv);
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain("test-bot-token");
    expect(JSON.stringify(info.mock.calls)).not.toContain("987654321");
  });
});

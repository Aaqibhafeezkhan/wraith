/**
 * Send-only Telegram alert for durable money failures.
 *
 * Fired from `recordMoneyFailure` in `src/linq/moneyFailures.ts`. That function
 * is the single writer for every money failure across all rails (offramp,
 * onramp, bills, webhook reconciliation give-up), so one hook covers every
 * rail.
 *
 * Operational rules (NDPA & reliability):
 *   - One recipient: admin private chat (TELEGRAM_ADMIN_CHAT_ID), positive integer.
 *   - Send-only: reads no messages, handles no commands.
 *   - Once per incident: only on first occurrence of (network, kind, order).
 *   - Best effort: never throws, never delays caller, 10s request timeout.
 *   - NDPA rule: same fields as the row (network, rail, kind, orderId, publicId,
 *     providerCode, message, firstSeen). Never NIN, bank details, or amount.
 *   - User-supplied text HTML-escaped; capped at Telegram's 4096-char limit.
 *   - Bounded metric: telegram_alerts_total{outcome="sent"|"failed"|"disabled"}.
 *   - Off when unset: if either TELEGRAM_BOT_TOKEN or TELEGRAM_ADMIN_CHAT_ID
 *     is missing, alert is a no-op logging once at startup.
 */

import { logger } from "../logger";
import { telegramAlertsTotal } from "../metrics";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TIMEOUT_MS = 10_000;
const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

export interface TelegramMoneyFailurePayload {
  network: string;
  rail: string;
  kind: string;
  orderId: string | null;
  publicId?: string | null;
  providerCode?: string | null;
  message: string;
  firstSeen?: Date;
}

export interface TelegramAlertConfig {
  botToken: string;
  adminChatId: string;
}

/**
 * Escape HTML special characters so provider messages or user text cannot break HTML parse mode.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Truncate already-escaped text without cutting an HTML entity or a Unicode surrogate pair.
 * The returned length is measured in UTF-16 code units, matching JavaScript string length.
 */
function truncateEscapedText(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";

  const contentLimit = maxLength >= 3 ? maxLength - 3 : maxLength;
  let result = "";
  let index = 0;

  while (index < text.length) {
    const entity = text[index] === "&" ? /^&(amp|lt|gt);/.exec(text.slice(index)) : null;
    const token = entity?.[0] ?? String.fromCodePoint(text.codePointAt(index) ?? 0);
    if (result.length + token.length > contentLimit) break;
    result += token;
    index += token.length;
  }

  return index < text.length && maxLength >= 3 ? result + "..." : result;
}

/**
 * Validate and read configuration from environment.
 * Requires both TELEGRAM_BOT_TOKEN and a positive numeric TELEGRAM_ADMIN_CHAT_ID.
 */
export function telegramAlertConfig(env: NodeJS.ProcessEnv = process.env): TelegramAlertConfig | null {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const adminChatId = env.TELEGRAM_ADMIN_CHAT_ID?.trim();

  if (!botToken || !adminChatId) {
    return null;
  }

  // Must be a positive integer chat id for @Web3Sultan private chat
  if (!/^[1-9]\d*$/.test(adminChatId)) {
    return null;
  }

  return { botToken, adminChatId };
}

let startupLogged = false;

/**
 * Log startup configuration state once on boot.
 */
export function logTelegramAlertStartup(env: NodeJS.ProcessEnv = process.env): void {
  if (startupLogged) return;
  startupLogged = true;

  const config = telegramAlertConfig(env);
  if (!config) {
    logger.info("telegram.alert.disabled", {
      reason: "TELEGRAM_BOT_TOKEN or TELEGRAM_ADMIN_CHAT_ID unset or invalid",
    });
  } else {
    logger.info("telegram.alert.enabled");
  }
}

/** Reset startup logged flag (for unit tests). */
export function resetTelegramStartupLoggedForTests(): void {
  startupLogged = false;
}

/**
 * Format only the persisted MoneyFailure fields, with user/provider text escaped.
 * The entire HTML message stays within Telegram's 4096 UTF-16 code-unit limit.
 */
export function formatMoneyFailureTelegramMessage(payload: TelegramMoneyFailurePayload): string {
  const {
    network,
    rail,
    kind,
    orderId,
    publicId,
    providerCode,
    message,
    firstSeen = new Date(),
  } = payload;

  // Bound each metadata field so the fixed part always leaves room for the failure message.
  const field = (value: string) => truncateEscapedText(escapeHtml(value), 256);
  const lines = [
    "<b>🚨 Money Failure Alert</b>",
    "",
    `<b>Network:</b> ${field(network)}`,
    `<b>Rail:</b> ${field(rail)}`,
    `<b>Kind:</b> ${field(kind)}`,
    `<b>Order ID:</b> ${field(orderId ?? "unknown")}`,
  ];

  if (publicId) lines.push(`<b>Public ID:</b> ${field(publicId)}`);
  if (providerCode) lines.push(`<b>Provider Code:</b> ${field(providerCode)}`);

  lines.push(`<b>First Seen:</b> ${firstSeen.toISOString()}`);

  const prefix = lines.join("\n") + "\n<b>Message:</b> ";
  const remaining = MAX_TELEGRAM_MESSAGE_LENGTH - prefix.length;
  return prefix + truncateEscapedText(escapeHtml(message), remaining);
}
export interface SendTelegramAlertOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}

/**
 * Send an alert to TELEGRAM_ADMIN_CHAT_ID.
 *
 * Best-effort:
 *   - Never throws
 *   - 10s request timeout
 *   - Logs non-2xx response body without leaking bot token from URL
 *   - Records outcome in telegram_alerts_total metric
 */
export async function sendTelegramMoneyFailureAlert(
  payload: TelegramMoneyFailurePayload,
  options: SendTelegramAlertOptions = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    const fetchImpl = options.fetchFn ?? globalThis.fetch;
    const config = telegramAlertConfig(env);

    if (!config) {
      telegramAlertsTotal.inc({ outcome: "disabled" });
      return;
    }

    const text = formatMoneyFailureTelegramMessage(payload);
    const endpoint = `${TELEGRAM_API_BASE}/bot${config.botToken}/sendMessage`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: config.adminChatId,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        }),
        signal: controller.signal,
      });

      if (response.ok) {
        telegramAlertsTotal.inc({ outcome: "sent" });
        return;
      }

      const responseBody = await response.text().catch(() => "");
      telegramAlertsTotal.inc({ outcome: "failed" });
      // Never log the endpoint: it contains the bot token.
      logger.warn("telegram.alert.failed", {
        status: response.status,
        body: responseBody.slice(0, 500),
      });
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (err) {
    telegramAlertsTotal.inc({ outcome: "failed" });
    logger.warn("telegram.alert.failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
  }
}

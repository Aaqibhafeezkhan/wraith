/**
 * Send-only, best-effort Telegram alerts for recorded money failures.
 * The module never reads Telegram updates or handles bot commands.
 */
import { logger } from "../logger";
import { telegramAlertsTotal } from "../metrics";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 4096;
const MAX_FIELD_LENGTH = 256;

export interface TelegramMoneyFailurePayload {
  network: string;
  rail: string;
  kind: string;
  orderId: string;
  publicId?: string | null;
  providerCode?: string | null;
  message: string;
  firstSeen?: Date;
}

export interface TelegramAlertConfig {
  botToken: string;
  adminChatId: string;
}

export interface SendTelegramAlertOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlWithin(value: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  let output = "";
  let truncated = false;

  for (const character of value) {
    const escaped = escapeHtml(character);
    if (output.length + escaped.length > maxLength) {
      truncated = true;
      break;
    }
    output += escaped;
  }

  if (truncated && output.length < maxLength) output += "…";
  return output;
}

export function telegramAlertConfig(env: NodeJS.ProcessEnv = process.env): TelegramAlertConfig | null {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const adminChatId = env.TELEGRAM_ADMIN_CHAT_ID?.trim();

  if (!botToken || !adminChatId || !/^[1-9]\d*$/.test(adminChatId)) return null;
  if (!Number.isSafeInteger(Number(adminChatId))) return null;

  return { botToken, adminChatId };
}

let startupLogged = false;

export function logTelegramAlertStartup(env: NodeJS.ProcessEnv = process.env): void {
  if (startupLogged) return;
  startupLogged = true;

  const config = telegramAlertConfig(env);
  if (!config) {
    logger.info("telegram.alert.disabled", { reason: "configuration_missing_or_invalid" });
    return;
  }

  // Do not log the bot token or private chat identifier.
  logger.info("telegram.alert.enabled", { recipientConfigured: true });
}

/** Reset the startup latch for isolated tests. */
export function resetTelegramStartupLoggedForTests(): void {
  startupLogged = false;
}

export function formatMoneyFailureTelegramMessage(payload: TelegramMoneyFailurePayload): string {
  const firstSeen =
    payload.firstSeen && Number.isFinite(payload.firstSeen.getTime())
      ? payload.firstSeen.toISOString()
      : new Date().toISOString();

  const lines = [
    "<b>🚨 Money failure</b>",
    "",
    `<b>Network:</b> ${escapeHtmlWithin(payload.network, MAX_FIELD_LENGTH)}`,
    `<b>Rail:</b> ${escapeHtmlWithin(payload.rail, MAX_FIELD_LENGTH)}`,
    `<b>Kind:</b> ${escapeHtmlWithin(payload.kind, MAX_FIELD_LENGTH)}`,
    `<b>Order ID:</b> ${escapeHtmlWithin(payload.orderId, MAX_FIELD_LENGTH)}`,
  ];

  if (payload.publicId) {
    lines.push(`<b>Public ID:</b> ${escapeHtmlWithin(payload.publicId, MAX_FIELD_LENGTH)}`);
  }
  if (payload.providerCode) {
    lines.push(`<b>Provider Code:</b> ${escapeHtmlWithin(payload.providerCode, MAX_FIELD_LENGTH)}`);
  }
  lines.push(`<b>First Seen:</b> ${firstSeen}`);

  const prefix = lines.join("\n") + "\n<b>Message:</b> ";
  const available = Math.max(0, MAX_MESSAGE_LENGTH - prefix.length);
  return prefix + escapeHtmlWithin(payload.message, available);
}

export async function sendTelegramMoneyFailureAlert(
  payload: TelegramMoneyFailurePayload,
  options: SendTelegramAlertOptions = {},
): Promise<void> {
  const config = telegramAlertConfig(options.env ?? process.env);
  if (!config) {
    telegramAlertsTotal.inc({ outcome: "disabled" });
    return;
  }

  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(
      `${TELEGRAM_API_BASE}/bot${config.botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: config.adminChatId,
          text: formatMoneyFailureTelegramMessage(payload),
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        }),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      telegramAlertsTotal.inc({ outcome: "failed" });
      const body = await response.text().catch(() => "");
      // Telegram's error body distinguishes an invalid chat from a revoked token.
      // Never log the request URL: it contains the bot token.
      logger.warn("telegram.alert.failed", {
        status: response.status,
        body: body.split(config.botToken).join("[REDACTED]").slice(0, 500),
      });
      return;
    }

    telegramAlertsTotal.inc({ outcome: "sent" });
  } catch (error) {
    telegramAlertsTotal.inc({ outcome: "failed" });
    // Error messages can contain request URLs; log only the error class.
    logger.warn("telegram.alert.failed", {
      reason: error instanceof Error ? error.name : "unknown",
    });
  } finally {
    clearTimeout(timeout);
  }
}

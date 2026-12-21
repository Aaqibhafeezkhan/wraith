/**
 * Redaction helpers for push-ticket payloads.
 *
 * A raw Expo push token is the only credential a device presents to receive
 * pushes, so it must never be stored, logged or returned. `PushTicket.message`
 * keeps only delivery metadata: the token is replaced by a placeholder derived
 * from its SHA-256 hash, and the notification title/body/data (which can carry
 * personal text) are dropped at write time.
 *
 * Receipts need the same treatment: Expo may echo `expoPushToken` inside
 * `details`, and that is a raw credential too. {@link sanitizeReceipt} removes
 * it before the receipt is stored.
 */

/** Replace the `to` field with a placeholder derived from the token hash. */
export function redactMessage(message: Record<string, unknown>, tokenHash: string): Record<string, unknown> {
  const out = { ...message } as Record<string, unknown>;
  if (typeof out.to === "string" && out.to.length > 0) {
    out.to = `<hashed:${tokenHash.slice(0, 8)}…>`;
  }
  return out;
}

/** The only fields of a message that are safe to keep for audit. */
const AUDIT_MESSAGE_FIELDS = ["sound", "badge", "channelId", "priority", "ttl"] as const;

/**
 * Build the copy of a message stored in `PushTicket.message`.
 *
 * The token is hashed and the title/body/data are removed: an audit row needs
 * to say *that* a push was sent and how, not reproduce the notification or the
 * device credential.
 */
export function toAuditMessage(
  message: Record<string, unknown>,
  tokenHash: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    to: `<hashed:${tokenHash.slice(0, 8)}…>`,
  };
  for (const field of AUDIT_MESSAGE_FIELDS) {
    if (message[field] !== undefined) out[field] = message[field];
  }
  return out;
}

/** Remove any raw token Expo echoes back inside a receipt's `details`. */
export function sanitizeReceipt(receipt: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...receipt };
  const details = out.details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const cleaned = { ...(details as Record<string, unknown>) };
    delete cleaned.expoPushToken;
    delete cleaned.token;
    delete cleaned.to;
    out.details = cleaned;
  }
  return out;
}

/** Redacted shape returned by API and audit queries. */
export type RedactedPushTicket = {
  id: number;
  network: string;
  ticketId: string | null;
  /** `to` is redacted; the rest of the message is audit metadata only. */
  message: Record<string, unknown>;
  status: "ok" | "error";
  details: Record<string, unknown> | null;
  createdAt: Date;
  receiptAt: Date | null;
  receipt: Record<string, unknown> | null;
  /** Short label of the owning token, if one was stored. */
  tokenLabel: string | null;
};

export function toRedacted(
  ticket: {
    id: number;
    network: string;
    ticketId: string | null;
    message: Record<string, unknown>;
    status: string;
    details: Record<string, unknown> | null;
    createdAt: Date;
    receiptAt: Date | null;
    receipt: Record<string, unknown> | null;
    tokenLabel: string | null;
  },
  tokenHash: string,
): RedactedPushTicket {
  return {
    id: ticket.id,
    network: ticket.network,
    ticketId: ticket.ticketId,
    message: redactMessage(ticket.message, tokenHash),
    status: ticket.status as "ok" | "error",
    details: ticket.details,
    createdAt: ticket.createdAt,
    receiptAt: ticket.receiptAt,
    receipt: ticket.receipt,
    tokenLabel: ticket.tokenLabel,
  };
}

import { prisma } from "../db";
import { createHash } from "crypto";
import type { ExpoPushMessage, ExpoPushTicket, Network } from "./types";
import { toRedacted, toAuditMessage, sanitizeReceipt, type RedactedPushTicket } from "./redact";
import type { Prisma } from "@prisma/client";

/**
 * The database stores only the SHA-256 hex of an Expo push token, never the
 * token itself. Every lookup path hashes the raw token the same way, so
 * `PushToken.token` and `PushTicket.tokenHash` are directly comparable.
 */
export function hashPushToken(token: string): string {
  return createHash("sha256").update(token.trim()).digest("hex");
}

export type StoredPushTicket = {
  id: number;
  network: Network;
  ticketId: string | null;
  message: Record<string, unknown>;
  status: string;
  details: Record<string, unknown> | null;
  createdAt: Date;
  receiptAt: Date | null;
  receipt: Record<string, unknown> | null;
  tokenLabel: string | null;
};

/** A registered token, as far as callers outside this module ever see it. */
export type TokenRegistration = {
  tokenHash: string;
  label: string | null;
  active: boolean;
};

/**
 * Persist one ticket for audit/receipt polling.
 *
 * The message copy is already redacted: no raw token and no notification text
 * is written to `PushTicket.message`.
 */
export async function storeTicket(
  network: Network,
  message: ExpoPushMessage,
  ticket: ExpoPushTicket,
): Promise<{ row: StoredPushTicket; tokenHash: string }> {
  const tokenHash = hashPushToken(message.to);
  const auditMessage = toAuditMessage(message as unknown as Record<string, unknown>, tokenHash);
  // Expo can echo a raw token in ticket details too; store only the sanitised
  // copy so no credential reaches the audit row.
  const rawDetails: Record<string, unknown> | null =
    ticket.details && typeof ticket.details === "object"
      ? { ...(ticket.details as Record<string, unknown>) }
      : null;
  const details = rawDetails
    ? ((sanitizeReceipt({ details: rawDetails }).details as Record<string, unknown>) ?? null)
    : null;

  const data: Prisma.PushTicketUncheckedCreateInput = {
    network,
    ticketId: ticket.id ?? null,
    tokenHash,
    message: auditMessage as Prisma.InputJsonValue,
    status: ticket.status,
  };
  if (details) data.details = details as Prisma.InputJsonValue;

  const row = await prisma.pushTicket.create({ data });

  return {
    row: {
      id: row.id,
      network: row.network as Network,
      ticketId: row.ticketId,
      message: row.message as Record<string, unknown>,
      status: row.status,
      details: row.details as Record<string, unknown> | null,
      createdAt: row.createdAt,
      receiptAt: row.receiptAt,
      receipt: row.receipt as Record<string, unknown> | null,
      tokenLabel: null,
    },
    tokenHash,
  };
}

/** Mark one ticket as having a receipt (polled later), storing the receipt JSON. */
export async function recordReceipt(
  ticketId: number,
  receipt: Record<string, unknown>,
): Promise<void> {
  await prisma.pushTicket.update({
    where: { id: ticketId },
    data: {
      receiptAt: new Date(),
      receipt: sanitizeReceipt(receipt) as Prisma.InputJsonValue,
    },
  });
}

/**
 * On a DeviceNotRegistered receipt, mark the owning token inactive so the
 * sender will skip it. `PushTicket.tokenHash` and `PushToken.token` hold the
 * same SHA-256 hex, so this matches the row that actually exists.
 */
export async function markTokenDeadByReceipt(ticketId: number): Promise<void> {
  const ticket = await prisma.pushTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || !ticket.tokenHash) return;

  await prisma.pushToken.updateMany({
    where: {
      network: ticket.network as Network,
      token: ticket.tokenHash,
    },
    data: { active: false },
  });
}

/**
 * Register (or re-activate) a device token.
 *
 * Only the hash is persisted. Re-registering an existing token flips it back to
 * active and updates the label; it never creates a duplicate row.
 */
export async function registerToken(
  network: Network,
  rawToken: string,
  label?: string,
): Promise<TokenRegistration> {
  const tokenHash = hashPushToken(rawToken);
  const update: { active: boolean; label?: string } = { active: true };
  if (label !== undefined) update.label = label;

  const row = await prisma.pushToken.upsert({
    where: { network_token: { network, token: tokenHash } },
    create: {
      network,
      token: tokenHash,
      label: label ?? null,
      active: true,
    },
    update,
  });

  return { tokenHash, label: row.label ?? null, active: row.active };
}

/** Soft-delete a token by its SHA-256 hash. Returns the number of rows updated. */
export async function deactivateToken(network: Network, tokenHash: string): Promise<number> {
  const result = await prisma.pushToken.updateMany({
    where: { network, token: tokenHash },
    data: { active: false },
  });
  return result.count;
}

/**
 * The active/label state for a set of token hashes, keyed by hash.
 *
 * One query per send batch instead of one per message. A hash absent from the
 * map was never registered, and is allowed to send: registration is an opt-in
 * subscription registry, not an allowlist.
 */
export async function tokensByHash(
  network: Network,
  tokenHashes: string[],
): Promise<Map<string, { label: string | null; active: boolean }>> {
  if (tokenHashes.length === 0) return new Map();

  const rows = await prisma.pushToken.findMany({
    where: { network, token: { in: tokenHashes } },
    select: { token: true, label: true, active: true },
  });

  return new Map(rows.map((row) => [row.token, { label: row.label ?? null, active: row.active }]));
}

/**
 * Physically delete inactive tokens older than `olderThan`.
 *
 * Deactivation is immediate; deletion is the slow cleanup so a receipt that is
 * still in flight can still be attributed to a row. The scheduler calls this.
 */
export async function pruneInactiveTokens(olderThan: Date): Promise<number> {
  const result = await prisma.pushToken.deleteMany({
    where: { active: false, updatedAt: { lt: olderThan } },
  });
  return result.count;
}

/**
 * List push tickets for audit, with redaction applied.
 */
export async function listTickets(
  network: Network,
  limit = 50,
  offset = 0,
): Promise<RedactedPushTicket[]> {
  const rows = await prisma.pushTicket.findMany({
    where: { network },
    orderBy: { createdAt: "desc" },
    take: limit,
    skip: offset,
  });

  // PushToken.token is the same hash stored on the ticket, so labels resolve
  // without ever touching a raw device token.
  const hashes = [...new Set(rows.map((row) => row.tokenHash))];
  const tokens = hashes.length
    ? await prisma.pushToken.findMany({
        where: { network, token: { in: hashes } },
        select: { token: true, label: true },
      })
    : [];

  const tokenByHash = new Map<string, string | null>();
  for (const token of tokens) {
    tokenByHash.set(token.token, token.label ?? null);
  }

  return rows.map((row) =>
    toRedacted(
      {
        id: row.id,
        network: row.network as Network,
        ticketId: row.ticketId,
        message: row.message as Record<string, unknown>,
        status: row.status,
        details: row.details as Record<string, unknown> | null,
        createdAt: row.createdAt,
        receiptAt: row.receiptAt,
        receipt: row.receipt as Record<string, unknown> | null,
        tokenLabel: tokenByHash.get(row.tokenHash) ?? null,
      },
      row.tokenHash,
    ),
  );
}

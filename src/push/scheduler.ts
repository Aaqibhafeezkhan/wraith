import { prisma } from "../db";
import type { Network } from "./types";
import type { Prisma } from "@prisma/client";
import { ExpoClient } from "./expoClient";
import { markTokenDeadByReceipt, pruneInactiveTokens, recordReceipt } from "./store";
import { sanitizeReceipt } from "./redact";

/**
 * Polls Expo push receipts for outstanding tickets and prunes dead tokens.
 *
 * This is the slow path: tickets themselves catch most DeviceNotRegistered
 * errors at send time. The receipt poller catches the slower case where Expo
 * accepted the ticket but the underlying APNs/FCM later reported the device
 * unsubscribed.
 *
 * One scheduled pass:
 *   1. Settle tickets that can never be polled: rows with no `ticketId`, and
 *      tickets older than Expo's 24-hour receipt window. Both are marked with a
 *      receipt so they leave the outstanding set instead of occupying the head
 *      of the polling queue forever.
 *   2. Fetch up to 1000 still-pollable tickets (older than the 15-minute receipt
 *      delay) and poll them in groups of at most 1000 per Expo request.
 *   3. On DeviceNotRegistered, mark the owning token inactive.
 *   4. Delete inactive tokens whose update is older than the retention window.
 */

const RECEIPT_POLL_DELAY_MS = 15 * 60 * 1000; // 15 minutes, per Expo docs
const RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // Expo keeps receipts for 24h
const RECEIPT_BATCH_SIZE = 1000; // Expo's receipts endpoint cap
const INACTIVE_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** In-process scheduler handle; callers can call stop() to cancel. */
export type PushScheduler = {
  start: () => void;
  stop: () => void;
};

/**
 * Build a receipt polling scheduler.
 *
 * The immediate first tick runs in the background (and swallows its own
 * errors), so a deployment without push configuration still starts normally.
 */
export function createReceiptScheduler(
  expoClient: ExpoClient,
  pollIntervalMs = 5 * 60 * 1000,
): PushScheduler {
  let handle: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pollOutstandingReceipts(expoClient);
    } catch (err) {
      console.error("[push/scheduler] receipt sweep failed:", err);
    } finally {
      running = false;
    }
  };

  return {
    start() {
      if (handle) return;
      handle = setInterval(() => void tick(), pollIntervalMs);
      // Do not keep the process alive on our own: the HTTP server owns the
      // lifecycle, and a stray interval would also stall test runners.
      handle.unref?.();
      // Run once immediately so a freshly started process does not wait a full
      // interval before the first receipt sweep.
      void tick();
    },
    stop() {
      if (handle) {
        clearInterval(handle);
        handle = null;
      }
    },
  };
}

/**
 * A ticket is outstanding until a receipt is recorded; `receiptAt` is the
 * authoritative flag (set at the same time as the receipt JSON), so it works
 * whether the nullable column holds SQL NULL or JSON null.
 */
function outstandingReceipt(): Prisma.PushTicketWhereInput {
  return { receiptAt: null };
}

/**
 * Mark rows that can never receive a receipt.
 *
 * These are the tickets that used to clog the queue: without a `ticketId` there
 * is nothing to ask Expo about, and after 24 hours Expo no longer answers. Both
 * get an explanatory receipt so they stop being "outstanding" and cannot block
 * newer tickets behind the batch limit.
 */
async function settleUnpollableTickets(now: Date): Promise<void> {
  await prisma.pushTicket.updateMany({
    where: {
      ...outstandingReceipt(),
      createdAt: { lt: new Date(now.getTime() - RECEIPT_MAX_AGE_MS) },
    },
    data: {
      receiptAt: now,
      receipt: {
        status: "error",
        details: { error: "ReceiptExpired" },
      } as Prisma.InputJsonValue,
    },
  });

  await prisma.pushTicket.updateMany({
    where: {
      ...outstandingReceipt(),
      ticketId: null,
      createdAt: { lt: new Date(now.getTime() - RECEIPT_POLL_DELAY_MS) },
    },
    data: {
      receiptAt: now,
      receipt: {
        status: "error",
        details: { error: "NoTicketId" },
      } as Prisma.InputJsonValue,
    },
  });
}

async function pollOutstandingReceipts(expoClient: ExpoClient) {
  const now = new Date();

  await settleUnpollableTickets(now);

  const overdue = await prisma.pushTicket.findMany({
    where: {
      ...outstandingReceipt(),
      ticketId: { not: null },
      createdAt: {
        gt: new Date(now.getTime() - RECEIPT_MAX_AGE_MS),
        lt: new Date(now.getTime() - RECEIPT_POLL_DELAY_MS),
      },
    },
    take: RECEIPT_BATCH_SIZE,
    orderBy: { createdAt: "asc" },
    select: { id: true, network: true, ticketId: true },
  });

  if (overdue.length > 0) {
    // Group by network so each request belongs to one project.
    const byNetwork = new Map<Network, Array<{ id: number; ticketId: string }>>();
    for (const ticket of overdue) {
      if (!ticket.ticketId) continue;
      const list = byNetwork.get(ticket.network as Network) ?? [];
      list.push({ id: ticket.id, ticketId: ticket.ticketId });
      byNetwork.set(ticket.network as Network, list);
    }

    for (const tickets of byNetwork.values()) {
      for (let offset = 0; offset < tickets.length; offset += RECEIPT_BATCH_SIZE) {
        const batch = tickets.slice(offset, offset + RECEIPT_BATCH_SIZE);
        try {
          const result = await expoClient.getReceipts(batch.map((ticket) => ticket.ticketId));
          const data = result?.data;
          if (!data || typeof data !== "object") continue;

          for (const key of Object.keys(data)) {
            const receipt = data[key];
            if (!receipt || typeof receipt !== "object") continue;
            const ticketRow = batch.find((ticket) => ticket.ticketId === key);
            if (!ticketRow) continue;

            const clean = sanitizeReceipt(receipt as unknown as Record<string, unknown>);
            if (clean.status === "error") {
              const details = clean.details as { error?: string } | undefined;
              if (details?.error === "DeviceNotRegistered") {
                await markTokenDeadByReceipt(ticketRow.id);
              }
            }
            await recordReceipt(ticketRow.id, clean);
          }
        } catch (err) {
          // One failed batch must not stop the other networks/batches.
          console.error("[push/scheduler] receipt polling failed:", err);
        }
      }
    }
  }

  await pruneInactiveTokens(new Date(now.getTime() - INACTIVE_TOKEN_RETENTION_MS));
}

import crypto from "crypto";
import { prisma } from "../db";
import { transferEmitter } from "../events";
import type { TransferEvent } from "../events";

// ─── Config ───────────────────────────────────────────────────────────────────
const MAX_ATTEMPTS = 5;

/**
 * Exponential backoff delays (seconds) indexed by attempt number (1-based).
 * Attempt 1 = immediate, 2 = 30s, 3 = 5min, 4 = 30min, 5 = 2h
 */
const BACKOFF_SECONDS = [0, 30, 300, 1800, 7200];

// How often the retry loop scans for due deliveries (ms)
export const RETRY_POLL_MS = 15_000;

// Grace period before the retry loop picks up a stranded attempts=0 delivery (ms)
export const FIRST_ATTEMPT_GRACE_MS = 60_000;

// Lease duration when claiming a due delivery before sending (ms)
export const CLAIM_LEASE_MS = 60_000;

// Maximum number of deliveries sent concurrently in a single retry sweep
export const RETRY_CONCURRENCY = 5;

// Number of days to retain finished (success / failed) delivery rows
export const DELIVERY_RETENTION_DAYS = 14;

// How often finished deliveries are pruned (ms)
const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

// ─── Types ────────────────────────────────────────────────────────────────────
interface WebhookFilter {
  contract?:   string;
  from?:       string;
  to?:         string;
  min_amount?: string; // decimal string — compared as BigInt
}

// ─── HMAC signing ─────────────────────────────────────────────────────────────
/**
 * Sign a JSON string with the subscription's secret.
 * Produces the value for the X-Wraith-Signature header.
 */
export function signPayload(secret: string, body: string): string {
  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(body);
  return "sha256=" + hmac.digest("hex");
}

// ─── Filter evaluation ────────────────────────────────────────────────────────
/**
 * Returns true when a transfer matches the subscription's filter.
 * A null/empty filter matches everything.
 */
export function matchesFilter(
  transfer: TransferEvent,
  filter: WebhookFilter | null | undefined
): boolean {
  if (!filter) return true;
  if (filter.contract   && transfer.contractId   !== filter.contract)   return false;
  if (filter.from       && transfer.fromAddress  !== filter.from)       return false;
  if (filter.to         && transfer.toAddress    !== filter.to)         return false;
  if (filter.min_amount && BigInt(transfer.amount) < BigInt(filter.min_amount)) return false;
  return true;
}

// ─── Single delivery attempt ──────────────────────────────────────────────────
/**
 * POST the payload to the subscriber's URL and update the delivery row.
 * Schedules a retry if the attempt fails and attempts < MAX_ATTEMPTS.
 */
export async function attemptDelivery(deliveryId: number): Promise<void> {
  const delivery = await prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { subscription: true },
  });

  if (!delivery || !delivery.subscription.active) return;
  if (delivery.status === "success") return;

  const body    = JSON.stringify(delivery.payload);
  const sig     = signPayload(delivery.subscription.secret, body);
  const attempt = delivery.attempts + 1;

  let statusCode: number | null = null;
  let error: string | null      = null;
  let success                   = false;

  try {
    const res = await fetch(delivery.subscription.url, {
      method:  "POST",
      headers: {
        "Content-Type":       "application/json",
        "X-Wraith-Signature": sig,
        "X-Wraith-Delivery":  String(delivery.id),
      },
      body,
      signal: AbortSignal.timeout(10_000), // 10-second timeout
    });

    statusCode = res.status;
    success    = res.ok;
  } catch (err) {
    error = (err as Error).message;
  }

  const now = new Date();

  if (success) {
    await prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status:         "success",
        attempts:       attempt,
        lastStatusCode: statusCode,
        lastError:      null,
        nextRetryAt:    null,
        deliveredAt:    now,
      },
    });
    return;
  }

  // Failed — schedule retry or mark permanently failed
  const canRetry     = attempt < MAX_ATTEMPTS;
  const delaySecs    = canRetry ? BACKOFF_SECONDS[attempt] ?? 7200 : 0;
  const nextRetryAt  = canRetry ? new Date(now.getTime() + delaySecs * 1000) : null;

  await prisma.webhookDelivery.update({
    where: { id: deliveryId },
    data: {
      status:         canRetry ? "pending" : "failed",
      attempts:       attempt,
      lastStatusCode: statusCode,
      lastError:      error ?? `HTTP ${statusCode}`,
      nextRetryAt,
    },
  });

  if (!canRetry) {
    console.warn(
      `[webhooks] Delivery ${deliveryId} permanently failed after ${attempt} attempts`
    );
  }
}

// ─── Enqueue deliveries for a new transfer ────────────────────────────────────
/**
 * Called on every new transfer. Finds matching active subscriptions and
 * creates WebhookDelivery rows, then fires the first attempt immediately.
 */
export async function enqueueDeliveries(transfer: TransferEvent): Promise<void> {
  const subscriptions = await prisma.webhookSubscription.findMany({
    where: { active: true },
  });

  for (const sub of subscriptions) {
    const filter = sub.filter as WebhookFilter | null;
    if (!matchesFilter(transfer, filter)) continue;

    const payload = {
      id:             transfer.eventId,
      contractId:     transfer.contractId,
      eventType:      transfer.eventType,
      fromAddress:    transfer.fromAddress,
      toAddress:      transfer.toAddress,
      amount:         transfer.amount,
      ledger:         transfer.ledger,
      ledgerClosedAt: transfer.ledgerClosedAt,
      txHash:         transfer.txHash,
    };

    const delivery = await prisma.webhookDelivery.create({
      data: {
        subscriptionId: sub.id,
        eventId:        transfer.eventId,
        payload,
        status:         "pending",
        nextRetryAt:    new Date(),
      },
    });

    // Fire immediately — don't await so we don't block the indexer
    attemptDelivery(delivery.id).catch((e) =>
      console.error(`[webhooks] Delivery ${delivery.id} error:`, e)
    );
  }
}

// ─── Concurrency helper ───────────────────────────────────────────────────────
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

// ─── Claim & send ─────────────────────────────────────────────────────────────
/**
 * Atomically claim a due delivery by pushing its nextRetryAt forward,
 * then attempt delivery only if this process won the claim.
 */
async function claimAndAttemptDelivery(delivery: {
  id: number;
  nextRetryAt: Date | null;
}): Promise<void> {
  const claimUntil = new Date(Date.now() + CLAIM_LEASE_MS);
  const claimed = await prisma.webhookDelivery.updateMany({
    where: {
      id:          delivery.id,
      status:      "pending",
      nextRetryAt: delivery.nextRetryAt,
    },
    data: {
      nextRetryAt: claimUntil,
    },
  });

  if (claimed.count !== 1) return;

  await attemptDelivery(delivery.id);
}

// ─── Retry sweep ──────────────────────────────────────────────────────────────
/**
 * Runs a single sweep for due deliveries:
 * - retries (attempts > 0) whose nextRetryAt has passed
 * - stranded first attempts (attempts = 0) older than FIRST_ATTEMPT_GRACE_MS
 */
export async function runRetrySweep(now: Date = new Date()): Promise<void> {
  const strandedCutoff = new Date(now.getTime() - FIRST_ATTEMPT_GRACE_MS);

  const due = await prisma.webhookDelivery.findMany({
    where: {
      status:      "pending",
      nextRetryAt: { lte: now },
      OR: [
        { attempts: { gt: 0 } },
        { attempts: 0, createdAt: { lte: strandedCutoff } },
      ],
    },
    take: 50,
    orderBy: { nextRetryAt: "asc" },
  });

  await runWithConcurrency(due, RETRY_CONCURRENCY, async (delivery) => {
    try {
      await claimAndAttemptDelivery(delivery);
    } catch (e) {
      console.error(`[webhooks] Retry ${delivery.id} error:`, e);
    }
  });
}

// ─── Prune finished deliveries ────────────────────────────────────────────────
/**
 * Delete finished deliveries (success or permanently failed) older than
 * DELIVERY_RETENTION_DAYS. Pending deliveries are never deleted.
 */
export async function pruneOldDeliveries(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(
    now.getTime() - DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000
  );

  const result = await prisma.webhookDelivery.deleteMany({
    where: {
      status:    { in: ["success", "failed"] },
      updatedAt: { lt: cutoff },
    },
  });

  return result.count;
}

// ─── Start webhook worker ─────────────────────────────────────────────────────
/**
 * Wire up the transfer emitter listener, retry loop, and retention pruner.
 * Returns a stop function that cleans up listeners and timers.
 * Call once at application startup (from index.ts).
 */
export function startWebhookWorker(): () => void {
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pruneTimer: ReturnType<typeof setInterval> | null = null;

  const onTransfer = (transfer: TransferEvent) => {
    enqueueDeliveries(transfer).catch((e) =>
      console.error("[webhooks] Enqueue error:", e)
    );
  };

  transferEmitter.on("transfer:new", onTransfer);

  const scheduleNextSweep = () => {
    if (stopped) return;
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      if (stopped) return;
      try {
        await runRetrySweep();
      } catch (err) {
        console.error("[webhooks] Retry loop error:", err);
      }
      scheduleNextSweep();
    }, RETRY_POLL_MS);
    retryTimer.unref?.();
  };

  scheduleNextSweep();

  pruneTimer = setInterval(() => {
    pruneOldDeliveries().catch((err) =>
      console.error("[webhooks] Prune error:", err)
    );
  }, PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();

  console.log("[webhooks] Worker started — listening for transfers");

  return () => {
    stopped = true;
    transferEmitter.off("transfer:new", onTransfer);
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
  };
}

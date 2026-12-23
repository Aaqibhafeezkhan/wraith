import express, { Request, Response, Router } from "express";

import {
  SIGNATURE_HEADER,
  parseEvent,
  readWebhookAmountNgn,
  resolveEventNetwork,
  verifySignature,
} from "../linq/webhook";
import { recordMoneyFailure } from "../linq/moneyFailures";
import { reconcileNgnOrder } from "../linq/ngnOrders";
import { reconcileOfframpOrder } from "../linq/offrampOrders";
import { webhookAmountSkippedTotal } from "../metrics";
import { DEFAULT_NETWORK } from "../network";

/**
 * Linq's webhook, for every rail.
 *
 * One endpoint carries offramp, onramp and bill events, and the body does not
 * say which rail an event belongs to — only an `orderId` (and, optionally, a
 * `network`). So reconciliation is "find the order that id belongs to" using
 * the compound `(network, orderId)` key: the offramp table first, then the NGN
 * one. An id in neither is not ours. A missing network resolves to the
 * deployment's configured network; an invalid one is ignored.
 *
 * The bill case is what made this necessary. An onramp delivering XLM shows up
 * on-chain, where the indexer already sees it and the address subscription
 * pushes it; a biller refusing to vend after the user has paid shows up
 * nowhere unless this runs.
 *
 * MUST be mounted before express.json(). Linq signs the raw request body, so
 * any middleware that parses and re-serialises it first destroys the ability
 * to verify - the bytes change even when the value does not. wraith applies
 * express.json() globally in api.ts, which is exactly the trap Linq's own docs
 * warn about, so this router brings its own express.raw() and is mounted ahead
 * of it.
 *
 * The endpoint is public and its events assert that money moved, so an
 * unverified body is rejected before anything is read out of it.
 */
export function createLinqWebhookRouter(): Router {
  const router = Router();

  router.post(
    "/",
    express.raw({ type: "*/*" }),
    async (req: Request, res: Response) => {
      const secret = process.env.LINQ_WEBHOOK_SECRET?.trim() ?? "";
      const signature = req.header(SIGNATURE_HEADER) ?? undefined;
      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");

      if (!verifySignature(raw, signature, secret)) {
        // Deliberately terse. Saying which part failed tells a prober whether
        // they had the shape right.
        res.status(401).json({ error: "Invalid signature" });
        return;
      }

      const event = parseEvent(raw);
      if (!event) {
        res.status(400).json({ error: "Unrecognised event" });
        return;
      }

      // Acknowledge first, reconcile after. Linq times out at 10 seconds and
      // marks the delivery failed, and a database write on a throttled
      // instance can outlast that - at which point they retry an event we did
      // in fact process.
      res.status(200).json({ ok: true });

      try {
        // Amount guard: an amount that cannot be used is dropped, but the event
        // is not. A failed order reported with a bad amount is still a failed
        // order, so its status is applied below with no amount. The amount is
        // counted and logged, so the loss is visible rather than silent.
        //
        // The band cannot catch a scale error, because the router has the
        // webhook but not the order row: a 100x drift on a small order stays
        // well inside the band. That comparison needs both numbers and so
        // lives in reconcileNgnOrder, where the stored amount is loaded.
        const amount = readWebhookAmountNgn(event.amountNGN);
        if (amount.skipped) {
          webhookAmountSkippedTotal.inc({ reason: amount.skipped });
          console.error(
            `[linq] dropping amountNGN ${String(event.amountNGN)} from webhook for order ${event.orderId} (${amount.skipped}); status still applied`,
          );
        }
        // Built once, with the amount replaced. Both reconcilers write
        // settledNGN whenever amountNGN is present, so an unusable amount must
        // be absent here, not merely ignored.
        const reconcilable = { ...event, amountNGN: amount.amountNGN };

        // Idempotent and terminal-order-safe: the update targets a row keyed on
        // (network, orderId) and writes the settled figures. A redelivery of
        // the SAME event writes the same values a second time, which is a
        // no-op rather than a double-count (pinned in
        // __tests__/routes/idempotency.test.ts).
        // Nothing here creates a row - an event for an order we never placed
        // is not ours to act on.
        //
        // Order-safe for finished orders: a late non-terminal delivery (such as
        // `order.processing` arriving after `order.completed` or `order.failed`)
        // is logged once and ignored without touching status or settled amounts.
        // A different terminal status (e.g. `refunded` after `completed`), a
        // failure ending (e.g. `rejected`), and a refund or reversal in progress
        // (e.g. `refund_pending`) still pass through: an in-progress unwind
        // updates status so the sweep picks the order up again, and a money
        // failure is recorded once a final failure ending arrives.
        const network = resolveEventNetwork(event);
        if (!network) {
          console.warn(`[linq] webhook for order ${event.orderId} names an invalid network`);
          return;
        }

        // Same reconciliation the periodic sweep uses, so a webhook that
        // arrives late and a poll that arrives first cannot disagree.
        if (await reconcileOfframpOrder(reconcilable)) return;

        // Not an offramp order — try the onramp/bill table before giving up.
        if (await reconcileNgnOrder(reconcilable)) return;
        console.warn(`[linq] webhook for unknown order ${event.orderId}`);
      } catch (err) {
        // The response has already gone, so this cannot fail the delivery.
        // Logged loudly because the reconciliation is now missing and only the
        // status poll will catch it up.
        console.error("[linq] failed to reconcile webhook:", err);

        // "Reconciliation gave up" is its own money-affecting failure: the
        // event asserts money moved, and our rows no longer describe it. The
        // rail is unknown here — the event may name an order in either table
        // and the lookup itself is what failed. The error's name only: a
        // database error's message is not operator-facing prose.
        await recordMoneyFailure({
          network: DEFAULT_NETWORK,
          rail: "unknown",
          kind: "reconcile_failed",
          orderId: event.orderId,
          providerCode: event.status ?? event.event,
          message:
            `Webhook event "${event.event}" for order ${event.orderId} could not be reconciled ` +
            `(${(err as Error)?.name ?? "unknown error"}); only a status poll can catch it up.`,
        });
      }
    },
  );

  return router;
}

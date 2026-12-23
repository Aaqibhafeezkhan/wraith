import { when } from "../prismaWhen";
import { Router, Request, Response, NextFunction } from "express";
import rateLimit, { type RateLimitRequestHandler } from "express-rate-limit";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { parseOr400 } from "../openapi/validation";
import { MAX_REQUESTS_RANGE, WINDOW_MS_RANGE, readLimitEnv } from "../utils/env";
import { sendError } from "./errors";
import { isOperator } from "./ops";
import { presentedSecret, secretMatches } from "./webhookAccess";
import {
  webhookCreateBodySchema,
  webhookDeliveriesParamsSchema,
  webhookDeliveriesQuerySchema,
  webhookDeleteParamsSchema,
} from "../openapi/schemas";

/**
 * Webhooks router — mounts at /webhooks
 *
 * Endpoints:
 *   POST   /webhooks                        — create a subscription
 *   GET    /webhooks                        — list the caller's subscriptions (secret redacted)
 *   DELETE /webhooks/:id                    — delete a subscription
 *   GET    /webhooks/:id/deliveries         — query the delivery log
 *
 * Creating one is open. Everything else needs the secret it was created with,
 * as `Authorization: Bearer <secret>`; see `./webhookAccess.ts`. The operator
 * token lists every subscription.
 *
 * The `secret` field is never returned by GET endpoints.
 */

/** The columns `GET /webhooks` answers with. */
const SUBSCRIPTION_FIELDS = {
  id:        true,
  url:       true,
  filter:    true,
  active:    true,
  createdAt: true,
  updatedAt: true,
} as const;

/** The largest id the `Int` column can hold. A larger one cannot exist. */
const MAX_ID = 2_147_483_647;

/**
 * Limits how many secrets a client may get wrong.
 *
 * Only failed requests count (`skipSuccessfulRequests`), so reading your own
 * delivery log never spends the budget. Separate from the app-wide limiter,
 * which counts every request and is too generous for a credential check. The
 * offramp order lookup works the same way.
 */
export function createWebhookLookupLimiter(): RateLimitRequestHandler {
  return rateLimit({
    windowMs: readLimitEnv("WEBHOOK_LOOKUP_WINDOW_MS", { defaultValue: 900_000, ...WINDOW_MS_RANGE }),
    limit: readLimitEnv("WEBHOOK_LOOKUP_MAX_FAILURES", { defaultValue: 10, ...MAX_REQUESTS_RANGE }),
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: "Too many failed webhook requests, please try again later.",
      code: "veil_rate_limited",
    },
  });
}

function sendUnauthorized(res: Response): void {
  res.setHeader("WWW-Authenticate", "Bearer");
  sendError(res, 401, "unauthorized", "The secret of the webhook subscription is required");
}

/**
 * Did the caller make this subscription? Answers the request when not.
 *
 * A request with no secret gets a 401 before the id is looked up. An id that
 * does not exist and an id whose secret is another one get the same 404.
 */
async function ownsSubscription(req: Request, res: Response, id: number): Promise<boolean> {
  const secret = presentedSecret(req);
  if (!secret) {
    sendUnauthorized(res);
    return false;
  }
  const existing =
    id > 0 && id <= MAX_ID
      ? await prisma.webhookSubscription.findUnique({ where: { id }, select: { secret: true } })
      : null;
  if (!secretMatches(secret, existing?.secret)) {
    sendError(res, 404, "not_found", "Subscription not found");
    return false;
  }
  return true;
}

export function createWebhooksRouter(
  options: { lookupLimiter?: RateLimitRequestHandler } = {},
): Router {
  const router = Router();
  const lookupLimiter = options.lookupLimiter ?? createWebhookLookupLimiter();

  // ── POST /webhooks ──────────────────────────────────────────────────────────
  /**
   * Create a new webhook subscription.
   *
   * Body (JSON):
   *   url        {string}  — HTTPS endpoint to receive POSTs
   *   secret     {string}  — shared secret for HMAC-SHA256 signing, and the
   *                          proof the other routes ask for
   *   filter     {object}  — optional: { contract?, from?, to?, min_amount? }
   *   active     {boolean} — optional, default true
   *
   * Response: 201 { id, url, filter, active, createdAt }
   */
  router.post(
    "/",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(webhookCreateBodySchema, req.body, res);
        if (!parsed) return;
        const { url, secret, filter, active } = parsed;

        const sub = await prisma.webhookSubscription.create({
          data: {
            url,
            secret,
            filter: filter === undefined || filter === null ? Prisma.JsonNull : filter,
            active: active !== false,
          },
        });

        res.status(201).json({
          id:        sub.id,
          url:       sub.url,
          filter:    sub.filter,
          active:    sub.active,
          createdAt: sub.createdAt,
          // How to verify the X-Wraith-Signature header on your receiver:
          //
          //   const expected = 'sha256=' +
          //     crypto.createHmac('sha256', secret)
          //           .update(rawRequestBody)   // raw bytes BEFORE JSON.parse
          //           .digest('hex');
          //   const ok = crypto.timingSafeEqual(
          //     Buffer.from(expected),
          //     Buffer.from(req.headers['x-wraith-signature'])
          //   );
          //
          // Always use the raw request body, never a re-stringified object
          // (JSON key order is not guaranteed). Use timingSafeEqual to prevent
          // timing-based attacks.
          signatureVerification: {
            header:    "X-Wraith-Signature",
            algorithm: "sha256",
            format:    "sha256=<hex-digest>",
            body:      "raw request body bytes (before JSON.parse)",
            example:   "crypto.createHmac('sha256', secret).update(rawBody).digest('hex')",
            safeCompare: "use crypto.timingSafeEqual — never ===",
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ── GET /webhooks ───────────────────────────────────────────────────────────
  /**
   * List webhook subscriptions. The `secret` field is omitted.
   *
   * With the operator token: all of them. With a secret: the ones created with
   * that secret. A secret that belongs to no subscription is answered 401, like
   * no secret at all.
   *
   * Response: 200 { subscriptions: [...] }
   */
  router.get(
    "/",
    lookupLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        res.setHeader("Cache-Control", "no-store");

        if (isOperator(req)) {
          const subs = await prisma.webhookSubscription.findMany({
            orderBy: { id: "asc" },
            select: SUBSCRIPTION_FIELDS,
          });
          res.json({ subscriptions: subs });
          return;
        }

        const secret = presentedSecret(req);
        if (!secret) {
          sendUnauthorized(res);
          return;
        }

        // Compared here and not in the query: a database compares text until
        // the first difference, which is not constant time.
        const rows = await prisma.webhookSubscription.findMany({
          orderBy: { id: "asc" },
          select: { ...SUBSCRIPTION_FIELDS, secret: true },
        });
        const own = rows.filter((row) => secretMatches(secret, row.secret));
        if (own.length === 0) {
          sendUnauthorized(res);
          return;
        }

        // Written field by field, so the secret cannot ride along.
        res.json({
          subscriptions: own.map((row) => ({
            id:        row.id,
            url:       row.url,
            filter:    row.filter,
            active:    row.active,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          })),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ── DELETE /webhooks/:id ────────────────────────────────────────────────────
  /**
   * Delete a subscription and cascade-delete its delivery history. Needs the
   * secret it was created with.
   *
   * Response: 200 { ok: true }
   */
  router.delete(
    "/:id",
    lookupLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(webhookDeleteParamsSchema, req.params, res);
        if (!parsed) return;
        const { id } = parsed;

        res.setHeader("Cache-Control", "no-store");
        if (!(await ownsSubscription(req, res, id))) return;

        await prisma.webhookSubscription.delete({ where: { id } });
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  // ── GET /webhooks/:id/deliveries ────────────────────────────────────────────
  /**
   * Query the delivery log for a subscription. Needs the secret it was created
   * with.
   *
   * Query params:
   *   status  — filter by status: "pending" | "success" | "failed"
   *   limit   — page size (max 200, default 50)
   *   offset  — pagination offset (default 0)
   *
   * Response: 200 { total, limit, offset, deliveries: [...] }
   */
  router.get(
    "/:id/deliveries",
    lookupLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const params = parseOr400(webhookDeliveriesParamsSchema, req.params, res);
        if (!params) return;
        const { id } = params;

        res.setHeader("Cache-Control", "no-store");
        if (!(await ownsSubscription(req, res, id))) return;

        const query = parseOr400(webhookDeliveriesQuerySchema, req.query, res);
        if (!query) return;
        const { status, limit, offset } = query;

        const where: Prisma.WebhookDeliveryWhereInput = {
          subscriptionId: id,
          ...when<Prisma.WebhookDeliveryWhereInput>(Boolean(status), { status }),
        };

        const [total, deliveries] = await prisma.$transaction([
          prisma.webhookDelivery.count({ where }),
          prisma.webhookDelivery.findMany({
            where,
            orderBy: { id: "desc" },
            take: limit,
            skip: offset,
            select: {
              id:             true,
              eventId:        true,
              status:         true,
              attempts:       true,
              lastStatusCode: true,
              lastError:      true,
              nextRetryAt:    true,
              deliveredAt:    true,
              createdAt:      true,
            },
          }),
        ]);

        res.json({ total, limit, offset, deliveries });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

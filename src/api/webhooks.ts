import { when } from "../prismaWhen";
import { Router, Request, Response, NextFunction } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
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

/** Limits how many requests without the right secret a caller may make. */
export interface WebhookLookupLimiter {
  /** Has the caller no failures left? Answers 429 then. Counts nothing before that. */
  refused(req: Request, res: Response): Promise<boolean>;
  /** Counts one failure. Answers 429 and gives true when it was one too many. */
  failed(req: Request, res: Response): Promise<boolean>;
}

/** One budget per address, or per network for IPv6: the default of the package. */
const callerKey = (req: Request): string => ipKeyGenerator(req.ip ?? "");

/**
 * The limiter of the routes that ask for a secret. Separate from the app-wide
 * one, which counts every request and is too generous for a credential check.
 *
 * `express-rate-limit` keeps the count and writes the 429, but it is not mounted
 * as a middleware. There it counts a request on arrival and takes it back after
 * a good answer, so many good requests at the same moment would use up the
 * budget. Here the route reports a failure once it knows of one.
 */
export function createWebhookLookupLimiter(): WebhookLookupLimiter {
  const limit = readLimitEnv("WEBHOOK_LOOKUP_MAX_FAILURES", { defaultValue: 10, ...MAX_REQUESTS_RANGE });
  const limiter = rateLimit({
    windowMs: readLimitEnv("WEBHOOK_LOOKUP_WINDOW_MS", { defaultValue: 900_000, ...WINDOW_MS_RANGE }),
    limit,
    keyGenerator: callerKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: "Too many failed webhook requests, please try again later.",
      code: "veil_rate_limited",
    },
  });

  async function failed(req: Request, res: Response): Promise<boolean> {
    let withinLimit = false;
    let problem: unknown;
    await limiter(req, res, (err?: unknown) => {
      withinLimit = true;
      problem = err;
    });
    if (problem) throw problem;
    return !withinLimit;
  }

  async function refused(req: Request, res: Response): Promise<boolean> {
    const count = await limiter.getKey(callerKey(req));
    // The store can still hold the count of a window that has ended.
    const failures =
      count?.resetTime && count.resetTime.getTime() > Date.now() ? count.totalHits : 0;
    return failures >= limit && (await failed(req, res));
  }

  return { refused, failed };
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
async function ownsSubscription(
  req: Request,
  res: Response,
  id: number,
  lookups: WebhookLookupLimiter,
): Promise<boolean> {
  if (await lookups.refused(req, res)) return false;

  const secret = presentedSecret(req);
  if (!secret) {
    if (!(await lookups.failed(req, res))) sendUnauthorized(res);
    return false;
  }
  const existing =
    id > 0 && id <= MAX_ID
      ? await prisma.webhookSubscription.findUnique({ where: { id }, select: { secret: true } })
      : null;
  if (!secretMatches(secret, existing?.secret)) {
    if (!(await lookups.failed(req, res))) {
      sendError(res, 404, "not_found", "Subscription not found");
    }
    return false;
  }
  // Asked again: requests sent together all pass the first question, and the
  // failures among them count before a right secret is answered.
  return !(await lookups.refused(req, res));
}

/**
 * The ids of the subscriptions created with this secret.
 *
 * Compared here and not in the query: a database compares text until the first
 * difference, which is not constant time.
 */
async function idsWithSecret(secret: string): Promise<number[]> {
  const rows = await prisma.webhookSubscription.findMany({ select: { id: true, secret: true } });
  return rows.filter((row) => secretMatches(secret, row.secret)).map((row) => row.id);
}

export function createWebhooksRouter(
  options: { lookupLimiter?: WebhookLookupLimiter } = {},
): Router {
  const router = Router();
  const lookups = options.lookupLimiter ?? createWebhookLookupLimiter();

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
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        res.setHeader("Cache-Control", "no-store");
        if (await lookups.refused(req, res)) return;

        if (isOperator(req)) {
          const subs = await prisma.webhookSubscription.findMany({
            orderBy: { id: "asc" },
            select: SUBSCRIPTION_FIELDS,
          });
          res.json({ subscriptions: subs });
          return;
        }

        const secret = presentedSecret(req);
        const ids = secret ? await idsWithSecret(secret) : [];
        if (ids.length === 0) {
          if (!(await lookups.failed(req, res))) sendUnauthorized(res);
          return;
        }
        // Asked again, for the same reason as in `ownsSubscription`.
        if (await lookups.refused(req, res)) return;

        const own = await prisma.webhookSubscription.findMany({
          where: { id: { in: ids } },
          orderBy: { id: "asc" },
          select: SUBSCRIPTION_FIELDS,
        });
        res.json({ subscriptions: own });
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
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(webhookDeleteParamsSchema, req.params, res);
        if (!parsed) return;
        const { id } = parsed;

        res.setHeader("Cache-Control", "no-store");
        if (!(await ownsSubscription(req, res, id, lookups))) return;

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
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const params = parseOr400(webhookDeliveriesParamsSchema, req.params, res);
        if (!params) return;
        const { id } = params;

        res.setHeader("Cache-Control", "no-store");
        if (!(await ownsSubscription(req, res, id, lookups))) return;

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

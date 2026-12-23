import { Router, Request, Response, NextFunction } from "express";
import { ExpoPushMessage } from "./types";
import { ExpoClient } from "./expoClient";
import { chunkMessages, checkBatchSize } from "./rateLimiter";
import { sendBatch } from "./index";
import { deactivateToken, listTickets, registerToken } from "./store";
import { pushMessageSchema, pushTokenRegistrationSchema } from "./schemas";
import { requestNetwork } from "../middleware/network";

export { pushMessageSchema };
export type { PushMessageInput } from "./schemas";

const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * The push admin surface.
 *
 * Mounted by `createOpsRouter` (src/api/ops.ts) as `/ops/push`, behind the ops
 * router's own `OPS_TOKEN` gate. Authentication is deliberately *not* repeated
 * here: one gate guards the operator surface, and a second copy of the
 * constant-time comparison would be one more place for it to drift. This
 * router is never mounted with `cors()` — /ops is an operator surface, not a
 * browser API.
 *
 * Every operation resolves its network through {@link requestNetwork}, exactly
 * like the read API, so `?network=`/`X-Network` selects the same rows for
 * sending, ticket listing, registration and deletion.
 */
export function createPushRouter(): Router {
  const router = Router();

  // ── POST / (relative to the mount path, i.e. /ops/push) ───────────────────
  /**
   * Enqueue one or more push messages for sending to Expo.
   *
   * Body: an object or array matching PushMessageInput (to is required).
   *
   * Response 202:
   *   { ok: true, queued: number, tickets: [...] }
   */
  router.post(
    "/",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = req.body;
        // The parsed value is what gets sent, never the raw body: parsing trims
        // the token and drops keys the schema does not name, so nothing a
        // caller adds is forwarded to Expo or kept in the audit row.
        const messages: unknown[] = [];

        if (Array.isArray(input)) {
          for (let i = 0; i < input.length; i++) {
            const parsed = pushMessageSchema.safeParse(input[i]);
            if (!parsed.success) {
              // Say which message of the list is wrong, counted from 0 like the
              // index in the list. The check always has a text of its own, so
              // the fallback alone never told the caller the position.
              const reason = parsed.error.issues[0]?.message ?? "invalid message";
              res.status(400).json({ error: `message ${i}: ${reason}`, code: "invalid_request" });
              return;
            }
            messages.push(parsed.data);
          }
        } else {
          const parsed = pushMessageSchema.safeParse(input);
          if (!parsed.success) {
            res
              .status(400)
              .json({ error: parsed.error.issues[0]?.message ?? "invalid body", code: "invalid_request" });
            return;
          }
          messages.push(parsed.data);
        }

        const rateCheck = checkBatchSize([{ length: messages.length }]);
        if (!rateCheck.ok) {
          res.status(400).json({ error: rateCheck.reason, code: "invalid_request" });
          return;
        }

        const network = requestNetwork(req);
        const client = new ExpoClient();
        const results = await sendBatch(
          client,
          messages as unknown as ExpoPushMessage[],
          network,
        );

        res.status(202).json({
          ok: true,
          queued: messages.length,
          tickets: results,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // ── POST /tokens ───────────────────────────────────────────────────────────
  /**
   * Register (or re-activate) a device token.
   *
   * Body: { token: string, label?: string }. The raw token is hashed with
   * SHA-256 and only the hash is stored or returned.
   *
   * Response 200:
   *   { ok: true, tokenHash, label, active: true }
   */
  router.post(
    "/tokens",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = pushTokenRegistrationSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            error: parsed.error.issues[0]?.message ?? "invalid token registration",
            code: "invalid_request",
          });
          return;
        }

        const network = requestNetwork(req);
        const registration = await registerToken(network, parsed.data.token, parsed.data.label);

        res.json({
          ok: true,
          tokenHash: registration.tokenHash,
          label: registration.label,
          active: registration.active,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // ── GET /tickets ───────────────────────────────────────────────────────────
  /**
   * List recent push tickets (audit), with tokens redacted.
   *
   * Query params:
   *   limit  — page size (default 50, max 200)
   *   offset — pagination offset
   *
   * Response 200:
   *   { tickets: [...], limit, offset }
   *
   * Note: this route is *not* cors()-mounted. OPS routes are admin-only and
   * reached through the ops router's OPS_TOKEN gate only.
   */
  router.get(
    "/tickets",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const limit = Math.min(
          parseInt(String(req.query.limit ?? "50"), 10) || 50,
          200,
        );
        const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;

        const network = requestNetwork(req);
        const tickets = await listTickets(network, limit, offset);
        res.json({ tickets, limit, offset });
      } catch (err) {
        next(err);
      }
    },
  );

  // ── DELETE /tokens/:tokenHash ───────────────────────────────────────────────
  /**
   * Mark a push token as inactive (delete-like soft delete).
   *
   * Path param `:tokenHash` is the SHA-256 hex of the raw Expo push token. The
   * same hash is stored in PushToken.token, so this matches directly.
   */
  router.delete(
    "/tokens/:tokenHash",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tokenHash } = req.params;
        if (!tokenHash || typeof tokenHash !== "string") {
          res.status(400).json({ error: "tokenHash is required", code: "invalid_request" });
          return;
        }
        if (!TOKEN_HASH_PATTERN.test(tokenHash)) {
          res
            .status(400)
            .json({ error: "tokenHash must be a 64-char hex string", code: "invalid_request" });
          return;
        }

        const network = requestNetwork(req);
        const count = await deactivateToken(network, tokenHash.toLowerCase());
        if (count === 0) {
          res.status(404).json({ error: "token not found", code: "not_found" });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

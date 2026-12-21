import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

extendZodWithOpenApi(z);

/**
 * One Expo push message, as accepted by `POST /ops/push`.
 *
 * Kept in its own module so the OpenAPI generator can document the same shape
 * the route validates, instead of the two drifting apart.
 */
export const pushMessageSchema = z.object({
  to: z.string().trim().min(1),
  title: z.string().optional(),
  body: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  sound: z.enum(["default"]).nullable().optional(),
  badge: z.number().int().min(0).optional(),
  channelId: z.string().optional(),
  priority: z.enum(["default", "high"]).optional(),
  ttl: z.number().int().min(0).max(2419200).optional(),
});

export type PushMessageInput = z.infer<typeof pushMessageSchema>;

/**
 * A device token registration.
 *
 * The raw token is only ever held for the duration of the request: it is hashed
 * with SHA-256 and the hash is what is stored and returned. The raw token must
 * never be persisted or echoed.
 */
export const pushTokenRegistrationSchema = z.object({
  token: z
    .string()
    .trim()
    .min(1)
    .openapi({
      description:
        "Raw Expo push token (for example `ExponentPushToken[...]`). Hashed with SHA-256 before storage; never persisted or returned.",
      example: "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]",
    }),
  label: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .openapi({
      description: "Optional human-readable label for ops audit (a user id, tenant or device nickname).",
      example: "user-42",
    }),
});

export type PushTokenRegistrationInput = z.infer<typeof pushTokenRegistrationSchema>;

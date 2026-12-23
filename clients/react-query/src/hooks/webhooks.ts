import { queryKeys } from "../queryKeys";
import {
  effectiveNetwork,
  useWraithQuery,
  type GetQuery,
  type GetResponse,
  type WraithQueryOptions,
} from "../internal";

/**
 * React Query options, and the secret the subscription was created with.
 *
 * The API answers 401 to a webhook read without the secret. It is sent as
 * `Authorization: Bearer …` and kept out of the React Query key, because keys
 * are shown in devtools and written to a persisted cache.
 */
export type WebhookQueryOptions<TData> = WraithQueryOptions<TData> & {
  secret?: string;
};

const secretScopes = new Map<string, string>();

/**
 * A random name for a secret, the same for as long as the page lives.
 *
 * Two secrets read two different lists, so they need two cache entries. The
 * name keeps them apart and says nothing about the secret.
 */
function scopeOf(secret: string | undefined): string | undefined {
  if (!secret) return undefined;
  let scope = secretScopes.get(secret);
  if (scope === undefined) {
    scope = `${secretScopes.size}-${Math.random().toString(36).slice(2)}`;
    secretScopes.set(secret, scope);
  }
  return scope;
}

/**
 * The header for a secret, or nothing. A header holds one byte per character
 * and the API reads UTF-8, so the bytes are spelled out one by one.
 */
function secretHeaders(secret: string | undefined): Record<string, string> | undefined {
  if (!secret) return undefined;
  const bytes = new TextEncoder().encode(`Bearer ${secret}`);
  return { Authorization: Array.from(bytes, (byte) => String.fromCharCode(byte)).join("") };
}

/**
 * List the webhook subscriptions created with `options.secret`
 * (`GET /webhooks`).
 */
export function useWebhooks(
  options: WebhookQueryOptions<GetResponse<"/webhooks">> = {},
) {
  const { secret: rawSecret, ...queryOptions } = options;
  const secret = rawSecret?.trim();
  return useWraithQuery<GetResponse<"/webhooks">>(
    (clientNetwork) =>
      queryKeys.webhooks.list(
        effectiveNetwork(undefined, clientNetwork),
        scopeOf(secret),
      ),
    (client) => client.GET("/webhooks", { headers: secretHeaders(secret) }),
    queryOptions,
  );
}

/**
 * A webhook's delivery log (`GET /webhooks/{id}/deliveries`). `options.secret`
 * is the secret of that subscription.
 */
export function useWebhookDeliveries(
  id: number,
  query?: GetQuery<"/webhooks/{id}/deliveries">,
  options: WebhookQueryOptions<GetResponse<"/webhooks/{id}/deliveries">> = {},
) {
  const { secret: rawSecret, ...queryOptions } = options;
  const secret = rawSecret?.trim();
  return useWraithQuery<GetResponse<"/webhooks/{id}/deliveries">>(
    (clientNetwork) =>
      queryKeys.webhooks.deliveries(
        id,
        query,
        effectiveNetwork(undefined, clientNetwork),
        scopeOf(secret),
      ),
    (client) =>
      client.GET("/webhooks/{id}/deliveries", {
        params: { path: { id }, query },
        headers: secretHeaders(secret),
      }),
    queryOptions,
  );
}

import { queryKeys } from "../queryKeys";
import {
  effectiveNetwork,
  useWraithQuery,
  type GetQuery,
  type GetResponse,
  type WraithQueryOptions,
} from "../internal";

/** List webhook subscriptions (`GET /webhooks`). */
export function useWebhooks(
  options?: WraithQueryOptions<GetResponse<"/webhooks">>,
) {
  return useWraithQuery<GetResponse<"/webhooks">>(
    (clientNetwork) =>
      queryKeys.webhooks.list(effectiveNetwork(undefined, clientNetwork)),
    (client) => client.GET("/webhooks"),
    options,
  );
}

/** A webhook's delivery log (`GET /webhooks/{id}/deliveries`). */
export function useWebhookDeliveries(
  id: number,
  query?: GetQuery<"/webhooks/{id}/deliveries">,
  options?: WraithQueryOptions<GetResponse<"/webhooks/{id}/deliveries">>,
) {
  return useWraithQuery<GetResponse<"/webhooks/{id}/deliveries">>(
    (clientNetwork) =>
      queryKeys.webhooks.deliveries(
        id,
        query,
        effectiveNetwork(undefined, clientNetwork),
      ),
    (client) =>
      client.GET("/webhooks/{id}/deliveries", {
        params: { path: { id }, query },
      }),
    options,
  );
}

import { queryKeys } from "../queryKeys";
import {
  effectiveNetwork,
  useWraithQuery,
  type GetQuery,
  type GetResponse,
  type WraithQueryOptions,
} from "../internal";

/** Indexer status / lag (`GET /status`). */
export function useStatus(
  query?: GetQuery<"/status">,
  options?: WraithQueryOptions<GetResponse<"/status">>,
) {
  return useWraithQuery<GetResponse<"/status">>(
    (clientNetwork) =>
      queryKeys.status(query, effectiveNetwork(query?.network, clientNetwork)),
    (client) => client.GET("/status", { params: { query } }),
    options,
  );
}

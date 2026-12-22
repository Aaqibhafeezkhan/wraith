import { queryKeys } from "../queryKeys";
import {
  effectiveNetwork,
  useWraithQuery,
  type GetQuery,
  type GetResponse,
  type WraithQueryOptions,
} from "../internal";

/** An account's per-asset holdings (`GET /accounts/{address}/summary`). */
export function useAccountSummary(
  address: string,
  query?: GetQuery<"/accounts/{address}/summary">,
  options?: WraithQueryOptions<GetResponse<"/accounts/{address}/summary">>,
) {
  return useWraithQuery<GetResponse<"/accounts/{address}/summary">>(
    (clientNetwork) =>
      queryKeys.accounts.summary(
        address,
        query,
        effectiveNetwork(query?.network, clientNetwork),
      ),
    (client) =>
      client.GET("/accounts/{address}/summary", {
        params: { path: { address }, query },
      }),
    options,
  );
}

/** An account's transfers (`GET /accounts/{address}/transfers`). */
export function useAccountTransfers(
  address: string,
  query?: GetQuery<"/accounts/{address}/transfers">,
  options?: WraithQueryOptions<GetResponse<"/accounts/{address}/transfers">>,
) {
  return useWraithQuery<GetResponse<"/accounts/{address}/transfers">>(
    (clientNetwork) =>
      queryKeys.accounts.transfers(
        address,
        query,
        effectiveNetwork(query?.network, clientNetwork),
      ),
    (client) =>
      client.GET("/accounts/{address}/transfers", {
        params: { path: { address }, query },
      }),
    options,
  );
}

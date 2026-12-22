import { queryKeys } from "../queryKeys";
import {
  effectiveNetwork,
  useWraithQuery,
  type GetQuery,
  type GetResponse,
  type WraithQueryOptions,
} from "../internal";

/** Transfers received by an address (`GET /transfers/incoming/{address}`). */
export function useIncomingTransfers(
  address: string,
  query?: GetQuery<"/transfers/incoming/{address}">,
  options?: WraithQueryOptions<GetResponse<"/transfers/incoming/{address}">>,
) {
  return useWraithQuery<GetResponse<"/transfers/incoming/{address}">>(
    (clientNetwork) =>
      queryKeys.transfers.incoming(
        address,
        query,
        effectiveNetwork(query?.network, clientNetwork),
      ),
    (client) =>
      client.GET("/transfers/incoming/{address}", {
        params: { path: { address }, query },
      }),
    options,
  );
}

/** Transfers sent by an address (`GET /transfers/outgoing/{address}`). */
export function useOutgoingTransfers(
  address: string,
  query?: GetQuery<"/transfers/outgoing/{address}">,
  options?: WraithQueryOptions<GetResponse<"/transfers/outgoing/{address}">>,
) {
  return useWraithQuery<GetResponse<"/transfers/outgoing/{address}">>(
    (clientNetwork) =>
      queryKeys.transfers.outgoing(
        address,
        query,
        effectiveNetwork(query?.network, clientNetwork),
      ),
    (client) =>
      client.GET("/transfers/outgoing/{address}", {
        params: { path: { address }, query },
      }),
    options,
  );
}

/** All transfers touching an address (`GET /transfers/address/{address}`). */
export function useAddressTransfers(
  address: string,
  query?: GetQuery<"/transfers/address/{address}">,
  options?: WraithQueryOptions<GetResponse<"/transfers/address/{address}">>,
) {
  return useWraithQuery<GetResponse<"/transfers/address/{address}">>(
    (clientNetwork) =>
      queryKeys.transfers.forAddress(
        address,
        query,
        effectiveNetwork(query?.network, clientNetwork),
      ),
    (client) =>
      client.GET("/transfers/address/{address}", {
        params: { path: { address }, query },
      }),
    options,
  );
}

/** Transfers in a single transaction (`GET /transfers/tx/{txHash}`). */
export function useTransactionTransfers(
  txHash: string,
  options?: WraithQueryOptions<GetResponse<"/transfers/tx/{txHash}">>,
) {
  return useWraithQuery<GetResponse<"/transfers/tx/{txHash}">>(
    (clientNetwork) =>
      queryKeys.transfers.byTx(txHash, effectiveNetwork(undefined, clientNetwork)),
    (client) =>
      client.GET("/transfers/tx/{txHash}", {
        params: { path: { txHash } },
      }),
    options,
  );
}

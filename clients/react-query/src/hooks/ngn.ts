import { queryKeys } from "../queryKeys";
import {
  effectiveNetwork,
  useWraithQuery,
  type GetQuery,
  type GetResponse,
  type WraithQueryOptions,
} from "../internal";

/**
 * Two reads of the naira rails: the customer check and the data bundles.
 *
 * The order reads (`GET /ngn/onramp/orders/{orderId}` and
 * `GET /ngn/bills/{orderId}`) have no hook yet. They need **both** the order id
 * and the `customerRef` it belongs to. That is access control: a wallet address
 * is semi-public, and a lookup with one identifier would let anybody read a
 * stranger's order. A hook for them must take both as required arguments.
 */

/**
 * Is this customer reference verified? (`GET /ngn/customers/status`)
 *
 * Read-only: asking does not create a customer. This is not an order lookup,
 * so `customerRef` alone is the correct identifier.
 */
export function useNgnCustomerStatus(
  customerRef: string,
  options?: WraithQueryOptions<GetResponse<"/ngn/customers/status">>,
) {
  return useWraithQuery<GetResponse<"/ngn/customers/status">>(
    (clientNetwork) =>
      queryKeys.ngn.customerStatus(
        customerRef,
        effectiveNetwork(undefined, clientNetwork),
      ),
    (client) =>
      client.GET("/ngn/customers/status", { params: { query: { customerRef } } }),
    options,
  );
}

/** The data bundles a `data` bill can buy (`GET /ngn/bills/data-bundles`). */
export function useNgnDataBundles(
  query?: GetQuery<"/ngn/bills/data-bundles">,
  options?: WraithQueryOptions<GetResponse<"/ngn/bills/data-bundles">>,
) {
  return useWraithQuery<GetResponse<"/ngn/bills/data-bundles">>(
    (clientNetwork) =>
      queryKeys.ngn.dataBundles(query, effectiveNetwork(undefined, clientNetwork)),
    (client) => client.GET("/ngn/bills/data-bundles", { params: { query } }),
    options,
  );
}

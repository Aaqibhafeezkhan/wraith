import type { WraithNetwork } from "./client";

/**
 * The network segment of a cache key. `null` means "no selector was sent, so
 * the deployment's configured network answered" — a different entry from an
 * explicit testnet/mainnet read of the same resource.
 */
export type QueryKeyNetwork = WraithNetwork | null | undefined;

/**
 * Stable React Query key factory. Importing this lets callers invalidate or
 * prefetch the same keys the hooks use, e.g.
 * `queryClient.invalidateQueries({ queryKey: queryKeys.transfers.all })`.
 *
 * Every leaf key carries the effective network (the hook's `query.network`
 * if given, otherwise the client's default network, otherwise `null`) so
 * testnet and mainnet results can never share a cache entry. The `.all`
 * prefixes are network-free, so invalidating `queryKeys.<resource>.all`
 * still clears that resource on every network. When building a leaf key by
 * hand, pass the same network the hook would resolve to.
 */
export const queryKeys = {
  transfers: {
    all: ["wraith", "transfers"] as const,
    incoming: (address: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "transfers", "incoming", network ?? null, address, query] as const,
    outgoing: (address: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "transfers", "outgoing", network ?? null, address, query] as const,
    forAddress: (address: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "transfers", "address", network ?? null, address, query] as const,
    byTx: (txHash: string, network?: QueryKeyNetwork) =>
      ["wraith", "transfers", "tx", network ?? null, txHash] as const,
  },
  accounts: {
    all: ["wraith", "accounts"] as const,
    summary: (address: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "accounts", "summary", network ?? null, address, query] as const,
    transfers: (address: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "accounts", "transfers", network ?? null, address, query] as const,
  },
  assets: {
    all: ["wraith", "assets"] as const,
    popular: (query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "assets", "popular", network ?? null, query] as const,
  },
  nfts: {
    all: ["wraith", "nfts"] as const,
    transfers: (query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "nfts", "transfers", network ?? null, query] as const,
  },
  webhooks: {
    all: ["wraith", "webhooks"] as const,
    // `scope` is a random name the hooks give a webhook secret, never the
    // secret. A key without it is a prefix of the keys that have one, so
    // `list(network)` still matches every list of that network.
    list: (network?: QueryKeyNetwork, scope?: string) =>
      [
        "wraith",
        "webhooks",
        "list",
        network ?? null,
        ...(scope === undefined ? [] : [scope]),
      ] as const,
    deliveries: (
      id: number,
      query?: unknown,
      network?: QueryKeyNetwork,
      scope?: string,
    ) =>
      [
        "wraith",
        "webhooks",
        "deliveries",
        network ?? null,
        id,
        query,
        ...(scope === undefined ? [] : [scope]),
      ] as const,
  },
  hostFn: {
    all: ["wraith", "host-fn"] as const,
    logs: (contractId: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "host-fn", network ?? null, contractId, query] as const,
  },
  offramp: {
    all: ["wraith", "offramp"] as const,
    availability: (network?: QueryKeyNetwork) =>
      ["wraith", "offramp", "availability", network ?? null] as const,
    rate: (query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "offramp", "rate", network ?? null, query] as const,
    trustline: (address: string, network?: QueryKeyNetwork) =>
      ["wraith", "offramp", "trustline", network ?? null, address] as const,
    // The order's access token is deliberately absent: a credential in a cache
    // key ends up in devtools, logs and persisted caches.
    order: (orderId: string, network?: QueryKeyNetwork) =>
      ["wraith", "offramp", "order", network ?? null, orderId] as const,
  },
  fees: {
    all: ["wraith", "fees"] as const,
    quote: (query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "fees", network ?? null, query] as const,
  },
  search: {
    all: ["wraith", "search"] as const,
    query: (q: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "search", network ?? null, q, query] as const,
  },
  candles: {
    all: ["wraith", "candles"] as const,
    list: (
      bucket: string,
      contractId: string,
      query?: unknown,
      network?: QueryKeyNetwork,
    ) =>
      ["wraith", "candles", network ?? null, bucket, contractId, query] as const,
  },
  ngn: {
    all: ["wraith", "ngn"] as const,
    customerStatus: (customerRef: string, network?: QueryKeyNetwork) =>
      ["wraith", "ngn", "customers", "status", network ?? null, customerRef] as const,
    dataBundles: (query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "ngn", "bills", "data-bundles", network ?? null, query] as const,
  },
  status: (query?: unknown, network?: QueryKeyNetwork) =>
    ["wraith", "status", network ?? null, query] as const,
} as const;

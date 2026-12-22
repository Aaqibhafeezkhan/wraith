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
    list: (network?: QueryKeyNetwork) =>
      ["wraith", "webhooks", "list", network ?? null] as const,
    deliveries: (id: number, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "webhooks", "deliveries", network ?? null, id, query] as const,
  },
  hostFn: {
    all: ["wraith", "host-fn"] as const,
    logs: (contractId: string, query?: unknown, network?: QueryKeyNetwork) =>
      ["wraith", "host-fn", network ?? null, contractId, query] as const,
  },
  status: (query?: unknown, network?: QueryKeyNetwork) =>
    ["wraith", "status", network ?? null, query] as const,
} as const;

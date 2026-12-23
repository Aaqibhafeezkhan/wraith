import { describe, it, expect } from "vitest";
import { type ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createWraithClient,
  queryKeys,
  WraithClientProvider,
  WraithError,
  useAccountSummary,
  useAccountTransfers,
  useAddressTransfers,
  useHostFunctionLogs,
  useIncomingTransfers,
  useNftTransfers,
  useOutgoingTransfers,
  usePopularAssets,
  useStatus,
  useTransactionTransfers,
  useWebhookDeliveries,
  useWebhooks,
  type WraithClientOptions,
} from "../src";

const BASE = "https://wraith.test";

interface Captured {
  urls: string[];
  networks: (string | null)[];
  authorizations: (string | null)[];
}

type StubBody =
  | unknown
  | ((url: URL, network: string | null) => unknown);

/**
 * Build a fetch stub that records request URLs and `X-Network` headers and
 * replies with `body`/`status` for any request. `body` may be a function of
 * the request URL and network header, for tests that need the two networks
 * to answer differently.
 */
function stubFetch(
  body: StubBody,
  status = 200,
): { fetch: typeof fetch; captured: Captured } {
  const captured: Captured = { urls: [], networks: [], authorizations: [] };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();
    const headers = new Headers(
      input instanceof Request ? input.headers : init?.headers,
    );
    const network = headers.get("x-network");
    captured.urls.push(url);
    captured.networks.push(network);
    captured.authorizations.push(headers.get("authorization"));
    const payload =
      typeof body === "function"
        ? (body as (url: URL, network: string | null) => unknown)(
            new URL(url),
            network,
          )
        : body;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, captured };
}

function makeHarness(
  fetchImpl: typeof fetch,
  clientOptions: Omit<WraithClientOptions, "baseUrl" | "fetch"> = {},
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const client = createWraithClient({
    baseUrl: BASE,
    fetch: fetchImpl,
    ...clientOptions,
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <WraithClientProvider client={client}>{children}</WraithClientProvider>
      </QueryClientProvider>
    );
  }
  return { wrapper: Wrapper, queryClient, client };
}

function makeWrapper(fetchImpl: typeof fetch) {
  return makeHarness(fetchImpl).wrapper;
}

/** The cache keys currently held by a QueryClient, as plain arrays. */
function cacheKeys(queryClient: QueryClient) {
  return queryClient
    .getQueryCache()
    .getAll()
    .map((query) => query.queryKey);
}

describe("@wraith/react-query hooks", () => {
  it("useIncomingTransfers fetches the right path and parses the page", async () => {
    const page = {
      total: 1,
      limit: 50,
      offset: 0,
      nextCursor: null,
      transfers: [
        {
          id: 1,
          contractId: "CSAC",
          eventType: "transfer",
          fromAddress: "GFROM",
          toAddress: "GABC",
          amount: "10000000",
          ledger: 100,
          ledgerClosedAt: "2026-01-01T00:00:00Z",
          txHash: "deadbeef",
          eventId: "evt-1",
          displayAmount: "1.0000000",
        },
      ],
    };
    const { fetch, captured } = stubFetch(page);
    const { wrapper, queryClient } = makeHarness(fetch);
    const { result } = renderHook(
      () => useIncomingTransfers("GABC", { limit: 50 }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.transfers?.[0]?.contractId).toBe("CSAC");
    expect(result.current.data?.transfers?.[0]?.displayAmount).toBe("1.0000000");
    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/transfers/incoming/GABC");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.transfers.incoming("GABC", { limit: 50 }, null),
    ]);
  });

  it("usePopularAssets serializes query params", async () => {
    const body = {
      window: "24h",
      by: "volume",
      total: 1,
      limit: 10,
      offset: 0,
      assets: [
        { contractId: "CABC", transferCount: 5, volume: "100", displayVolume: "1.0" },
      ],
    };
    const { fetch, captured } = stubFetch(body);
    const { wrapper, queryClient } = makeHarness(fetch);
    const { result } = renderHook(
      () => usePopularAssets({ window: "24h", by: "volume" }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.assets?.[0]?.contractId).toBe("CABC");
    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/assets/popular");
    expect(url.searchParams.get("window")).toBe("24h");
    expect(url.searchParams.get("by")).toBe("volume");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.assets.popular({ window: "24h", by: "volume" }, null),
    ]);
  });

  it("useWebhooks fetches the collection with no params", async () => {
    const body = {
      subscriptions: [
        {
          id: 1,
          url: "https://example.com/hook",
          filter: null,
          active: true,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    const { fetch, captured } = stubFetch(body);
    const { wrapper, queryClient } = makeHarness(fetch);
    const { result } = renderHook(() => useWebhooks(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.subscriptions?.[0]?.id).toBe(1);
    expect(new URL(captured.urls[0]).pathname).toBe("/webhooks");
    expect(cacheKeys(queryClient)).toEqual([queryKeys.webhooks.list(null)]);
  });

  it("surfaces a non-2xx response as a WraithError", async () => {
    const { fetch } = stubFetch({ error: "boom" }, 500);
    const { result } = renderHook(() => useStatus(), {
      wrapper: makeWrapper(fetch),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toBeInstanceOf(WraithError);
    expect(result.current.error?.status).toBe(500);
    expect(result.current.error?.message).toContain("boom");
  });

  // The nine hooks that previously had no test: path, query string, and key.

  it("useOutgoingTransfers fetches its path with the query and network key", async () => {
    const { fetch, captured } = stubFetch({ transfers: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { network: "mainnet", limit: 25 } as const;
    const { result } = renderHook(() => useOutgoingTransfers("GABC", query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/transfers/outgoing/GABC");
    expect(url.searchParams.get("network")).toBe("mainnet");
    expect(url.searchParams.get("limit")).toBe("25");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.transfers.outgoing("GABC", query, "mainnet"),
    ]);
  });

  it("useAddressTransfers fetches its path with the query and key", async () => {
    const { fetch, captured } = stubFetch({ transfers: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { limit: 10, offset: 5 };
    const { result } = renderHook(() => useAddressTransfers("GABC", query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/transfers/address/GABC");
    expect(url.searchParams.get("limit")).toBe("10");
    expect(url.searchParams.get("offset")).toBe("5");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.transfers.forAddress("GABC", query, null),
    ]);
  });

  it("useTransactionTransfers sends the client network and keys by it", async () => {
    const { fetch, captured } = stubFetch({ transfers: [] });
    const { wrapper, queryClient } = makeHarness(fetch, {
      network: "mainnet",
    });
    const { result } = renderHook(() => useTransactionTransfers("abc123"), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(new URL(captured.urls[0]).pathname).toBe("/transfers/tx/abc123");
    expect(captured.networks).toEqual(["mainnet"]);
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.transfers.byTx("abc123", "mainnet"),
    ]);
  });

  it("useAccountSummary accepts a typed query and keys by its network", async () => {
    const { fetch, captured } = stubFetch({ address: "GABC", holdings: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { network: "testnet", contractId: "CABC" } as const;
    const { result } = renderHook(() => useAccountSummary("GABC", query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/accounts/GABC/summary");
    expect(url.searchParams.get("network")).toBe("testnet");
    expect(url.searchParams.get("contractId")).toBe("CABC");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.accounts.summary("GABC", query, "testnet"),
    ]);
  });

  it("useAccountTransfers fetches its path with the query and key", async () => {
    const { fetch, captured } = stubFetch({ transfers: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { limit: 20 };
    const { result } = renderHook(() => useAccountTransfers("GABC", query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/accounts/GABC/transfers");
    expect(url.searchParams.get("limit")).toBe("20");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.accounts.transfers("GABC", query, null),
    ]);
  });

  it("useNftTransfers fetches its path with the query and key", async () => {
    const { fetch, captured } = stubFetch({ transfers: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { address: "GABC", limit: 5 };
    const { result } = renderHook(() => useNftTransfers(query), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/nfts/transfers");
    expect(url.searchParams.get("address")).toBe("GABC");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.nfts.transfers(query, null),
    ]);
  });

  it("useWebhookDeliveries fetches its path with the query and key", async () => {
    const { fetch, captured } = stubFetch({ deliveries: [] });
    const { wrapper, queryClient } = makeHarness(fetch, {
      network: "testnet",
    });
    const query = { status: "failed", limit: 10 } as const;
    const { result } = renderHook(() => useWebhookDeliveries(7, query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/webhooks/7/deliveries");
    expect(url.searchParams.get("status")).toBe("failed");
    expect(url.searchParams.get("limit")).toBe("10");
    expect(captured.networks).toEqual(["testnet"]);
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.webhooks.deliveries(7, query, "testnet"),
    ]);
  });

  it("the webhook hooks send the secret as a header and keep it out of the key", async () => {
    const { fetch, captured } = stubFetch({ subscriptions: [], deliveries: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const secret = "example webhook secret";
    const { result } = renderHook(
      () => ({
        list: useWebhooks({ secret }),
        log: useWebhookDeliveries(7, { limit: 10 }, { secret }),
      }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.list.isSuccess).toBe(true);
      expect(result.current.log.isSuccess).toBe(true);
    });

    expect(captured.authorizations).toEqual([
      `Bearer ${secret}`,
      `Bearer ${secret}`,
    ]);
    const keys = cacheKeys(queryClient);
    expect(keys).toHaveLength(2);
    expect(JSON.stringify(keys)).not.toContain(secret);
    expect(captured.urls.join(" ")).not.toContain("example");
  });

  it("two webhook secrets do not share a cache entry", async () => {
    const { fetch, captured } = stubFetch({ subscriptions: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const { result, rerender } = renderHook(
      ({ secret }: { secret: string }) => useWebhooks({ secret }),
      { wrapper, initialProps: { secret: "first" } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender({ secret: "second" });
    await waitFor(() => expect(captured.authorizations).toHaveLength(2));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(captured.authorizations).toEqual(["Bearer first", "Bearer second"]);
    const keys = cacheKeys(queryClient);
    expect(keys).toHaveLength(2);
    // Invalidating the list of a network reaches both.
    for (const key of keys) {
      expect(key.slice(0, 4)).toEqual([...queryKeys.webhooks.list(null)]);
    }
  });

  it("sends a webhook secret as UTF-8, without the space around it", async () => {
    const { fetch, captured } = stubFetch({ subscriptions: [] });
    const { wrapper } = makeHarness(fetch);
    const { result } = renderHook(
      () => useWebhooks({ secret: "cl\u00e9 \u5bc6\n" }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const sent = captured.authorizations[0] ?? "";
    const bytes = Uint8Array.from(sent, (character) => character.charCodeAt(0));
    expect(new TextDecoder().decode(bytes)).toBe("Bearer cl\u00e9 \u5bc6");
  });

  it("sends no Authorization header without a webhook secret", async () => {
    const { fetch, captured } = stubFetch({ subscriptions: [] });
    const { wrapper } = makeHarness(fetch);
    const { result } = renderHook(() => useWebhooks(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(captured.authorizations).toEqual([null]);
  });

  it("useHostFunctionLogs fetches its path with the query and network key", async () => {
    const { fetch, captured } = stubFetch({ logs: [] });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { network: "mainnet", functionName: "transfer", limit: 3 } as const;
    const { result } = renderHook(() => useHostFunctionLogs("CABC", query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/host-fn/CABC");
    expect(url.searchParams.get("network")).toBe("mainnet");
    expect(url.searchParams.get("functionName")).toBe("transfer");
    expect(url.searchParams.get("limit")).toBe("3");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.hostFn.logs("CABC", query, "mainnet"),
    ]);
  });

  it("useStatus accepts a typed query and keys by its network", async () => {
    const { fetch, captured } = stubFetch({ network: "mainnet" });
    const { wrapper, queryClient } = makeHarness(fetch);
    const query = { network: "mainnet" } as const;
    const { result } = renderHook(() => useStatus(query), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const url = new URL(captured.urls[0]);
    expect(url.pathname).toBe("/status");
    expect(url.searchParams.get("network")).toBe("mainnet");
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.status(query, "mainnet"),
    ]);
  });

  // Network scoping: the point of #413.

  it("keeps the same address on two networks in two cache entries", async () => {
    const { fetch, captured } = stubFetch(
      (_url: URL, network: string | null) => ({
        address: "GABC",
        // Echo the answering network back in a field the summary type has,
        // so each hook's data proves which chain it came from.
        assets: [{ contractId: network }],
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const testnet = makeHarness(fetch, { network: "testnet" }, queryClient);
    const mainnet = makeHarness(fetch, { network: "mainnet" }, queryClient);

    const first = renderHook(() => useAccountSummary("GABC"), {
      wrapper: testnet.wrapper,
    });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));

    const second = renderHook(() => useAccountSummary("GABC"), {
      wrapper: mainnet.wrapper,
    });
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

    // Each hook got its own network's answer, not the other's cached entry.
    expect(first.result.current.data?.assets?.[0]?.contractId).toBe("testnet");
    expect(second.result.current.data?.assets?.[0]?.contractId).toBe("mainnet");
    expect(captured.networks).toEqual(["testnet", "mainnet"]);
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.accounts.summary("GABC", undefined, "testnet"),
      queryKeys.accounts.summary("GABC", undefined, "mainnet"),
    ]);
  });

  it("lets query.network win over the client network in the key", async () => {
    const { fetch, captured } = stubFetch({ address: "GABC", holdings: [] });
    const { wrapper, queryClient } = makeHarness(fetch, {
      network: "testnet",
    });
    const query = { network: "mainnet" } as const;
    const { result } = renderHook(() => useAccountSummary("GABC", query), {
      wrapper,
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Header still carries the client default; the API prefers the query
    // parameter, so the cache entry must be the mainnet one.
    expect(captured.networks).toEqual(["testnet"]);
    expect(new URL(captured.urls[0]).searchParams.get("network")).toBe(
      "mainnet",
    );
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.accounts.summary("GABC", query, "mainnet"),
    ]);
  });

  it("records a header-only network in the key, normalized", async () => {
    const { fetch, captured } = stubFetch({ network: "mainnet" });
    const { wrapper, queryClient } = makeHarness(fetch, {
      headers: { "X-Network": "Mainnet" },
    });
    const { result } = renderHook(() => useStatus(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(captured.networks).toEqual(["mainnet"]);
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.status(undefined, "mainnet"),
    ]);
  });

  it("lets the network option win over a conflicting X-Network header", async () => {
    const { fetch, captured } = stubFetch({ network: "testnet" });
    const { wrapper, queryClient } = makeHarness(fetch, {
      network: "testnet",
      headers: { "x-network": "mainnet" },
    });
    const { result } = renderHook(() => useStatus(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(captured.networks).toEqual(["testnet"]);
    expect(cacheKeys(queryClient)).toEqual([
      queryKeys.status(undefined, "testnet"),
    ]);
  });

  it("keeps the .all prefixes network-free for invalidation", () => {
    expect(
      queryKeys.transfers.incoming("GABC", undefined, "mainnet").slice(0, 2),
    ).toEqual([...queryKeys.transfers.all]);
    expect(
      queryKeys.accounts.summary("GABC", undefined, "testnet").slice(0, 2),
    ).toEqual([...queryKeys.accounts.all]);
    expect(queryKeys.webhooks.list("mainnet").slice(0, 2)).toEqual([
      ...queryKeys.webhooks.all,
    ]);
    expect(queryKeys.hostFn.logs("CABC", undefined, "mainnet").slice(0, 2)).toEqual(
      [...queryKeys.hostFn.all],
    );
  });
});

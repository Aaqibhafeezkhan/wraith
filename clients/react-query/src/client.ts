import createFetchClient, { type Client } from "openapi-fetch";
import type { CandlesPaths } from "./candles";
import type { paths } from "./schema";

/** A Stellar network the Wraith API can read from. */
export type WraithNetwork = "testnet" | "mainnet";

/** Options for {@link createWraithClient}. */
export interface WraithClientOptions {
  /** Base URL of the Wraith API, e.g. `https://wraith.example.com`. */
  baseUrl: string;
  /**
   * Default network for every request, sent as the `X-Network` header and
   * included in every React Query cache key, so testnet and mainnet results
   * can never share a cache entry. A per-hook `query.network` still wins
   * over this default, matching the API (query parameter beats header).
   * Takes precedence over an `X-Network` entry in `headers`.
   */
  network?: WraithNetwork;
  /** Extra headers sent with every request (e.g. an API key). */
  headers?: Record<string, string>;
  /** Custom fetch implementation (defaults to the global `fetch`). */
  fetch?: typeof fetch;
}

/**
 * A typed openapi-fetch client bound to the Wraith OpenAPI spec, carrying the
 * default network it was created with (if any) so hooks can scope their
 * cache keys to it.
 *
 * `CandlesPaths` is intersected in because `/candles` is only registered in the
 * spec on OHLC-enabled deployments; see `./candles.ts`.
 */
export type WraithClient = Client<paths & CandlesPaths> & {
  /** The default network sent with each request, if one was configured. */
  readonly network?: WraithNetwork;
};

function isWraithNetwork(value: string): value is WraithNetwork {
  return value === "testnet" || value === "mainnet";
}

/**
 * Create a typed Wraith API client. The returned client is consumed by the
 * React Query hooks via {@link WraithClientProvider}; you rarely call its
 * methods directly.
 */
export function createWraithClient(options: WraithClientOptions): WraithClient {
  const { baseUrl, network: networkOption, headers, fetch: fetchImpl } = options;

  // Resolve the effective default network. The explicit `network` option
  // wins over a hand-set `X-Network` header; a header-only client still gets
  // its network recorded (normalized) so cache keys can include it instead
  // of silently colliding with the other network's entries.
  const resolvedHeaders: Record<string, string> = {};
  let headerNetwork: WraithNetwork | undefined;
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === "x-network") {
      const normalized = value.trim().toLowerCase();
      if (isWraithNetwork(normalized)) {
        headerNetwork = normalized;
      } else if (networkOption === undefined) {
        // Passed through untouched so the API's invalid-network 400 stays
        // visible instead of being silently dropped.
        resolvedHeaders[name] = value;
      }
      continue;
    }
    resolvedHeaders[name] = value;
  }
  const network = networkOption ?? headerNetwork;
  if (network !== undefined) resolvedHeaders["X-Network"] = network;

  const client = createFetchClient<paths & CandlesPaths>({
    baseUrl: baseUrl.replace(/\/$/, ""),
    headers: resolvedHeaders,
    // A list goes out as one comma-separated value: `eventType=transfer,mint`.
    // The openapi-fetch default repeats the key (`eventType=transfer&eventType=mint`),
    // and for a repeated key the API keeps only the first value, so every
    // event type after the first was dropped without an error. The same holds
    // for `$select`.
    querySerializer: { array: { style: "form", explode: false } },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return Object.assign(client, { network });
}

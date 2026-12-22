# Caching Policy

One source of truth for every route group, its caching treatment, and why.
Stale-read exemptions are included with their reasoning. A default for new routes
is stated so the next person does not have to infer.

---

## Route Groups and Caching Treatment

| Route Group | Treatment | TTL | Reason |
|---|---|---|---|
| `GET /assets/popular` | **Cached with TTL** | 60s (default `CACHE_TTL_POPULAR_MS`) | Popular-asset rollups tolerate more staleness than search; TTL reduces provider load without noticeable correctness loss. |
| `GET /search` | **Cached with TTL** | 15s (default `CACHE_TTL_SEARCH_MS`) | Fuzzy search across accounts/assets/contracts; short TTL keeps freshness while avoiding redundant DB queries. |
| `GET /fees` and `GET /fees/report` | **`no-store`** | N/A | Unauthenticated endpoint that tells the client what to charge. A stale fee is one a user was shown but did not agree to. |
| `GET /ngn/**` (price/order routes) | **`no-store`** | N/A | Naira rails move real money. Quoted rates (e.g. `/onramp/rate`) are floating; caching would price orders wrong. Bill/status endpoints must never appear stale. |
| `GET /offramp/**` (money routes) | **`no-store`** | N/A | Offramp handles live cash-out operations. A cached 200 would keep offering cash-out after a rollback (see `/offramp/availability` comment). Order status must reflect live state. |
| `GET /offramp/rate` | **Internal 20s in-memory cache**, **no `Cache-Control: no-store` header** | 20s | Rate is indicative only (binding rate is locked into the order at creation). Coins are cached separately so an XLM quote does not evict a USDC quote. Clients must not rely on this cache as a substitution for a fresh read. |
| `GET /stealth/announcements` | **Neither** (no explicit header) | N/A | Stealth scanning routes; no cache control set. |
| `GET /system/healthz` | **Neither** | N/A | Liveness probe; must never be cached or refused. |
| `GET /system/metrics` | **Exempt from stale-read** (not indexed data) | N/A | Prometheus scrape endpoint; its own caching policy is separate. |
| `GET /system/readyz`, `/system/status`, `/system/tokens`, `/system/summary` | **Stale-read applies** (X-Data-Stale / X-As-Of-Ledger headers during RPC outage) | N/A | These are indexed ledger data; the stale-read middleware attaches staleness headers when the RPC is down or the indexer stopped. |
| `GET /accounts/**` (transfer queries) | **Stale-read applies** | N/A | Transfer history is indexed data; stale-read headers attach during RPC outages. |
| `GET /nfts/**, /host-fn/**, /graphql` | **Stale-read applies** | N/A | Indexed data routes; stale-read headers attach during RPC outages. |
| `GET /transfers.csv`, `/transfers.parquet` | **Stale-read applies** | N/A | Export formats are indexed data; stale-read headers attach during RPC outages. |

---

## Stale-Read Exemptions

The stale-read middleware (`src/api/middleware.ts`) applies `X-Data-Stale` and `X-As-Of-Ledger` to GET responses that serve indexed ledger data, **unless** the route is on the exemption list below. A new router is untouched unless it is added here on purpose.

| Exempt Route Group | Reason |
|---|---|
| `/ngn/**` (all naira-rail routes) | Marking a live exchange rate stale was **actively untrue**. The `/ngn/onramp/rate` endpoint once returned `{"rate":1437.45,"stale":true}` for a rate fetched seconds earlier, silently misleading clients. `/ngn` also uses `stale: true` to mean "Linq was unreachable", which this middleware must never claim for it. |
| `/offramp/**` (all offramp routes) | Same class of problem: live money routes must never be marked stale. A stale offramp answer would keep a client offering cash-out at a rate that no longer reflects reality. |
| `/fees` | Computed from environment variables, not from indexed ledger data. Exclusion meant the endpoint, called in the middle of a payment, was told its correct answer was stale whenever the RPC was down — an incorrect and disruptive status. |
| Webhook routes (`/webhooks/linq`, `/discord/interactions`) | These read raw signed request bodies; they do not serve indexed ledger data. Exclusion prevented them from waiting on an RPC probe before answering, only to be told the answer was stale. |
| `/metrics` | Prometheus scrape endpoint; not indexed data. |

> **How the list works:** The middleware checks `INDEXED_DATA_PATHS`:
> ```ts
> const INDEXED_DATA_PATHS = [
>   "/status", "/readyz", "/transfers", "/summary", "/accounts",
>   "/assets", "/search", "/nfts", "/host-fn", "/tokens", "/graphql",
>   "/transfers.csv", "/transfers.parquet",
> ];
> const servesIndexedData = (path) =>
>   INDEXED_DATA_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
> ```
> A route is stale-marked **only** if it matches one of these prefixes. Anything not listed is served fresh (no `X-Data-Stale` header) regardless of RPC/indexer status.

---

## Default for New Routes

> **For anything that quotes a price or an order state, the default is `no-store`.**

When adding a new route, the caching decision should follow this priority:

1. **`no-store`** if the route quotes a price, rate, or order state (e.g. `/ngn/onramp/rate`, `/offramp/rate`, `/fees`, any bill/order status endpoint). A cached response can silently serve stale money data.
2. **Cached with TTL** if the route is a rollup or summary that tolerates staleness (e.g. `/assets/popular`, `/search`). Name the TTL env var (`CACHE_TTL_POPULAR_MS`, `CACHE_TTL_SEARCH_MS`) and apply `cacheMiddleware`.
3. **Neither** if the route has a special reason (privacy, raw-body signing, etc.). Explicitly add the route to the stale-read exemption list if it must never carry `X-Data-Stale`, or document why the default applies.
4. **Otherwise**, when in doubt, default to `no-store` for money-related paths.

This document is the single source of truth. Every new route's caching treatment must be added here before the route is merged.

---

## Checking Against the Code

Each claim in this document maps to code that can be verified:

- **`/assets` cached with TTL** → `src/api/routes.ts:128`: `cacheMiddleware({ ttlMs: POPULAR_CACHE_TTL_MS })`
- **`/search` cached with TTL** → `src/api/routes.ts:134`: `cacheMiddleware({ ttlMs: SEARCH_CACHE_TTL_MS })`
- **`/ngn` routes `no-store`** → `src/api/ngn.ts`: multiple `res.setHeader("Cache-Control", "no-store")` calls (customers/status, customers/kyc, onramp/rate, onramp/orders, onramp/orders/:orderId, bills, bills/:orderId)
- **`/ngn/bills/data-bundles` `public, max-age=300`** → `src/api/ngn.ts:944`: `res.setHeader("Cache-Control", "public, max-age=300")`
- **`/offramp/availability` `no-store`** → `src/api/offramp.ts:309`: `res.setHeader("Cache-Control", "no-store")`
- **`/offramp/rate` internal 20s cache** → `src/api/offramp.ts:353-354`: `const RATE_CACHE_MS = 20_000;` and `rateCacheByCoins` map
- **`/fees` `no-store`** → `src/api/fees.ts:336,371`: `res.setHeader("Cache-Control", "no-store")`
- **Stale-read exemptions** → `src/api/middleware.ts:140-156`: `INDEXED_DATA_PATHS` list and the comment above it explaining `/ngn`, `/offramp`, `/fees` exemptions
- **Default stated** → This document section "Default for New Routes"

---

## Verification Commands

```bash
# Typecheck (must pass)
npx tsc --noEmit

# Run tests (must pass, especially webhook tests)
npm test

# Regenerate API spec (must be byte-identical to openapi.json)
npm run docs:openapi
```
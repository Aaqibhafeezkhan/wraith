# Wraith 👻

[![CI](https://github.com/gloam-labs/wraith/actions/workflows/ci.yml/badge.svg)](https://github.com/gloam-labs/wraith/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Stellar](https://img.shields.io/badge/Stellar-Soroban-black)](https://stellar.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

> **Soroban incoming token transfer indexer** — fills the gap that Horizon leaves open.

Horizon indexes Classic Stellar operations (payments, path payments) but does **not** index Soroban `transfer` events by recipient address. Wraith polls Stellar RPC `getEvents`, parses CAP-67/SEP-41 token events (`transfer`, `mint`, `burn`, `clawback`), stores them in Postgres, and exposes a REST API to query by address.

***

## How It Works

```mermaid
flowchart TD
    SN["☆ Stellar Network\n(Soroban ledgers, ~5 s each)"]
    RPC["Soroban RPC\ngetEvents"]
    SAFE["fetchEventsSafe\nrpc.ts"]
    BISECT{{"XDR decode\nerror?"}}
    SKIP["Skip bad ledger\nlog warning & advance"]
    DECODE["parseEvents\nSEP-41 / CAP-67 normalisation\nScVal → JS native\ndecoder.ts"]
    DB[("Postgres\nTokenTransfer table\nupsert on eventId\nPrisma — db.ts")]
    STATE["IndexerState row\nlastIndexedLedger"]
    HTTP["Express REST API\napi.ts"]
    WS["WebSocket stream\n/subscribe/:address\nws.ts"]
    C1["REST Clients\ncurl · SDK · dApp"]
    C2["Real-time Clients\nbrowser · bot"]

    SN -->|ledger stream| RPC
    RPC -->|raw contract events| SAFE
    SAFE --> BISECT
    BISECT -- yes --> SKIP
    BISECT -- no --> DECODE
    SKIP -->|advance cursor| STATE
    DECODE -->|TransferRecord batch| DB
    DB --> STATE
    DB --> HTTP
    DB --> WS
    HTTP --> C1
    WS --> C2
```

`startIndexer()` runs an infinite loop, calling `getLatestLedger()` every `POLL_INTERVAL_MS` (default 6 s, ≈ 1 ledger). Each cycle calls `fetchEventsSafe`, which requests a batch of Soroban contract events from the RPC via `getEvents`. `parseEvents` then decodes each raw `ScVal` topic/value pair into a typed `TransferRecord` covering `transfer`, `mint`, `burn`, and `clawback` event types as defined by SEP-41 / CAP-67. `upsertTransfers` bulk-inserts the records via Prisma using `skipDuplicates: true` on `eventId`, making re-indexing overlapping ledger ranges idempotent. The Express REST API and WebSocket server both read exclusively from Postgres, keeping the ingestion and query paths fully independent.

> [!NOTE]
> **Bisection strategy for Protocol 22 XDR errors** — Stellar protocol upgrades occasionally introduce new XDR types that older SDK versions cannot decode (e.g. `ScAddressType` value 3 added in Protocol 22). When `fetchEventsSafe` encounters an XDR decode error on a multi-ledger batch, it **bisects** the ledger range recursively — splitting it into two halves and retrying each — until it isolates the single problematic ledger. That ledger is then skipped with a warning log, and indexing continues from the next ledger. This ensures one bad ledger cannot stall the entire indexer.

***

## Quick Start

### 1. Clone & install

```bash
git clone <repo>
cd wraith
npm install
npx prisma generate
```

> `npm run build`, `npm run typecheck`, and `npm test` automatically run `prisma generate` when the generated client is missing or out of sync with `prisma/schema.prisma`. If you run `npx tsc --noEmit` directly after a schema change, run `npx prisma generate` first (or `npm run db:check` to verify the client is up to date).

### 2. Configure

```bash
cp .env.example .env
```

**Testnet setup** (quick start):

```env
DATABASE_URL="postgresql://wraith:wraith@localhost:5432/wraith"
DIRECT_DATABASE_URL="postgresql://wraith:wraith@localhost:5432/wraith"
STELLAR_NETWORK="testnet"
# SOROBAN_RPC_URL_TESTNET (or legacy SOROBAN_RPC_URL) is optional on testnet —
# the default public endpoint (https://soroban-testnet.stellar.org) is used automatically
SOROBAN_RPC_URL_TESTNET=

START_LEDGER=
SAC_CONTRACT_IDS=
PORT=3000
```

**Mainnet setup** (production):

```env
DATABASE_URL="postgresql://wraith:wraith@localhost:5432/wraith"
DIRECT_DATABASE_URL="postgresql://wraith:wraith@localhost:5432/wraith"
STELLAR_NETWORK="mainnet"
# Required on mainnet — no free public Soroban RPC exists:
# In multi-network setups (`NETWORKS=testnet,mainnet`), set SOROBAN_RPC_URL_MAINNET.
# In single-network deployments (`STELLAR_NETWORK=mainnet`), SOROBAN_RPC_URL may also be used.
SOROBAN_RPC_URL_MAINNET="https://mainnet.stellar.validationcloud.io/v1/<YOUR_API_KEY>"

# Strongly recommended on mainnet: filter to specific contracts to reduce load
SAC_CONTRACT_IDS="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM,CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4"
START_LEDGER=
PORT=3000
```

> **Tip:** In multi-network mode (`NETWORKS=testnet,mainnet`), `SOROBAN_RPC_URL_MAINNET` is required to index mainnet. If omitted, the mainnet indexer will not start and mainnet reads will be marked stale with an explicit staleness indicator (`stale: true`, `indexer_running: false`, header `X-Data-Stale: true`). Single-network deployments may still use `SOROBAN_RPC_URL` with `STELLAR_NETWORK=mainnet`.

### 3. Start Postgres

```bash
docker compose up -d db
```

### 4. Create the schema

```bash
npm run db:push
```

This is the same guarded convergence the service runs on startup. The committed
migrations under `prisma/migrations/` are a change history, not an init script,
and are not applied by startup — see
[docs/drift-recovery.md](docs/drift-recovery.md) for why, with the evidence.

### 5. Seed the database (optional)

Populate the database with deterministic test data for development and testing.
The seed fills every table the read API serves from — `TokenTransfer`,
`NftTransfer`, `AccountSummary`, `TokenMetadata` (so `/tokens` answers and
`displayAmount` uses each token's real decimals, including one seeded token
with 6 rather than 7), `NftMetadata` (so NFT owner lookups carry metadata),
`HostFnLog`, one `LpShareTransfer` deposit and one withdrawal, one
`ContractTombstone`, and an `IndexerState` row at the highest seeded ledger so
`/status` reports indexed progress:

```bash
npm run db:seed
```

By default, this seeds `testnet`. To seed `mainnet`:

```bash
npm run db:seed -- --network=mainnet
```

Flags (both `--flag value` and `--flag=value` spellings work for `--network`;
the boolean flags also accept `--flag=false`):

- `--network <testnet|mainnet>` — which chain's rows to write. Defaults to
  `STELLAR_NETWORK`, then to `testnet`. An unknown network is refused, not
  guessed.
- `--fresh-dates` — shift every seeded timestamp by one constant so the newest
  seeded row lands close to now, keeping the gaps between rows. Default off:
  the fixture dates stay at their fixed early-2025 values, which is what the
  integration fixtures expect. Use it when you plan to start the indexer with
  retention pruning on, so the first prune does not delete the seed as already
  older than `RETENTION_DAYS`.
- `--reset` — first delete the seeded network's rows from the tables this
  script writes, and only those tables (`TokenTransfer`, `NftTransfer`,
  `AccountSummary`, `TokenMetadata`, `NftMetadata`, `HostFnLog`,
  `LpShareTransfer`, `ContractTombstone`, `IndexerState`); order, fee,
  webhook, push and Discord tables are never touched. It prints the network and
  the table list before deleting anything, and refuses to run with
  `NODE_ENV=production`. Because every insert uses `skipDuplicates`, a plain
  re-run without `--reset` inserts nothing the second time — the flag is how a
  changed fixture replaces its old rows.

One example query per seeded table (assuming `npm run db:seed` on `testnet` and
the service on `http://localhost:3000`; contract ids and addresses are the
seed's own made-up strkeys, so copy them from here rather than shortening them):

- `TokenTransfer` — `curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"`
- `NftTransfer` — `curl "http://localhost:3000/nfts/transfers?limit=50"`
- `AccountSummary` — `curl "http://localhost:3000/summary/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"`
- `TokenMetadata` — `curl "http://localhost:3000/tokens"` (returns both seeded
  tokens; the second carries `decimals: 6`, and its transfers render at six
  decimals, e.g. `"40000000"` → `"40.000000"`. Seed before starting the
  service, or restart it afterwards: `/tokens` reads the token cache, which is
  loaded from the database at startup)
- `NftMetadata` — `curl "http://localhost:3000/nfts/owners/CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM/token-001"`
  (returns the owner plus `metadata: { name: "Seed NFT 001", tokenUri: … }`)
- `HostFnLog` — `curl "http://localhost:3000/host-fn/CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"`
  (seeded function names include `transfer`, `mint`, `deposit`, `swap` and
  `clawback`)
- `LpShareTransfer` — no read route yet; query it directly:
  `psql "$DATABASE_URL" -c 'SELECT "poolId", action, shares, ledger FROM "wraith"."LpShareTransfer" ORDER BY ledger;'`
- `ContractTombstone` — `psql "$DATABASE_URL" -c 'SELECT "contractId", "liveUntilLedger", "detectedLedger", "restoredLedger" FROM "wraith"."ContractTombstone";'`
- `IndexerState` — `curl "http://localhost:3000/status"` (reports ledger 2006,
  the highest seeded ledger)

### 6. Rebuild account summaries (maintenance)

`AccountSummary` is maintained incrementally during indexing, but can be repaired per network from `TokenTransfer` with:

```bash
npm run backfill:summaries -- --network testnet
```

Flags:
- `--network <testnet|mainnet>` *(required)* — rebuilds only the named network; the other network's rows are untouched.
- `--dry-run` — scans transfers and prints how many summary rows would be inserted, updated, or deleted without writing anything.
- `--accept-truncated-history` — required if older transfers for that network have already been pruned by `RETENTION_DAYS` (when the oldest stored transfer is newer than the oldest summary, or no transfers remain while summaries exist); without this flag the command refuses to shrink lifetime totals.
- `--batch-size <num>` — rows per keyset page (overrides `BACKFILL_BATCH_SIZE`, default `5000`).

The command pages `TokenTransfer` by keyset (`id`) and applies only the computed diff inside one transaction, so API readers never observe an empty `AccountSummary` table during a rebuild. Note that if retention pruning has already deleted older transfers, a rebuild can only recompute totals from the transfers still stored in Postgres unless `--accept-truncated-history` is passed explicitly.

You can now query the seeded data:

```bash
curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
```

Expected response:

```json
{
  "total": 2,
  "limit": 50,
  "offset": 0,
  "transfers": [
    {
      "id": 1,
      "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      "eventType": "transfer",
      "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF",
      "toAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "amount": "10000000",
      "displayAmount": "1.0000000",
      "ledger": 2001,
      "ledgerClosedAt": "2025-01-01T00:00:00.000Z",
      "txHash": "tx-incoming-a-1",
      "eventId": "integration-001"
    },
    {
      "id": 2,
      "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4",
      "eventType": "transfer",
      "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGO6V",
      "toAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "amount": "40000000",
      "displayAmount": "40.000000",
      "ledger": 2004,
      "ledgerClosedAt": "2025-02-01T00:00:00.000Z",
      "txHash": "e6a506f95d3cd66a8ab3c0fbb9b47ab4a5d4ed35fb401c202a18a8c3d3231faa",
      "eventId": "integration-004"
    }
  ]
}
```

### 6. Start Wraith

```bash
# Development (hot reload)
npm run dev

# Production
npm run build && npm start
```

Or run everything via Docker:

```bash
# Without cache (default)
docker compose up --build

# With Redis cache enabled
docker compose --profile cache up --build
```

To seed the database when running via Docker, run the seed command in a separate terminal after the database is up:

```bash
npm run db:seed
```

***

## Testing

| Command | What it does |
| ------- | ------------ |
| `npm test` | Runs the unit suite. No coverage is collected, so it is the fastest full run and does **not** check the coverage floor. |
| `npm run test:coverage` | The command CI runs. Collects coverage over `src/**/*.ts` — including source files no test imports, which then show at 0% — and fails if the global floor is not met. |
| `npx jest src/__tests__/decoder.test.ts` | Runs a single test file quickly. No coverage, no floor — just the one file. |
| `npm run test:watch` | Interactive watch mode. No coverage. |
| `npm run test:integration` | Docker-based integration suite (separate config; needs the `docker compose -f docker-compose.test.yml` stack). |
| `npm run test:chaos` | Chaos suite, also Docker-based. |

***

## API Documentation

### REST API Specification

A complete, production-grade OpenAPI 3.0 specification is generated from the shared Zod schemas used by the API handlers.

- **[openapi.json](./docs/openapi.json)**
- **[Client coverage](./docs/client-coverage.md)** — which of the Go, react-query and Python clients reaches which route group, and which gaps are deliberate

You can use this file to explore the API, generate client SDKs, or import it into tools like:

- [Swagger UI](https://swagger.io/tools/swagger-ui/) or [Swagger Editor](https://editor.swagger.io/)
- [Postman](https://www.postman.com/)
- [Redoc](https://redocly.com/redoc/)

### GraphQL API

Wraith also serves a GraphQL endpoint at **`POST /graphql`**, for the
transfer and summary queries described by the schema in
`src/graphql/server.ts`.

**Persisted queries in production.** When `NODE_ENV` is `production`, the
endpoint runs *persisted queries only*: the client sends no query text,
just the SHA-256 hash of the query as
`extensions.persistedQuery.sha256Hash`, and the server runs the query that
hash maps to in the allow-list. A request with no hash, or with a hash that
is not in the allow-list, is refused. Outside production, plain query text
is accepted and the allow-list is only consulted for hashed requests.

The allow-list is a JSON object of hash to query string, read from
`PERSISTED_QUERIES_PATH`, or from `persisted-queries.json` in the working
directory when that is unset. A starter `persisted-queries.json` holding
the `health` query is committed, so a default deployment can answer at
least that. Two failure modes are logged rather than silent:

- **Missing file in production** — one warning
  (`graphql.persisted_queries.missing`) when the list is first loaded.
  Until the file exists, every GraphQL query is refused.
- **Broken file** — a file that exists but does not parse, or is not an
  object of hash to query string, logs an error
  (`graphql.persisted_queries.invalid`) naming the path — never the
  contents — and is treated as an empty list.

Neither failure crashes the process.

**Adding a query.** Save the query text to a `.graphql` file and run:

```bash
npm run graphql:persist -- path/to/query.graphql
```

The script hashes each query the same way clients do, merges the new
entries into the allow-list (existing entries are kept), and writes it
back. Commit the updated `persisted-queries.json` with your change and
redeploy; the list is loaded once, at first use.

**Environment keys.**

| Key | Default | Meaning |
| --- | --- | --- |
| `PERSISTED_QUERIES_PATH` | `./persisted-queries.json` | Path of the persisted-query allow-list. |
| `GRAPHQL_MAX_DEPTH` | `10` | Maximum query depth the endpoint will run. |
| `GRAPHQL_MAX_COST` | `1000` | Maximum query complexity (cost) the endpoint will run. |

### TypeScript / Node.js Library Reference

Browse the complete generated API reference for Wraith's public modules:

- **[TypeDoc API Reference](https://gloam-labs.github.io/wraith/)**

This includes full JSDoc documentation for all modules, types, and functions.

***

## Usage Examples

The examples below use deterministic seed data addresses (such as `GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF` for Alice and `CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM` for Token A) and assume your server's base URL is `http://localhost:3000`.

### `GET /status` — Health check

```bash
# curl
curl http://localhost:3000/status
```

```js
// fetch
const res = await fetch("http://localhost:3000/status");
const data = await res.json();
console.log(data);

// Expected response (healthy)
// {
//   "ok": true,
//   "status": "healthy",
//   "network": "testnet",
//   "lastIndexedLedger": 51234567,
//   "last_indexed_ledger": 51234567,
//   "latestLedger": 51234568,
//   "lagLedgers": 1,
//   "startedAt": "2025-01-01T00:00:00.000Z",
//   "uptimeSeconds": 3600,
//   "totalIndexed": 15000,
//   "networks": {
//     "testnet": {
//       "lastIndexedLedger": 51234567,
//       "latestLedger": 51234568,
//       "lagLedgers": 1,
//       "running": true
//     }
//   },
//   "dependencies": {
//     "railsUsable": true,
//     "dependencies": {},
//     "boundMs": 900000
//   },
//   "dependency_status_bound_ms": 900000,
//   "cache": {
//     "enabled": false,
//     "state": "disabled",
//     "serving": false
//   }
// }

// Expected response (degraded — HTTP 200 with X-Data-Stale: true when RPC is down)
// {
//   "ok": true,
//   "status": "degraded",
//   "network": "testnet",
//   "stale": true,
//   "as_of_ledger": 51234567,
//   "lastIndexedLedger": 51234567,
//   "last_indexed_ledger": 51234567,
//   "latestLedger": null,
//   "lagLedgers": null,
//   "startedAt": "2025-01-01T00:00:00.000Z",
//   "uptimeSeconds": 3600,
//   "totalIndexed": 15000,
//   "networks": {
//     "testnet": {
//       "lastIndexedLedger": 51234567,
//       "latestLedger": null,
//       "lagLedgers": null,
//       "running": true
//     }
//   },
//   "dependencies": {
//     "railsUsable": true,
//     "dependencies": {},
//     "boundMs": 900000
//   },
//   "dependency_status_bound_ms": 900000,
//   "cache": {
//     "enabled": false,
//     "state": "disabled",
//     "serving": false
//   }
// }
```

***

### `GET /transfers/incoming/:address` — Incoming transfers

```bash
# curl — all incoming transfers
curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"

# curl — filter by date window and page size
curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF?fromDate=2025-01-01T00:00:00Z&limit=10"
```

```js
// fetch
const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const res = await fetch(
  `http://localhost:3000/transfers/incoming/${ADDRESS}?fromDate=2025-01-01T00:00:00Z&limit=10`
);
const data = await res.json();
console.log(data);
```

```js
// axios
import axios from "axios";

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const { data } = await axios.get(
  `http://localhost:3000/transfers/incoming/${ADDRESS}`,
  {
    params: {
      fromDate: "2025-01-01T00:00:00Z",
      limit: 10,
    },
  }
);
console.log(data);

// Expected response
// {
//   "hasMore": false,
//   "limit": 10,
//   "offset": 0,
//   "transfers": [
//     {
//       "id": 4,
//       "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4",
//       "eventType": "transfer",
//       "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGO6V",
//       "toAddress":   "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//       "amount":        "40000000",
//       "displayAmount": "40.000000",
//       "ledger": 2004,
//       "ledgerClosedAt": "2025-02-01T00:00:00.000Z",
//       "txHash": "e6a506f95d3cd66a8ab3c0fbb9b47ab4a5d4ed35fb401c202a18a8c3d3231faa",
//       "eventId": "integration-004"
//     },
//     {
//       "id": 2,
//       "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
//       "eventType": "mint",
//       "fromAddress": null,
//       "toAddress":   "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//       "amount":        "25000000",
//       "displayAmount": "2.5000000",
//       "ledger": 2002,
//       "ledgerClosedAt": "2025-01-02T00:00:00.000Z",
//       "txHash": "tx-mint-a-1",
//       "eventId": "integration-002"
//     },
//     {
//       "id": 1,
//       "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
//       "eventType": "transfer",
//       "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF",
//       "toAddress":   "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//       "amount":        "10000000",
//       "displayAmount": "1.0000000",
//       "ledger": 2001,
//       "ledgerClosedAt": "2025-01-01T00:00:00.000Z",
//       "txHash": "tx-incoming-a-1",
//       "eventId": "integration-001"
//     }
//   ]
// }
```

> **Pagination and totals.** List endpoints (`/transfers/*`, `/nfts/transfers`, GraphQL `transfers`)
> do not run a `COUNT` by default. They fetch one row past the page and return
> `hasMore` (plus `nextCursor` to continue), which is all pagination needs. Pass
> `?includeTotal=true` (GraphQL: `includeTotal: true`) to also get an exact
> `total`. This runs a `COUNT` over every matching row, so it is markedly slower
> on large result sets. Without it, `total` is absent from the response.

***

### `GET /transfers/address/:address` — All transfers (sent & received, merged)

```bash
# curl
curl "http://localhost:3000/transfers/address/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
```

```js
// fetch — with optional token-contract filter
const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const res = await fetch(
  `http://localhost:3000/transfers/address/${ADDRESS}?contractId=${CONTRACT}&limit=20`
);
const data = await res.json();
console.log(data);

// OData-style filters and projections are also supported:
// `http://localhost:3000/transfers/address/${ADDRESS}?$filter=ledger gt 1000 and contains(contractId,'CAAA')&$select=contractId,amount&cursor=...`

// Expected response  (same shape as /transfers/incoming — adds "direction" per row)
// {
//   "hasMore": false,
//   "limit": 20,
//   "offset": 0,
//   "transfers": [
//     {
//       "id": 3,
//       "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
//       "eventType": "transfer",
//       "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//       "toAddress":   "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF",
//       "amount":        "5000000",
//       "displayAmount": "0.5000000",
//       "ledger": 2003,
//       "ledgerClosedAt": "2025-01-03T00:00:00.000Z",
//       "txHash": "tx-outgoing-a-1",
//       "eventId": "integration-003",
//       "direction": "outgoing"
//     },
//     {
//       "id": 2,
//       "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
//       "eventType": "mint",
//       "fromAddress": null,
//       "toAddress":   "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//       "amount":        "25000000",
//       "displayAmount": "2.5000000",
//       "ledger": 2002,
//       "ledgerClosedAt": "2025-01-02T00:00:00.000Z",
//       "txHash": "tx-mint-a-1",
//       "eventId": "integration-002",
//       "direction": "incoming"
//     },
//     {
//       "id": 1,
//       "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
//       "eventType": "transfer",
//       "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF",
//       "toAddress":   "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//       "amount":        "10000000",
//       "displayAmount": "1.0000000",
//       "ledger": 2001,
//       "ledgerClosedAt": "2025-01-01T00:00:00.000Z",
//       "txHash": "tx-incoming-a-1",
//       "eventId": "integration-001",
//       "direction": "incoming"
//     }
//   ]
// }
```

***

### `GET /summary/:address` — Token summary

```bash
# curl
curl "http://localhost:3000/summary/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
```

```js
// fetch — narrow to a date window
const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const res = await fetch(
  `http://localhost:3000/summary/${ADDRESS}?fromDate=2025-01-01T00:00:00Z&toDate=2025-01-31T23:59:59Z`
);
const data = await res.json();
console.log(data);

// Expected response
// {
//   "address": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
//   "window": {
//     "fromDate": "2025-01-01T00:00:00.000Z",
//     "toDate":   "2025-01-31T23:59:59.000Z"
//   },
//   "tokens": [
//     {
//       "contractId":           "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
//       "totalReceived":        "35000000",
//       "totalSent":            "5000000",
//       "netFlow":              "30000000",
//       "displayTotalReceived": "3.5000000",
//       "displayTotalSent":     "0.5000000",
//       "displayNetFlow":       "3.0000000",
//       "txCount": 3
//     }
//   ]
// }
```

***

## API Reference

Base URL: `http://localhost:3000`

Offramp order lookups need a bearer token; see [docs/offramp-orders.md](docs/offramp-orders.md).

`GET /transfers.csv` and `/transfers.parquet` need no filter, and are **capped
rather than rejected**: a request with nothing narrowing it returns the first
`maxRows` rows instead of the whole table. When rows were left behind, the
response says so in `X-Truncated: true` and `X-Row-Limit: <n>`, set before the
body starts — so a client can tell a complete export from a partial one without
counting. Narrow with `address`, `contractId`, `fromLedger`/`toLedger` or
`fromDate`/`toDate`, or raise `maxRows` up to 500 000.

### CORS

The read API answers every origin: `Access-Control-Allow-Origin: *`. That is
deliberate — the data is public chain data, and a browser dashboard on any
domain is the intended consumer. The same is true of GraphQL (read-only
schema), the fee quote and the offramp quotes.

The surfaces that are *not* public are restricted to the origins in
`CORS_ALLOWED_ORIGINS` — a comma-separated list, matched exactly:

| Surface | Routes |
| ------- | ------ |
| Offramp | `/offramp/orders*`, `/offramp/verify-bank`, `/offramp/trustline` |
| Naira rails | `/ngn/*` |
| Webhook subscriptions | `/webhooks` |
| Metrics | `/metrics` |
| Any other write | a route nobody has classified yet |

A request from an origin that is not on that list is refused with `403` and
the code `origin_not_allowed`, **before the route runs** — so a page on any
site cannot create an offramp order. A request with **no `Origin` header** is
always served: the mobile app, a server-to-server caller and `curl` all send
none, and CORS has nothing to say about them.

`POST /webhooks/linq` is the payout provider calling us. It is authenticated
by an HMAC signature over the raw body, it gets no CORS headers at all, and it
is never refused by the origin policy — a payment rail must not stop working
because the list changed.

`src/middleware/cors.ts` holds the whole table and the reasoning behind each
row.

### Selecting a network

Wraith stores testnet and mainnet rows in the same tables, discriminated by a
`network` column, and a single process can index both (`NETWORKS=testnet,mainnet`).
Every read route accepts a selector so a caller can say which one it wants:

```bash
# query parameter
curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF?network=mainnet"

# or a header — the query parameter wins if both are present
curl -H "X-Network: mainnet" http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
```

Omit it and you get the deployment's configured network (`STELLAR_NETWORK`,
defaulting to testnet) — the behaviour every route had before the selector
existed, so nothing changes for existing callers.

Two kinds of rejection, both `400`, because they need different fixes:

| Request | Response |
| ------- | -------- |
| `?network=mainet` | `Invalid network: "mainet". Valid values: testnet, mainnet.` |
| `?network=mainnet` on a testnet-only deployment | `Network "mainnet" is not enabled on this deployment. Enabled networks: testnet.` |

An un-indexed network is refused rather than answered with an empty list: "no
transfers" and "this process has never looked at that chain" are different
statements, and returning `[]` for both is how a dashboard ends up confidently
showing zero.

**GraphQL** takes the same `?network=` / `X-Network` selector, and each field
also accepts a `network:` argument that overrides it — so one document can read
both chains in a single round-trip:

```graphql
{
  testnet: transfers(address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", network: TESTNET, includeTotal: true) { total hasMore }
  mainnet: transfers(address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", network: MAINNET, includeTotal: true) { total hasMore }
}
```

`transfers` accepts the same filters as the REST transfer routes, with the
same validation — `limit` must be 1–200, `fromLedger`/`toLedger` are inclusive
ledger bounds, `fromDate`/`toDate` are ISO 8601 datetimes with an offset,
`eventTypes` is a list of `transfer`, `mint`, `burn` or `clawback`
(case-insensitive), and `token` filters to one token contract like
`contractId` does. `Transfer` carries the `id` REST already returns, and
`TokenSummary` carries `displayTotalReceived`, `displayTotalSent` and
`displayNetFlow` — the raw totals scaled by the token's decimals, as
`GET /summary/:address` computes them.

```graphql
{
  transfers(address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", limit: 2, eventTypes: ["transfer"], fromLedger: 1000) {
    transfers { id eventId amount displayAmount }
    nextCursor
    hasMore
  }
}
```

Page with the cursor, not the offset: pass the previous page's `nextCursor`
back as `cursor` to continue. A malformed cursor is an error, not a silent
first page — the list would otherwise restart from the top and loop forever.
`cursor` and `offset` do not combine; when a cursor is given, the offset is
ignored, exactly as on REST.

**WebSockets** take it on the upgrade URL — `ws://host/subscribe/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF?network=mainnet`
— and the stream is filtered to that network. A socket opened with an invalid or
un-enabled selector is closed with code `1008` and the reason, rather than left
open delivering nothing. GraphQL subscriptions work the same way on
`/graphql/subscriptions`, with an optional per-subscription `network:` argument.

A plain-WebSocket subscriber that stops reading is not buffered forever: once
its send buffer passes the server's limit it is closed with code `1013` (try
again later) and counted in
`wraith_ws_slow_subscribers_total{reason="buffer_exceeded"}`. Nothing is
silently dropped on a socket that stays open, so on a `1013` close — or any
unexpected disconnect — reconnect and re-read history over REST to fill the
gap before trusting the live stream again. The server also pings every
subscriber every `WS_HEARTBEAT_INTERVAL_MS` (default `30000`, minimum `1000`;
smaller values are clamped up to the minimum) and terminates a socket that
misses a pong, which is how half-open connections are reaped.

***

### `GET /status`

Indexer health — current ledger, network tip, lag, uptime, dependencies, and cache.

```bash
curl http://localhost:3000/status
```

```json
{
  "ok": true,
  "status": "healthy",
  "network": "testnet",
  "lastIndexedLedger": 5842100,
  "last_indexed_ledger": 5842100,
  "latestLedger": 5842102,
  "lagLedgers": 2,
  "startedAt": "2025-10-01T10:00:00.000Z",
  "uptimeSeconds": 3600,
  "totalIndexed": 12430,
  "networks": {
    "testnet": { "lastIndexedLedger": 5842100, "latestLedger": 5842102, "lagLedgers": 2, "running": true }
  },
  "rails": { "configured": true },
  "dependencies": {
    "railsConfigured": true,
    "railsUsable": true,
    "dependencies": {},
    "boundMs": 900000
  },
  "dependency_status_bound_ms": 900000,
  "cache": {
    "enabled": false,
    "state": "disabled",
    "serving": false
  }
}
```

`last_indexed_ledger` is a snake_case alias of `lastIndexedLedger` — the same
name the Prometheus gauge is exported under. Both always carry the same value.

`network` names which chain the top-level fields describe — it follows the
selector. `networks` reports every running loop regardless of the selector, so a
single response shows one chain falling behind while the other is healthy.

When RPC or rails are impaired, the route responds with HTTP 200 and `"status": "degraded"`,
setting `stale: true`, `as_of_ledger`, and the `X-Data-Stale: true` response header.

`rails.configured` reports whether the naira rails are configured on this
deployment (the provider key is present). It is configuration only — `/status`
never calls the provider to answer it — and it is distinct from indexer
health: both can be true or false independently.

`dependencies` reports passive observations from real provider calls (never
live probes) within `dependency_status_bound_ms`. Observations are
last-call-wins, so a subsequent healthy call clears a prior failure
immediately. Plain `4xx` client rejections (such as `400`, `404`, `422`) keep
the provider `healthy` (`railsUsable: true`), while `401`/`403` auth or access
rejections and `5xx` / unreachable hosts (`error`), timeouts (`timeout`), and
surfaced `429` rate limits (`rate_limited`) mark it `unavailable`
(`railsUsable: false`) using only that bounded vocabulary — never provider
messages, URLs, or order IDs.

***

### `GET /metrics`

Indexer and process metrics in Prometheus text exposition format, for scraping,
dashboards, and alerting.

```bash
curl http://localhost:3000/metrics
```

```
# HELP ledgers_indexed_total Ledgers advanced through by the indexer, per network
# TYPE ledgers_indexed_total counter
ledgers_indexed_total{network="mainnet"} 48213
# HELP last_indexed_ledger Highest ledger sequence committed by the indexer, per network
# TYPE last_indexed_ledger gauge
last_indexed_ledger{network="mainnet"} 5842100
# HELP transfers_stored_total Rows persisted by the indexer, per network and record type (fungible, nft, lp, host_fn)
# TYPE transfers_stored_total counter
transfers_stored_total{network="mainnet",type="fungible"} 182400
transfers_stored_total{network="mainnet",type="nft"} 310
transfers_stored_total{network="mainnet",type="lp"} 92
transfers_stored_total{network="mainnet",type="host_fn"} 182802
# HELP events_skipped_total Events dropped during ingest, by network and reason
# TYPE events_skipped_total counter
events_skipped_total{network="mainnet",reason="unrecognised"} 94100
events_skipped_total{network="mainnet",reason="malformed"} 0
# HELP chain_tip_ledger Latest chain tip ledger sequence observed, per network
# TYPE chain_tip_ledger gauge
chain_tip_ledger{network="mainnet"} 5842150
```

| Metric | Type | Labels | What it says |
| ------ | ---- | ------ | ------------ |
| `ledgers_indexed_total` | counter | `network` | Ledgers the indexer has advanced through. A flat `rate()` on a network whose loop should be running means it has stalled. |
| `transfers_stored_total` | counter | `network`, `type` | Rows persisted, split `fungible` / `nft` / `lp` / `host_fn` — each comes off a distinct parse path and one can break while the others keep working. `host_fn` is the table that once grew to 1 776 MB; its write rate is the number an operator most needs to watch. |
| `rpc_errors_total` | counter | `network`, `outcome` | Failed RPC attempts. `retry` counts attempts `withRetry` absorbed, `exhausted` counts calls that gave up — a degrading endpoint shows up in `retry` long before it fails a call. |
| `events_skipped_total` | counter | `network`, `reason` | Events dropped during ingest. `unrecognised` is non-token events (normal background noise); `malformed` is a fungible token event whose structure was invalid; `nft_parse` is an NFT event `parseNftTransferEvent` returned null for; `host_fn` is a host-function log event that threw during parse. All carry `network` so a rising count can be pinned to a chain in a process running multiple networks. |
| `webhook_amount_skipped_total` | counter | `reason` | Webhook `amountNGN` values discarded. `implausible` is a number outside the accepted band; `unparseable` is neither a number nor a plain decimal string. The event's status is still applied, so this counts lost amounts, not lost events. Any sustained rate means the provider's amount format or scale has changed. |
| `last_indexed_ledger` | gauge | `network` | Highest committed ledger. Against the chain tip, this is lag. |
| `chain_tip_ledger` | gauge | `network` | Latest chain tip observed. Compared with `last_indexed_ledger`, it measures indexer lag. |
| `db_query_duration_seconds` | histogram | `operation` | Duration of instrumented DB operations, failures included. |
| `http_requests_total` | counter | `method`, `route`, `status` | HTTP requests served. `route` is the full Express route *pattern* (e.g. `/search`, `/offramp/rate`, `/accounts/:address/transfers`), never the raw URL, so addresses and dynamic parameters never become label values; an unmatched request reports `route="unknown"`. |
| `http_request_duration_seconds` | histogram | `method`, `route` | HTTP latency, 5 ms to 40 s. Labeled by method and full route pattern. No `status` label — the split is rarely worth the extra series. |
| `provider_request_duration_seconds` | histogram | `provider`, `operation`, `outcome` | Time inside a payment-provider call (Linq), separately from the request. Same unit and buckets as the HTTP histogram: `http_request_duration_seconds - provider_request_duration_seconds` is wraith's own time. `operation` is a fixed list (`offramp_order`, `bill_pay`, …), never a URL. |
| `xlm_price_fetches_total` | counter | `outcome` | XLM price fetches from Horizon. Every XLM quote and order depends on this call, and it does not go through the provider client, so the provider metrics never saw it fail. `outcome` is one of `success`, `http_error`, `timeout`, `unreachable`, `bad_book` (empty/crossed/non-numeric book, or a non-JSON answer), `out_of_band` (a mid outside the sanity band) — never a URL, never a price. Counted once per fetch, not per caller: concurrent callers share one in-flight fetch and a cached price is not a fetch. Each failure also writes one structured `xlm_price.fetch_failed` log line naming the outcome. |
| `xlm_price_fetch_duration_seconds` | histogram | `outcome` | Time spent fetching the XLM price, failures included. Same buckets as the HTTP/provider histograms, so a Horizon that is getting slow is visible before it starts hitting the 8 s fetch timeout. |
| `wraith_ws_slow_subscribers_total` | counter | `reason` | Plain-WebSocket subscribers closed with code `1013` for not reading fast enough. `reason` is a fixed vocabulary (currently `buffer_exceeded`), never a subscriber address. Any increase means some client missed live transfers and must reconnect and re-read history. |

Standard `process_*` and `nodejs_*` metrics are exported alongside these.

The endpoint reads in-process counters only — no DB, no RPC — so it keeps
answering while the subsystems it reports on are down, and it is exempt from the
API rate limit so scrapes do not go dark under load.

***

### `GET /readyz`

Readiness probe. `checks` and `as_of_ledger` describe the selected network;
`networks` carries the same checks for every enabled network.

```json
{
  "ok": true,
  "status": "healthy",
  "network": "testnet",
  "checks": { "db": true, "rpc": true, "indexerCaughtUp": true },
  "networks": {
    "testnet": {
      "checks": { "db": true, "rpc": true, "indexerCaughtUp": true },
      "lastIndexedLedger": 5842100,
      "latestLedger": 5842102,
      "lagLedgers": 2
    },
    "mainnet": {
      "checks": { "db": true, "rpc": false, "indexerCaughtUp": false },
      "lastIndexedLedger": 51234000,
      "latestLedger": null,
      "lagLedgers": null
    }
  }
}
```

The database is checked once rather than per network — a dead database is not a
per-chain condition — and a `503 down` verdict still reports every network.

***

### `GET /transfers/incoming/:address`

All token transfers **received** by an address.

| Param          | Type   | Description |
| -------------- | ------ | ----------- |
| `network`      | string | `testnet` or `mainnet` (see above) |
| `contractId`   | string | Filter to a specific token contract (`C...`) |
| `token`        | string | Filter to a specific token contract (`C...`); the same filter as `contractId`, and it wins if both are sent |
| `fromLedger`   | int    | Inclusive lower ledger bound |
| `toLedger`     | int    | Inclusive upper ledger bound |
| `fromDate`     | string | ISO 8601 inclusive lower bound on `ledgerClosedAt` |
| `toDate`       | string | ISO 8601 inclusive upper bound on `ledgerClosedAt` |
| `eventType`    | string | Comma-separated event types: `transfer`, `mint`, `burn`, `clawback` |
| `limit`        | int    | Page size (1–200, default 50) |
| `offset`       | int    | Pagination offset (default 0) |
| `cursor`       | string | Opaque pagination cursor; continue from `nextCursor` |
| `includeTotal` | bool   | Also return an exact `total`. Runs a COUNT over every match, so it is markedly slower; omit it and use `hasMore` / `nextCursor` |
| `$filter`      | string | OData filter expression |
| `$select`      | string | Comma-separated field list to return |

The same parameters apply to `GET /transfers/outgoing/:address` and the combined
`GET /transfers/address/:address` route, which adds a per-row `direction`.

```bash
# All incoming transfers for an address
curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"

# Filter to a specific token, last 1000 ledgers
curl "http://localhost:3000/transfers/incoming/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF?contractId=CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM&fromLedger=2000&limit=20"
```

***

### `GET /transfers/outgoing/:address`

All token transfers **sent** by an address. Same query params as `/incoming`.

```bash
curl "http://localhost:3000/transfers/outgoing/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
```

***

### `GET /transfers/tx/:txHash`

All token events emitted within a transaction.

```bash
curl "http://localhost:3000/transfers/tx/e6a506f95d3cd66a8ab3c0fbb9b47ab4a5d4ed35fb401c202a18a8c3d3231faa"
```

***

### `GET /transfers/address/:address/export.csv`

Downloads every transfer matching the filters as a CSV attachment. The same
filters as the JSON transfer routes apply, minus pagination and OData —
`limit`, `offset`, `cursor`, `$filter` and `$select` have no meaning in a
streamed download. The handler caps the export at 10,000 rows.

| Param        | Type   | Description |
| ------------ | ------ | ----------- |
| `network`    | string | `testnet` or `mainnet` (see above) |
| `contractId` | string | Filter to a specific token contract (`C...`) |
| `token`      | string | Filter to a specific token contract (`C...`); same filter as `contractId` and wins if both are sent |
| `fromLedger` | int    | Inclusive lower ledger bound |
| `toLedger`   | int    | Inclusive upper ledger bound |
| `fromDate`   | string | ISO 8601 inclusive lower bound on `ledgerClosedAt` |
| `toDate`     | string | ISO 8601 inclusive upper bound on `ledgerClosedAt` |
| `eventType`  | string | Comma-separated event types: `transfer`, `mint`, `burn`, `clawback` |

```bash
curl -OJ "http://localhost:3000/transfers/address/<G-address>/export.csv?fromLedger=5840000&eventType=transfer,mint"
```

Columns: `id`, `contractId`, `eventType`, `fromAddress`, `toAddress`, `amount`,
`displayAmount`, `ledger`, `ledgerClosedAt`, `txHash`, `eventId`, `isSac`,
`createdAt`.

***

### `GET /summary/:address` · `GET /accounts/:address/summary`

Aggregate token totals for one address, grouped by token contract. Both routes
take the same path and query parameters. `/summary/:address` answers from
indexed transfers and returns a `tokens` list; `/accounts/:address/summary`
reads the materialized account-summary table and returns an `assets` list with
the same totals plus `net` and `lastActivityAt`.

| Param        | Type   | Description |
| ------------ | ------ | ----------- |
| `network`    | string | `testnet` or `mainnet` (see above) |
| `contractId` | string | Filter to a specific token contract (`C...`) |
| `fromDate`   | string | ISO 8601 inclusive lower bound on `ledgerClosedAt` |
| `toDate`     | string | ISO 8601 inclusive upper bound on `ledgerClosedAt` |

```bash
curl "http://localhost:3000/accounts/<G-address>/summary?contractId=<C-address>"
```

```json
{
  "address": "<G-address>",
  "assets": [
    {
      "contractId": "<C-address>",
      "totalSent": "10000000000",
      "totalReceived": "50000000000",
      "net": "40000000000",
      "displayTotalSent": "1000.0000000",
      "displayTotalReceived": "5000.0000000",
      "displayNet": "4000.0000000",
      "txCount": 42,
      "lastActivityAt": "2025-01-01T12:00:00.000Z"
    }
  ]
}
```

***

### `GET /accounts/:address/balance`

Per-token balance for an address, **derived by summing indexed transfers**, not
read from chain. The response says so in `derivedFromLedger` and `note`:
history before the indexer's start ledger is missing, and an address that was
net-negative over the indexed window can read negative.

| Param     | Type   | Description |
| --------- | ------ | ----------- |
| `network` | string | `testnet` or `mainnet` (see above) |

```bash
curl "http://localhost:3000/accounts/<G-address>/balance?network=mainnet"
```

```json
{
  "address": "<G-address>",
  "network": "mainnet",
  "balances": [
    { "contractId": "<C-address>", "balance": "50000000000", "displayBalance": "5000.0000000" }
  ],
  "derivedFromLedger": true,
  "note": "Derived by summing indexed transfers, not read from chain. Excludes any history before the indexer's start ledger."
}
```

Under JSON:API this route is a collection of `account-balance` resources, one
per token with the `contractId` as the resource `id`; `address`, `network`,
`derivedFromLedger`, and `note` move to `meta`.

***

### `GET /accounts/:address/transfers`

All token transfers sent or received by an address. Accepts exactly the same
query parameters as the transfer routes above, including the OData `$filter` /
`$select` pair and cursor pagination. Returns the same page envelope —
`{ hasMore, nextCursor?, limit, offset, total?, transfers }` — and each row
carries a `direction` of `incoming` or `outgoing`.

```bash
curl "http://localhost:3000/accounts/<G-address>/transfers?token=<C-address>&limit=20&includeTotal=true"
```

***

### `GET /search`

Prefix search across indexed accounts, token assets and contracts. The query is
trimmed and upper-cased, then matched against the same btree indexes the list
routes use; at most 10 hits are returned, accounts first, then assets, then
contracts, de-duplicated by value. Cached in Redis when the deployment has it.

| Param     | Type   | Description |
| --------- | ------ | ----------- |
| `network` | string | `testnet` or `mainnet` (see above) |
| `q`       | string | Required. 1–80 characters; trimmed before matching |

```bash
curl "http://localhost:3000/search?q=<G-address-prefix>"
```

```json
{
  "query": "<G-address-prefix>",
  "count": 1,
  "results": [
    { "type": "account", "value": "<G-address>", "lastActivityAt": "2025-01-01T00:00:00.000Z" }
  ]
}
```

***

### `GET /assets/popular`

Tokens ranked by transfer count or volume over a rolling window.

| Param     | Type   | Description |
| --------- | ------ | ----------- |
| `network` | string | `testnet` or `mainnet` (see above) |
| `window`  | string | `1h`, `24h` or `7d` (default `24h`) |
| `by`      | string | `transfers` or `volume` (default `transfers`) |
| `limit`   | int    | Page size, 1–100 (default 20) |
| `offset`  | int    | Pagination offset (default 0) |

```bash
curl "http://localhost:3000/assets/popular?window=7d&by=volume&limit=10"
```

```json
{
  "window": "7d",
  "by": "volume",
  "limit": 10,
  "offset": 0,
  "total": 1,
  "assets": [
    { "contractId": "<C-address>", "transferCount": 42, "volume": "10000000000", "displayVolume": "1000.0000000" }
  ]
}
```

***

### `GET /nfts/transfers`

CAP-46 NFT transfer events. `includeTotal` behaves as it does on the fungible
transfer routes: it is off by default and costs a full COUNT when asked for.

| Param          | Type   | Description |
| -------------- | ------ | ----------- |
| `network`      | string | `testnet` or `mainnet` (see above) |
| `contract`     | string | Filter to a specific NFT contract (`C...`) |
| `token_id`     | string | Filter to a specific token identifier |
| `address`      | string | Filter to transfers where the sender or recipient is this address |
| `fromLedger`   | int    | Inclusive lower ledger bound |
| `toLedger`     | int    | Inclusive upper ledger bound |
| `limit`        | int    | Page size, 1–200 (default 50) |
| `offset`       | int    | Pagination offset (default 0) |
| `cursor`       | string | Opaque pagination cursor; continue from `nextCursor` |
| `includeTotal` | bool   | Also return an exact `total` (runs a COUNT) |
| `$filter`      | string | OData filter expression |
| `$select`      | string | Comma-separated field list to return |

```bash
curl "http://localhost:3000/nfts/transfers?contract=<C-address>&limit=10"
```

```json
{
  "hasMore": false,
  "limit": 10,
  "offset": 0,
  "transfers": [
    {
      "id": 1,
      "contractId": "<C-address>",
      "tokenId": "<token-id>",
      "fromAddress": "<G-address>",
      "toAddress": "<G-address>",
      "ledger": 5842100,
      "ledgerClosedAt": "2025-01-01T00:00:00.000Z",
      "txHash": "<tx-hash>",
      "eventId": "5842100-1",
      "createdAt": "2025-01-01T00:00:01.000Z"
    }
  ]
}
```

***

### `GET /nfts/owners/:contract/:token_id`

The current owner of an NFT — the `toAddress` of its most recent indexed
transfer — plus any cached metadata for the token. Answers `404` when no
transfer for that contract and token has been indexed, so an ownerless token is
not mistaken for one whose owner is the zero address.

| Param      | Type   | Description |
| ---------- | ------ | ----------- |
| `contract` | path   | NFT contract address (`C...`) |
| `token_id` | path   | Token identifier |
| `network`  | string | `testnet` or `mainnet` (see above) |

```bash
curl "http://localhost:3000/nfts/owners/<C-address>/<token-id>"
```

```json
{
  "contract": "<C-address>",
  "token_id": "<token-id>",
  "owner": "<G-address>",
  "metadata": { "name": "Example NFT", "tokenUri": "https://example.com/metadata/1.json" }
}
```

***

### `GET /host-fn/:contractId`

Raw host-function invocation logs for a contract. Every contract event the
indexer sees is stored here, not only SEP-41 token events, so an arbitrary
contract's calls can be read without a custom decoder.

| Param          | Type   | Description |
| -------------- | ------ | ----------- |
| `contractId`   | path   | Contract address (`C...`) |
| `network`      | string | `testnet` or `mainnet` (see above) |
| `functionName` | string | Filter by function name, e.g. `swap` |
| `limit`        | int    | Page size, 1–200 (default 50) |
| `offset`       | int    | Pagination offset (default 0) |

```bash
curl "http://localhost:3000/host-fn/<C-address>?functionName=swap&limit=20"
```

```json
{
  "contractId": "<C-address>",
  "total": 1,
  "limit": 20,
  "offset": 0,
  "logs": [
    {
      "contractId": "<C-address>",
      "functionName": "swap",
      "args": { "amount_in": "1000000000" },
      "result": { "amount_out": "990000000" },
      "gasUsed": "120000",
      "ledger": 5842100,
      "ledgerClosedAt": "2025-01-01T00:00:00.000Z",
      "txHash": "<tx-hash>",
      "eventId": "5842100-1"
    }
  ]
}
```

***

### Webhook subscriptions

`POST /webhooks` creates a subscription, and anybody may call it. `secret` is
used to sign deliveries with HMAC-SHA256; the response explains the
`X-Wraith-Signature` format, and no route ever returns the secret.

The other routes need the secret the subscription was created with, as
`Authorization: Bearer <secret>`:

- `GET /webhooks` lists the subscriptions created with that secret. With the
  operator token (`OPS_TOKEN`) it lists all of them.
- `DELETE /webhooks/:id` removes one and cascades its delivery history.
- `GET /webhooks/:id/deliveries` reads the delivery log.

| Status | Code | Meaning |
| ------ | ---- | ------- |
| `401`  | `unauthorized` | No secret was sent. On `GET /webhooks` also: no subscription was created with it, for example because you deleted your last one. |
| `404`  | `not_found` | Unknown id, or the secret is not the one of this subscription. The two answers are the same. |
| `429`  | `veil_rate_limited` | Too many `401` and `404` answers from this IP: 10 per 15 minutes by default. After that all three routes refuse it, the right secret included, until the window ends. |

Requests with the right secret do not count, however many you send at once. Do
not repeat a request after a `401` or a `404`: the answer stays the same, and
each one counts.

Choose a long random secret, for example with `openssl rand -hex 32`, use a
different one for each application, and keep it: a lost secret cannot be read
back. It has to fit in a request header, so stay well under 8 KB and use no line
breaks. White space at its start and end is ignored, so a secret of white space
only signs deliveries but opens none of the other routes. Text outside ASCII is
sent as UTF-8.

**`POST /webhooks` body**

| Field    | Type   | Description |
| -------- | ------ | ----------- |
| `url`    | string | Receiver URL; must start with `http://` or `https://` |
| `secret` | string | Shared secret for the HMAC-SHA256 signature, and the proof the other routes ask for. At least one character |
| `filter` | object | Optional: `contract`, `from`, `to`, `min_amount` |
| `active` | bool   | Optional; defaults to `true` |

**`GET /webhooks/:id/deliveries` query**

| Param    | Type   | Description |
| -------- | ------ | ----------- |
| `status` | string | `pending`, `success` or `failed` |
| `limit`  | int    | Page size, 1–200 (default 50) |
| `offset` | int    | Pagination offset (default 0) |

```bash
# create
curl -X POST http://localhost:3000/webhooks \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/hook","secret":"<webhook-secret>","filter":{"contract":"<C-address>"}}'

# list your own, read the delivery log, and delete
curl -H "Authorization: Bearer <webhook-secret>" http://localhost:3000/webhooks
curl -H "Authorization: Bearer <webhook-secret>" \
  "http://localhost:3000/webhooks/<webhook-id>/deliveries?status=failed&limit=20"
curl -X DELETE -H "Authorization: Bearer <webhook-secret>" \
  http://localhost:3000/webhooks/<webhook-id>
```

```json
{
  "total": 1,
  "limit": 20,
  "offset": 0,
  "deliveries": [
    {
      "id": 1,
      "eventId": "5842100-1",
      "status": "failed",
      "attempts": 3,
      "lastStatusCode": 500,
      "lastError": "receiver returned 500",
      "nextRetryAt": null,
      "deliveredAt": null,
      "createdAt": "2025-01-01T00:00:00.000Z"
    }
  ]
}
```

***

### Naira rail lookups

Both routes require the deployment's provider key and are mainnet only. They
read; neither creates an order.

`GET /ngn/customers/status` answers whether a customer reference is verified.
It takes `customerRef` (required) and is rate-limited, because an unthrottled
answer would be an oracle for whether a reference exists. The response carries
`customerRef`, `verified`, and `status` when the provider supplies one.

```bash
curl "http://localhost:3000/ngn/customers/status?customerRef=<customer-ref>"
```

`GET /ngn/bills/data-bundles` returns the read-only data-bundle catalogue,
optionally filtered by `provider`. It is cached for five minutes.

| Param      | Type   | Description |
| ---------- | ------ | ----------- |
| `provider` | string | Optional; e.g. `MTN`, `AIRTEL`, `GLO` |

```bash
curl "http://localhost:3000/ngn/bills/data-bundles?provider=MTN"
```

```json
{
  "bundles": [
    { "provider": "MTN", "code": "mtn-1gb-30d", "label": "1 GB / 30 days", "megabytes": 1024, "validityDays": 30, "amountNgn": 500 }
  ]
}
```

`GET /ngn/availability` answers `{ "available": true }` when the naira rails are
configured on this deployment and the request is for mainnet. It makes no
provider call. Otherwise it answers `503` (`not_configured`) or `400`
(`mainnet_only`).

The money-moving naira routes are documented in the OpenAPI spec, with
request, response and error shapes; `docs/ngn-rails.md` is the prose version.
All are mainnet only and answer failures as `{ error, code }`:

| Route | Purpose |
| ----- | ------- |
| `POST /ngn/customers` | Provision a customer once per person; safe to repeat |
| `POST /ngn/customers/kyc` | Verify a customer by NIN (never stored, logged or returned) |
| `GET /ngn/onramp/rate?coin=xlm` | Current naira rate per unit of `coin` (`xlm` or `usdc`) |
| `POST /ngn/onramp/orders` | Create an order; returns the bank account to pay into |
| `GET /ngn/onramp/orders/:orderId?customerRef=<customer-ref>` | Onramp order status; both identifiers required |
| `POST /ngn/bills` | Create a bill order; returns the deposit address to pay |
| `GET /ngn/bills/:orderId?customerRef=<customer-ref>` | Bill order status; both identifiers required |

A status answer marked `stale: true` is our last recorded status while the
provider is unreachable, not a live one, and omits the fields only the
provider holds (bank details on an onramp, the deposit `wallet` on a bill).

> The fee routes (`GET /fees`) are deliberately not described in this section;
> issue #417 covers their documentation.

***

### Changing the OpenAPI spec

`openapi.json` is generated — edit `src/openapi/build.ts` and `schemas.ts`, then:

```bash
npm run docs:openapi                                  # regenerate the spec
cd clients/react-query && npm install && npm run generate   # regenerate the client types
```

Both outputs are committed, and both are checked in CI:
`src/__tests__/openapiCoverage.test.ts` fails when the spec does not match the
generator or when a registered route is undocumented, and
`.github/workflows/react-query-sdk.yml` runs `git diff --exit-code` on
`clients/react-query/src/schema.d.ts` whenever `openapi.json` changes. Nothing
near `src/openapi/` mentions that second coupling, which is exactly how it gets
missed.

Internal routes carry `x-internal: true`, never `deprecated` — `deprecated`
tells generators and readers the endpoint is being withdrawn, and the client
would emit `@deprecated` on endpoints the wallet calls today.

***

### `GET /tokens`

All tokens the indexer has encountered and cached, on the selected network.
Accepts the same `?network=` / `X-Network` selector as every read route.

```bash
curl "http://localhost:3000/tokens?network=mainnet"
```

```json
{
  "ok": true,
  "network": "mainnet",
  "tokens": [
    {
      "network": "mainnet",
      "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      "symbol": "USDC",
      "name": "USD Coin",
      "decimals": 7
    }
  ]
}
```

***

### `GET /transfers.csv` · `GET /transfers.parquet`

Export the matching transfer set as a CSV or Apache Parquet download — no
pagination, but **capped**: see the row-cap note above for `maxRows`,
`X-Truncated` and `X-Row-Limit`. Accepts the same filters as the JSON transfer
routes (`network`, `address`, `contractId`, `token`, `fromLedger`, `toLedger`,
`fromDate`, `toDate`, `eventType`) minus the pagination fields; narrow large
exports with the ledger or date bounds.

```bash
# Everything for one address on mainnet
curl -OJ "http://localhost:3000/transfers.csv?address=GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF&network=mainnet"

# A ledger window across all addresses, as Parquet
curl -OJ "http://localhost:3000/transfers.parquet?fromLedger=5840000&toLedger=5850000"
```

***

### `GET /candles/:bucket/:contractId`

Returns OHLC candles from the existing `ohlc` aggregate tables. `bucket` is
`1m`, `1h`, or `1d`; `contractId` is a 56-character Stellar contract address.
Pagination uses `limit` (1–1000, default 100) and `offset` (non-negative, default 0).
Refreshes are owned by the worker; there is no public refresh endpoint.

The database must already contain working `ohlc.candles_*` tables and
`ohlc.refresh_candles_*()` functions. They are not installed by Prisma's current
startup path; the legacy `sql/001_ohlc_aggregates.sql` requires separate repair
and deployment. These legacy aggregates do not separate networks, so they
must not be used with a database containing transfers from multiple networks.

The read route and scheduled refresh share one opt-in: set
`OHLC_REFRESH_INTERVAL_MS=60000` to enable both after those database prerequisites
are met. Unset, invalid, or `0` disables both; `SKIP_INDEXER=true` also disables
both. They require exactly one enabled network matching `STELLAR_NETWORK`
(default `testnet`); multi-network configurations leave the route unmounted.
The worker stops scheduling on shutdown and skips ticks while an earlier
refresh is still running.

Run `npm run docs:openapi` with the same environment as the deployment. Without
the opt-in, the generated specification omits the candles route. For an enabled
single-network deployment, generate it with `OHLC_REFRESH_INTERVAL_MS=60000 npm
run docs:openapi` (and the deployment's network settings).

***

## Environment Variables

| Variable                   | Default       | Description                                                                                   |
| -------------------------- | ------------- | --------------------------------------------------------------------------------------------- |
| `DATABASE_URL`             | —             | Postgres connection string (required)                                                         |
| `DIRECT_DATABASE_URL`      | —             | Direct (non-pooled) Postgres URL — required for Prisma migrations on Supabase                 |
| `DATABASE_REPLICAS`        | *(empty)*     | Optional comma-separated Postgres URLs for read replicas.                                     |
| `STELLAR_NETWORK`          | —             | `testnet` or `mainnet`. Default single-network mode.                                          |
| `SOROBAN_RPC_URL_TESTNET`  | `https://soroban-testnet.stellar.org` | Explicit Soroban RPC endpoint for testnet. |
| `SOROBAN_RPC_URL_MAINNET`  | —             | Explicit Soroban RPC endpoint for mainnet. Required to index mainnet in multi-network setups. |
| `SOROBAN_RPC_URL`          | *(see below)* | Legacy Soroban RPC endpoint. Scoped to the configured `STELLAR_NETWORK`. Required when `STELLAR_NETWORK=mainnet` if `SOROBAN_RPC_URL_MAINNET` is unset. |
| `STELLAR_RPC_URL`          | —             | Backward-compat alias for `SOROBAN_RPC_URL`. Used when `SOROBAN_RPC_URL` is unset.            |
| `HORIZON_URL`              | —             | Optional Horizon endpoint for the fallback source (see `HORIZON_EVENTS_FALLBACK`).             |
| `HORIZON_EVENTS_FALLBACK`  | `false`       | Set to `true` to opt into the Horizon events fallback when RPC is unhealthy. A Horizon URL alone (e.g. `HORIZON_URL_MAINNET` for price lookup) does not enable it. |
| `HORIZON_EVENTS_PATH`       | `/events`     | Horizon contract-events path used by the fallback source.                                      |
| `START_LEDGER`             | *(tip)*       | Ledger to start indexing from. Leave blank to resume from DB state or start near the tip.     |
| `POLL_INTERVAL_MS`         | `6000`        | Polling interval in ms (\~1 ledger ≈ 6 s)                                                     |
| `OHLC_REFRESH_INTERVAL_MS` | disabled | Enables the candles read route and worker with a positive integer interval in ms (max 2147483647). Requires working single-network OHLC aggregates. Invalid, unset, `0`, or `SKIP_INDEXER=true` disables both. |
| `SAC_CONTRACT_IDS`         | testnet: the native XLM contract; mainnet: *(none)* | Comma-separated token (Stellar Asset Contract) IDs to watch. Read in this order, and the first one that is not empty wins: `SAC_CONTRACT_IDS_TESTNET` / `SAC_CONTRACT_IDS_MAINNET` (for that network only), then `SAC_CONTRACT_IDS`, then `CONTRACT_IDS` (the old alias, still read). When all of them are empty, testnet watches its native XLM contract, `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, and mainnet watches no token contract. Empty never means "every contract": a network with no contract to watch at all (no SAC, NFT, LP pool or stealth announcer ID) is not started, and `/status` says why. To index XLM on mainnet, name `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA` in `SAC_CONTRACT_IDS_MAINNET`; it emits about 720,000 events an hour, see [docs/DEPLOY_MAINNET.md](docs/DEPLOY_MAINNET.md#4-environment-variables-matrix) for the reason it is not a default. |
| `NFT_CONTRACT_IDS`         | *(empty)*     | Comma-separated NFT contract IDs to watch. Read in this order, and the first one that is not empty wins: `NFT_CONTRACT_IDS_TESTNET` / `NFT_CONTRACT_IDS_MAINNET` (for that network only), then `NFT_CONTRACT_IDS`. There is no default on either network: when all are empty, no NFT contract is added to the watch list. |
| `LP_POOL_CONTRACT_IDS`     | *(empty)*     | Comma-separated liquidity-pool contract IDs to watch and treat as pools from startup (`LP_POOL_CONTRACT_IDS_TESTNET` / `LP_POOL_CONTRACT_IDS_MAINNET` override per network; empty falls through). |
| `EVENTS_BATCH_SIZE`        | `10000`       | Max events per RPC call (Stellar RPC hard-cap is 10 000)                                      |
| `RETENTION_DAYS`           | `30`          | Delete indexed rows older than N days (keeps DB within free-tier limits). A value that is not a positive whole number falls back to `30` with a warning. |
| `PRUNE_INTERVAL_MS`        | `3600000`     | How often the retention prune job runs. It prunes every enabled network whether or not its indexer loop started, including under `SKIP_INDEXER=true`, in batches of 5,000 rows. A bad value falls back to the default; it cannot switch pruning off. |
| `BACKFILL_BATCH_SIZE`      | `5000`        | Rows per keyset page when running `npm run backfill:summaries`                                |
| `NETWORKS`                 | *(`STELLAR_NETWORK`)* | Comma-separated networks to index in one process, e.g. `testnet,mainnet`. Also the set the API's `?network=` selector accepts. |
| `PORT`                     | `3000`        | REST API port                                                                                 |
| `CORS_ALLOWED_ORIGINS`    | *(empty)*     | Comma-separated origins allowed to call the restricted surfaces (offramp orders, naira rails, webhook subscriptions, `/metrics`, and any unclassified write). Empty = no browser origin may call them; requests with no `Origin` header are always served. See [CORS](#cors). |
| `RATE_LIMIT_MAX`           | `60`          | Requests one IP may make in a window, `0` to `1000000`; `0` refuses every request. An empty or wrong value gives the default, with a warning that names the setting. The other rate limits in `.env.example` behave the same way. |
| `RATE_LIMIT_WINDOW_MS`     | `60000`       | Length of that window, `1000` to `86400000` ms.                                               |
| `WEBHOOK_LOOKUP_MAX_FAILURES` | `10`       | Webhook requests without the right secret one IP may make in a window. See [Webhook subscriptions](#webhook-subscriptions). |
| `WEBHOOK_LOOKUP_WINDOW_MS` | `900000`      | Length of that window, `1000` to `86400000` ms.                                               |
| `EXPORT_MAX_ROWS`          | `50000`       | Default row cap for `/transfers.csv` and `/transfers.parquet`. Clamped to 500 000; a caller may ask for less with `?maxRows=`. |

### RPC URL Resolution

Wraith resolves the RPC endpoint per network:

1. `SOROBAN_RPC_URL_<NETWORK>` (or `STELLAR_RPC_URL_<NETWORK>`) — explicit per-network variable (`SOROBAN_RPC_URL_TESTNET`, `SOROBAN_RPC_URL_MAINNET`). Always wins for that network.
2. `SOROBAN_RPC_URL` / `STELLAR_RPC_URL` — legacy variable; honoured **only for the configured network** (`STELLAR_NETWORK`), preventing accidental cross-network configuration.
3. `testnet` default → `https://soroban-testnet.stellar.org` (free public endpoint).
4. `mainnet` default → **error**: requires explicit `SOROBAN_RPC_URL_MAINNET` (or `SOROBAN_RPC_URL` with `STELLAR_NETWORK=mainnet`). There is no free public mainnet Soroban RPC.
5. If `startAllIndexers` encounters an unconfigured RPC for an enabled network (e.g. mainnet missing `SOROBAN_RPC_URL_MAINNET`), that network loop is marked not started, `/status` reports `running: false` with the exact error, and read endpoints for that network serve existing indexed data with explicit staleness markers (`stale: true`, `indexer_running: false`, `X-Data-Stale: true`).

### Indexer Source Fallback

With `HORIZON_EVENTS_FALLBACK=true` and a Horizon URL configured (`HORIZON_URL_<NETWORK>` or `HORIZON_URL`), the indexer reads from RPC and switches to Horizon after three failed calls of the same kind in a row. After a cool-down of 60 seconds it tries RPC again and goes back when it answers. The gauge `indexer_active_source{network, source}` shows which one is in use. A Horizon URL on its own does not enable the fallback: `HORIZON_URL_MAINNET` is also the price-lookup endpoint, so setting it for prices must not silently add a second indexing source.

### Liquidity pools

To index a liquidity pool, list its contract ID in `LP_POOL_CONTRACT_IDS` (or `LP_POOL_CONTRACT_IDS_TESTNET` / `LP_POOL_CONTRACT_IDS_MAINNET` for per-network configuration — the per-network variable wins when non-empty and an empty per-network variable falls through to `LP_POOL_CONTRACT_IDS`). Putting a pool in `LP_POOL_CONTRACT_IDS` both adds it to the RPC watch list so its events are fetched and marks it as a known pool from startup, which is required for pools that only emit bare SEP-41 `mint`/`burn` share events. Contracts that emit explicit `deposit`/`withdraw` events also register themselves in the durable `KnownLpPool` table when observed (still requiring them to be in the RPC watch list), so pool recognition survives `RETENTION_DAYS` pruning and restarts. A pool's own share `mint` and `burn` events are also stored as ordinary token transfers (`TokenTransfer`).

**Cost on mainnet.** There is no cap on how many pools are listed or on how fast one emits: every event from a listed pool is fetched and written as a row. A single busy mainnet contract can fill the database, so add mainnet pools one at a time and watch the database after each. A value that is not a valid contract address is ignored with a warning in the log.

### Mainnet RPC Providers

| Provider           | URL pattern                                               |
| ------------------ | --------------------------------------------------------- |
| Validation Cloud   | `https://mainnet.stellar.validationcloud.io/v1/<API_KEY>` |
| Ankr               | `https://rpc.ankr.com/stellar_soroban/<API_KEY>`          |
| Testnet (public)   | `https://soroban-testnet.stellar.org`                     |
| Futurenet (public) | `https://rpc-futurenet.stellar.org`                       |

> **Important:** Stellar RPC retains \~7 days of event history. For longer historical coverage, use [Galexie](https://developers.stellar.org/docs/data/indexers) + the [Token Transfer Processor](https://developers.stellar.org/docs/data/indexers/build-your-own/processors/token-transfer-processor).

### Database Read Replicas

Wraith supports distributing database read load across read replicas configured via `DATABASE_REPLICAS` (a comma-separated list of Postgres connection URLs).

#### What Replicas Are Used For
Replicas offload high-volume read traffic from the primary database for append-only, high-throughput indexed data where slight replication lag (eventual consistency) is acceptable:
- **Token Transfers** (`TokenTransfer`)
- **NFT Transfers** (`NftTransfer`)
- **Host Function Logs** (`HostFnLog`)
- **LP-Share Transfers** (`LpShareTransfer`)
- **Account Summaries** (`AccountSummary`)

#### What Replicas Are NEVER Used For
Any table requiring read-after-write consistency or transactional integrity **never** routes reads to a replica; these queries always execute directly on the primary:
- **Order Processing & Balances:** `OfframpOrder`, `NgnOrder`, `FeePolicy`, `FeeQuote`, `MoneyFailure` (ensures order creation, deduplication, and retry lookups immediately observe recent writes).
- **Indexer State & Cursors:** `IndexerState`, `IndexerCheckpoint`, `RetentionJobRun`, `ContractTombstone`, `BackfillCursor` (prevents indexer startup loops from re-processing finished ledgers due to stale cursor reads).
- **Metadata Caches:** `TokenMetadata`, `NftMetadata` (prevents redundant RPC fetches and cache thrashing following an initial cache miss write).
- **Webhooks:** `WebhookSubscription`, `WebhookDelivery`.
- **Discord Authentication & Proofs:** `DiscordMember`, `DiscordLinkCode`, `DiscordGithubRequest`.
- **Raw SQL Queries (`$queryRaw`, `$executeRaw`) & Interactive Transactions (`$transaction`):** Always bypass replicas and execute on the primary.

#### Forcing the Primary for a Read
Callers can force a read to execute on the primary database for a specific operation:
1. **Via `prisma.$primary`:** `await prisma.$primary.tokenTransfer.findMany(...)`
2. **Via `withPrimary`:** `await withPrimary(async () => prisma.tokenTransfer.findMany(...))`
3. **Via query args:** `await prisma.tokenTransfer.findMany({ where: { ... }, forcePrimary: true })`

#### Health Checks and Failover
- Replicas are probed every 10 seconds (or configured interval) using `SELECT 1`.
- When a read on a replica fails with a **connection or infrastructure error**, that replica is immediately marked unhealthy and skipped on subsequent queries without waiting for the health check timer. The query transparently falls back to the primary.
- Errors that are the **query's own fault** (e.g. invalid arguments, validation errors, schema constraint violations) do **not** trigger primary fallback and do not mark the replica unhealthy.

#### Metrics
Read routing and failovers are tracked in Prometheus metrics:
- `db_reads_total{target="primary|replica"}`: Read queries executed against the primary vs. replicas.
- `db_read_fallbacks_total`: Total number of queries that fell back from a replica to the primary after a connection error.

***

## JSON:API Content Negotiation

All `GET` endpoints support the JSON:API specification via content negotiation. Include an `Accept: application/vnd.api+json` header to receive responses in JSON:API format.

### JSON:API Response Structure

Responses are transformed to the JSON:API document structure:

- **Collection endpoints** return an array in the `data` member with pagination metadata in `meta`
- **Single resource endpoints** return a single resource object in `data`
- **Error responses** return an array in the `errors` member with `status`, `title`, and `detail` fields, plus the plain body's machine-readable `code` (for example `rate_out_of_date`) when it carries one
- **Dates** are serialized as ISO 8601 strings
- **BigInt values** are converted to strings

### Example: Transfers in JSON:API Format

```bash
# Request with JSON:API Accept header
curl -H "Accept: application/vnd.api+json" http://localhost:3000/transfers/address/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# Response
{
  "data": [
    {
      "id": "integration-001",
      "type": "transfer",
      "attributes": {
        "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
        "eventType": "transfer",
        "fromAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF",
        "toAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        "amount": "10000000",
        "ledger": 2001,
        "ledgerClosedAt": "2025-01-01T00:00:00.000Z",
        "txHash": "tx-incoming-a-1",
        "displayAmount": "1.0000000"
      }
    }
  ],
  "meta": {
    "total": 1,
    "limit": 50,
    "offset": 0
  }
}
```

### Example: Summary in JSON:API Format

```bash
curl -H "Accept: application/vnd.api+json" http://localhost:3000/summary/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

{
  "data": [
    {
      "id": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      "type": "token-summary",
      "attributes": {
        "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
        "totalReceived": "35000000",
        "totalSent": "5000000",
        "netFlow": "30000000",
        "txCount": 3
      }
    }
  ],
  "meta": {
    "address": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "window": { "fromDate": null, "toDate": null }
  }
}
```

### Supported Endpoints

| Endpoint | Resource Type |
|----------|---------------|
| `GET /transfers/address/:address` | `transfer` |
| `GET /transfers/incoming/:address` | `transfer` |
| `GET /transfers/outgoing/:address` | `transfer` |
| `GET /transfers/tx/:txHash` | `transfer` |
| `GET /summary/:address` | `token-summary` |
| `GET /accounts/:address/summary` | `account-summary` |
| `GET /accounts/:address/balance` | `account-balance` |
| `GET /accounts/:address/transfers` | `transfer` |
| `GET /assets/popular` | `popular-asset` |
| `GET /nfts/transfers` | `nft-transfer` |
| `GET /nfts/owners/:contract/:token_id` | `nft-owner` |
| `GET /status` | `status` |
| `GET /healthz` | `health` |
| `GET /readyz` | `readiness` |

The resource type comes from the route first and the body shape second, so
routes whose plain bodies share a shape still label their resources correctly:
`GET /accounts/:address/summary` answers an `assets` list like
`GET /assets/popular`, but its resources are `account-summary` (with `address`
in `meta`), not `popular-asset`. Likewise `GET /accounts/:address/balance` is
a collection of `account-balance` resources, one per token with the
`contractId` as the resource `id`, and `address`, `network`,
`derivedFromLedger`, and `note` in `meta`.

`GET /metrics` is not a JSON:API resource — it serves Prometheus text format.

The routes below are live but have no dedicated JSON:API resource type (the
transform falls back to `generic` for bodies that are JSON, and the download
routes do not go through it at all):

| Endpoint | Notes |
|----------|-------|
| `GET /stealth/announcements` | Stealth payment announcement feed filterable by ledger range and 1-byte view tag; see [docs/STEALTH_SCANNING.md](docs/STEALTH_SCANNING.md) |
| `GET /tokens` | Cached token metadata for the selected network |
| `GET /transfers.csv` | Full-set CSV export (no pagination) |
| `GET /transfers.parquet` | Full-set Parquet export (no pagination) |

Internal routes — not part of the public data API, and marked `x-internal: true`
with a rationale in `openapi.json`. They are deliberately **not** `deprecated`:
that flag tells generators and readers the endpoint is being withdrawn, and
these routes are live and called by the wallet today.

| Endpoint | Notes |
|----------|-------|
| `POST /webhooks/linq` | Signature-verified payout provider callback |
| `GET /offramp/availability` | Wallet-only cash-out availability gate (no provider call) |
| `GET /offramp/rate` | Wallet-only cash-out surface (server-side provider API) |
| `POST /offramp/verify-bank` | Wallet-only cash-out surface (server-side provider API) |
| `GET /offramp/trustline` | Wallet-only cash-out surface (server-side provider API) |
| `POST /offramp/orders` | Wallet-only cash-out surface (server-side provider API) |
| `GET /offramp/orders/:orderId` | Wallet-only cash-out surface (server-side provider API) |

***

## Event Types Indexed

| Type       | `fromAddress` | `toAddress` | Context                         |
| ---------- | ------------- | ----------- | ------------------------------- |
| `transfer` | ✅ sender      | ✅ recipient | Standard SEP-41 token transfer  |
| `mint`     | null          | ✅ recipient | New tokens minted to an address |
| `burn`     | ✅ holder      | null        | Tokens burned from an address   |
| `clawback` | ✅ holder      | null        | Tokens clawed back by admin     |

***

## Why Horizon Doesn't Cover This

From the [CAP-67 discussion](https://github.com/stellar/stellar-protocol/discussions/1553), SDF's stated position:

> *"We've made that mistake before with Horizon, by solving all indexing problems at the Horizon layer which encouraged folks to build on Horizon rather than innovate on new and or better data sources."*

Wraith is the third-party solution that SDF's architecture intentionally encourages.

***

***

## Command-Line Interface (CLI)

Wraith includes a lightweight, powerful command-line interface in the [`cli`](cli/) folder. It allows developers to query transfer histories, get aggregate token summaries, and stream live Stellar Soroban events directly in their terminal without writing boilerplate.

It is not published to npm. Run it from a clone of this repository (Node.js 18 or newer):

```bash
cd cli
npm ci
npm link
wraith --help
```

`npm link` puts the `wraith` command on your path. To run it without linking, use `node bin/wraith.js` in place of `wraith`.

### Configuration
Set the target Wraith API server via `WRAITH_URL` or `--url` (there is no built-in default host; use `http://localhost:3000` for local development). You can also select a network with `WRAITH_NETWORK` or `--network <testnet|mainnet>`, and configure HTTP timeouts with `--timeout <ms>` (default `15000`). See [cli/README.md](cli/README.md) for full details.

```bash
export WRAITH_URL="http://localhost:3000"
export WRAITH_NETWORK="testnet"
```

### Commands & Examples

#### 1. Query transfers
Retrieve transfer histories (transfers, mints, burns, clawbacks) for any Stellar address:

```bash
# Get all transfers for a specific account (pretty ASCII table by default)
wraith transfers --account GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# Filter transfers to a specific token contract
wraith transfers --account GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --contract CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM

# Retrieve only incoming transfers with custom pagination and limit
wraith transfers --account GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --direction incoming --limit 10 --offset 0

# Emit parseable JSON for scripts or piping
wraith transfers --account GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --json
```

#### 2. Account summaries
Get a grouped summary of token balances, incoming/outgoing flows, and transaction counts:

```bash
# View aggregate token statistics for an address
wraith summary GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# Narrow down the summary to a specific timeframe
wraith summary GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --from-date 2025-01-01T00:00:00Z --to-date 2025-01-31T23:59:59Z

# Get raw JSON output
wraith summary GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --json
```

#### 3. Live watch (Streaming)
Establish a real-time WebSocket connection to stream new transfers as soon as they are indexed by the server:

```bash
# Stream all incoming/outgoing transfers for a specific address in real time
wraith watch GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# Stream live events filtered by a specific token contract
wraith watch GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --contract CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM

# Output live streams as a sequence of raw JSON lines (perfect for logging/scripting)
wraith watch GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --json
```

#### 4. Webhook Management
Manage real-time webhook subscriptions. The secret signs the deliveries, and
listing or deleting a subscription needs it again (`--secret <secret>` works too):

```bash
export WRAITH_WEBHOOK_SECRET="$(openssl rand -hex 32)"

# Register a new webhook url subscribing to specific events
wraith webhooks create https://your-app.com/webhook --events transfer,mint

# List the webhooks created with your secret
wraith webhooks list

# Delete a webhook registration
wraith webhooks delete <webhook-id>
```

***

## References

- [Stellar RPC](https://developers.stellar.org/network/soroban-rpc/methods/getEvents) [`getEvents`](https://developers.stellar.org/network/soroban-rpc/methods/getEvents)
- [CAP-67 Unified Token Events](https://github.com/stellar/stellar-protocol/discussions/1553)
- [SEP-41 Token Interface](https://stellar.org/protocol/sep-41)
- [Token Transfer Processor](https://developers.stellar.org/docs/data/indexers/build-your-own/processors/token-transfer-processor)
- [Galexie — Ledger Data Lake](https://developers.stellar.org/docs/data/indexers)

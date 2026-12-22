# Wraith CLI (`@veil/wraith-cli`)

Command-line client for querying token transfers, account summaries, live WebSocket streams, and webhooks from a Wraith server.

## Install

Run directly with `npx`:

```bash
npx @veil/wraith-cli --help
```

Or install from this repository for local development:

```bash
cd cli
npm ci
npm link
wraith --help
```

Requires Node.js >= 18.

## Settings

There is no built-in default host. You must configure the target Wraith API URL via `WRAITH_URL` or `--url` (for a local server, use `http://localhost:3000`).

| Flag | Environment variable | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `--url <url>` | `WRAITH_URL` | Yes | — | Base URL of the Wraith API server (e.g. `http://localhost:3000` or `https://wraith.example.com`) |
| `--network <testnet\|mainnet>` | `WRAITH_NETWORK` | No | Server default | Stellar network selector sent on HTTP requests (`?network=` and `X-Network`) and WebSocket streams (`?network=`) |
| `--timeout <ms>` | — | No | `15000` | HTTP request timeout in milliseconds |

Flags take precedence over environment variables.

```bash
export WRAITH_URL="http://localhost:3000"
export WRAITH_NETWORK="testnet"
```

## Commands

All examples below use made-up Stellar StrKey addresses. Pass `--json` on any command for machine-readable output with full, untruncated addresses, contract IDs, and transaction hashes.

### `transfers`

Query token transfers (`transfer`, `mint`, `burn`, `clawback`) for a Stellar account:

```bash
wraith --url http://localhost:3000 --network mainnet transfers \
  --account GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  --contract CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4 \
  --direction incoming \
  --limit 20
```

### `summary`

Fetch grouped token totals and transaction counts for an account:

```bash
wraith --url http://localhost:3000 --network testnet summary \
  GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  --from-date 2025-01-01T00:00:00Z \
  --to-date 2025-01-31T23:59:59Z
```

### `watch`

Stream live transfers for an address over WebSockets (automatically reconnects with exponential backoff if the connection drops; press Ctrl-C to stop):

```bash
wraith --url http://localhost:3000 --network mainnet watch \
  GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  --contract CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4
```

### `webhooks`

List, create, or delete webhook subscriptions:

```bash
wraith --url http://localhost:3000 webhooks list
wraith --url http://localhost:3000 webhooks create https://your-app.example.com/webhook --events transfer,mint
wraith --url http://localhost:3000 webhooks delete 1
```

## Testing

The CLI uses Node's built-in test runner (`node --test`), which supports native ES modules with zero extra dependencies:

```bash
cd cli
npm test
```

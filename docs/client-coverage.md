# Client coverage

Every route group the API serves, and whether each of the three clients
([Go](../clients/go), [react-query](../clients/react-query),
[Python](../clients/python)) can reach it.

Two kinds of gap live here and they are not the same thing, which is the whole
reason this file exists:

- **open** — the client should reach it and does not yet. The number is the
  issue that closes it; `open —` with no number means nobody has filed it, which
  is a decision waiting to be made rather than one that has been made.
- **deliberate** — the client will not reach it, with the reason stated.

`✅` the whole group · `◐` part of it, named in the gap · `—` none of it.

| Group | Routes | Go | react-query | Python | Gap |
| --- | --- | :-: | :-: | :-: | --- |
| Transfers | `/transfers/incoming`, `/outgoing`, `/address`, `/tx` | ✅ | ✅ | ✅ | |
| Accounts | `/accounts/{address}/summary`, `/transfers`, `/balance` | ✅ | ◐ | ◐ | open — `balance` missing from react-query and Python |
| Windowed summary | `/summary/{address}` | — | — | — | open — |
| Assets | `/assets/popular` | ✅ | ✅ | ✅ | |
| NFTs | `/nfts/transfers`, `/nfts/owners/{contract}/{token_id}` | ✅ | ◐ | ✅ | open — `owners` missing from react-query |
| Status | `/status` | ✅ | ✅ | ✅ | |
| Token directory | `/tokens` | ✅ | — | — | open — missing from react-query and Python |
| Host-fn logs | `/host-fn/{contractId}` | ✅ | ✅ | — | open — missing from Python |
| Webhooks | `GET`/`POST /webhooks`, `DELETE /webhooks/{id}`, `/webhooks/{id}/deliveries` | ◐ | ◐ | ✅ | open — Go and react-query are read-only; Python can subscribe, list deliveries and delete. All three can send the secret of a subscription |
| Search | `/search` | ✅ | ✅ | — | open — missing from Python |
| Candles | `/candles/{bucket}/{contractId}` | — | ✅ | — | open — missing from Go and Python |
| Fees | `/fees`, `/fees/report` | — | ◐ | — | open — `/fees` missing from Go and Python; deliberate — `/fees/report` is token-gated and for operators |
| Offramp | `/offramp/availability`, `/rate`, `/trustline`, `/verify-bank`, `POST /orders`, `GET /orders/{orderId}` | — | ✅ | — | open — missing from Go and Python |
| NGN rails | `/ngn/availability`, `/customers/status`, `POST /customers`, `POST /customers/kyc`, `/onramp/rate`, `POST /onramp/orders`, `/onramp/orders/{orderId}`, `/bills/data-bundles`, `POST /bills`, `/bills/{orderId}` | — | ◐ | — | open — react-query has `customers/status` and `bills/data-bundles` only; all of it missing from Go and Python |
| Exports | `/transfers.csv`, `/transfers.parquet`, `/transfers/address/{address}/export.csv` | — | — | — | deliberate — a byte stream is a different return shape from every typed page here, and a caller with a client wants the JSON page |
| Ops | `/ops/failures` | — | — | — | deliberate — gated by `OPS_TOKEN`, and a list of failed payouts is not something to hand a wallet SDK |
| Liveness, readiness, metrics | `/healthz`, `/readyz`, `/metrics` | — | — | — | deliberate — an orchestrator probe and a Prometheus scrape, not an application API |
| Bot and provider callbacks | `/discord/interactions`, `/discord/link`, `/webhooks/linq` | — | — | — | deliberate — Discord signs the first, the payout provider signs the last, and a browser opens the middle |
| GraphQL | `/graphql` | — | — | — | deliberate — a second protocol; these clients are REST |

## Cross-client gaps

Both are wider than any single row above, so they are recorded here rather than
repeated down the table:

- **Network.** The read routes take `network` (or the `X-Network` header).
  Go (#412) still has no way to pass it at all. Python takes `network` on
  `WraithClient` as a default and on each method as an override, sent as the
  query parameter (#411).
  react-query takes a `network` option on `createWraithClient` (sent as
  `X-Network`, overridable per hook via `query.network`) and includes the
  effective network in every cache key, so one `QueryClient` pointed at two
  chains keeps their entries apart (#413).
- **Writes.** Python can create and delete webhook subscriptions; Go and
  react-query can only list subscriptions and deliveries. Only react-query can
  place an offramp order and read it back with its token (#308); Go and Python
  cannot. No client can place an NGN onramp or bill order.

## Keeping this honest

Every row was read off the code, not off a client's README:

- Go: one package per group under `clients/go/`, so `grep '^func '`.
- react-query: `clients/react-query/src/hooks/`, each hook naming its endpoint.
- Python: the public methods of `WraithClient` in `clients/python/wraith/client.py`.

When a client gains or loses a group, change the row here **and** the client's
own README table in the same PR. If the two disagree, the README wins with the
reader, and that is how this file would rot.

Issue #310 — "Nothing notices when a client falls behind the API" — proposes
replacing the hand-keeping with a CI check that diffs each client's covered
routes against the spec, with today's gaps allow-listed. Until that lands, this
table is the only record of which gaps anybody decided on.

# @wraith/react-query

Typed [React Query](https://tanstack.com/query) hooks for the
[Wraith](https://github.com/Miracle656/wraith) Soroban token-transfer indexer.

The request/response types are **generated from `openapi.json`** with
[`openapi-typescript`](https://openapi-ts.dev/), and the network layer is
[`openapi-fetch`](https://openapi-ts.dev/openapi-fetch/) — so the hooks are
fully typed end to end with no hand-maintained models. Regenerate any time the
API changes (see [Regenerating](#regenerating)).

## Install

```bash
npm install @wraith/react-query @tanstack/react-query
```

`@tanstack/react-query` and `react` are peer dependencies.

## Usage

```tsx
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createWraithClient,
  WraithClientProvider,
  useIncomingTransfers,
  usePopularAssets,
} from "@wraith/react-query";

const queryClient = new QueryClient();
const wraith = createWraithClient({
  baseUrl: "https://wraith.example.com",
  network: "testnet", // optional default; see "Networks" below
});

function App({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <WraithClientProvider client={wraith}>{children}</WraithClientProvider>
    </QueryClientProvider>
  );
}

function Transfers({ address }: { address: string }) {
  const { data, isLoading, error } = useIncomingTransfers(address, { limit: 100 });
  if (isLoading) return <p>Loading…</p>;
  if (error) return <p>{error.message}</p>; // error is a typed WraithError
  return (
    <ul>
      {data?.transfers?.map((t) => (
        <li key={t.eventId}>
          {t.contractId} {t.displayAmount ?? t.amount}
        </li>
      ))}
    </ul>
  );
}
```

## Hooks

One hook per endpoint this client covers:

| Resource  | Hook                                                                            | Endpoint                          |
| --------- | ------------------------------------------------------------------------------ | --------------------------------- |
| Transfers | `useIncomingTransfers`                                                          | `GET /transfers/incoming/{address}` |
| Transfers | `useOutgoingTransfers`                                                          | `GET /transfers/outgoing/{address}` |
| Transfers | `useAddressTransfers`                                                           | `GET /transfers/address/{address}`  |
| Transfers | `useTransactionTransfers`                                                       | `GET /transfers/tx/{txHash}`        |
| Accounts  | `useAccountSummary`                                                             | `GET /accounts/{address}/summary`   |
| Accounts  | `useAccountTransfers`                                                           | `GET /accounts/{address}/transfers` |
| Assets    | `usePopularAssets`                                                              | `GET /assets/popular`               |
| NFTs      | `useNftTransfers`                                                               | `GET /nfts/transfers`               |
| Webhooks  | `useWebhooks`                                                                   | `GET /webhooks`                     |
| Webhooks  | `useWebhookDeliveries`                                                          | `GET /webhooks/{id}/deliveries`     |
| Host fns  | `useHostFunctionLogs`                                                           | `GET /host-fn/{contractId}`         |
| Status    | `useStatus`                                                                     | `GET /status`                       |
| Offramp   | `useOfframpAvailability`                                                        | `GET /offramp/availability`         |
| Offramp   | `useOfframpRate`                                                                | `GET /offramp/rate`                 |
| Offramp   | `useOfframpTrustline`                                                           | `GET /offramp/trustline`            |
| Offramp   | `useVerifyBank` (mutation)                                                      | `POST /offramp/verify-bank`         |
| Offramp   | `useCreateOfframpOrder` (mutation)                                              | `POST /offramp/orders`              |
| Offramp   | `useOfframpOrder`                                                               | `GET /offramp/orders/{orderId}`     |
| Fees      | `useFees`                                                                       | `GET /fees`                         |
| Search    | `useSearch`                                                                     | `GET /search`                       |
| Candles   | `useCandles`                                                                    | `GET /candles/{bucket}/{contractId}` |
| NGN       | `useNgnCustomerStatus`                                                          | `GET /ngn/customers/status`         |
| NGN       | `useNgnDataBundles`                                                             | `GET /ngn/bills/data-bundles`       |

Each hook takes its path params, an optional typed `query` object, and an
optional React Query `options` object (`useTransactionTransfers` and
`useWebhooks` have no query parameters, so they take `options` directly). The
two marked as mutations take only `options`, and get the request body through
`mutate` or `mutateAsync`.
Non-2xx responses reject with a `WraithError` (`.status`, `.body`). Use the
exported `queryKeys` factory to invalidate or prefetch:

```ts
queryClient.invalidateQueries({ queryKey: queryKeys.transfers.all });
```

## Networks

Pass `network: "testnet" | "mainnet"` to `createWraithClient` to set the
default network for every request. It is sent as the `X-Network` header and
included in every hook's cache key, so two clients pointed at different
networks under one `QueryClient` can never serve each other's cached data —
the same address on testnet and mainnet is two cache entries. A network set
by hand via `headers: { "X-Network": "mainnet" }` is picked up the same way;
the explicit `network` option wins if both are given.

The hooks for transfers, accounts, assets, NFTs, host functions, status and
search also accept a per-request `query.network`, which beats the client
default (matching the API, where the query parameter wins over the header)
and is what the cache key records:

```tsx
const wraith = createWraithClient({
  baseUrl: "https://wraith.example.com",
  network: "testnet",
});

// Reads mainnet for this call only, cached separately from testnet.
const { data } = useAccountSummary(address, { network: "mainnet" });
```

The other hooks (offramp, fees, candles, NGN, webhooks and
`useTransactionTransfers`) have no such parameter and always follow the
client's default. An offramp order can only be
read back on the network it was created on.

With no network configured anywhere, no selector is sent and the
deployment's configured network answers; those results are cached under a
`null` network segment, distinct from explicit testnet/mainnet entries.
Invalidating `queryKeys.<resource>.all` clears that resource on every
network. When building a leaf key by hand with the `queryKeys` factory, pass
the network the hook would resolve to (its `query.network`, else the
client's default) as the last argument.

## Cash-out (offramp), and its bearer token

Creating an order is a **mutation**, never a query, because a second create can
be a second payout. Choose an `idempotencyKey` for each order and send the same
one when you retry. The response carries `accessToken`, and reading the order
back needs it:

```tsx
const create = useCreateOfframpOrder();
const order = useOfframpOrder(
  create.data?.id ?? "",
  create.data?.accessToken ?? "",
  { enabled: create.isSuccess },
);

// In the confirm button's handler:
create.mutate({
  amountNGN: 74_000,
  bankAccount: "0123456789",
  bankCode: "044",
  bankName: "Example Bank",
  accountName: "Ada Example",
  walletAddress: "GUSER…",
  idempotencyKey: "a-key-you-keep-for-retries",
});
```

`useOfframpOrder` sends the token as `Authorization: Bearer …`; the API answers
401 without it and 404 when it belongs to another order. Keep the token: the
API stores only its hash. A retry with the same `idempotencyKey` answers with
the same order and a new token, and the old token stops working. The token is
not part of the query key, because keys are shown in devtools and written to a
persisted cache.

## Webhooks, and their secret

`useWebhooks` and `useWebhookDeliveries` need the secret the subscription was
created with. Give it in the options, next to the React Query ones:

```tsx
const own = useWebhooks({ secret });
const failed = useWebhookDeliveries(id, { status: "failed" }, { secret });
```

The hooks send it as `Authorization: Bearer …`. The API answers 401 without it,
and 404 when it is not the secret of that subscription. The secret is not part
of the query key; a random name stands in for it, so two secrets never share a
cache entry. Do not put a webhook secret in a page that other people can open:
it also signs the deliveries.

The API counts every 401 and 404 of these two routes and refuses the caller
after 10 in 15 minutes. React Query repeats a failed read three times unless you
say otherwise, so stop it for these answers:

```tsx
const own = useWebhooks({
  secret,
  retry: (count, error) => count < 3 && ![401, 404].includes(error.status),
});
```

## Coverage

What this client reaches today, against the whole API. `✅` the group in full,
`◐` part of it, `—` none of it.

| Group                | react-query | Gap                                                      |
| -------------------- | :---------: | -------------------------------------------------------- |
| Transfers            | ✅          |                                                           |
| Accounts             | ◐           | no `GET /accounts/{address}/balance`           |
| Windowed summary     | —           | no `GET /summary/{address}`                    |
| Assets               | ✅          |                                                           |
| NFTs                 | ◐           | no `GET /nfts/owners/{contract}/{token_id}` |
| Status               | ✅          |                                                           |
| Token directory      | —           | no `GET /tokens`                             |
| Host-fn logs         | ✅          | Go also has it                                        |
| Webhooks             | ◐           | `useWebhooks`, `useWebhookDeliveries` — no subscribe, no delete |
| Search               | ✅          |                                                           |
| Candles              | ✅          | served only where OHLC is switched on, so its types are in `src/candles.ts` and not in the generated file |
| Fees                 | ◐           | `useFees`; `GET /fees/report` is for operators and left out on purpose |
| Offramp              | ✅          |                                                           |
| NGN rails            | ◐           | `useNgnCustomerStatus`, `useNgnDataBundles` — no availability, rate, customer creation, KYC, orders or bills |
| Exports, ops, liveness, bot and provider callbacks, GraphQL | — | deliberate      |

The full table — every client, and why each gap is open or deliberate — is
[docs/client-coverage.md](../../docs/client-coverage.md). Change this row and
that row in the same PR.

The NGN order reads (`GET /ngn/onramp/orders/{orderId}` and
`GET /ngn/bills/{orderId}`) need both the order id and its `customerRef`. When
their hooks are written, both must be required arguments: a lookup with one of
them would let anybody read a stranger's order.

## Regenerating

The committed `src/schema.d.ts` is generated from the repo's `openapi.json`:

```bash
npm run generate   # openapi-typescript ../../openapi.json -o src/schema.d.ts
```

CI runs this and fails if the committed schema is stale (see
`.github/workflows/react-query-sdk.yml`), so the client never drifts from the
spec.

## Development

```bash
npm install
npm run generate
npm run typecheck
npm test
```

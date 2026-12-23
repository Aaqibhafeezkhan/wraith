# wraith-go

Idiomatic Go client for the [Wraith](https://github.com/Miracle656/wraith)
Soroban token-transfer indexer REST API.

The client is split into one package per resource, all sharing the transport in
the `wraith` package. Amounts are returned as `string` to preserve full i128
precision.

## Install

```bash
go get github.com/Miracle656/wraith/clients/go
```

## Usage

```go
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"

	"github.com/Miracle656/wraith/clients/go/accounts"
	"github.com/Miracle656/wraith/clients/go/assets"
	"github.com/Miracle656/wraith/clients/go/hostfn"
	"github.com/Miracle656/wraith/clients/go/nfts"
	"github.com/Miracle656/wraith/clients/go/search"
	"github.com/Miracle656/wraith/clients/go/tokens"
	"github.com/Miracle656/wraith/clients/go/transfers"
	"github.com/Miracle656/wraith/clients/go/wraith"
)

func main() {
	const address = "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN"
	const contract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"

	c := wraith.New("https://wraith.example.com")
	ctx := context.Background()

	// Transfers received by an address.
	tc := transfers.New(c)
	page, err := tc.Incoming(ctx, address, &transfers.ListParams{
		Limit: wraith.IntPtr(100),
	})
	if err != nil {
		log.Fatal(err)
	}
	for _, t := range page.Transfers {
		fmt.Println(t.ContractID, t.Amount, t.EventType)
	}
	// Check whether another page exists before fetching more.
	if page.HasMore && page.NextCursor != nil {
		fmt.Println("next cursor:", *page.NextCursor)
	}

	// Most-active assets.
	ac := assets.New(c)
	pop, err := ac.PopularAssets(ctx, &assets.PopularParams{Window: "24h", By: "volume"})
	if err != nil {
		log.Fatal(err)
	}
	for _, a := range pop.Assets {
		fmt.Println(a.ContractID, a.TransferCount, a.Volume)
	}

	// Search accepts a prefix or a full Stellar address or contract ID.
	hits, err := search.New(c).Search(ctx, address, nil)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(hits.Results)

	metadata, err := tokens.New(c).List(ctx, nil)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(metadata.Tokens)

	logs, err := hostfn.New(c).Logs(ctx, contract, &hostfn.LogsParams{
		Limit: wraith.IntPtr(10),
	})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(logs.Total)

	balances, err := accounts.New(c).Balance(ctx, address)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(balances.Note, balances.Balances)

	// Check the shared APIError to distinguish an unindexed NFT from other errors.
	owner, err := nfts.New(c).Owner(ctx, contract, "42")
	var apiErr *wraith.APIError
	switch {
	case errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound:
		fmt.Println(apiErr.Message)
	case err != nil:
		log.Fatal(err)
	default:
		fmt.Println(owner.Owner)
	}
}
```

`Balance` sums indexed transfers per token. The `DerivedFromLedger` flag and `Note`
describe this window, which starts at the indexer's first ledger. The resulting
balance can differ from the on-chain balance.

## Packages

| Package     | Constructor           | Methods                                      |
| ----------- | --------------------- | -------------------------------------------- |
| `wraith`    | `wraith.New(baseURL)` | Shared transport, `APIError`, options        |
| `transfers` | `transfers.New(c)`    | `Incoming`, `Outgoing`, `ForAddress`, `ByTx` |
| `accounts`  | `accounts.New(c)`     | `Summary`, `Transfers`, `Balance`             |
| `assets`    | `assets.New(c)`       | `PopularAssets`                              |
| `nfts`      | `nfts.New(c)`         | `Transfers`, `Owner`                          |
| `webhooks`  | `webhooks.New(c)`     | `WithSecret`, `List`, `Deliveries`            |
| `status`    | `status.New(c)`       | `Get`                                         |
| `search`    | `search.New(c)`       | `Search`                                      |
| `tokens`    | `tokens.New(c)`       | `List`                                        |
| `hostfn`    | `hostfn.New(c)`       | `Logs`                                        |

Options: `wraith.WithHTTPClient(*http.Client)` and `wraith.WithHeader(k, v)`.
`c.With(options...)` returns a copy of a client with more options.

### Webhooks

`List` and `Deliveries` need the secret the subscription was created with. Give
it with `WithSecret`:

```go
hooks := webhooks.New(c).WithSecret(os.Getenv("WEBHOOK_SECRET"))
own, err := hooks.List(ctx) // the subscriptions created with this secret
log, err := hooks.Deliveries(ctx, id, &webhooks.DeliveriesParams{Status: "failed"})
```

Without it the API answers 401 (`Code` is `unauthorized`). An unknown id and an
id with another secret both answer 404 (`not_found`).

## Errors

Non-2xx responses return `*wraith.APIError` with the following fields:

- `StatusCode` (`int`) — HTTP status code of the response.
- `Code` (`string`) — stable machine-readable `code` from the JSON body (empty when absent).
- `Message` (`string`) — human-readable `error` from the JSON body, or the trimmed raw body.
- `RetryAfter` (`time.Duration`) — parsed `Retry-After` header duration (e.g. on `429`), or `0` when absent.

## Breaking changes

### `transfers.ByTx` now decodes the real response (behaviour fix)

`ByTx` previously decoded a bare JSON array, but
`GET /transfers/tx/{txHash}` returns an object, `{"transfers":[...]}` — so it
failed against a real server every time. It now unwraps that envelope. The
signature is unchanged: `ByTx(ctx, txHash) ([]Transfer, error)`.

### `transfers.Page.Total` is now `*int`

The API only returns `total` when the caller passes `includeTotal=true`. An
absent field is meaningfully different from zero — returning 0 previously
meant both "not requested" and "no results". Code that read `page.Total`
unconditionally should now check for nil. With `tc` a `*transfers.Client`:

```go
page, _ := tc.Incoming(ctx, addr, &transfers.ListParams{IncludeTotal: true})
if page.Total != nil {
    fmt.Println("total:", *page.Total)
}
```

### `transfers.Page.HasMore bool` added

The primary pagination signal. The API always returns `hasMore`; `Total` is
only present when explicitly requested and is slower to compute.

### `transfers.ListParams.IncludeTotal bool` added

Setting it sends `includeTotal=true`, which is what makes the API include
`total` (decoded into `Page.Total *int`) in the response.

### `webhooks.Subscription.Filter` is now `*WebhookFilter` (was `*string`)

Previously `*string`, which could not decode the actual filter object the API
returns. Any subscription with a filter set would fail to decode before this
fix. The new type is:

```go
type WebhookFilter struct {
    Contract  *string `json:"contract,omitempty"`
    From      *string `json:"from,omitempty"`
    To        *string `json:"to,omitempty"`
    MinAmount *string `json:"min_amount,omitempty"`
}
```

Every field is optional, and `min_amount` is a string, matching
`webhookFilterSchema`. A `nil` `Filter` on a `Subscription` means no filter
is configured (the API returns `"filter": null`).

### `status.Status` gains `Status`, `Network`, and `Networks`; ledger fields are now `*int64`

The `/status` response has always included these fields; the struct was
missing them. The added fields are `Status string` (`"healthy"` or
`"degraded"`), `Network string`, and
`Networks map[string]NetworkStatus`, where `NetworkStatus` carries
`LastIndexedLedger`, `LatestLedger`, and `LagLedgers` (each `*int64`),
`Running bool`, and `Reason string`.

Breaking: `status.Status.LastIndexedLedger`, `LatestLedger`, and
`LagLedgers` changed from `int64` to `*int64` (nullable) to match the API —
the server returns `null` for these when the indexer has not committed a
ledger yet or the latest ledger is unknown. Check for nil before
dereferencing.

## Coverage

What the Go client reaches today, against the whole API. `✅` the group in full,
`◐` part of it, `—` none of it. Know this before installing: a gap here means
hand-rolling `net/http` against a documented route.

| Group                | Go    | Gap                                                              |
| -------------------- | :---: | ---------------------------------------------------------------- |
| Transfers            | ✅    |                                                                   |
| Accounts             | ✅    |                                                                   |
| Windowed summary     | —     | `GET /summary/{address}` uncovered                                |
| Assets               | ✅    |                                                                   |
| NFTs                 | ✅    |                                                                   |
| Status               | ✅    |                                                                   |
| Token directory      | ✅    |                                                                   |
| Host-fn logs         | ✅    |                                                                   |
| Webhooks             | ◐     | `List`, `Deliveries` only — no `POST /webhooks`, no delete         |
| Search               | ✅    |                                                                   |
| Candles, fees, offramp, NGN rails | — | #308                                                     |
| Exports, ops, liveness, bot and provider callbacks, GraphQL | — | deliberate               |

The full table — every client, and why each gap is open or deliberate — is
[docs/client-coverage.md](../../docs/client-coverage.md). Change this row and
that row in the same PR.

One per-client gap sits outside that table because it is about how the calls
behave, not which routes exist: the client cannot select a network or filter a
summary (#412).

## Development

```bash
cd clients/go
go test ./... -cover
go vet ./...
gofmt -l .
```

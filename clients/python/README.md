# wraith-py

Python client for the [Wraith](https://github.com/Miracle656/wraith) Soroban
token transfer indexer REST API. Wraps the REST endpoints in typed dataclasses
so data analysts get autocompletion and full i128 precision (amounts are kept as
strings).

## Install

```bash
pip install wraith-py
```

## Usage

```python
from wraith import WraithClient

client = WraithClient(
    "https://wraith.example.com",
    network="mainnet",  # optional default ("testnet" or "mainnet")
    headers={"X-API-Key": "your-key"},  # optional extra headers on every request
)

# Transfers received by an address (uses the client's default network)
page = client.incoming_transfers("GABC...", limit=100)
# Override the network for a single call
testnet_page = client.incoming_transfers("GABC...", network="testnet")
for transfer in page.transfers:
    # is_sac distinguishes SAC-wrapped classic assets from native Soroban tokens
    print(transfer.contract_id, transfer.amount, transfer.is_sac)

# Paginate: has_more says whether another page exists, next_cursor asks for it
if page.has_more:
    more = client.incoming_transfers("GABC...", cursor=page.next_cursor)

# Per-asset holdings for an account
summary = client.account_summary("GABC...")
for holding in summary.assets:
    print(holding.contract_id, holding.net, holding.tx_count)

# Most-active assets
popular = client.popular_assets(window="24h", by="volume")
for asset in popular.assets:
    print(asset.contract_id, asset.transfer_count, asset.volume)

# Indexer status & ledger lag
status = client.status()
print(status.ok, status.last_indexed_ledger, status.lag_ledgers)

# NFT transfer events & current ownership
nft_page = client.nft_transfers(contract="CNFT...", limit=25)
for nft_tx in nft_page.transfers:
    print(nft_tx.contract_id, nft_tx.token_id, nft_tx.to_address)

owner = client.nft_owner("CNFT...", "42")
print(owner.contract_id, owner.token_id, owner.owner)
if owner.metadata is not None:  # None when the token has no stored metadata
    print(owner.metadata.name, owner.metadata.token_uri)

# Webhook subscriptions & delivery logs. Keep the secret: it signs the
# deliveries, and reading or deleting the subscription needs it.
secret = "..."  # a long random text, e.g. from `openssl rand -hex 32`
created = client.create_webhook("https://example.com/hook", secret=secret)
subs = client.webhooks(secret=secret)  # the subscriptions made with this secret
for sub in subs.subscriptions:
    deliveries = client.webhook_deliveries(
        sub.id, secret=secret, status="failed", limit=10
    )
    print(sub.id, sub.url, len(deliveries.deliveries))
client.delete_webhook(created.id, secret=secret)

client.close()  # or use the client as a context manager
```

## Errors

Non-2xx responses raise `WraithAPIError` with the following attributes:

- `status_code` (`int`) — HTTP status code of the response.
- `code` (`Optional[str]`) — stable machine-readable `code` from the JSON body (`None` when absent).
- `message` (`str`) — human-readable `error` from the JSON body, trimmed raw body, or `HTTP <status_code>`.
- `retry_after` (`Optional[int]`) — seconds from the `Retry-After` header (e.g. on `429`), or `None` when absent.

## Coverage

What the Python client reaches today, against the whole API. `✅` the group in
full, `◐` part of it, `—` none of it.

| Group                | Python | Gap                                                            |
| -------------------- | :----: | -------------------------------------------------------------- |
| Transfers            | ✅     |                                                                 |
| Accounts             | ◐      | `account_balance()` missing (`GET /accounts/{address}/balance`) |
| Windowed summary     | —      | `GET /summary/{address}` missing                               |
| Assets               | ✅     |                                                                 |
| NFTs                 | ✅     |                                                                 |
| Status               | ✅     |                                                                 |
| Token directory      | —      | `GET /tokens` missing                                          |
| Host-fn logs         | —      | missing; Go and react-query have it                            |
| Webhooks             | ✅     | list, deliveries, create and delete                            |
| Search               | —      | missing; Go has it                                            |
| Candles, fees, offramp, NGN rails | — | #308                                                   |
| Exports, ops, liveness, bot and provider callbacks, GraphQL | — | deliberate       |

The full table — every client, and why each gap is open or deliberate — is
[docs/client-coverage.md](../../docs/client-coverage.md). Change this row and
that row in the same PR.

Pass `network="testnet"` or `network="mainnet"` to `WraithClient(...)` to set a
default network for every call, or pass `network=...` to any method to override
it for that call.

All responses are returned as typed dataclasses (`Transfer`, `TransferPage`,
`AccountSummary`, `AssetHolding`, `PopularAssets`, `PopularAsset`, `Status`,
`NftTransfer`, `NftTransferPage`, `NftOwner`, `NftMetadata`,
`WebhookSubscription`, `WebhookSubscriptionList`, `WebhookDelivery`,
`WebhookDeliveryList`). Non-2xx responses raise `WraithAPIError`.

## Development

```bash
pip install -e ".[dev]"
pytest
```

## Publishing

The `.github/workflows/publish-python-sdk.yml` workflow handles testing, build
verification, and PyPI publishing via **Trusted Publishing (OIDC)** (no
long-lived PyPI API token is stored in the repository or GitHub secrets).

### Workflow triggers

| Trigger | Jobs run |
| ------- | -------- |
| `push` to `main` | `test` (Python 3.9–3.12) → `build-and-verify` (`python -m build`, `twine check`, clean-venv `pip install`) |
| `pull_request` (changes under `clients/python/**` or the workflow) | `test` → `build-and-verify` |
| `workflow_dispatch` (manual) | `test` → `build-and-verify` |
| `push` of a `pyclient-v*` tag (e.g. `pyclient-v0.1.0`) | `test` → `build-and-verify` → `publish` (PyPI OIDC) |

### Cutting a release

1. Configure `gloam-labs/wraith` as a Trusted Publisher on PyPI for the
   `wraith-py` project using workflow `publish-python-sdk.yml` and environment
   `pypi` (one-time maintainer setup).
2. Ensure `version` in `clients/python/pyproject.toml` and `__version__` in
   `clients/python/wraith/__init__.py` match the release version.
3. Tag and push:

```bash
git tag pyclient-v0.1.0
git push origin pyclient-v0.1.0
```

4. Confirm the published release installs cleanly in a fresh environment:

```bash
python -m venv /tmp/verify-wraith
/tmp/verify-wraith/bin/pip install wraith-py
/tmp/verify-wraith/bin/python -c "import wraith; print(wraith.__version__)"
```

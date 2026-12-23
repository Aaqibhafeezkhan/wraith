"""Tests for the Wraith Python client.

HTTP is stubbed with the ``responses`` library so the tests run offline and
assert both request shaping (query params) and response parsing.
"""

import json

import pytest
import responses

from wraith import WraithAPIError, WraithClient
from wraith.models import NftTransferPage, TransferPage

BASE = "https://wraith.test"


@pytest.fixture
def client():
    with WraithClient(BASE) as c:
        yield c


@responses.activate
def test_incoming_transfers_parses_and_tags_sac(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json={
            "total": 1,
            "limit": 50,
            "offset": 0,
            "nextCursor": None,
            "transfers": [
                {
                    "id": 1,
                    "contractId": "CSAC",
                    "eventType": "transfer",
                    "fromAddress": "GFROM",
                    "toAddress": "GABC",
                    "amount": "10000000",
                    "ledger": 100,
                    "ledgerClosedAt": "2026-01-01T00:00:00Z",
                    "txHash": "deadbeef",
                    "eventId": "evt-1",
                    "isSac": True,
                    "displayAmount": "1.0000000",
                }
            ],
        },
        status=200,
    )

    page = client.incoming_transfers("GABC", limit=50)

    assert page.total == 1
    assert len(page.transfers) == 1
    transfer = page.transfers[0]
    assert transfer.contract_id == "CSAC"
    assert transfer.is_sac is True
    assert transfer.amount == "10000000"
    assert transfer.display_amount == "1.0000000"


@responses.activate
def test_query_params_drop_none_and_pass_through(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/address/GABC",
        json={"transfers": []},
        status=200,
    )

    client.address_transfers("GABC", contract_id="CXYZ", limit=10)

    request = responses.calls[0].request
    assert "contractId=CXYZ" in request.url
    assert "limit=10" in request.url
    # None-valued params (token, cursor, …) must not be serialised.
    assert "token=" not in request.url
    assert "cursor=" not in request.url


@responses.activate
def test_account_summary(client):
    responses.add(
        responses.GET,
        f"{BASE}/accounts/GABC/summary",
        json={
            "address": "GABC",
            "assets": [
                {
                    "contractId": "CXLM",
                    "totalSent": "5",
                    "totalReceived": "12",
                    "net": "7",
                    "txCount": 3,
                    "lastActivityAt": "2026-01-01T00:00:00Z",
                }
            ],
        },
        status=200,
    )

    summary = client.account_summary("GABC")

    assert summary.address == "GABC"
    assert len(summary.assets) == 1
    assert summary.assets[0].contract_id == "CXLM"
    assert summary.assets[0].tx_count == 3
    assert summary.assets[0].net == "7"


@responses.activate
def test_popular_assets(client):
    responses.add(
        responses.GET,
        f"{BASE}/assets/popular",
        json={
            "window": "24h",
            "by": "volume",
            "total": 1,
            "assets": [
                {
                    "contractId": "CXLM",
                    "transferCount": 42,
                    "volume": "1000",
                    "displayVolume": "0.0001000",
                }
            ],
        },
        status=200,
    )

    result = client.popular_assets(window="24h", by="volume")

    assert result.by == "volume"
    assert result.assets[0].transfer_count == 42
    assert result.assets[0].volume == "1000"


@responses.activate
def test_transaction_transfers(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/tx/abc123",
        json={"transfers": [{"contractId": "C1", "eventType": "mint", "amount": "5"}]},
        status=200,
    )

    transfers = client.transaction_transfers("abc123")

    assert len(transfers) == 1
    assert transfers[0].event_type == "mint"


@responses.activate
def test_status_parses_indexer_progress(client):
    responses.add(
        responses.GET,
        f"{BASE}/status",
        json={
            "ok": True,
            "lastIndexedLedger": 543210,
            "latestLedger": 543212,
            "lagLedgers": 2,
            "startedAt": "2026-01-01T00:00:00Z",
            "uptimeSeconds": 3600,
            "totalIndexed": 98765,
            "status": "healthy",
            "network": "testnet",
        },
        status=200,
    )

    st = client.status()

    assert st.ok is True
    assert st.last_indexed_ledger == 543210
    assert st.latest_ledger == 543212
    assert st.lag_ledgers == 2
    assert st.started_at == "2026-01-01T00:00:00Z"
    assert st.uptime_seconds == 3600
    assert st.total_indexed == 98765
    assert st.status == "healthy"
    assert st.network == "testnet"


@responses.activate
def test_nft_transfers_filters_and_parses(client):
    responses.add(
        responses.GET,
        f"{BASE}/nfts/transfers",
        json={
            "total": 1,
            "limit": 20,
            "offset": 0,
            "nextCursor": "500:7",
            "hasMore": True,
            "transfers": [
                {
                    "id": 7,
                    "contractId": "CNFT",
                    "tokenId": "42",
                    "fromAddress": "GFROM",
                    "toAddress": "GTO",
                    "ledger": 500,
                    "ledgerClosedAt": "2026-01-02T00:00:00Z",
                    "txHash": "cafebabe",
                    "eventId": "evt-nft-7",
                    "createdAt": "2026-01-02T00:00:01Z",
                }
            ],
        },
        status=200,
    )

    page = client.nft_transfers(
        contract="CNFT",
        token_id="42",
        address="GTO",
        from_ledger=100,
        to_ledger=600,
        limit=20,
    )

    request = responses.calls[0].request
    assert "contract=CNFT" in request.url
    assert "token_id=42" in request.url
    assert "address=GTO" in request.url
    assert "fromLedger=100" in request.url
    assert "toLedger=600" in request.url
    assert "limit=20" in request.url
    assert "cursor=" not in request.url

    assert page.total == 1
    assert page.next_cursor == "500:7"
    assert page.has_more is True
    assert len(page.transfers) == 1
    tx = page.transfers[0]
    assert tx.id == 7
    assert tx.contract_id == "CNFT"
    assert tx.token_id == "42"
    assert tx.from_address == "GFROM"
    assert tx.to_address == "GTO"
    assert tx.ledger == 500
    assert tx.tx_hash == "cafebabe"
    assert tx.event_id == "evt-nft-7"


@responses.activate
def test_nft_owner_parses_metadata(client):
    responses.add(
        responses.GET,
        f"{BASE}/nfts/owners/CNFT/42",
        # The shape in openapi.json: contract, token_id, owner, metadata.
        json={
            "contract": "CNFT",
            "token_id": "42",
            "owner": "GOWNER",
            "metadata": {
                "name": "Wraith #42",
                "tokenUri": "ipfs://cid/42.json",
            },
        },
        status=200,
    )

    owner = client.nft_owner("CNFT", "42")

    assert owner.contract_id == "CNFT"
    assert owner.token_id == "42"
    assert owner.owner == "GOWNER"
    assert owner.metadata is not None
    assert owner.metadata.name == "Wraith #42"
    assert owner.metadata.token_uri == "ipfs://cid/42.json"
    assert owner.raw == {
        "contract": "CNFT",
        "token_id": "42",
        "owner": "GOWNER",
        "metadata": {"name": "Wraith #42", "tokenUri": "ipfs://cid/42.json"},
    }


@responses.activate
def test_nft_owner_with_null_metadata(client):
    responses.add(
        responses.GET,
        f"{BASE}/nfts/owners/CNFT/7",
        json={"contract": "CNFT", "token_id": "7", "owner": "GOWNER", "metadata": None},
        status=200,
    )

    owner = client.nft_owner("CNFT", "7")

    assert owner.contract_id == "CNFT"
    assert owner.token_id == "7"
    assert owner.owner == "GOWNER"
    assert owner.metadata is None
    assert owner.raw["metadata"] is None


@responses.activate
def test_nft_owner_metadata_with_null_fields(client):
    # Both keys are always present, and either may be null.
    responses.add(
        responses.GET,
        f"{BASE}/nfts/owners/CNFT/8",
        json={
            "contract": "CNFT",
            "token_id": "8",
            "owner": "GOWNER",
            "metadata": {"name": None, "tokenUri": None},
        },
        status=200,
    )

    owner = client.nft_owner("CNFT", "8")

    assert owner.metadata is not None
    assert owner.metadata.name is None
    assert owner.metadata.token_uri is None


def test_nft_owner_has_only_the_fields_the_api_sends():
    from dataclasses import fields

    from wraith import NftMetadata, NftOwner

    assert [f.name for f in fields(NftOwner)] == [
        "contract_id",
        "token_id",
        "owner",
        "metadata",
        "raw",
    ]
    assert [f.name for f in fields(NftMetadata)] == ["token_uri", "name"]


def test_nft_owner_does_not_read_the_transfer_route_names():
    from wraith import NftOwner

    # contractId and tokenId belong to the NFT transfer routes, not to this one.
    owner = NftOwner.from_dict({"contractId": "CNFT", "tokenId": "42", "owner": "GOWNER"})

    assert owner.contract_id == ""
    assert owner.token_id == ""


@responses.activate
def test_webhooks_list_and_deliveries(client):
    responses.add(
        responses.GET,
        f"{BASE}/webhooks",
        json={
            "subscriptions": [
                {
                    "id": 11,
                    "url": "https://hooks.example.com/wraith",
                    "filter": '{"contractId":"CSAC"}',
                    "active": True,
                    "createdAt": "2026-01-01T00:00:00Z",
                    "updatedAt": "2026-01-01T01:00:00Z",
                }
            ]
        },
        status=200,
    )
    responses.add(
        responses.GET,
        f"{BASE}/webhooks/11/deliveries",
        json={
            "total": 1,
            "limit": 10,
            "offset": 0,
            "deliveries": [
                {
                    "id": 99,
                    "eventId": "evt-1",
                    "status": "delivered",
                    "attempts": 1,
                    "lastStatusCode": 200,
                    "lastError": None,
                    "nextRetryAt": None,
                    "deliveredAt": "2026-01-01T00:00:02Z",
                    "createdAt": "2026-01-01T00:00:01Z",
                }
            ],
        },
        status=200,
    )

    subs = client.webhooks()
    assert len(subs) == 1
    assert subs.subscriptions[0].id == 11
    assert subs[0].url == "https://hooks.example.com/wraith"
    assert subs[0].active is True

    deliveries = client.webhook_deliveries(11, status="delivered", limit=10)
    req = responses.calls[1].request
    assert "status=delivered" in req.url
    assert "limit=10" in req.url
    assert "offset=" not in req.url

    assert deliveries.total == 1
    assert len(deliveries) == 1
    d = deliveries.deliveries[0]
    assert d.id == 99
    assert d.event_id == "evt-1"
    assert d.status == "delivered"
    assert d.attempts == 1
    assert d.last_status_code == 200


@responses.activate
def test_create_and_delete_webhook(client):
    responses.add(
        responses.POST,
        f"{BASE}/webhooks",
        json={
            "id": 12,
            "url": "https://hooks.example.com/new",
            "secret": "whsec_123",
            "filter": {"contractId": "CSAC"},
            "active": True,
            "createdAt": "2026-01-03T00:00:00Z",
        },
        status=201,
    )
    responses.add(
        responses.DELETE,
        f"{BASE}/webhooks/12",
        status=204,
    )

    created = client.create_webhook(
        "https://hooks.example.com/new",
        secret="whsec_123",
        filter={"contractId": "CSAC"},
    )
    post_body = json.loads(responses.calls[0].request.body)
    assert post_body == {
        "url": "https://hooks.example.com/new",
        "secret": "whsec_123",
        "filter": {"contractId": "CSAC"},
    }
    assert created.id == 12
    assert created.secret == "whsec_123"

    client.delete_webhook(12)
    assert responses.calls[1].request.method == "DELETE"


@responses.activate
def test_webhook_calls_send_the_secret(client):
    responses.add(
        responses.GET, f"{BASE}/webhooks", json={"subscriptions": []}, status=200
    )
    responses.add(
        responses.GET,
        f"{BASE}/webhooks/12/deliveries",
        json={"total": 0, "limit": 50, "offset": 0, "deliveries": []},
        status=200,
    )
    responses.add(
        responses.DELETE, f"{BASE}/webhooks/12", json={"ok": True}, status=200
    )

    client.webhooks(secret="whsec_123")
    client.webhook_deliveries(12, secret="whsec_123")
    client.delete_webhook(12, secret="whsec_123")

    assert len(responses.calls) == 3
    for call in responses.calls:
        assert call.request.headers["Authorization"] == "Bearer whsec_123"
        # The secret belongs in the header, never in the address.
        assert "whsec_123" not in call.request.url


@responses.activate
def test_webhook_secret_is_sent_as_utf8_without_outer_space(client):
    responses.add(
        responses.GET, f"{BASE}/webhooks", json={"subscriptions": []}, status=200
    )

    client.webhooks(secret="clé 密\n")

    sent = responses.calls[0].request.headers["Authorization"]
    assert sent.encode("latin-1") == "Bearer clé 密".encode("utf-8")


@responses.activate
def test_webhook_calls_without_a_secret_send_no_authorization(client):
    responses.add(
        responses.GET,
        f"{BASE}/webhooks",
        json={"error": "The secret of the webhook subscription is required", "code": "unauthorized"},
        status=401,
    )

    with pytest.raises(WraithAPIError) as excinfo:
        client.webhooks()

    assert excinfo.value.status_code == 401
    assert excinfo.value.code == "unauthorized"
    assert "Authorization" not in responses.calls[0].request.headers


@responses.activate
def test_api_error_raises(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GBAD",
        json={"error": "boom"},
        status=500,
    )

    with pytest.raises(WraithAPIError) as exc:
        client.incoming_transfers("GBAD")

    assert exc.value.status_code == 500
    assert exc.value.code is None
    assert exc.value.retry_after is None
    assert "boom" in str(exc.value)


@responses.activate
def test_api_error_with_code(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GBAD",
        json={"error": "Unknown network", "code": "invalid_network"},
        status=400,
    )

    with pytest.raises(WraithAPIError) as exc:
        client.incoming_transfers("GBAD")

    assert exc.value.status_code == 400
    assert exc.value.code == "invalid_network"
    assert exc.value.message == "Unknown network"
    assert exc.value.retry_after is None
    assert "invalid_network" in str(exc.value)


@responses.activate
def test_api_error_without_code_is_none(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GBAD",
        json={"error": "something failed"},
        status=500,
    )

    with pytest.raises(WraithAPIError) as exc:
        client.incoming_transfers("GBAD")

    assert exc.value.status_code == 500
    assert exc.value.code is None
    assert exc.value.message == "something failed"
    assert exc.value.retry_after is None


@responses.activate
def test_api_error_429_with_retry_after(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GBAD",
        json={"error": "Too many requests", "code": "veil_rate_limited"},
        headers={"Retry-After": "45"},
        status=429,
    )

    with pytest.raises(WraithAPIError) as exc:
        client.incoming_transfers("GBAD")

    assert exc.value.status_code == 429
    assert exc.value.code == "veil_rate_limited"
    assert exc.value.message == "Too many requests"
    assert exc.value.retry_after == 45


@responses.activate
def test_api_error_html_proxy_page(client):
    html = "<html><body><h1>502 Bad Gateway</h1></body></html>"
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GBAD",
        body=html,
        content_type="text/html; charset=utf-8",
        status=502,
    )

    with pytest.raises(WraithAPIError) as exc:
        client.incoming_transfers("GBAD")

    assert exc.value.status_code == 502
    assert exc.value.code is None
    assert exc.value.retry_after is None
    assert exc.value.message == html


@responses.activate
def test_api_error_json_array_body(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GBAD",
        json=["unexpected", "error"],
        status=400,
    )

    with pytest.raises(WraithAPIError) as exc:
        client.incoming_transfers("GBAD")

    assert exc.value.status_code == 400
    assert exc.value.code is None
    assert exc.value.retry_after is None
    assert exc.value.message == '["unexpected", "error"]'


def test_base_url_required():
    with pytest.raises(ValueError):
        WraithClient("")


@responses.activate
def test_default_network_sent_on_every_call():
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json={"transfers": []},
        status=200,
    )
    responses.add(
        responses.GET,
        f"{BASE}/accounts/GABC/summary",
        json={"address": "GABC", "assets": []},
        status=200,
    )
    responses.add(
        responses.GET,
        f"{BASE}/assets/popular",
        json={"window": "24h", "by": "transfers", "total": 0, "assets": []},
        status=200,
    )

    with WraithClient(BASE, network="mainnet") as c:
        c.incoming_transfers("GABC")
        c.account_summary("GABC")
        c.popular_assets()

    assert len(responses.calls) == 3
    for call in responses.calls:
        assert "network=mainnet" in call.request.url


@responses.activate
def test_per_call_network_overrides_default():
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json={"transfers": []},
        status=200,
    )
    responses.add(
        responses.GET,
        f"{BASE}/status",
        json={"ok": True, "network": "testnet"},
        status=200,
    )

    with WraithClient(BASE, network="mainnet") as c:
        c.incoming_transfers("GABC", network="testnet")
        c.status()

    assert "network=testnet" in responses.calls[0].request.url
    assert "network=mainnet" in responses.calls[1].request.url


@responses.activate
def test_no_network_sends_no_network_param(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json={"transfers": []},
        status=200,
    )
    responses.add(
        responses.GET,
        f"{BASE}/accounts/GABC/summary",
        json={"address": "GABC", "assets": []},
        status=200,
    )
    responses.add(
        responses.GET,
        f"{BASE}/assets/popular",
        json={"window": "24h", "by": "transfers", "total": 0, "assets": []},
        status=200,
    )

    client.incoming_transfers("GABC")
    client.account_summary("GABC")
    client.popular_assets()

    for call in responses.calls:
        assert "network=" not in call.request.url


@responses.activate
def test_invalid_network_raises_before_request(client):
    with pytest.raises(ValueError, match="Invalid network"):
        WraithClient(BASE, network="futurenet")

    with pytest.raises(ValueError, match="Invalid network"):
        client.incoming_transfers("GABC", network="mainet")

    assert len(responses.calls) == 0


@responses.activate
def test_extra_headers_sent_on_every_request():
    responses.add(
        responses.GET,
        f"{BASE}/status",
        json={"ok": True},
        status=200,
    )
    responses.add(
        responses.POST,
        f"{BASE}/webhooks",
        json={"id": 1, "url": "https://hooks.example.com/test"},
        status=201,
    )

    with WraithClient(BASE, headers={"X-API-Key": "secret-key", "X-Custom": "1"}) as c:
        c.status()
        c.create_webhook("https://hooks.example.com/test")

    for call in responses.calls:
        assert call.request.headers["X-API-Key"] == "secret-key"
        assert call.request.headers["X-Custom"] == "1"


# --- TransferPage.has_more (#651) -------------------------------------------
#
# The API sends hasMore with every page of transfers. TransferPage dropped it,
# so page.has_more raised an AttributeError, while NftTransferPage had it.

def _transfer_page_body(**extra):
    body = {
        "total": 3,
        "limit": 1,
        "offset": 0,
        "nextCursor": "cursor-2",
        "transfers": [
            {
                "id": 1,
                "contractId": "CSAC",
                "eventType": "transfer",
                "fromAddress": "GFROM",
                "toAddress": "GABC",
                "amount": "10000000",
                "ledger": 100,
                "ledgerClosedAt": "2026-01-01T00:00:00Z",
                "txHash": "deadbeef",
                "eventId": "evt-1",
                "isSac": True,
            }
        ],
    }
    body.update(extra)
    return body


@responses.activate
def test_incoming_transfers_keeps_has_more_true(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json=_transfer_page_body(hasMore=True),
        status=200,
    )

    page = client.incoming_transfers("GABC", limit=1)

    assert page.has_more is True
    # The rest of the page is read as before.
    assert page.total == 3
    assert page.limit == 1
    assert page.offset == 0
    assert page.next_cursor == "cursor-2"
    assert len(page.transfers) == 1


@responses.activate
def test_incoming_transfers_keeps_has_more_false(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json=_transfer_page_body(hasMore=False, nextCursor=None),
        status=200,
    )

    page = client.incoming_transfers("GABC")

    assert page.has_more is False
    assert page.next_cursor is None


@responses.activate
def test_incoming_transfers_has_more_is_none_when_the_server_does_not_send_it(client):
    responses.add(
        responses.GET,
        f"{BASE}/transfers/incoming/GABC",
        json=_transfer_page_body(),
        status=200,
    )

    page = client.incoming_transfers("GABC")

    assert page.has_more is None


@pytest.mark.parametrize(
    "method, path",
    [
        ("incoming_transfers", "/transfers/incoming/GABC"),
        ("outgoing_transfers", "/transfers/outgoing/GABC"),
        ("address_transfers", "/transfers/address/GABC"),
        ("account_transfers", "/accounts/GABC/transfers"),
    ],
)
@pytest.mark.parametrize("sent, expected", [(True, True), (False, False)])
@responses.activate
def test_every_transfer_method_keeps_has_more(client, method, path, sent, expected):
    responses.add(
        responses.GET,
        f"{BASE}{path}",
        json=_transfer_page_body(hasMore=sent),
        status=200,
    )

    page = getattr(client, method)("GABC")

    assert isinstance(page, TransferPage)
    assert page.has_more is expected


@pytest.mark.parametrize(
    "body, expected",
    [
        ({"hasMore": True}, True),
        ({"hasMore": False}, False),
        ({"hasMore": None}, None),
        ({}, None),
    ],
)
def test_transfer_page_from_dict_reads_has_more(body, expected):
    assert TransferPage.from_dict({"transfers": [], **body}).has_more is expected


def test_transfer_page_reads_has_more_the_way_the_nft_page_does():
    for body in ({"hasMore": True}, {"hasMore": False}, {"hasMore": None}, {}):
        data = {"transfers": [], **body}
        assert TransferPage.from_dict(data).has_more is NftTransferPage.from_dict(data).has_more


def test_transfer_page_built_by_position_still_works():
    # has_more is the last field, so the five older fields keep their places.
    page = TransferPage([], 7, 50, 0, "cursor")

    assert (page.total, page.limit, page.offset, page.next_cursor) == (7, 50, 0, "cursor")
    assert page.has_more is None
    assert [f for f in TransferPage.__dataclass_fields__][-1] == "has_more"


def test_readme_pagination_example_uses_has_more():
    from pathlib import Path

    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text(encoding="utf-8")

    assert "if page.has_more:" in readme
    assert "cursor=page.next_cursor" in readme
    assert "if page.next_cursor:" not in readme

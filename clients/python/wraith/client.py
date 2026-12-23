"""Synchronous client for the Wraith REST API."""

from __future__ import annotations

import math
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Dict, List, Mapping, Optional

import requests

from .errors import WraithAPIError
from .models import (
    AccountSummary,
    NftOwner,
    NftTransferPage,
    PopularAssets,
    Status,
    Transfer,
    TransferPage,
    WebhookDeliveryList,
    WebhookSubscription,
    WebhookSubscriptionList,
)

DEFAULT_TIMEOUT = 30
VALID_NETWORKS = ("testnet", "mainnet")


def _validate_network(network: Optional[str]) -> Optional[str]:
    if network is None:
        return None
    if network not in VALID_NETWORKS:
        raise ValueError(
            f"Invalid network {network!r}; expected one of: {', '.join(VALID_NETWORKS)}"
        )
    return network


def _secret_header(secret: Optional[str]) -> Optional[Dict[str, str]]:
    """The ``Authorization`` header that proves a webhook subscription is yours.

    ``requests`` sends a text header as Latin-1 and the API reads UTF-8, so the
    UTF-8 bytes are handed over as Latin-1 characters. Plain ASCII is unchanged.
    """
    if secret is None or not secret.strip():
        return None
    value = f"Bearer {secret.strip()}".encode("utf-8").decode("latin-1")
    return {"Authorization": value}


class WraithClient:
    """A thin, typed wrapper over the Wraith REST API.

    Example:
        >>> client = WraithClient("https://wraith.example.com")
        >>> page = client.incoming_transfers("GABC...")
        >>> for transfer in page.transfers:
        ...     print(transfer.contract_id, transfer.amount, transfer.is_sac)
    """

    def __init__(
        self,
        base_url: str,
        *,
        timeout: int = DEFAULT_TIMEOUT,
        session: Optional[requests.Session] = None,
        network: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
    ):
        if not base_url:
            raise ValueError("base_url is required")
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.network = _validate_network(network)
        self._session = session or requests.Session()
        if headers:
            self._session.headers.update(headers)

    # ── Internal helpers ────────────────────────────────────────────────────
    @staticmethod
    def _parse_retry_after(value: Optional[str]) -> Optional[int]:
        if not value:
            return None
        value = value.strip()
        if not value:
            return None
        try:
            seconds = int(value)
        except ValueError:
            pass
        else:
            return seconds if seconds >= 0 else None
        try:
            dt = parsedate_to_datetime(value)
        except (TypeError, ValueError):
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = math.ceil((dt - datetime.now(timezone.utc)).total_seconds())
        return max(0, delta)

    @classmethod
    def _raise_for_error(cls, resp: requests.Response) -> None:
        if resp.ok:
            return
        message: Optional[str] = None
        code: Optional[str] = None
        try:
            body = resp.json()
        except ValueError:
            message = resp.text.strip() or None
        else:
            if isinstance(body, dict):
                raw_msg = body.get("error") or body.get("message")
                if isinstance(raw_msg, str) and raw_msg:
                    message = raw_msg
                else:
                    message = resp.text.strip() or None
                raw_code = body.get("code")
                if isinstance(raw_code, str) and raw_code:
                    code = raw_code
            else:
                message = resp.text.strip() or None
        retry_after = cls._parse_retry_after(resp.headers.get("Retry-After"))
        raise WraithAPIError(
            resp.status_code,
            message,
            code=code,
            retry_after=retry_after,
        )

    def _resolve_network(self, network: Optional[str]) -> Optional[str]:
        if network is not None:
            return _validate_network(network)
        return self.network

    def _get(
        self,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        *,
        network: Optional[str] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Any:
        resolved_network = self._resolve_network(network)
        merged = dict(params) if params else {}
        if resolved_network is not None:
            merged["network"] = resolved_network
        clean = {k: v for k, v in merged.items() if v is not None}
        resp = self._session.get(
            f"{self.base_url}{path}",
            params=clean,
            headers=headers,
            timeout=self.timeout,
        )
        self._raise_for_error(resp)
        return resp.json()

    def _post(
        self,
        path: str,
        payload: Optional[Dict[str, Any]] = None,
        *,
        network: Optional[str] = None,
    ) -> Any:
        resolved_network = self._resolve_network(network)
        params = {"network": resolved_network} if resolved_network is not None else None
        clean = {k: v for k, v in (payload or {}).items() if v is not None}
        resp = self._session.post(
            f"{self.base_url}{path}", params=params, json=clean, timeout=self.timeout
        )
        self._raise_for_error(resp)
        if not resp.content:
            return {}
        return resp.json()

    def _delete(
        self,
        path: str,
        *,
        network: Optional[str] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        resolved_network = self._resolve_network(network)
        params = {"network": resolved_network} if resolved_network is not None else None
        resp = self._session.delete(
            f"{self.base_url}{path}",
            params=params,
            headers=headers,
            timeout=self.timeout,
        )
        self._raise_for_error(resp)

    @staticmethod
    def _transfer_params(
        contract_id: Optional[str],
        token: Optional[str],
        event_type: Optional[str],
        from_ledger: Optional[int],
        to_ledger: Optional[int],
        from_date: Optional[str],
        to_date: Optional[str],
        limit: Optional[int],
        offset: Optional[int],
        cursor: Optional[str],
    ) -> Dict[str, Any]:
        return {
            "contractId": contract_id,
            "token": token,
            "eventType": event_type,
            "fromLedger": from_ledger,
            "toLedger": to_ledger,
            "fromDate": from_date,
            "toDate": to_date,
            "limit": limit,
            "offset": offset,
            "cursor": cursor,
        }

    # ── Transfers ───────────────────────────────────────────────────────────
    def incoming_transfers(
        self,
        address: str,
        *,
        contract_id: Optional[str] = None,
        token: Optional[str] = None,
        event_type: Optional[str] = None,
        from_ledger: Optional[int] = None,
        to_ledger: Optional[int] = None,
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        cursor: Optional[str] = None,
        network: Optional[str] = None,
    ) -> TransferPage:
        """Transfers received by ``address`` (``GET /transfers/incoming/:address``)."""
        data = self._get(
            f"/transfers/incoming/{address}",
            self._transfer_params(
                contract_id, token, event_type, from_ledger, to_ledger,
                from_date, to_date, limit, offset, cursor,
            ),
            network=network,
        )
        return TransferPage.from_dict(data)

    def outgoing_transfers(
        self,
        address: str,
        *,
        contract_id: Optional[str] = None,
        token: Optional[str] = None,
        event_type: Optional[str] = None,
        from_ledger: Optional[int] = None,
        to_ledger: Optional[int] = None,
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        cursor: Optional[str] = None,
        network: Optional[str] = None,
    ) -> TransferPage:
        """Transfers sent by ``address`` (``GET /transfers/outgoing/:address``)."""
        data = self._get(
            f"/transfers/outgoing/{address}",
            self._transfer_params(
                contract_id, token, event_type, from_ledger, to_ledger,
                from_date, to_date, limit, offset, cursor,
            ),
            network=network,
        )
        return TransferPage.from_dict(data)

    def address_transfers(
        self,
        address: str,
        *,
        contract_id: Optional[str] = None,
        token: Optional[str] = None,
        event_type: Optional[str] = None,
        from_ledger: Optional[int] = None,
        to_ledger: Optional[int] = None,
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        cursor: Optional[str] = None,
        network: Optional[str] = None,
    ) -> TransferPage:
        """Transfers sent or received by ``address``, each tagged with a direction
        (``GET /transfers/address/:address``)."""
        data = self._get(
            f"/transfers/address/{address}",
            self._transfer_params(
                contract_id, token, event_type, from_ledger, to_ledger,
                from_date, to_date, limit, offset, cursor,
            ),
            network=network,
        )
        return TransferPage.from_dict(data)

    def transaction_transfers(
        self, tx_hash: str, *, network: Optional[str] = None
    ) -> List[Transfer]:
        """All token events emitted within a transaction
        (``GET /transfers/tx/:txHash``)."""
        data = self._get(f"/transfers/tx/{tx_hash}", network=network)
        return [Transfer.from_dict(t) for t in data.get("transfers", [])]

    # ── Accounts ────────────────────────────────────────────────────────────
    def account_summary(
        self,
        address: str,
        *,
        contract_id: Optional[str] = None,
        network: Optional[str] = None,
    ) -> AccountSummary:
        """Per-asset holdings for ``address``
        (``GET /accounts/:address/summary``)."""
        data = self._get(
            f"/accounts/{address}/summary",
            {"contractId": contract_id},
            network=network,
        )
        return AccountSummary.from_dict(data)

    def account_transfers(
        self,
        address: str,
        *,
        contract_id: Optional[str] = None,
        token: Optional[str] = None,
        event_type: Optional[str] = None,
        from_ledger: Optional[int] = None,
        to_ledger: Optional[int] = None,
        from_date: Optional[str] = None,
        to_date: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        cursor: Optional[str] = None,
        network: Optional[str] = None,
    ) -> TransferPage:
        """Transfers for ``address`` via the accounts router
        (``GET /accounts/:address/transfers``)."""
        data = self._get(
            f"/accounts/{address}/transfers",
            self._transfer_params(
                contract_id, token, event_type, from_ledger, to_ledger,
                from_date, to_date, limit, offset, cursor,
            ),
            network=network,
        )
        return TransferPage.from_dict(data)

    # ── Assets ──────────────────────────────────────────────────────────────
    def popular_assets(
        self,
        *,
        window: str = "24h",
        by: str = "transfers",
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        network: Optional[str] = None,
    ) -> PopularAssets:
        """The most-active assets in a time window
        (``GET /assets/popular``)."""
        data = self._get(
            "/assets/popular",
            {"window": window, "by": by, "limit": limit, "offset": offset},
            network=network,
        )
        return PopularAssets.from_dict(data)

    # ── Status ──────────────────────────────────────────────────────────────
    def status(self, *, network: Optional[str] = None) -> Status:
        """Current indexer progress, lag, and health (``GET /status``)."""
        data = self._get("/status", network=network)
        return Status.from_dict(data)

    # ── NFTs ────────────────────────────────────────────────────────────────
    def nft_transfers(
        self,
        *,
        contract: Optional[str] = None,
        token_id: Optional[str] = None,
        address: Optional[str] = None,
        from_ledger: Optional[int] = None,
        to_ledger: Optional[int] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        cursor: Optional[str] = None,
        network: Optional[str] = None,
    ) -> NftTransferPage:
        """NFT (token-id) transfer events (``GET /nfts/transfers``)."""
        data = self._get(
            "/nfts/transfers",
            {
                "contract": contract,
                "token_id": token_id,
                "address": address,
                "fromLedger": from_ledger,
                "toLedger": to_ledger,
                "limit": limit,
                "offset": offset,
                "cursor": cursor,
            },
            network=network,
        )
        return NftTransferPage.from_dict(data)

    def nft_owner(
        self, contract: str, token_id: str, *, network: Optional[str] = None
    ) -> NftOwner:
        """Current owner of a specific NFT ``(contract, token_id)`` pair
        (``GET /nfts/owners/:contract/:token_id``)."""
        data = self._get(f"/nfts/owners/{contract}/{token_id}", network=network)
        return NftOwner.from_dict(data)

    # ── Webhooks ────────────────────────────────────────────────────────────
    def webhooks(
        self, *, secret: Optional[str] = None, network: Optional[str] = None
    ) -> WebhookSubscriptionList:
        """List the webhook subscriptions created with ``secret``
        (``GET /webhooks``).

        The API answers 401 without a secret. An operator can pass the operator
        token of the deployment as ``secret`` to list every subscription.
        """
        data = self._get(
            "/webhooks", network=network, headers=_secret_header(secret)
        )
        return WebhookSubscriptionList.from_dict(data)

    def webhook_deliveries(
        self,
        webhook_id: int,
        *,
        status: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
        secret: Optional[str] = None,
        network: Optional[str] = None,
    ) -> WebhookDeliveryList:
        """Delivery log for a webhook subscription
        (``GET /webhooks/:id/deliveries``).

        ``secret`` is the one the subscription was created with. The API answers
        401 without it, and 404 when it is not the one of this subscription.
        """
        data = self._get(
            f"/webhooks/{webhook_id}/deliveries",
            {"status": status, "limit": limit, "offset": offset},
            network=network,
            headers=_secret_header(secret),
        )
        return WebhookDeliveryList.from_dict(data)

    def create_webhook(
        self,
        url: str,
        *,
        secret: Optional[str] = None,
        filter: Optional[Dict[str, Any]] = None,
        network: Optional[str] = None,
    ) -> WebhookSubscription:
        """Register a new webhook subscription (``POST /webhooks``).

        Keep ``secret``. It signs the deliveries, and the other webhook methods
        need it to read or delete the subscription.
        """
        data = self._post(
            "/webhooks",
            {"url": url, "secret": secret, "filter": filter},
            network=network,
        )
        return WebhookSubscription.from_dict(data)

    def delete_webhook(
        self,
        webhook_id: int,
        *,
        secret: Optional[str] = None,
        network: Optional[str] = None,
    ) -> None:
        """Delete a webhook subscription (``DELETE /webhooks/:id``).

        ``secret`` is the one the subscription was created with.
        """
        self._delete(
            f"/webhooks/{webhook_id}",
            network=network,
            headers=_secret_header(secret),
        )

    # ── Lifecycle ───────────────────────────────────────────────────────────
    def close(self) -> None:
        self._session.close()

    def __enter__(self) -> "WraithClient":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

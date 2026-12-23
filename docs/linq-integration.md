# Linq Integration Architecture

This document describes how Wraith integrates with Linq across all three naira rails (**offramp**, **onramp**, and **bills**): every outbound HTTP call and its failure handling, the status vocabulary in both directions, idempotency guarantees, what personal data is deliberately never stored (NDPA), and the webhook contract.

For client-facing route contracts and operational details, see also:
- [docs/ngn-rails.md](./ngn-rails.md) — Naira rails API surface and mainnet-only rules
- [docs/offramp-orders.md](./offramp-orders.md) — Offramp order creation and bearer token access
- [docs/idempotency.md](./idempotency.md) — Detailed idempotency guarantees and test coverage

---

## 1. Transport Layer & Failure Handling

All outbound requests to Linq pass through a single HTTP client: [`linqCall`](../src/linq/http.ts) in `src/linq/http.ts`.

### Configuration & Budgets

| Parameter | Value / Source | Implementation |
| --- | --- | --- |
| Base URL | `LINQ_BASE_URL` env var (trailing slashes stripped), defaulting to `DEFAULT_BASE_URL` | [`baseUrl`](../src/linq/http.ts) |
| Authentication | `X-API-Key` header from `LINQ_API_KEY` (omitted only when `auth: false`) | [`apiKey`](../src/linq/http.ts), [`attempt`](../src/linq/http.ts) |
| Per-attempt timeout | `DEFAULT_TIMEOUT_MS = 15_000` ms (overridden to `30_000` ms for NIN KYC) | [`DEFAULT_TIMEOUT_MS`](../src/linq/http.ts), [`KYC_ATTEMPT_TIMEOUT_MS`](../src/linq/onramp.ts) |
| Total operation budget | `TOTAL_BUDGET_MS = 35_000` ms across all attempts, retries, and waits | [`TOTAL_BUDGET_MS`](../src/linq/http.ts) |
| Max 429 retry wait | `MAX_RETRY_DELAY_MS = 3_000` ms | [`MAX_RETRY_DELAY_MS`](../src/linq/http.ts) |
| 5xx retry delay | `1_500` ms (1 retry via `retryOnProviderFailure`) | [`retryOnProviderFailure`](../src/linq/http.ts) |

A shared `deadline` is passed into `linqCall` and `retryOnProviderFailure` so nested retries cannot multiply timeouts past `35_000` ms (staying below client timeouts).

### Outbound Calls to Linq

Every call declares a bounded `LinqOperation` label (for `provider_request_duration_seconds` and `provider_rate_limit_total` metrics).

| Operation | Method & Path | Auth | 429 Retries | 5xx / Unreachable Retry | Special Behaviour & Source |
| --- | --- | --- | --- | --- | --- |
| `offramp_rate` | `GET /b2b/rate` | No | 2 | None | Display-only indicative NGN rate. [`getRate`](../src/linq/client.ts) |
| `offramp_verify_bank` | `POST /b2b/verifybank` | Yes | 2 | None | Resolves bank account name before order creation. [`verifyBank`](../src/linq/client.ts) |
| `offramp_trustline` | `GET /b2b/stellar/trustline?address=…` | Yes | 2 | None | **503 fails open**: returns `{ address, valid: true, trustsUSDC: true }` so a Horizon outage does not block sells. [`checkStellarTrustline`](../src/linq/client.ts) |
| `offramp_order` | `POST /b2b/offramp` | Yes | 2 | 1 (`retryOnProviderFailure`) | Always sends `chain: "stellar"`, `coin: "usdc"`, `currency: "NGN"`, `manualDeposit: true`. Validates exactly one of `amountNGN` / `amountStableCoin` locally (`400 invalid_request`). [`createOfframpOrder`](../src/linq/client.ts) |
| `offramp_status` | `GET /b2b/status?id=…` | Yes | 2 | None | Authoritative settled amounts. [`getOfframpStatus`](../src/linq/client.ts) |
| `onramp_customer` | `POST /b2b/customers` | Yes | 0 | 1 (`retryOnProviderFailure`) | If Linq rejects with `existingCustomerRef` (e.g. `email_already_in_use`), adopts that ref, queries `getCustomerStatus` if it differs from the requested ref, and returns `reusedExistingRef: true`. [`provisionCustomer`](../src/linq/onramp.ts) |
| `onramp_customer_status` | `GET /b2b/customers/status?customerRef=…` | Yes | 0 | None | Checks verification state using only `customerRef`. [`getCustomerStatus`](../src/linq/onramp.ts) |
| `onramp_kyc` | `POST /b2b/customers/kyc` | Yes | 0 | Up to 2 (custom loop, 1s / 2s backoff) | `timeoutMs: 30_000`. Retries **only** on 5xx or `unreachable` (never 4xx, 429, or `timeout`). Before each resend, calls `GET /b2b/customers/status`; if already verified, returns immediately without resending the NIN. If the status check fails, aborts and rethrows the original error. [`submitCustomerKyc`](../src/linq/onramp.ts) |
| `onramp_rate` | `GET /onramprate` | No | 0 | None | Returns a bare number (NGN per USD). Non-finite or `<= 0` throws `LinqError(..., 502)`. [`getOnrampRate`](../src/linq/onramp.ts) |
| `onramp_order` | `POST /b2b/onramp` | Yes | 0 | 1 (`retryOnProviderFailure`) | Maps `coin` explicitly (`"xlm"` → `{ xlm: true }`, `"usdc"` → `{ stellar: true }`). Local guard throws `400 invalid_request` if `amountStableCoin <= 0` or `rate <= 0`. [`createOnrampOrder`](../src/linq/onramp.ts) |
| `onramp_status` | `GET /b2b/onramp/status?customerRef=…&orderId=…` | Yes | 0 | None | Requires both `customerRef` and `orderId`; foreign orders 404 identically to nonexistent ones. [`getOnrampStatus`](../src/linq/onramp.ts) |
| `bill_pay` | `POST /b2b/bills/pay` | Yes | 2 | 1 (`retryOnProviderFailure`) | Sends `xlm: true` for XLM or omits the key entirely for USDC (`buildCoinFields`). Local guard throws `400 invalid_request` if amounts/rate `<= 0` or `refundAddress` is missing. [`payBill`](../src/linq/bills.ts) |
| `bill_status` | `GET /b2b/bills/status?customerRef=…&orderId=…` | Yes | 0 | None | Requires both `customerRef` and `orderId`. [`getBillStatus`](../src/linq/bills.ts) |

> **Companion non-Linq call:** For XLM pricing, [`usdPerCoin`](../src/linq/coinPrice.ts) queries mainnet Horizon's XLM/USDC order book (`8_000` ms timeout, `15_000` ms in-memory cache). Any HTTP error, empty/crossed book, or price outside `[0.001, 100]` USD throws `LinqError("Could not price XLM right now", 502)` rather than falling back to a stale or guessed price.

### Failure Shapes & Disposition

Every failure is normalized to [`LinqError`](../src/linq/http.ts) (`status`, optional `code`, `retryAfterSeconds`, `existingCustomerRef`, and internal `transport` tag read via [`linqTransport`](../src/linq/http.ts)):

| Failure Shape | `LinqError` Produced | Retried? | Dependency Health (`/status`) |
| --- | --- | --- | --- |
| Missing `LINQ_API_KEY` | `500`, `"LINQ_API_KEY is not configured"` | Not reached: the routers answer `503` first | `unavailable` (`error`) |
| Local `AbortController` timeout | `504`, `code: "provider_timeout"`, `transport: "timeout"` | **No** in `submitCustomerKyc`; **Yes** (once, if budget remains) in `retryOnProviderFailure` | `unavailable` (`timeout`) |
| Network / DNS / connection error | `502`, `"Could not reach the provider"`, `transport: "unreachable"` | **Yes** in `retryOnProviderFailure` and `submitCustomerKyc` | `unavailable` (`error`) |
| `2xx` with invalid JSON | `502`, `"The provider returned a response we could not read"` | **Yes** in `retryOnProviderFailure` and in `submitCustomerKyc` | `unavailable` (`error`) |
| `429` Rate Limited | `429`, parses `Retry-After` (seconds or HTTP date) | Only if `rateLimitRetries > 0` and `Date.now() + wait < deadline`. Absorbed retries increment `provider_rate_limit_total{disposition="absorbed"}`; surfaced ones increment `disposition="surfaced"`. | `unavailable` (`rate_limited`) when surfaced |
| `401` / `403` Auth failure | `401` / `403`, parsed `code` & `message` | No (terminal) | `unavailable` (`error`) — shared API key outage |
| Other `4xx` (e.g. `400`, `404`, `409`) | `4xx`, `code` from `code`/`errorCode`/`error_code`, `message` from `message`/`error`/`msg`/`detail`/`reason` (or `unexplainedFailure`) | No (terminal) — except `provisionCustomer` adopts `existingCustomerRef` | `healthy` (caller validation error, not provider outage) |
| `5xx` from Linq | `5xx`, parsed `code` & `message` (or `unexplainedFailure`); non-JSON short plain text (`<= 200` chars, non-HTML) preserved | **Yes** (once) in `retryOnProviderFailure`; up to 2× in `submitCustomerKyc` (with status check); `503` fails open on `checkStellarTrustline` | `unavailable` (`error`) |

Health classification is recorded in the `finally` block of [`linqCall`](../src/linq/http.ts) via `recordDependencyOutcome("linq", ...)` and is last-call-wins.

---

## 2. Status Vocabulary & Mapping

Linq does not use a single status vocabulary: webhooks send `order.processing`, `order.completed`, or `order.failed`, while status polls return strings such as `settled`, `disbursed`, `refund_pending`, `expired`, `cancelled`, `reversed`, `rejected`, or prose like `failed: beneficiary account rejected`.

### Single Source of Truth: `classifyProviderStatus`

Metrics, money failures and the status sent to clients are read through [`classifyProviderStatus`](../src/linq/providerStatus.ts) in `src/linq/providerStatus.ts`:

1. **Tokenize** via [`statusWords`](../src/linq/providerStatus.ts): lowercase and split on `[^a-z]+` (whole words only, so `nonrefundable` never matches `refund`).
2. **Still-moving check** (`STILL_MOVING_WORDS`): if any word is in `pending`, `processing`, `awaiting`, `queued`, `initiated`, `progress`, `not`, `requested`, the status is `{ kind: "moving" }` — **even if an ending word is also present** (e.g. `refund_pending`, `cancel_requested`, `awaiting_refund`).
3. **Ending check** (`ENDING_WORDS`): otherwise, map recognized words to canonical `ProviderEnding` values (`completed`, `settled`, `disbursed`, `failed`, `rejected`, `timeout`, `expired`, `cancelled`, `refunded`, `reversed`). If at least one matches, return `{ kind: "ended", endings }`.
4. **Fallback**: anything else is `{ kind: "unknown" }` and is passed through untouched without being counted.

The periodic sweep and the stuck-orders gauge ask [`isTerminalOrderStatus`](../src/linq/providerStatus.ts), which is built on the same reading: `moving` is not finished and `ended` is. It adds one thing: an `unknown` status that plainly says the order went through (`complete`, `success`, `successful`, `successfully`) also counts as finished, so the sweep does not ask about it again.

A helper [`isRefundOrReversalInProgress`](../src/linq/providerStatus.ts) detects `moving` statuses that also contain a `refunded` or `reversed` word (e.g. `refund_pending`, `reversal_pending`).

### Forward Mapping: Linq → Internal, Metrics, Failures & Clients

| Linq Raw Status (Examples) | `classifyProviderStatus` | Metric (`terminalStatusOf`) | MoneyFailure (`isFailureStatus`) | Client Status: Offramp / Onramp (`statusForClients`) | Client Status: Bills (`billStatusForClients`) |
| --- | --- | --- | --- | --- | --- |
| `pending`, `order.processing`, `awaiting_deposit` | `moving` | `null` | `false` | Unchanged | Unchanged |
| `refund_pending`, `awaiting_refund`, `reversal_pending` | `moving` (`isRefundOrReversalInProgress: true`) | `null` | `false` | Unchanged | Unchanged |
| `order.completed`, `completed` | `ended: ["completed"]` | `"completed"` | `false` | Unchanged | Unchanged |
| `settled`, `disbursed` | `ended: ["settled"]` / `["disbursed"]` | `"settled"` / `"disbursed"` | `false` | Unchanged | Appends ` (completed)` if no win word present |
| `order.failed`, `failed`, `failed: ...` | `ended: ["failed"]` | `"failed"` | `true` | Unchanged | Unchanged |
| `timeout` | `ended: ["timeout"]` | `"timeout"` | `true` | Unchanged | Unchanged |
| `expired` | `ended: ["expired"]` | `"expired"` | `true` | `<raw> (timeout)` | `<raw> (timeout)` |
| `refunded`, `cancelled`, `canceled`, `reversed` | `ended: [...]` | `"refunded"` / `"cancelled"` / `"reversed"` | `true` | `<raw> (failed)` | `<raw> (failed)` |
| `rejected` (alone) | `ended: ["rejected"]` | `null` (not in `TERMINAL_PRIORITY`) | `true` | Unchanged | Unchanged |
| Unrecognized string | `unknown` | `null` | `false` | Unchanged | Unchanged |

Where each mapping lives:
- **Metrics**: [`terminalStatusOf`](../src/metrics.ts) in `src/metrics.ts` picks the first matching ending in `TERMINAL_PRIORITY` (`completed`, `settled`, `disbursed`, `failed`, `expired`, `cancelled`, `refunded`, `reversed`, `timeout`).
- **Money failures**: [`isFailureStatus`](../src/linq/moneyFailures.ts) in `src/linq/moneyFailures.ts` matches `FAILURE_ENDINGS` (`failed`, `rejected`, `timeout`, `expired`, `cancelled`, `reversed`, `refunded`).
- **Client apps**: [`statusForClients`](../src/linq/statusForClients.ts) and [`billStatusForClients`](../src/linq/statusForClients.ts) in `src/linq/statusForClients.ts` preserve the provider's raw word first and append a compatibility suffix for older installed APKs. The raw provider value is also returned as `providerStatus`.

### Reverse Mapping: Our Vocabulary → Linq

| Our Term / Output | What It Came From in Linq |
| --- | --- |
| `<raw> (timeout)` | Linq sent an `expired` ending (e.g. `expired`, `expire`) without `settled`/`disbursed`/`failed`/`timeout`. |
| `<raw> (failed)` | Linq sent `refunded`, `cancelled`/`canceled`, or `reversed` without `settled`/`disbursed`/`failed`/`timeout`. |
| `<raw> (completed)` (bills only) | Linq sent `settled` or `disbursed` without `complete`/`completed`/`success`/`successful`/`deliver`/`delivered`. |
| `orders_terminal_total{status=...}` | First matching `ProviderEnding` in `TERMINAL_PRIORITY` on a non-terminal → terminal transition. |
| `MoneyFailure{kind="payout_rejected"}` | Offramp order transitioned to an `isFailureStatus` ending. |
| `MoneyFailure{kind="order_failed"}` | Onramp or bill order reached an `isFailureStatus` ending. |
| `MoneyFailure{kind="reconcile_failed"}` | Webhook handler threw while reconciling a verified event. |

### When Statuses Disagree (Out-of-Order Events & Polls)

Both [`reconcileOfframpOrder`](../src/linq/offrampOrders.ts) and [`reconcileNgnOrder`](../src/linq/ngnOrders.ts) enforce monotonic terminal protection:
- If an order is already terminal (`terminalStatusOf(existing.status) !== null`), a late plain non-terminal status (e.g. `order.processing`) is **logged and ignored** — status and settled amounts are not overwritten.
- **Allowed post-terminal transitions**: another terminal status (e.g. `completed` → `refunded`), a failure ending (`rejected`), or an in-progress unwind (`isRefundOrReversalInProgress`, e.g. `refund_pending`) are allowed so the reconciliation sweep continues tracking refunds and `recordMoneyFailure` runs when the final failure arrives.
- **Same-status backfill** (offramp): if `status === existing.status`, [`reconcileOfframpOrder`](../src/linq/offrampOrders.ts) still writes missing `depositTxHash`, `settledStableCoin`, and `settledNGN` (when terminal), and backfills a missing `MoneyFailure` row if a prior best-effort write failed.

---

## 3. Idempotency

Full test-backed details live in [docs/idempotency.md](./idempotency.md). Summary by operation:

| Operation | Idempotent? | Mechanism & Code |
| --- | --- | --- |
| Offramp order creation | **Yes** | Checked locally in `OfframpOrder` (`@@unique([network, idempotencyKey])`) before calling Linq; `idempotencyKey` is also forwarded in [`createOfframpOrder`](../src/linq/client.ts). A replay with the same wallet, amounts, bank details and refund address returns the existing order with a new access token; any difference returns `409`. Rows written before the request fingerprint existed are compared on wallet and amount only. |
| Customer provisioning | **Yes** (creation) | Keyed on `customerRef` at Linq. [`provisionCustomer`](../src/linq/onramp.ts) retries on 5xx/unreachable and adopts `existingCustomerRef` if Linq reports the email is already bound. Note: does not update existing details, and `created` reflects the moment Linq answered. |
| Webhook reconciliation | **Yes** | [`reconcileOfframpOrder`](../src/linq/offrampOrders.ts) and [`reconcileNgnOrder`](../src/linq/ngnOrders.ts) target `(network, orderId)`, guard terminal states, and avoid double-counting `orders_terminal_total`. |
| Order & failure recording | **Yes** (record only) | [`recordNgnOrder`](../src/linq/ngnOrders.ts) upserts on `(network, orderId)`; [`recordMoneyFailure`](../src/linq/moneyFailures.ts) upserts on `(network, kind, orderId)` (incrementing `occurrences`). |
| Onramp & bill order creation | **No** | [`createOnrampOrder`](../src/linq/onramp.ts) and [`payBill`](../src/linq/bills.ts) send no idempotency key yet retry once on 5xx/unreachable. Tolerated because creating an order moves no money: an orphaned order receives no deposit and expires. |
| Customer NIN KYC | **Guarded** | [`submitCustomerKyc`](../src/linq/onramp.ts) never retries on 4xx, 429, or local timeout, and checks `GET /b2b/customers/status` before any 5xx/unreachable resend so a verified customer's NIN is never resent. |

---

## 4. What Is Deliberately Not Stored (NDPA)

Under Nigeria's Data Protection Act (NDPA), personal identifiers carry legal storage and handling obligations. Wraith's design rule is **not to hold personal data it does not need**:

- **NIN (National Identification Number)**: Passed as a function argument to [`submitCustomerKyc`](../src/linq/onramp.ts) and sent in one request body. Deliberately absent from `LinqCustomer`, `CustomerKycResult`, database schemas, logs, and test fixtures.
- **Phone numbers & meter numbers (`customerId`)**: Passed straight through to Linq in [`payBill`](../src/linq/bills.ts). Deliberately excluded from `NgnOrder` in [`src/linq/ngnOrders.ts`](../src/linq/ngnOrders.ts).
- **Bank account details**: Not stored in `OfframpOrder` or `MoneyFailure` ([`src/linq/moneyFailures.ts`](../src/linq/moneyFailures.ts)).
- **Request bodies in logs**: [`src/linq/http.ts`](../src/linq/http.ts) **never logs a request body**. Failed response bodies are truncated to 500 characters and scrubbed by [`loggableBody`](../src/linq/http.ts), which replaces any run of 7+ digits (`/\d{7,}/g`) with `[redacted]` so echoed NINs (11 digits), phone numbers (11 digits), bank accounts (10 digits), or meter numbers cannot reach log aggregators.
- **Offramp bearer tokens**: [`issueOrderCredentials`](../src/linq/orderAccess.ts) returns the `oft_…` token once to the creator; only its SHA-256 `tokenHash` is persisted, and verification uses constant-time `timingSafeEqual` in [`tokenMatches`](../src/linq/orderAccess.ts).
- **No `customerRef`-only lookups**: [`findNgnOrder`](../src/linq/ngnOrders.ts), [`getOnrampStatus`](../src/linq/onramp.ts), and [`getBillStatus`](../src/linq/bills.ts) all require both `customerRef` and `orderId`, returning indistinguishable `null` / `404` for foreign or nonexistent orders.

---

## 5. Webhook Contract

Linq delivers events for **all three rails** (offramp, onramp, bills) to a single public endpoint: `POST /webhooks/linq` ([`createLinqWebhookRouter`](../src/api/linqWebhook.ts)).

### 1. Raw-Body Requirement (Load-Bearing)
- The router uses `express.raw({ type: "*/*" })` and is mounted in [`mountRawBodyRoutes`](../src/api/routes.ts) **before** `express.json()`.
- Startup explicitly enforces this via [`assertPreBodyParserOrder`](../src/api/routes.ts).
- **Why it is load-bearing**: Linq computes the HMAC over the exact bytes transmitted. If `express.json()` parses and re-serializes the body first, whitespace or key ordering changes and every signature silently fails verification.

### 2. Signature Verification (Load-Bearing)
- Header: `X-Linq-Signature: sha256=<hex>` (`SIGNATURE_HEADER` in [`src/linq/webhook.ts`](../src/linq/webhook.ts)).
- Secret: `LINQ_WEBHOOK_SECRET` (separate from `LINQ_API_KEY`).
- [`verifySignature`](../src/linq/webhook.ts) computes `sha256=` + HMAC-SHA256 of the raw `Buffer`, checks buffer lengths first (preventing `timingSafeEqual` from throwing a 500 on malformed lengths), and compares with `crypto.timingSafeEqual`.
- Invalid or missing signatures receive a terse `401 { "error": "Invalid signature" }` before any JSON parsing occurs.
- **Why it is load-bearing**: The endpoint is public and its payloads assert that real money moved; without cryptographic verification, anyone could forge settlement events.

### 3. Payload Parsing
- [`parseEvent`](../src/linq/webhook.ts) parses UTF-8 JSON and requires `event` to be `"order.processing"`, `"order.completed"`, or `"order.failed"` and `orderId` to be a string.
- Invalid payloads receive `400 { "error": "Unrecognised event" }`.

### 4. Acknowledge-Then-Reconcile Ordering (Load-Bearing)
- [`createLinqWebhookRouter`](../src/api/linqWebhook.ts) sends `200 { "ok": true }` **immediately after signature and shape validation**, before touching the database.
- **Why it is load-bearing**: Linq times out webhook deliveries at 10 seconds and marks them failed. A slow database write on a throttled instance would exceed 10 seconds and trigger retries of an event we already processed.

### 5. Post-Acknowledge Guards & Reconciliation
After responding `200`, the handler runs:
1. **Plausible NGN band check**: if `event.amountNGN != null`, [`isPlausibleNgn`](../src/linq/webhook.ts) rejects values outside `(0, 100_000_000]` (logs error and returns).
2. **Network resolution**: [`resolveEventNetwork`](../src/linq/webhook.ts) uses an explicit valid `event.network` if present, defaults to `currentNetwork()` when omitted, and drops events with an invalid network.
3. **Rail lookup**: tries [`reconcileOfframpOrder`](../src/linq/offrampOrders.ts) first, then [`reconcileNgnOrder`](../src/linq/ngnOrders.ts). Neither creates rows for unknown orders.
   - Inside `reconcileNgnOrder`, [`crossCheckAmountNgn`](../src/linq/webhook.ts) compares `event.amountNGN` against the stored quoted amount. Disagreements are logged; an exact `100×` discrepancy (`NGN_SCALE_FACTOR`, from the 2026-10-14 provider scale incident) is refused rather than written to `settledNGN`.
4. **Failure fallback**: if reconciliation throws after the `200` has been sent, the error is logged and [`recordMoneyFailure`](../src/linq/moneyFailures.ts) records a `reconcile_failed` incident (`rail: "unknown"`), leaving status polling / the periodic sweep to catch the order up.

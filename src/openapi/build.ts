import { mkdirSync, writeFileSync } from "fs";
import path from "path";
import { OpenAPIRegistry, OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import { getOhlcRefreshIntervalMs } from "../ohlcConfig";
import {
  accountSummaryQuerySchema,
  accountSummaryResponseSchema,
  addressPathSchema,
  booleanOkResponseSchema,
  candlesParamsSchema,
  candlesQuerySchema,
  candlesResponseSchema,
  errorResponseSchema,
  healthzResponseSchema,
  hostFnQuerySchema,
  hostFnLogsResponseSchema,
  hostFnParamsSchema,
  nftOwnerParamsSchema,
  nftOwnerResponseSchema,
  nftTransfersQuerySchema,
  nftTransfersResponseSchema,
  popularAssetsQuerySchema,
  popularAssetsResponseSchema,
  readyzQuerySchema,
  readyzResponseSchema,
  searchQuerySchema,
  searchResponseSchema,
  statusQuerySchema,
  statusResponseSchema,
  summaryQuerySchema,
  summaryResponseSchema,
  transferListResponseSchema,
  transferQuerySchema,
  txHashParamsSchema,
  txTransfersResponseSchema,
  webhookCreateBodySchema,
  webhookCreatedResponseSchema,
  webhookDeleteParamsSchema,
  webhookDeliveriesParamsSchema,
  webhookDeliveriesQuerySchema,
  webhookDeliveriesResponseSchema,
  webhookSubscriptionsResponseSchema,
  accountBalanceResponseSchema,
  tokensQuerySchema,
  tokensResponseSchema,
  transferExportQuerySchema,
  binaryExportResponseSchema,
  linqWebhookAckResponseSchema,
  offrampAvailabilityResponseSchema,
  offrampRateQuerySchema,
  offrampRateResponseSchema,
  offrampVerifyBankBodySchema,
  offrampVerifiedBankSchema,
  offrampTrustlineQuerySchema,
  offrampTrustlineResponseSchema,
  offrampOrderBodySchema,
  offrampOrderResponseSchema,
  offrampOrderParamsSchema,
  offrampOrderStatusResponseSchema,
  railErrorResponseSchema,
  ngnCustomerStatusQuerySchema,
  ngnCustomerStatusResponseSchema,
  ngnDataBundlesQuerySchema,
  ngnDataBundlesResponseSchema,
  ngnProvisionCustomerBodySchema,
  ngnProvisionCustomerResponseSchema,
  ngnCustomerKycBodySchema,
  ngnCustomerKycResponseSchema,
  ngnOnrampRateQuerySchema,
  ngnOnrampRateResponseSchema,
  ngnOnrampOrderBodySchema,
  ngnOnrampOrderResponseSchema,
  ngnOrderParamsSchema,
  ngnOrderStatusQuerySchema,
  ngnOnrampOrderStatusResponseSchema,
  ngnBillBodySchema,
  ngnBillOrderResponseSchema,
  ngnBillStatusResponseSchema,
  feeReportQuerySchema,
  feeReportResponseSchema,
  feesQuerySchema,
  feesResponseSchema,
  opsFailuresQuerySchema,
  opsFailuresResponseSchema,
  pushTokenRegistrationSchema,
  discordErrorResponseSchema,
  discordInteractionResponseSchema,
  discordLinkCodeParamsSchema,
  discordLinkCodeResponseSchema,
  discordLinkRequestSchema,
  discordLinkResponseSchema,
  announcementsQuerySchema,
  announcementsResponseSchema,
} from "./schemas";

const registry = new OpenAPIRegistry();

const commonErrorResponses = {
  400: { description: "Bad Request", content: { "application/json": { schema: errorResponseSchema } } },
  404: { description: "Not Found", content: { "application/json": { schema: errorResponseSchema } } },
  500: { description: "Internal Server Error", content: { "application/json": { schema: errorResponseSchema } } },
};

/**
 * Every failure on the naira rails answers the one rail error shape (#287):
 * `{ error, code }`, with `code` always present. A provider 4xx keeps its
 * status and code verbatim, a provider 5xx is answered as 502, and a
 * timeout as 504 — so the set below is what any `/ngn` route can answer,
 * with route-specific codes named on the route itself.
 */
const ngnErrorResponses = {
  400: { description: "Bad Request (invalid_request / invalid_coin / invalid_address / rate_out_of_date / coin_not_available / invalid_network / network_not_enabled / mainnet_only, or a provider refusal code)", content: { "application/json": { schema: railErrorResponseSchema } } },
  404: { description: "Not Found (code: not_found, or the provider's customer_not_found / order_not_found)", content: { "application/json": { schema: railErrorResponseSchema } } },
  429: { description: "Rate limited (veil_rate_limited ours / rate_limited the provider's; a provider 429 may carry retryAfterSeconds)", content: { "application/json": { schema: railErrorResponseSchema } } },
  500: { description: "Internal Server Error (code: internal_error)", content: { "application/json": { schema: railErrorResponseSchema } } },
  502: { description: "Provider error or unreachable (code: provider_error / provider_unreachable, or the provider's own code)", content: { "application/json": { schema: railErrorResponseSchema } } },
  503: { description: "Naira rails not configured on this deployment (code: not_configured)", content: { "application/json": { schema: railErrorResponseSchema } } },
  504: { description: "Provider did not respond in time (code: provider_timeout)", content: { "application/json": { schema: railErrorResponseSchema } } },
};

const transferQueryOnlySchema = transferQuerySchema.omit({ address: true });
const summaryQueryOnlySchema = summaryQuerySchema.omit({ address: true });
const accountSummaryQueryOnlySchema = accountSummaryQuerySchema.omit({ address: true });

const transferListResponses = {
  200: { description: "OK", content: { "application/json": { schema: transferListResponseSchema } } },
  ...commonErrorResponses,
};

registry.registerPath({
  method: "get",
  path: "/healthz",
  summary: "Liveness probe",
  responses: {
    200: { description: "OK", content: { "application/json": { schema: healthzResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/readyz",
  summary: "Readiness probe",
  request: { query: readyzQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: readyzResponseSchema } } },
    503: { description: "Service Unavailable", content: { "application/json": { schema: readyzResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/ngn/availability",
  summary: "Are the naira rails enabled on this deployment and network",
  description:
    "Answers the availability gate for the `/ngn` surface without calling the provider or spending the shared rate allowance. Matches `GET /offramp/availability`.",
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: offrampAvailabilityResponseSchema } },
    },
    400: { description: "Bad Request (invalid_network / network_not_enabled / mainnet_only)", content: { "application/json": { schema: railErrorResponseSchema } } },
    500: { description: "Internal Server Error (code: internal_error)", content: { "application/json": { schema: railErrorResponseSchema } } },
    503: { description: "Naira rails not configured on this deployment", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/ngn/customers/status",
  summary: "Is this customer reference verified?",
  description:
    "Read-only check against the naira provider. Creating nothing is the point: the " +
    "only previous way to ask was to provision a customer and read `verified` off the " +
    "reply, which needed a full set of personal details to answer a yes/no question " +
    "about a reference the caller already held. Rate-limited, because a reference is " +
    "derived from a wallet address and an unthrottled answer would be an oracle.",
  request: { query: ngnCustomerStatusQuerySchema },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: ngnCustomerStatusResponseSchema } },
    },
    // Rail error shape (#287): every failure on /ngn carries `code`.
    400: { description: "Bad Request (invalid_request / invalid_network / network_not_enabled / mainnet_only)", content: { "application/json": { schema: railErrorResponseSchema } } },
    404: { description: "Not Found (code: not_found)", content: { "application/json": { schema: railErrorResponseSchema } } },
    429: { description: "Rate limited (veil_rate_limited ours / rate_limited the provider's)", content: { "application/json": { schema: railErrorResponseSchema } } },
    500: { description: "Internal Server Error (code: internal_error)", content: { "application/json": { schema: railErrorResponseSchema } } },
    502: { description: "Provider error", content: { "application/json": { schema: railErrorResponseSchema } } },
    503: { description: "Naira rails not configured on this deployment", content: { "application/json": { schema: railErrorResponseSchema } } },
    504: { description: "Provider did not respond in time", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/ngn/bills/data-bundles",
  summary: "Data bundle catalogue",
  description:
    "Read-only list of the data bundles a `data` bill can buy, optionally filtered by " +
    "provider. Data is sold as catalogue items rather than arbitrary amounts, so the " +
    "client picks one of these. Cached for five minutes.",
  request: { query: ngnDataBundlesQuerySchema },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: ngnDataBundlesResponseSchema } },
    },
  },
});

// The seven naira-rail routes (#291). Mainnet only, like the handlers: the
// provider has no sandbox, so every one of these moves real money or real
// personal data, and a testnet session is refused with `mainnet_only`.
registry.registerPath({
  method: "post",
  path: "/ngn/customers",
  summary: "Provision a naira-rail customer",
  description:
    "One-time per person, not per order. Safe to call again with the same " +
    "`customerRef`: the existing customer comes back with `created: false`, " +
    "unchanged — a repeat with different details keeps the first ones. " +
    "Persist the returned `customerRef`; when the email already belongs to " +
    "another reference, that reference is returned with " +
    "`reusedExistingRef: true` and is the one every later call must use.",
  request: {
    body: { content: { "application/json": { schema: ngnProvisionCustomerBodySchema } } },
  },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: ngnProvisionCustomerResponseSchema } },
    },
    ...ngnErrorResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/ngn/customers/kyc",
  summary: "Verify a customer by NIN",
  description:
    "Once per person, ever: a NIN that has verified one customer cannot " +
    "verify a second. The NIN is handed straight to the provider — never " +
    "stored, never logged, never returned. An 11-digit shape check runs " +
    "here first, so an obvious typo is refused without spending a " +
    "rate-limited verification attempt.",
  request: {
    body: { content: { "application/json": { schema: ngnCustomerKycBodySchema } } },
  },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: ngnCustomerKycResponseSchema } },
    },
    ...ngnErrorResponses,
    400: { description: "Bad Request (invalid_request, or invalid_nin_format when the NIN is not 11 digits; also mainnet_only on a testnet session)", content: { "application/json": { schema: railErrorResponseSchema } } },
    409: { description: "This NIN has already verified a customer (code: nin_already_used)", content: { "application/json": { schema: railErrorResponseSchema } } },
    422: { description: "Identity verification failed (code: nin_verification_failed)", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/ngn/onramp/rate",
  summary: "Current naira rate for a coin",
  description:
    "Naira per one unit of `coin`. The path says onramp; the side of the " +
    "provider's book depends on the coin — `xlm` from the buy side, `usdc` " +
    "from the sell side, because a bill is the only thing USDC buys here. " +
    "Fetch immediately before creating an order and pass that value through.",
  request: { query: ngnOnrampRateQuerySchema },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: ngnOnrampRateResponseSchema } },
    },
    ...ngnErrorResponses,
    400: { description: "Bad Request (invalid_coin when `coin` is missing or not xlm/usdc; also mainnet_only on a testnet session)", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/ngn/onramp/orders",
  summary: "Create an onramp order (naira in, crypto out)",
  description:
    "Returns the bank account to transfer `amountNgn` into; the crypto is " +
    "delivered to `walletAddress` once the deposit confirms, with nothing " +
    "further to call. Not idempotent: a resubmitted request creates a " +
    "second order, and the unpaid one lapses at `expiresAt`.",
  request: {
    body: { content: { "application/json": { schema: ngnOnrampOrderBodySchema } } },
  },
  responses: {
    200: {
      description: "Order created",
      content: { "application/json": { schema: ngnOnrampOrderResponseSchema } },
    },
    ...ngnErrorResponses,
    422: { description: "The customer has not completed identity verification (code: customer_not_verified)", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/ngn/onramp/orders/{orderId}",
  summary: "Read an onramp order's status",
  description:
    "Both identifiers are required: `orderId` alone reads nothing, and " +
    "another customer's order answers the same 404 as one that does not " +
    "exist. When the provider is unreachable the last recorded status is " +
    "answered instead, marked `stale: true` and without bank details.",
  request: { params: ngnOrderParamsSchema, query: ngnOrderStatusQuerySchema },
  responses: {
    200: {
      description: "OK (live, or stale from our record when the provider is unreachable)",
      content: { "application/json": { schema: ngnOnrampOrderStatusResponseSchema } },
    },
    ...ngnErrorResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/ngn/bills",
  summary: "Create a bill order (crypto out of the wallet)",
  description:
    "Reserves the order and locks the rate; nothing is vended until " +
    "`amountStableCoin` of `coin` arrives at the returned `wallet`. The " +
    "provider settles at whatever amount actually arrives, so the deposit " +
    "must be the amount quoted. Not idempotent: a resubmitted request " +
    "creates a second order, and the unpaid one is never vended.",
  request: {
    body: { content: { "application/json": { schema: ngnBillBodySchema } } },
  },
  responses: {
    200: {
      description: "Order created",
      content: { "application/json": { schema: ngnBillOrderResponseSchema } },
    },
    ...ngnErrorResponses,
    422: { description: "The customer has not completed identity verification (code: customer_not_verified)", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/ngn/bills/{orderId}",
  summary: "Read a bill order's status",
  description:
    "Both identifiers are required: `orderId` alone reads nothing, and " +
    "another customer's order answers the same 404 as one that does not " +
    "exist. `status` is translated for clients, with the provider's raw " +
    "word in `providerStatus`. When the provider is unreachable the last " +
    "recorded status is answered instead, marked `stale: true` and without " +
    "the deposit `wallet`, `description` or `created`.",
  request: { params: ngnOrderParamsSchema, query: ngnOrderStatusQuerySchema },
  responses: {
    200: {
      description: "OK (live, or stale from our record when the provider is unreachable)",
      content: { "application/json": { schema: ngnBillStatusResponseSchema } },
    },
    ...ngnErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/metrics",
  summary: "Prometheus metrics",
  description:
    "Indexer and process metrics in Prometheus text exposition format. Served from " +
    "in-process counters only — no database or RPC call — so it keeps answering while " +
    "the subsystems it reports on are down.",
  responses: {
    200: {
      description: "Prometheus text exposition format",
      content: { "text/plain": { schema: { type: "string" as const } } },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/status",
  summary: "Indexer status",
  request: { query: statusQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: statusResponseSchema } } },
    503: { description: "Database unavailable", content: { "application/json": { schema: errorResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/transfers/incoming/{address}",
  summary: "Incoming transfers",
  request: {
    params: addressPathSchema,
    query: transferQueryOnlySchema,
  },
  responses: transferListResponses,
});

registry.registerPath({
  method: "get",
  path: "/transfers/outgoing/{address}",
  summary: "Outgoing transfers",
  request: {
    params: addressPathSchema,
    query: transferQueryOnlySchema,
  },
  responses: transferListResponses,
});

registry.registerPath({
  method: "get",
  path: "/transfers/address/{address}",
  summary: "All transfers for address",
  request: {
    params: addressPathSchema,
    query: transferQueryOnlySchema,
  },
  responses: transferListResponses,
});

registry.registerPath({
  method: "get",
  path: "/transfers/address/{address}/export.csv",
  summary: "Export transfers to CSV",
  description:
    "Streams up to 10,000 transfers for the address as CSV, read in batches. " +
    "When more rows match than the cap, the response carries X-Truncated: true " +
    "and X-Row-Limit: 10000 so the file never silently stops short.",
  request: {
    params: addressPathSchema,
    query: transferQueryOnlySchema.omit({ limit: true, offset: true, cursor: true, $filter: true, $select: true }),
  },
  responses: {
    200: {
      description: "CSV export",
      headers: {
        "X-Truncated": {
          description: "Present as `true` only when the 10,000-row cap cut the result",
          schema: { type: "string", enum: ["true"] },
        },
        "X-Row-Limit": {
          description: "The row cap the result was cut at; present only with X-Truncated",
          schema: { type: "integer", example: 10000 },
        },
      },
      content: {
        "text/csv": {
          schema: { type: "string", format: "binary" },
        },
      },
    },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/transfers/tx/{txHash}",
  summary: "Transfers by transaction",
  request: { params: txHashParamsSchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: txTransfersResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/summary/{address}",
  summary: "Token summary",
  request: {
    params: addressPathSchema,
    query: summaryQueryOnlySchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: summaryResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/accounts/{address}/summary",
  summary: "Per-asset account summary",
  description:
    "One all-time row per asset the address has ever sent or received, read from a " +
    "materialised rollup. It is not the same answer as GET /summary/{address}, which " +
    "computes over transfer rows and takes a date window: this route has no window to " +
    "filter, so it refuses fromDate and toDate instead of returning all-time totals for " +
    "a request that asked for a month.",
  request: {
    params: addressPathSchema,
    query: accountSummaryQueryOnlySchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: accountSummaryResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/accounts/{address}/balance",
  summary: "Derived token balances",
  description:
    "Per-token balance for an address, derived by summing indexed transfers — not " +
    "a read from chain. Excludes any history before the indexer's start ledger, so " +
    "an address that held a token before then reads low.",
  request: {
    params: addressPathSchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: accountBalanceResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/accounts/{address}/transfers",
  summary: "Account transfers",
  request: {
    params: addressPathSchema,
    query: transferQueryOnlySchema,
  },
  responses: transferListResponses,
});

const webhookLookupLimited = {
  description: "Too many failed webhook requests from this IP (code: veil_rate_limited)",
  content: { "application/json": { schema: errorResponseSchema } },
};

/** What a route answers when it needs the secret of one subscription. */
const webhookOwnerErrorResponses = {
  ...commonErrorResponses,
  401: { description: "No webhook secret was sent (code: unauthorized)", content: { "application/json": { schema: errorResponseSchema } } },
  404: { description: "Unknown id, or a secret that is not the one of this subscription (code: not_found)", content: { "application/json": { schema: errorResponseSchema } } },
  429: webhookLookupLimited,
};

registry.registerPath({
  method: "post",
  path: "/webhooks",
  summary: "Create a webhook subscription",
  description:
    "Open to everybody. Keep the `secret`: it signs the deliveries, and the other webhook routes ask for it as " +
    "`Authorization: Bearer <secret>`. Choose a long random one, such as the output of `openssl rand -hex 32`. " +
    "White space at its start and end is ignored, so one of white space only does not work on those routes.",
  request: {
    body: {
      content: {
        "application/json": {
          schema: webhookCreateBodySchema,
        },
      },
    },
  },
  responses: {
    201: { description: "Created", content: { "application/json": { schema: webhookCreatedResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/webhooks",
  summary: "List webhook subscriptions",
  description:
    "Lists the subscriptions created with the secret in `Authorization: Bearer <secret>`. " +
    "The operator token of the deployment lists all of them. The answer never contains a secret.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: "OK", content: { "application/json": { schema: webhookSubscriptionsResponseSchema } } },
    ...commonErrorResponses,
    401: { description: "No webhook secret was sent, or no subscription was created with it (code: unauthorized)", content: { "application/json": { schema: errorResponseSchema } } },
    429: webhookLookupLimited,
  },
});

registry.registerPath({
  method: "delete",
  path: "/webhooks/{id}",
  summary: "Delete a webhook subscription",
  description:
    "Deletes the subscription and its delivery history. Needs the secret it was created with, as " +
    "`Authorization: Bearer <secret>`.",
  security: [{ bearerAuth: [] }],
  request: {
    params: webhookDeleteParamsSchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: booleanOkResponseSchema } } },
    ...webhookOwnerErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/webhooks/{id}/deliveries",
  summary: "Webhook delivery log",
  description:
    "Needs the secret the subscription was created with, as `Authorization: Bearer <secret>`.",
  security: [{ bearerAuth: [] }],
  request: {
    params: webhookDeliveriesParamsSchema,
    query: webhookDeliveriesQuerySchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: webhookDeliveriesResponseSchema } } },
    ...webhookOwnerErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/host-fn/{contractId}",
  summary: "Host function logs",
  request: {
    params: hostFnParamsSchema,
    query: hostFnQuerySchema.omit({ contractId: true }),
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: hostFnLogsResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/nfts/transfers",
  summary: "NFT transfers",
  request: {
    query: nftTransfersQuerySchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: nftTransfersResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/nfts/owners/{contract}/{token_id}",
  summary: "NFT owner lookup",
  request: {
    params: nftOwnerParamsSchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: nftOwnerResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/assets/popular",
  summary: "Popular assets",
  request: {
    query: popularAssetsQuerySchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: popularAssetsResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/search",
  summary: "Fuzzy search across accounts, assets, and contracts",
  request: {
    query: searchQuerySchema,
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: searchResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/tokens",
  summary: "Cached token metadata",
  description:
    "All tokens the indexer has encountered and cached, on the selected network. " +
    "Served from the in-memory token cache — a token appears here once the indexer " +
    "has seen a transfer of it and resolved its symbol, name and decimals.",
  request: { query: tokensQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: tokensResponseSchema } } },
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/fees",
  summary: "Veil platform fee",
  description:
    "What the wallet should charge on a send, and where to pay it, per asset. The fee " +
    "is collected on-chain in the same transaction as the send; this only tells the " +
    "client the amount, so it can change without shipping an app. Unauthenticated and " +
    "served with `Cache-Control: no-store`, because a stale fee is one the user was " +
    "shown but did not agree to. `enabled: false` means no fee is configured today.",
  request: { query: feesQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: feesResponseSchema } } },
    500: { description: "Internal Server Error", content: { "application/json": { schema: errorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/ops/failures",
  summary: "Recent money-affecting failures (operator view)",
  description:
    "Internal operator endpoint, not part of the public data API. Lists the durable " +
    "records of money-affecting failures — a rejected payout, an order that ended " +
    "failed after the user paid, a webhook reconciliation that gave up — so an " +
    "operator can answer \"what broke today\" without a log search or database " +
    "access. Ordinary validation errors are never recorded here. Supports cursor " +
    "pagination via `before` (passing `nextBefore` from the previous page) and " +
    "filtering by `network`. Requires `Authorization: Bearer <OPS_TOKEN>`; answers " +
    "503 when the deployment has no token configured, and 401 for a missing or " +
    "wrong one. Rows name the rail, the order and what failed, and never carry a NIN.",
  "x-internal": true,
  request: { query: opsFailuresQuerySchema },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: opsFailuresResponseSchema } },
    },
    401: {
      description: "Missing or wrong operator token",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    503: {
      description: "Ops endpoints are not configured on this deployment",
      content: { "application/json": { schema: errorResponseSchema } },
    },
    ...commonErrorResponses,
  },
});

const transferExportResponses = {
  200: {
    description: "File download of the full matching transfer set (no pagination).",
    content: {
      "text/csv": { schema: binaryExportResponseSchema },
      "application/octet-stream": { schema: binaryExportResponseSchema },
    },
  },
  ...commonErrorResponses,
};

registry.registerPath({
  method: "get",
  path: "/transfers.csv",
  summary: "Export all transfers as CSV",
  description:
    "Streams every transfer matching the filters as CSV. No pagination: the " +
    "response is the entire matching set, so narrow it with the ledger or date " +
    "bounds on large deployments.",
  request: { query: transferExportQuerySchema },
  responses: transferExportResponses,
});

registry.registerPath({
  method: "get",
  path: "/transfers.parquet",
  summary: "Export all transfers as Parquet",
  description:
    "Streams every transfer matching the filters as an Apache Parquet file. " +
    "Same filters and streaming behaviour as /transfers.csv.",
  request: { query: transferExportQuerySchema },
  responses: transferExportResponses,
});

// Internal surfaces, kept in the spec for completeness. The provider webhook
// is a signature-verified callback from the payout provider and the offramp
// router is the wallet's own cash-out surface fronting a server-side provider
// API — neither is a public data API, so both carry `x-internal`.
//
// `x-internal` rather than `deprecated`: these routes are live and the wallet
// calls them today. `deprecated` tells every generator and every reader that
// the endpoint is being withdrawn, which would read as cash-out being retired.
const internalDescription =
  "Internal endpoint. Not part of the public data API: " +
  "(provider callback / wallet-only cash-out surface served on behalf of the Veil wallet client).";

// Push admin routes: operator-only, gated behind OPS_TOKEN, mounted without
// cors(). Like the offramp routes they are internal admin surfaces, not public
// data API endpoints.
const pushAdminDescription =
  "Internal endpoint. Not part of the public data API: operator push-sending surface, gated behind OPS_TOKEN. " +
  "Answers 503 `not_configured` when OPS_TOKEN is unset on the deployment.";

const pushNotConfiguredResponse = {
  description: "Ops endpoints are not configured on this deployment (OPS_TOKEN is unset)",
  content: { "application/json": { schema: errorResponseSchema } },
};

registry.registerPath({
  method: "post",
  path: "/ops/push",
  summary: "Send push messages (admin)",
  description: pushAdminDescription,
  "x-internal": true,
  responses: {
    202: { description: "Queued" },
    401: { description: "Unauthorized", content: { "application/json": { schema: errorResponseSchema } } },
    503: pushNotConfiguredResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/ops/push/tokens",
  summary: "Register a push token (admin)",
  description:
    pushAdminDescription +
    " The raw device token is hashed with SHA-256 before storage and is never persisted or echoed back.",
  "x-internal": true,
  request: {
    body: {
      content: {
        "application/json": {
          schema: pushTokenRegistrationSchema,
        },
      },
    },
  },
  responses: {
    200: { description: "Registered (or re-activated)", content: { "application/json": { schema: { type: "object" } } } },
    400: { description: "Bad Request", content: { "application/json": { schema: errorResponseSchema } } },
    401: { description: "Unauthorized", content: { "application/json": { schema: errorResponseSchema } } },
    503: pushNotConfiguredResponse,
  },
});

registry.registerPath({
  method: "get",
  path: "/ops/push/tickets",
  summary: "List push tickets (admin audit)",
  description: pushAdminDescription,
  "x-internal": true,
  responses: {
    200: { description: "OK", content: { "application/json": { schema: { type: "object" } } } },
    401: { description: "Unauthorized", content: { "application/json": { schema: errorResponseSchema } } },
    503: pushNotConfiguredResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "delete",
  path: "/ops/push/tokens/{tokenhash}",
  summary: "Mark a push token inactive (admin)",
  description: pushAdminDescription,
  "x-internal": true,
  responses: {
    200: { description: "OK", content: { "application/json": { schema: { type: "object" } } } },
    401: { description: "Unauthorized", content: { "application/json": { schema: errorResponseSchema } } },
    503: pushNotConfiguredResponse,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/webhooks/linq",
  summary: "Payout webhook (provider callback)",
  description: internalDescription,
  "x-internal": true,
  responses: {
    200: { description: "Acknowledged", content: { "application/json": { schema: linqWebhookAckResponseSchema } } },
    401: { description: "Invalid signature", content: { "application/json": { schema: errorResponseSchema } } },
    400: { description: "Unrecognised event", content: { "application/json": { schema: errorResponseSchema } } },
  },
});

const internalErrorResponses = {
  400: { description: "Bad Request", content: { "application/json": { schema: railErrorResponseSchema } } },
  404: { description: "Not Found", content: { "application/json": { schema: railErrorResponseSchema } } },
  429: { description: "Rate limited (this deployment's or the provider's — the `code` says which)", content: { "application/json": { schema: railErrorResponseSchema } } },
  500: { description: "Internal Server Error", content: { "application/json": { schema: railErrorResponseSchema } } },
  502: { description: "Payout provider error", content: { "application/json": { schema: railErrorResponseSchema } } },
  503: { description: "Offramp not configured on this deployment", content: { "application/json": { schema: railErrorResponseSchema } } },
};

registry.registerPath({
  method: "get",
  path: "/offramp/availability",
  summary: "Is cash-out enabled on this deployment",
  description:
    internalDescription +
    " Answers the availability question without pricing anything: it makes no provider call, so it costs none of the shared rate allowance.",
  "x-internal": true,
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: offrampAvailabilityResponseSchema } },
    },
    400: { description: "Bad Request", content: { "application/json": { schema: railErrorResponseSchema } } },
    404: { description: "Not Found", content: { "application/json": { schema: railErrorResponseSchema } } },
    500: { description: "Internal Server Error", content: { "application/json": { schema: railErrorResponseSchema } } },
    // No 502: nothing here reaches the provider. 503 is the answer a client
    // hides its cash-out CTA on, so it is the one that has to be documented.
    503: { description: "Offramp not configured on this deployment", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/offramp/rate",
  summary: "Indicative naira-per-coin rate",
  description: internalDescription,
  "x-internal": true,
  request: { query: offrampRateQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: offrampRateResponseSchema } } },
    ...internalErrorResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/offramp/verify-bank",
  summary: "Verify a bank account before creating an order",
  description: internalDescription,
  "x-internal": true,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: offrampVerifyBankBodySchema } },
    },
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: offrampVerifiedBankSchema } } },
    ...internalErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/offramp/trustline",
  summary: "Check a refund address holds a USDC trustline",
  description: internalDescription,
  "x-internal": true,
  request: { query: offrampTrustlineQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: offrampTrustlineResponseSchema } } },
    ...internalErrorResponses,
  },
});

registry.registerPath({
  method: "post",
  path: "/offramp/orders",
  summary: "Create a cash-out order",
  description: internalDescription,
  "x-internal": true,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: offrampOrderBodySchema } },
    },
  },
  responses: {
    201: { description: "Order created", content: { "application/json": { schema: offrampOrderResponseSchema } } },
    200: { description: "Replayed existing order (same idempotencyKey)", content: { "application/json": { schema: offrampOrderResponseSchema } } },
    409: { description: "Idempotency conflict — same key but different request details (code: idempotency_conflict)", content: { "application/json": { schema: railErrorResponseSchema } } },
    ...internalErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/offramp/orders/{orderId}",
  summary: "Get the status of a cash-out order",
  description: internalDescription,
  "x-internal": true,
  security: [{ bearerAuth: [] }],
  request: { params: offrampOrderParamsSchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: offrampOrderStatusResponseSchema } } },
    400: { description: "Bad Request", content: { "application/json": { schema: railErrorResponseSchema } } },
    401: { description: "Order access token required (code: unauthorized)", content: { "application/json": { schema: railErrorResponseSchema } } },
    404: { description: "Unknown order id, malformed id, or token that does not match (code: order_not_found)", content: { "application/json": { schema: railErrorResponseSchema } } },
    429: { description: "Too many failed lookups from this IP (code: veil_rate_limited)", content: { "application/json": { schema: railErrorResponseSchema } } },
    500: { description: "Internal Server Error", content: { "application/json": { schema: railErrorResponseSchema } } },
    502: { description: "Payout provider error", content: { "application/json": { schema: railErrorResponseSchema } } },
    503: { description: "Offramp not configured on this deployment", content: { "application/json": { schema: railErrorResponseSchema } } },
  },
});

registry.registerComponent("securitySchemes", "bearerAuth", { type: "http", scheme: "bearer" });

registry.registerPath({
  method: "get",
  path: "/fees/report",
  summary: "Platform fees charged, per UTC day and asset, with the policy behind them",
  description:
    "Internal endpoint. Not part of the public data API: an operator report over the fee " +
    "ledger, behind the VEIL_FEE_REPORT_TOKEN bearer token. Nothing in it identifies a person.",
  "x-internal": true,
  security: [{ bearerAuth: [] }],
  request: { query: feeReportQuerySchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: feeReportResponseSchema } } },
    400: { description: "Bad date range", content: { "application/json": { schema: errorResponseSchema } } },
    401: { description: "Missing or wrong report token", content: { "application/json": { schema: errorResponseSchema } } },
    500: { description: "The fee ledger could not be read", content: { "application/json": { schema: errorResponseSchema } } },
    503: { description: "Fee reporting is not configured on this deployment", content: { "application/json": { schema: errorResponseSchema } } },
  },
});

const discordDescription =
  "Internal endpoint. Not part of the public data API: it belongs to the Veil Discord roles bot. " +
  "Answers 503 unless the deployment has a Discord application configured. ";

const discordError = (description: string) => ({
  description,
  content: { "application/json": { schema: discordErrorResponseSchema } },
});

registry.registerPath({
  method: "post",
  path: "/discord/interactions",
  summary: "Discord interaction callback",
  description:
    discordDescription +
    "Called by Discord when a member uses a command or presses a button. Every request is " +
    "verified against the application's Ed25519 public key; anything else is answered 401.",
  "x-internal": true,
  responses: {
    200: { description: "Interaction response", content: { "application/json": { schema: discordInteractionResponseSchema } } },
    400: discordError("Unreadable interaction"),
    401: discordError("Invalid request signature"),
    503: discordError("Discord is not configured on this deployment"),
  },
});

registry.registerPath({
  method: "get",
  path: "/discord/link/{code}",
  summary: "Which Discord member a link code belongs to",
  description:
    discordDescription +
    "Lets the wallet show whose Discord account is about to be linked before the member " +
    "approves. Returns no wallet address and cannot be used to look one up.",
  "x-internal": true,
  request: { params: discordLinkCodeParamsSchema },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: discordLinkCodeResponseSchema } } },
    410: discordError("The code is unknown, used, or has run out"),
    503: discordError("Discord is not configured on this deployment"),
  },
});

registry.registerPath({
  method: "post",
  path: "/discord/link",
  summary: "Prove a Veil wallet belongs to a Discord member",
  description:
    discordDescription +
    "The wallet's passkey (and the spending account's key, when sent) sign a statement naming " +
    "the code, the Discord member and the addresses. The passkey must be a signer the wallet " +
    "contract lists and the contract must run Veil's wallet code. On success the member's " +
    "roles are set. The response never contains an address.",
  "x-internal": true,
  request: {
    body: { content: { "application/json": { schema: discordLinkRequestSchema } } },
  },
  responses: {
    200: { description: "Linked", content: { "application/json": { schema: discordLinkResponseSchema } } },
    400: discordError("An address is missing or not valid"),
    401: discordError("A signature did not check out, or the address is not a Veil wallet"),
    409: discordError("The network has no record of the wallet (it may have been archived)"),
    410: discordError("The code is unknown, used, or has run out"),
    503: discordError("Discord is not configured, or the network could not be read"),
  },
});

if (getOhlcRefreshIntervalMs() !== undefined) {
  registry.registerPath({
    method: "get",
    path: "/candles/{bucket}/{contractId}",
    summary: "OHLC candles for a token contract (single-network deployments only)",
    request: {
      params: candlesParamsSchema,
      query: candlesQuerySchema,
    },
    responses: {
      200: { description: "OK", content: { "application/json": { schema: candlesResponseSchema } } },
      ...commonErrorResponses,
    },
  });
}

registry.registerPath({
  method: "get",
  path: "/stealth/announcements",
  summary: "Stealth payment announcement feed",
  description:
    "Queries stealth payment announcements by ledger range, filterable by a 1-byte view tag. Requests containing viewing keys, meta-addresses, or candidate recipient addresses are rejected to preserve receiver anonymity.",
  request: {
    query: announcementsQuerySchema,
  },
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: announcementsResponseSchema } },
    },
    ...commonErrorResponses,
  },
});

const generator = new OpenApiGeneratorV3(registry.definitions);
const document = generator.generateDocument({
  openapi: "3.0.3",
  info: {
    title: "Wraith API",
    version: "1.0.0",
    description: "REST API documentation for the Wraith token transfer indexer.",
    license: {
      name: "MIT",
      url: "https://opensource.org/licenses/MIT",
    },
  },
  servers: [
    {
      url: "http://127.0.0.1:3000",
      description: "Local development server",
    },
  ],
});

export function buildOpenApiDocument(): typeof document {
  return document;
}

// Write only when run as a script (npm run docs:openapi). Importing the
// builder from tests must not overwrite the committed spec files — the
// openapiCoverage test compares them against the generated output to catch
// drift, which would be tautological if the import itself refreshed them.
if (require.main === module) {
  const outputFiles = [
    path.resolve(process.cwd(), "openapi.json"),
    path.resolve(process.cwd(), "docs", "openapi.json"),
  ];

  for (const filePath of outputFiles) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  }

  console.log(`Wrote OpenAPI document to ${outputFiles.join(" and ")}`);
}

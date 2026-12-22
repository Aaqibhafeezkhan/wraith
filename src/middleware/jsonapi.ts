import { Request, Response, NextFunction } from "express";

const JSON_API_MEDIA_TYPE = "application/vnd.api+json";

function isJsonApiRequest(req: Request): boolean {
  const accept = req.headers.accept;
  if (!accept) return false;
  const types = Array.isArray(accept)
    ? accept
    : accept.split(",").map((t) => t.trim().split(";")[0].trim());
  return types.includes(JSON_API_MEDIA_TYPE);
}

type JsonApiResource = {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, JsonApiResourceIdentifier | JsonApiResourceIdentifier[]>;
};

type JsonApiResourceIdentifier = {
  id: string;
  type: string;
};

type JsonApiResponse = {
  data?: JsonApiResource | JsonApiResource[] | null;
  meta?: Record<string, unknown>;
  links?: Record<string, string>;
  errors?: JsonApiError[];
};

type JsonApiError = {
  status?: string;
  code?: string;
  title: string;
  detail?: string;
};

/**
 * The resource type for a route, from the route alone (#397).
 *
 * Segment-aware, and the account sub-routes are matched before anything
 * generic: `/accounts/:address/summary` is an `account-summary`, not the
 * `token-summary` of `/summary/:address`, and `/accounts/:address/balance`
 * is an `account-balance`, not whichever type a body-shape guess lands on.
 * Body shape only decides how a response is laid out (collection or single
 * resource) and supplies a fallback type for routes with no entry here.
 */
function determineResourceType(endpoint: string): string | null {
  const segments = endpoint.split("/").filter(Boolean);
  if (segments[0] === "accounts" && segments.length >= 3) {
    if (segments[2] === "summary") return "account-summary";
    if (segments[2] === "balance") return "account-balance";
    if (segments[2] === "transfers") return "transfer";
  }
  if (segments[0] === "transfers") return "transfer";
  if (segments[0] === "summary") return "token-summary";
  if (segments[0] === "assets" && segments[1] === "popular") return "popular-asset";
  if (segments[0] === "nfts" && segments[1] === "transfers") return "nft-transfer";
  if (segments[0] === "nfts" && segments[1] === "owners") return "nft-owner";
  if (segments[0] === "status") return "status";
  if (segments[0] === "healthz") return "health";
  if (segments[0] === "readyz") return "readiness";
  return null;
}

function toResourceId(record: Record<string, unknown>, type: string): string {
  switch (type) {
    case "transfer":
    case "nft-transfer":
      return String((record as { eventId?: unknown }).eventId ?? record.id ?? "");
    case "token-summary":
    case "account-summary":
    case "account-balance":
    case "popular-asset":
      // One resource per token, so the contract is the id. `address` is the
      // fallback for a single-resource body, which has no contract of its own.
      return String(
        (record as { contractId?: unknown }).contractId ??
          (record as { address?: unknown }).address ??
          "",
      );
    case "nft-owner":
      return `${String((record as { contract?: unknown }).contract ?? "")}-${String((record as { token_id?: unknown }).token_id ?? record.tokenId ?? "")}`;
    default:
      return String(record.id ?? record.contractId ?? "");
  }
}

function recordToResource(record: Record<string, unknown>, type: string): JsonApiResource {
  const { id, ...attributes } = record;
  const resourceId = toResourceId(record, type);

  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value instanceof Date) {
      normalized[key] = value.toISOString();
    } else if (typeof value === "bigint") {
      normalized[key] = value.toString();
    } else {
      normalized[key] = value;
    }
  }

  const resource: JsonApiResource = {
    id: resourceId,
    type,
    attributes: normalized,
  };

  return resource;
}

function normalizeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** Everything beside the collection itself describes the response: `meta`. */
function collectionMeta(body: Record<string, unknown>, collectionKey: string): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key !== collectionKey) meta[key] = normalizeValue(value);
  }
  return meta;
}

function transformTransfersResponse(body: { transfers: Record<string, unknown>[]; total?: number; hasMore?: boolean; limit?: number; offset?: number; nextCursor?: string | null }, type: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const data = body.transfers.map((t) => recordToResource(t as Record<string, unknown>, type));
  const meta: Record<string, unknown> = {};
  if (typeof body.total === "number") meta.total = body.total;
  if (typeof body.hasMore === "boolean") meta.hasMore = body.hasMore;
  if (typeof body.limit === "number") meta.limit = body.limit;
  if (typeof body.offset === "number") meta.offset = body.offset;
  if (body.nextCursor) meta.nextCursor = body.nextCursor;
  return { data, meta };
}

/**
 * The summary handler stringifies its window before answering
 * (`fromDate?.toISOString() ?? null` in `src/routes/transfers.ts`), so the
 * values arriving here are ISO strings or null, not Dates. Calling
 * `toISOString()` on them again threw and turned every windowed summary
 * into a 500 under JSON:API content negotiation (#397). Accept both.
 */
function serializeWindowDate(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function transformSummaryResponse(body: { address?: unknown; window?: unknown; tokens: Record<string, unknown>[] }, type: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const data = body.tokens.map((t) => recordToResource(t as Record<string, unknown>, type));
  const window =
    body.window && typeof body.window === "object"
      ? (body.window as Record<string, unknown>)
      : {};
  const meta: Record<string, unknown> = {};
  if (body.address !== undefined) meta.address = body.address;
  meta.window = {
    fromDate: serializeWindowDate(window.fromDate),
    toDate: serializeWindowDate(window.toDate),
  };
  return { data, meta };
}

/**
 * An `assets` array is not by itself a popular-assets answer: the account
 * summary answers `{ address, assets }` and was labelled `popular-asset`
 * with its address dropped (#397). The type comes from the route; whatever
 * sits beside the array (`address`, or `window`/`by`/pagination) is meta.
 */
function transformAssetsResponse(body: Record<string, unknown> & { assets: Record<string, unknown>[] }, type: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const data = body.assets.map((a) => recordToResource(a as Record<string, unknown>, type));
  return { data, meta: collectionMeta(body, "assets") };
}

function transformBalancesResponse(body: Record<string, unknown> & { balances: Record<string, unknown>[] }, type: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const data = body.balances.map((b) => recordToResource(b as Record<string, unknown>, type));
  return { data, meta: collectionMeta(body, "balances") };
}

function transformNftOwnerResponse(body: { contract: string; token_id: string; owner?: string; metadata?: { name: string | null; tokenUri: string | null } | null }): { data: JsonApiResource | null; meta: Record<string, unknown> } {
  const data = body.owner
    ? recordToResource({ ...body, id: `${body.contract}-${body.token_id}` } as Record<string, unknown>, "nft-owner")
    : null;
  const meta = {
    contract: body.contract,
    token_id: body.token_id,
  };
  return { data, meta };
}

function transformSimpleResponse(body: Record<string, unknown>, type: string | null): { data: JsonApiResource; meta: Record<string, unknown> } {
  if (type) {
    return { data: recordToResource(body, type), meta: {} };
  }
  return { data: { id: "1", type: "generic", attributes: body }, meta: {} };
}

export function jsonApiMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === "GET" && isJsonApiRequest(req)) {
    const originalJson = res.json.bind(res);
    // Captured now, not read back inside `res.json`: Express trims the mount
    // prefix from `req.url` as the request descends into a router, so by the
    // time a handler answers, `req.path` for `/accounts/:address/balance` is
    // `/:address/balance` and the route that decides the resource type is
    // gone (#397). Root-mounted routers never showed it.
    const endpoint = req.path;

    res.json = (function (this: Response, body: unknown): Response {
      const statusCode = res.statusCode || 200;
      const jsonApiBody = transformToJsonApi(body, endpoint, statusCode);
      this.setHeader("Content-Type", JSON_API_MEDIA_TYPE);
      return originalJson(jsonApiBody);
    }).bind(res) as typeof res.json;
  }
  next();
}

/**
 * Fields the stale-read middleware in `api.ts` writes onto a body.
 *
 * That middleware is mounted after this one, so its `res.json` wrapper runs
 * first and hands us a body that already carries them. Left alone they were
 * dropped from every collection (the transforms below only read the list) and
 * filed as resource attributes everywhere else, so a JSON:API client could not
 * tell it was reading data from an outage. They describe the response, not a
 * resource, which in JSON:API is what `meta` is for.
 */
const STALE_READ_KEYS = ["stale", "as_of_ledger", "indexer_running"] as const;

const TOP_LEVEL_KEYS = new Set(["data", "errors", "meta", "links", "jsonapi", "included"]);

/** A body that is already a JSON:API document is passed on as it is. */
function isJsonApiDocument(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body);
  if (keys.length === 0) return false;
  if (!keys.every((k) => TOP_LEVEL_KEYS.has(k))) return false;
  return "data" in body || Array.isArray(body.errors);
}

export function transformToJsonApi(body: unknown, endpoint: string, statusCode: number = 200): JsonApiResponse {
  if (!body || typeof body !== "object") {
    return { data: null };
  }

  if (Array.isArray(body)) {
    const type = determineResourceType(endpoint) ?? "generic";
    return {
      data: body
        .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
        .map((item) => recordToResource(item, type)),
    };
  }

  const record = body as Record<string, unknown>;
  if (isJsonApiDocument(record)) return record as JsonApiResponse;

  const staleMeta: Record<string, unknown> = {};
  const bodyRecord: Record<string, unknown> = { ...record };
  for (const key of STALE_READ_KEYS) {
    if (key in bodyRecord) {
      staleMeta[key] = bodyRecord[key];
      delete bodyRecord[key];
    }
  }

  const doc = transformBody(bodyRecord, endpoint, statusCode);
  if (Object.keys(staleMeta).length > 0 && !doc.errors) {
    doc.meta = { ...(doc.meta ?? {}), ...staleMeta };
  }
  return doc;
}

function transformBody(bodyRecord: Record<string, unknown>, endpoint: string, statusCode: number): JsonApiResponse {
  // Route first: it decides the resource type. Body shape second: it decides
  // the layout, and only supplies a type for routes with no entry of their own.
  const routeType = determineResourceType(endpoint);

  if (bodyRecord.error) {
    // The plain body is `{ error, code }` and clients branch on the code
    // (`rate_out_of_date`, `invalid_request`, ...). Dropping it left a
    // JSON:API client with prose it must never match on (#397).
    const code =
      typeof bodyRecord.code === "string" && bodyRecord.code ? bodyRecord.code : undefined;
    return {
      errors: [{
        status: String(statusCode),
        ...(code ? { code } : {}),
        title: "Error",
        detail: String(bodyRecord.error),
      }],
    };
  }

  if (bodyRecord.transfers && Array.isArray(bodyRecord.transfers)) {
    return transformTransfersResponse(bodyRecord as { transfers: Record<string, unknown>[]; total?: number; hasMore?: boolean; limit?: number; offset?: number; nextCursor?: string | null }, routeType ?? "transfer") as unknown as JsonApiResponse;
  }

  if (bodyRecord.tokens && Array.isArray(bodyRecord.tokens)) {
    return transformSummaryResponse(bodyRecord as { address?: unknown; window?: unknown; tokens: Record<string, unknown>[] }, routeType ?? "token-summary") as unknown as JsonApiResponse;
  }

  if (bodyRecord.assets && Array.isArray(bodyRecord.assets)) {
    return transformAssetsResponse(bodyRecord as Record<string, unknown> & { assets: Record<string, unknown>[] }, routeType ?? "popular-asset") as unknown as JsonApiResponse;
  }

  if (bodyRecord.balances && Array.isArray(bodyRecord.balances)) {
    return transformBalancesResponse(bodyRecord as Record<string, unknown> & { balances: Record<string, unknown>[] }, routeType ?? "account-balance") as unknown as JsonApiResponse;
  }

  if (bodyRecord.contract && bodyRecord.token_id) {
    return transformNftOwnerResponse(bodyRecord as { contract: string; token_id: string; owner?: string; metadata?: { name: string | null; tokenUri: string | null } | null }) as unknown as JsonApiResponse;
  }

  return transformSimpleResponse(bodyRecord, routeType) as unknown as JsonApiResponse;
}

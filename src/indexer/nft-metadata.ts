/**
 * Bounded NFT metadata enrichment (#205).
 *
 * Metadata is enrichment; transfers are the product. Looking metadata up one
 * token at a time meant a batch of N new tokens cost N serial round trips
 * before the poll cycle could advance. This runs the lookups through a small
 * worker pool and caps the total time a cycle may spend on them.
 *
 * Guarantees:
 *  - at most `concurrency` lookups are in flight at once;
 *  - no lookup starts after the budget is spent, and an in-flight lookup that
 *    outlives the budget is abandoned, so the caller returns within roughly
 *    `budgetMs` no matter how slow the source is;
 *  - a token's failure (cache read, fetch or upsert) never affects another;
 *  - tokens that were skipped or timed out are NOT written, so they stay
 *    uncached and are retried on a later cycle;
 *  - a fetch that learned nothing (`null` — the call could not be made) is
 *    likewise NOT written: saving it would record a failure as the answer
 *    "this token has no metadata", permanently;
 *  - an already-stored empty row (no name, no URI) counts as cached only
 *    until it is {@link NFT_METADATA_EMPTY_RETRY_AGE_MS} old, after which it
 *    is retried once — legacy empty rows written by past failures get
 *    another chance, while a contract that truly has no metadata is not
 *    asked on every batch.
 */

export interface NftMetadataPayload {
  name?: string;
  tokenUri?: string;
}

export interface NftMetadataItem<K = unknown> {
  contractId: string;
  tokenId: string;
  /** Opaque handle passed back to `fetch` (the token id ScVal in production). */
  key: K;
}

/** A stored metadata row, as read back from the cache. */
export interface CachedNftMetadata {
  name?: string | null;
  tokenUri?: string | null;
  fetchedAt?: Date | string | null;
}

export interface NftMetadataDeps<K = unknown> {
  /** Resolves the stored row for the token, or null when there is none. */
  getCached: (
    contractId: string,
    tokenId: string,
  ) => Promise<CachedNftMetadata | null | undefined>;
  /**
   * Resolves the fetched payload, or `null` when nothing was learned (the
   * lookup could not be made). `null` is never written.
   */
  fetch: (contractId: string, key: K) => Promise<NftMetadataPayload | null>;
  upsert: (contractId: string, tokenId: string, meta: NftMetadataPayload) => Promise<unknown>;
}

export interface NftMetadataOptions {
  concurrency?: number;
  budgetMs?: number;
  /** Age after which a stored empty row is retried. Defaults to one day. */
  emptyRetryAgeMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  onError?: (message: string, err: unknown) => void;
}

export interface NftMetadataResult {
  /** Unique tokens considered. */
  unique: number;
  /** Already cached, nothing to do. */
  cached: number;
  /** Fetched and stored. */
  stored: number;
  /** Failed individually (cache read, fetch or upsert threw). */
  failed: number;
  /**
   * Not stored — the cycle budget ran out, or the fetch learned nothing.
   * Either way the token is retried on a later cycle.
   */
  deferred: number;
}

export const DEFAULT_NFT_METADATA_CONCURRENCY = 8;
export const DEFAULT_NFT_METADATA_BUDGET_MS = 10_000;

/**
 * How long a stored empty row (no name, no URI) is trusted before the token
 * is looked up again. One day: long enough that a contract with genuinely
 * no metadata is not asked on every batch, short enough that rows emptied
 * by a past failure heal without manual intervention.
 */
export const NFT_METADATA_EMPTY_RETRY_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a stored row settles the token for now. A row with a name or a URI
 * always does. An empty row does only while it is younger than the retry
 * age; an empty row with no usable `fetchedAt` is treated as stale, since
 * its age cannot be shown to be within the window.
 */
export function isCachedNftMetadata(
  row: CachedNftMetadata | null | undefined,
  nowMs: number,
  emptyRetryAgeMs: number = NFT_METADATA_EMPTY_RETRY_AGE_MS,
): boolean {
  if (!row) return false;
  if (row.name || row.tokenUri) return true;
  const fetchedAtMs =
    row.fetchedAt instanceof Date ? row.fetchedAt.getTime() : Date.parse(row.fetchedAt ?? "");
  if (!Number.isFinite(fetchedAtMs)) return false;
  return nowMs - fetchedAtMs <= emptyRetryAgeMs;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Read NFT_METADATA_CONCURRENCY / NFT_METADATA_BUDGET_MS, ignoring junk. */
export function resolveNftMetadataOptions(): Required<Pick<NftMetadataOptions, "concurrency" | "budgetMs">> {
  return {
    concurrency: positiveInt(process.env.NFT_METADATA_CONCURRENCY, DEFAULT_NFT_METADATA_CONCURRENCY),
    budgetMs: positiveInt(process.env.NFT_METADATA_BUDGET_MS, DEFAULT_NFT_METADATA_BUDGET_MS),
  };
}

const TIMED_OUT = Symbol("timed-out");

/** Race `p` against `ms`, clearing the timer either way. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(ms, 0));
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export async function enrichNftMetadata<K>(
  items: ReadonlyArray<NftMetadataItem<K>>,
  deps: NftMetadataDeps<K>,
  opts: NftMetadataOptions = {},
): Promise<NftMetadataResult> {
  const defaults = resolveNftMetadataOptions();
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? defaults.concurrency));
  const budgetMs = opts.budgetMs ?? defaults.budgetMs;
  const emptyRetryAgeMs = opts.emptyRetryAgeMs ?? NFT_METADATA_EMPTY_RETRY_AGE_MS;
  const now = opts.now ?? Date.now;
  const onError = opts.onError ?? (() => {});

  // One lookup per unique (contract, token) pair.
  const seen = new Set<string>();
  const unique: Array<NftMetadataItem<K>> = [];
  for (const item of items) {
    const id = `${item.contractId}:${item.tokenId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(item);
  }

  const result: NftMetadataResult = { unique: unique.length, cached: 0, stored: 0, failed: 0, deferred: 0 };
  const deadline = now() + budgetMs;
  let next = 0;

  async function processOne(item: NftMetadataItem<K>): Promise<void> {
    const remaining = () => deadline - now();
    try {
      const cached = await withTimeout(deps.getCached(item.contractId, item.tokenId), remaining());
      if (cached === TIMED_OUT) { result.deferred++; return; }
      if (isCachedNftMetadata(cached, now(), emptyRetryAgeMs)) { result.cached++; return; }

      const meta = await withTimeout(deps.fetch(item.contractId, item.key), remaining());
      if (meta === TIMED_OUT) { result.deferred++; return; }
      // Nothing was learned: write no row, so the token stays uncached (or
      // keeps its stale empty row) and is retried on a later cycle.
      if (meta === null) { result.deferred++; return; }

      const stored = await withTimeout(deps.upsert(item.contractId, item.tokenId, meta), remaining());
      if (stored === TIMED_OUT) { result.deferred++; return; }
      result.stored++;
    } catch (err) {
      result.failed++;
      onError("NFT metadata lookup failed", err);
    }
  }

  async function worker(): Promise<void> {
    while (next < unique.length) {
      const item = unique[next++];
      if (now() >= deadline) { result.deferred++; continue; }
      await processOne(item);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return result;
}

import "dotenv/config";
import { createSourceSwitcherWithConfig, type SourceSwitcher } from "../indexer/sources";
import { validateNetworkConfig } from "../rpc";
import {
  getBackfillCursor,
  setBackfillCursor,
  clearBackfillCursor,
  prisma,
} from "../db";
import type { Network } from "../network";
import { resolveNetwork, isNetwork } from "../network";
import { resolveWatchedContractIds } from "../indexer";
import { resolveLpPoolIds, loadKnownLpPools } from "../indexer/lp-shares";
import { initTokenCache } from "../tokenCache";
import { processEventBatch, batchTotal, type BatchContext } from "../indexer/batch";
import { readLimitEnv } from "../utils/env";

const DEFAULT_CHUNK_SIZE = 64;
const DEFAULT_CONCURRENCY = 4;
/** Total attempts per chunk (initial try + retries) before the run stops. */
const DEFAULT_MAX_CHUNK_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;

/** Upper bound for parallel backfill chunks, shared with the CLI validation. */
export const MAX_BACKFILL_CONCURRENCY = 64;

function assertValidChunkSize(chunkSize: number): void {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError(
      `chunkSize must be a whole number of at least 1 (got ${String(chunkSize)}).`,
    );
  }
}

function assertValidConcurrency(concurrency: number): void {
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_BACKFILL_CONCURRENCY
  ) {
    throw new RangeError(
      `concurrency must be a whole number between 1 and ${MAX_BACKFILL_CONCURRENCY} ` +
        `(got ${String(concurrency)}).`,
    );
  }
}

const BATCH_SIZE = readLimitEnv("EVENTS_BATCH_SIZE", {
  defaultValue: 10_000,
  min: 1,
  max: 10_000,
  // `../indexer`, imported above, reads the same setting and writes the warning.
  warn: () => {},
});

export interface BackfillOptions {
  fromLedger: number;
  toLedger: number;
  /** Target chain to backfill; defaults to `STELLAR_NETWORK` via `resolveNetwork`. */
  network?: Network;
  chunkSize?: number;
  concurrency?: number;
  signal?: AbortSignal;
  force?: boolean;
  /** Explicit contract watch-list override (`--contracts <id,id>`). */
  contracts?: string[];
  /**
   * Emit live WebSocket/GraphQL/webhook notifications for backfilled records.
   * Defaults to `false` so historical catch-up never replays old transfers as new.
   */
  notifyLive?: boolean;
  /** Total attempts per chunk before giving up (default 3). */
  maxChunkAttempts?: number;
  /** Pause between chunk attempts in ms, doubling each retry (default 1000). */
  retryDelayMs?: number;
}

export interface Chunk {
  start: number;
  end: number;
}

export function chunkRange(from: number, to: number, chunkSize: number): Chunk[] {
  assertValidChunkSize(chunkSize);
  if (from >= to) return [];
  const chunks: Chunk[] = [];
  for (let i = from; i < to; i += chunkSize) {
    chunks.push({ start: i, end: Math.min(i + chunkSize, to) });
  }
  return chunks;
}

/**
 * Resolve the contract IDs a backfill will request for `network`.
 *
 * Uses the live indexer's own `resolveWatchedContractIds(network)` unless the
 * caller supplied an explicit `override` (`--contracts <id,id>`). Refuses an
 * empty watch list in both cases: `fetchEvents` omits the contract filter when
 * handed `[]`, which would pull every contract event on the chain.
 */
export function resolveBackfillContractIds(
  network: Network,
  override?: string[],
): string[] {
  const ids =
    override !== undefined
      ? [...new Set(override.map((s) => s.trim()).filter(Boolean))]
      : resolveWatchedContractIds(network);

  if (ids.length === 0) {
    const suffix = network.toUpperCase();
    throw new Error(
      `[backfill/${network}] No contracts to watch on ${network}. ` +
        `Set SAC_CONTRACT_IDS_${suffix} and/or NFT_CONTRACT_IDS_${suffix} ` +
        `(or pass --contracts <id,id>). An empty watch list is refused because ` +
        `it would fetch every contract event on the chain.`,
    );
  }

  return ids;
}

function createSource(network: Network): SourceSwitcher {
  const suffix = network.toUpperCase();
  return createSourceSwitcherWithConfig({
    network,
    horizonUrl: process.env[`HORIZON_URL_${suffix}`] || process.env.HORIZON_URL || undefined,
    horizonEventsPath: process.env.HORIZON_EVENTS_PATH,
    fetchImpl: (globalThis as {
      fetch?: (input: string, init?: Record<string, unknown>) => Promise<{
        ok: boolean; status: number; json(): Promise<unknown>;
      }>;
    }).fetch as (
      input: string,
      init?: { headers?: Record<string, string> }
    ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
  });
}

async function processChunk(
  chunk: Chunk,
  contracts: string[],
  source: SourceSwitcher,
  ctx: BatchContext,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) {
    throw new Error(`[backfill] Chunk ${chunk.start}-${chunk.end} aborted before processing`);
  }

  const { events } = await source.fetchEvents(
    chunk.start,
    chunk.end,
    contracts,
    BATCH_SIZE,
  );

  if (events.length === 0) return 0;

  const relevant = events.filter(
    (e) => e.ledger >= chunk.start && e.ledger < chunk.end,
  );
  if (relevant.length === 0) return 0;

  // A failed insert is a chunk failure: let it throw so the caller can
  // retry the chunk instead of reporting it as zero rows. (Parsing one bad
  // event is already handled inside parseEvents.)
  const result = await processEventBatch(relevant, ctx);
  return batchTotal(result);
}

interface ChunkOutcome {
  rows: number;
  /** Retries needed before success (0 = first try). */
  retries: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Process one chunk, retrying failures a small fixed number of times with a
 * pause. Throws after the last attempt; the raw error is not logged because
 * it may carry an RPC URL or database detail.
 */
async function processChunkWithRetry(
  chunk: Chunk,
  contracts: string[],
  source: SourceSwitcher,
  ctx: BatchContext,
  signal: AbortSignal | undefined,
  maxAttempts: number,
  retryDelayMs: number,
  net: Network,
): Promise<ChunkOutcome> {
  for (let attempt = 1; ; attempt++) {
    try {
      const rows = await processChunk(chunk, contracts, source, ctx, signal);
      return { rows, retries: attempt - 1 };
    } catch {
      if (signal?.aborted || attempt >= maxAttempts) {
        throw new Error(
          `[backfill/${net}] Chunk ${chunk.start}-${chunk.end} failed after ${attempt} attempt(s)`,
        );
      }
      console.error(
        `[backfill/${net}] Chunk ${chunk.start}-${chunk.end} failed (attempt ${attempt}/${maxAttempts}); retrying`,
      );
      await sleep(retryDelayMs * 2 ** (attempt - 1), signal);
    }
  }
}

export async function runBackfill(options: BackfillOptions): Promise<void> {
  const {
    fromLedger,
    toLedger,
    network,
    chunkSize = DEFAULT_CHUNK_SIZE,
    concurrency = DEFAULT_CONCURRENCY,
    signal,
    force,
    notifyLive = false,
    maxChunkAttempts = DEFAULT_MAX_CHUNK_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  } = options;
  const maxAttempts = Math.max(1, Math.floor(maxChunkAttempts));

  assertValidChunkSize(chunkSize);
  assertValidConcurrency(concurrency);

  if (options.network !== undefined && !isNetwork(options.network)) {
    throw new Error(
      `[backfill] Invalid network "${String(options.network)}". Expected "testnet" or "mainnet".`,
    );
  }
  const net = resolveNetwork(options.network);

  validateNetworkConfig([net]);

  const contracts = resolveBackfillContractIds(net, options.contracts);

  let cursor = await getBackfillCursor(net);
  if (cursor) {
    if (cursor.startLedger === fromLedger && cursor.endLedger === toLedger) {
      if (cursor.nextLedger >= toLedger) {
        console.log(`[backfill/${net}] Range already fully processed.`);
        await clearBackfillCursor(net);
        return;
      }
      console.log(
        `[backfill/${net}] Resuming from cursor: nextLedger=${cursor.nextLedger} (${fromLedger} → ${toLedger})`,
      );
    } else if (force) {
      console.log(
        `[backfill/${net}] Forcing new range ${fromLedger}→${toLedger} (cursor was ${cursor.startLedger}→${cursor.endLedger})`,
      );
      cursor = { startLedger: fromLedger, endLedger: toLedger, nextLedger: fromLedger };
    } else {
      console.warn(
        `[backfill/${net}] Existing cursor (${cursor.startLedger}→${cursor.endLedger}) differs from requested range ` +
        `(${fromLedger}→${toLedger}). Use --force to override.`,
      );
      return;
    }
  } else {
    cursor = { startLedger: fromLedger, endLedger: toLedger, nextLedger: fromLedger };
  }

  const chunks = chunkRange(cursor.nextLedger, toLedger, chunkSize);

  if (chunks.length === 0) {
    console.log(`[backfill/${net}] No chunks to process.`);
    await clearBackfillCursor(net);
    return;
  }

  const source = createSource(net);

  await initTokenCache(net).catch(() => undefined);

  const knownLpPools = new Set<string>(resolveLpPoolIds(net));
  try {
    for (const poolId of await loadKnownLpPools(net)) {
      knownLpPools.add(poolId);
    }
  } catch {
    console.error(`[backfill/${net}] Could not seed known LP pools from database`);
  }

  const batchCtx: BatchContext = {
    network: net,
    knownLpPools,
    notifyLive,
  };

  console.log(
    `[backfill/${net}] Processing ${chunks.length} chunks (size=${chunkSize}, concurrency=${concurrency})`,
    `contracts=[${contracts.join(",")}]`,
  );

  let totalInserted = 0;
  let chunksRetried = 0;
  let totalRetries = 0;
  const resumeFrom = cursor.nextLedger;

  for (let i = 0; i < chunks.length; i += concurrency) {
    if (signal?.aborted) {
      console.log(`[backfill/${net}] Aborting — signal received. Cursor left at ledger ${cursor.nextLedger}.`);
      return;
    }

    const wave = chunks.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      wave.map((c) =>
        processChunkWithRetry(c, contracts, source, batchCtx, signal, maxAttempts, retryDelayMs, net),
      ),
    );

    for (const result of settled) {
      if (result.status === "fulfilled") {
        totalInserted += result.value.rows;
        if (result.value.retries > 0) chunksRetried += 1;
        totalRetries += result.value.retries;
      }
    }

    const failedIndex = settled.findIndex((r) => r.status === "rejected");

    if (failedIndex === -1) {
      const lastChunk = wave[wave.length - 1];
      cursor.nextLedger = lastChunk.end;
      await setBackfillCursor(cursor, net);

      const pct = (((lastChunk.end - fromLedger) / (toLedger - fromLedger)) * 100).toFixed(1);
      const waveNum = Math.floor(i / concurrency) + 1;
      console.log(
        `[backfill/${net}] Wave ${waveNum} done — ledger ${lastChunk.end} (${pct}%), ${totalInserted} records inserted`,
      );
      continue;
    }

    // Never move the cursor past a chunk that has not succeeded: advance
    // only over the contiguous successful prefix of this wave, persist the
    // cursor at the failed chunk so a rerun resumes there, then stop.
    // (Chunks after the failure that succeeded will be reprocessed on
    // resume; upserts make that safe.)
    const failedChunk = wave[failedIndex];
    cursor.nextLedger = failedChunk.start;
    await setBackfillCursor(cursor, net);

    if (signal?.aborted) {
      console.log(`[backfill/${net}] Aborting — signal received. Cursor left at ledger ${cursor.nextLedger}.`);
      return;
    }

    console.error(
      `[backfill/${net}] Failed — chunk ${failedChunk.start}-${failedChunk.end} did not succeed after ${maxAttempts} attempt(s). ` +
        `Ledgers covered ${resumeFrom}→${cursor.nextLedger} of ${fromLedger}→${toLedger}, ` +
        `${totalInserted} rows stored, ${chunksRetried} chunk(s) retried (${totalRetries} retries). ` +
        `Cursor left at ledger ${cursor.nextLedger}; re-run the same command to resume from the failed chunk.`,
    );
    throw new Error(
      `[backfill/${net}] Chunk ${failedChunk.start}-${failedChunk.end} failed after ${maxAttempts} attempt(s); ` +
        `cursor left at ledger ${cursor.nextLedger} for resume`,
    );
  }

  console.log(
    `[backfill/${net}] Complete — ledgers covered ${resumeFrom}→${toLedger} (range ${fromLedger}→${toLedger}), ` +
      `${totalInserted} rows stored, ${chunksRetried} chunk(s) retried (${totalRetries} retries)`,
  );

  // Only reached when every chunk succeeded.
  await clearBackfillCursor(net);
  await prisma.$disconnect();
}

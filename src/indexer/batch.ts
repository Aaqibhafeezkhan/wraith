/**
 * The per-batch ingest pipeline, shared by every ingest path (#203).
 *
 * `pollOnce` (single fetch) and `pollParallel` (sharded fetch) used to each
 * own a copy of "what to do with events", and the parallel copy quietly
 * lacked the NFT, LP-share, host-fn-log, SAC-tagging, token-metadata and
 * account-summary steps. `INGEST_WORKERS > 1` therefore changed *what* was
 * indexed, not just how fast, with nothing erroring.
 *
 * Both paths now fetch events however they like and hand them to
 * {@link processEventBatch}. A new per-record step is added here, once, and
 * both paths get it.
 *
 * Parallel safety: the batches a parallel run processes concurrently hold
 * disjoint contracts, and every table this writes is keyed by contract
 * (`eventId` is unique per event; `AccountSummary`, `NftMetadata`,
 * `TokenMetadata` include `contractId` in their key). The one piece of shared
 * mutable state is `knownLpPools`, and a contract adds only itself to it, so
 * two partitions never race over the same entry. Nothing here is
 * parallel-unsafe.
 */

import { parseEvents } from "../decoder";
import {
  upsertTransfersReturning,
  upsertAccountSummaries,
  upsertNftTransfers,
  getNftMetadata,
  upsertNftMetadata,
} from "../db";
import { emitTransfer, emitHostFnLog } from "../events";
import { parseHostFnEvent, upsertHostFnLogsReturning, type HostFnRecord } from "./host-fn-log";
import { tagSacTransfers } from "./sac-detect";
import { parseLpShareEvents, upsertLpShareTransfers } from "./lp-shares";
import { enrichNftMetadata } from "./nft-metadata";
import { isNftEvent, parseNftEvents, fetchNftMetadata } from "../ingester/nft";
import { getTokenMetadata } from "../tokenCache";
import { transfersStoredTotal, eventsSkippedTotal } from "../metrics";
import {
  announcementEventsFrom,
  parseAnnouncementEvents,
  resolveStealthAnnouncerContractIds,
  upsertAnnouncements,
} from "../stealth/announcements";
import type { RawEvent } from "../rpc";
import type { Network } from "../network";

export type BatchContext = {
  network: Network;
  /** Contracts established as liquidity pools; grown as new pools are seen. */
  knownLpPools: Set<string>;
  /**
   * Whether newly stored records should be broadcast on the live emitters
   * (`transferEmitter` for WebSocket, GraphQL subscriptions and webhooks;
   * `hostFnLogEmitter` for GraphQL host-fn subscriptions). Defaults to `true`
   * so live poll loops keep notifying subscribers, while historical backfills
   * pass `false` unless live replay was explicitly requested.
   */
  notifyLive?: boolean;
};

export type BatchResult = {
  fungibleInserted: number;
  nftInserted: number;
  lpInserted: number;
  announcementsInserted?: number;
};

/** Total rows newly stored by a batch, across every record type. */
export function batchTotal(r: BatchResult): number {
  return r.fungibleInserted + r.nftInserted + r.lpInserted + (r.announcementsInserted ?? 0);
}

/**
 * Parse and persist one batch of raw events: fungible transfers (with SAC
 * tagging, token metadata and account summaries), host-fn logs, LP-share
 * records and NFT transfers (with metadata).
 */
export async function processEventBatch(
  events: RawEvent[],
  ctx: BatchContext,
): Promise<BatchResult> {
  const net = ctx.network;
  const { knownLpPools } = ctx;
  const notifyLive = ctx.notifyLive ?? true;

  // Split events by type. Classification is by value, not topic count
  // (#364): an i128 value is a fungible amount even on a 4-topic SAC
  // `transfer` (asset string in topics[3]), while an NFT `transfer` carries
  // its token id in topics[3] or as a u32/u128 value, and an NFT
  // `mint`/`burn` is 2 topics with a u32 token id as data. One predicate
  // used both ways, so no event is claimed twice or dropped between paths.
  // Backfill reaches this same split via processEventBatch.
  const fungibleEvents = events.filter((e) => !isNftEvent(e));
  const nftRawEvents   = events.filter((e) => isNftEvent(e));

  // ── Fungible path ────────────────────────────────────────────────────────────
  const records  = parseEvents(fungibleEvents, net);
  // Tag each transfer with whether its contract is a SAC (#136). Best-effort:
  // a detection failure must never block ingest, so default to false on error.
  await tagSacTransfers(records, undefined, net).catch((e: unknown) =>
    console.error(`[indexer/${net}] SAC detection failed:`, e)
  );
  const insertedRecords = await upsertTransfersReturning(records, net);
  const inserted = insertedRecords.length;

  // Resolve metadata for every distinct token in this batch. Successful
  // lookups are cached; failures are temporarily suppressed with in-memory
  // negative caching, and concurrent lookups for the same token are deduplicated.
  // Best-effort: a token whose metadata cannot be read is still worth indexing.
  await Promise.all(
    [...new Set(records.map((r) => r.contractId))].map((contractId) =>
      getTokenMetadata(contractId, net).catch(() => undefined)
    )
  );
  transfersStoredTotal.inc({ network: net, type: "fungible" }, inserted);

  // Update materialized account summaries only for newly inserted transfers
  // so partial-overlap replays never double-count balances or tx counts (#367).
  if (insertedRecords.length > 0) {
    await upsertAccountSummaries(insertedRecords, net).catch((e: unknown) =>
      console.error(`[indexer/${net}] Account summary upsert failed:`, e)
    );
  }

  // Broadcast only newly inserted records to WebSocket subscribers and webhook workers (#367).
  if (notifyLive && insertedRecords.length > 0) {
    insertedRecords.forEach((record) => emitTransfer(record, net));
  }

  // Log every event as a raw host-fn invocation for downstream consumers (#84)
  const hostFnParsed = events
    .map(raw => { try { return parseHostFnEvent(raw); } catch { return null; } });
  const hostFnDropped = hostFnParsed.filter(r => r === null).length;
  const hostFnRecords = hostFnParsed.filter((r): r is HostFnRecord => r !== null);
  if (hostFnDropped > 0) {
    eventsSkippedTotal.inc({ network: net, reason: "host_fn" }, hostFnDropped);
    console.warn(`[indexer/${net}] Dropped ${hostFnDropped} host-fn events (parse failure) in this batch`);
  }
  if (hostFnRecords.length > 0) {
    // Broadcast only newly stored rows (#367): replaying an overlapping
    // ledger range must not re-emit hostfnlog:new for duplicates, and a
    // failed store must not emit rows that were never persisted.
    const hostFnInsertedRecords = await upsertHostFnLogsReturning(hostFnRecords, net).catch(
      (err: unknown) => {
        console.error(`[indexer/${net}] host-fn log error:`, err);
        return [] as HostFnRecord[];
      },
    );
    transfersStoredTotal.inc({ network: net, type: "host_fn" }, hostFnInsertedRecords.length);
    if (notifyLive) {
      hostFnInsertedRecords.forEach((record) => emitHostFnLog(record, net));
    }
  }

  // ── LP-share path ──────────────────────────────────────────────────────────
  // Decode pool deposits/withdrawals as LP-share transfers tagged with the pool
  // ID. Best-effort and additive: deposit/withdraw events are ignored by the
  // fungible path, while a pool's own share mint/burn is recorded here in
  // addition to its token-transfer row.
  const lpRecords  = parseLpShareEvents(events, knownLpPools);
  // A contract that produced an LP-share record has identified itself as a
  // pool, so its bare mint/burn counts from here on. Learning this is what lets
  // the bare dialect ever be accepted without an env allowlist.
  for (const record of lpRecords) knownLpPools.add(record.poolId);
  const lpInserted = await upsertLpShareTransfers(lpRecords, net).catch((e) => {
    console.error(`[indexer/${net}] LP-share upsert failed:`, e);
    return 0;
  });
  if (lpInserted > 0) {
    transfersStoredTotal.inc({ network: net, type: "lp" }, lpInserted);
  }

  // ── NFT path ─────────────────────────────────────────────────────────────────
  const nftParsed   = parseNftEvents(nftRawEvents);
  const nftDropped  = nftRawEvents.length - nftParsed.length;
  if (nftDropped > 0) {
    eventsSkippedTotal.inc({ network: net, reason: "nft_parse" }, nftDropped);
    console.warn(`[indexer/${net}] Dropped ${nftDropped} NFT events (parse failure) in this batch`);
  }
  const nftRecords  = nftParsed.map((p) => p.record);
  const nftInserted = await upsertNftTransfers(nftRecords, net);
  transfersStoredTotal.inc({ network: net, type: "nft" }, nftInserted);

  // Lazy-load metadata for unique (contractId, tokenId) pairs not yet cached.
  // Bounded: a small worker pool under a per-cycle time budget, so a slow or
  // dead metadata source can never hold up the cursor (#205). This lives in the
  // shared batch pipeline, so the sharded ingest path is bounded too — note the
  // budget is per batch, so a sharded run spends up to `workers` of them.
  if (nftParsed.length > 0) {
    const outcome = await enrichNftMetadata(
      nftParsed.map(({ record, tokenIdScVal }) => ({
        contractId: record.contractId,
        tokenId: record.tokenId,
        key: tokenIdScVal,
      })),
      {
        getCached: (contractId, tokenId) => getNftMetadata(contractId, tokenId, net),
        // No .catch(() => ({})) here: a failed lookup must stay a failure
        // (fetchNftMetadata resolves null, enrichment writes no row), not be
        // rewritten into an empty answer and cached forever (#366).
        fetch: (contractId, tokenIdScVal) => fetchNftMetadata(contractId, tokenIdScVal, net),
        upsert: (contractId, tokenId, meta) => upsertNftMetadata(contractId, tokenId, meta, net),
      },
      {
        // Deliberately not logging the error object: it can carry a raw DB
        // error or a provider URL.
        onError: (message) => console.error(`[indexer/${net}] ${message}`),
      },
    );
    if (outcome.deferred > 0) {
      console.warn(
        `[indexer/${net}] NFT metadata budget spent: ${outcome.deferred} of ${outcome.unique} tokens deferred to a later cycle`,
      );
    }
  }

  // ── Stealth Announcement path (#1320) ──────────────────────────────────────
  // Only from a configured announcer contract: see announcementEventsFrom.
  const announcementRawEvents = announcementEventsFrom(events, resolveStealthAnnouncerContractIds(net));
  const announcementRecords   = parseAnnouncementEvents(announcementRawEvents);
  const announcementsDropped  = announcementRawEvents.length - announcementRecords.length;
  if (announcementsDropped > 0) {
    eventsSkippedTotal.inc({ network: net, reason: "announcement_parse" }, announcementsDropped);
    console.warn(`[indexer/${net}] Dropped ${announcementsDropped} stealth announcements (parse failure) in this batch`);
  }
  const announcementsInserted = await upsertAnnouncements(announcementRecords, net).catch((e: unknown) => {
    // Not rethrown, so one table cannot stop every transfer being indexed.
    // But a lost announcement is a payment nobody finds, so it is counted
    // where an operator will see it, not only logged.
    eventsSkippedTotal.inc({ network: net, reason: "announcement_store" }, announcementRecords.length);
    console.error(`[indexer/${net}] Announcement upsert failed; ${announcementRecords.length} announcements NOT stored:`, e);
    return 0;
  });

  return { fungibleInserted: inserted, nftInserted, lpInserted, announcementsInserted };
}

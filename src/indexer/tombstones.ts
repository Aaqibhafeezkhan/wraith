/**
 * Contract tombstones — liveness tracking for expired contract storage.
 *
 * Soroban persistent state is not permanent: every contract's instance ledger
 * entry carries a `liveUntilLedger`. Once the network's current ledger passes
 * that value the entry is archived and the contract effectively disappears —
 * its storage can no longer be read without a restore. Downstream consumers
 * that cached a contract's events need a signal that this has happened, so when
 * we observe an expiry we emit a *tombstone* row.
 *
 * Detection strategy (mirrors sac-detect's instance lookup, #136):
 *   1. Read the contract instance ledger entry (ContractData keyed by
 *      `ScVal::LedgerKeyContractInstance`) and pull its `liveUntilLedgerSeq`.
 *   2. Compare against the current ledger: expired when current > liveUntil.
 *   3. Insert one tombstone per contract, idempotently — the first detection
 *      wins; re-observing the same expiry is a no-op.
 *
 * The lookup distinguishes four outcomes (#444), where it used to collapse
 * them all into one `null`:
 *
 *   - `live`      — the entry exists; carried with its liveUntilLedger.
 *   - `expired`   — the entry exists and its liveUntilLedger is behind the
 *                   current ledger; also carries the ledger.
 *   - `not_found` — the network answered with no entry for the key. Either the
 *                   id was never a live contract on this chain (a watch-list
 *                   typo) or the entry expired so long ago that the network
 *                   evicted/archived it and the key now answers empty — the
 *                   strongest expiry signal there is, and the one case that
 *                   used to be unable to produce a tombstone. The two are
 *                   told apart by whether we have ever seen the id live
 *                   (ContractLivenessObservation): if we have, this is an
 *                   eviction and is tombstoned; if we never have, the id is
 *                   logged once as a likely configuration mistake and left
 *                   alone.
 *   - `failed`    — the RPC call itself failed (timeout, rate limit, wrong
 *                   endpoint). Counted as `failed` and otherwise ignored, so a
 *                   persistently broken endpoint is visible in
 *                   `tombstone_checks_total` instead of looking like a chain
 *                   on which nothing ever expires.
 *
 * A tombstone is also not necessarily for ever: Soroban storage can be
 * restored, so a check that finds a previously tombstoned contract live again
 * records the ledger of that check in `restoredLedger` and keeps the original
 * row.
 *
 * The liveness fetcher is injectable so the detection logic can be exercised
 * without a network round-trip.
 */

import { Contract, xdr } from "@stellar/stellar-sdk";
import { getRpc, redactRpcUrls } from "../rpc";
import { prisma } from "../db";
import { resolveNetwork, type Network } from "../network";
import { recordTombstoneCheck, type TombstoneCheckOutcome } from "../metrics";
import { logger } from "../logger";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * What one liveness lookup resolved to, independent of any ledger comparison.
 * `failed` and `not_found` carry no TTL; `live` may still have a null TTL when
 * the entry exists but reports no `liveUntilLedgerSeq`.
 */
export type LivenessState = "live" | "not_found" | "failed";

/** The raw result of one injectable liveness fetch. */
export interface LivenessLookupResult {
  state: LivenessState;
  liveUntilLedger: number | null;
}

/** Liveness of a single contract's instance entry at a point in time. */
export interface ContractLiveness extends LivenessLookupResult {
  contractId: string;
}

/** A tombstone ready to be persisted. */
export interface TombstoneRecord {
  contractId: string;
  liveUntilLedger: number;
  detectedLedger: number;
}

/**
 * Resolve the liveness of one contract's instance entry. Injectable for
 * testing; returns which of the four cases it was rather than a single null.
 */
export type TtlFetcher = (
  contractId: string,
  network?: Network,
) => Promise<LivenessLookupResult>;

// ─── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * True when a contract instance has expired relative to `currentLedger`.
 *
 * An entry is live *through* its `liveUntilLedger`, so it is only expired once
 * the current ledger has moved strictly past it. A null TTL (the entry exists
 * but reports none) is never treated as expired — we don't tombstone on missing
 * information.
 */
export function isExpired(
  liveUntilLedger: number | null,
  currentLedger: number,
): boolean {
  if (liveUntilLedger === null) return false;
  return currentLedger > liveUntilLedger;
}

/**
 * Map one liveness lookup to the outcome it counts as at `currentLedger`.
 *
 * `live` vs `expired` is a ledger comparison, so it needs the current ledger
 * and cannot be decided inside the fetcher; `not_found` and `failed` are
 * properties of the lookup alone.
 */
export function outcomeOfLiveness(
  liveness: ContractLiveness,
  currentLedger: number,
): TombstoneCheckOutcome {
  switch (liveness.state) {
    case "not_found":
      return "not_found";
    case "failed":
      return "failed";
    case "live":
      return isExpired(liveness.liveUntilLedger, currentLedger)
        ? "expired"
        : "live";
  }
}

/**
 * Build a tombstone for an expired contract, or null if it is still live, its
 * TTL is unknown, its entry is missing, or the lookup failed. Keeping this pure
 * makes the expiry rule trivially testable.
 */
export function tombstoneFor(
  liveness: ContractLiveness,
  currentLedger: number,
): TombstoneRecord | null {
  if (liveness.state !== "live") return null;
  if (!isExpired(liveness.liveUntilLedger, currentLedger)) return null;
  return {
    contractId: liveness.contractId,
    liveUntilLedger: liveness.liveUntilLedger as number,
    detectedLedger: currentLedger,
  };
}

// ─── Liveness fetch ───────────────────────────────────────────────────────────

/**
 * Resolve the liveness of a contract's instance entry.
 *
 * Reads through `getLedgerEntries` with the same ledger key the SDK's
 * `getContractData` builds for `ScVal::LedgerKeyContractInstance` and
 * persistent durability — but deliberately not through `getContractData`
 * itself. What the installed @stellar/stellar-sdk (15.x) really does there:
 * it calls `getLedgerEntry` for that key, and `getLedgerEntry` throws
 * `new Error("failed to find an entry for key <base64>")` when the response
 * holds zero entries; `getContractData` then catches *every* failure of that
 * call — missing entry, already-evicted entry, transport error, JSON-RPC
 * error — and re-rejects with one indistinguishable plain object
 * `{ code: 404, message: "Contract data not found for <C...> with key <base64>
 * and durability: persistent" }`. Calling it directly would make "the contract
 * is gone" and "the endpoint timed out" the same rejection, which is exactly
 * the collapse this module exists to undo. `getLedgerEntries` keeps them
 * apart: an empty `entries` array is the network saying the key holds nothing
 * (never deployed, or evicted after expiry), while transport and JSON-RPC
 * failures reject and become `failed`.
 */
export async function fetchLivenessLookup(
  contractId: string,
  network?: Network,
): Promise<LivenessLookupResult> {
  try {
    // getRpc(network), not getRpc(): each loop must ask its own chain. Reading
    // a mainnet contract's TTL off the testnet RPC would report it missing and
    // silently never tombstone anything.
    const rpc = getRpc(resolveNetwork(network));
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Contract(contractId).address().toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
    const response = await rpc.getLedgerEntries(key);
    const entry = response.entries[0];
    if (!entry) {
      return { state: "not_found", liveUntilLedger: null };
    }
    return { state: "live", liveUntilLedger: entry.liveUntilLedgerSeq ?? null };
  } catch (err) {
    // Counted, never fatal: a failed check must not stop indexing, and it must
    // not be mistaken for an expiry either. Only the sanitized message shape is
    // logged (no RPC URL — provider endpoints carry keys in the path).
    logger.warn("tombstone.lookup_failed", {
      contractId,
      message: redactRpcUrls(err instanceof Error ? err.message : String(err ?? "")),
    });
    return { state: "failed", liveUntilLedger: null };
  }
}

/**
 * How many liveness lookups may be in flight at once.
 *
 * The check runs one RPC call per watched contract; unbounded `Promise.all`
 * over a large watch list is a self-inflicted burst against a rate-limited
 * endpoint. Five matches the shape of the NFT metadata worker pool
 * (src/indexer/nft-metadata.ts), whose default is of the same order.
 */
export const TOMBSTONE_LOOKUP_CONCURRENCY = 5;

/**
 * Read liveness for a set of contracts, de-duplicating IDs so each unique
 * contract is looked up at most once, through a small worker pool so at most
 * {@link TOMBSTONE_LOOKUP_CONCURRENCY} lookups are ever in flight.
 */
export async function fetchLiveness(
  contractIds: Iterable<string>,
  fetchTtl: TtlFetcher = fetchLivenessLookup,
  network?: Network,
  concurrency: number = TOMBSTONE_LOOKUP_CONCURRENCY,
): Promise<ContractLiveness[]> {
  const unique = [...new Set(contractIds)];
  const workers = Math.max(1, Math.min(concurrency, unique.length));
  const results: ContractLiveness[] = [];
  let next = 0;

  async function worker(): Promise<void> {
    while (next < unique.length) {
      const contractId = unique[next++];
      // A single throwing fetcher must not take the whole pool down with it:
      // it is one failed check, counted and skipped like any other.
      let lookup: LivenessLookupResult;
      try {
        lookup = await fetchTtl(contractId, network);
      } catch {
        lookup = { state: "failed", liveUntilLedger: null };
      }
      results.push({ contractId, ...lookup });
    }
  }

  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

// ─── Detection ──────────────────────────────────────────────────────────────

/**
 * Compute the tombstones owed for a batch of contracts at `currentLedger`,
 * fetching each one's liveness through the bounded pool. Does no DB writes, so
 * callers can inspect or test the result before persisting.
 */
export async function detectExpiredContracts(
  contractIds: Iterable<string>,
  currentLedger: number,
  fetchTtl: TtlFetcher = fetchLivenessLookup,
  network?: Network,
): Promise<TombstoneRecord[]> {
  const net = resolveNetwork(network);
  const liveness = await fetchLiveness(contractIds, fetchTtl, net);
  return liveness
    .map((l) => {
      recordTombstoneCheck(net, outcomeOfLiveness(l, currentLedger));
      return tombstoneFor(l, currentLedger);
    })
    .filter((t): t is TombstoneRecord => t !== null);
}

// ─── Persistence ──────────────────────────────────────────────────────────────

/** Contract ids already warned about in this process, so each is logged once. */
const warnedUnknownContracts = new Set<string>();

/**
 * Warn, once per process, that a watched contract id has no instance entry on
 * this network and has never been seen live — the signature of a mistyped id
 * in the watch list. The full id is logged verbatim (never shortened) so the
 * operator can copy it back out; it is deliberately *not* a metric label, and
 * no tombstone is written for it.
 */
export function warnUnknownWatchedContract(network: Network, contractId: string): void {
  const key = `${network}:${contractId}`;
  if (warnedUnknownContracts.has(key)) return;
  warnedUnknownContracts.add(key);
  logger.warn("tombstone.watched_contract_not_found", {
    network,
    contractId,
    note: "no contract instance entry on this network and never seen live; likely a watch-list configuration mistake; not tombstoned",
  });
}

/** Remember that a contract was seen live, so a later "not found" is an eviction (#444). */
async function rememberLiveContract(
  network: Network,
  liveness: ContractLiveness,
  currentLedger: number,
): Promise<void> {
  await prisma.contractLivenessObservation.upsert({
    where: { network_contractId: { network, contractId: liveness.contractId } },
    create: {
      network,
      contractId: liveness.contractId,
      lastSeenLiveLedger: currentLedger,
      lastLiveUntilLedger: liveness.liveUntilLedger,
    },
    update: {
      lastSeenLiveLedger: currentLedger,
      lastLiveUntilLedger: liveness.liveUntilLedger,
    },
  });
}

/**
 * Mark a previously tombstoned contract as restored when a check finds it live
 * again. The original row is kept — `detectedLedger` and `liveUntilLedger`
 * still describe the expiry — and `restoredLedger` records the check that saw
 * the storage back. Returns 1 when a row was updated.
 */
async function markRestoredIfTombstoned(
  network: Network,
  contractId: string,
  currentLedger: number,
): Promise<number> {
  const tombstone = await prisma.contractTombstone.findUnique({
    where: { network_contractId: { network, contractId } },
  });
  if (!tombstone || tombstone.restoredLedger !== null) return 0;
  await prisma.contractTombstone.update({
    where: { network_contractId: { network, contractId } },
    data: { restoredLedger: currentLedger },
  });
  return 1;
}

/**
 * Idempotently insert tombstone rows. Conflicts on `(network, contractId)` are
 * ignored — the first expiry detection wins, so replaying a ledger range never
 * duplicates or overwrites a contract's tombstone. Returns the number of rows
 * inserted.
 */
export async function insertTombstones(
  records: TombstoneRecord[],
  network?: Network,
): Promise<number> {
  if (records.length === 0) return 0;

  const net = resolveNetwork(network);
  const result = await prisma.contractTombstone.createMany({
    data: records.map((record) => ({ ...record, network: net })),
    skipDuplicates: true,
  });

  return result.count;
}

/**
 * Detect expired contracts at `currentLedger` and persist a tombstone for each.
 *
 * Beyond {@link detectExpiredContracts} this is where the three DB-backed rules
 * live: remembering live contracts, tombstoning an eviction (a "not found" for
 * a contract we have seen live), and recording a restoration. Returns the
 * records, how many were newly inserted, and how many tombstones were marked
 * restored by this check.
 */
export async function tombstoneExpiredContracts(
  contractIds: Iterable<string>,
  currentLedger: number,
  fetchTtl: TtlFetcher = fetchLivenessLookup,
  network?: Network,
): Promise<{
  tombstones: TombstoneRecord[];
  inserted: number;
  restored: number;
}> {
  const net = resolveNetwork(network);
  const liveness = await fetchLiveness(contractIds, fetchTtl, net);

  const tombstones: TombstoneRecord[] = [];
  let restored = 0;

  for (const entry of liveness) {
    const outcome = outcomeOfLiveness(entry, currentLedger);
    recordTombstoneCheck(net, outcome);

    // A failed lookup writes nothing: it is missing information, not a
    // verdict, and is retried on the next cadence.
    if (outcome === "failed") continue;

    if (outcome === "live" || outcome === "expired") {
      await rememberLiveContract(net, entry, currentLedger);
      const tombstone = tombstoneFor(entry, currentLedger);
      if (tombstone) {
        tombstones.push(tombstone);
      } else if (outcome === "live") {
        restored += await markRestoredIfTombstoned(
          net,
          entry.contractId,
          currentLedger,
        );
      }
      continue;
    }

    // not_found: an eviction if we have ever seen this id live on this network
    // — the network removed the entry after its TTL ran out, which is the
    // expiry we would otherwise only catch inside the window between expiry
    // and eviction. Never tombstone an id we have only ever seen missing:
    // that is a watch-list typo, and the row would be a permanent lie.
    const seen = await prisma.contractLivenessObservation.findUnique({
      where: { network_contractId: { network: net, contractId: entry.contractId } },
    });
    if (seen) {
      const lastKnownLive = seen.lastLiveUntilLedger ?? seen.lastSeenLiveLedger;
      // A persistent entry cannot be evicted before its TTL runs out. Missing
      // while the last known TTL is still ahead means a wrong endpoint or a
      // network reset, not an expiry, so nothing is written.
      if (!isExpired(lastKnownLive, currentLedger)) {
        logger.warn("tombstone.not_found_before_expiry", {
          network: net,
          contractId: entry.contractId,
          lastKnownLiveUntilLedger: lastKnownLive,
          currentLedger,
        });
        continue;
      }
      tombstones.push({
        contractId: entry.contractId,
        liveUntilLedger: lastKnownLive,
        detectedLedger: currentLedger,
      });
    } else {
      warnUnknownWatchedContract(net, entry.contractId);
    }
  }

  const inserted = await insertTombstones(tombstones, net);

  if (inserted > 0) {
    console.log(
      `[tombstone/${net}] ${inserted} contract(s) tombstoned at ledger ${currentLedger}`,
    );
  }
  if (restored > 0) {
    console.log(
      `[tombstone/${net}] ${restored} tombstoned contract(s) seen live again at ledger ${currentLedger}`,
    );
  }

  return { tombstones, inserted, restored };
}

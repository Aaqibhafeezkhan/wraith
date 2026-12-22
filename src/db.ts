import { PrismaClient, Prisma } from "@prisma/client";
import type { NftTransferRecord, NftMetadataPayload } from "./ingester/nft";
import { decodeCursor, encodeCursor, parseODataFilter, parseODataSelect, projectRecord } from "./lib/odata";
import { resolveNetwork, type Network } from "./network";
import { toDisplayAmount } from "./amount";

// Every function below takes an optional trailing `network`. Omitting it means
// "the network this process is configured for" (STELLAR_NETWORK), which is
// exactly the pre-#159 behaviour for single-network deployments. The per-network
// indexer loop (#161) and the API selector (#163) pass it explicitly.

export { toDisplayAmount } from "./amount";
export { withReadReplicas, withPrimary, disconnectReplicas } from "./db/router";

import { withPrimary, withReadReplicas } from "./db/router";
import {
  observeDbQuery,
  recordPruneRowsDeleted,
  recordPruneSuccess,
  type PruneTable,
} from "./metrics";

// ─── Singleton Prisma client ───────────────────────────────────────────────
// Re-use one connection pool across the process.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

const replicaUrls = process.env.DATABASE_REPLICAS
  ? process.env.DATABASE_REPLICAS.split(",").map((s) => s.trim()).filter(Boolean)
  : [];

export const prisma =
  globalForPrisma.prisma ??
  withReadReplicas(
    new PrismaClient({
      // `query` only in development: it prints every statement, which is
      // noise in production and can carry parameter values into the log.
      // `error` stays in both. Prisma's error log goes to stdout, never to a
      // caller — the response-side leak was closed separately — and this is
      // the only place a failed write on a money-moving route becomes visible
      // at all, since the route handlers answer 500 without logging.
      log:
        process.env.NODE_ENV === "development"
          ? ["query", "warn", "error"]
          : ["warn", "error"],
    }),
    { replicaUrls }
  );

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

// ─── Types ─────────────────────────────────────────────────────────────────
export interface TransferRecord {
  contractId: string;
  eventType: string; // "transfer" | "mint" | "burn" | "clawback"
  fromAddress: string | null;
  toAddress: string | null;
  amount: string; // i128 as decimal string
  ledger: number;
  ledgerClosedAt: Date;
  txHash: string;
  eventId: string;
  isSac?: boolean; // true when the contract is a Stellar Asset Contract (#136)
}

type ListPage<T> = {
  rows: T[];
  nextCursor: string | null;
  /** True when the n+1 fetch found a row past this page. */
  hasMore: boolean;
};

/**
 * A `COUNT(*)` over the same filter costs as much as walking every matching
 * row, and on the tables this service exists to grow it dominates the request.
 * Lists therefore skip it unless the caller asks with `includeTotal` (#206);
 * `hasMore` from the n+1 fetch already answers what pagination needs.
 */
function totalField(total: number | undefined): { total?: number } {
  return total === undefined ? {} : { total };
}

function buildListPage<T extends { id: number }>(rows: T[], limit: number): ListPage<T> {
  if (rows.length <= limit) {
    return { rows, nextCursor: null, hasMore: false };
  }

  const pageRows = rows.slice(0, limit);
  return {
    rows: pageRows,
    nextCursor: encodeCursor(pageRows[pageRows.length - 1].id),
    hasMore: true,
  };
}

function selectRows<T extends Record<string, unknown>>(
  rows: T[],
  select: string[] | undefined,
  derived: Record<string, (row: T) => unknown> = {}
): Array<Record<string, unknown>> {
  return rows.map((row) => projectRecord(row, select, derived));
}

const TRANSFER_SELECTABLE_FIELDS = [
  "id",
  "contractId",
  "eventType",
  "fromAddress",
  "toAddress",
  "amount",
  "ledger",
  "ledgerClosedAt",
  "txHash",
  "eventId",
  "isSac",
  "createdAt",
  "displayAmount",
  "direction",
];

const NFT_TRANSFER_SELECTABLE_FIELDS = [
  "id",
  "contractId",
  "tokenId",
  "fromAddress",
  "toAddress",
  "ledger",
  "ledgerClosedAt",
  "txHash",
  "eventId",
  "createdAt",
];

const ACCOUNT_SUMMARY_SELECTABLE_FIELDS = [
  "id",
  "address",
  "contractId",
  "totalSent",
  "totalReceived",
  "net",
  "txCount",
  "lastActivityAt",
  "updatedAt",
  "displayTotalSent",
  "displayTotalReceived",
  "displayNet",
];

const TRANSFER_FIELD_TYPES = {
  id: { type: "number" as const },
  contractId: { type: "string" as const },
  eventType: { type: "string" as const },
  fromAddress: { type: "string" as const },
  toAddress: { type: "string" as const },
  amount: { type: "string" as const },
  ledger: { type: "number" as const },
  ledgerClosedAt: { type: "date" as const },
  txHash: { type: "string" as const },
  eventId: { type: "string" as const },
  createdAt: { type: "date" as const },
};

const NFT_TRANSFER_FIELD_TYPES = {
  id: { type: "number" as const },
  contractId: { type: "string" as const },
  tokenId: { type: "string" as const },
  fromAddress: { type: "string" as const },
  toAddress: { type: "string" as const },
  ledger: { type: "number" as const },
  ledgerClosedAt: { type: "date" as const },
  txHash: { type: "string" as const },
  eventId: { type: "string" as const },
  createdAt: { type: "date" as const },
};

const ACCOUNT_SUMMARY_FIELD_TYPES = {
  id: { type: "number" as const },
  address: { type: "string" as const },
  contractId: { type: "string" as const },
  totalSent: { type: "string" as const },
  totalReceived: { type: "string" as const },
  net: { type: "string" as const },
  txCount: { type: "number" as const },
  lastActivityAt: { type: "date" as const },
  updatedAt: { type: "date" as const },
};

// ─── Upsert helper ─────────────────────────────────────────────────────────
/**
 * Idempotently insert a batch of transfer events.
 * Conflicts on `(network, eventId)` are silently ignored — safe to call
 * multiple times with overlapping ledger ranges.
 */
export async function upsertTransfers(
  records: TransferRecord[],
  network?: Network
): Promise<number> {
  if (records.length === 0) return 0;
  const net = resolveNetwork(network);

  // Prisma's createMany with skipDuplicates is the most efficient bulk path.
  const result = await observeDbQuery("upsertTransfers", () =>
    prisma.tokenTransfer.createMany({
      data: records.map((r) => ({ ...r, network: net })),
      skipDuplicates: true,
    })
  );

  return result.count;
}

/**
 * Idempotently insert a batch of transfer events and return only the records
 * that were newly persisted (#367).
 *
 * Uses a single `INSERT ... ON CONFLICT DO NOTHING RETURNING "eventId"`
 * statement via Prisma's `createManyAndReturn` so downstream steps
 * (`upsertAccountSummaries`, live emitters) operate exclusively on rows that
 * actually entered `TokenTransfer`, preventing double-counting and duplicate
 * notifications on overlapping replays without extra round-trips.
 */
export async function upsertTransfersReturning(
  records: TransferRecord[],
  network?: Network
): Promise<TransferRecord[]> {
  if (records.length === 0) return [];
  const net = resolveNetwork(network);

  const inserted = await observeDbQuery("upsertTransfersReturning", () =>
    prisma.tokenTransfer.createManyAndReturn({
      data: records.map((r) => ({ ...r, network: net })),
      skipDuplicates: true,
      select: { eventId: true },
    })
  );

  if (inserted.length === 0) return [];

  // Consume each returned eventId once so duplicate eventIds within the same
  // batch are only forwarded once, matching Postgres ON CONFLICT DO NOTHING.
  const insertedIds = new Set(inserted.map((row) => row.eventId));
  const insertedRecords: TransferRecord[] = [];
  for (const record of records) {
    if (insertedIds.delete(record.eventId)) {
      insertedRecords.push(record);
    }
  }
  return insertedRecords;
}

// ─── Indexer state helpers ─────────────────────────────────────────────────
/**
 * Read the last indexed ledger from DB.
 * Returns null if no state row exists yet for this network.
 */
export async function getLastIndexedLedger(network?: Network): Promise<number | null> {
  const state = await observeDbQuery("getLastIndexedLedger", () =>
    prisma.indexerState.findUnique({
      where: { network: resolveNetwork(network) },
    })
  );
  return state?.lastIndexedLedger ?? null;
}

/**
 * Read the last indexed ledger and state details from DB.
 */
export async function getLastIndexedState(
  network?: Network
): Promise<{ lastIndexedLedger: number | null }> {
  const state = await prisma.indexerState.findUnique({
    where: { network: resolveNetwork(network) },
  });
  return { lastIndexedLedger: state?.lastIndexedLedger ?? null };
}

/**
 * Persist the last successfully indexed ledger sequence number.
 */
export async function setLastIndexedLedger(ledger: number, network?: Network): Promise<void> {
  const net = resolveNetwork(network);
  await observeDbQuery("setLastIndexedLedger", () =>
    prisma.indexerState.upsert({
      where: { network: net },
      create: { network: net, lastIndexedLedger: ledger },
      update: { lastIndexedLedger: ledger },
    })
  );
}

// ─── Derived balances ─────────────────────────────────────────────────────────
export type BalanceRow = {
  contractId: string;
  balance: string;
};

/**
 * Per-token balance for an address, derived by summing what it received and
 * subtracting what it sent across the indexed history.
 *
 * This is a *derived* figure, not an on-chain balance read. It is only correct
 * from the ledger the indexer started at: anything the address held before
 * that is invisible here, so the number can be lower than reality and, for an
 * address that was net-negative over the indexed window, can even be negative.
 * The route says so in its response rather than presenting it as authoritative.
 *
 * Scoped by network — summing two chains' transfers for the same address
 * produces a figure that corresponds to no balance anywhere.
 */
export async function queryBalances(
  address: string,
  network?: Network
): Promise<BalanceRow[]> {
  const net = resolveNetwork(network);

  return observeDbQuery("queryBalances", () =>
    prisma.$queryRaw<BalanceRow[]>`
      SELECT
        "contractId",
        (
          COALESCE(SUM(CASE WHEN "toAddress"   = ${address} THEN CAST("amount" AS NUMERIC) ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN "fromAddress" = ${address} THEN CAST("amount" AS NUMERIC) ELSE 0 END), 0)
        )::TEXT AS "balance"
      FROM "wraith"."TokenTransfer"
      WHERE "network" = ${net}
        AND ("toAddress" = ${address} OR "fromAddress" = ${address})
      GROUP BY "contractId"
      HAVING (
        COALESCE(SUM(CASE WHEN "toAddress"   = ${address} THEN CAST("amount" AS NUMERIC) ELSE 0 END), 0) -
        COALESCE(SUM(CASE WHEN "fromAddress" = ${address} THEN CAST("amount" AS NUMERIC) ELSE 0 END), 0)
      ) <> 0
      ORDER BY "contractId"
    `
  );
}

// ─── Backfill cursor helpers ───────────────────────────────────────────────
export interface BackfillCursorState {
  startLedger: number;
  endLedger: number;
  nextLedger: number;
}

export async function getBackfillCursor(
  network?: Network
): Promise<BackfillCursorState | null> {
  const state = await prisma.backfillCursor.findUnique({
    where: { network: resolveNetwork(network) },
  });
  return state
    ? { startLedger: state.startLedger, endLedger: state.endLedger, nextLedger: state.nextLedger }
    : null;
}

export async function setBackfillCursor(
  cursor: BackfillCursorState,
  network?: Network
): Promise<void> {
  const net = resolveNetwork(network);
  await prisma.backfillCursor.upsert({
    where: { network: net },
    create: { network: net, ...cursor },
    update: cursor,
  });
}

export async function clearBackfillCursor(network?: Network): Promise<void> {
  await prisma.backfillCursor.deleteMany({ where: { network: resolveNetwork(network) } });
}

// ─── Data retention ─────────────────────────────────────────────────────────
export const DEFAULT_RETENTION_DAYS = 30;

/** Raw values already warned about, so a bad value warns once, not every run. */
const warnedRetentionValues = new Set<string>();

/**
 * The retention window in days, from `RETENTION_DAYS` (#373).
 *
 * Read on every call rather than cached at import, like `currentNetwork`, so
 * the value in force is the one in the environment now. A bad value — not a
 * whole number, zero, or negative — falls back to the default with one
 * warning per distinct bad value. It must never mean "delete everything"
 * (a negative or zero window puts the cutoff in the future) and never mean
 * "delete nothing, quietly" (the old bare `parseInt` gave `NaN`, an invalid
 * cutoff date, a throwing delete, and no pruning at all — the disk-full
 * outage reached by a typo). An unset or empty value is the documented
 * default, not a typo, so it does not warn.
 */
export function resolveRetentionDays(raw: string | undefined = process.env.RETENTION_DAYS): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RETENTION_DAYS;

  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  // The upper bound keeps the cutoff a real date: an absurd window would
  // overflow Date, throw in the delete, and quietly prune nothing.
  if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 36_500) return parsed;

  if (!warnedRetentionValues.has(raw)) {
    warnedRetentionValues.add(raw);
    console.warn(
      `[prune] Invalid RETENTION_DAYS=${JSON.stringify(raw)} ` +
        `(expected a positive whole number of days); using default ${DEFAULT_RETENTION_DAYS}.`
    );
  }
  return DEFAULT_RETENTION_DAYS;
}

/** Test-only: forget which bad `RETENTION_DAYS` values have been warned about. */
export function _resetRetentionWarnings(): void {
  warnedRetentionValues.clear();
}

/**
 * Delete NFT transfer rows older than `cutoff`, except the newest row of each
 * token.
 *
 * Ownership is not history (#441). `getNftOwnership` reads a token's owner off
 * its newest row, and a collection that mints straight to the buyer never moves
 * the token again, so that newest row is often the only one there is. Deleting
 * it by age made a token minted 31 days ago answer "never seen". So history is
 * still trimmed, but the newest row per (network, contractId, tokenId) stays,
 * however old. When that row is a burn it stays too: it is what says "burned"
 * rather than "never seen".
 *
 * "Newest" is the same order `getNftOwnership` reads in: ledger, then eventId.
 * A prune that picked a different survivor than the reader would keep the
 * wrong row.
 *
 * Raw SQL because the keep-the-newest rule is a correlated subquery that
 * `deleteMany` cannot express. Scoped to one network in both the outer delete
 * and the subquery, so pruning one chain can neither delete the other's rows
 * nor keep a row because of the other's.
 */
async function pruneNftTransfers(
  net: Network,
  cutoff: Date,
  batchSize: number
): Promise<number> {
  // Bounded to one batch of ids (#373): the outer delete only touches rows
  // the inner select picked, so one statement never holds a lock over every
  // expired row at once. The inner select repeats the age and keep-the-newest
  // rules, scoped to the same network, so the batch is exactly the oldest
  // deletable rows and nothing from the other chain can be picked or kept.
  return prisma.$executeRaw`
    DELETE FROM wraith."NftTransfer" AS doomed
    WHERE doomed."id" IN (
      SELECT t."id"
      FROM wraith."NftTransfer" AS t
      WHERE t."network" = ${net}
        AND t."ledgerClosedAt" < ${cutoff}
        AND EXISTS (
          SELECT 1
          FROM wraith."NftTransfer" AS newer
          WHERE newer."network"    = t."network"
            AND newer."contractId" = t."contractId"
            AND newer."tokenId"    = t."tokenId"
            AND (
              newer."ledger" > t."ledger"
              OR (newer."ledger" = t."ledger" AND newer."eventId" > t."eventId")
            )
        )
      ORDER BY t."id"
      LIMIT ${batchSize}
    )
  `;
}

/**
 * Delete indexed events older than RETENTION_DAYS to keep the DB within
 * free-tier limits. Returns the number of rows deleted across all tables.
 *
 * **Every indexed table, not just transfers.** This pruned `TokenTransfer`
 * alone for a long time while the indexer wrote to four tables, and on
 * 2026-10-27 that filled the shared Supabase disk and put the whole project
 * into read-only mode: `HostFnLog` had reached 1,776 MB over 3.64 million rows
 * — more than every other table in the database combined — while `TokenTransfer`
 * sat at 80 kB precisely because this function was keeping it trimmed. Writes
 * stopped for wraith and Lens together, and recovery meant truncating the table
 * by hand.
 *
 * So the rule, and the reason the list is spelled out rather than defaulted:
 * **a new table the indexer writes to must be added here.** `rollbackToLedger`
 * already enumerates the same four, and the two lists are meant to agree.
 *
 * Scoped to one network, like every other bulk delete here: pruning testnet
 * must never delete mainnet history, which is the more expensive of the two to
 * re-index.
 *
 * Deletes are batched (#373): at most `batchSize` rows per statement, a short
 * pause between batches, and a time budget after which the run stops and the
 * next tick continues where it left off — the rows are still there, still
 * older than the cutoff, so continuing needs no cursor. Tables take turns one
 * batch at a time, so a huge backlog in one table cannot starve the others
 * for the whole budget. Scheduling lives in src/jobs/prune.ts; this function
 * is one bounded run for one network.
 */
export interface PruneOptions {
  /** Rows per delete statement. Default 5,000. */
  batchSize?: number;
  /** Pause between batches, so a long prune yields the database. Default 100ms. */
  pauseMs?: number;
  /**
   * Stop starting new batches after this long and report `complete: false`;
   * the next run continues. Default five minutes, well inside the hourly tick.
   */
  timeBudgetMs?: number;
  /** Reference time for the cutoff; tests pass a fixed value. */
  now?: Date;
  /** Clock for the time budget; tests pass a controllable one. */
  nowMs?: () => number;
  /** Pause implementation; tests pass one that records instead of waiting. */
  sleep?: (ms: number) => Promise<void>;
}

export interface PruneResult {
  network: Network;
  retentionDays: number;
  cutoff: Date;
  /** Rows deleted by this run, per table. */
  deletedByTable: Record<PruneTable, number>;
  total: number;
  /** False when the time budget stopped the run with rows still to delete. */
  complete: boolean;
}

export const PRUNE_BATCH_SIZE = 5_000;
const PRUNE_PAUSE_MS = 100;
const PRUNE_TIME_BUDGET_MS = 5 * 60 * 1000;

function positiveOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * One batch from one Prisma table: pick the oldest expired ids, then delete
 * exactly those. `deleteMany` has no limit, so the id page is what bounds the
 * statement. The delete re-checks network and age, so a row that changed
 * between the two statements is never deleted on the strength of the page.
 * Returns the deleted count and whether the table may still have expired
 * rows (a full page came back).
 */
async function pruneBatch(
  model: {
    findMany: (args: {
      where: { network: Network; ledgerClosedAt: { lt: Date } };
      select: { id: true };
      orderBy: { id: "asc" };
      take: number;
    }) => Promise<Array<{ id: number }>>;
    deleteMany: (args: {
      where: { id: { in: number[] }; network: Network; ledgerClosedAt: { lt: Date } };
    }) => Promise<{ count: number }>;
  },
  net: Network,
  cutoff: Date,
  batchSize: number
): Promise<{ count: number; mayHaveMore: boolean }> {
  const where = { network: net, ledgerClosedAt: { lt: cutoff } };
  // From the primary: a replica that is behind would return ids already
  // deleted, and the job would then stop early for this table.
  const rows = await withPrimary(
    async () =>
      await model.findMany({
        where,
        select: { id: true },
        orderBy: { id: "asc" },
        take: batchSize,
      })
  );
  if (rows.length === 0) return { count: 0, mayHaveMore: false };

  const { count } = await model.deleteMany({
    where: { id: { in: rows.map((row) => row.id) }, ...where },
  });
  // A full page means there may be another. A short page was the last of the
  // expired rows, whatever a concurrent writer did to some of them.
  return { count, mayHaveMore: rows.length >= batchSize };
}

export async function pruneOldTransfersDetailed(
  network?: Network,
  options: PruneOptions = {}
): Promise<PruneResult> {
  const net = resolveNetwork(network);
  const retentionDays = resolveRetentionDays();
  const now = options.now ?? new Date();
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - retentionDays);

  const batchSize = positiveOption(options.batchSize, PRUNE_BATCH_SIZE);
  const pauseMs = nonNegativeOption(options.pauseMs, PRUNE_PAUSE_MS);
  const timeBudgetMs = positiveOption(options.timeBudgetMs, PRUNE_TIME_BUDGET_MS);
  const nowMs = options.nowMs ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }));

  // THE list of tables the indexer writes to, in one place, written out by
  // hand — see the outage note above. A new indexed table must be added here
  // (and its label to PRUNE_TABLES in src/metrics.ts), or it grows until it
  // fills the disk. Each entry deletes one bounded batch and says whether
  // the table may still hold expired rows.
  const tables: Array<{
    label: PruneTable;
    runBatch: () => Promise<{ count: number; mayHaveMore: boolean }>;
  }> = [
    {
      label: "transfers",
      runBatch: () => pruneBatch(prisma.tokenTransfer, net, cutoff, batchSize),
    },
    {
      label: "nftTransfers",
      runBatch: async () => {
        const count = await pruneNftTransfers(net, cutoff, batchSize);
        return { count, mayHaveMore: count >= batchSize };
      },
    },
    {
      label: "hostFnLogs",
      runBatch: () => pruneBatch(prisma.hostFnLog, net, cutoff, batchSize),
    },
    {
      label: "lpShareTransfers",
      runBatch: () => pruneBatch(prisma.lpShareTransfer, net, cutoff, batchSize),
    },
  ];

  const deletedByTable: Record<PruneTable, number> = {
    transfers: 0,
    nftTransfers: 0,
    hostFnLogs: 0,
    lpShareTransfers: 0,
  };
  const remaining = new Set(tables);
  const startedAt = nowMs();
  let batches = 0;
  let complete = true;

  // Round-robin, one batch per table per round. Separate statements rather
  // than one transaction: these are independent deletes, and holding them
  // open together is what makes a prune block everything else.
  while (remaining.size > 0) {
    for (const table of [...remaining]) {
      // The budget is checked before starting a batch, never mid-statement,
      // and the first batch always runs: a budget smaller than one batch
      // must still make progress, or the prune would report incomplete
      // forever while deleting nothing.
      if (batches > 0 && nowMs() - startedAt >= timeBudgetMs) {
        complete = false;
        break;
      }
      if (batches > 0 && pauseMs > 0) {
        await sleep(pauseMs);
        if (nowMs() - startedAt >= timeBudgetMs) {
          complete = false;
          break;
        }
      }

      const batch = await table.runBatch();
      const count =
        Number.isFinite(batch.count) && batch.count > 0 ? Math.floor(batch.count) : 0;
      const { mayHaveMore } = batch;
      batches += 1;
      deletedByTable[table.label] += count;
      // Counted per batch, not at the end, so progress a later failure or
      // budget stop interrupts is still reported.
      recordPruneRowsDeleted(net, table.label, count);
      if (!mayHaveMore) {
        remaining.delete(table);
      } else if (count === 0) {
        // A full page was picked but none of it deleted — a concurrent
        // writer got there first. Spinning on the same page would burn the
        // whole budget; leave the table for the next tick instead.
        remaining.delete(table);
        complete = false;
      }
    }
    if (!complete) break;
  }

  const total = Object.values(deletedByTable).reduce((sum, n) => sum + n, 0);
  if (complete) recordPruneSuccess(net, now);
  if (total > 0 || !complete) {
    const detail = Object.entries(deletedByTable)
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `${label}=${n}`)
      .join(" ");
    console.log(
      `[prune] Deleted ${total} ${net} rows older than ${retentionDays} days ` +
        `(before ${cutoff.toISOString()})${detail ? `: ${detail}` : ""}` +
        (complete ? "" : " — time budget reached, continuing next tick")
    );
  }

  return { network: net, retentionDays, cutoff, deletedByTable, total, complete };
}

export async function pruneOldTransfers(
  network?: Network,
  options: PruneOptions = {}
): Promise<number> {
  return (await pruneOldTransfersDetailed(network, options)).total;
}

// ─── Query helpers ─────────────────────────────────────────────────────────
export type TransferQueryParams = {
  network?: Network;
  tokenDecimals?: (contractId: string, network: Network) => number | undefined;
  address: string;
  direction: "incoming" | "outgoing";
  contractId?: string;
  token?: string;
  filter?: string;
  select?: string[];
  cursor?: string;
  fromLedger?: number;
  toLedger?: number;
  fromDate?: Date;
  toDate?: Date;
  eventTypes?: string[];
  limit?: number;
  offset?: number;
  /** Also run an exact COUNT. Off by default because it is expensive. */
  includeTotal?: boolean;
};

export async function queryTransfers(params: TransferQueryParams) {
  const {
    network,
    tokenDecimals,
    address,
    direction,
    contractId,
    token,
    filter,
    select,
    cursor,
    fromLedger,
    toLedger,
    fromDate,
    toDate,
    eventTypes,
    limit = 50,
    offset = 0,
    includeTotal = false,
  } = params;
  const resolvedNetwork = resolveNetwork(network);

  const baseWhere: Prisma.TokenTransferWhereInput = {
    network: resolvedNetwork,
    ...(direction === "incoming" ? { toAddress: address } : { fromAddress: address }),
    ...(contractId ? { contractId } : {}),
    ...(token ? { contractId: token } : {}),
    ...(eventTypes?.length ? { eventType: { in: eventTypes } } : {}),
    ...(fromLedger || toLedger
      ? {
          ledger: {
            ...(fromLedger ? { gte: fromLedger } : {}),
            ...(toLedger ? { lte: toLedger } : {}),
          },
        }
      : {}),
    ...(fromDate || toDate
      ? {
          ledgerClosedAt: {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          },
        }
      : {}),
  };

  const odataWhere = parseODataFilter(filter, TRANSFER_FIELD_TYPES);
  const where: Prisma.TokenTransferWhereInput = odataWhere
    ? { AND: [baseWhere, odataWhere as Prisma.TokenTransferWhereInput] }
    : baseWhere;

  const requestedSelect = parseODataSelect(select?.join(","), TRANSFER_SELECTABLE_FIELDS);
  const prismaSelect = requestedSelect
    ? {
        id: true,
        contractId: requestedSelect.includes("contractId") || requestedSelect.includes("displayAmount"),
        eventType: requestedSelect.includes("eventType"),
        fromAddress: requestedSelect.includes("fromAddress"),
        toAddress: requestedSelect.includes("toAddress"),
        amount: requestedSelect.includes("amount") || requestedSelect.includes("displayAmount"),
        ledger: requestedSelect.includes("ledger"),
        ledgerClosedAt: requestedSelect.includes("ledgerClosedAt"),
        txHash: requestedSelect.includes("txHash"),
        eventId: requestedSelect.includes("eventId"),
        isSac: requestedSelect.includes("isSac"),
        createdAt: requestedSelect.includes("createdAt"),
      }
    : undefined;

  const cap = Math.min(limit, 200);
  const cursorId = decodeCursor(cursor);

  const [total, transfers] = await observeDbQuery("queryTransfers", async () => {
    const rowsQuery = prisma.tokenTransfer.findMany({
      where,
      orderBy: [{ ledger: "desc" }, { id: "desc" }],
      take: cap + 1,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : { skip: offset }),
      ...(prismaSelect ? { select: prismaSelect } : {}),
    });
    return includeTotal
      ? prisma.$transaction([prisma.tokenTransfer.count({ where }), rowsQuery])
      : ([undefined, await rowsQuery] as const);
  });

  const page = buildListPage(transfers as Array<{ id: number }>, cap);

  return {
    ...totalField(total),
    hasMore: page.hasMore,
    transfers: selectRows(page.rows as Array<Record<string, unknown>>, requestedSelect, {
      displayAmount: (row) => {
        const transfer = row as { amount?: string; contractId?: string };
        return toDisplayAmount(
          String(transfer.amount),
          transfer.contractId ? tokenDecimals?.(transfer.contractId, resolvedNetwork) : undefined,
        );
      },
    }),
    nextCursor: page.nextCursor,
  };
}

export async function queryByTxHash(txHash: string, network?: Network) {
  return prisma.tokenTransfer.findMany({
    where: { network: resolveNetwork(network), txHash },
    orderBy: { id: "asc" },
  });
}

// ─── Summary aggregate query ───────────────────────────────────────────────
export type SummaryQueryParams = {
  network?: Network;
  address: string;
  contractId?: string;
  fromDate?: Date;
  toDate?: Date;
};

type SummaryRow = {
  contractId: string;
  totalReceived: string; // NUMERIC cast to TEXT
  totalSent: string;     // NUMERIC cast to TEXT
  txCount: bigint;       // INT8 — node-postgres returns bigint columns as BigInt
};

/**
 * Returns per-token aggregate totals for an address.
 * Uses a raw SQL query because Prisma cannot SUM string-typed columns.
 */
export async function querySummary(params: SummaryQueryParams): Promise<SummaryRow[]> {
  const { network, address, contractId, fromDate, toDate } = params;

  // Raw SQL bypasses Prisma's where-builder, so the network predicate has to be
  // added by hand here — a missing one would silently sum both chains together.
  const conditions: Prisma.Sql[] = [
    Prisma.sql`"network" = ${resolveNetwork(network)}`,
    Prisma.sql`("toAddress" = ${address} OR "fromAddress" = ${address})`,
  ];
  if (contractId) conditions.push(Prisma.sql`"contractId" = ${contractId}`);
  if (fromDate)   conditions.push(Prisma.sql`"ledgerClosedAt" >= ${fromDate}`);
  if (toDate)     conditions.push(Prisma.sql`"ledgerClosedAt" <= ${toDate}`);

  const where = Prisma.join(conditions, " AND ");

  return prisma.$queryRaw<SummaryRow[]>`
    SELECT
      "contractId",
      COALESCE(SUM(CASE WHEN "toAddress"   = ${address} THEN CAST("amount" AS NUMERIC) ELSE 0 END), 0)::TEXT AS "totalReceived",
      COALESCE(SUM(CASE WHEN "fromAddress" = ${address} THEN CAST("amount" AS NUMERIC) ELSE 0 END), 0)::TEXT AS "totalSent",
      COUNT(*)::INT8 AS "txCount"
    FROM "wraith"."TokenTransfer"
    WHERE ${where}
    GROUP BY "contractId"
    ORDER BY "contractId"
  `;
}

// ─── NFT helpers ───────────────────────────────────────────────────────────

export async function upsertNftTransfers(
  records: NftTransferRecord[],
  network?: Network
): Promise<number> {
  if (records.length === 0) return 0;
  const net = resolveNetwork(network);
  const result = await observeDbQuery("upsertNftTransfers", () =>
    prisma.nftTransfer.createMany({
      data: records.map((r) => ({ ...r, network: net })),
      skipDuplicates: true,
    })
  );
  return result.count;
}

export async function getNftMetadata(
  contractId: string,
  tokenId: string,
  network?: Network
): Promise<{ name: string | null; tokenUri: string | null; fetchedAt: Date } | null> {
  return prisma.nftMetadata.findUnique({
    where: {
      network_contractId_tokenId: { network: resolveNetwork(network), contractId, tokenId },
    },
    // fetchedAt lets enrichment tell a fresh empty row (trusted for a day)
    // from a stale one left by a past failure (retried) — see #366.
    select: { name: true, tokenUri: true, fetchedAt: true },
  });
}

/**
 * Roll back indexed rows to a target ledger sequence.
 * Deletes any rows with ledger > `targetLedger` from event tables
 * and atomically updates the indexer state to reflect the new tip.
 * Returns the number of deleted rows (sum across tables).
 */
export async function rollbackToLedger(
  targetLedger: number,
  network?: Network
): Promise<number> {
  const net = resolveNetwork(network);

  // Every delete is network-scoped. Ledger sequences are per-chain and testnet
  // runs far ahead of mainnet, so an unscoped `ledger > target` would let a
  // testnet reorg delete real mainnet history.
  const [deletedTransfers, deletedNftTransfers, deletedHostFnLogs, deletedLpTransfers, _state] = await prisma.$transaction([
    prisma.tokenTransfer.deleteMany({ where: { network: net, ledger: { gt: targetLedger } } }),
    prisma.nftTransfer.deleteMany({ where: { network: net, ledger: { gt: targetLedger } } }),
    prisma.hostFnLog.deleteMany({ where: { network: net, ledger: { gt: targetLedger } } }),
    prisma.lpShareTransfer.deleteMany({ where: { network: net, ledger: { gt: targetLedger } } }),
    prisma.indexerState.upsert({
      where: { network: net },
      create: { network: net, lastIndexedLedger: targetLedger },
      update: { lastIndexedLedger: targetLedger },
    }),
  ]);

  const totalDeleted =
    (deletedTransfers?.count ?? 0) + (deletedNftTransfers?.count ?? 0) + (deletedHostFnLogs?.count ?? 0) + (deletedLpTransfers?.count ?? 0);

  if (totalDeleted > 0) {
    console.log(`[reorg] Rolled back ${net} to ledger ${targetLedger}, deleted ${totalDeleted} rows`);
  } else {
    console.log(`[reorg] Rolled back ${net} to ledger ${targetLedger}, no rows deleted`);
  }

  return totalDeleted;
}

export async function upsertNftMetadata(
  contractId: string,
  tokenId: string,
  data: NftMetadataPayload,
  network?: Network
): Promise<void> {
  const net = resolveNetwork(network);
  await prisma.nftMetadata.upsert({
    where: { network_contractId_tokenId: { network: net, contractId, tokenId } },
    create: {
      network: net,
      contractId,
      tokenId,
      name: data.name ?? null,
      tokenUri: data.tokenUri ?? null,
    },
    update: { name: data.name ?? null, tokenUri: data.tokenUri ?? null, fetchedAt: new Date() },
  });
}

export type NftTransferQueryParams = {
  network?: Network;
  contractId?: string;
  tokenId?: string;
  address?: string;
  filter?: string;
  select?: string[];
  cursor?: string;
  fromLedger?: number;
  toLedger?: number;
  limit?: number;
  offset?: number;
  /** Also run an exact COUNT. Off by default because it is expensive. */
  includeTotal?: boolean;
};

export async function queryNftTransfers(params: NftTransferQueryParams) {
  const {
    network,
    contractId,
    tokenId,
    address,
    filter,
    select,
    cursor,
    fromLedger,
    toLedger,
    limit = 50,
    offset = 0,
    includeTotal = false,
  } = params;

  const baseWhere: Prisma.NftTransferWhereInput = {
    network: resolveNetwork(network),
    ...(contractId ? { contractId } : {}),
    ...(tokenId ? { tokenId } : {}),
    ...(address ? { OR: [{ fromAddress: address }, { toAddress: address }] } : {}),
    ...(fromLedger || toLedger
      ? {
          ledger: {
            ...(fromLedger ? { gte: fromLedger } : {}),
            ...(toLedger ? { lte: toLedger } : {}),
          },
        }
      : {}),
  };

  const odataWhere = parseODataFilter(filter, NFT_TRANSFER_FIELD_TYPES);
  const where: Prisma.NftTransferWhereInput = odataWhere
    ? { AND: [baseWhere, odataWhere as Prisma.NftTransferWhereInput] }
    : baseWhere;

  const requestedSelect = parseODataSelect(select?.join(","), NFT_TRANSFER_SELECTABLE_FIELDS);
  const prismaSelect = requestedSelect
    ? {
        id: true,
        contractId: requestedSelect.includes("contractId"),
        tokenId: requestedSelect.includes("tokenId"),
        fromAddress: requestedSelect.includes("fromAddress"),
        toAddress: requestedSelect.includes("toAddress"),
        ledger: requestedSelect.includes("ledger"),
        ledgerClosedAt: requestedSelect.includes("ledgerClosedAt"),
        txHash: requestedSelect.includes("txHash"),
        eventId: requestedSelect.includes("eventId"),
        createdAt: requestedSelect.includes("createdAt"),
      }
    : undefined;

  const cap = Math.min(limit, 200);
  const cursorId = decodeCursor(cursor);
  const rowsQuery = prisma.nftTransfer.findMany({
    where,
    orderBy: [{ ledger: "desc" }, { id: "desc" }],
    take: cap + 1,
    ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : { skip: offset }),
    ...(prismaSelect ? { select: prismaSelect } : {}),
  });
  const [total, transfers] = includeTotal
    ? await prisma.$transaction([prisma.nftTransfer.count({ where }), rowsQuery])
    : ([undefined, await rowsQuery] as const);

  const page = buildListPage(transfers as Array<{ id: number }>, cap);

  return {
    ...totalField(total),
    hasMore: page.hasMore,
    transfers: selectRows(page.rows as Array<Record<string, unknown>>, requestedSelect),
    nextCursor: page.nextCursor,
  };
}

/**
 * What the index knows about one token's holder (#441).
 *
 *  - `owned`   — the newest event gave the token to `owner`.
 *  - `burned`  — the newest event is a burn: the token existed and has no owner.
 *  - `unknown` — no event for this token is indexed at all.
 *
 * `burned` and `unknown` are different facts that both used to come back as
 * "no owner". A route can answer them differently without another query.
 */
export type NftOwnership =
  | { status: "owned"; owner: string }
  | { status: "burned" }
  | { status: "unknown" };

/**
 * Resolve a token's holder from its newest event.
 *
 * Newest means highest ledger, then highest `eventId`. Not `id`: that is
 * insertion order, and a backfill inserts old ledgers after new ones, so two
 * events in one ledger can land in either order. `eventId` is the Stellar RPC
 * paging token — a fixed-width ledger/transaction/operation position followed
 * by the event's index — so comparing it as text follows the order the events
 * happened in. It is also unique per network, so no two rows ever tie.
 *
 * The row is read without a `toAddress` filter on purpose. A burn is stored
 * with `toAddress = null`; filtering those rows out made the lookup fall back
 * to whoever held the token before the burn.
 */
export async function getNftOwnership(
  contractId: string,
  tokenId: string,
  network?: Network
): Promise<NftOwnership> {
  const latest = await prisma.nftTransfer.findFirst({
    where: { network: resolveNetwork(network), contractId, tokenId },
    orderBy: [{ ledger: "desc" }, { eventId: "desc" }],
    select: { toAddress: true },
  });
  if (!latest) return { status: "unknown" };
  if (latest.toAddress === null) return { status: "burned" };
  return { status: "owned", owner: latest.toAddress };
}

/**
 * Return the current owner of a token, or null when it has none to report.
 *
 * Null covers both a burned token and a token that was never indexed; the
 * route still answers 404 for either. Use {@link getNftOwnership} to tell them
 * apart.
 */
export async function getNftOwner(
  contractId: string,
  tokenId: string,
  network?: Network
): Promise<string | null> {
  const ownership = await getNftOwnership(contractId, tokenId, network);
  return ownership.status === "owned" ? ownership.owner : null;
}

// ─── Account summary helpers ───────────────────────────────────────────────

/**
 * Pairs per multi-row `INSERT`. Eight bound parameters per row keeps one
 * statement far below Postgres's 65535-parameter limit, while a 1,000-address
 * batch — the size a busy ledger produces — is still a single statement.
 */
export const ACCOUNT_SUMMARY_CHUNK_SIZE = 1000;

/**
 * Incrementally update materialized aggregates for every address touched by
 * `records`. Called inside the same logical write as upsertTransfers so the
 * two tables never diverge.
 *
 * Strategy:
 *   1. Accumulate per-(address, contractId) deltas in memory, so each pair
 *      appears exactly once — Postgres rejects an `ON CONFLICT DO UPDATE` that
 *      touches the same row twice in one statement.
 *   2. Emit a multi-row raw UPSERT for each fixed-size chunk of pairs, all
 *      inside one transaction, so a batch either applies completely or not at
 *      all.
 *
 * Using raw SQL because Prisma cannot do arithmetic on string-typed NUMERIC columns.
 */
export async function upsertAccountSummaries(
  records: TransferRecord[],
  network?: Network
): Promise<void> {
  if (records.length === 0) return;
  // Deliberately not called `net` — this table already has a `net` column
  // holding a balance, and the SQL below references both.
  const networkName = resolveNetwork(network);

  // Accumulate deltas keyed by "address|contractId"
  const deltas = new Map<
    string,
    { address: string; contractId: string; sent: bigint; received: bigint; count: number; lastAt: Date }
  >();

  const touch = (address: string, contractId: string, sent: bigint, received: bigint, at: Date) => {
    const key = `${address}|${contractId}`;
    const prev = deltas.get(key) ?? { address, contractId, sent: 0n, received: 0n, count: 0, lastAt: at };
    deltas.set(key, {
      address,
      contractId,
      sent: prev.sent + sent,
      received: prev.received + received,
      count: prev.count + 1,
      lastAt: at > prev.lastAt ? at : prev.lastAt,
    });
  };

  for (const { contractId, fromAddress, toAddress, amount, ledgerClosedAt } of records) {
    const amt = BigInt(amount);
    if (fromAddress) touch(fromAddress, contractId, amt, 0n, ledgerClosedAt);
    if (toAddress)   touch(toAddress,   contractId, 0n, amt, ledgerClosedAt);
  }

  const pairs = [...deltas.values()];
  const statements: Prisma.Sql[] = [];

  for (let i = 0; i < pairs.length; i += ACCOUNT_SUMMARY_CHUNK_SIZE) {
    const rows = pairs
      .slice(i, i + ACCOUNT_SUMMARY_CHUNK_SIZE)
      .map(
        ({ address, contractId, sent, received, count, lastAt }) =>
          Prisma.sql`(${networkName}, ${address}, ${contractId}, ${sent.toString()}, ${received.toString()}, ${(received - sent).toString()}, ${count}, ${lastAt}, NOW())`
      );

    // The ON CONFLICT target must name the same columns as the unique index,
    // which #159 widened to (network, address, contractId). Leaving the old
    // two-column target here would raise
    // "no unique or exclusion constraint matching the ON CONFLICT specification"
    // on every write, not merely mis-scope the aggregate.
    statements.push(Prisma.sql`
      INSERT INTO wraith."AccountSummary"
        ("network", address, "contractId", "totalSent", "totalReceived", net, "txCount", "lastActivityAt", "updatedAt")
      VALUES ${Prisma.join(rows)}
      ON CONFLICT ("network", address, "contractId") DO UPDATE SET
        "totalSent"      = (wraith."AccountSummary"."totalSent"::NUMERIC     + EXCLUDED."totalSent"::NUMERIC)::TEXT,
        "totalReceived"  = (wraith."AccountSummary"."totalReceived"::NUMERIC  + EXCLUDED."totalReceived"::NUMERIC)::TEXT,
        net              = (wraith."AccountSummary"."totalReceived"::NUMERIC  + EXCLUDED."totalReceived"::NUMERIC
                           - wraith."AccountSummary"."totalSent"::NUMERIC     - EXCLUDED."totalSent"::NUMERIC)::TEXT,
        "txCount"        = wraith."AccountSummary"."txCount" + EXCLUDED."txCount",
        "lastActivityAt" = GREATEST(wraith."AccountSummary"."lastActivityAt", EXCLUDED."lastActivityAt"),
        "updatedAt"      = NOW()
    `);
  }

  // One transaction for every chunk: all of the batch applies, or none of it.
  await prisma.$transaction(statements.map((statement) => prisma.$executeRaw(statement)));
}

/**
 * Return all asset rows for a given address, optionally filtered to one contract.
 * O(1) — reads directly from the materialized AccountSummary table.
 */
export async function getAccountSummary(
  address: string,
  contractId?: string,
  network?: Network
) {
  return prisma.accountSummary.findMany({
    where: {
      network: resolveNetwork(network),
      address,
      ...(contractId ? { contractId } : {}),
    },
    orderBy: { lastActivityAt: "desc" },
    select: {
      contractId:     true,
      totalSent:      true,
      totalReceived:  true,
      net:            true,
      txCount:        true,
      lastActivityAt: true,
    },
  });
}

export type AccountSummaryQueryParams = {
  network?: Network;
  address: string;
  contractId?: string;
  filter?: string;
  select?: string[];
  cursor?: string;
  limit?: number;
  offset?: number;
  /** Also run an exact COUNT. Off by default because it is expensive. */
  includeTotal?: boolean;
};

export async function queryAccountSummaries(params: AccountSummaryQueryParams) {
  const {
    network,
    address,
    contractId,
    filter,
    select,
    cursor,
    limit = 50,
    offset = 0,
    includeTotal = false,
  } = params;

  const baseWhere: Prisma.AccountSummaryWhereInput = {
    network: resolveNetwork(network),
    address,
    ...(contractId ? { contractId } : {}),
  };

  const odataWhere = parseODataFilter(filter, ACCOUNT_SUMMARY_FIELD_TYPES);
  const where: Prisma.AccountSummaryWhereInput = odataWhere
    ? { AND: [baseWhere, odataWhere as Prisma.AccountSummaryWhereInput] }
    : baseWhere;

  const requestedSelect = parseODataSelect(select?.join(","), ACCOUNT_SUMMARY_SELECTABLE_FIELDS);
  const prismaSelect = requestedSelect
    ? {
        id: true,
        address: requestedSelect.includes("address"),
        contractId: requestedSelect.includes("contractId"),
        totalSent: requestedSelect.includes("totalSent"),
        totalReceived: requestedSelect.includes("totalReceived"),
        net: requestedSelect.includes("net"),
        txCount: requestedSelect.includes("txCount"),
        lastActivityAt: requestedSelect.includes("lastActivityAt"),
        updatedAt: requestedSelect.includes("updatedAt"),
      }
    : undefined;

  const cap = Math.min(limit, 200);
  const cursorId = decodeCursor(cursor);
  const rowsQuery = prisma.accountSummary.findMany({
    where,
    orderBy: [{ lastActivityAt: "desc" }, { id: "desc" }],
    take: cap + 1,
    ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : { skip: offset }),
    ...(prismaSelect ? { select: prismaSelect } : {}),
  });
  const [total, rows] = includeTotal
    ? await prisma.$transaction([prisma.accountSummary.count({ where }), rowsQuery])
    : ([undefined, await rowsQuery] as const);

  const page = buildListPage(rows as Array<{ id: number }>, cap);

  return {
    ...totalField(total),
    hasMore: page.hasMore,
    transfers: selectRows(page.rows as Array<Record<string, unknown>>, requestedSelect, {
      displayTotalSent: (row) => row.totalSent,
      displayTotalReceived: (row) => row.totalReceived,
      displayNet: (row) => row.net,
    }),
    nextCursor: page.nextCursor,
  };
}

// ─── Combined address query ────────────────────────────────────────────────
export type AllTransfersQueryParams = {
  network?: Network;
  tokenDecimals?: (contractId: string, network: Network) => number | undefined;
  address: string;
  contractId?: string;
  token?: string;
  filter?: string;
  select?: string[];
  cursor?: string;
  fromLedger?: number;
  toLedger?: number;
  fromDate?: Date;
  toDate?: Date;
  eventTypes?: string[];
  limit?: number;
  offset?: number;
  /** Also run an exact COUNT. Off by default because it is expensive. */
  includeTotal?: boolean;
};

export async function queryAllTransfers(params: AllTransfersQueryParams) {
  const {
    network,
    tokenDecimals,
    address,
    contractId,
    token,
    filter,
    select,
    cursor,
    fromLedger,
    toLedger,
    fromDate,
    toDate,
    eventTypes,
    limit = 50,
    offset = 0,
    includeTotal = false,
  } = params;
  const resolvedNetwork = resolveNetwork(network);

  const baseWhere: Prisma.TokenTransferWhereInput = {
    network: resolvedNetwork,
    OR: [{ toAddress: address }, { fromAddress: address }],
    ...(contractId ? { contractId } : {}),
    ...(token ? { contractId: token } : {}),
    ...(eventTypes?.length ? { eventType: { in: eventTypes } } : {}),
    ...(fromLedger || toLedger
      ? {
          ledger: {
            ...(fromLedger ? { gte: fromLedger } : {}),
            ...(toLedger ? { lte: toLedger } : {}),
          },
        }
      : {}),
    ...(fromDate || toDate
      ? {
          ledgerClosedAt: {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          },
        }
      : {}),
  };

  const odataWhere = parseODataFilter(filter, TRANSFER_FIELD_TYPES);
  const where: Prisma.TokenTransferWhereInput = odataWhere
    ? { AND: [baseWhere, odataWhere as Prisma.TokenTransferWhereInput] }
    : baseWhere;

  const cap = Math.min(limit, 200);
  const cursorId = decodeCursor(cursor);
  const requestedSelect = parseODataSelect(select?.join(","), TRANSFER_SELECTABLE_FIELDS);
  const prismaSelect = requestedSelect
    ? {
        id: true,
        contractId: requestedSelect.includes("contractId") || requestedSelect.includes("displayAmount"),
        eventType: requestedSelect.includes("eventType"),
        fromAddress: requestedSelect.includes("fromAddress"),
        toAddress: requestedSelect.includes("toAddress"),
        amount: requestedSelect.includes("amount") || requestedSelect.includes("displayAmount"),
        ledger: requestedSelect.includes("ledger"),
        ledgerClosedAt: requestedSelect.includes("ledgerClosedAt"),
        txHash: requestedSelect.includes("txHash"),
        eventId: requestedSelect.includes("eventId"),
        isSac: requestedSelect.includes("isSac"),
        createdAt: requestedSelect.includes("createdAt"),
      }
    : undefined;

  const rowsQuery = prisma.tokenTransfer.findMany({
    where,
    orderBy: [{ ledger: "desc" }, { id: "desc" }],
    take: cap + 1,
    ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : { skip: offset }),
    ...(prismaSelect ? { select: prismaSelect } : {}),
  });
  const [total, rows] = includeTotal
    ? await prisma.$transaction([prisma.tokenTransfer.count({ where }), rowsQuery])
    : ([undefined, await rowsQuery] as const);

  const page = buildListPage(rows as Array<{ id: number }>, cap);

  const transfers = selectRows(page.rows as Array<Record<string, unknown>>, requestedSelect ? [...requestedSelect, "direction"] : undefined, {
    displayAmount: (row) => {
      const transfer = row as { amount?: string; contractId?: string };
      return toDisplayAmount(
        String(transfer.amount),
        transfer.contractId ? tokenDecimals?.(transfer.contractId, resolvedNetwork) : undefined,
      );
    },
    direction: (row) => ((row as { toAddress?: string | null }).toAddress === address ? "incoming" : "outgoing"),
  });

  return { ...totalField(total), hasMore: page.hasMore, transfers, nextCursor: page.nextCursor };
}

// ─── Popular assets query ──────────────────────────────────────────────────
export type PopularAssetsQueryParams = {
  network?: Network;
  fromDate: Date;
  by: string;
  limit: number;
  offset: number;
};

type PopularAssetRow = {
  contractId: string;
  transferCount: bigint;
  volume: string;
};

export async function queryPopularAssets(params: PopularAssetsQueryParams) {
  const { network, fromDate, by, limit, offset } = params;
  const net = resolveNetwork(network);
  const cap = Math.min(limit, 100);

  const orderClause = by === "volume"
    ? Prisma.sql`SUM(CAST("amount" AS NUMERIC)) DESC`
    : Prisma.sql`COUNT(*) DESC`;

  // Both halves filter on network. Leaving it off the count but not the page
  // (or vice versa) would return a total that disagrees with the rows.
  const countResult = await prisma.$queryRaw<Array<{ total: bigint }>>`
    SELECT COUNT(DISTINCT "contractId")::INT8 AS "total"
    FROM "wraith"."TokenTransfer"
    WHERE "network" = ${net} AND "ledgerClosedAt" >= ${fromDate}
  `;
  const total = Number(countResult[0]?.total ?? 0);

  const assets = await prisma.$queryRaw<PopularAssetRow[]>`
    SELECT
      "contractId",
      COUNT(*)::INT8 AS "transferCount",
      COALESCE(SUM(CAST("amount" AS NUMERIC)), 0)::TEXT AS "volume"
    FROM "wraith"."TokenTransfer"
    WHERE "network" = ${net} AND "ledgerClosedAt" >= ${fromDate}
    GROUP BY "contractId"
    ORDER BY ${orderClause}
    LIMIT ${cap}
    OFFSET ${offset}
  `;

  return { total, assets };
}

// ─── Stealth Announcements ──────────────────────────────────────────────────
export {
  queryAnnouncements,
  upsertAnnouncements,
  type StealthAnnouncementRecord,
  type AnnouncementQueryParams,
  type AnnouncementPage,
} from "./stealth/announcements";


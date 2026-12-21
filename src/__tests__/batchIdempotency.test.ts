/**
 * Replay idempotency for AccountSummary updates and live transfer broadcasts (#367).
 *
 * `processEventBatch` previously checked `if (inserted > 0)` and then passed the
 * entire input `records` array to `upsertAccountSummaries` and `emitTransfer`.
 * Any overlapping batch containing at least one new transfer alongside already-
 * indexed transfers therefore double-counted those existing transfers in
 * `AccountSummary` and re-emitted them on `transfer:new` (triggering duplicate
 * WebSocket, GraphQL subscription, and webhook deliveries).
 *
 * This suite exercises the real `upsertTransfersReturning` (against a Prisma
 * client mock enforcing `(network, eventId)` uniqueness just like Postgres
 * `INSERT ... ON CONFLICT DO NOTHING RETURNING "eventId"`), the real
 * `processEventBatch`, the real `pollParallel` dispatcher, and the real
 * `transferEmitter`.
 *
 * It also covers the host-fn log path, which had the same shape: every event
 * in the batch is stored as a `HostFnLog` row, and `hostfnlog:new` used to
 * fire for every record in the batch — duplicates included, and even when
 * the store itself failed. Only newly stored rows may emit.
 */

import { StrKey, Address, nativeToScVal } from "@stellar/stellar-sdk";
import type { RawEvent } from "../rpc";
import type { Network } from "../network";
import type { HostFnLogEvent, TransferEvent } from "../events";

type SummaryEntry = {
  network: Network;
  sent: bigint;
  received: bigint;
  txCount: number;
};

type CreateManyAndReturnArgs = {
  data: Array<{ network: string; eventId: string } & Record<string, unknown>>;
  skipDuplicates?: boolean;
  select?: { eventId?: boolean };
};

const mockTransfersTable = new Map<string, Record<string, unknown>>();
const mockHostFnTable = new Map<string, Record<string, unknown>>();
const mockAccountSummaries = new Map<string, SummaryEntry>();
const mockCreateManyAndReturnCalls: CreateManyAndReturnArgs[] = [];
const mockHostFnCreateManyAndReturnCalls: CreateManyAndReturnArgs[] = [];
let mockHostFnStoreFails = false;

const mockCreateManyAndReturn = jest.fn(async (args: CreateManyAndReturnArgs) => {
  mockCreateManyAndReturnCalls.push(args);
  const inserted: Array<{ eventId: string }> = [];
  for (const row of args.data) {
    const key = `${row.network}:${row.eventId}`;
    if (mockTransfersTable.has(key)) {
      if (args.skipDuplicates) continue;
      throw new Error(`Unique constraint failed on (network, eventId): ${key}`);
    }
    mockTransfersTable.set(key, { ...row });
    inserted.push({ eventId: row.eventId });
  }
  return inserted;
});

const mockHostFnCreateManyAndReturn = jest.fn(async (args: CreateManyAndReturnArgs) => {
  mockHostFnCreateManyAndReturnCalls.push(args);
  if (mockHostFnStoreFails) throw new Error("host-fn store unavailable");
  const inserted: Array<{ eventId: string }> = [];
  for (const row of args.data) {
    const key = `${row.network}:${row.eventId}`;
    if (mockHostFnTable.has(key)) {
      if (args.skipDuplicates) continue;
      throw new Error(`Unique constraint failed on (network, eventId): ${key}`);
    }
    mockHostFnTable.set(key, { ...row });
    inserted.push({ eventId: row.eventId });
  }
  return inserted;
});

type SqlLike = { strings: readonly string[]; values: unknown[] };

/**
 * Mirror the arithmetic of `upsertAccountSummaries` in src/db.ts for one row.
 * The bound parameters of a row are: networkName, address, contractId,
 * totalSent, totalReceived, net, txCount, lastActivityAt (`net` and
 * `lastActivityAt` are recomputed or compared, never accumulated).
 */
function applySummaryRow(values: unknown[]) {
  const [networkName, address, contractId, sentStr, receivedStr, , count] = values as [
    Network,
    string,
    string,
    string,
    string,
    string,
    number,
  ];
  const key = `${networkName}:${address}:${contractId}`;
  const prev = mockAccountSummaries.get(key) ?? {
    network: networkName,
    sent: 0n,
    received: 0n,
    txCount: 0,
  };
  mockAccountSummaries.set(key, {
    network: networkName,
    sent: prev.sent + BigInt(sentStr),
    received: prev.received + BigInt(receivedStr),
    txCount: prev.txCount + count,
  });
}

const mockExecuteRaw = jest.fn(async (query: unknown) => {
  // Since #450 the totals go out as one multi-row statement per chunk: the
  // statement binds the row list, and each row is its own Prisma.Sql carrying
  // that row's parameters. Anything else is treated as a single flat row.
  const statement = (query ?? {}) as SqlLike;
  const bound = Array.isArray(statement.values) ? statement.values : [];
  const batch = bound[0];
  const rows: Array<{ values: unknown[] }> = Array.isArray(batch)
    ? (batch as Array<{ values: unknown[] }>)
    : [{ values: bound }];

  for (const row of rows) applySummaryRow(row.values);
  return rows.length;
});

jest.mock("@prisma/client", () => ({
  PrismaClient: jest.fn().mockImplementation(() => ({
    tokenTransfer: {
      createManyAndReturn: mockCreateManyAndReturn,
      createMany: jest.fn(async () => ({ count: 0 })),
    },
    nftTransfer: {
      createMany: jest.fn(async () => ({ count: 0 })),
    },
    hostFnLog: {
      createManyAndReturn: mockHostFnCreateManyAndReturn,
      createMany: jest.fn(async () => ({ count: 0 })),
    },
    nftMetadata: {
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async () => undefined),
    },
    indexerState: {
      upsert: jest.fn(async () => undefined),
    },
    // The batch upsert wraps every chunk in one transaction (#450).
    $transaction: jest.fn((ops: unknown) =>
      Array.isArray(ops) ? Promise.all(ops) : Promise.reject(new Error("interactive transaction not mocked"))
    ),
    $executeRaw: mockExecuteRaw,
    $queryRaw: jest.fn(async () => []),
    $on: jest.fn(),
  })),
  Prisma: {
    sql: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })),
    join: jest.fn((arr: unknown[]) => arr),
    empty: "",
    JsonNull: {},
  },
}));

jest.mock("../indexer/sac-detect", () => ({
  tagSacTransfers: jest.fn(async () => undefined),
}));

jest.mock("../tokenCache", () => ({
  getTokenMetadata: jest.fn(async () => undefined),
}));

// No host-fn-log mock: the real parser and the real
// upsertHostFnLogsReturning run against the Prisma mock above.

jest.mock("../indexer/lp-shares", () => ({
  ...jest.requireActual("../indexer/lp-shares"),
  upsertLpShareTransfers: jest.fn(async () => 0),
}));

import { processEventBatch } from "../indexer/batch";
import { partitionByContract, pollParallel } from "../indexer/parallel";
import { upsertTransfersReturning, type TransferRecord } from "../db";
import { hostFnLogEmitter, transferEmitter } from "../events";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const account = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));

const CONTRACT_A = contract(1);
// Pick a second valid contract ID that hashes into the opposite shard under
// partitionByContract(..., 2) so the parallel test genuinely runs two workers.
const CONTRACT_B = (() => {
  for (let i = 2; i < 64; i++) {
    const candidate = contract(i);
    if (partitionByContract([CONTRACT_A, candidate], 2).length === 2) return candidate;
  }
  throw new Error("Could not find two contracts in distinct partitions");
})();
const ALICE = account(41);
const BOB = account(42);
const CAROL = account(43);

const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

function makeTransferEvent(
  eventId: string,
  contractId: string,
  from: string,
  to: string,
  amount: bigint,
  ledger: number,
): RawEvent {
  return {
    id: eventId,
    type: "contract",
    ledger,
    ledgerClosedAt: "2026-01-15T00:00:00Z",
    contractId,
    txHash: `tx-${eventId}`,
    topic: [sym("transfer"), addr(from), addr(to)],
    value: i128(amount),
  };
}

describe("processEventBatch replay idempotency (#367)", () => {
  const emitted: TransferEvent[] = [];
  const onTransfer = (ev: TransferEvent) => {
    emitted.push(ev);
  };
  const emittedHostFn: HostFnLogEvent[] = [];
  const onHostFn = (ev: HostFnLogEvent) => {
    emittedHostFn.push(ev);
  };

  beforeEach(() => {
    mockTransfersTable.clear();
    mockHostFnTable.clear();
    mockAccountSummaries.clear();
    mockCreateManyAndReturnCalls.length = 0;
    mockHostFnCreateManyAndReturnCalls.length = 0;
    mockHostFnStoreFails = false;
    mockCreateManyAndReturn.mockClear();
    mockHostFnCreateManyAndReturn.mockClear();
    mockExecuteRaw.mockClear();
    emitted.length = 0;
    emittedHostFn.length = 0;
    transferEmitter.on("transfer:new", onTransfer);
    hostFnLogEmitter.on("hostfnlog:new", onHostFn);
  });

  afterEach(() => {
    transferEmitter.off("transfer:new", onTransfer);
    hostFnLogEmitter.off("hostfnlog:new", onHostFn);
  });

  it("replaying an identical batch leaves AccountSummary unchanged and emits no duplicate events", async () => {
    const batch = [
      makeTransferEvent("0000100-00001", CONTRACT_A, ALICE, BOB, 100n, 100),
      makeTransferEvent("0000101-00001", CONTRACT_A, BOB, CAROL, 40n, 101),
    ];
    const ctx = { network: "testnet" as const, knownLpPools: new Set<string>() };

    const first = await processEventBatch(batch, ctx);
    expect(first.fungibleInserted).toBe(2);
    expect(emitted.map((e) => e.eventId)).toEqual(["0000100-00001", "0000101-00001"]);
    expect(emittedHostFn.map((e) => e.eventId)).toEqual(["0000100-00001", "0000101-00001"]);

    const aliceBefore = { ...mockAccountSummaries.get(`testnet:${ALICE}:${CONTRACT_A}`)! };
    const bobBefore = { ...mockAccountSummaries.get(`testnet:${BOB}:${CONTRACT_A}`)! };
    const carolBefore = { ...mockAccountSummaries.get(`testnet:${CAROL}:${CONTRACT_A}`)! };
    expect(aliceBefore).toEqual({ network: "testnet", sent: 100n, received: 0n, txCount: 1 });
    expect(bobBefore).toEqual({ network: "testnet", sent: 40n, received: 100n, txCount: 2 });
    expect(carolBefore).toEqual({ network: "testnet", sent: 0n, received: 40n, txCount: 1 });

    emitted.length = 0;
    emittedHostFn.length = 0;
    mockExecuteRaw.mockClear();

    // Replay the exact same batch: zero new rows, zero summary writes, zero events.
    const second = await processEventBatch(batch, ctx);
    expect(second.fungibleInserted).toBe(0);
    expect(mockExecuteRaw).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
    expect(emittedHostFn).toHaveLength(0);
    // One host-fn insert statement per batch, reporting which rows were new.
    expect(mockHostFnCreateManyAndReturnCalls).toHaveLength(2);
    expect(mockHostFnCreateManyAndReturnCalls[1].skipDuplicates).toBe(true);
    expect(mockHostFnCreateManyAndReturnCalls[1].select).toEqual({ eventId: true });
    expect(mockAccountSummaries.get(`testnet:${ALICE}:${CONTRACT_A}`)).toEqual(aliceBefore);
    expect(mockAccountSummaries.get(`testnet:${BOB}:${CONTRACT_A}`)).toEqual(bobBefore);
    expect(mockAccountSummaries.get(`testnet:${CAROL}:${CONTRACT_A}`)).toEqual(carolBefore);
  });

  it("updates AccountSummary and emits transfer:new ONLY for the new record in a mixed (existing + new) batch", async () => {
    // Regression test for #367: on main this fails because `inserted > 0` forwarded
    // the entire `records` array (including the already-indexed eventA) to
    // `upsertAccountSummaries` and `emitTransfer`, leaving ALICE with sent=450, txCount=3
    // and emitting `eventA` twice.
    const eventA = makeTransferEvent("0000200-00001", CONTRACT_A, ALICE, BOB, 100n, 200);
    const eventB = makeTransferEvent("0000201-00001", CONTRACT_A, ALICE, BOB, 250n, 201);
    const ctx = { network: "testnet" as const, knownLpPools: new Set<string>() };

    // Pass 1: ingest eventA alone.
    const pass1 = await processEventBatch([eventA], ctx);
    expect(pass1.fungibleInserted).toBe(1);
    expect(emitted.map((e) => e.eventId)).toEqual([eventA.id]);
    expect(emittedHostFn.map((e) => e.eventId)).toEqual([eventA.id]);

    emitted.length = 0;
    emittedHostFn.length = 0;

    // Pass 2: replay eventA alongside a new eventB in the same batch.
    const pass2 = await processEventBatch([eventA, eventB], ctx);
    expect(pass2.fungibleInserted).toBe(1);

    // AccountSummary must reflect eventA + eventB exactly once (100 + 250 = 350, txCount = 2).
    expect(mockAccountSummaries.get(`testnet:${ALICE}:${CONTRACT_A}`)).toEqual({
      network: "testnet",
      sent: 350n,
      received: 0n,
      txCount: 2,
    });
    expect(mockAccountSummaries.get(`testnet:${BOB}:${CONTRACT_A}`)).toEqual({
      network: "testnet",
      sent: 0n,
      received: 350n,
      txCount: 2,
    });

    // Live subscribers must receive ONLY eventB, never a duplicate of eventA.
    expect(emitted).toHaveLength(1);
    expect(emitted[0].eventId).toBe(eventB.id);
    expect(emitted[0].amount).toBe("250");
    expect(emitted[0].network).toBe("testnet");
    // Same for hostfnlog:new subscribers.
    expect(emittedHostFn.map((e) => e.eventId)).toEqual([eventB.id]);
    expect(emittedHostFn[0].network).toBe("testnet");
  });

  it("uses a single createManyAndReturn query with skipDuplicates, deduplicates within-batch duplicates, and isolates networks", async () => {
    const duplicateInBatch = makeTransferEvent("0000300-00001", CONTRACT_A, ALICE, BOB, 75n, 300);
    const testnetCtx = { network: "testnet" as const, knownLpPools: new Set<string>() };
    const mainnetCtx = { network: "mainnet" as const, knownLpPools: new Set<string>() };

    // Same eventId appearing twice in one batch must only insert, summarize, and emit once.
    const resTestnet = await processEventBatch([duplicateInBatch, duplicateInBatch], testnetCtx);
    expect(resTestnet.fungibleInserted).toBe(1);
    expect(mockCreateManyAndReturnCalls).toHaveLength(1);
    expect(mockCreateManyAndReturnCalls[0].skipDuplicates).toBe(true);
    expect(mockCreateManyAndReturnCalls[0].select).toEqual({ eventId: true });
    expect(mockAccountSummaries.get(`testnet:${ALICE}:${CONTRACT_A}`)).toEqual({
      network: "testnet",
      sent: 75n,
      received: 0n,
      txCount: 1,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].network).toBe("testnet");
    expect(emittedHostFn.map((e) => e.eventId)).toEqual([duplicateInBatch.id]);

    emitted.length = 0;
    emittedHostFn.length = 0;

    // The same eventId on mainnet is distinct under `(network, eventId)` and must insert cleanly.
    const resMainnet = await processEventBatch([duplicateInBatch], mainnetCtx);
    expect(resMainnet.fungibleInserted).toBe(1);
    expect(mockAccountSummaries.get(`mainnet:${ALICE}:${CONTRACT_A}`)).toEqual({
      network: "mainnet",
      sent: 75n,
      received: 0n,
      txCount: 1,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].network).toBe("mainnet");
    expect(emittedHostFn.map((e) => e.eventId)).toEqual([duplicateInBatch.id]);
    expect(emittedHostFn[0].network).toBe("mainnet");
  });

  it("keeps the sharded pollParallel path idempotent across overlapping replays", async () => {
    const evA1 = makeTransferEvent("0000400-00001", CONTRACT_A, ALICE, BOB, 120n, 400);
    const evB1 = makeTransferEvent("0000400-00002", CONTRACT_B, BOB, CAROL, 60n, 400);
    const evA2 = makeTransferEvent("0000401-00001", CONTRACT_A, ALICE, BOB, 80n, 401);
    const knownLpPools = new Set<string>();
    let fetchCalls = 0;

    const runWindow = (sourceEvents: RawEvent[]) =>
      pollParallel([CONTRACT_A, CONTRACT_B], 400, 401, 1000, 2, "testnet", {
        fetchEvents: async (_from, _to, ids) => {
          fetchCalls++;
          return {
            events: sourceEvents.filter((e) => ids.includes(e.contractId)),
            highestLedger: 401,
          };
        },
        processBatch: (events) =>
          processEventBatch(events, { network: "testnet", knownLpPools }),
      });

    // Pass 1: ingest evA1 and evB1 across two contract shards.
    const firstRun = await runWindow([evA1, evB1]);
    expect(fetchCalls).toBe(2);
    expect(firstRun.totalInserted).toBe(2);
    expect(emitted.map((e) => e.eventId).sort()).toEqual([evA1.id, evB1.id].sort());
    expect(emittedHostFn.map((e) => e.eventId).sort()).toEqual([evA1.id, evB1.id].sort());

    emitted.length = 0;
    emittedHostFn.length = 0;

    // Pass 2: replay evA1 and evB1 together with one new event evA2.
    const secondRun = await runWindow([evA1, evB1, evA2]);
    expect(secondRun.totalInserted).toBe(1);
    expect(emitted.map((e) => e.eventId)).toEqual([evA2.id]);
    expect(emittedHostFn.map((e) => e.eventId)).toEqual([evA2.id]);
    expect(mockAccountSummaries.get(`testnet:${ALICE}:${CONTRACT_A}`)).toEqual({
      network: "testnet",
      sent: 200n,
      received: 0n,
      txCount: 2,
    });
    expect(mockAccountSummaries.get(`testnet:${BOB}:${CONTRACT_B}`)).toEqual({
      network: "testnet",
      sent: 60n,
      received: 0n,
      txCount: 1,
    });
  });

  it("emits no hostfnlog:new when the host-fn store fails, then emits once on retry", async () => {
    const event = makeTransferEvent("0000500-00001", CONTRACT_A, ALICE, BOB, 10n, 500);
    const ctx = { network: "testnet" as const, knownLpPools: new Set<string>() };
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      // The transfer itself stores and emits; the host-fn row does not, so
      // hostfnlog:new must not fire for a row that was never persisted.
      mockHostFnStoreFails = true;
      await processEventBatch([event], ctx);
      expect(emitted.map((e) => e.eventId)).toEqual([event.id]);
      expect(emittedHostFn).toHaveLength(0);
      expect(mockHostFnTable.size).toBe(0);

      // Retry the same batch once the store recovers: the transfer is now a
      // duplicate (no transfer:new, no summary change) but the host-fn row is
      // new, so it stores and emits exactly once.
      mockHostFnStoreFails = false;
      emitted.length = 0;
      await processEventBatch([event], ctx);
      expect(emitted).toHaveLength(0);
      expect(emittedHostFn.map((e) => e.eventId)).toEqual([event.id]);

      // A further replay emits nothing on either channel.
      emittedHostFn.length = 0;
      await processEventBatch([event], ctx);
      expect(emitted).toHaveLength(0);
      expect(emittedHostFn).toHaveLength(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("upsertTransfersReturning returns [] without querying Prisma on empty input", async () => {
    const result: TransferRecord[] = await upsertTransfersReturning([], "testnet");
    expect(result).toEqual([]);
    expect(mockCreateManyAndReturn).not.toHaveBeenCalled();
  });
});

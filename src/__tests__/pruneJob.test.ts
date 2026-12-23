/**
 * Retention pruning as its own job (#373).
 *
 * The prune used to run inside the indexer poll loop, so a network whose
 * loop never started — and everything under SKIP_INDEXER=true — was never
 * pruned, and the deletes it did run blocked indexing. These tests drive
 * the real job and the real `pruneOldTransfersDetailed` against an
 * in-memory stand-in for the four indexed tables, so batching, network
 * isolation and the metrics are exercised rather than mocked away.
 *
 * db.ts resolves its client from `globalThis.prisma` before constructing
 * one, which lets us inject the stand-in and keep this a unit test.
 */
import { readFileSync } from "fs";
import path from "path";

type AnyRecord = Record<string, any>;
type Row = {
  id: number;
  network: string;
  ledgerClosedAt: Date;
  contractId?: string;
  tokenId?: string;
  ledger?: number;
  eventId?: string;
};

const NOW = new Date("2026-12-21T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

function fakePrisma() {
  const tables: Record<string, Row[]> = {
    tokenTransfer: [],
    nftTransfer: [],
    hostFnLog: [],
    lpShareTransfer: [],
  };
  const calls: Array<{ model: string; op: string; args: AnyRecord }> = [];
  const raw: Array<{ sql: string; values: unknown[] }> = [];
  let nextId = 1;

  const model = (name: string) => ({
    findMany: async (args: AnyRecord) => {
      calls.push({ model: name, op: "findMany", args });
      const { network, ledgerClosedAt } = args.where;
      return tables[name]
        .filter((row) => row.network === network && row.ledgerClosedAt < ledgerClosedAt.lt)
        .sort((a, b) => a.id - b.id)
        .slice(0, args.take)
        .map((row) => ({ id: row.id }));
    },
    deleteMany: async (args: AnyRecord) => {
      calls.push({ model: name, op: "deleteMany", args });
      const { id, network, ledgerClosedAt } = args.where;
      const before = tables[name].length;
      tables[name] = tables[name].filter(
        (row) =>
          !(
            id.in.includes(row.id) &&
            row.network === network &&
            row.ledgerClosedAt < ledgerClosedAt.lt
          )
      );
      return { count: before - tables[name].length };
    },
  });

  const stub: AnyRecord = {
    tokenTransfer: model("tokenTransfer"),
    nftTransfer: model("nftTransfer"),
    hostFnLog: model("hostFnLog"),
    lpShareTransfer: model("lpShareTransfer"),
    // The NFT batch delete, applied with the same rules its SQL states:
    // this network, older than the cutoff, a newer row for the same token
    // on the same network, oldest first, at most one batch.
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      raw.push({ sql: strings.join("?"), values });
      const [network, cutoff, batchSize] = values as [string, Date, number];
      const eligible = tables.nftTransfer
        .filter(
          (row) =>
            row.network === network &&
            row.ledgerClosedAt < cutoff &&
            tables.nftTransfer.some(
              (newer) =>
                newer.network === row.network &&
                newer.contractId === row.contractId &&
                newer.tokenId === row.tokenId &&
                ((newer.ledger ?? 0) > (row.ledger ?? 0) ||
                  (newer.ledger === row.ledger && (newer.eventId ?? "") > (row.eventId ?? "")))
            )
        )
        .sort((a, b) => a.id - b.id)
        .slice(0, batchSize);
      const doomed = new Set(eligible.map((row) => row.id));
      tables.nftTransfer = tables.nftTransfer.filter((row) => !doomed.has(row.id));
      return eligible.length;
    },
  };

  const seed = (table: string, rows: Array<Partial<Row>>) => {
    for (const row of rows) {
      tables[table].push({
        id: nextId++,
        network: "testnet",
        ledgerClosedAt: daysAgo(60),
        ...row,
      } as Row);
    }
  };

  const reset = () => {
    for (const name of Object.keys(tables)) tables[name] = [];
    calls.length = 0;
    raw.length = 0;
    nextId = 1;
  };

  return { stub, tables, calls, raw, seed, reset };
}

const fake = fakePrisma();
(globalThis as AnyRecord).prisma = fake.stub;

// Imported after the stub is installed — db.ts binds its client at module load.
import {
  pruneOldTransfers,
  pruneOldTransfersDetailed,
  resolveRetentionDays,
  _resetRetentionWarnings,
  DEFAULT_RETENTION_DAYS,
} from "../db";
import {
  runPruneJob,
  startPruneJob,
  resolvePruneIntervalMs,
  DEFAULT_PRUNE_INTERVAL_MS,
} from "../jobs/prune";
import { renderMetrics, _resetMetrics } from "../metrics";
import type { PruneResult } from "../db";
import type { Network } from "../network";

const originalEnv = { ...process.env };
let warnSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;

beforeEach(() => {
  fake.reset();
  _resetMetrics();
  _resetRetentionWarnings();
  delete process.env.RETENTION_DAYS;
  delete process.env.PRUNE_INTERVAL_MS;
  delete process.env.SKIP_INDEXER;
  delete process.env.NETWORKS;
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
  jest.useRealTimers();
});

/** A prune result stand-in for the job-level tests that inject their own. */
function resultFor(network: Network): PruneResult {
  return {
    network,
    retentionDays: DEFAULT_RETENTION_DAYS,
    cutoff: daysAgo(DEFAULT_RETENTION_DAYS),
    deletedByTable: { transfers: 0, nftTransfers: 0, hostFnLogs: 0, lpShareTransfers: 0 },
    total: 0,
    complete: true,
  };
}

describe("the poll loop no longer prunes", () => {
  it("indexer.ts neither calls the prune nor counts cycles towards it", () => {
    const source = readFileSync(path.join(__dirname, "../indexer.ts"), "utf-8");
    expect(source).not.toContain("pruneOldTransfers");
    expect(source).not.toContain("PRUNE_EVERY_CYCLES");
  });
});

describe("a network with no running loop is pruned", () => {
  it("prunes every enabled network even under SKIP_INDEXER, with no loop started", async () => {
    // Nothing in this suite starts an indexer loop. Under the old wiring
    // these rows would have stayed for ever.
    process.env.SKIP_INDEXER = "true";
    process.env.NETWORKS = "testnet,mainnet";
    fake.seed("tokenTransfer", [
      { network: "testnet" },
      { network: "mainnet" },
      { network: "mainnet", ledgerClosedAt: daysAgo(1) },
    ]);
    fake.seed("hostFnLog", [{ network: "mainnet" }]);

    const { results, failed } = await runPruneJob({ now: NOW, pauseMs: 0 });

    expect(failed).toEqual([]);
    expect(results.map((r) => r.network)).toEqual(["testnet", "mainnet"]);
    expect(fake.tables.tokenTransfer).toHaveLength(1);
    expect(fake.tables.tokenTransfer[0].network).toBe("mainnet");
    expect(fake.tables.hostFnLog).toHaveLength(0);
  });
});

describe("batched deletes", () => {
  it("removes more rows than one batch over several bounded statements", async () => {
    fake.seed(
      "tokenTransfer",
      Array.from({ length: 5 }, () => ({}))
    );
    fake.seed("tokenTransfer", [{ ledgerClosedAt: daysAgo(1) }]);
    fake.seed(
      "hostFnLog",
      Array.from({ length: 3 }, () => ({}))
    );
    const pauses: number[] = [];

    const result = await pruneOldTransfersDetailed("testnet", {
      now: NOW,
      batchSize: 2,
      pauseMs: 25,
      sleep: async (ms) => {
        pauses.push(ms);
      },
    });

    expect(result.complete).toBe(true);
    expect(result.deletedByTable.transfers).toBe(5);
    expect(result.deletedByTable.hostFnLogs).toBe(3);
    expect(result.total).toBe(8);
    // Only the recent row survives.
    expect(fake.tables.tokenTransfer).toHaveLength(1);
    expect(fake.tables.hostFnLog).toHaveLength(0);

    const deletes = fake.calls.filter((c) => c.op === "deleteMany");
    expect(deletes.length).toBeGreaterThan(2);
    for (const call of deletes) {
      expect(call.args.where.id.in.length).toBeLessThanOrEqual(2);
      expect(call.args.where.network).toBe("testnet");
    }
    const pages = fake.calls.filter((c) => c.op === "findMany");
    for (const call of pages) expect(call.args.take).toBe(2);
    // A pause between batches, not one long lock.
    expect(pauses.length).toBeGreaterThan(0);
    expect(pauses.every((ms) => ms === 25)).toBe(true);
  });

  it("stops at the time budget and the next run continues", async () => {
    fake.seed(
      "tokenTransfer",
      Array.from({ length: 10 }, () => ({}))
    );
    let clock = 0;
    const options = {
      now: NOW,
      batchSize: 1,
      pauseMs: 100,
      timeBudgetMs: 150,
      nowMs: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    };

    const first = await pruneOldTransfersDetailed("testnet", options);
    expect(first.complete).toBe(false);
    expect(first.total).toBeGreaterThan(0);
    expect(first.total).toBeLessThan(10);
    expect(fake.tables.tokenTransfer.length).toBe(10 - first.total);

    // The next tick picks up where the budget left off, no cursor needed.
    clock = 0;
    const second = await pruneOldTransfersDetailed("testnet", {
      ...options,
      timeBudgetMs: 60_000,
    });
    expect(second.complete).toBe(true);
    expect(first.total + second.total).toBe(10);
    expect(fake.tables.tokenTransfer).toHaveLength(0);
  });

  it("keeps the newest NFT row of each token while batching the rest", async () => {
    // Three old rows for one token: only the two with a newer sibling go.
    fake.seed("nftTransfer", [
      { contractId: "C1", tokenId: "9", ledger: 1, eventId: "e1" },
      { contractId: "C1", tokenId: "9", ledger: 2, eventId: "e2" },
      { contractId: "C1", tokenId: "9", ledger: 3, eventId: "e3" },
    ]);

    const result = await pruneOldTransfersDetailed("testnet", {
      now: NOW,
      batchSize: 1,
      pauseMs: 0,
    });

    expect(result.deletedByTable.nftTransfers).toBe(2);
    expect(fake.tables.nftTransfer).toHaveLength(1);
    expect(fake.tables.nftTransfer[0].ledger).toBe(3);
    // Each raw statement was bounded to one batch.
    expect(fake.raw.length).toBeGreaterThan(1);
    for (const statement of fake.raw) {
      expect(statement.sql).toContain("LIMIT ?");
      expect(statement.values).toEqual(["testnet", expect.any(Date), 1]);
    }
  });
});

describe("network isolation", () => {
  it("pruning testnet never deletes mainnet rows, in any table", async () => {
    for (const table of ["tokenTransfer", "hostFnLog", "lpShareTransfer"]) {
      fake.seed(table, [{ network: "testnet" }, { network: "mainnet" }]);
    }
    fake.seed("nftTransfer", [
      { network: "testnet", contractId: "C1", tokenId: "1", ledger: 1, eventId: "e1" },
      { network: "testnet", contractId: "C1", tokenId: "1", ledger: 2, eventId: "e2" },
      { network: "mainnet", contractId: "C1", tokenId: "1", ledger: 1, eventId: "e1" },
      { network: "mainnet", contractId: "C1", tokenId: "1", ledger: 2, eventId: "e2" },
    ]);

    await pruneOldTransfers("testnet", { now: NOW, batchSize: 1, pauseMs: 0 });

    for (const table of ["tokenTransfer", "hostFnLog", "lpShareTransfer"]) {
      expect(fake.tables[table]).toHaveLength(1);
      expect(fake.tables[table][0].network).toBe("mainnet");
    }
    // Mainnet keeps both NFT rows; testnet keeps only its newest.
    expect(fake.tables.nftTransfer.filter((r) => r.network === "mainnet")).toHaveLength(2);
    expect(fake.tables.nftTransfer.filter((r) => r.network === "testnet")).toHaveLength(1);
  });
});

describe("RETENTION_DAYS validation", () => {
  it.each(["banana", "0", "-5", "1.5", "30days", "999999999"])(
    "falls back to the default for %s, with one warning",
    (raw) => {
      expect(resolveRetentionDays(raw)).toBe(DEFAULT_RETENTION_DAYS);
      expect(resolveRetentionDays(raw)).toBe(DEFAULT_RETENTION_DAYS);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain("RETENTION_DAYS");
    }
  );

  it("accepts a positive whole number and defaults silently when unset", () => {
    expect(resolveRetentionDays("7")).toBe(7);
    expect(resolveRetentionDays(" 45 ")).toBe(45);
    expect(resolveRetentionDays(undefined)).toBe(DEFAULT_RETENTION_DAYS);
    expect(resolveRetentionDays("")).toBe(DEFAULT_RETENTION_DAYS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a bad value prunes by the default: neither everything nor nothing", async () => {
    process.env.RETENTION_DAYS = "banana";
    fake.seed("tokenTransfer", [
      { ledgerClosedAt: daysAgo(DEFAULT_RETENTION_DAYS + 1) },
      { ledgerClosedAt: daysAgo(DEFAULT_RETENTION_DAYS - 1) },
      { ledgerClosedAt: daysAgo(0) },
    ]);

    const result = await pruneOldTransfersDetailed("testnet", { now: NOW, pauseMs: 0 });

    expect(result.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
    expect(result.total).toBe(1);
    expect(fake.tables.tokenTransfer).toHaveLength(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // The next run with the same bad value does not warn again.
    await pruneOldTransfersDetailed("testnet", { now: NOW, pauseMs: 0 });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

describe("metrics", () => {
  it("renderMetrics shows rows deleted per table and last success per network", async () => {
    fake.seed("tokenTransfer", [{}, {}]);
    fake.seed("hostFnLog", [{}]);

    await pruneOldTransfersDetailed("testnet", { now: NOW, pauseMs: 0 });

    const metrics = await renderMetrics();
    expect(metrics).toContain(
      'prune_rows_deleted_total{network="testnet",table="transfers"} 2'
    );
    expect(metrics).toContain(
      'prune_rows_deleted_total{network="testnet",table="hostFnLogs"} 1'
    );
    expect(metrics).toContain(
      `prune_last_success_timestamp_seconds{network="testnet"} ${NOW.getTime() / 1000}`
    );
  });

  it("a budget-stopped run counts its rows but does not claim success", async () => {
    fake.seed(
      "tokenTransfer",
      Array.from({ length: 4 }, () => ({}))
    );
    let clock = 0;

    const result = await pruneOldTransfersDetailed("mainnet", {
      now: NOW,
      batchSize: 1,
      pauseMs: 100,
      timeBudgetMs: 50,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    expect(result.complete).toBe(false);
    const metrics = await renderMetrics();
    expect(metrics).toContain(
      `prune_rows_deleted_total{network="mainnet",table="transfers"} ${result.total}`
    );
    expect(metrics).not.toContain('prune_last_success_timestamp_seconds{network="mainnet"}');
  });
});

describe("failure isolation", () => {
  it("one network failing does not stop the others or throw", async () => {
    const pruneNetwork = jest.fn(async (network: Network) => {
      if (network === "testnet") throw new Error("database is having a day");
      return resultFor(network);
    });

    const { results, failed } = await runPruneJob({
      networks: ["testnet", "mainnet"],
      pruneNetwork,
    });

    expect(failed).toEqual(["testnet"]);
    expect(results.map((r) => r.network)).toEqual(["mainnet"]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("testnet"),
      expect.any(Error)
    );
  });
});

describe("the job timer", () => {
  it("never overlaps: a tick during a run is skipped, the next one runs", async () => {
    jest.useFakeTimers();
    let release!: () => void;
    const pruneNetwork = jest.fn(
      (network: Network) =>
        new Promise<PruneResult>((resolve) => {
          release = () => resolve(resultFor(network));
        })
    );

    const job = startPruneJob({ networks: ["testnet"], intervalMs: 1_000, pruneNetwork });
    // The first run starts immediately.
    expect(pruneNetwork).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(3_000);
    expect(pruneNetwork).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("still running"));

    release();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(pruneNetwork).toHaveBeenCalledTimes(2);

    release();
    await jest.advanceTimersByTimeAsync(0);
    job.stop();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(pruneNetwork).toHaveBeenCalledTimes(2);
  });

  it("is unref'd and stoppable", async () => {
    const job = startPruneJob({
      networks: ["testnet"],
      intervalMs: 60_000,
      pruneNetwork: async (network) => resultFor(network),
    });
    expect(job.timer.hasRef()).toBe(false);
    job.stop();
  });

  it("a bad PRUNE_INTERVAL_MS falls back to the default instead of disabling", () => {
    expect(resolvePruneIntervalMs(undefined)).toBe(DEFAULT_PRUNE_INTERVAL_MS);
    expect(resolvePruneIntervalMs("")).toBe(DEFAULT_PRUNE_INTERVAL_MS);
    expect(resolvePruneIntervalMs("5000")).toBe(5_000);
    expect(warnSpy).not.toHaveBeenCalled();

    for (const raw of ["banana", "0", "-1000", "1.5"]) {
      expect(resolvePruneIntervalMs(raw)).toBe(DEFAULT_PRUNE_INTERVAL_MS);
    }
    expect(warnSpy).toHaveBeenCalledTimes(4);
  });
});

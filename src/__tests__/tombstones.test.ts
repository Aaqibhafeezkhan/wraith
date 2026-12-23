/**
 * Tests for contract tombstones — liveness tracking + expiry detection (#444).
 *
 * Covers the four separate lookup outcomes (live, expired, not found, failed),
 * the bounded liveness worker pool, the eviction-vs-typo rule for "not found",
 * restoration of a previously tombstoned contract, and the idempotent insert
 * path. No network is used — a fake liveness fetcher is injected throughout —
 * and the Prisma client is mocked for the persistence tests, mirroring the
 * sac-detect test style.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { StrKey } from "@stellar/stellar-sdk";

// Mock the Prisma client before importing the module under test so the
// persistence paths exercise fake `createMany` / `findUnique` / `update` /
// `upsert` calls.
const createMany = jest.fn<
  (args: { data: unknown[]; skipDuplicates: boolean }) => Promise<{ count: number }>
>();
const tombstoneFindUnique = jest.fn<(args: unknown) => Promise<unknown>>();
const tombstoneUpdate = jest.fn<(args: unknown) => Promise<unknown>>();
const observationUpsert = jest.fn<(args: unknown) => Promise<unknown>>();
const observationFindUnique = jest.fn<(args: unknown) => Promise<unknown>>();
jest.mock("../db", () => ({
  prisma: {
    contractTombstone: {
      createMany,
      findUnique: tombstoneFindUnique,
      update: tombstoneUpdate,
    },
    contractLivenessObservation: {
      upsert: observationUpsert,
      findUnique: observationFindUnique,
    },
  },
}));

// Counted outcomes are asserted through the recorder, not by scraping text.
const recordTombstoneCheck = jest.fn<(network: string, outcome: string) => void>();
jest.mock("../metrics", () => {
  const actual = jest.requireActual("../metrics") as Record<string, unknown>;
  return { ...actual, recordTombstoneCheck };
});

// Silence (and assert) the once-per-process unknown-contract warning.
const loggerWarn = jest.fn();
jest.mock("../logger", () => ({ logger: { warn: loggerWarn } }));

// The real RPC client is never constructed in these tests; the default
// fetcher's classification is exercised against a stubbed client instead.
const getRpc = jest.fn<() => { getLedgerEntries: unknown }>();
jest.mock("../rpc", () => ({
  getRpc,
  redactRpcUrls: (text: string) => text,
}));

import {
  TOMBSTONE_LOOKUP_CONCURRENCY,
  fetchLiveness,
  fetchLivenessLookup,
  detectExpiredContracts,
  insertTombstones,
  isExpired,
  outcomeOfLiveness,
  tombstoneExpiredContracts,
  tombstoneFor,
  warnUnknownWatchedContract,
  type TtlFetcher,
} from "../indexer/tombstones";

// ─── Fixture ──────────────────────────────────────────────────────────────────
// Contract ids are built the way src/__tests__/ingestParity.test.ts builds
// them: strkey-encoded from a filled byte buffer, so they are valid and belong
// to nobody. A small fleet with known TTLs, and the "current" ledger we
// evaluate them against.
const CURRENT_LEDGER = 1_000;

function contractId(n: number): string {
  const id = StrKey.encodeContract(Buffer.alloc(32, n));
  if (!StrKey.isValidContract(id)) throw new Error(`invalid fixture contract id ${n}`);
  return id;
}

const CALIVE = contractId(1);
const CEXPIRED = contractId(2);
const CBORDER = contractId(3);
const CUNKNOWN = contractId(4);
const CMISSING = contractId(5);

/** A fetcher answering from a fixture table keyed by contract id. */
function fixtureFetcher(
  table: Record<string, { state: "live" | "not_found" | "failed"; liveUntilLedger: number | null }>,
): TtlFetcher {
  return async (id) => table[id] ?? { state: "failed", liveUntilLedger: null };
}

const TTL_FIXTURE = fixtureFetcher({
  [CALIVE]: { state: "live", liveUntilLedger: 5_000 },
  [CEXPIRED]: { state: "live", liveUntilLedger: 999 },
  [CBORDER]: { state: "live", liveUntilLedger: 1_000 },
  [CUNKNOWN]: { state: "live", liveUntilLedger: null },
  [CMISSING]: { state: "not_found", liveUntilLedger: null },
});

beforeEach(() => {
  createMany.mockReset().mockResolvedValue({ count: 0 });
  tombstoneFindUnique.mockReset().mockResolvedValue(null);
  tombstoneUpdate.mockReset().mockResolvedValue({});
  observationUpsert.mockReset().mockResolvedValue({});
  observationFindUnique.mockReset().mockResolvedValue(null);
  recordTombstoneCheck.mockReset();
  loggerWarn.mockReset();
  getRpc.mockReset();
});

describe("isExpired", () => {
  it("is false while the current ledger is before liveUntil", () => {
    expect(isExpired(5_000, 1_000)).toBe(false);
  });

  it("is false on the exact liveUntil ledger (live through that ledger)", () => {
    expect(isExpired(1_000, 1_000)).toBe(false);
  });

  it("is true once the current ledger passes liveUntil", () => {
    expect(isExpired(999, 1_000)).toBe(true);
  });

  it("never treats an unknown TTL as expired", () => {
    expect(isExpired(null, 1_000)).toBe(false);
  });
});

describe("outcomeOfLiveness — the four outcomes are separate values", () => {
  it("classifies a live entry with a future TTL as live, carrying the ledger", () => {
    expect(
      outcomeOfLiveness(
        { contractId: CALIVE, state: "live", liveUntilLedger: 5_000 },
        CURRENT_LEDGER,
      ),
    ).toBe("live");
  });

  it("classifies a live entry whose TTL has passed as expired, carrying the ledger", () => {
    expect(
      outcomeOfLiveness(
        { contractId: CEXPIRED, state: "live", liveUntilLedger: 999 },
        CURRENT_LEDGER,
      ),
    ).toBe("expired");
  });

  it("classifies an entry the network does not hold as not_found", () => {
    expect(
      outcomeOfLiveness(
        { contractId: CMISSING, state: "not_found", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBe("not_found");
  });

  it("classifies a rejected lookup as failed", () => {
    expect(
      outcomeOfLiveness(
        { contractId: CUNKNOWN, state: "failed", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBe("failed");
  });
});

describe("tombstoneFor", () => {
  it("returns a tombstone for an expired contract", () => {
    expect(
      tombstoneFor(
        { contractId: CEXPIRED, state: "live", liveUntilLedger: 999 },
        CURRENT_LEDGER,
      ),
    ).toEqual({
      contractId: CEXPIRED,
      liveUntilLedger: 999,
      detectedLedger: CURRENT_LEDGER,
    });
  });

  it("returns null for a live contract", () => {
    expect(
      tombstoneFor(
        { contractId: CALIVE, state: "live", liveUntilLedger: 5_000 },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
  });

  it("returns null when the TTL is unknown", () => {
    expect(
      tombstoneFor(
        { contractId: CUNKNOWN, state: "live", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
  });

  it("returns null for a missing entry and for a failed lookup alike — neither is an expiry on its own", () => {
    expect(
      tombstoneFor(
        { contractId: CMISSING, state: "not_found", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
    expect(
      tombstoneFor(
        { contractId: CUNKNOWN, state: "failed", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
  });
});

describe("fetchLiveness", () => {
  it("resolves liveness via the injected fetcher", async () => {
    const liveness = await fetchLiveness([CALIVE, CEXPIRED], TTL_FIXTURE);
    expect(liveness).toEqual([
      { contractId: CALIVE, state: "live", liveUntilLedger: 5_000 },
      { contractId: CEXPIRED, state: "live", liveUntilLedger: 999 },
    ]);
  });

  it("de-duplicates contract IDs so each is fetched once", async () => {
    const fetcher = jest.fn<TtlFetcher>(async () => ({
      state: "live",
      liveUntilLedger: 5_000,
    }));
    await fetchLiveness([CALIVE, CALIVE, CBORDER], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps a throwing fetcher to a single failed outcome instead of rejecting", async () => {
    const fetcher = jest.fn<TtlFetcher>(async () => {
      throw new Error("rpc down");
    });
    const liveness = await fetchLiveness([CALIVE, CEXPIRED], fetcher);
    expect(liveness).toEqual([
      { contractId: CALIVE, state: "failed", liveUntilLedger: null },
      { contractId: CEXPIRED, state: "failed", liveUntilLedger: null },
    ]);
  });

  it("never has more than the fixed number of lookups in flight at once", async () => {
    const ids = Array.from({ length: 4 * TOMBSTONE_LOOKUP_CONCURRENCY }, (_, i) =>
      contractId(100 + i),
    );
    let inFlight = 0;
    let maxInFlight = 0;

    const fetcher: TtlFetcher = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { state: "live", liveUntilLedger: null };
    };

    const liveness = await fetchLiveness(ids, fetcher);

    expect(liveness).toHaveLength(ids.length);
    expect(maxInFlight).toBe(TOMBSTONE_LOOKUP_CONCURRENCY);
    expect(maxInFlight).toBeLessThanOrEqual(TOMBSTONE_LOOKUP_CONCURRENCY);
  });
});

describe("fetchLivenessLookup — classification against a stubbed RPC", () => {
  // The stub mirrors the shape of ApiPromise.getLedgerEntries responses as far
  // as the classifier reads them.
  type LedgerEntriesResponse = {
    entries: Array<{ key?: string; val?: string; liveUntilLedgerSeq?: number }>;
  };
  const ledgerEntries = () => jest.fn<() => Promise<LedgerEntriesResponse>>();

  it("reads a live entry and its liveUntilLedgerSeq", async () => {
    const getLedgerEntries = ledgerEntries().mockResolvedValue({
      entries: [{ key: "k", val: "v", liveUntilLedgerSeq: 4_321 }],
    });
    getRpc.mockReturnValue({ getLedgerEntries });

    const result = await fetchLivenessLookup(CALIVE, "testnet");

    expect(result).toEqual({ state: "live", liveUntilLedger: 4_321 });
    expect(getLedgerEntries).toHaveBeenCalledTimes(1);
  });

  it("reports not_found when the network holds no entry for the key", async () => {
    getRpc.mockReturnValue({
      getLedgerEntries: ledgerEntries().mockResolvedValue({ entries: [] }),
    });

    const result = await fetchLivenessLookup(CMISSING, "testnet");

    expect(result).toEqual({ state: "not_found", liveUntilLedger: null });
  });

  it("reports failed — and writes nothing — when the RPC call rejects", async () => {
    getRpc.mockReturnValue({
      getLedgerEntries: jest
        .fn<() => Promise<LedgerEntriesResponse>>()
        .mockRejectedValue(new Error("getaddrinfo ENOTFOUND")),
    });

    const result = await fetchLivenessLookup(CUNKNOWN, "testnet");

    expect(result).toEqual({ state: "failed", liveUntilLedger: null });
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(createMany).not.toHaveBeenCalled();
    expect(observationUpsert).not.toHaveBeenCalled();
  });
});

describe("detectExpiredContracts", () => {
  it("emits tombstones only for contracts past their liveUntil", async () => {
    const tombstones = await detectExpiredContracts(
      [CALIVE, CEXPIRED, CBORDER, CUNKNOWN],
      CURRENT_LEDGER,
      TTL_FIXTURE,
    );

    expect(tombstones).toEqual([
      { contractId: CEXPIRED, liveUntilLedger: 999, detectedLedger: CURRENT_LEDGER },
    ]);
  });

  it("returns an empty array when every contract is still live", async () => {
    const tombstones = await detectExpiredContracts(
      [CALIVE, CBORDER],
      CURRENT_LEDGER,
      TTL_FIXTURE,
    );
    expect(tombstones).toEqual([]);
  });

  it("counts every lookup under its own outcome, failed included", async () => {
    // One contract per outcome, so the recorder sees all three words this
    // path can produce (live/expired classification plus a failed lookup).
    const failing = fixtureFetcher({
      [CALIVE]: { state: "live", liveUntilLedger: 5_000 },
      [CEXPIRED]: { state: "live", liveUntilLedger: 999 },
      [CUNKNOWN]: { state: "failed", liveUntilLedger: null },
    });

    await detectExpiredContracts([CALIVE, CEXPIRED, CUNKNOWN], CURRENT_LEDGER, failing);

    const outcomes = recordTombstoneCheck.mock.calls.map(
      ([, outcome]) => outcome,
    );
    expect(outcomes).toEqual(["live", "expired", "failed"]);
  });
});

describe("insertTombstones", () => {
  it("inserts on expiry detection, idempotently by network and contractId", async () => {
    createMany.mockResolvedValue({ count: 1 });

    const records = [
      { contractId: CEXPIRED, liveUntilLedger: 999, detectedLedger: CURRENT_LEDGER },
    ];
    const inserted = await insertTombstones(records);

    expect(inserted).toBe(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [{ ...records[0], network: "testnet" }],
      skipDuplicates: true,
    });
  });

  it("skips the DB entirely for an empty batch", async () => {
    const inserted = await insertTombstones([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("tombstoneExpiredContracts", () => {
  it("does not tombstone a missing contract whose last known TTL is still ahead", async () => {
    const missing = fixtureFetcher({
      [CALIVE]: { state: "not_found", liveUntilLedger: null },
    });
    observationFindUnique.mockResolvedValue({
      network: "testnet",
      contractId: CALIVE,
      lastSeenLiveLedger: 900,
      lastLiveUntilLedger: 5_000,
    });

    const result = await tombstoneExpiredContracts([CALIVE], CURRENT_LEDGER, missing);

    expect(result.tombstones).toEqual([]);
    expect(createMany).not.toHaveBeenCalled();
    expect(recordTombstoneCheck).toHaveBeenCalledWith("testnet", "not_found");
  });

  it("detects expiry and persists exactly the expired contracts", async () => {
    createMany.mockResolvedValue({ count: 1 });

    const { tombstones, inserted, restored } = await tombstoneExpiredContracts(
      [CALIVE, CEXPIRED, CUNKNOWN],
      CURRENT_LEDGER,
      TTL_FIXTURE,
    );

    expect(tombstones).toEqual([
      { contractId: CEXPIRED, liveUntilLedger: 999, detectedLedger: CURRENT_LEDGER },
    ]);
    expect(inserted).toBe(1);
    expect(restored).toBe(0);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          contractId: CEXPIRED,
          liveUntilLedger: 999,
          detectedLedger: CURRENT_LEDGER,
          network: "testnet",
        },
      ],
      skipDuplicates: true,
    });
  });

  it("writes nothing when no contract has expired", async () => {
    const { tombstones, inserted } = await tombstoneExpiredContracts(
      [CALIVE, CBORDER],
      CURRENT_LEDGER,
      TTL_FIXTURE,
    );

    expect(tombstones).toEqual([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });

  it("writes nothing for a failed lookup, but counts it", async () => {
    const failing = fixtureFetcher({
      [CUNKNOWN]: { state: "failed", liveUntilLedger: null },
    });

    const { tombstones, inserted } = await tombstoneExpiredContracts(
      [CUNKNOWN],
      CURRENT_LEDGER,
      failing,
    );

    expect(tombstones).toEqual([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
    expect(observationUpsert).not.toHaveBeenCalled();
    expect(recordTombstoneCheck).toHaveBeenCalledWith("testnet", "failed");
  });

  it("remembers every contract it sees live, so a later eviction is recognisable", async () => {
    await tombstoneExpiredContracts([CALIVE], CURRENT_LEDGER, TTL_FIXTURE);

    expect(observationUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          network_contractId: { network: "testnet", contractId: CALIVE },
        },
      }),
    );
  });

  it("tombstones a contract the network has already evicted, using the last live TTL it recorded", async () => {
    // The chain no longer holds the entry: the strongest expiry signal there
    // is, and the one that used to be unable to produce a tombstone.
    const evicted = fixtureFetcher({
      [CEXPIRED]: { state: "not_found", liveUntilLedger: null },
    });
    // But wraith has seen this id live before, so it is an eviction and not a
    // watch-list typo.
    observationFindUnique.mockResolvedValue({
      network: "testnet",
      contractId: CEXPIRED,
      lastSeenLiveLedger: 900,
      lastLiveUntilLedger: 950,
    });
    createMany.mockResolvedValue({ count: 1 });

    const result = await tombstoneExpiredContracts(
      [CEXPIRED],
      CURRENT_LEDGER,
      evicted,
    );

    expect(result.tombstones).toEqual([
      { contractId: CEXPIRED, liveUntilLedger: 950, detectedLedger: CURRENT_LEDGER },
    ]);
    expect(result.inserted).toBe(1);
    expect(recordTombstoneCheck).toHaveBeenCalledWith("testnet", "not_found");
  });

  it("falls back to the last ledger the evicted contract was seen live at when no TTL was recorded", async () => {
    const evicted = fixtureFetcher({
      [CEXPIRED]: { state: "not_found", liveUntilLedger: null },
    });
    observationFindUnique.mockResolvedValue({
      network: "testnet",
      contractId: CEXPIRED,
      lastSeenLiveLedger: 900,
      lastLiveUntilLedger: null,
    });

    const result = await tombstoneExpiredContracts(
      [CEXPIRED],
      CURRENT_LEDGER,
      evicted,
    );

    expect(result.tombstones).toEqual([
      { contractId: CEXPIRED, liveUntilLedger: 900, detectedLedger: CURRENT_LEDGER },
    ]);
  });

  it("warns once per process for a never-seen-live contract id and does not tombstone it", async () => {
    const neverSeen = fixtureFetcher({
      [CMISSING]: { state: "not_found", liveUntilLedger: null },
    });

    const first = await tombstoneExpiredContracts([CMISSING], CURRENT_LEDGER, neverSeen);
    const second = await tombstoneExpiredContracts([CMISSING], CURRENT_LEDGER, neverSeen);

    expect(first.tombstones).toEqual([]);
    expect(second.tombstones).toEqual([]);
    expect(createMany).not.toHaveBeenCalled();
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0][1]).toEqual(
      expect.objectContaining({ contractId: CMISSING, network: "testnet" }),
    );
  });

  it("warns again through the exported helper only for a different contract", () => {
    warnUnknownWatchedContract("testnet", CALIVE);
    warnUnknownWatchedContract("testnet", CALIVE);
    warnUnknownWatchedContract("testnet", CBORDER);
    warnUnknownWatchedContract("mainnet", CALIVE);

    expect(loggerWarn).toHaveBeenCalledTimes(3);
  });

  it("marks a tombstoned contract restored when it is live again, and keeps the original row", async () => {
    tombstoneFindUnique.mockResolvedValue({
      network: "testnet",
      contractId: CALIVE,
      liveUntilLedger: 900,
      detectedLedger: 950,
      restoredLedger: null,
    });

    const { tombstones, inserted, restored } = await tombstoneExpiredContracts(
      [CALIVE],
      CURRENT_LEDGER,
      TTL_FIXTURE,
    );

    expect(tombstones).toEqual([]);
    expect(inserted).toBe(0);
    expect(restored).toBe(1);
    expect(tombstoneUpdate).toHaveBeenCalledWith({
      where: { network_contractId: { network: "testnet", contractId: CALIVE } },
      data: { restoredLedger: CURRENT_LEDGER },
    });
    expect(tombstoneFindUnique).toHaveBeenCalledWith({
      where: { network_contractId: { network: "testnet", contractId: CALIVE } },
    });
  });

  it("does not rewrite restoredLedger once a restoration is already recorded", async () => {
    tombstoneFindUnique.mockResolvedValue({
      network: "testnet",
      contractId: CALIVE,
      liveUntilLedger: 900,
      detectedLedger: 950,
      restoredLedger: 980,
    });

    const { restored } = await tombstoneExpiredContracts(
      [CALIVE],
      CURRENT_LEDGER,
      TTL_FIXTURE,
    );

    expect(restored).toBe(0);
    expect(tombstoneUpdate).not.toHaveBeenCalled();
  });
});

describe("network scoping", () => {
  it("stamps the tombstone with the network it was detected on", async () => {
    createMany.mockResolvedValue({ count: 1 });

    await tombstoneExpiredContracts([CEXPIRED], CURRENT_LEDGER, TTL_FIXTURE, "mainnet");

    const [args] = createMany.mock.calls[0] as [{ data: Array<{ network: string }> }];
    expect(args.data[0].network).toBe("mainnet");
  });

  it("asks the liveness fetcher for the same network it will tag the row with", async () => {
    // The bug this prevents: reading a mainnet contract's TTL off the testnet
    // RPC. The lookup fails, the failure is counted as `failed` — and the
    // mainnet loop silently never tombstones anything. No error, no row,
    // nothing to notice.
    const seen: Array<string | undefined> = [];
    const spy: TtlFetcher = async (_id, network) => {
      seen.push(network);
      return { state: "failed", liveUntilLedger: null };
    };

    await tombstoneExpiredContracts([CUNKNOWN], CURRENT_LEDGER, spy, "mainnet");

    expect(seen).toEqual(["mainnet"]);
    expect(recordTombstoneCheck).toHaveBeenCalledWith("mainnet", "failed");
  });
});

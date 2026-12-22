/**
 * Unit tests for start-ledger selection, per-network look-back config,
 * and gap recording on clamp.
 */

jest.mock("../tokenCache", () => ({
  initTokenCache: jest.fn(async () => {}),
}));

jest.mock("../db", () => ({
  getLastIndexedLedger: jest.fn(async () => null),
  setLastIndexedLedger: jest.fn(async () => {}),
  pruneOldTransfers: jest.fn(async () => {}),
}));

jest.mock("../indexer/lp-shares", () => ({
  resolveLpPoolIds: jest.fn(() => []),
  loadKnownLpPools: jest.fn(async () => []),
}));

const mockGetLatestLedger = jest.fn();
const mockFetchEvents = jest.fn();

jest.mock("../indexer/sources", () => ({
  createSourceSwitcherWithConfig: jest.fn(() => ({
    getLatestLedger: mockGetLatestLedger,
    fetchEvents: mockFetchEvents,
  })),
}));

import { getLastIndexedLedger } from "../db";
import {
  DEFAULT_RPC_MAX_LOOKBACK_LEDGERS,
  determineStartLedger,
  resolveRpcMaxLookbackLedgers,
  startIndexer,
  stopIndexerLoops,
  _resetIndexerLoops,
} from "../indexer";
import { ledgersGapTotal } from "../metrics";
import { logger } from "../logger";
import { _resetRpcClients } from "../rpc";

const mockGetLastIndexedLedger = getLastIndexedLedger as jest.Mock;

const ENV_KEYS = [
  "STELLAR_NETWORK",
  "START_LEDGER",
  "START_LEDGER_TESTNET",
  "START_LEDGER_MAINNET",
  "RPC_MAX_LOOKBACK_LEDGERS",
  "RPC_MAX_LOOKBACK_LEDGERS_TESTNET",
  "RPC_MAX_LOOKBACK_LEDGERS_MAINNET",
  "SOROBAN_RPC_URL",
  "SOROBAN_RPC_URL_TESTNET",
  "SOROBAN_RPC_URL_MAINNET",
];

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  _resetRpcClients();
  _resetIndexerLoops();
  ledgersGapTotal.reset();
  mockGetLastIndexedLedger.mockReset();
  mockGetLatestLedger.mockReset();
  mockFetchEvents.mockReset();
});

afterEach(() => {
  stopIndexerLoops();
  _resetIndexerLoops();
});

describe("determineStartLedger", () => {
  it("fresh start begins at tip - tipLag with no gap", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: null,
        savedCursor: null,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 199_998,
      gap: null,
    });
  });

  it("env only starts at envStart when within lookback", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: 150_000,
        savedCursor: null,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 150_000,
      gap: null,
    });
  });

  it("cursor only resumes from savedCursor when within lookback", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: null,
        savedCursor: 180_000,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 180_000,
      gap: null,
    });
  });

  it("both set: resumes from savedCursor when cursor is ahead of envStart (never rewinds)", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: 120_000,
        savedCursor: 185_000,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 185_000,
      gap: null,
    });
  });

  it("both set: advances to envStart when envStart is ahead of savedCursor", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: 190_000,
        savedCursor: 150_000,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 190_000,
      gap: null,
    });
  });

  it("cursor too old: clamps to tip - lookback and reports the exact skipped range", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: null,
        savedCursor: 90_000,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 100_000,
      gap: {
        firstLedger: 90_000,
        lastLedger: 99_999,
        count: 10_000,
      },
    });
  });

  it("clamps from the later of envStart and savedCursor when both are too old", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: 50_000,
        savedCursor: 95_000,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 100_000,
      gap: {
        firstLedger: 95_000,
        lastLedger: 99_999,
        count: 5_000,
      },
    });
  });

  it("ignores non-positive envStart and falls back to savedCursor", () => {
    expect(
      determineStartLedger({
        tip: 200_000,
        envStart: 0,
        savedCursor: 175_000,
        lookback: 100_000,
      }),
    ).toEqual({
      startLedger: 175_000,
      gap: null,
    });
  });
});

describe("resolveRpcMaxLookbackLedgers", () => {
  it("returns the default 100_000 when unset", () => {
    expect(resolveRpcMaxLookbackLedgers("testnet")).toBe(DEFAULT_RPC_MAX_LOOKBACK_LEDGERS);
    expect(resolveRpcMaxLookbackLedgers("mainnet")).toBe(DEFAULT_RPC_MAX_LOOKBACK_LEDGERS);
  });

  it("uses shared RPC_MAX_LOOKBACK_LEDGERS when per-network override is unset", () => {
    process.env.RPC_MAX_LOOKBACK_LEDGERS = "50000";
    expect(resolveRpcMaxLookbackLedgers("testnet")).toBe(50_000);
    expect(resolveRpcMaxLookbackLedgers("mainnet")).toBe(50_000);
  });

  it("prefers per-network override over shared value", () => {
    process.env.RPC_MAX_LOOKBACK_LEDGERS = "50000";
    process.env.RPC_MAX_LOOKBACK_LEDGERS_TESTNET = "25000";
    process.env.RPC_MAX_LOOKBACK_LEDGERS_MAINNET = "80000";
    expect(resolveRpcMaxLookbackLedgers("testnet")).toBe(25_000);
    expect(resolveRpcMaxLookbackLedgers("mainnet")).toBe(80_000);
  });

  it("falls through empty per-network var to shared var", () => {
    process.env.RPC_MAX_LOOKBACK_LEDGERS = "40000";
    process.env.RPC_MAX_LOOKBACK_LEDGERS_TESTNET = "";
    expect(resolveRpcMaxLookbackLedgers("testnet")).toBe(40_000);
  });

  it("falls back to default for invalid or non-positive values", () => {
    process.env.RPC_MAX_LOOKBACK_LEDGERS = "0";
    expect(resolveRpcMaxLookbackLedgers("testnet")).toBe(DEFAULT_RPC_MAX_LOOKBACK_LEDGERS);
    process.env.RPC_MAX_LOOKBACK_LEDGERS = "not-a-number";
    expect(resolveRpcMaxLookbackLedgers("testnet")).toBe(DEFAULT_RPC_MAX_LOOKBACK_LEDGERS);
  });
});

describe("startIndexer start-ledger & gap recording", () => {
  it("resumes from saved cursor instead of rewinding to START_LEDGER", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => ({
      timestamp: "",
      level: "warn",
      event: "",
    }));

    try {
      process.env.START_LEDGER_TESTNET = "120000";
      mockGetLastIndexedLedger.mockResolvedValue(199_990);
      // First call determines start ledger; second call is inside the poll loop.
      mockGetLatestLedger.mockResolvedValue(200_000);
      mockFetchEvents.mockImplementation(async (fromLedger: number) => {
        stopIndexerLoops();
        return { events: [], highestLedger: fromLedger };
      });

      await startIndexer("testnet");

      expect(mockFetchEvents).toHaveBeenCalledTimes(1);
      expect(mockFetchEvents.mock.calls[0][0]).toBe(199_990);
      expect(warnSpy).not.toHaveBeenCalled();

      const metric = await ledgersGapTotal.get();
      expect(metric.values).toEqual([]);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("increments ledgers_gap_total and logs the skipped range when clamped", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => ({
      timestamp: "",
      level: "warn",
      event: "",
    }));

    try {
      process.env.RPC_MAX_LOOKBACK_LEDGERS_TESTNET = "1000";
      mockGetLastIndexedLedger.mockResolvedValue(198_500);
      mockGetLatestLedger.mockResolvedValue(200_000);
      mockFetchEvents.mockImplementation(async (fromLedger: number) => {
        stopIndexerLoops();
        return { events: [], highestLedger: fromLedger };
      });

      await startIndexer("testnet");

      // minSafeLedger = 200_000 - 1_000 = 199_000; skipped = 198_500..198_999 (500 ledgers)
      expect(mockFetchEvents).toHaveBeenCalledTimes(1);
      expect(mockFetchEvents.mock.calls[0][0]).toBe(199_000);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "indexer.ledger_gap",
        expect.objectContaining({
          network: "testnet",
          firstSkippedLedger: 198_500,
          lastSkippedLedger: 198_999,
          skippedLedgers: 500,
        }),
      );

      const metric = await ledgersGapTotal.get();
      expect(metric.values).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            labels: { network: "testnet" },
            value: 500,
          }),
        ]),
      );
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

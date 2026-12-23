import { StrKey } from "@stellar/stellar-sdk";

const mockFetchEvents = jest.fn(
  async (
    _start: number,
    _end: number,
    _contracts: string[],
    _batchSize: number,
  ): Promise<{ events: { ledger: number }[]; highestLedger: number }> => ({
    events: [],
    highestLedger: 0,
  }),
);

jest.mock("../../indexer/sources", () => ({
  createSourceSwitcherWithConfig: jest.fn(() => ({
    getLatestLedger: jest.fn(),
    fetchEvents: mockFetchEvents,
    getActiveSourceName: jest.fn(),
  })),
}));

jest.mock("../../rpc", () => ({
  validateNetworkConfig: jest.fn(),
  fetchEventsSafe: jest.fn(),
  getLatestLedger: jest.fn(),
}));

jest.mock("../../db", () => ({
  getBackfillCursor: jest.fn(),
  setBackfillCursor: jest.fn(),
  clearBackfillCursor: jest.fn(),
  upsertTransfers: jest.fn(async () => 0),
  upsertTransfersReturning: jest.fn(async () => []),
  upsertAccountSummaries: jest.fn(async () => undefined),
  upsertNftTransfers: jest.fn(async () => 0),
  getNftMetadata: jest.fn(async () => null),
  upsertNftMetadata: jest.fn(async () => undefined),
  getLastIndexedLedger: jest.fn(),
  setLastIndexedLedger: jest.fn(),
  prisma: { $disconnect: jest.fn() },
}));

jest.mock("../../indexer/lp-shares", () => ({
  ...jest.requireActual("../../indexer/lp-shares"),
  loadKnownLpPools: jest.fn(async () => []),
  upsertLpShareTransfers: jest.fn(async () => 0),
}));

const mockProcessEventBatch = jest.fn(async () => ({ transfers: 1 }));

jest.mock("../../indexer/batch", () => ({
  processEventBatch: mockProcessEventBatch,
  batchTotal: (result: { transfers?: number }) => result.transfers ?? 0,
}));

jest.mock("../../tokenCache", () => ({
  initTokenCache: jest.fn(async () => undefined),
  getTokenMetadata: jest.fn(async () => undefined),
}));

import { chunkRange, resolveBackfillContractIds, runBackfill } from "../backfill";
import { USAGE, parseArgs, resolveCliBackfillFlags } from "../../cli";
import { createSourceSwitcherWithConfig } from "../../indexer/sources";
import { validateNetworkConfig } from "../../rpc";
import {
  getBackfillCursor,
  setBackfillCursor,
  clearBackfillCursor,
  upsertTransfers,
  upsertTransfersReturning,
  type BackfillCursorState,
} from "../../db";
import { DEFAULT_XLM_SAC_TESTNET } from "../../indexer";
import type { Network } from "../../network";

const mockGetBackfillCursor = getBackfillCursor as jest.MockedFunction<typeof getBackfillCursor>;
const mockSetBackfillCursor = setBackfillCursor as jest.MockedFunction<typeof setBackfillCursor>;
const mockClearBackfillCursor = clearBackfillCursor as jest.MockedFunction<typeof clearBackfillCursor>;
const mockUpsertTransfers = upsertTransfers as jest.MockedFunction<typeof upsertTransfers>;
const mockUpsertTransfersReturning = upsertTransfersReturning as jest.MockedFunction<
  typeof upsertTransfersReturning
>;
const mockValidateNetworkConfig = validateNetworkConfig as jest.MockedFunction<typeof validateNetworkConfig>;
const mockCreateSourceSwitcher = createSourceSwitcherWithConfig as jest.MockedFunction<
  typeof createSourceSwitcherWithConfig
>;

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const MAINNET_SAC = contract(11);
const MAINNET_NFT = contract(12);
const OVERRIDE_A = contract(21);
const OVERRIDE_B = contract(22);

const ORIGINAL_ENV = process.env;

describe("chunkRange", () => {
  it("splits a range into equal-sized chunks", () => {
    const result = chunkRange(1, 10, 3);
    expect(result).toEqual([
      { start: 1, end: 4 },
      { start: 4, end: 7 },
      { start: 7, end: 10 },
    ]);
  });

  it("returns a single chunk when range fits in one", () => {
    const result = chunkRange(100, 105, 10);
    expect(result).toEqual([{ start: 100, end: 105 }]);
  });

  it("returns empty array for empty range", () => {
    expect(chunkRange(10, 10, 5)).toEqual([]);
    expect(chunkRange(10, 5, 5)).toEqual([]);
  });

  it("handles exact multiples", () => {
    const result = chunkRange(0, 100, 25);
    expect(result).toHaveLength(4);
    expect(result[0]).toEqual({ start: 0, end: 25 });
    expect(result[3]).toEqual({ start: 75, end: 100 });
  });

  it("handles chunkSize of 1", () => {
    const result = chunkRange(5, 8, 1);
    expect(result).toEqual([
      { start: 5, end: 6 },
      { start: 6, end: 7 },
      { start: 7, end: 8 },
    ]);
  });

  it.each([0, -64, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "throws instead of looping for chunkSize %s",
    (chunkSize) => {
      expect(() => chunkRange(1, 100, chunkSize)).toThrow(
        /chunkSize must be a whole number of at least 1/,
      );
      // The guard runs even for an empty range.
      expect(() => chunkRange(10, 10, chunkSize)).toThrow(RangeError);
    },
  );
});

describe("runBackfill", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...ORIGINAL_ENV };
    process.env.STELLAR_NETWORK = "testnet";
    delete process.env.SAC_CONTRACT_IDS;
    delete process.env.SAC_CONTRACT_IDS_TESTNET;
    delete process.env.SAC_CONTRACT_IDS_MAINNET;
    delete process.env.NFT_CONTRACT_IDS;
    delete process.env.NFT_CONTRACT_IDS_TESTNET;
    delete process.env.NFT_CONTRACT_IDS_MAINNET;
    delete process.env.CONTRACT_IDS;
    delete process.env.HORIZON_URL;
    delete process.env.HORIZON_URL_TESTNET;
    delete process.env.HORIZON_URL_MAINNET;
    mockFetchEvents.mockResolvedValue({ events: [], highestLedger: 0 });
    mockProcessEventBatch.mockReset();
    mockProcessEventBatch.mockResolvedValue({ transfers: 1 });
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("uses valid contract StrKeys in test fixtures", () => {
    for (const id of [MAINNET_SAC, MAINNET_NFT, OVERRIDE_A, OVERRIDE_B, DEFAULT_XLM_SAC_TESTNET]) {
      expect(StrKey.isValidContract(id)).toBe(true);
    }
  });

  it("clears cursor when range is already complete", async () => {
    const cursor: BackfillCursorState = {
      startLedger: 100,
      endLedger: 200,
      nextLedger: 200,
    };
    mockGetBackfillCursor.mockResolvedValue(cursor);

    await runBackfill({ fromLedger: 100, toLedger: 200 });

    expect(mockGetBackfillCursor).toHaveBeenCalledWith("testnet");
    expect(mockClearBackfillCursor).toHaveBeenCalledWith("testnet");
    expect(mockSetBackfillCursor).not.toHaveBeenCalled();
  });

  it("resumes from cursor when range matches", async () => {
    const cursor: BackfillCursorState = {
      startLedger: 100,
      endLedger: 200,
      nextLedger: 150,
    };
    mockGetBackfillCursor.mockResolvedValue(cursor);

    await runBackfill({ fromLedger: 100, toLedger: 200, chunkSize: 64 });

    const expectedChunks = chunkRange(150, 200, 64);
    expect(expectedChunks).toHaveLength(1);
    expect(expectedChunks[0]).toEqual({ start: 150, end: 200 });

    expect(mockSetBackfillCursor).toHaveBeenCalled();
    const lastCall = mockSetBackfillCursor.mock.calls[mockSetBackfillCursor.mock.calls.length - 1];
    expect(lastCall[0]).toEqual({
      startLedger: 100,
      endLedger: 200,
      nextLedger: 200,
    });
    expect(lastCall[1]).toBe("testnet");
  });

  it("respects force flag to override existing cursor", async () => {
    const cursor: BackfillCursorState = {
      startLedger: 100,
      endLedger: 200,
      nextLedger: 180,
    };
    mockGetBackfillCursor.mockResolvedValue(cursor);

    await runBackfill({ fromLedger: 300, toLedger: 400, force: true });

    expect(mockSetBackfillCursor).toHaveBeenCalled();
    const lastCall = mockSetBackfillCursor.mock.calls[mockSetBackfillCursor.mock.calls.length - 1];
    expect(lastCall[0]).toEqual({
      startLedger: 300,
      endLedger: 400,
      nextLedger: 400,
    });
    expect(lastCall[1]).toBe("testnet");
    expect(mockClearBackfillCursor).toHaveBeenCalledWith("testnet");
  });

  it("does not process if cursor range differs without force", async () => {
    const cursor: BackfillCursorState = {
      startLedger: 100,
      endLedger: 200,
      nextLedger: 150,
    };
    mockGetBackfillCursor.mockResolvedValue(cursor);

    await runBackfill({ fromLedger: 300, toLedger: 400, force: false });

    expect(mockUpsertTransfers).not.toHaveBeenCalled();
    expect(mockUpsertTransfersReturning).not.toHaveBeenCalled();
    expect(mockClearBackfillCursor).not.toHaveBeenCalled();
  });

  it("starts fresh when no cursor exists", async () => {
    mockGetBackfillCursor.mockResolvedValue(null);

    await runBackfill({ fromLedger: 1, toLedger: 10, chunkSize: 10 });

    expect(mockSetBackfillCursor).toHaveBeenCalledWith(
      { startLedger: 1, endLedger: 10, nextLedger: 10 },
      "testnet",
    );
  });

  it("aborts cleanly when signal is received", async () => {
    mockGetBackfillCursor.mockResolvedValue(null);
    const signal = AbortSignal.abort();

    await runBackfill({ fromLedger: 1, toLedger: 1000, chunkSize: 10, signal });

    expect(mockUpsertTransfers).not.toHaveBeenCalled();
    expect(mockUpsertTransfersReturning).not.toHaveBeenCalled();
  });

  it("does not call IndexerState functions", async () => {
    const { getLastIndexedLedger, setLastIndexedLedger } = await import("../../db");

    mockGetBackfillCursor.mockResolvedValue(null);

    await runBackfill({ fromLedger: 1, toLedger: 10, chunkSize: 10 });

    expect(getLastIndexedLedger).not.toHaveBeenCalled();
    expect(setLastIndexedLedger).not.toHaveBeenCalled();
  });

  it("reads and writes the backfill cursor strictly for the chosen network", async () => {
    process.env.SAC_CONTRACT_IDS_MAINNET = MAINNET_SAC;
    const cursors = new Map<Network, BackfillCursorState>([
      ["testnet", { startLedger: 10, endLedger: 50, nextLedger: 25 }],
    ]);

    mockGetBackfillCursor.mockImplementation(async (net?: Network) =>
      cursors.get(net ?? "testnet") ?? null,
    );
    mockSetBackfillCursor.mockImplementation(async (c: BackfillCursorState, net?: Network) => {
      cursors.set(net ?? "testnet", { ...c });
    });
    mockClearBackfillCursor.mockImplementation(async (net?: Network) => {
      cursors.delete(net ?? "testnet");
    });

    await runBackfill({
      fromLedger: 500,
      toLedger: 520,
      chunkSize: 10,
      network: "mainnet",
    });

    // Mainnet cursor was read, advanced twice (510, 520), and cleared; testnet cursor stayed untouched.
    expect(mockGetBackfillCursor).toHaveBeenCalledTimes(1);
    expect(mockGetBackfillCursor).toHaveBeenCalledWith("mainnet");
    expect(mockSetBackfillCursor.mock.calls.every(([, net]) => net === "mainnet")).toBe(true);
    expect(mockClearBackfillCursor).toHaveBeenCalledWith("mainnet");
    expect(cursors.get("testnet")).toEqual({ startLedger: 10, endLedger: 50, nextLedger: 25 });
  });

  it("passes mainnet to config validation, source switcher, Horizon URL, and watch list", async () => {
    process.env.STELLAR_NETWORK = "testnet";
    process.env.SAC_CONTRACT_IDS_MAINNET = MAINNET_SAC;
    process.env.NFT_CONTRACT_IDS_MAINNET = MAINNET_NFT;
    process.env.HORIZON_URL_MAINNET = "https://horizon.stellar.org";
    process.env.HORIZON_URL_TESTNET = "https://horizon-testnet.stellar.org";
    mockGetBackfillCursor.mockResolvedValue(null);

    await runBackfill({
      fromLedger: 1000,
      toLedger: 1010,
      chunkSize: 10,
      network: "mainnet",
    });

    expect(mockValidateNetworkConfig).toHaveBeenCalledWith(["mainnet"]);
    expect(mockCreateSourceSwitcher).toHaveBeenCalledWith(
      expect.objectContaining({
        network: "mainnet",
        horizonUrl: "https://horizon.stellar.org",
      }),
    );
    expect(mockFetchEvents).toHaveBeenCalledWith(
      1000,
      1010,
      [MAINNET_SAC, MAINNET_NFT],
      expect.any(Number),
    );
  });

  it("refuses to run when the watch list is empty and never fetches every contract", async () => {
    // Mainnet has no default SAC watch list unless configured explicitly.
    await expect(
      runBackfill({ fromLedger: 1, toLedger: 50, network: "mainnet" }),
    ).rejects.toThrow(/SAC_CONTRACT_IDS_MAINNET.*NFT_CONTRACT_IDS_MAINNET/);

    expect(mockFetchEvents).not.toHaveBeenCalled();
    expect(mockGetBackfillCursor).not.toHaveBeenCalled();
    expect(mockSetBackfillCursor).not.toHaveBeenCalled();
  });

  it("honours an explicit --contracts override and rejects an empty override", async () => {
    mockGetBackfillCursor.mockResolvedValue(null);

    await runBackfill({
      fromLedger: 10,
      toLedger: 20,
      chunkSize: 10,
      network: "mainnet",
      contracts: [` ${OVERRIDE_A} `, OVERRIDE_B, OVERRIDE_A],
    });

    expect(mockFetchEvents).toHaveBeenCalledWith(
      10,
      20,
      [OVERRIDE_A, OVERRIDE_B],
      expect.any(Number),
    );

    mockFetchEvents.mockClear();
    await expect(
      runBackfill({
        fromLedger: 10,
        toLedger: 20,
        network: "testnet",
        contracts: [" ", ""],
      }),
    ).rejects.toThrow(/SAC_CONTRACT_IDS_TESTNET/);
    expect(mockFetchEvents).not.toHaveBeenCalled();
  });

  it.each([
    [{ chunkSize: 0 }, /chunkSize must be a whole number of at least 1 \(got 0\)/],
    [{ chunkSize: -64 }, /chunkSize must be a whole number of at least 1 \(got -64\)/],
    [{ concurrency: 0 }, /concurrency must be a whole number between 1 and 64 \(got 0\)/],
    [{ concurrency: -2 }, /concurrency must be a whole number between 1 and 64 \(got -2\)/],
    [{ concurrency: 65 }, /concurrency must be a whole number between 1 and 64 \(got 65\)/],
  ])("throws before doing any work for bad options %j", async (bad, message) => {
    await expect(
      runBackfill({ fromLedger: 1, toLedger: 100, ...bad }),
    ).rejects.toThrow(message);
    expect(mockGetBackfillCursor).not.toHaveBeenCalled();
    expect(mockFetchEvents).not.toHaveBeenCalled();
  });

  it("rejects an invalid network name with a clear message", async () => {
    await expect(
      runBackfill({
        fromLedger: 1,
        toLedger: 10,
        network: "futurenet" as unknown as Network,
      }),
    ).rejects.toThrow(/Expected "testnet" or "mainnet"/);
    expect(mockFetchEvents).not.toHaveBeenCalled();
  });

  describe("chunk failure handling (#374)", () => {
    const eventAt = (ledger: number) => ({ events: [{ ledger }], highestLedger: ledger });

    it("retries a chunk that fails once, stores it, and leaves no gap", async () => {
      mockGetBackfillCursor.mockResolvedValue(null);
      mockFetchEvents
        .mockRejectedValueOnce(new Error("rpc unavailable"))
        .mockImplementation(async (start: number) => eventAt(start + 5));

      await runBackfill({
        fromLedger: 0,
        toLedger: 20,
        chunkSize: 10,
        concurrency: 1,
        retryDelayMs: 0,
      });

      // Chunk 0-10 fetched twice (fail + retry), chunk 10-20 once.
      expect(mockFetchEvents).toHaveBeenCalledTimes(3);
      expect(mockProcessEventBatch).toHaveBeenCalledTimes(2);
      expect(mockSetBackfillCursor).toHaveBeenLastCalledWith(
        { startLedger: 0, endLedger: 20, nextLedger: 20 },
        "testnet",
      );
      expect(mockClearBackfillCursor).toHaveBeenCalledWith("testnet");
    });

    it("stops non-zero with the cursor at a chunk that keeps failing, and does not clear it", async () => {
      mockGetBackfillCursor.mockResolvedValue(null);
      mockFetchEvents.mockImplementation(async (start: number) => {
        if (start === 10) throw new Error("rpc unavailable");
        return { events: [], highestLedger: 0 };
      });

      await expect(
        runBackfill({
          fromLedger: 0,
          toLedger: 30,
          chunkSize: 10,
          concurrency: 1,
          retryDelayMs: 0,
        }),
      ).rejects.toThrow(/Chunk 10-20 failed after 3 attempt\(s\)/);

      // 1 success + 3 attempts at the failing chunk; chunk 20-30 never tried.
      expect(mockFetchEvents).toHaveBeenCalledTimes(4);
      expect(mockSetBackfillCursor).toHaveBeenLastCalledWith(
        { startLedger: 0, endLedger: 30, nextLedger: 10 },
        "testnet",
      );
      expect(mockClearBackfillCursor).not.toHaveBeenCalled();
    });

    it("never moves the cursor past a failed chunk even if later wave chunks succeed", async () => {
      mockGetBackfillCursor.mockResolvedValue(null);
      mockFetchEvents.mockImplementation(async (start: number) => {
        if (start === 0) throw new Error("rpc unavailable");
        return { events: [], highestLedger: 0 };
      });

      await expect(
        runBackfill({
          fromLedger: 0,
          toLedger: 30,
          chunkSize: 10,
          concurrency: 3,
          retryDelayMs: 0,
        }),
      ).rejects.toThrow(/Chunk 0-10 failed/);

      expect(mockSetBackfillCursor).toHaveBeenLastCalledWith(
        { startLedger: 0, endLedger: 30, nextLedger: 0 },
        "testnet",
      );
      expect(mockClearBackfillCursor).not.toHaveBeenCalled();
    });

    it("resumes from the failed chunk on re-run and finishes, clearing the cursor", async () => {
      const cursors = new Map<string, BackfillCursorState>();
      mockGetBackfillCursor.mockImplementation(async () => cursors.get("testnet") ?? null);
      mockSetBackfillCursor.mockImplementation(async (c: BackfillCursorState) => {
        cursors.set("testnet", { ...c });
      });
      mockClearBackfillCursor.mockImplementation(async () => {
        cursors.delete("testnet");
      });

      let failing = true;
      mockFetchEvents.mockImplementation(async (start: number) => {
        if (failing && start === 10) throw new Error("rpc unavailable");
        return { events: [], highestLedger: 0 };
      });

      const options = {
        fromLedger: 0,
        toLedger: 30,
        chunkSize: 10,
        concurrency: 1,
        retryDelayMs: 0,
      };
      await expect(runBackfill(options)).rejects.toThrow(/Chunk 10-20 failed/);
      expect(cursors.get("testnet")).toEqual({
        startLedger: 0,
        endLedger: 30,
        nextLedger: 10,
      });

      failing = false;
      mockFetchEvents.mockClear();
      await runBackfill(options);

      // Resumed at 10: only chunks 10-20 and 20-30 fetched.
      expect(mockFetchEvents.mock.calls.map(([start]) => start)).toEqual([10, 20]);
      expect(cursors.has("testnet")).toBe(false);
    });

    it("treats a failed insert as a chunk failure, not zero rows", async () => {
      mockGetBackfillCursor.mockResolvedValue(null);
      mockFetchEvents.mockResolvedValue(eventAt(5));
      mockProcessEventBatch.mockRejectedValue(new Error("insert failed"));

      await expect(
        runBackfill({
          fromLedger: 0,
          toLedger: 10,
          chunkSize: 10,
          concurrency: 1,
          retryDelayMs: 0,
        }),
      ).rejects.toThrow(/Chunk 0-10 failed after 3 attempt\(s\)/);

      expect(mockProcessEventBatch).toHaveBeenCalledTimes(3);
      expect(mockSetBackfillCursor).toHaveBeenLastCalledWith(
        { startLedger: 0, endLedger: 10, nextLedger: 0 },
        "testnet",
      );
      expect(mockClearBackfillCursor).not.toHaveBeenCalled();
    });

    it("prints a final summary with ledgers covered, rows stored, and chunks retried", async () => {
      const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        mockGetBackfillCursor.mockResolvedValue(null);
        mockFetchEvents
          .mockRejectedValueOnce(new Error("rpc unavailable"))
          .mockResolvedValue(eventAt(5));

        await runBackfill({
          fromLedger: 0,
          toLedger: 10,
          chunkSize: 10,
          concurrency: 1,
          retryDelayMs: 0,
        });

        const summary = log.mock.calls.map((c) => c.join(" ")).find((l) => l.includes("Complete"));
        expect(summary).toContain("ledgers covered 0→10");
        expect(summary).toContain("1 rows stored");
        expect(summary).toContain("1 chunk(s) retried (1 retries)");
      } finally {
        log.mockRestore();
      }
    });
  });
});

describe("resolveBackfillContractIds & CLI backfill flags", () => {
  const SAVED = process.env;

  beforeEach(() => {
    process.env = { ...SAVED };
    delete process.env.SAC_CONTRACT_IDS;
    delete process.env.SAC_CONTRACT_IDS_MAINNET;
    delete process.env.NFT_CONTRACT_IDS;
    delete process.env.NFT_CONTRACT_IDS_MAINNET;
  });

  afterAll(() => {
    process.env = SAVED;
  });

  it("documents --network and --contracts in USAGE", () => {
    expect(USAGE).toContain("--network <net>");
    expect(USAGE).toContain("testnet | mainnet");
    expect(USAGE).toContain("--contracts <id,id>");
    expect(USAGE).toContain("SAC_CONTRACT_IDS_MAINNET");
    expect(USAGE).toContain("NFT_CONTRACT_IDS_MAINNET");
  });

  it("parses --network testnet|mainnet, defaults when omitted, and rejects anything else", () => {
    expect(resolveCliBackfillFlags(parseArgs(["--from", "1", "--to", "10"]))).toEqual({
      network: undefined,
      contracts: undefined,
    });

    expect(
      resolveCliBackfillFlags(parseArgs(["--from", "1", "--to", "10", "--network", "mainnet"])),
    ).toEqual({
      network: "mainnet",
      contracts: undefined,
    });

    expect(
      resolveCliBackfillFlags(
        parseArgs([
          "--from",
          "1",
          "--to",
          "10",
          "--network",
          "testnet",
          "--contracts",
          `${OVERRIDE_A},${OVERRIDE_B}`,
        ]),
      ),
    ).toEqual({
      network: "testnet",
      contracts: [OVERRIDE_A, OVERRIDE_B],
    });

    expect(() =>
      resolveCliBackfillFlags(parseArgs(["--from", "1", "--to", "10", "--network", "devnet"])),
    ).toThrow(/--network must be "testnet" or "mainnet"/);

    expect(() =>
      resolveCliBackfillFlags(parseArgs(["--from", "1", "--to", "10", "--network"])),
    ).toThrow(/--network must be "testnet" or "mainnet"/);

    expect(() =>
      resolveCliBackfillFlags(parseArgs(["--from", "1", "--to", "10", "--contracts"])),
    ).toThrow(/--contracts requires a comma-separated list/);
  });

  it("resolveBackfillContractIds throws naming the per-network env vars when empty", () => {
    expect(() => resolveBackfillContractIds("mainnet")).toThrow(
      /SAC_CONTRACT_IDS_MAINNET.*NFT_CONTRACT_IDS_MAINNET/,
    );
  });
});

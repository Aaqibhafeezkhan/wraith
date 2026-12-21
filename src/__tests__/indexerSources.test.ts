jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn(),
  fetchEventsSafe: jest.fn(),
}));

import { createSourceSwitcherWithConfig, SOURCE_FAILURES_BEFORE_FALLBACK, SOURCE_FALLBACK_COOLDOWN_MS } from "../indexer/sources";
import { getLatestLedger, fetchEventsSafe } from "../rpc";
import { recordActiveSource, renderMetrics, _resetMetrics, type IndexerActiveSource } from "../metrics";

const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockFetchEventsSafe = fetchEventsSafe as jest.MockedFunction<typeof fetchEventsSafe>;

const horizonUrl = "https://horizon.example";
const horizonFetch = (sequence: number) =>
  jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ _embedded: { records: [{ sequence }] } }),
  });

describe("Indexer source switcher", () => {
  beforeEach(() => {
    mockGetLatestLedger.mockReset();
    mockFetchEventsSafe.mockReset();
    _resetMetrics();
  });

  it("does not probe health: one tip read and one event fetch per cycle", async () => {
    mockGetLatestLedger.mockResolvedValue(100);
    mockFetchEventsSafe.mockResolvedValue({ events: [], highestLedger: 100 });
    const fetchImpl = horizonFetch(999);

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl,
      fetchImpl: fetchImpl as never,
    });

    await expect(switcher.getLatestLedger()).resolves.toBe(100);
    await expect(switcher.fetchEvents(100, 101, ["C1"], 50)).resolves.toEqual({
      events: [],
      highestLedger: 100,
    });

    expect(mockGetLatestLedger).toHaveBeenCalledTimes(1);
    expect(mockFetchEventsSafe).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not switch on one failure; switches after N in a row", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));
    const fetchImpl = horizonFetch(999);

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl,
      fetchImpl: fetchImpl as never,
    });

    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK - 1; i++) {
      await expect(switcher.getLatestLedger()).rejects.toThrow("rpc down");
      expect(mockGetLatestLedger).toHaveBeenCalledTimes(i + 1);
      expect(fetchImpl).not.toHaveBeenCalled();
    }

    expect(await switcher.getActiveSourceName()).toBe("rpc");

    // The Nth failure flips to the fallback.
    await expect(switcher.getLatestLedger()).rejects.toThrow("rpc down");
    expect(mockGetLatestLedger).toHaveBeenCalledTimes(SOURCE_FAILURES_BEFORE_FALLBACK);
    expect(await switcher.getActiveSourceName()).toBe("horizon");

    // The next call is served by the fallback.
    const ledger = await switcher.getLatestLedger();
    expect(ledger).toBe(999);
    expect(mockGetLatestLedger).toHaveBeenCalledTimes(SOURCE_FAILURES_BEFORE_FALLBACK);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await switcher.getActiveSourceName()).toBe("horizon");
  });

  it("tries the first source again after the cool-down and uses it when it answers", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000_000_000);

    try {
      mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));
      const fetchImpl = horizonFetch(999);

      const switcher = createSourceSwitcherWithConfig({
        horizonUrl,
        fetchImpl: fetchImpl as never,
      });

      for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
        await expect(switcher.getLatestLedger()).rejects.toThrow("rpc down");
      }
      expect(await switcher.getLatestLedger()).toBe(999);
      expect(await switcher.getActiveSourceName()).toBe("horizon");

      // RPC recovers.
      mockGetLatestLedger.mockResolvedValue(123);
      mockGetLatestLedger.mockClear();
      fetchImpl.mockClear();

      // Cool-down has not elapsed yet: still on the fallback.
      jest.advanceTimersByTime(SOURCE_FALLBACK_COOLDOWN_MS - 1);
      await expect(switcher.getLatestLedger()).resolves.toBe(999);
      expect(mockGetLatestLedger).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await switcher.getActiveSourceName()).toBe("horizon");

      // Cool-down elapsed: the first source is tried again and answers.
      jest.advanceTimersByTime(2);
      expect(await switcher.getLatestLedger()).toBe(123);
      expect(mockGetLatestLedger).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await switcher.getActiveSourceName()).toBe("rpc");
    } finally {
      jest.useRealTimers();
    }
  });

  it("exposes indexer_active_source in renderMetrics before and after a switch", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));
    const fetchImpl = horizonFetch(999);
    const changes: string[] = [];

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl,
      fetchImpl: fetchImpl as never,
      onActiveSourceChange: (source) => {
        changes.push(source);
        recordActiveSource("testnet", source as IndexerActiveSource);
      },
    });

    expect(await renderMetrics()).toContain('indexer_active_source{network="testnet",source="rpc"} 1');
    expect(await renderMetrics()).toContain('indexer_active_source{network="testnet",source="horizon"} 0');

    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
      await expect(switcher.getLatestLedger()).rejects.toThrow("rpc down");
    }
    await switcher.getLatestLedger();

    const text = await renderMetrics();
    expect(text).toContain('indexer_active_source{network="testnet",source="horizon"} 1');
    expect(text).toContain('indexer_active_source{network="testnet",source="rpc"} 0');
    expect(changes).toEqual(["rpc", "horizon"]);
  });

  it("keeps one switcher per network: an outage does not repoint the other", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));
    const fetchImpl = horizonFetch(999);

    const aChanges: string[] = [];
    const bChanges: string[] = [];

    const switcherA = createSourceSwitcherWithConfig({
      network: "testnet",
      horizonUrl,
      fetchImpl: fetchImpl as never,
      onActiveSourceChange: (source) => aChanges.push(source),
    });
    const switcherB = createSourceSwitcherWithConfig({
      network: "mainnet",
      horizonUrl,
      fetchImpl: fetchImpl as never,
      onActiveSourceChange: (source) => bChanges.push(source),
    });

    // testnet's RPC fails N times and falls back.
    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
      await expect(switcherA.getLatestLedger()).rejects.toThrow("rpc down");
    }
    expect(await switcherA.getLatestLedger()).toBe(999);
    expect(aChanges).toContain("horizon");

    // mainnet has seen only one failure and stays on RPC.
    await expect(switcherB.getLatestLedger()).rejects.toThrow("rpc down");
    expect(bChanges).not.toContain("horizon");

    // Once mainnet's RPC recovers it is served by RPC — testnet's outage never
    // repointed mainnet.
    mockGetLatestLedger.mockResolvedValue(123);
    expect(await switcherB.getLatestLedger()).toBe(123);
    expect(bChanges).not.toContain("horizon");
    expect(await switcherB.getActiveSourceName()).toBe("rpc");
  });
});

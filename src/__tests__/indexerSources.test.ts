jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn(),
  fetchEventsSafe: jest.fn(),
  validateNetworkConfig: jest.fn(),
  withRetry: jest.fn(async (fn: () => Promise<unknown>) => fn()),
}));

// `createLoopState` (../indexer) pulls in the batch pipeline and the db layer
// at import time. Stub those seams so this suite stays about event sources;
// the loop state and source switcher under test are the real ones.
jest.mock("../db", () => ({
  getLastIndexedLedger: jest.fn(async () => null),
  setLastIndexedLedger: jest.fn(async () => undefined),
  pruneOldTransfers: jest.fn(async () => 0),
}));
jest.mock("../tokenCache", () => ({
  initTokenCache: jest.fn(async () => undefined),
}));
jest.mock("../indexer/batch", () => ({
  processEventBatch: jest.fn(),
  batchTotal: jest.fn(() => 0),
}));
jest.mock("../indexer/parallel", () => ({
  pollParallel: jest.fn(),
}));
jest.mock("../indexer/tombstones", () => ({
  tombstoneExpiredContracts: jest.fn(async () => undefined),
}));
jest.mock("../indexer/lp-shares", () => ({
  resolveLpPoolIds: jest.fn(() => []),
  loadKnownLpPools: jest.fn(async () => []),
}));
jest.mock("../stealth/announcements", () => ({
  resolveStealthAnnouncerContractIds: jest.fn(() => []),
}));

import { xdr } from "@stellar/stellar-sdk";
import {
  createSourceSwitcherWithConfig,
  SOURCE_FAILURES_BEFORE_FALLBACK,
  SOURCE_FALLBACK_COOLDOWN_MS,
} from "../indexer/sources";
import { createHorizonSource } from "../indexer/sources/horizon";
import { createLoopState } from "../indexer";
import { parseEvents } from "../decoder";
import { getLatestLedger, fetchEventsSafe } from "../rpc";
import {
  recordActiveSource,
  registry,
  renderMetrics,
  _resetMetrics,
  type IndexerActiveSource,
} from "../metrics";
import * as fixtures from "./fixtures/events.json";

const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockFetchEventsSafe = fetchEventsSafe as jest.MockedFunction<typeof fetchEventsSafe>;

const horizonUrl = "https://horizon.example";
const horizonFetch = (sequence: number) =>
  jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ _embedded: { records: [{ sequence }] } }),
  });

const TX_HASH = "e2e0000000000000000000000000000000000000000000000000000000000001";
const CLOSE_TIME = "2025-01-01T00:00:00Z";

/** One Horizon record carrying the fixture transfer as base64 XDR strings. */
function horizonRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "0000000000000000122-00001",
    ledger: 122,
    ledgerClosedAt: CLOSE_TIME,
    contractId: fixtures.contractId,
    txHash: TX_HASH,
    topic: fixtures.transfer.topic,
    value: fixtures.transfer.value,
    ...overrides,
  };
}

/** A Horizon source whose fetch returns `records` for the events request. */
function horizonSource(records: unknown[]) {
  const fetchImpl = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ records }),
  }));
  return createHorizonSource({
    baseUrl: "https://horizon.example",
    eventPath: "/events",
    fetchImpl: fetchImpl as never,
    network: "mainnet",
  });
}

async function malformedCount(): Promise<string> {
  const text = await registry.metrics();
  return (
    text
      .split("\n")
      .find((line) => line.startsWith('events_skipped_total{network="mainnet",reason="malformed"}')) ??
    "missing"
  );
}

describe("Indexer source switcher", () => {
  beforeEach(() => {
    mockGetLatestLedger.mockReset();
    mockFetchEventsSafe.mockReset();
    _resetMetrics();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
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

  it("switches when only the event fetch keeps failing", async () => {
    // The poll loop reads the tip before every event fetch, so a healthy tip
    // must not reset the count of failed event fetches.
    mockGetLatestLedger.mockResolvedValue(100);
    mockFetchEventsSafe.mockRejectedValue(new Error("events down"));

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl,
      fetchImpl: horizonFetch(999) as never,
    });

    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
      expect(await switcher.getActiveSourceName()).toBe("rpc");
      await switcher.getLatestLedger();
      await expect(switcher.fetchEvents(100, 101, ["C1"], 50)).rejects.toThrow("events down");
    }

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

  it("falls back to Horizon when RPC keeps failing and decodes base64 XDR topics/value", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ records: [horizonRecord()] }),
      });

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
      network: "mainnet",
    });
    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
      await expect(switcher.getLatestLedger()).rejects.toThrow("rpc down");
    }
    const result = await switcher.fetchEvents(120, 123, [fixtures.contractId], 50);

    expect(result.highestLedger).toBe(122);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].contractId).toBe(fixtures.contractId);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mockFetchEventsSafe).not.toHaveBeenCalled();

    // The topic/value must arrive as decoded ScVals, not base64 strings cast
    // through — a string here is what made every downstream XDR call throw.
    for (const topic of result.events[0].topic) {
      expect(topic).toBeInstanceOf(xdr.ScVal);
    }
    expect(result.events[0].value).toBeInstanceOf(xdr.ScVal);

    // The same transfer as Soroban RPC would deliver it (already-decoded
    // ScVals) must parse to the identical TransferRecord.
    const rpcEvent = {
      id: "0000000000000000122-00001",
      type: "contract",
      ledger: 122,
      ledgerClosedAt: CLOSE_TIME,
      contractId: fixtures.contractId,
      txHash: TX_HASH,
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };
    const fromHorizon = parseEvents(result.events, "mainnet");
    expect(fromHorizon).toEqual(parseEvents([rpcEvent], "mainnet"));
    expect(fromHorizon).toEqual([
      {
        contractId: fixtures.contractId,
        eventType: "transfer",
        fromAddress: fixtures.alice,
        toAddress: fixtures.bob,
        amount: "1000000000",
        ledger: 122,
        ledgerClosedAt: new Date(CLOSE_TIME),
        txHash: TX_HASH,
        eventId: "0000000000000000122-00001",
      },
    ]);
  });

  it("accepts topic/value that are already ScVals", async () => {
    const source = horizonSource([
      horizonRecord({
        topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
        value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
      }),
    ]);

    const result = await source.fetchEvents(120, 123, [fixtures.contractId], 50);

    expect(result.events).toHaveLength(1);
    expect(parseEvents(result.events, "mainnet")[0]?.amount).toBe("1000000000");
  });

  it("drops and counts an undecodable record and holds the cursor before its ledger", async () => {
    const source = horizonSource([
      horizonRecord(),
      horizonRecord({
        id: "0000000000000000123-00001",
        ledger: 123,
        topic: fixtures.malformed.topic,
        value: fixtures.malformed.value,
      }),
      horizonRecord({ id: "0000000000000000124-00001", ledger: 124 }),
    ]);

    const result = await source.fetchEvents(120, 125, [fixtures.contractId], 50);

    // The usable records are still returned; the next poll starts at the
    // cursor inclusively and re-reads ledger 123 instead of losing it.
    expect(result.events.map((e) => e.ledger)).toEqual([122, 124]);
    expect(result.highestLedger).toBe(122);
    expect(await malformedCount()).toBe(
      'events_skipped_total{network="mainnet",reason="malformed"} 1',
    );
  });

  it.each([
    {
      label: "no ledger",
      record: horizonRecord({ id: "evt-no-ledger", ledger: undefined }),
      // The record could sit anywhere in the range, so the cursor may not
      // advance past the start of the range at all.
      highestLedger: 120,
    },
    {
      label: "ledger 0",
      record: horizonRecord({ id: "evt-ledger-zero", ledger: 0 }),
      highestLedger: 120,
    },
    {
      label: "no close time",
      record: horizonRecord({
        id: "0000000000000000123-00001",
        ledger: 123,
        ledgerClosedAt: undefined,
      }),
      highestLedger: 122,
    },
    {
      label: "an unparseable close time",
      record: horizonRecord({
        id: "0000000000000000123-00001",
        ledger: 123,
        ledgerClosedAt: "not-a-timestamp",
      }),
      highestLedger: 122,
    },
  ])(
    "drops and counts a record with $label instead of inventing one",
    async ({ record, highestLedger }) => {
      const source = horizonSource([
        record,
        horizonRecord({ id: "0000000000000000124-00001", ledger: 124 }),
      ]);

      const result = await source.fetchEvents(120, 125, [fixtures.contractId], 50);

      expect(result.events.map((e) => e.ledger)).toEqual([124]);
      expect(result.highestLedger).toBe(highestLedger);
      expect(await malformedCount()).toBe(
        'events_skipped_total{network="mainnet",reason="malformed"} 1',
      );
    },
  );

  it("counts every dropped record in the page", async () => {
    const source = horizonSource([
      horizonRecord({ id: "evt-bad-topic", ledger: 121, topic: ["invalid_base64"] }),
      horizonRecord({ id: "evt-bad-value", ledger: 122, value: { not: "xdr" } }),
      horizonRecord({ id: "0000000000000000124-00001", ledger: 124 }),
    ]);

    const result = await source.fetchEvents(120, 125, [fixtures.contractId], 50);

    expect(result.events.map((e) => e.ledger)).toEqual([124]);
    // Earliest dropped ledger is 121, so the cursor holds at 120.
    expect(result.highestLedger).toBe(120);
    expect(await malformedCount()).toBe(
      'events_skipped_total{network="mainnet",reason="malformed"} 2',
    );
  });
});

describe("Horizon fallback opt-in (createLoopState)", () => {
  const ORIGINAL_ENV = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockGetLatestLedger.mockReset();
    mockFetchEventsSafe.mockReset();
    _resetMetrics();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    delete process.env.HORIZON_EVENTS_FALLBACK;
    delete process.env.HORIZON_URL;
    delete process.env.HORIZON_EVENTS_PATH;
    process.env.HORIZON_URL_MAINNET = "https://horizon.example";
    // RPC is down, so a configured Horizon source would be picked after
    // SOURCE_FAILURES_BEFORE_FALLBACK failures in a row.
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it.each([
    { label: "unset", value: undefined },
    { label: "false", value: "false" },
    { label: "1", value: "1" },
  ])(
    "does not enable the fallback from HORIZON_URL_MAINNET alone (HORIZON_EVENTS_FALLBACK $label)",
    async ({ value }) => {
      if (value === undefined) {
        delete process.env.HORIZON_EVENTS_FALLBACK;
      } else {
        process.env.HORIZON_EVENTS_FALLBACK = value;
      }
      const fetchMock = jest.fn(async (_input: unknown) => ({
        ok: true,
        status: 200,
        json: async () => ({ _embedded: { records: [{ sequence: 123 }] } }),
      }));
      globalThis.fetch = fetchMock as never;

      const loop = createLoopState("mainnet");

      for (let i = 0; i <= SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
        await expect(loop.sourceSwitcher.getLatestLedger()).rejects.toThrow("rpc down");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("enables the fallback only with HORIZON_EVENTS_FALLBACK=true", async () => {
    process.env.HORIZON_EVENTS_FALLBACK = "true";
    const fetchMock = jest.fn(async (_input: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ _embedded: { records: [{ sequence: 123 }] } }),
    }));
    globalThis.fetch = fetchMock as never;

    const loop = createLoopState("mainnet");

    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
      await expect(loop.sourceSwitcher.getLatestLedger()).rejects.toThrow("rpc down");
    }
    await expect(loop.sourceSwitcher.getLatestLedger()).resolves.toBe(123);
    // Only the tip fetch itself: there is no separate health check.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("https://horizon.example/ledgers");
  });

  it("falls through an empty per-network Horizon URL placeholder to HORIZON_URL", async () => {
    process.env.HORIZON_EVENTS_FALLBACK = "true";
    process.env.HORIZON_URL_MAINNET = "";
    process.env.HORIZON_URL = "https://horizon.example";
    const fetchMock = jest.fn(async (_input: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ _embedded: { records: [{ sequence: 123 }] } }),
    }));
    globalThis.fetch = fetchMock as never;

    const loop = createLoopState("mainnet");

    for (let i = 0; i < SOURCE_FAILURES_BEFORE_FALLBACK; i++) {
      await expect(loop.sourceSwitcher.getLatestLedger()).rejects.toThrow("rpc down");
    }
    await expect(loop.sourceSwitcher.getLatestLedger()).resolves.toBe(123);
    expect(String(fetchMock.mock.calls[0][0])).toContain("https://horizon.example/ledgers");
  });
});

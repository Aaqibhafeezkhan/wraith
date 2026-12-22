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
import { createSourceSwitcherWithConfig } from "../indexer/sources";
import { createHorizonSource } from "../indexer/sources/horizon";
import { createLoopState } from "../indexer";
import { parseEvents } from "../decoder";
import { getLatestLedger, fetchEventsSafe } from "../rpc";
import { registry, _resetMetrics } from "../metrics";
import * as fixtures from "./fixtures/events.json";

const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockFetchEventsSafe = fetchEventsSafe as jest.MockedFunction<typeof fetchEventsSafe>;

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

  it("falls back to Horizon when RPC is unhealthy and decodes base64 XDR topics/value", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ _embedded: { records: [{ sequence: 123 }] } }),
      })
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
    const result = await switcher.fetchEvents(120, 123, [fixtures.contractId], 50);

    expect(result.highestLedger).toBe(122);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].contractId).toBe(fixtures.contractId);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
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
    // RPC is down, so a configured Horizon source would be picked.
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

      await expect(loop.sourceSwitcher.getLatestLedger()).rejects.toThrow(
        "No healthy indexing source available.",
      );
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

    await expect(loop.sourceSwitcher.getLatestLedger()).resolves.toBe(123);
    // One health check plus the tip fetch itself.
    expect(fetchMock).toHaveBeenCalledTimes(2);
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

    await expect(loop.sourceSwitcher.getLatestLedger()).resolves.toBe(123);
    expect(String(fetchMock.mock.calls[0][0])).toContain("https://horizon.example/ledgers");
  });
});

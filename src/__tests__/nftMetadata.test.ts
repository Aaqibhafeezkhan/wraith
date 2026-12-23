import {
  enrichNftMetadata,
  isCachedNftMetadata,
  resolveNftMetadataOptions,
  NFT_METADATA_EMPTY_RETRY_AGE_MS,
  type NftMetadataDeps,
  type NftMetadataItem,
} from "../indexer/nft-metadata";
import { fetchNftMetadata, NFT_METADATA_SIMULATION_SOURCE } from "../ingester/nft";
import { getRpc } from "../rpc";

import { StrKey, nativeToScVal } from "@stellar/stellar-sdk";

// Mock the RPC client at getRpc, NOT fetchNftMetadata itself: mocking the
// function is exactly how the invalid-source-account bug (#366) stayed
// invisible while every metadata row was written empty.
jest.mock("../rpc", () => ({ getRpc: jest.fn() }));

const mockGetRpc = getRpc as jest.MockedFunction<typeof getRpc>;

// Built from raw bytes, so it is a valid strkey by construction rather than a
// hand-typed string with a checksum nobody verified.
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 11));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function items(n: number): NftMetadataItem<string>[] {
  return Array.from({ length: n }, (_, i) => ({
    contractId: CONTRACT,
    tokenId: String(i),
    key: `key-${i}`,
  }));
}

function makeDeps(over: Partial<NftMetadataDeps<string>> = {}) {
  const upserts: string[] = [];
  const deps: NftMetadataDeps<string> = {
    getCached: async () => null,
    fetch: async (_c, key) => ({ name: key }),
    upsert: async (_c, tokenId) => { upserts.push(tokenId); },
    ...over,
  };
  return { deps, upserts };
}

describe("enrichNftMetadata", () => {
  it("does not cost N serial round trips: 20 tokens x 50ms finish in far less than 1000ms", async () => {
    let inFlight = 0;
    let peak = 0;
    const { deps, upserts } = makeDeps({
      fetch: async (_c, key) => {
        inFlight++; peak = Math.max(peak, inFlight);
        await sleep(50);
        inFlight--;
        return { name: key };
      },
    });
    const start = Date.now();
    const res = await enrichNftMetadata(items(20), deps, { concurrency: 5, budgetMs: 5000 });
    const elapsed = Date.now() - start;

    expect(res).toMatchObject({ unique: 20, stored: 20, failed: 0, deferred: 0 });
    expect(upserts).toHaveLength(20);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
    expect(elapsed).toBeLessThan(700); // serial would be >= 1000ms
  });

  it("de-duplicates repeated (contract, token) pairs and skips cached ones", async () => {
    const fetchSpy = jest.fn(async () => ({}));
    const { deps } = makeDeps({
      getCached: async (_c, t) => (t === "1" ? { name: "x" } : null),
      fetch: fetchSpy,
    });
    const res = await enrichNftMetadata([...items(3), ...items(3)], deps, { concurrency: 2 });
    expect(res).toMatchObject({ unique: 3, cached: 1, stored: 2 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("a slow source cannot stall past the budget, and unfinished tokens are not stored", async () => {
    const { deps, upserts } = makeDeps({
      fetch: () => new Promise(() => {}), // never settles
    });
    const start = Date.now();
    const res = await enrichNftMetadata(items(10), deps, { concurrency: 3, budgetMs: 100 });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(600);
    expect(res.stored).toBe(0);
    expect(res.deferred).toBe(10);
    expect(upserts).toHaveLength(0); // stays uncached, retried next cycle
  });

  it("stops starting new lookups once the budget is spent", async () => {
    const fetchSpy = jest.fn(async () => { await sleep(40); return {}; });
    const { deps } = makeDeps({ fetch: fetchSpy });
    const res = await enrichNftMetadata(items(30), deps, { concurrency: 1, budgetMs: 100 });
    expect(fetchSpy.mock.calls.length).toBeLessThan(30);
    expect(res.stored + res.deferred + res.failed).toBe(30);
    expect(res.deferred).toBeGreaterThan(0);
  });

  it("a failing source is per-token: it does not throw and other tokens still store", async () => {
    const errors: string[] = [];
    const { deps, upserts } = makeDeps({
      fetch: async (_c, key) => {
        if (key === "key-2") throw new Error("https://secret.provider/url unreachable");
        return { name: key };
      },
    });
    const res = await enrichNftMetadata(items(5), deps, {
      concurrency: 2,
      onError: (m) => errors.push(m),
    });
    expect(res).toMatchObject({ stored: 4, failed: 1, deferred: 0 });
    expect(upserts.sort()).toEqual(["0", "1", "3", "4"]);
    expect(errors).toEqual(["NFT metadata lookup failed"]);
  });

  it("mixed batch: cached, ok, failing and hung tokens are handled independently", async () => {
    const { deps, upserts } = makeDeps({
      getCached: async (_c, t) => (t === "0" ? { name: "cached" } : null),
      fetch: async (_c, key) => {
        if (key === "key-1") throw new Error("boom");
        if (key === "key-2") return new Promise(() => {});
        return { name: key };
      },
    });
    const res = await enrichNftMetadata(items(5), deps, { concurrency: 5, budgetMs: 100 });
    expect(res).toMatchObject({ unique: 5, cached: 1, failed: 1, deferred: 1, stored: 2 });
    expect(upserts.sort()).toEqual(["3", "4"]);
  });

  it("a throwing upsert or cache read only costs that token", async () => {
    const { deps } = makeDeps({
      getCached: async (_c, t) => { if (t === "0") throw new Error("db"); return null; },
      upsert: async (_c, t) => { if (t === "1") throw new Error("db"); },
    });
    const res = await enrichNftMetadata(items(3), deps, { concurrency: 3 });
    expect(res).toMatchObject({ failed: 2, stored: 1 });
  });

  it("handles an empty batch", async () => {
    const { deps } = makeDeps();
    expect(await enrichNftMetadata([], deps)).toMatchObject({ unique: 0, stored: 0 });
  });
});

describe("resolveNftMetadataOptions", () => {
  afterEach(() => {
    delete process.env.NFT_METADATA_CONCURRENCY;
    delete process.env.NFT_METADATA_BUDGET_MS;
  });

  it("uses safe defaults and ignores junk values", () => {
    expect(resolveNftMetadataOptions()).toEqual({ concurrency: 8, budgetMs: 10000 });
    process.env.NFT_METADATA_CONCURRENCY = "0";
    process.env.NFT_METADATA_BUDGET_MS = "abc";
    expect(resolveNftMetadataOptions()).toEqual({ concurrency: 8, budgetMs: 10000 });
  });

  it("honours valid overrides", () => {
    process.env.NFT_METADATA_CONCURRENCY = "3";
    process.env.NFT_METADATA_BUDGET_MS = "2500";
    expect(resolveNftMetadataOptions()).toEqual({ concurrency: 3, budgetMs: 2500 });
  });
});

describe("fetchNftMetadata (#366)", () => {
  const tokenId = nativeToScVal(7, { type: "u32" });

  function simSuccess(value: string) {
    return { result: { retval: nativeToScVal(value, { type: "string" }) } };
  }
  function simAbsentFunction() {
    return {
      error:
        "HostError: Error(WasmVm, InvalidAction) — trying to invoke non-existent contract function",
    };
  }
  function mockSimulate(...responses: Array<unknown>) {
    const simulateTransaction = jest.fn();
    for (const r of responses) {
      if (r instanceof Error) simulateTransaction.mockRejectedValueOnce(r);
      else simulateTransaction.mockResolvedValueOnce(r);
    }
    mockGetRpc.mockReturnValue({ simulateTransaction } as never);
    return simulateTransaction;
  }

  beforeEach(() => jest.clearAllMocks());

  it("uses a valid simulation source account", () => {
    expect(NFT_METADATA_SIMULATION_SOURCE).toHaveLength(56);
    expect(StrKey.isValidEd25519PublicKey(NFT_METADATA_SIMULATION_SOURCE)).toBe(true);
  });

  it("returns name and token URI when the simulated calls succeed", async () => {
    const simulate = mockSimulate(
      simSuccess("ipfs://example/7.json"),
      simSuccess("Example Collection"),
    );
    await expect(fetchNftMetadata(CONTRACT, tokenId, "testnet")).resolves.toEqual({
      tokenUri: "ipfs://example/7.json",
      name: "Example Collection",
    });
    expect(simulate).toHaveBeenCalledTimes(2);
    // Both simulations are built from the valid source account.
    for (const [tx] of simulate.mock.calls) {
      expect(tx.source).toBe(NFT_METADATA_SIMULATION_SOURCE);
    }
  });

  it("treats a missing function as an answer worth saving", async () => {
    mockSimulate(simAbsentFunction(), simSuccess("Example Collection"));
    await expect(fetchNftMetadata(CONTRACT, tokenId, "testnet")).resolves.toEqual({
      name: "Example Collection",
    });

    mockSimulate(simAbsentFunction(), simAbsentFunction());
    await expect(fetchNftMetadata(CONTRACT, tokenId, "testnet")).resolves.toEqual({});
  });

  it("returns null when the call could not be made, so no row is written", async () => {
    mockSimulate(new Error("fetch failed"), new Error("fetch failed"));
    await expect(fetchNftMetadata(CONTRACT, tokenId, "testnet")).resolves.toBeNull();
  });

  it("discards a fetched value when the other call fails, rather than caching half an answer", async () => {
    mockSimulate(simSuccess("ipfs://example/7.json"), new Error("timed out"));
    await expect(fetchNftMetadata(CONTRACT, tokenId, "testnet")).resolves.toBeNull();
  });

  it("returns null for a simulation error that is not a missing function", async () => {
    mockSimulate(
      { error: "HostError: Error(Contract, InvalidAction) — trap" },
      simSuccess("Example Collection"),
    );
    await expect(fetchNftMetadata(CONTRACT, tokenId, "testnet")).resolves.toBeNull();
  });
});

describe("empty metadata rows (#366)", () => {
  const DAY = NFT_METADATA_EMPTY_RETRY_AGE_MS;
  const now = 1_800_000_000_000;
  const emptyRow = (ageMs: number) => ({
    name: null,
    tokenUri: null,
    fetchedAt: new Date(now - ageMs),
  });

  it("an empty row is cached within the retry age and stale after it", () => {
    expect(isCachedNftMetadata(emptyRow(0), now)).toBe(true);
    expect(isCachedNftMetadata(emptyRow(DAY - 1), now)).toBe(true);
    expect(isCachedNftMetadata(emptyRow(DAY), now)).toBe(true);
    expect(isCachedNftMetadata(emptyRow(DAY + 1), now)).toBe(false);
    expect(isCachedNftMetadata(emptyRow(30 * DAY), now)).toBe(false);
  });

  it("a row with metadata is cached however old it is", () => {
    expect(
      isCachedNftMetadata({ name: "x", tokenUri: null, fetchedAt: new Date(0) }, now),
    ).toBe(true);
    expect(
      isCachedNftMetadata({ name: null, tokenUri: "ipfs://x", fetchedAt: new Date(0) }, now),
    ).toBe(true);
  });

  it("an empty row with no usable fetchedAt is not trusted as cached", () => {
    expect(isCachedNftMetadata({ name: null, tokenUri: null }, now)).toBe(false);
    expect(isCachedNftMetadata(null, now)).toBe(false);
  });

  it("enrichment does not re-ask a fresh empty row, and retries a stale one", async () => {
    const fresh = makeDeps({ getCached: async () => emptyRow(DAY - 1) });
    const freshRes = await enrichNftMetadata(items(1), fresh.deps, { now: () => now });
    expect(freshRes).toMatchObject({ cached: 1, stored: 0 });
    expect(fresh.upserts).toHaveLength(0);

    const stale = makeDeps({ getCached: async () => emptyRow(DAY + 1) });
    const staleRes = await enrichNftMetadata(items(1), stale.deps, { now: () => now });
    expect(staleRes).toMatchObject({ cached: 0, stored: 1 });
    expect(stale.upserts).toEqual(["0"]);
  });

  it("a fetch that learned nothing writes no row and is retried later", async () => {
    const { deps, upserts } = makeDeps({ fetch: async () => null });
    const res = await enrichNftMetadata(items(3), deps, { concurrency: 3 });
    expect(res).toMatchObject({ stored: 0, failed: 0, deferred: 3 });
    expect(upserts).toHaveLength(0);
  });
});

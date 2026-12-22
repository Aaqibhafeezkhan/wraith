/**
 * Tests for the LP-share transfer indexer.
 *
 * Covers the two event dialects (explicit deposit/withdraw and bare SEP-41
 * mint/burn of the pool's own share token), share extraction from both bare
 * i128 and map-wrapped values, the pure decoder, batch filtering, and the
 * idempotent insert path. No network is used; the Prisma client is mocked for
 * the persistence test, mirroring the tombstones test style.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { xdr, Address, nativeToScVal, StrKey } from "@stellar/stellar-sdk";

// Mock the Prisma client before importing the module so `upsertLpShareTransfers`
// exercises fake `createMany` / `findMany` calls across `lpShareTransfer` and
// `knownLpPool`.
const createMany = jest.fn<
  (args: { data: unknown[]; skipDuplicates: boolean }) => Promise<{ count: number }>
>();
const lpFindMany = jest.fn<
  (args: unknown) => Promise<Array<{ poolId: string }>>
>();
const knownPoolCreateMany = jest.fn<
  (args: { data: Array<{ network: string; poolId: string }>; skipDuplicates: boolean }) => Promise<{ count: number }>
>();
const knownPoolFindMany = jest.fn<
  (args: unknown) => Promise<Array<{ poolId: string }>>
>();
jest.mock("../db", () => ({
  prisma: {
    lpShareTransfer: { createMany, findMany: lpFindMany },
    knownLpPool: { createMany: knownPoolCreateMany, findMany: knownPoolFindMany },
  },
}));

import {
  isLpShareEvent,
  extractShares,
  parseLpShareEvent,
  parseLpShareEvents,
  upsertLpShareTransfers,
  loadKnownLpPools,
  resolveLpPoolIds,
  type LpShareTransferRecord,
} from "../indexer/lp-shares";
import type { RawEvent } from "../rpc";

// ─── Fixtures ───────────────────────────────────────────────────────────────
const ALICE = "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN";
const BOB = "GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O";
const POOL = "CBC42KFZO33TYVFDOUXFRWXYYXHFGH7W5GM4IJQSXKGFINKL2XPP4XTE";
// A second valid contract address to stand in for a pool's admin in mint events.
const POOL_ADMIN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/**
 * Contracts already established as pools. The bare SEP-41 mint/burn dialect is
 * only honoured for these — see the dialect note in lp-shares.ts.
 */
const KNOWN_POOLS = new Set([POOL]);

const COMMON: Omit<RawEvent, "topic" | "value"> = {
  id: "0000000000000000001-00001",
  type: "contract",
  ledger: 100,
  ledgerClosedAt: "2024-01-01T00:00:00Z",
  contractId: POOL,
  txHash: "abc123txhash",
};

/** Explicit AMM deposit: topics=[Symbol("deposit"), Address(provider)], value=i128(shares). */
function makeDepositEvent(shares: bigint = 1_000n, id = COMMON.id): RawEvent {
  return {
    ...COMMON,
    id,
    topic: [nativeToScVal("deposit", { type: "symbol" }), Address.fromString(ALICE).toScVal()],
    value: nativeToScVal(shares, { type: "i128" }),
  };
}

/** Explicit AMM withdraw: topics=[Symbol("withdraw"), Address(provider)], value=i128(shares). */
function makeWithdrawEvent(shares: bigint = 500n, id = "0000000000000000001-00002"): RawEvent {
  return {
    ...COMMON,
    id,
    topic: [nativeToScVal("withdraw", { type: "symbol" }), Address.fromString(BOB).toScVal()],
    value: nativeToScVal(shares, { type: "i128" }),
  };
}

/** SEP-41 share mint: topics=[Symbol("mint"), Address(admin), Address(to)], value=i128. */
function makeShareMintEvent(shares: bigint = 750n, id = "0000000000000000001-00003"): RawEvent {
  return {
    ...COMMON,
    id,
    topic: [
      nativeToScVal("mint", { type: "symbol" }),
      Address.fromString(POOL_ADMIN).toScVal(),
      Address.fromString(ALICE).toScVal(),
    ],
    value: nativeToScVal(shares, { type: "i128" }),
  };
}

/** SEP-41 share burn: topics=[Symbol("burn"), Address(from)], value=i128. */
function makeShareBurnEvent(shares: bigint = 250n, id = "0000000000000000001-00004"): RawEvent {
  return {
    ...COMMON,
    id,
    topic: [nativeToScVal("burn", { type: "symbol" }), Address.fromString(ALICE).toScVal()],
    value: nativeToScVal(shares, { type: "i128" }),
  };
}

/** A non-LP event (plain swap) that must be ignored. */
function makeSwapEvent(): RawEvent {
  return {
    ...COMMON,
    id: "0000000000000000001-00099",
    topic: [nativeToScVal("swap", { type: "symbol" }), Address.fromString(ALICE).toScVal()],
    value: nativeToScVal(1n, { type: "i128" }),
  };
}

beforeEach(() => {
  createMany.mockReset();
  lpFindMany.mockReset().mockResolvedValue([]);
  knownPoolCreateMany.mockReset().mockResolvedValue({ count: 0 });
  knownPoolFindMany.mockReset().mockResolvedValue([]);
  delete process.env.LP_POOL_CONTRACT_IDS;
  delete process.env.LP_POOL_CONTRACT_IDS_TESTNET;
  delete process.env.LP_POOL_CONTRACT_IDS_MAINNET;
});

// ─── extractShares ────────────────────────────────────────────────────────────
describe("extractShares", () => {
  it("reads a bare i128 value", () => {
    expect(extractShares(nativeToScVal(1_234n, { type: "i128" }))).toBe("1234");
  });

  it("returns the absolute value (shares are never negative)", () => {
    expect(extractShares(nativeToScVal(-99n, { type: "i128" }))).toBe("99");
  });

  it("preserves precision for very large amounts", () => {
    const big = 2n ** 100n + 7n;
    expect(extractShares(nativeToScVal(big, { type: "i128" }))).toBe(big.toString());
  });

  it("digs the amount out of a map-wrapped value by share_amount", () => {
    const val = nativeToScVal(
      { share_amount: 4_200n, amount_a: 1n, amount_b: 2n },
      { type: { share_amount: ["symbol", "i128"], amount_a: ["symbol", "i128"], amount_b: ["symbol", "i128"] } }
    );
    expect(extractShares(val)).toBe("4200");
  });

  it("falls back to the `amount` key when no share-specific key exists", () => {
    const val = nativeToScVal({ amount: 88n }, { type: { amount: ["symbol", "i128"] } });
    expect(extractShares(val)).toBe("88");
  });

  it("returns null when no amount can be found", () => {
    expect(extractShares(xdr.ScVal.scvVoid())).toBeNull();
  });
});

// ─── isLpShareEvent ────────────────────────────────────────────────────────────
describe("isLpShareEvent", () => {
  it("accepts an explicit deposit", () => {
    expect(isLpShareEvent(makeDepositEvent())).toBe(true);
  });

  it("accepts an explicit withdraw", () => {
    expect(isLpShareEvent(makeWithdrawEvent())).toBe(true);
  });

  it("accepts a SEP-41 share mint and burn from a contract known to be a pool", () => {
    expect(isLpShareEvent(makeShareMintEvent(), KNOWN_POOLS)).toBe(true);
    expect(isLpShareEvent(makeShareBurnEvent(), KNOWN_POOLS)).toBe(true);
  });

  it("rejects a SEP-41 mint and burn from a contract that is not a known pool", () => {
    // The over-capture this prevents: mint/burn are generic SEP-41 events that
    // every token emits. Accepting them unconditionally writes every USDC mint
    // into LpShareTransfer with poolId = the USDC contract, double-storing it
    // beside its own token-transfer row.
    expect(isLpShareEvent(makeShareMintEvent())).toBe(false);
    expect(isLpShareEvent(makeShareBurnEvent())).toBe(false);
    expect(isLpShareEvent(makeShareMintEvent(), new Set(["COTHERPOOL"]))).toBe(false);
  });

  it("accepts the explicit deposit/withdraw dialect from any contract", () => {
    // These are pool-specific: emitting them is itself the claim to be a pool.
    expect(isLpShareEvent(makeDepositEvent())).toBe(true);
  });

  it("rejects an unrelated event symbol", () => {
    expect(isLpShareEvent(makeSwapEvent())).toBe(false);
  });

  it("rejects an empty topics array", () => {
    expect(isLpShareEvent({ ...COMMON, topic: [], value: xdr.ScVal.scvVoid() })).toBe(false);
  });

  it("rejects a deposit with no decodable share amount", () => {
    const ev: RawEvent = {
      ...COMMON,
      topic: [nativeToScVal("deposit", { type: "symbol" }), Address.fromString(ALICE).toScVal()],
      value: xdr.ScVal.scvVoid(),
    };
    expect(isLpShareEvent(ev)).toBe(false);
  });

  it("rejects a mint with no recipient topic", () => {
    // CAP-67: [mint, to] is a valid current-format mint, so "no recipient"
    // now means no Address topic at all.
    const ev: RawEvent = {
      ...COMMON,
      topic: [nativeToScVal("mint", { type: "symbol" })],
      value: nativeToScVal(1n, { type: "i128" }),
    };
    expect(isLpShareEvent(ev, KNOWN_POOLS)).toBe(false);
  });

  it("accepts current-format share mints [mint, to] and [mint, to, asset] (#365)", () => {
    for (const topic of [
      [nativeToScVal("mint", { type: "symbol" }), Address.fromString(ALICE).toScVal()],
      [
        nativeToScVal("mint", { type: "symbol" }),
        Address.fromString(ALICE).toScVal(),
        nativeToScVal("native", { type: "string" }),
      ],
    ]) {
      const ev: RawEvent = { ...COMMON, topic, value: nativeToScVal(750n, { type: "i128" }) };
      const r = parseLpShareEvent(ev, KNOWN_POOLS);
      expect(r?.action).toBe("deposit");
      expect(r?.toAddress).toBe(ALICE);
      expect(r?.shares).toBe("750");
    }
  });
});

// ─── parseLpShareEvent ─────────────────────────────────────────────────────────
describe("parseLpShareEvent", () => {
  it("decodes a deposit as shares minted to the provider, tagged with the pool", () => {
    const r = parseLpShareEvent(makeDepositEvent(1_000n));
    expect(r).not.toBeNull();
    expect(r?.poolId).toBe(POOL);
    expect(r?.action).toBe("deposit");
    expect(r?.fromAddress).toBeNull();
    expect(r?.toAddress).toBe(ALICE);
    expect(r?.shares).toBe("1000");
    expect(r?.ledger).toBe(100);
    expect(r?.txHash).toBe("abc123txhash");
    expect(r?.eventId).toBe(COMMON.id);
    expect(r?.ledgerClosedAt).toBeInstanceOf(Date);
  });

  it("decodes a withdraw as shares burned from the provider", () => {
    const r = parseLpShareEvent(makeWithdrawEvent(500n));
    expect(r?.action).toBe("withdraw");
    expect(r?.fromAddress).toBe(BOB);
    expect(r?.toAddress).toBeNull();
    expect(r?.shares).toBe("500");
    expect(r?.poolId).toBe(POOL);
  });

  it("decodes a SEP-41 share mint to the recipient (topics[2]), not the admin", () => {
    const r = parseLpShareEvent(makeShareMintEvent(750n), KNOWN_POOLS);
    expect(r?.action).toBe("deposit");
    expect(r?.toAddress).toBe(ALICE);
    expect(r?.fromAddress).toBeNull();
    expect(r?.shares).toBe("750");
  });

  it("decodes a SEP-41 share burn from the holder (topics[1])", () => {
    const r = parseLpShareEvent(makeShareBurnEvent(250n), KNOWN_POOLS);
    expect(r?.action).toBe("withdraw");
    expect(r?.fromAddress).toBe(ALICE);
    expect(r?.toAddress).toBeNull();
    expect(r?.shares).toBe("250");
  });

  it("returns null for an unrelated event", () => {
    expect(parseLpShareEvent(makeSwapEvent())).toBeNull();
  });

  it("never throws on a malformed event", () => {
    const ev: RawEvent = {
      ...COMMON,
      topic: [nativeToScVal("deposit", { type: "symbol" }), xdr.ScVal.scvVoid()],
      value: nativeToScVal(1n, { type: "i128" }),
    };
    expect(parseLpShareEvent(ev)).toBeNull();
  });
});

// ─── parseLpShareEvents ────────────────────────────────────────────────────────
describe("parseLpShareEvents", () => {
  it("extracts only LP events from a mixed batch", () => {
    const batch: RawEvent[] = [
      makeDepositEvent(10n, "id-001"),
      makeSwapEvent(),
      makeWithdrawEvent(20n, "id-002"),
    ];
    const records = parseLpShareEvents(batch);
    expect(records).toHaveLength(2);
    expect(records[0].action).toBe("deposit");
    expect(records[1].action).toBe("withdraw");
  });

  it("returns an empty array when there are no LP events", () => {
    expect(parseLpShareEvents([makeSwapEvent()])).toHaveLength(0);
  });

  it("returns an empty array for an empty batch", () => {
    expect(parseLpShareEvents([])).toHaveLength(0);
  });
});

// ─── upsertLpShareTransfers ────────────────────────────────────────────────────
describe("upsertLpShareTransfers", () => {
  it("bulk-inserts idempotently, skipping duplicates", async () => {
    createMany.mockResolvedValue({ count: 2 });
    const records = parseLpShareEvents([makeDepositEvent(1n, "a"), makeWithdrawEvent(2n, "b")]);

    const inserted = await upsertLpShareTransfers(records);

    expect(inserted).toBe(2);
    expect(createMany).toHaveBeenCalledWith({
      data: records.map((r) => ({ ...r, network: "testnet" })),
      skipDuplicates: true,
    });
  });

  it("skips the DB entirely for an empty batch", async () => {
    const inserted = await upsertLpShareTransfers([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });

  it("returns the count reported by the database", async () => {
    createMany.mockResolvedValue({ count: 1 });
    const records: LpShareTransferRecord[] = parseLpShareEvents([makeDepositEvent(5n, "dup")]);
    expect(await upsertLpShareTransfers(records)).toBe(1);
  });
});

describe("pool-signal gating (#136)", () => {
  it("does not record a plain token mint as a liquidity-pool deposit", () => {
    // The whole point of the table is to surface LP shares specifically. A
    // stablecoin mint recorded here is not merely noise — it is a row claiming
    // a liquidity position that does not exist.
    expect(parseLpShareEvents([makeShareMintEvent()])).toEqual([]);
  });

  it("accepts a pool's bare mint once the same batch shows it is a pool", () => {
    // A pool's first-ever deposit and the share mint it emits alongside can
    // land in either order within one batch, so the batch is scanned for the
    // explicit dialect before anything is decoded.
    const records = parseLpShareEvents([makeShareMintEvent(5n, "evt-mint"), makeDepositEvent(5n, "evt-dep")]);

    expect(records).toHaveLength(2);
    expect(records.every((r) => r.poolId === POOL)).toBe(true);
  });

  it("keeps honouring a pool carried over from a previous batch", () => {
    const records = parseLpShareEvents([makeShareMintEvent(9n)], KNOWN_POOLS);

    expect(records).toHaveLength(1);
    expect(records[0].action).toBe("deposit");
  });

  it("stamps inserted rows with the network they were seen on", async () => {
    createMany.mockResolvedValue({ count: 1 });
    const [record] = parseLpShareEvents([makeDepositEvent()]);

    await upsertLpShareTransfers([record], "mainnet");

    const [args] = createMany.mock.calls[0] as [{ data: Array<{ network: string }> }];
    expect(args.data[0].network).toBe("mainnet");
    expect(knownPoolCreateMany).toHaveBeenCalledWith({
      data: [{ network: "mainnet", poolId: POOL }],
      skipDuplicates: true,
    });
  });

  it("remembers a pool across a retention prune and restart via KnownLpPool (#443)", async () => {
    const knownByNetwork = new Map<string, Set<string>>();
    const transferRows: Array<{ network: string; poolId: string }> = [];

    createMany.mockImplementation(async ({ data }) => {
      for (const row of data as Array<{ network: string; poolId: string }>) {
        transferRows.push({ network: row.network, poolId: row.poolId });
      }
      return { count: data.length };
    });
    knownPoolCreateMany.mockImplementation(async ({ data }) => {
      for (const row of data) {
        const set = knownByNetwork.get(row.network) ?? new Set<string>();
        set.add(row.poolId);
        knownByNetwork.set(row.network, set);
      }
      return { count: data.length };
    });
    knownPoolFindMany.mockImplementation(async (args) => {
      const net = (args as { where: { network: string } }).where.network;
      return [...(knownByNetwork.get(net) ?? [])].map((poolId) => ({ poolId }));
    });
    lpFindMany.mockImplementation(async (args) => {
      const net = (args as { where: { network: string } }).where.network;
      return transferRows.filter((r) => r.network === net).map((r) => ({ poolId: r.poolId }));
    });

    const records = parseLpShareEvents([makeDepositEvent(100n, "old-dep")]);
    await upsertLpShareTransfers(records, "testnet");

    // Simulate pruneOldTransfers deleting every LpShareTransfer older than RETENTION_DAYS.
    transferRows.length = 0;

    // Simulate restart: loadKnownLpPools still returns POOL for testnet (not mainnet).
    const reloadedTestnet = new Set(await loadKnownLpPools("testnet"));
    const reloadedMainnet = new Set(await loadKnownLpPools("mainnet"));
    expect(reloadedTestnet.has(POOL)).toBe(true);
    expect(reloadedMainnet.has(POOL)).toBe(false);

    // After restart, bare share mint/burn events from POOL are still recognised.
    const afterRestart = parseLpShareEvents([makeShareMintEvent(25n, "post-prune-mint")], reloadedTestnet);
    expect(afterRestart).toHaveLength(1);
    expect(afterRestart[0].poolId).toBe(POOL);
  });

  it("backfills legacy LpShareTransfer pools into KnownLpPool when loading", async () => {
    lpFindMany.mockResolvedValue([{ poolId: POOL }]);
    knownPoolFindMany.mockResolvedValue([]);

    const loaded = await loadKnownLpPools("testnet");

    expect(loaded).toEqual([POOL]);
    expect(knownPoolCreateMany).toHaveBeenCalledWith({
      data: [{ network: "testnet", poolId: POOL }],
      skipDuplicates: true,
    });
  });
});

describe("resolveLpPoolIds", () => {
  it("drops a value that is not a contract address, and warns once", () => {
    const good = StrKey.encodeContract(Buffer.alloc(32, 13));
    // A classic account address and a truncated id: both are things a person
    // pastes by mistake, and neither may reach the RPC watch list.
    const account = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    process.env.LP_POOL_CONTRACT_IDS_TESTNET = `${good}, ${account} ,CBADPOOL`;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      expect(resolveLpPoolIds("testnet")).toEqual([good]);
      expect(resolveLpPoolIds("testnet")).toEqual([good]);
      // Two bad values, each reported once across both calls.
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("prefers the per-network variable and falls through when it is empty", () => {
    const sharedPool = StrKey.encodeContract(Buffer.alloc(32, 11));
    const mainnetPool = StrKey.encodeContract(Buffer.alloc(32, 12));
    process.env.LP_POOL_CONTRACT_IDS = sharedPool;
    process.env.LP_POOL_CONTRACT_IDS_TESTNET = "";
    process.env.LP_POOL_CONTRACT_IDS_MAINNET = mainnetPool;

    expect(resolveLpPoolIds("testnet")).toEqual([sharedPool]);
    expect(resolveLpPoolIds("mainnet")).toEqual([mainnetPool]);
  });
});

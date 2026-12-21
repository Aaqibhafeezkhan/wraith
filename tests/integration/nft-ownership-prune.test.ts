/**
 * NFT ownership survives the prune (#441).
 *
 * The prune used to delete every NftTransfer older than RETENTION_DAYS. A token
 * minted once and never moved has exactly one row, so after 30 days it answered
 * "never seen". The prune now keeps the newest row of each token and deletes
 * the rest.
 *
 * This runs the REAL prune statement against Postgres, because the keep-the-
 * newest rule is SQL and a stub cannot tell whether the SQL is right. Every
 * "survives" assertion below fails against the old `deleteMany`, and every
 * "is deleted" assertion fails against a prune that keeps all NFT rows.
 *
 * Requires live Postgres (CI `docker-compose.test.yml`, `wraith_test:55432`).
 * Skipped without DATABASE_URL so unit runs stay green.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import { prisma, pruneOldTransfers, getNftOwnership } from "../../src/db";

const HAS_DB = !!process.env.DATABASE_URL;
process.env.DATABASE_URL ??= "postgresql://wraith:wraith@localhost:55432/wraith_test";
process.env.DIRECT_DATABASE_URL ??= "postgresql://wraith:wraith@localhost:55432/wraith_test";

const describeDb = HAS_DB ? describe : describe.skip;

// Valid, unowned values. A contract id of this suite's own, so the cleanup below
// can never touch another suite's rows.
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 41));
const ALICE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const BOB = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const CAROL = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600 * 1000);
const eventId = (ledger: number, index: number) =>
  `${String(ledger).padStart(19, "0")}-${String(index).padStart(10, "0")}`;

type Row = {
  network: "testnet" | "mainnet";
  tokenId: string;
  from: string | null;
  to: string | null;
  ledger: number;
  index: number;
  age: number;
};

function toData(r: Row) {
  return {
    network: r.network,
    contractId: CONTRACT,
    tokenId: r.tokenId,
    fromAddress: r.from,
    toAddress: r.to,
    ledger: r.ledger,
    ledgerClosedAt: daysAgo(r.age),
    txHash: `tx-${r.network}-${r.tokenId}-${r.ledger}-${r.index}`,
    eventId: eventId(r.ledger, r.index),
  };
}

const rowsOf = (network: "testnet" | "mainnet", tokenId: string) =>
  prisma.nftTransfer.findMany({ where: { network, contractId: CONTRACT, tokenId }, orderBy: { ledger: "asc" } });

describeDb("NFT ownership across the prune (#441)", () => {
  beforeAll(async () => {
    await prisma.nftTransfer.deleteMany({ where: { contractId: CONTRACT } });

    const seed: Row[] = [
      // "1": minted 60 days ago and never moved. The case that vanished.
      { network: "testnet", tokenId: "1", from: null, to: ALICE, ledger: 100, index: 1, age: 60 },

      // "2": moved twice, 40 and 10 days ago. Fine before, must stay fine.
      { network: "testnet", tokenId: "2", from: null, to: ALICE, ledger: 110, index: 1, age: 60 },
      { network: "testnet", tokenId: "2", from: ALICE, to: BOB, ledger: 111, index: 1, age: 40 },
      { network: "testnet", tokenId: "2", from: BOB, to: CAROL, ledger: 112, index: 1, age: 10 },

      // "3": moved once, 40 days ago. Vanished before.
      { network: "testnet", tokenId: "3", from: null, to: ALICE, ledger: 120, index: 1, age: 60 },
      { network: "testnet", tokenId: "3", from: ALICE, to: BOB, ledger: 121, index: 1, age: 40 },

      // "4": minted, then burned, both old. The burn row must be what survives.
      { network: "testnet", tokenId: "4", from: null, to: ALICE, ledger: 130, index: 1, age: 60 },
      { network: "testnet", tokenId: "4", from: ALICE, to: null, ledger: 131, index: 1, age: 45 },

      // "5": two events in one ledger, both old, inserted burn-first. The later
      // eventId is the burn, and it is the one that must survive.
      { network: "testnet", tokenId: "5", from: ALICE, to: null, ledger: 140, index: 2, age: 50 },
      { network: "testnet", tokenId: "5", from: null, to: ALICE, ledger: 140, index: 1, age: 50 },

      // "6": the same contract and token id on both chains. Testnet's row is old
      // and is testnet's newest; mainnet has a newer row. An unscoped prune would
      // see mainnet's newer row and delete testnet's only row.
      { network: "testnet", tokenId: "6", from: null, to: ALICE, ledger: 150, index: 1, age: 60 },
      { network: "mainnet", tokenId: "6", from: null, to: ALICE, ledger: 150, index: 1, age: 60 },
      { network: "mainnet", tokenId: "6", from: ALICE, to: BOB, ledger: 900, index: 1, age: 5 },

      // "7": mainnet only, old, never moved. A testnet prune must not touch it.
      { network: "mainnet", tokenId: "7", from: null, to: BOB, ledger: 160, index: 1, age: 60 },
      { network: "mainnet", tokenId: "7", from: BOB, to: CAROL, ledger: 161, index: 1, age: 55 },
    ];

    await prisma.nftTransfer.createMany({ data: seed.map(toData) });
    await pruneOldTransfers("testnet");
  });

  afterAll(async () => {
    await prisma.nftTransfer.deleteMany({ where: { contractId: CONTRACT } });
  });

  it("a token minted once and older than the retention window still has its owner", async () => {
    expect(await getNftOwnership(CONTRACT, "1", "testnet")).toEqual({ status: "owned", owner: ALICE });
    expect(await rowsOf("testnet", "1")).toHaveLength(1);
  });

  it("a token that moved once, long ago, still has its owner", async () => {
    expect(await getNftOwnership(CONTRACT, "3", "testnet")).toEqual({ status: "owned", owner: BOB });
  });

  it("a token that moved twice keeps its owner", async () => {
    expect(await getNftOwnership(CONTRACT, "2", "testnet")).toEqual({ status: "owned", owner: CAROL });
  });

  it("old history is still deleted: only the newest row of each token is kept", async () => {
    expect(await rowsOf("testnet", "3")).toHaveLength(1);
    // "2" had three rows; the two old ones go, the recent one stays.
    const kept = await rowsOf("testnet", "2");
    expect(kept).toHaveLength(1);
    expect(kept[0].toAddress).toBe(CAROL);
  });

  it("a token whose newest event is an old burn is still burned, not unknown", async () => {
    expect(await getNftOwnership(CONTRACT, "4", "testnet")).toEqual({ status: "burned" });
    const kept = await rowsOf("testnet", "4");
    expect(kept).toHaveLength(1);
    expect(kept[0].toAddress).toBeNull();
  });

  it("keeps the later of two events in one ledger, whatever order they were inserted in", async () => {
    expect(await getNftOwnership(CONTRACT, "5", "testnet")).toEqual({ status: "burned" });
    const kept = await rowsOf("testnet", "5");
    expect(kept).toHaveLength(1);
    expect(kept[0].eventId).toBe(eventId(140, 2));
  });

  it("another network's newer row does not make this network's only row deletable", async () => {
    expect(await getNftOwnership(CONTRACT, "6", "testnet")).toEqual({ status: "owned", owner: ALICE });
    expect(await rowsOf("testnet", "6")).toHaveLength(1);
  });

  it("pruning testnet changes nothing on mainnet", async () => {
    expect(await rowsOf("mainnet", "6")).toHaveLength(2);
    expect(await rowsOf("mainnet", "7")).toHaveLength(2);
  });

  it("pruning mainnet afterwards trims mainnet history and keeps mainnet ownership", async () => {
    await pruneOldTransfers("mainnet");

    expect(await getNftOwnership(CONTRACT, "7", "mainnet")).toEqual({ status: "owned", owner: CAROL });
    expect(await rowsOf("mainnet", "7")).toHaveLength(1);
    expect(await getNftOwnership(CONTRACT, "6", "mainnet")).toEqual({ status: "owned", owner: BOB });
    expect(await rowsOf("mainnet", "6")).toHaveLength(1);

    // And testnet is still where it was.
    expect(await getNftOwnership(CONTRACT, "1", "testnet")).toEqual({ status: "owned", owner: ALICE });
  });
});

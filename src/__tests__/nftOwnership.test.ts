/**
 * Who holds an NFT (#441).
 *
 * Two quiet failures, both in how a token's owner is read:
 *
 *  1. A burn is stored with `toAddress = null` and the lookup filtered null
 *     receivers out, so it fell back to the row before the burn. A token burned
 *     yesterday still reported whoever held it before.
 *  2. The prune deleted every row older than RETENTION_DAYS, including the only
 *     row of a token that was minted once and never moved. That token then
 *     answered "never seen".
 *
 * These tests run against an in-memory stand-in for `nftTransfer` that applies
 * the same `where` and `orderBy` Prisma would, so the ordering and the burn
 * rule are exercised for real. What a unit test cannot exercise is the prune's
 * SQL: that is proven against Postgres in
 * tests/integration/nft-ownership-prune.test.ts, and here only its shape and
 * network scope are checked.
 */
import { StrKey } from "@stellar/stellar-sdk";

type AnyRecord = Record<string, any>;

/** Matches how Prisma applies a scalar filter: equality, or `{ not: value }`. */
function matches(row: AnyRecord, where: AnyRecord): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (want && typeof want === "object" && "not" in want) return row[key] !== want.not;
    return row[key] === want;
  });
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  return (a as any) < (b as any) ? -1 : 1;
}

/** A recording stand-in for the parts of the Prisma client these tests touch. */
function fakePrisma() {
  const rows: AnyRecord[] = [];
  let nextId = 1;
  const calls: Array<{ model: string; op: string; args: AnyRecord }> = [];
  const raw: Array<{ strings: string[]; values: unknown[] }> = [];

  const inert = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, op: string) => (args: AnyRecord) => {
          calls.push({ model: name, op, args: args ?? {} });
          if (op === "deleteMany" || op === "createMany") return Promise.resolve({ count: 0 });
          if (op === "findMany") return Promise.resolve([]);
          if (op === "count") return Promise.resolve(0);
          return Promise.resolve(null);
        },
      }
    ) as AnyRecord;

  const nftTransfer = {
    createMany: async ({ data, skipDuplicates }: AnyRecord) => {
      calls.push({ model: "nftTransfer", op: "createMany", args: { data, skipDuplicates } });
      let count = 0;
      for (const record of data as AnyRecord[]) {
        const duplicate = rows.some((r) => r.network === record.network && r.eventId === record.eventId);
        if (duplicate && skipDuplicates) continue;
        rows.push({ id: nextId++, ...record });
        count++;
      }
      return { count };
    },
    findFirst: async (args: AnyRecord) => {
      calls.push({ model: "nftTransfer", op: "findFirst", args });
      const found = rows.filter((r) => matches(r, args.where ?? {}));
      const orderBy: AnyRecord[] = args.orderBy ?? [];
      found.sort((a, b) => {
        for (const clause of orderBy) {
          const [key, dir] = Object.entries(clause)[0] as [string, "asc" | "desc"];
          const order = compare(a[key], b[key]);
          if (order !== 0) return dir === "desc" ? -order : order;
        }
        return 0;
      });
      const first = found[0];
      if (!first) return null;
      return args.select ? Object.fromEntries(Object.keys(args.select).map((k) => [k, first[k]])) : first;
    },
    deleteMany: async (args: AnyRecord) => {
      calls.push({ model: "nftTransfer", op: "deleteMany", args });
      return { count: 0 };
    },
  };

  const rawFn = (strings: TemplateStringsArray | string[], ...values: unknown[]) => {
    raw.push({ strings: Array.from(strings as string[]), values });
    return Promise.resolve(0);
  };

  const stub: AnyRecord = {
    nftTransfer,
    tokenTransfer: inert("tokenTransfer"),
    hostFnLog: inert("hostFnLog"),
    lpShareTransfer: inert("lpShareTransfer"),
    $executeRaw: rawFn,
    $queryRaw: rawFn,
  };

  return { stub, rows, calls, raw };
}

const { stub, rows, calls, raw } = fakePrisma();
(globalThis as AnyRecord).prisma = stub;

// Imported after the stub is installed — db.ts binds its client at module load.
import * as db from "../db";

// Valid, unowned values, built the way ingestParity.test.ts builds them.
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const ALICE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const BOB = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const CAROL = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));

/** The Stellar RPC paging-token shape: fixed-width position, then event index. */
function eventId(ledger: number, index: number): string {
  return `${String(ledger).padStart(19, "0")}-${String(index).padStart(10, "0")}`;
}

type Step =
  | { kind: "mint"; to: string }
  | { kind: "transfer"; from: string; to: string }
  | { kind: "burn"; from: string };

function record(step: Step, ledger: number, index: number, tokenId = "9") {
  return {
    contractId: CONTRACT,
    tokenId,
    fromAddress: step.kind === "mint" ? null : step.from,
    toAddress: step.kind === "burn" ? null : step.to,
    ledger,
    ledgerClosedAt: new Date("2026-11-10T00:00:00Z"),
    txHash: `tx-${ledger}-${index}`,
    eventId: eventId(ledger, index),
  };
}

beforeEach(() => {
  rows.length = 0;
  calls.length = 0;
  raw.length = 0;
});

describe("a burned token has no owner", () => {
  it("mint then burn ends with no owner, not the holder from before the burn", async () => {
    await db.upsertNftTransfers(
      [record({ kind: "mint", to: ALICE }, 100, 1), record({ kind: "burn", from: ALICE }, 101, 1)],
      "testnet"
    );

    expect(await db.getNftOwner(CONTRACT, "9", "testnet")).toBeNull();
    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "burned" });
  });

  it("tells a burned token apart from one that was never indexed", async () => {
    await db.upsertNftTransfers(
      [record({ kind: "mint", to: ALICE }, 100, 1), record({ kind: "burn", from: ALICE }, 101, 1)],
      "testnet"
    );

    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "burned" });
    expect(await db.getNftOwnership(CONTRACT, "404", "testnet")).toEqual({ status: "unknown" });
    // The route still answers 404 for both; that is a later change.
    expect(await db.getNftOwner(CONTRACT, "404", "testnet")).toBeNull();
  });

  it("does not filter on toAddress, which is how the burn row used to be thrown away", async () => {
    await db.getNftOwner(CONTRACT, "9", "testnet");
    const where = calls.find((c) => c.model === "nftTransfer" && c.op === "findFirst")!.args.where;
    expect(where).not.toHaveProperty("toAddress");
  });
});

describe("the newest event decides, in event order", () => {
  it("mint then transfer ends with the receiver", async () => {
    await db.upsertNftTransfers(
      [record({ kind: "mint", to: ALICE }, 100, 1), record({ kind: "transfer", from: ALICE, to: BOB }, 101, 1)],
      "testnet"
    );
    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "owned", owner: BOB });
    expect(await db.getNftOwner(CONTRACT, "9", "testnet")).toBe(BOB);
  });

  it("mint, transfer, transfer, burn in one batch ends with no owner", async () => {
    await db.upsertNftTransfers(
      [
        record({ kind: "mint", to: ALICE }, 100, 1),
        record({ kind: "transfer", from: ALICE, to: BOB }, 101, 1),
        record({ kind: "transfer", from: BOB, to: CAROL }, 102, 1),
        record({ kind: "burn", from: CAROL }, 103, 1),
      ],
      "testnet"
    );
    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "burned" });
  });

  it("orders two events in one ledger by eventId, even when they were inserted in reverse", async () => {
    // A backfill can insert the later event first, so `id` is not event order.
    // Same ledger, so only the tie-break decides.
    await db.upsertNftTransfers(
      [
        record({ kind: "burn", from: BOB }, 200, 3),
        record({ kind: "transfer", from: ALICE, to: BOB }, 200, 2),
        record({ kind: "mint", to: ALICE }, 200, 1),
      ],
      "testnet"
    );
    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "burned" });
  });

  it("does not let a burn that came earlier in the ledger win over a later transfer", async () => {
    await db.upsertNftTransfers(
      [
        record({ kind: "transfer", from: ALICE, to: BOB }, 300, 5),
        record({ kind: "burn", from: ALICE }, 300, 4),
        record({ kind: "mint", to: ALICE }, 299, 1),
      ],
      "testnet"
    );
    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "owned", owner: BOB });
  });

  it("orders by ledger first, so an older ledger with a higher event index never wins", async () => {
    await db.upsertNftTransfers(
      [
        record({ kind: "mint", to: ALICE }, 100, 99),
        record({ kind: "transfer", from: ALICE, to: BOB }, 101, 1),
      ],
      "testnet"
    );
    expect(await db.getNftOwner(CONTRACT, "9", "testnet")).toBe(BOB);
  });

  it("asks for ledger then eventId, never the insertion id", async () => {
    await db.getNftOwner(CONTRACT, "9", "testnet");
    const { orderBy } = calls.find((c) => c.model === "nftTransfer" && c.op === "findFirst")!.args;
    expect(orderBy).toEqual([{ ledger: "desc" }, { eventId: "desc" }]);
  });
});

describe("ownership is per network", () => {
  it("does not read the other network's rows", async () => {
    await db.upsertNftTransfers([record({ kind: "mint", to: ALICE }, 100, 1)], "mainnet");
    expect(await db.getNftOwnership(CONTRACT, "9", "testnet")).toEqual({ status: "unknown" });
    expect(await db.getNftOwnership(CONTRACT, "9", "mainnet")).toEqual({ status: "owned", owner: ALICE });
  });
});

describe("the prune keeps ownership without keeping history", () => {
  it("no longer deletes NFT rows by age alone", async () => {
    await db.pruneOldTransfers("testnet");
    expect(calls.some((c) => c.model === "nftTransfer" && c.op === "deleteMany")).toBe(false);
  });

  it("deletes only rows that have a newer row for the same token, on one network", async () => {
    await db.pruneOldTransfers("testnet");
    const statement = raw.find((r) => r.strings.join("?").includes('DELETE FROM wraith."NftTransfer"'));
    expect(statement).toBeDefined();
    // Collapse whitespace so the assertions describe the SQL, not its column alignment.
    const sql = statement!.strings.join("?").replace(/\s+/g, " ");

    // Aged out…
    expect(sql).toContain('t."ledgerClosedAt" <');
    // …and only if a newer row exists for the same token, in the same order the reader uses.
    expect(sql).toContain("EXISTS");
    expect(sql).toContain('newer."contractId" = t."contractId"');
    expect(sql).toContain('newer."tokenId" = t."tokenId"');
    expect(sql).toContain('newer."ledger" > t."ledger"');
    expect(sql).toContain('newer."eventId" > t."eventId"');
    // The subquery is network-scoped too, so the other chain cannot keep a row alive.
    expect(sql).toContain('newer."network" = t."network"');
    // The outer delete is bound to the network that was asked for.
    expect(statement!.values[0]).toBe("testnet");
    expect(statement!.values[1]).toBeInstanceOf(Date);
  });

  it("binds the network it was given, so pruning mainnet names mainnet", async () => {
    await db.pruneOldTransfers("mainnet");
    const statement = raw.find((r) => r.strings.join("?").includes('DELETE FROM wraith."NftTransfer"'))!;
    expect(statement.values[0]).toBe("mainnet");
  });
});

import express from "express";
import request from "supertest";
import { nativeToScVal } from "@stellar/stellar-sdk";

import {
  InvalidAnnouncementCursor,
  announcementEventsFrom,
  decodeAnnouncementCursor,
  encodeAnnouncementCursor,
  queryAnnouncements,
  resolveStealthAnnouncerContractIds,
  STEALTH_ANNOUNCEMENT_VERSION,
} from "../stealth/announcements";
import { createAnnouncementsRouter } from "../routes/announcements";
import { prisma } from "../db";
import type { RawEvent } from "../rpc";

// Made-up, well-formed contract ids.
const ANNOUNCER = "CA7BWBV2L67YVIZWJKLYT3RRCTFCZPN6L5SXYQ4YELWP56E34JFNOEP4";
const SOME_TOKEN = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";

interface Row {
  id: number;
  network: string;
  contractId: string;
  ledger: number;
  ledgerClosedAt: Date;
  txHash: string;
  eventId: string;
  version: number;
  viewTag: number;
  ephemeralPublicKey: string;
  sealedNote: string;
  createdAt: Date;
}

const row = (id: number, ledger: number, viewTag = 7): Row => ({
  id,
  network: "testnet",
  contractId: ANNOUNCER,
  ledger,
  ledgerClosedAt: new Date("2026-01-01T00:00:00Z"),
  txHash: "ab".repeat(32),
  eventId: `evt-${id}`,
  version: 1,
  viewTag,
  ephemeralPublicKey: "cd".repeat(32),
  sealedNote: "00",
  createdAt: new Date(),
});

/** A stand-in for the table that applies the query's own filter, order and limit. */
function fakeTable(rows: Row[]) {
  return jest.spyOn(prisma.stealthAnnouncement, "findMany").mockImplementation(((args: any) => {
    const w = args.where ?? {};
    const matches = (r: Row) =>
      r.network === w.network &&
      (w.ledger?.gte === undefined || r.ledger >= w.ledger.gte) &&
      (w.ledger?.lte === undefined || r.ledger <= w.ledger.lte) &&
      (w.viewTag === undefined || r.viewTag === w.viewTag) &&
      // The old cursor: a bare id.
      (w.id?.gt === undefined || r.id > w.id.gt) &&
      (!w.OR ||
        w.OR.some((c: any) =>
          c.id !== undefined ? r.ledger === c.ledger && r.id > c.id.gt : r.ledger > c.ledger.gt,
        ));
    const sorted = rows.filter(matches).sort((a, b) => a.ledger - b.ledger || a.id - b.id);
    return Promise.resolve(sorted.slice(0, args.take)) as any;
  }) as any);
}

async function scanAll(limit: number): Promise<number[]> {
  const seen: number[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const res = await queryAnnouncements({ network: "testnet", fromLedger: 0, limit, cursor });
    seen.push(...res.announcements.map((a) => a.id as number));
    if (!res.hasMore) return seen;
    cursor = res.nextCursor ?? undefined;
  }
  throw new Error("the scan did not end");
}

describe("paging through announcements", () => {
  afterEach(() => jest.restoreAllMocks());

  // Row ids are the order rows were STORED in. A backfill or a retried chunk
  // stores an old ledger late, so ledger order and id order disagree.
  const OUT_OF_ORDER = [row(1, 100), row(2, 300), row(3, 200), row(4, 100), row(5, 400), row(6, 150)];

  it("returns every announcement exactly once when rows were stored out of ledger order", async () => {
    fakeTable(OUT_OF_ORDER);
    const seen = await scanAll(2);
    // Ordered by (ledger, id): 100/1, 100/4, 150/6, 200/3, 300/2, 400/5.
    expect(seen).toEqual([1, 4, 6, 3, 2, 5]);
    expect([...seen].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("a cursor of the id alone would have skipped rows: the reason the cursor is (ledger, id)", () => {
    // Page one of two ends at (ledger 100, id 4). "id > 4" then leaves only
    // ids 5 and 6: the rows at ledgers 200 and 300 (ids 3 and 2) are never
    // returned.
    const afterIdOnly = OUT_OF_ORDER.filter((r) => r.id > 4).map((r) => r.id);
    expect(afterIdOnly).toEqual([5, 6]);
    expect(afterIdOnly).not.toContain(3);
    expect(afterIdOnly).not.toContain(2);
  });

  it("pages correctly through several rows in the same ledger", async () => {
    fakeTable([row(1, 100), row(2, 100), row(3, 100), row(4, 100), row(5, 101)]);
    expect(await scanAll(2)).toEqual([1, 2, 3, 4, 5]);
  });

  it("keeps the view-tag filter across pages", async () => {
    fakeTable([row(1, 100, 7), row(2, 100, 9), row(3, 200, 7), row(4, 300, 7)]);
    const first = await queryAnnouncements({ network: "testnet", fromLedger: 0, viewTag: 7, limit: 2 });
    const second = await queryAnnouncements({ network: "testnet", fromLedger: 0, viewTag: 7, limit: 2, cursor: first.nextCursor! });
    expect(first.announcements.map((a) => a.id)).toEqual([1, 3]);
    expect(second.announcements.map((a) => a.id)).toEqual([4]);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  it("the cursor carries the ledger and the id of the last row", async () => {
    fakeTable(OUT_OF_ORDER);
    const first = await queryAnnouncements({ network: "testnet", fromLedger: 0, limit: 2 });
    expect(decodeAnnouncementCursor(first.nextCursor!)).toEqual({ ledger: 100, id: 4 });
  });
});

describe("the cursor", () => {
  it("round-trips", () => {
    expect(decodeAnnouncementCursor(encodeAnnouncementCursor({ ledger: 5_984_094, id: 12 }))).toEqual({ ledger: 5_984_094, id: 12 });
  });

  it.each([
    ["nonsense", "!!!"],
    ["an empty string", ""],
    ["the old id-only cursor", Buffer.from(JSON.stringify({ id: 4 })).toString("base64url")],
    ["a negative ledger", Buffer.from(JSON.stringify({ ledger: -1, id: 4 })).toString("base64url")],
    ["a fractional id", Buffer.from(JSON.stringify({ ledger: 1, id: 1.5 })).toString("base64url")],
    ["strings for numbers", Buffer.from(JSON.stringify({ ledger: "1", id: "2" })).toString("base64url")],
    ["null", Buffer.from("null").toString("base64url")],
  ])("refuses %s", (_label, value) => {
    expect(decodeAnnouncementCursor(value)).toBeNull();
  });

  it("a bad cursor is an error, never a silent first page", async () => {
    const find = jest.spyOn(prisma.stealthAnnouncement, "findMany");
    await expect(queryAnnouncements({ network: "testnet", fromLedger: 0, cursor: "!!!" })).rejects.toBeInstanceOf(InvalidAnnouncementCursor);
    expect(find).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it("the route answers 400 with a code for a bad cursor", async () => {
    const app = express();
    app.use("/stealth/announcements", createAnnouncementsRouter());
    const res = await request(app).get("/stealth/announcements?fromLedger=100&cursor=not-a-cursor");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_cursor");
    expect(typeof res.body.error).toBe("string");
  });
});

describe("who may write an announcement", () => {
  const event = (contractId: string, id: string): RawEvent =>
    ({
      id,
      type: "contract",
      ledger: 100,
      ledgerClosedAt: "2026-01-01T00:00:00.000Z",
      contractId,
      txHash: "ab".repeat(32),
      topic: [nativeToScVal("announce", { type: "symbol" }), nativeToScVal(new Uint8Array([42]), { type: "bytes" })],
      value: nativeToScVal([STEALTH_ANNOUNCEMENT_VERSION, new Uint8Array(32), new Uint8Array([1])]),
    }) as RawEvent;

  it("accepts an announcement only from a configured announcer contract", () => {
    const events = [event(ANNOUNCER, "a"), event(SOME_TOKEN, "b")];
    expect(announcementEventsFrom(events, [ANNOUNCER]).map((e) => e.id)).toEqual(["a"]);
  });

  it("accepts nothing when no announcer is configured, whatever the events look like", () => {
    expect(announcementEventsFrom([event(ANNOUNCER, "a"), event(SOME_TOKEN, "b")], [])).toEqual([]);
  });

  it("still requires the announcement shape from an announcer", () => {
    const notAnAnnouncement = { ...event(ANNOUNCER, "c"), topic: [nativeToScVal("transfer", { type: "symbol" })] } as RawEvent;
    expect(announcementEventsFrom([notAnAnnouncement], [ANNOUNCER])).toEqual([]);
  });

  it("reads the announcer list per network, and it is empty unless set", () => {
    const saved = { ...process.env };
    delete process.env.STEALTH_ANNOUNCER_CONTRACT_IDS;
    delete process.env.STEALTH_ANNOUNCER_CONTRACT_IDS_TESTNET;
    delete process.env.STEALTH_ANNOUNCER_CONTRACT_IDS_MAINNET;
    expect(resolveStealthAnnouncerContractIds("testnet")).toEqual([]);
    process.env.STEALTH_ANNOUNCER_CONTRACT_IDS_TESTNET = ` ${ANNOUNCER} , `;
    expect(resolveStealthAnnouncerContractIds("testnet")).toEqual([ANNOUNCER]);
    expect(resolveStealthAnnouncerContractIds("mainnet")).toEqual([]);
    process.env = saved;
  });
});

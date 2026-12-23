import request from "supertest";

// ── Module mocks must be declared before any imports that use them ──────────
jest.mock("../../db", () => ({
  queryTransfers: jest.fn(),
  queryAllTransfers: jest.fn(),
  queryByTxHash: jest.fn(),
  querySummary: jest.fn(),
  getLastIndexedLedger: jest.fn(),
  toDisplayAmount: jest.fn((amount: string) => amount),
  prisma: {
    $queryRaw: jest.fn(),
    tokenMetadata: { findMany: jest.fn() },
    tokenTransfer: { findMany: jest.fn() },
  },
}));

jest.mock("../../rpc", () => ({ getLatestLedger: jest.fn() }));

jest.mock("../../indexer", () => ({
  getAllIndexerStats: jest.fn().mockReturnValue({}),
  runningNetworks: jest.fn().mockReturnValue([]),
  getIndexerStats: jest
    .fn()
    .mockReturnValue({ startedAt: "2024-01-01T00:00:00.000Z", uptimeSeconds: 0, totalIndexed: 0 }),
}));

import { createApp } from "../../api";
import { prisma } from "../../db";

const mockFindMany = prisma.tokenTransfer.findMany as jest.MockedFunction<
  typeof prisma.tokenTransfer.findMany
>;

const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
// A second real contract address, to tell `token` and `contractId` apart.
const OTHER_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** The `where` of every database query a request made. */
function wheres(): Array<Record<string, unknown>> {
  return mockFindMany.mock.calls.map(
    (call) => (call[0] as { where: Record<string, unknown> }).where,
  );
}

function row(id: number) {
  return {
    id,
    contractId: CONTRACT,
    eventType: "transfer",
    fromAddress: ALICE,
    toAddress: ALICE,
    amount: "100",
    ledger: 1000 + id,
    ledgerClosedAt: new Date("2026-01-01T00:00:00Z"),
    txHash: `hash${id}`,
    eventId: `event${id}`,
    isSac: false,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };
}

/**
 * Serve `total` rows, honouring `skip`/`take` the way Prisma does.
 *
 * The cap probe is a `skip: max, take: 1` query against the same filter, so a
 * mock that ignores `skip` would answer "truncated" for every request and the
 * tests would pass for the wrong reason.
 */
function seed(total: number) {
  mockFindMany.mockImplementation((async (args: {
    skip?: number;
    take?: number;
    cursor?: { id: number };
  }) => {
    const all = Array.from({ length: total }, (_, i) => row(i + 1));
    const after = args.cursor ? all.findIndex((r) => r.id === args.cursor!.id) + 1 : 0;
    const from = after + (args.skip ?? 0);
    return all.slice(from, from + (args.take ?? all.length));
  }) as never);
}

beforeEach(() => {
  jest.clearAllMocks();
});

/**
 * Bounding and validating the exports (#185).
 *
 * The cap is the point of the feature, but the header that announces it is
 * where the danger was: setting a response header after the CSV body has begun
 * throws ERR_HTTP_HEADERS_SENT, which skips `csvStream.end()` and leaves the
 * client holding a response that never terminates — and it only happens on the
 * truncation path, the one case the signalling exists for.
 */
describe("GET /transfers.csv", () => {
  it("rejects a non-numeric fromLedger with 400, not 500", async () => {
    const res = await request(createApp()).get("/transfers.csv?fromLedger=abc");

    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    // Nothing was queried: validation happens before the database is touched.
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("rejects an unparseable date with 400", async () => {
    const res = await request(createApp()).get("/transfers.csv?fromDate=not-a-date");
    expect(res.status).toBe(400);
  });

  it("rejects an invalid address with 400", async () => {
    const res = await request(createApp()).get("/transfers.csv?address=invalid-address");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid Stellar address");
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("rejects an invalid address with 400 on /transfers.parquet", async () => {
    const res = await request(createApp()).get("/transfers.parquet?address=invalid-address");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid Stellar address");
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("rejects maxRows above the absolute ceiling", async () => {
    const res = await request(createApp()).get("/transfers.csv?maxRows=999999999");
    expect(res.status).toBe(400);
  });

  it("stops at the cap and says so, in headers that arrive before the body", async () => {
    seed(10);

    const res = await request(createApp()).get("/transfers.csv?maxRows=4");

    expect(res.status).toBe(200);
    expect(res.headers["x-truncated"]).toBe("true");
    expect(res.headers["x-row-limit"]).toBe("4");

    // The response terminated — the failure mode here was a body that never ends.
    const dataLines = res.text.trim().split("\n").slice(1);
    expect(dataLines).toHaveLength(4);
  });

  it("does not claim truncation when the rows end exactly at the cap", async () => {
    seed(4);

    const res = await request(createApp()).get("/transfers.csv?maxRows=4");

    expect(res.status).toBe(200);
    expect(res.headers["x-truncated"]).toBeUndefined();
    expect(res.text.trim().split("\n").slice(1)).toHaveLength(4);
  });

  it("returns everything, unflagged, when the result is under the cap", async () => {
    seed(3);

    const res = await request(createApp()).get("/transfers.csv?maxRows=10");

    expect(res.headers["x-truncated"]).toBeUndefined();
    expect(res.text.trim().split("\n").slice(1)).toHaveLength(3);
  });

  it("returns an empty export rather than failing when nothing matches", async () => {
    seed(0);

    const res = await request(createApp()).get("/transfers.csv");

    expect(res.status).toBe(200);
    expect(res.headers["x-truncated"]).toBeUndefined();
  });
});

/**
 * The filters both export routes share (#599).
 *
 * `token` was documented and missing from the schema, so it was dropped and
 * the file held every token. `eventType` took any text, so a typing mistake
 * gave an empty file with a 200.
 */
describe.each(["/transfers.csv", "/transfers.parquet"])("filters on GET %s", (route) => {
  it("passes ?token= to the database as contractId", async () => {
    seed(2);

    const res = await request(createApp()).get(`${route}?token=${CONTRACT}`);

    expect(res.status).toBe(200);
    // Every query of the request: the cap probe and the row batches.
    expect(wheres().length).toBeGreaterThan(0);
    for (const where of wheres()) expect(where.contractId).toBe(CONTRACT);
  });

  it("lets token win when contractId is sent too", async () => {
    seed(1);

    const res = await request(createApp()).get(
      `${route}?contractId=${OTHER_CONTRACT}&token=${CONTRACT}`,
    );

    expect(res.status).toBe(200);
    expect(wheres().length).toBeGreaterThan(0);
    for (const where of wheres()) expect(where.contractId).toBe(CONTRACT);
  });

  it("still filters by contractId alone", async () => {
    seed(1);

    await request(createApp()).get(`${route}?contractId=${OTHER_CONTRACT}`);

    expect(wheres().length).toBeGreaterThan(0);
    for (const where of wheres()) expect(where.contractId).toBe(OTHER_CONTRACT);
  });

  it("puts no contract filter in the query when neither is sent", async () => {
    seed(1);

    await request(createApp()).get(route);

    expect(wheres().length).toBeGreaterThan(0);
    for (const where of wheres()) expect(where).not.toHaveProperty("contractId");
  });

  it.each([
    ["an account address", ALICE],
    ["a wrong checksum", CONTRACT.slice(0, -1) + "A"],
    ["a short value", "CABC"],
    ["text", "usdc"],
  ])("answers 400 for a token that is %s, and runs no query", async (_name, token) => {
    const res = await request(createApp()).get(`${route}?token=${token}`);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toContain("Invalid token address");
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("answers 400 for an unknown eventType, lists the valid ones, and runs no query", async () => {
    const res = await request(createApp()).get(`${route}?eventType=mnt`);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toBe(
      'Invalid eventType: "mnt". Valid values: transfer, mint, burn, clawback.',
    );
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("answers 400 when one value of a list is unknown", async () => {
    const res = await request(createApp()).get(`${route}?eventType=transfer,mnt`);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('"mnt"');
    expect(res.body.error).not.toContain('"transfer"');
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("keeps the comma-separated eventType working", async () => {
    seed(1);

    const res = await request(createApp()).get(`${route}?eventType=transfer,mint`);

    expect(res.status).toBe(200);
    expect(wheres().length).toBeGreaterThan(0);
    for (const where of wheres()) expect(where.eventType).toEqual({ in: ["transfer", "mint"] });
  });

  it("reads spaces and empty entries in the list as before", async () => {
    seed(1);

    const res = await request(createApp()).get(`${route}?eventType=${encodeURIComponent(" burn , ,clawback,")}`);

    expect(res.status).toBe(200);
    for (const where of wheres()) expect(where.eventType).toEqual({ in: ["burn", "clawback"] });
  });

  it("puts no eventType filter in the query for an empty value", async () => {
    seed(1);

    const res = await request(createApp()).get(`${route}?eventType=`);

    expect(res.status).toBe(200);
    expect(wheres().length).toBeGreaterThan(0);
    for (const where of wheres()) expect(where).not.toHaveProperty("eventType");
  });
});

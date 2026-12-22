/**
 * JSON:API content negotiation through the real handlers (#397).
 *
 * The stub-route suites (`jsonapi.test.ts`, `jsonapiEnvelope.test.ts`) feed
 * the middleware bodies shaped by hand, which is how these four defects
 * survived: the summary handler stringifies its window before the middleware
 * sees it, the account summary answers with an `assets` array, the balance
 * handler answers with a `balances` array, and the coded errors the API
 * actually sends carry a `code` the envelope dropped. So these go through
 * `createApp()` with only the DB layer mocked, and each case also pins the
 * plain-JSON body byte for byte — content negotiation must not move it.
 */
import request from "supertest";
import { createApp } from "../api";
import { transformToJsonApi } from "../middleware/jsonapi";

// Explicit, like routes/transfers.test.ts: spreading the real module would
// construct a PrismaClient at import time. `toDisplayAmount` is the real one
// — the popular-assets handler imports it from `../db`.
jest.mock("../db", () => ({
  getAccountSummary: jest.fn(),
  queryBalances: jest.fn(),
  queryPopularAssets: jest.fn(),
  querySummary: jest.fn(),
  queryTransfers: jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryAllTransfers: jest.fn(),
  queryByTxHash: jest.fn().mockResolvedValue([]),
  queryNftTransfers: jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  getNftOwner: jest.fn().mockResolvedValue(null),
  getNftMetadata: jest.fn().mockResolvedValue(null),
  getLastIndexedLedger: jest.fn().mockResolvedValue(1000),
  toDisplayAmount: jest.requireActual("../amount").toDisplayAmount,
  prisma: {
    $queryRaw: jest.fn().mockResolvedValue([{ "?column?": 1 }]),
    tokenMetadata: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn().mockResolvedValue(1002),
  validateNetworkConfig: jest.fn(),
}));

jest.mock("../indexer", () => ({
  getAllIndexerStats: jest.fn().mockReturnValue({}),
  runningNetworks: jest.fn().mockReturnValue([]),
  getIndexerStats: jest
    .fn()
    .mockReturnValue({ startedAt: "2024-01-01T00:00:00Z", uptimeSeconds: 0, totalIndexed: 0 }),
  isIndexerStopped: jest.fn().mockReturnValue(false),
}));

const {
  getAccountSummary,
  queryAllTransfers,
  queryBalances,
  queryPopularAssets,
  querySummary,
} = require("../db");
const { _resetTokenCache } = require("../tokenCache");

const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const JSONAPI = "application/vnd.api+json";

describe("JSON:API through the real handlers (#397)", () => {
  const app = createApp();

  beforeEach(() => {
    _resetTokenCache();
  });

  it("answers a windowed summary instead of 500ing on the stringified window", async () => {
    querySummary.mockResolvedValue([
      { contractId: CONTRACT, totalReceived: "10000000", totalSent: "5000000", txCount: 2n },
    ]);
    const path = `/summary/${ALICE}?fromDate=2025-01-01T00:00:00Z&toDate=2025-01-31T23:59:59Z`;
    const window = { fromDate: "2025-01-01T00:00:00.000Z", toDate: "2025-01-31T23:59:59.000Z" };
    const token = {
      contractId: CONTRACT,
      totalReceived: "10000000",
      totalSent: "5000000",
      netFlow: "5000000",
      displayTotalReceived: "1.0000000",
      displayTotalSent: "0.5000000",
      displayNetFlow: "0.5000000",
      txCount: 2,
    };

    const res = await request(app).get(path).set("Accept", JSONAPI);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain(JSONAPI);
    expect(res.body).toEqual({
      data: [{ id: CONTRACT, type: "token-summary", attributes: token }],
      meta: { address: ALICE, window },
    });

    const plain = await request(app).get(path);
    expect(plain.status).toBe(200);
    expect(plain.headers["content-type"]).toContain("application/json");
    expect(plain.text).toBe(JSON.stringify({ address: ALICE, window, tokens: [token] }));
  });

  it("labels the account summary account-summary, not popular-asset", async () => {
    getAccountSummary.mockResolvedValue([
      {
        contractId: CONTRACT,
        totalSent: "5000000",
        totalReceived: "10000000",
        net: "5000000",
        txCount: 3,
        lastActivityAt: new Date("2024-06-01T00:00:00Z"),
      },
    ]);
    const asset = {
      contractId: CONTRACT,
      totalSent: "5000000",
      totalReceived: "10000000",
      net: "5000000",
      displayTotalSent: "0.5000000",
      displayTotalReceived: "1.0000000",
      displayNet: "0.5000000",
      txCount: 3,
      lastActivityAt: "2024-06-01T00:00:00.000Z",
    };

    const res = await request(app).get(`/accounts/${ALICE}/summary`).set("Accept", JSONAPI);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: CONTRACT, type: "account-summary", attributes: asset }],
      meta: { address: ALICE },
    });

    const plain = await request(app).get(`/accounts/${ALICE}/summary`);
    expect(plain.text).toBe(JSON.stringify({ address: ALICE, assets: [asset] }));
  });

  it("still labels popular assets popular-asset", async () => {
    queryPopularAssets.mockResolvedValue({
      total: 1,
      assets: [{ contractId: CONTRACT, transferCount: 100n, volume: "50000000" }],
    });

    const res = await request(app).get("/assets/popular").set("Accept", JSONAPI);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [
        {
          id: CONTRACT,
          type: "popular-asset",
          attributes: {
            contractId: CONTRACT,
            transferCount: 100,
            volume: "50000000",
            displayVolume: "5.0000000",
          },
        },
      ],
      meta: { window: "24h", by: "transfers", limit: 20, offset: 0, total: 1 },
    });
  });

  it("labels the balance account-balance, one resource per token", async () => {
    queryBalances.mockResolvedValue([{ contractId: CONTRACT, balance: "50000000" }]);
    const balance = { contractId: CONTRACT, balance: "50000000", displayBalance: "5.0000000" };
    const note =
      "Derived by summing indexed transfers, not read from chain. Excludes " +
      "any history before the indexer's start ledger.";
    const path = `/accounts/${ALICE}/balance?network=testnet`;

    const res = await request(app).get(path).set("Accept", JSONAPI);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: CONTRACT, type: "account-balance", attributes: balance }],
      meta: { address: ALICE, network: "testnet", derivedFromLedger: true, note },
    });

    const plain = await request(app).get(path);
    expect(plain.text).toBe(
      JSON.stringify({
        address: ALICE,
        network: "testnet",
        balances: [balance],
        derivedFromLedger: true,
        note,
      }),
    );
  });

  it("labels account transfers transfer, as the README table says", async () => {
    queryAllTransfers.mockResolvedValue({
      total: 1,
      transfers: [{ eventId: "evt-1", contractId: CONTRACT, amount: "10000000", ledger: 1000 }],
      hasMore: false,
      nextCursor: null,
    });

    const res = await request(app).get(`/accounts/${ALICE}/transfers`).set("Accept", JSONAPI);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      {
        id: "evt-1",
        type: "transfer",
        attributes: {
          eventId: "evt-1",
          contractId: CONTRACT,
          amount: "10000000",
          ledger: 1000,
          displayAmount: "1.0000000",
        },
      },
    ]);
  });

  it("preserves the error code a real handler sends", async () => {
    const path = `/accounts/${ALICE}/summary?fromDate=2025-01-01T00:00:00.000Z`;
    const detail =
      "fromDate and toDate are not supported on the all-time account summary; " +
      "use /summary/:address for a date window";

    const res = await request(app).get(path).set("Accept", JSONAPI);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      errors: [{ status: "400", code: "invalid_request", title: "Error", detail }],
    });

    const plain = await request(app).get(path);
    expect(plain.status).toBe(400);
    expect(plain.text).toBe(JSON.stringify({ error: detail, code: "invalid_request" }));
  });

  it("preserves a rate_out_of_date code in the error object", () => {
    // The rail that sends this code is POST-only, so no GET handler can be
    // driven to it; the envelope itself is what must not drop it.
    const doc = transformToJsonApi(
      { error: "That rate is out of date. Fetch the rate again and retry.", code: "rate_out_of_date" },
      "/ngn/onramp/orders",
      400,
    );
    expect(doc).toEqual({
      errors: [
        {
          status: "400",
          code: "rate_out_of_date",
          title: "Error",
          detail: "That rate is out of date. Fetch the rate again and retry.",
        },
      ],
    });
  });
});

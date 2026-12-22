/**
 * Tests for the webhook delivery system.
 *
 * Covers:
 *   - HMAC signature generation and verification
 *   - Filter evaluation (contract, from, to, min_amount)
 *   - REST endpoints (POST/GET/DELETE /webhooks, GET /webhooks/:id/deliveries)
 *     with the DB layer mocked
 */

import crypto from "crypto";
import supertest from "supertest";
import { createApp } from "../api";
import { signPayload, matchesFilter } from "../workers/webhooks";
import type { TransferEvent } from "../events";

// ─── Mock DB + dependencies ───────────────────────────────────────────────────
jest.mock("../db", () => ({
  prisma: {
    webhookSubscription: {
      create:   jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      delete:   jest.fn(),
    },
    webhookDelivery: {
      create:     jest.fn(),
      findMany:   jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      update:     jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      count:      jest.fn().mockResolvedValue(0),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    $queryRaw: jest.fn().mockResolvedValue([{ "?column?": 1 }]),
    tokenTransfer: {
      count:    jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    indexerState: { findUnique: jest.fn().mockResolvedValue(null) },
  },
  getLastIndexedLedger: jest.fn().mockResolvedValue(1000),
  queryTransfers:    jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryAllTransfers: jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryByTxHash:     jest.fn().mockResolvedValue([]),
  querySummary:      jest.fn().mockResolvedValue([]),
}));

jest.mock("../rpc", () => ({
  getLatestLedger:      jest.fn().mockResolvedValue(1002),
  validateNetworkConfig: jest.fn(),
}));

jest.mock("../indexer", () => ({
  // #161: /status also reads per-network loop state. Listed explicitly
  // because a partial mock silently 500s the route rather than failing loudly.
  getAllIndexerStats: jest.fn().mockReturnValue({}),
  runningNetworks: jest.fn().mockReturnValue([]),
  getIndexerStats: jest.fn().mockReturnValue({
    startedAt: "2024-01-01T00:00:00Z",
    uptimeSeconds: 0,
    totalIndexed: 0,
  }),
}));

// Prevent the webhook worker from starting during API tests
jest.mock("../workers/webhooks", () => ({
  ...jest.requireActual("../workers/webhooks"),
  startWebhookWorker: jest.fn(),
}));

const { prisma } = require("../db");

// ─── Helpers ─────────────────────────────────────────────────────────────────
const makeTransfer = (overrides: Partial<TransferEvent> = {}): TransferEvent => ({
  contractId:     "CBC42KFZO33TYVFDOUXFRWXYYXHFGH7W5GM4IJQSXKGFINKL2XPP4XTE",
  eventType:      "transfer",
  fromAddress:    "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN",
  toAddress:      "GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O",
  amount:         "1000000000",
  ledger:         100,
  ledgerClosedAt: new Date("2024-01-01T00:00:00Z"),
  txHash:         "abc123",
  eventId:        "0001-0001",
  network:        "testnet",
  ...overrides,
});

// ─── signPayload ──────────────────────────────────────────────────────────────
describe("signPayload", () => {
  it("produces a sha256= prefixed hex string", () => {
    const sig = signPayload("mysecret", '{"hello":"world"}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it("is verifiable with Node crypto", () => {
    const secret = "supersecret";
    const body   = '{"test":true}';
    const sig    = signPayload(secret, body);
    const expected = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    expect(sig).toBe(expected);
  });

  it("different secrets produce different signatures", () => {
    const body = '{"x":1}';
    expect(signPayload("secret-a", body)).not.toBe(signPayload("secret-b", body));
  });
});

// ─── matchesFilter ────────────────────────────────────────────────────────────
describe("matchesFilter", () => {
  const t = makeTransfer();

  it("null filter matches everything", () => {
    expect(matchesFilter(t, null)).toBe(true);
  });

  it("empty filter object matches everything", () => {
    expect(matchesFilter(t, {})).toBe(true);
  });

  it("contract filter: match", () => {
    expect(matchesFilter(t, { contract: t.contractId })).toBe(true);
  });

  it("contract filter: no match", () => {
    expect(matchesFilter(t, { contract: "CDIFFERENT" })).toBe(false);
  });

  it("from filter: match", () => {
    expect(matchesFilter(t, { from: t.fromAddress! })).toBe(true);
  });

  it("from filter: no match", () => {
    expect(matchesFilter(t, { from: "GDIFFERENT" })).toBe(false);
  });

  it("to filter: match", () => {
    expect(matchesFilter(t, { to: t.toAddress! })).toBe(true);
  });

  it("min_amount: passes when amount >= min", () => {
    expect(matchesFilter(t, { min_amount: "500000000" })).toBe(true);
  });

  it("min_amount: blocked when amount < min", () => {
    expect(matchesFilter(t, { min_amount: "2000000000" })).toBe(false);
  });

  it("combined filter: all conditions must match", () => {
    expect(matchesFilter(t, { contract: t.contractId, from: t.fromAddress! })).toBe(true);
    expect(matchesFilter(t, { contract: t.contractId, from: "GDIFF" })).toBe(false);
  });
});

// ─── REST endpoints ───────────────────────────────────────────────────────────
describe("POST /webhooks", () => {
  const app = createApp();

  beforeEach(() => jest.clearAllMocks());

  it("creates a subscription and returns 201", async () => {
    prisma.webhookSubscription.create.mockResolvedValueOnce({
      id: 1, url: "https://example.com/hook", filter: null, active: true,
      createdAt: new Date(),
    });

    const res = await supertest(app).post("/webhooks").send({
      url:    "https://example.com/hook",
      secret: "s3cr3t",
    });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(1);
    expect(res.body).not.toHaveProperty("secret"); // secret must not leak
  });

  it("returns 400 when url is missing", async () => {
    const res = await supertest(app).post("/webhooks").send({ secret: "x" });
    expect(res.status).toBe(400);
  });

  it("returns 400 when secret is missing", async () => {
    const res = await supertest(app).post("/webhooks").send({ url: "https://x.com" });
    expect(res.status).toBe(400);
  });

  it("returns 400 for unknown filter keys", async () => {
    const res = await supertest(app).post("/webhooks").send({
      url: "https://x.com", secret: "s", filter: { unknown_key: "x" },
    });
    expect(res.status).toBe(400);
  });
});

describe("GET /webhooks", () => {
  const app = createApp();

  it("returns subscription list without secrets", async () => {
    prisma.webhookSubscription.findMany.mockResolvedValueOnce([
      { id: 1, url: "https://a.com", filter: null, active: true, createdAt: new Date(), updatedAt: new Date() },
    ]);

    const res = await supertest(app).get("/webhooks");
    expect(res.status).toBe(200);
    expect(res.body.subscriptions).toHaveLength(1);
    expect(res.body.subscriptions[0]).not.toHaveProperty("secret");
  });
});

describe("DELETE /webhooks/:id", () => {
  const app = createApp();

  it("deletes an existing subscription", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce({ id: 1 });
    prisma.webhookSubscription.delete.mockResolvedValueOnce({ id: 1 });

    const res = await supertest(app).delete("/webhooks/1");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("returns 404 when subscription does not exist", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce(null);

    const res = await supertest(app).delete("/webhooks/999");
    expect(res.status).toBe(404);
  });
});

describe("GET /webhooks/:id/deliveries", () => {
  const app = createApp();

  it("returns paginated delivery log", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce({ id: 1 });
    prisma.$transaction.mockResolvedValueOnce([2, [
      { id: 1, eventId: "evt-1", status: "success", attempts: 1, lastStatusCode: 200, lastError: null, nextRetryAt: null, deliveredAt: new Date(), createdAt: new Date() },
      { id: 2, eventId: "evt-2", status: "failed",  attempts: 5, lastStatusCode: 503, lastError: "timeout", nextRetryAt: null, deliveredAt: null, createdAt: new Date() },
    ]]);

    const res = await supertest(app).get("/webhooks/1/deliveries");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.deliveries).toHaveLength(2);
  });

  it("returns 404 for unknown subscription", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce(null);

    const res = await supertest(app).get("/webhooks/999/deliveries");
    expect(res.status).toBe(404);
  });
});

// ─── Retry sweep, claiming, concurrency, pruning & lifecycle ──────────────────
describe("webhook worker reliability", () => {
  const realWebhooks = jest.requireActual("../workers/webhooks") as typeof import("../workers/webhooks");
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  const makeDelivery = (overrides: Record<string, unknown> = {}) => ({
    id: 42,
    subscriptionId: 1,
    eventId: "0001-0001",
    payload: { id: "0001-0001", amount: "1000" },
    status: "pending",
    attempts: 0,
    nextRetryAt: new Date("2025-01-01T00:00:00Z"),
    createdAt: new Date("2025-01-01T00:00:00Z"),
    updatedAt: new Date("2025-01-01T00:00:00Z"),
    subscription: {
      id: 1,
      url: "https://example.com/hook",
      secret: "test-secret",
      active: true,
    },
    ...overrides,
  });

  it("picks up a stranded attempts=0 delivery after the grace time", async () => {
    const now = new Date("2025-01-01T00:02:00Z");
    const stranded = makeDelivery({
      id: 101,
      attempts: 0,
      createdAt: new Date(now.getTime() - realWebhooks.FIRST_ATTEMPT_GRACE_MS - 1000),
      nextRetryAt: new Date(now.getTime() - realWebhooks.FIRST_ATTEMPT_GRACE_MS - 1000),
    });

    prisma.webhookDelivery.findMany.mockResolvedValueOnce([stranded]);
    prisma.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.webhookDelivery.findUnique.mockResolvedValueOnce(stranded);
    prisma.webhookDelivery.update.mockResolvedValueOnce({ ...stranded, status: "success", attempts: 1 });

    await realWebhooks.runRetrySweep(now);

    const findManyArg = prisma.webhookDelivery.findMany.mock.calls[0][0];
    expect(findManyArg.where).toEqual({
      status: "pending",
      nextRetryAt: { lte: now },
      OR: [
        { attempts: { gt: 0 } },
        {
          attempts: 0,
          createdAt: { lte: new Date(now.getTime() - realWebhooks.FIRST_ATTEMPT_GRACE_MS) },
        },
      ],
    });

    expect(prisma.webhookDelivery.updateMany).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe("https://example.com/hook");
    expect(init.method).toBe("POST");
    const expectedBody = JSON.stringify(stranded.payload);
    expect(init.body).toBe(expectedBody);
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(init.headers["X-Wraith-Delivery"]).toBe("101");
    expect(init.headers["X-Wraith-Signature"]).toBe(signPayload("test-secret", expectedBody));
  });

  it("does not query fresh attempts=0 rows inside the grace time", async () => {
    const now = new Date("2025-01-01T00:00:30Z");
    const expectedCutoff = new Date(now.getTime() - realWebhooks.FIRST_ATTEMPT_GRACE_MS);

    prisma.webhookDelivery.findMany.mockResolvedValueOnce([]);
    await realWebhooks.runRetrySweep(now);

    const findManyArg = prisma.webhookDelivery.findMany.mock.calls[0][0];
    expect(findManyArg.where.OR[1]).toEqual({
      attempts: 0,
      createdAt: { lte: expectedCutoff },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sends a given delivery only once when two sweeps run concurrently", async () => {
    const now = new Date("2025-01-01T00:05:00Z");
    const dueRow = makeDelivery({ id: 202, attempts: 1 });

    prisma.webhookDelivery.findMany.mockResolvedValue([dueRow]);

    let claimed = false;
    prisma.webhookDelivery.updateMany.mockImplementation(async () => {
      if (!claimed) {
        claimed = true;
        return { count: 1 };
      }
      return { count: 0 };
    });

    prisma.webhookDelivery.findUnique.mockResolvedValue(dueRow);
    prisma.webhookDelivery.update.mockResolvedValue({ ...dueRow, status: "success", attempts: 2 });

    await Promise.all([
      realWebhooks.runRetrySweep(now),
      realWebhooks.runRetrySweep(now),
    ]);

    expect(prisma.webhookDelivery.updateMany).toHaveBeenCalledTimes(2);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("limits concurrent delivery attempts during a sweep", async () => {
    const now = new Date("2025-01-01T00:05:00Z");
    const total = realWebhooks.RETRY_CONCURRENCY * 3;
    const rows = Array.from({ length: total }, (_, i) =>
      makeDelivery({ id: 300 + i, attempts: 1 })
    );

    prisma.webhookDelivery.findMany.mockResolvedValueOnce(rows);
    prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
    prisma.webhookDelivery.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) =>
      rows.find((r) => r.id === where.id)
    );
    prisma.webhookDelivery.update.mockResolvedValue({});

    let inFlight = 0;
    let maxInFlight = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { ok: true, status: 200 };
    }) as unknown as typeof fetch;

    await realWebhooks.runRetrySweep(now);

    expect(global.fetch).toHaveBeenCalledTimes(total);
    expect(maxInFlight).toBeLessThanOrEqual(realWebhooks.RETRY_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("preserves backoff timing on failed retry attempts", async () => {
    const now = new Date("2025-01-01T00:05:00Z");
    const row = makeDelivery({ id: 404, attempts: 1 });

    prisma.webhookDelivery.findMany.mockResolvedValueOnce([row]);
    prisma.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.webhookDelivery.findUnique.mockResolvedValueOnce(row);
    prisma.webhookDelivery.update.mockResolvedValueOnce({});
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 500 }) as unknown as typeof fetch;

    await realWebhooks.runRetrySweep(now);

    const updateCall = prisma.webhookDelivery.update.mock.calls[0][0];
    expect(updateCall.data.status).toBe("pending");
    expect(updateCall.data.attempts).toBe(2);
    expect(updateCall.data.nextRetryAt).toBeInstanceOf(Date);
    const delayMs = updateCall.data.nextRetryAt.getTime() - Date.now();
    expect(delayMs).toBeGreaterThan(295_000);
    expect(delayMs).toBeLessThanOrEqual(305_000);
  });

  it("prunes old finished deliveries and never deletes pending ones", async () => {
    const now = new Date("2025-02-01T00:00:00Z");
    prisma.webhookDelivery.deleteMany.mockResolvedValueOnce({ count: 7 });

    const deleted = await realWebhooks.pruneOldDeliveries(now);

    expect(deleted).toBe(7);
    const expectedCutoff = new Date(
      now.getTime() - realWebhooks.DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );
    expect(prisma.webhookDelivery.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { in: ["success", "failed"] },
        updatedAt: { lt: expectedCutoff },
      },
    });
  });

  it("can be stopped cleanly and unrefs its timers", () => {
    jest.useFakeTimers();
    const stop = realWebhooks.startWebhookWorker();
    expect(typeof stop).toBe("function");

    stop();

    jest.advanceTimersByTime(realWebhooks.RETRY_POLL_MS * 5);
    expect(prisma.webhookDelivery.findMany).not.toHaveBeenCalled();
    expect(prisma.webhookDelivery.deleteMany).not.toHaveBeenCalled();
  });
});

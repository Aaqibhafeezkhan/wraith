/**
 * Tests for outbound webhook delivery (src/workers/webhooks.ts).
 *
 * Covers:
 *   - HMAC X-Wraith-Signature computed over the exact raw bytes sent and verifiable by a subscriber
 *   - 2xx responses mark delivery complete and stop retries
 *   - Failed attempts schedule retries at the documented backoff (30s, 5min, 30min, 2h)
 *     and attempt 5 marks permanent failure without scheduling a 6th attempt
 *   - Timeouts are treated as failures, not successes
 *   - Permanently failed deliveries persist a durable record discoverable via GET /webhooks/:id/deliveries
 *   - Enqueueing deliveries on transfer events and processing due retries
 */

import crypto from "crypto";
import supertest from "supertest";
import { createApp } from "../api";
import {
  attemptDelivery,
  enqueueDeliveries,
  runRetrySweep,
} from "../workers/webhooks";
import type { TransferEvent } from "../events";

// ─── Mock DB + dependencies ───────────────────────────────────────────────────
jest.mock("../db", () => ({
  prisma: {
    webhookSubscription: {
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      delete: jest.fn(),
    },
    webhookDelivery: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      count: jest.fn().mockResolvedValue(0),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    $queryRaw: jest.fn().mockResolvedValue([{ "?column?": 1 }]),
    tokenTransfer: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    indexerState: { findUnique: jest.fn().mockResolvedValue(null) },
  },
  getLastIndexedLedger: jest.fn().mockResolvedValue(1000),
  queryTransfers: jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryAllTransfers: jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryByTxHash: jest.fn().mockResolvedValue([]),
  querySummary: jest.fn().mockResolvedValue([]),
}));

jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn().mockResolvedValue(1002),
  validateNetworkConfig: jest.fn(),
}));

jest.mock("../indexer", () => ({
  getAllIndexerStats: jest.fn().mockReturnValue({}),
  runningNetworks: jest.fn().mockReturnValue([]),
  getIndexerStats: jest.fn().mockReturnValue({
    startedAt: "2024-01-01T00:00:00Z",
    uptimeSeconds: 0,
    totalIndexed: 0,
  }),
}));

const { prisma } = require("../db");

// ─── Helpers ──────────────────────────────────────────────────────────────────
const SECRET = "whsec_test_subscriber_secret_0123456789";

const SAMPLE_PAYLOAD = {
  id: "0001-0001",
  contractId: "CBC42KFZO33TYVFDOUXFRWXYYXHFGH7W5GM4IJQSXKGFINKL2XPP4XTE",
  eventType: "transfer",
  fromAddress: "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN",
  toAddress: "GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O",
  amount: "1000000000",
  ledger: 100,
  ledgerClosedAt: "2024-01-01T00:00:00.000Z",
  txHash: "abc123",
};

function makeDelivery(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    subscriptionId: 7,
    eventId: "0001-0001",
    payload: SAMPLE_PAYLOAD,
    status: "pending",
    attempts: 0,
    lastStatusCode: null,
    lastError: null,
    nextRetryAt: new Date("2025-01-01T00:00:00.000Z"),
    deliveredAt: null,
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    subscription: {
      id: 7,
      url: "https://subscriber.example.com/hooks",
      secret: SECRET,
      filter: null,
      active: true,
    },
    ...overrides,
  };
}

function makeTransfer(overrides: Partial<TransferEvent> = {}): TransferEvent {
  return {
    contractId: SAMPLE_PAYLOAD.contractId,
    eventType: "transfer",
    fromAddress: SAMPLE_PAYLOAD.fromAddress,
    toAddress: SAMPLE_PAYLOAD.toAddress,
    amount: SAMPLE_PAYLOAD.amount,
    ledger: SAMPLE_PAYLOAD.ledger,
    ledgerClosedAt: new Date(SAMPLE_PAYLOAD.ledgerClosedAt),
    txHash: SAMPLE_PAYLOAD.txHash,
    eventId: SAMPLE_PAYLOAD.id,
    network: "testnet",
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe("Outbound webhook delivery worker", () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    jest.useRealTimers();
  });

  // ── Signature verification ──────────────────────────────────────────────────
  describe("HMAC signature over exact bytes sent", () => {
    it("computes X-Wraith-Signature over the exact request body bytes and is verifiable by a subscriber", async () => {
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(makeDelivery());
      prisma.webhookDelivery.update.mockResolvedValueOnce({});
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

      await attemptDelivery(42);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://subscriber.example.com/hooks");
      expect(init.method).toBe("POST");
      expect(init.headers["Content-Type"]).toBe("application/json");
      expect(init.headers["X-Wraith-Delivery"]).toBe("42");

      // Subscriber verifies signature over the exact raw bytes received
      const rawBody = Buffer.from(init.body as string, "utf8");
      const receivedSig = init.headers["X-Wraith-Signature"] as string;
      const expectedSig =
        "sha256=" +
        crypto.createHmac("sha256", SECRET).update(rawBody).digest("hex");

      expect(receivedSig).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(
        crypto.timingSafeEqual(
          Buffer.from(receivedSig, "utf8"),
          Buffer.from(expectedSig, "utf8")
        )
      ).toBe(true);

      // Tampering with even one byte invalidates the signature
      const tampered = Buffer.from((init.body as string) + " ", "utf8");
      const tamperedSig =
        "sha256=" +
        crypto.createHmac("sha256", SECRET).update(tampered).digest("hex");
      expect(receivedSig).not.toBe(tamperedSig);
    });
  });

  // ── 2xx success ─────────────────────────────────────────────────────────────
  describe("2xx success handling", () => {
    it("marks delivery complete on 200 and clears nextRetryAt", async () => {
      jest.useFakeTimers();
      const fixedNow = new Date("2025-06-01T12:00:00.000Z");
      jest.setSystemTime(fixedNow);

      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ attempts: 0 })
      );
      prisma.webhookDelivery.update.mockResolvedValueOnce({});
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

      await attemptDelivery(42);

      expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
        where: { id: 42 },
        data: {
          status: "success",
          attempts: 1,
          lastStatusCode: 200,
          lastError: null,
          nextRetryAt: null,
          deliveredAt: fixedNow,
        },
      });
    });

    it("marks delivery complete on 204 No Content", async () => {
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ attempts: 2 })
      );
      prisma.webhookDelivery.update.mockResolvedValueOnce({});
      fetchMock.mockResolvedValueOnce({ ok: true, status: 204 });

      await attemptDelivery(42);

      expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
        where: { id: 42 },
        data: expect.objectContaining({
          status: "success",
          attempts: 3,
          lastStatusCode: 204,
          lastError: null,
          nextRetryAt: null,
        }),
      });
    });

    it("does not re-deliver an already succeeded delivery", async () => {
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ status: "success", attempts: 1 })
      );

      await attemptDelivery(42);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(prisma.webhookDelivery.update).not.toHaveBeenCalled();
    });

    it("skips missing delivery or inactive subscription", async () => {
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(null);
      await attemptDelivery(999);

      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({
          subscription: {
            id: 7,
            url: "https://subscriber.example.com/hooks",
            secret: SECRET,
            filter: null,
            active: false,
          },
        })
      );
      await attemptDelivery(42);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(prisma.webhookDelivery.update).not.toHaveBeenCalled();
    });
  });

  // ── Exponential backoff schedule ────────────────────────────────────────────
  describe("exponential backoff schedule", () => {
    it.each([
      { priorAttempts: 0, expectedAttempt: 1, expectedDelayMs: 30_000, label: "30s" },
      { priorAttempts: 1, expectedAttempt: 2, expectedDelayMs: 300_000, label: "5min" },
      { priorAttempts: 2, expectedAttempt: 3, expectedDelayMs: 1_800_000, label: "30min" },
      { priorAttempts: 3, expectedAttempt: 4, expectedDelayMs: 7_200_000, label: "2h" },
    ])(
      "schedules next retry at documented delay ($label) after attempt $expectedAttempt fails",
      async ({ priorAttempts, expectedAttempt, expectedDelayMs }) => {
        jest.useFakeTimers();
        const fixedNow = new Date("2025-06-01T12:00:00.000Z");
        jest.setSystemTime(fixedNow);

        prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
          makeDelivery({ attempts: priorAttempts })
        );
        prisma.webhookDelivery.update.mockResolvedValueOnce({});
        fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });

        await attemptDelivery(42);

        expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
          where: { id: 42 },
          data: {
            status: "pending",
            attempts: expectedAttempt,
            lastStatusCode: 503,
            lastError: "HTTP 503",
            nextRetryAt: new Date(fixedNow.getTime() + expectedDelayMs),
          },
        });
      }
    );

    it("marks delivery permanently failed on attempt 5 and does not schedule a 6th attempt", async () => {
      jest.useFakeTimers();
      const fixedNow = new Date("2025-06-01T12:00:00.000Z");
      jest.setSystemTime(fixedNow);

      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ attempts: 4 })
      );
      prisma.webhookDelivery.update.mockResolvedValueOnce({});
      fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });

      await attemptDelivery(42);

      expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
        where: { id: 42 },
        data: {
          status: "failed",
          attempts: 5,
          lastStatusCode: 500,
          lastError: "HTTP 500",
          nextRetryAt: null,
        },
      });
    });
  });

  // ── Timeout handling ────────────────────────────────────────────────────────
  describe("timeout handling", () => {
    it("passes an AbortSignal timeout to fetch and treats a timeout as a failure", async () => {
      jest.useFakeTimers();
      const fixedNow = new Date("2025-06-01T12:00:00.000Z");
      jest.setSystemTime(fixedNow);

      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ attempts: 0 })
      );
      prisma.webhookDelivery.update.mockResolvedValueOnce({});

      const timeoutErr = new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError"
      );
      fetchMock.mockRejectedValueOnce(timeoutErr);

      await attemptDelivery(42);

      // Verify fetch was invoked with an AbortSignal
      const [, init] = fetchMock.mock.calls[0];
      expect(init.signal).toBeInstanceOf(AbortSignal);

      // Verify timeout is recorded as a failure and scheduled for retry (30s)
      expect(prisma.webhookDelivery.update).toHaveBeenCalledWith({
        where: { id: 42 },
        data: {
          status: "pending",
          attempts: 1,
          lastStatusCode: null,
          lastError: "The operation was aborted due to timeout",
          nextRetryAt: new Date(fixedNow.getTime() + 30_000),
        },
      });
    });
  });

  // ── Permanent failure discoverability ───────────────────────────────────────
  describe("permanent failure discoverability", () => {
    it("persists a failed delivery record that is discoverable via GET /webhooks/:id/deliveries?status=failed", async () => {
      // Simulate attempt 5 failing with a network/timeout error
      const deliveryRow = makeDelivery({ attempts: 4 });
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(deliveryRow);

      let persistedRecord: Record<string, unknown> | null = null;
      prisma.webhookDelivery.update.mockImplementationOnce(
        async ({ where, data }: { where: { id: number }; data: Record<string, unknown> }) => {
          persistedRecord = {
            id: where.id,
            eventId: deliveryRow.eventId,
            deliveredAt: null,
            createdAt: deliveryRow.createdAt,
            ...data,
          };
          return persistedRecord;
        }
      );

      fetchMock.mockResolvedValueOnce({ ok: false, status: 502 });

      await attemptDelivery(42);

      // A durable record was written — not just console output
      expect(persistedRecord).not.toBeNull();
      expect(persistedRecord).toMatchObject({
        id: 42,
        status: "failed",
        attempts: 5,
        lastStatusCode: 502,
        lastError: "HTTP 502",
        nextRetryAt: null,
      });

      // Verify the failed delivery is discoverable via the deliveries API
      const app = createApp();
      prisma.webhookSubscription.findUnique.mockResolvedValueOnce({ secret: SECRET });
      prisma.$transaction.mockResolvedValueOnce([1, [persistedRecord]]);

      const res = await supertest(app)
        .get("/webhooks/7/deliveries?status=failed")
        .set("Authorization", `Bearer ${SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.deliveries).toHaveLength(1);
      expect(res.body.deliveries[0]).toMatchObject({
        id: 42,
        status: "failed",
        attempts: 5,
        lastStatusCode: 502,
        lastError: "HTTP 502",
        nextRetryAt: null,
      });
    });
  });

  // ── Enqueue deliveries & retry loop tick ────────────────────────────────────
  describe("enqueueDeliveries", () => {
    it("creates delivery rows only for matching active subscriptions and fires immediately", async () => {
      const transfer = makeTransfer();
      prisma.webhookSubscription.findMany.mockResolvedValueOnce([
        { id: 1, url: "https://a.example.com", secret: SECRET, filter: null, active: true },
        { id: 2, url: "https://b.example.com", secret: SECRET, filter: { contract: "COTHER" }, active: true },
      ]);
      prisma.webhookDelivery.create.mockResolvedValueOnce({ id: 101 });
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ id: 101, subscriptionId: 1 })
      );
      prisma.webhookDelivery.update.mockResolvedValueOnce({});
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

      await enqueueDeliveries(transfer);
      // Flush the fire-and-forget attemptDelivery promise
      await new Promise((r) => setImmediate(r));

      expect(prisma.webhookDelivery.create).toHaveBeenCalledTimes(1);
      expect(prisma.webhookDelivery.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          subscriptionId: 1,
          eventId: transfer.eventId,
          status: "pending",
        }),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("runRetrySweep", () => {
    it("queries due retries and stranded first attempts and dispatches attemptDelivery", async () => {
      prisma.webhookDelivery.findMany.mockResolvedValueOnce([
        { id: 42, nextRetryAt: new Date("2025-01-01T00:00:00.000Z") },
      ]);
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(
        makeDelivery({ id: 42, attempts: 1 })
      );
      prisma.webhookDelivery.update.mockResolvedValueOnce({});
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });

      await runRetrySweep();
      await new Promise((r) => setImmediate(r));

      expect(prisma.webhookDelivery.findMany).toHaveBeenCalledWith({
        where: {
          status: "pending",
          nextRetryAt: { lte: expect.any(Date) },
          OR: [
            { attempts: { gt: 0 } },
            { attempts: 0, createdAt: { lte: expect.any(Date) } },
          ],
        },
        take: 50,
        orderBy: { nextRetryAt: "asc" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("passes a database error to the timer, which logs it", async () => {
      prisma.webhookDelivery.findMany.mockRejectedValueOnce(new Error("db down"));

      await expect(runRetrySweep()).rejects.toThrow("db down");
    });
  });
});

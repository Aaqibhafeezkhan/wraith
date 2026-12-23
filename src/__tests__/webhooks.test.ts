/**
 * Tests for the webhook delivery system.
 *
 * Covers:
 *   - HMAC signature generation and verification
 *   - Filter evaluation (contract, from, to, min_amount)
 *   - REST endpoints (POST/GET/DELETE /webhooks, GET /webhooks/:id/deliveries)
 *     and the secret they ask for, with the DB layer mocked
 */

import crypto from "crypto";
import type { Request } from "express";
import supertest from "supertest";
import { createApp } from "../api";
import { presentedSecret, secretMatches } from "../api/webhookAccess";
import { withOpenApiResponseValidation } from "../openapi/responseValidator";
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
const OWN_SECRET = `own-${crypto.randomUUID()}`;
const OTHER_SECRET = `other-${crypto.randomUUID()}`;

/** A new app has a new limiter, so no test spends the budget of another. */
const newApp = () => withOpenApiResponseValidation(createApp());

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
  const operator = `operator-${crypto.randomUUID()}`;
  const now = "2026-01-01T00:00:00.000Z";
  const row = (id: number, secret: string) => ({
    id, url: `https://example.com/${id}`, filter: null, active: true,
    createdAt: now, updatedAt: now, secret,
  });
  let app: ReturnType<typeof newApp>;

  beforeEach(() => {
    process.env.OPS_TOKEN = operator;
    const rows = [row(1, OWN_SECRET), row(2, OTHER_SECRET), row(3, OWN_SECRET)];
    // Gives the rows and the columns that were asked for, like the database.
    prisma.webhookSubscription.findMany.mockReset().mockImplementation(
      async ({ select, where }: { select: object; where?: { id: { in: number[] } } }) =>
        rows
          .filter(({ id }) => where === undefined || where.id.in.includes(id))
          .map((full) => Object.fromEntries(Object.entries(full).filter(([key]) => key in select))),
    );
    app = newApp();
  });
  afterEach(() => {
    delete process.env.OPS_TOKEN;
    prisma.webhookSubscription.findMany.mockReset().mockResolvedValue([]);
  });

  it("gives the subscriptions created with the secret, and never the secret", async () => {
    const res = await supertest(app).get("/webhooks").set("Authorization", `Bearer ${OWN_SECRET}`);

    expect(res.status).toBe(200);
    expect(res.body.subscriptions.map((sub: { id: number }) => sub.id)).toEqual([1, 3]);
    expect(res.text).not.toContain(OWN_SECRET);
    expect(res.text).not.toContain(OTHER_SECRET);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("loads the full rows of the caller only", async () => {
    await supertest(app).get("/webhooks").set("Authorization", `Bearer ${OWN_SECRET}`);

    const [[first], [second]] = prisma.webhookSubscription.findMany.mock.calls;
    expect(first.select).toEqual({ id: true, secret: true });
    expect(second.where).toEqual({ id: { in: [1, 3] } });
    expect(second.select).not.toHaveProperty("secret");
  });

  it("counts requests without the right secret, and no others", async () => {
    const list = (secret: string) =>
      supertest(app).get("/webhooks").set("Authorization", `Bearer ${secret}`);

    const own = await Promise.all(Array.from({ length: 20 }, () => list(OWN_SECRET)));
    expect(own.map((res) => res.status)).toEqual(Array(20).fill(200));

    for (let i = 0; i < 10; i++) {
      expect((await list(`guess-${i}`)).status).toBe(401);
    }
    expect((await list("guess")).status).toBe(429);
    expect((await list(OWN_SECRET)).status).toBe(429);
  });

  it("gives the operator all of them, without reading the secrets", async () => {
    const res = await supertest(app).get("/webhooks").set("Authorization", `Bearer ${operator}`);

    expect(res.status).toBe(200);
    expect(res.body.subscriptions).toHaveLength(3);
    const { select } = prisma.webhookSubscription.findMany.mock.calls[0][0];
    expect(select).not.toHaveProperty("secret");
  });

  it.each([
    ["no header", undefined],
    ["a secret of no subscription", "Bearer someone-else"],
    ["another scheme", `Basic ${OWN_SECRET}`],
    ["an empty secret", "Bearer "],
    ["the start of a secret", `Bearer ${OWN_SECRET.slice(0, -1)}`],
    ["a longer text", `Bearer ${OWN_SECRET}x`],
  ])("answers 401 to %s", async (_name, header) => {
    const req = supertest(app).get("/webhooks");
    if (header !== undefined) req.set("Authorization", header);
    const res = await req;

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: "The secret of the webhook subscription is required",
      code: "unauthorized",
    });
    expect(res.headers["www-authenticate"]).toBe("Bearer");
  });

  it("knows no operator when OPS_TOKEN is not set", async () => {
    delete process.env.OPS_TOKEN;

    const res = await supertest(app).get("/webhooks").set("Authorization", `Bearer ${operator}`);

    expect(res.status).toBe(401);
  });
});

/** The two routes about one subscription, which ask for the same proof. */
describe.each([
  ["DELETE /webhooks/:id", "delete", (id: number | string) => `/webhooks/${id}`],
  ["GET /webhooks/:id/deliveries", "get", (id: number | string) => `/webhooks/${id}/deliveries`],
] as const)("%s", (_name, method, path) => {
  let app: ReturnType<typeof newApp>;
  const send = (id: number | string, header?: string | string[]) => {
    const req = supertest(app)[method](path(id));
    // An array sends the header twice, which the types do not describe.
    return header === undefined ? req : req.set("Authorization", header as string);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    app = newApp();
    prisma.webhookSubscription.findUnique.mockReset().mockImplementation(
      async ({ where }: { where: { id: number } }) =>
        where.id === 1 ? { secret: OWN_SECRET } : null,
    );
    prisma.webhookSubscription.delete.mockResolvedValue({ id: 1 });
  });

  it("answers the holder of the secret", async () => {
    const res = await send(1, `Bearer ${OWN_SECRET}`);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers an unknown id and a wrong secret in the same way", async () => {
    const wrong = await send(1, `Bearer ${OTHER_SECRET}`);
    const unknown = await send(999, `Bearer ${OTHER_SECRET}`);

    expect(wrong.status).toBe(404);
    expect(wrong.body).toEqual({ error: "Subscription not found", code: "not_found" });
    expect(unknown.status).toBe(wrong.status);
    expect(unknown.text).toBe(wrong.text);
    expect(Object.keys(unknown.headers).sort()).toEqual(Object.keys(wrong.headers).sort());
    expect(prisma.webhookSubscription.delete).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("answers an id too large for the column like any unknown id", async () => {
    const res = await send("99999999999", `Bearer ${OWN_SECRET}`);

    expect(res.status).toBe(404);
    expect(prisma.webhookSubscription.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["no header", undefined],
    ["an empty secret", "Bearer   "],
    ["another scheme", `Basic ${OWN_SECRET}`],
  ])("answers 401 to %s, for every id and before looking it up", async (_label, header) => {
    const known = await send(1, header);
    const unknown = await send(999, header);

    expect(known.status).toBe(401);
    expect(known.body.code).toBe("unauthorized");
    expect(known.headers["www-authenticate"]).toBe("Bearer");
    expect(unknown.status).toBe(401);
    expect(unknown.text).toBe(known.text);
    expect(prisma.webhookSubscription.findUnique).not.toHaveBeenCalled();
  });

  it("reads the first of two Authorization headers", async () => {
    expect((await send(1, [`Bearer ${OWN_SECRET}`, "Bearer other"])).status).toBe(200);
    expect((await send(1, ["Bearer other", `Bearer ${OWN_SECRET}`])).status).toBe(404);
  });

  it("limits how many secrets one caller may get wrong", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await send(1, `Bearer guess-${i}`)).status).toBe(404);
    }
    const res = await send(1, `Bearer ${OWN_SECRET}`);

    expect(res.status).toBe(429);
    expect(res.body.code).toBe("veil_rate_limited");
  });

  it("does not count the calls of the holder, one by one or together", async () => {
    for (let i = 0; i < 12; i++) {
      expect((await send(1, `Bearer ${OWN_SECRET}`)).status).toBe(200);
    }
    const together = await Promise.all(
      Array.from({ length: 20 }, () => send(1, `Bearer ${OWN_SECRET}`)),
    );
    expect(together.map((res) => res.status)).toEqual(Array(20).fill(200));
    expect((await send(1, `Bearer ${OWN_SECRET}`)).status).toBe(200);
  });

  it("limits wrong secrets that are sent together in the same way", async () => {
    const answers = await Promise.all(
      Array.from({ length: 25 }, (_, i) => send(1, `Bearer guess-${i}`)),
    );
    const count = (status: number) => answers.filter((res) => res.status === status).length;

    expect(count(404)).toBe(10);
    expect(count(429)).toBe(15);
  });

  it("counts failures that arrive while a right secret is being looked up", async () => {
    let release = () => {};
    const started = new Promise<void>((lookupStarted) => {
      prisma.webhookSubscription.findUnique.mockImplementationOnce(() => {
        lookupStarted();
        return new Promise((resolve) => {
          release = () => resolve({ secret: OWN_SECRET });
        });
      });
    });
    const early = send(1, `Bearer ${OWN_SECRET}`).then((res) => res.status);
    await started;
    for (let i = 0; i < 10; i++) {
      expect((await send(1, `Bearer guess-${i}`)).status).toBe(404);
    }
    release();

    expect(await early).toBe(429);
    expect(prisma.webhookSubscription.delete).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("the end of the window for wrong secrets", () => {
  afterEach(() => {
    delete process.env.WEBHOOK_LOOKUP_WINDOW_MS;
    delete process.env.WEBHOOK_LOOKUP_MAX_FAILURES;
    prisma.webhookSubscription.findUnique.mockReset();
  });

  it("lets the holder in again", async () => {
    process.env.WEBHOOK_LOOKUP_WINDOW_MS = "1000";
    process.env.WEBHOOK_LOOKUP_MAX_FAILURES = "1";
    prisma.webhookSubscription.findUnique.mockReset().mockResolvedValue({ secret: OWN_SECRET });
    const app = newApp();
    const read = (secret: string) =>
      supertest(app).get("/webhooks/1/deliveries").set("Authorization", `Bearer ${secret}`);

    expect((await read(OTHER_SECRET)).status).toBe(404);
    const refused = await read(OWN_SECRET);
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect((await read(OWN_SECRET)).status).toBe(200);
  });
});

describe("with the secret of the subscription", () => {
  beforeEach(() => {
    prisma.webhookSubscription.findUnique.mockReset().mockResolvedValue({ secret: OWN_SECRET });
  });
  afterAll(() => prisma.webhookSubscription.findUnique.mockReset());

  it("deletes it", async () => {
    prisma.webhookSubscription.delete.mockResolvedValueOnce({ id: 1 });

    const res = await supertest(newApp())
      .delete("/webhooks/1")
      .set("Authorization", `Bearer ${OWN_SECRET}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(prisma.webhookSubscription.delete).toHaveBeenCalledWith({ where: { id: 1 } });
  });

  it("returns paginated delivery log", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    prisma.$transaction.mockResolvedValueOnce([2, [
      { id: 1, eventId: "evt-1", status: "success", attempts: 1, lastStatusCode: 200, lastError: null, nextRetryAt: null, deliveredAt: at, createdAt: at },
      { id: 2, eventId: "evt-2", status: "failed",  attempts: 5, lastStatusCode: 503, lastError: "timeout", nextRetryAt: null, deliveredAt: null, createdAt: at },
    ]]);

    const res = await supertest(newApp())
      .get("/webhooks/1/deliveries")
      .set("Authorization", `Bearer ${OWN_SECRET}`);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.deliveries).toHaveLength(2);
  });

  it("checks the secret before the query, so a bad query says nothing about the id", async () => {
    const app = newApp();
    const get = (secret: string) =>
      supertest(app)
        .get("/webhooks/1/deliveries?limit=none")
        .set("Authorization", `Bearer ${secret}`);

    expect((await get(OTHER_SECRET)).status).toBe(404);
    expect((await get(OWN_SECRET)).status).toBe(400);
  });
});

describe("the secret in the Authorization header", () => {
  const request = (authorization?: string) =>
    ({ headers: authorization === undefined ? {} : { authorization } }) as Request;
  /** What Node makes of a header that was sent as UTF-8. */
  const onTheWire = (text: string) => Buffer.from(text, "utf8").toString("latin1");

  it.each([
    ["letters and digits", "abc123"],
    ["one character", "a"],
    ["spaces inside", "correct horse battery"],
    ["letters outside ASCII", "cl\u00e9 \u5bc6\u94a5"],
    ["a last byte that Latin-1 reads as white space", "voil\u00e0"],
    ["8,000 characters", "x".repeat(8000)],
  ])("is read back whole: %s", (_name, secret) => {
    const presented = presentedSecret(request(onTheWire(`Bearer ${secret}`)));

    expect(presented).toBe(secret);
    expect(secretMatches(presented!, secret)).toBe(true);
    expect(secretMatches(presented!, `${secret}x`)).toBe(false);
  });

  it("matches a stored secret that ends with a line break", () => {
    expect(secretMatches("abc123", "abc123\n")).toBe(true);
  });

  it("matches nothing when there is no subscription, whatever is presented", () => {
    expect(secretMatches("absent", undefined)).toBe(false);
    expect(secretMatches("absent", null)).toBe(false);
  });

  it.each([undefined, "", "Bearer", "Bearer ", "Bearer    ", "abc123", "Basic abc123"])(
    "is absent from %j",
    (header) => {
      expect(presentedSecret(request(header))).toBeNull();
    },
  );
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

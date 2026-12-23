import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import express from "express";
import request from "supertest";
import { createPushRouter, pushMessageSchema } from "../../push/route";
import { createOpsRouter } from "../../api/ops";
import { networkMiddleware } from "../../middleware/network";
import { hashPushToken } from "../../push/store";

// Mock DB for route tests.
jest.mock("../../db", () => ({
  prisma: {
    pushTicket: {
      findMany: jest.fn().mockResolvedValue([] as never),
      create: jest.fn(),
      update: jest.fn(),
    },
    pushToken: {
      findUnique: jest.fn().mockResolvedValue(null as never),
      findMany: jest.fn().mockResolvedValue([] as never),
      updateMany: jest.fn().mockResolvedValue({ count: 0 } as never),
      upsert: jest.fn(),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

// Mock sendBatch so the route tests don't make real HTTP requests.
jest.mock("../../push/index", () => ({
  sendBatch: jest.fn().mockResolvedValue([
    { ok: true, ticket: { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" }, index: 0 },
  ] as never),
}));

const { prisma: mockPrisma } = require("../../db");
const { sendBatch: mockSendBatch } = require("../../push/index");

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(networkMiddleware);
  app.use("/ops", createOpsRouter());
  return app;
}

describe("ops token gate (POST /ops/push through createOpsRouter)", () => {
  let app: express.Application;

  beforeEach(() => {
    process.env.OPS_TOKEN = "test-token-123";
    process.env.NETWORKS = "testnet,mainnet";
    jest.clearAllMocks();
    (mockPrisma.pushToken.findMany as any).mockResolvedValue([]);
    app = makeApp();
  });

  afterEach(() => {
    delete process.env.OPS_TOKEN;
    delete process.env.NETWORKS;
  });

  it("accepts the matching token", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(202);
  });

  it("rejects when the authorization header is missing", async () => {
    const res = await request(app).post("/ops/push").send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("unauthorized");
    expect(res.headers["www-authenticate"]).toBe("Bearer");
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("rejects a malformed authorization header", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Basic abc")
      .send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(401);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("answers 503 when OPS_TOKEN is not configured", async () => {
    delete process.env.OPS_TOKEN;
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer anything")
      .send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("not_configured");
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("rejects a token of a different length (length guard before timingSafeEqual)", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer wrong-length")
      .send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(401);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("rejects a same-length but wrong token", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer wrong-token-12")
      .send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(401);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });
});

describe("pushMessageSchema", () => {
  it("accepts a valid message", () => {
    expect(pushMessageSchema.safeParse({ to: "ExponentPushToken[abc]" }).success).toBe(true);
  });

  it("accepts a message with optional fields", () => {
    expect(pushMessageSchema.safeParse({
      to: "ExponentPushToken[abc]",
      title: "Hi",
      body: "hello",
      data: { x: 1 },
      sound: "default",
      badge: 0,
      channelId: "ch1",
      priority: "high",
      ttl: 3600,
    }).success).toBe(true);
  });

  it("rejects when to is missing", () => {
    expect(pushMessageSchema.safeParse({ title: "Hi" }).success).toBe(false);
  });

  it("rejects when to is empty", () => {
    expect(pushMessageSchema.safeParse({ to: "   " }).success).toBe(false);
  });

  it("rejects an invalid sound value", () => {
    expect(pushMessageSchema.safeParse({ to: "t", sound: "bell" }).success).toBe(false);
  });

  it("rejects a negative badge", () => {
    expect(pushMessageSchema.safeParse({ to: "t", badge: -1 }).success).toBe(false);
  });

  it("rejects a ttl above 2419200 (28 days)", () => {
    expect(pushMessageSchema.safeParse({ to: "t", ttl: 2_419_201 }).success).toBe(false);
  });

  it("accepts a null sound", () => {
    expect(pushMessageSchema.safeParse({ to: "t", sound: null }).success).toBe(true);
  });

  it("accepts an empty data object", () => {
    expect(pushMessageSchema.safeParse({ to: "t", data: {} }).success).toBe(true);
  });
});

describe("createPushRouter (HTTP)", () => {
  let app: express.Application;

  beforeEach(() => {
    process.env.OPS_TOKEN = "test-token-123";
    process.env.NETWORKS = "testnet,mainnet";
    jest.clearAllMocks();
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([]);
    (mockPrisma.pushToken.findMany as any).mockResolvedValue([]);
    (mockPrisma.pushToken.updateMany as any).mockResolvedValue({ count: 1 });
    (mockSendBatch as any).mockResolvedValue([
      { ok: true, ticket: { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" }, index: 0 },
    ]);
    app = makeApp();
  });

  afterEach(() => {
    delete process.env.OPS_TOKEN;
    delete process.env.NETWORKS;
  });

  it("POST /ops/push returns 401 without an ops token", async () => {
    const res = await request(app).post("/ops/push").send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(401);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("POST /ops/push returns 400 for an invalid body", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send({ title: "no to" });
    expect(res.status).toBe(400);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("POST /ops/push returns 400 when batch exceeds 100 messages", async () => {
    const messages = Array.from({ length: 101 }, (_, i) => ({
      to: `ExponentPushToken[${i}]`,
      title: `Msg ${i}`,
    }));
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send(messages);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("batch exceeds 100 messages");
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("POST /ops/push sends on the default network", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send({ to: "ExponentPushToken[abc]", title: "Hi" });
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(1);
    expect(mockSendBatch).toHaveBeenCalledTimes(1);
    expect(mockSendBatch.mock.calls[0][2]).toBe("testnet");
  });

  it("POST /ops/push resolves the request network", async () => {
    const res = await request(app)
      .post("/ops/push?network=mainnet")
      .set("Authorization", "Bearer test-token-123")
      .send({ to: "ExponentPushToken[abc]", title: "Hi" });
    expect(res.status).toBe(202);
    expect(mockSendBatch.mock.calls[0][2]).toBe("mainnet");
  });

  it("POST /ops/push returns 202 for an array of messages", async () => {
    (mockSendBatch as any).mockResolvedValue([
      { ok: true, ticket: { status: "ok", id: "ticket-a" }, index: 0 },
      { ok: true, ticket: { status: "ok", id: "ticket-b" }, index: 1 },
    ]);
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send([
        { to: "ExponentPushToken[a]", title: "A" },
        { to: "ExponentPushToken[b]", title: "B" },
      ]);
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(2);
    expect(res.body.tickets).toHaveLength(2);
    expect(mockSendBatch).toHaveBeenCalledTimes(1);
  });

  it("POST /ops/push/tokens stores only the hash and never echoes the raw token", async () => {
    const raw = "ExponentPushToken[register-me]";
    (mockPrisma.pushToken.upsert as any).mockResolvedValue({
      token: hashPushToken(raw),
      label: "user-42",
      active: true,
    });

    const res = await request(app)
      .post("/ops/push/tokens")
      .set("Authorization", "Bearer test-token-123")
      .send({ token: raw, label: "user-42" });

    const expectedHash = hashPushToken(raw);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      tokenHash: expectedHash,
      label: "user-42",
      active: true,
    });
    expect(JSON.stringify(res.body)).not.toContain(raw);
    expect(mockPrisma.pushToken.upsert).toHaveBeenCalledWith({
      where: { network_token: { network: "testnet", token: expectedHash } },
      create: { network: "testnet", token: expectedHash, label: "user-42", active: true },
      update: { active: true, label: "user-42" },
    });
  });

  it("POST /ops/push/tokens resolves the request network", async () => {
    (mockPrisma.pushToken.upsert as any).mockResolvedValue({
      token: "hash",
      label: null,
      active: true,
    });
    const res = await request(app)
      .post("/ops/push/tokens?network=mainnet")
      .set("Authorization", "Bearer test-token-123")
      .send({ token: "ExponentPushToken[x]" });
    expect(res.status).toBe(200);
    expect(mockPrisma.pushToken.upsert.mock.calls[0][0].where.network_token.network).toBe("mainnet");
  });

  it("POST /ops/push/tokens rejects a missing token", async () => {
    const res = await request(app)
      .post("/ops/push/tokens")
      .set("Authorization", "Bearer test-token-123")
      .send({ label: "no token" });
    expect(res.status).toBe(400);
    expect(mockPrisma.pushToken.upsert).not.toHaveBeenCalled();
  });

  it("GET /ops/push/tickets returns 401 without an ops token", async () => {
    const res = await request(app).get("/ops/push/tickets");
    expect(res.status).toBe(401);
  });

  it("GET /ops/push/tickets returns 200 with a redacted recipient", async () => {
    const hash = hashPushToken("ExponentPushToken[abc]");
    (mockPrisma.pushTicket.findMany as any).mockResolvedValueOnce([
      {
        id: 1,
        network: "testnet",
        ticketId: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
        tokenHash: hash,
        message: { to: "<hashed:deadbeef…>", badge: 2 },
        status: "ok",
        details: null,
        createdAt: new Date("2025-01-01T00:00:00Z"),
        receiptAt: null,
        receipt: null,
      },
    ]);
    (mockPrisma.pushToken.findMany as any).mockResolvedValueOnce([{ token: hash, label: "alice" }]);

    const res = await request(app)
      .get("/ops/push/tickets")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(200);
    expect(res.body.tickets).toHaveLength(1);
    expect(res.body.tickets[0].message.to).toMatch(/^<hashed/);
    expect(res.body.tickets[0].tokenLabel).toBe("alice");
  });

  it("DELETE /ops/push/tokens/:tokenHash returns 400 for a non-hex hash", async () => {
    const res = await request(app)
      .delete("/ops/push/tokens/not-a-hex")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("tokenHash must be a 64-char hex string");
  });

  it("DELETE /ops/push/tokens/:tokenHash returns 404 when no row matches", async () => {
    (mockPrisma.pushToken.updateMany as any).mockResolvedValueOnce({ count: 0 });
    const res = await request(app)
      .delete("/ops/push/tokens/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("token not found");
  });

  it("DELETE /ops/push/tokens/:tokenHash deactivates the row by hash and network", async () => {
    const hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const res = await request(app)
      .delete(`/ops/push/tokens/${hash}?network=mainnet`)
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { network: "mainnet", token: hash },
      data: { active: false },
    });
  });
});

/**
 * #650: errors of this API look like { error, code }, and the spec makes `code`
 * required for the errors of /ops/push. Seven answers of the push routes sent
 * only `error`, so a program could not tell what went wrong without reading
 * the text. A bad message in a list also did not say which one it was.
 */
describe("push route errors carry a code (#650)", () => {
  let app: express.Application;
  const auth = ["Authorization", "Bearer test-token-123"] as const;
  const good = (n: number) => ({ to: `ExponentPushToken[${n}]`, title: `Msg ${n}` });

  beforeEach(() => {
    process.env.OPS_TOKEN = "test-token-123";
    process.env.NETWORKS = "testnet,mainnet";
    jest.clearAllMocks();
    (mockPrisma.pushToken.findMany as any).mockResolvedValue([]);
    (mockPrisma.pushToken.updateMany as any).mockResolvedValue({ count: 1 });
    app = makeApp();
  });

  afterEach(() => {
    delete process.env.OPS_TOKEN;
    delete process.env.NETWORKS;
  });

  /** The text the schema gives for this one message, without a position. */
  function schemaTextFor(message: unknown): string {
    const parsed = pushMessageSchema.safeParse(message);
    if (parsed.success) throw new Error("expected a bad message");
    return parsed.error.issues[0].message;
  }

  it("a bad message: 400, invalid_request, and the text as before", async () => {
    const bad = { title: "no to" };
    const res = await request(app).post("/ops/push").set(...auth).send(bad);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: schemaTextFor(bad), code: "invalid_request" });
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("a bad message in a list: 400, invalid_request, and its position", async () => {
    const bad = { title: "no to" };
    const res = await request(app).post("/ops/push").set(...auth).send([good(0), good(1), bad]);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: `message 2: ${schemaTextFor(bad)}`, code: "invalid_request" });
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it.each([
    ["first", 0],
    ["middle", 1],
    ["last", 2],
  ])("counts the position from 0: the %s of three is %i", async (_name, position) => {
    const bad = { to: "ExponentPushToken[x]", badge: -1 };
    const list: unknown[] = [good(0), good(1), good(2)];
    list[position] = bad;

    const res = await request(app).post("/ops/push").set(...auth).send(list);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toBe(`message ${position}: ${schemaTextFor(bad)}`);
  });

  it("names only the first bad message when two are bad", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set(...auth)
      .send([good(0), { title: "a" }, { title: "b" }]);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^message 1: /);
  });

  it("more than 100 messages: 400, invalid_request, and the text as before", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set(...auth)
      .send(Array.from({ length: 101 }, (_, i) => good(i)));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toContain("batch exceeds 100 messages");
    expect(Object.keys(res.body).sort()).toEqual(["code", "error"]);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("a bad token registration: 400, invalid_request", async () => {
    const res = await request(app).post("/ops/push/tokens").set(...auth).send({ label: "no token" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_request");
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error.length).toBeGreaterThan(0);
    expect(Object.keys(res.body).sort()).toEqual(["code", "error"]);
    expect(mockPrisma.pushToken.upsert).not.toHaveBeenCalled();
  });

  it("a bad hash: 400, invalid_request, and the text as before", async () => {
    const res = await request(app).delete("/ops/push/tokens/not-a-hash").set(...auth);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "tokenHash must be a 64-char hex string", code: "invalid_request" });
    expect(mockPrisma.pushToken.updateMany).not.toHaveBeenCalled();
  });

  it("an unknown token: 404, not_found, and the text as before", async () => {
    (mockPrisma.pushToken.updateMany as any).mockResolvedValue({ count: 0 });

    const res = await request(app).delete(`/ops/push/tokens/${"a".repeat(64)}`).set(...auth);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "token not found", code: "not_found" });
  });

  it("a good request is answered as before, with no code", async () => {
    const res = await request(app).post("/ops/push").set(...auth).send(good(0));

    expect(res.status).toBe(202);
    expect(res.body.ok).toBe(true);
    expect(res.body.code).toBeUndefined();
  });
});

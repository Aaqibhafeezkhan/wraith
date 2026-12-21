import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import {
  storeTicket,
  recordReceipt,
  listTickets,
  markTokenDeadByReceipt,
  registerToken,
  deactivateToken,
  pruneInactiveTokens,
  hashPushToken,
} from "../../push/store";
import { ExpoPushTicket, ExpoPushMessage } from "../../push/types";

// Mock DB + dependencies for push store tests.
jest.mock("../../db", () => ({
  prisma: {
    pushToken: {
      findMany: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    pushTicket: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([] as never),
      update: jest.fn(),
    },
  },
  getLastIndexedLedger: jest.fn<() => Promise<number>>().mockResolvedValue(1000),
}));

const { prisma: mockPrisma } = require("../../db");

function ticketRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    network: "testnet",
    ticketId: "ticket-1",
    tokenHash: "hash",
    message: { to: "<hashed:hash…>" },
    status: "ok",
    details: null,
    createdAt: new Date("2025-01-01T00:00:00Z"),
    receiptAt: null,
    receipt: null,
    ...overrides,
  };
}

describe("storeTicket", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.pushTicket.create.mockResolvedValue(ticketRow());
  });

  it("stores the SHA-256 token hash, never the raw token", async () => {
    const message: ExpoPushMessage = { to: "ExponentPushToken[abc]", title: "Hi", body: "hello" };
    const ticket: ExpoPushTicket = { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" };

    const result = await storeTicket("testnet", message, ticket);
    const expectedHash = hashPushToken(message.to);

    expect(result.tokenHash).toBe(expectedHash);
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(1);

    const data = mockPrisma.pushTicket.create.mock.calls[0][0].data;
    expect(data.tokenHash).toBe(expectedHash);
    expect(JSON.stringify(data.message)).not.toContain("ExponentPushToken[abc]");
    expect(JSON.stringify(data.message)).not.toContain("hello");
    expect(JSON.stringify(data.message)).not.toContain("Hi");
    expect(data.message).toEqual({ to: `<hashed:${expectedHash.slice(0, 8)}…>` });
  });

  it("keeps delivery metadata for audit", async () => {
    const message: ExpoPushMessage = {
      to: "ExponentPushToken[meta]",
      title: "secret title",
      body: "secret body",
      badge: 3,
      channelId: "alerts",
      priority: "high",
      ttl: 60,
    };
    await storeTicket("testnet", message, { status: "ok", id: "id-1" });

    const data = mockPrisma.pushTicket.create.mock.calls[0][0].data;
    expect(data.message).toEqual(
      expect.objectContaining({ badge: 3, channelId: "alerts", priority: "high", ttl: 60 }),
    );
    expect(data.message.title).toBeUndefined();
    expect(data.message.body).toBeUndefined();
  });

  it("persists an error ticket with details", async () => {
    const message: ExpoPushMessage = { to: "ExponentPushToken[def]" };
    const ticket: ExpoPushTicket = {
      status: "error",
      message: "bad token",
      details: { error: "DeviceNotRegistered" },
    };
    mockPrisma.pushTicket.create.mockResolvedValueOnce(
      ticketRow({ id: 2, network: "mainnet", ticketId: null, status: "error", details: { error: "DeviceNotRegistered" } }),
    );

    const result = await storeTicket("mainnet", message, ticket);
    expect(result.row.status).toBe("error");
    expect(result.row.details).toEqual({ error: "DeviceNotRegistered" });
  });
});

describe("recordReceipt", () => {
  it("stores the receipt but strips any echoed raw token", async () => {
    mockPrisma.pushTicket.update.mockResolvedValueOnce({ id: 1 });
    await recordReceipt(1, {
      status: "error",
      details: { error: "DeviceNotRegistered", expoPushToken: "ExponentPushToken[dead]" },
    });

    expect(mockPrisma.pushTicket.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        receiptAt: expect.any(Date),
        receipt: { status: "error", details: { error: "DeviceNotRegistered" } },
      },
    });
    const stored = mockPrisma.pushTicket.update.mock.calls[0][0].data.receipt;
    expect(JSON.stringify(stored)).not.toContain("ExponentPushToken");
  });
});

describe("markTokenDeadByReceipt", () => {
  it("deactivates the PushToken row whose stored hash equals the ticket hash", async () => {
    const tokenHash = hashPushToken("ExponentPushToken[dead]");
    mockPrisma.pushTicket.findUnique.mockResolvedValueOnce(
      ticketRow({ network: "mainnet", tokenHash }),
    );
    mockPrisma.pushToken.updateMany.mockResolvedValueOnce({ count: 1 });

    await markTokenDeadByReceipt(1);

    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { network: "mainnet", token: tokenHash },
      data: { active: false },
    });
  });

  it("does nothing when the ticket no longer exists", async () => {
    mockPrisma.pushTicket.findUnique.mockResolvedValueOnce(null);
    await markTokenDeadByReceipt(99);
    expect(mockPrisma.pushToken.updateMany).not.toHaveBeenCalled();
  });
});

describe("registerToken", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.pushToken.upsert.mockResolvedValue({
      token: "hash",
      label: "user-42",
      active: true,
    });
  });

  it("upserts the hash, not the raw token, and reactivates", async () => {
    const raw = "ExponentPushToken[register-me]";
    const registration = await registerToken("testnet", raw, "user-42");
    const expectedHash = hashPushToken(raw);

    expect(registration).toEqual({ tokenHash: expectedHash, label: "user-42", active: true });
    expect(mockPrisma.pushToken.upsert).toHaveBeenCalledWith({
      where: { network_token: { network: "testnet", token: expectedHash } },
      create: { network: "testnet", token: expectedHash, label: "user-42", active: true },
      update: { active: true, label: "user-42" },
    });
    expect(JSON.stringify(mockPrisma.pushToken.upsert.mock.calls[0][0])).not.toContain(raw);
  });

  it("does not clear an existing label when none is supplied", async () => {
    mockPrisma.pushToken.upsert.mockResolvedValueOnce({ token: "hash", label: "kept", active: true });
    await registerToken("testnet", "ExponentPushToken[no-label]");
    expect(mockPrisma.pushToken.upsert.mock.calls[0][0].update).toEqual({ active: true });
  });
});

describe("deactivateToken", () => {
  it("updates the row by its hash on the selected network", async () => {
    mockPrisma.pushToken.updateMany.mockResolvedValueOnce({ count: 1 });
    const hash = hashPushToken("ExponentPushToken[x]");
    const count = await deactivateToken("mainnet", hash);
    expect(count).toBe(1);
    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { network: "mainnet", token: hash },
      data: { active: false },
    });
  });
});

describe("pruneInactiveTokens", () => {
  it("deletes only inactive rows older than the cutoff", async () => {
    mockPrisma.pushToken.deleteMany.mockResolvedValueOnce({ count: 2 });
    const cutoff = new Date("2025-01-01T00:00:00Z");
    const count = await pruneInactiveTokens(cutoff);
    expect(count).toBe(2);
    expect(mockPrisma.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { active: false, updatedAt: { lt: cutoff } },
    });
  });
});

describe("listTickets", () => {
  it("resolves the label from the matching token hash and redacts the recipient", async () => {
    const hash = hashPushToken("ExponentPushToken[audit]");
    mockPrisma.pushTicket.findMany.mockResolvedValueOnce([
      ticketRow({ tokenHash: hash, message: { to: "<hashed:deadbeef…>" } }),
    ]);
    mockPrisma.pushToken.findMany.mockResolvedValueOnce([{ token: hash, label: "alice" }]);

    const tickets = await listTickets("testnet");
    expect(tickets).toHaveLength(1);
    expect(tickets[0].tokenLabel).toBe("alice");
    expect(tickets[0].message.to).toBe(`<hashed:${hash.slice(0, 8)}…>`);
    expect(mockPrisma.pushToken.findMany).toHaveBeenCalledWith({
      where: { network: "testnet", token: { in: [hash] } },
      select: { token: true, label: true },
    });
  });

  it("returns an empty page without querying tokens", async () => {
    mockPrisma.pushTicket.findMany.mockResolvedValueOnce([]);
    const tickets = await listTickets("testnet");
    expect(tickets).toEqual([]);
    expect(mockPrisma.pushToken.findMany).not.toHaveBeenCalled();
  });
});

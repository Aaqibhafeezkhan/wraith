import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { sendBatch } from "../../push/index";
import { chunkMessages } from "../../push/rateLimiter";
import type { ExpoPushMessage, ExpoPushTicket } from "../../push/types";
import { hashPushToken } from "../../push/store";

// Mock DB for send tests.
jest.mock("../../db", () => ({
  prisma: {
    pushToken: {
      findMany: jest.fn().mockResolvedValue([] as never),
      updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
    },
    pushTicket: {
      create: jest.fn(),
    },
  },
  getLastIndexedLedger: jest.fn<() => Promise<number>>().mockResolvedValue(1000),
}));

const { prisma: mockPrisma } = require("../../db");

function storedRow(network: string, message: ExpoPushMessage, ticket: ExpoPushTicket, id: number) {
  const tokenHash = hashPushToken(message.to);
  return {
    id,
    network,
    ticketId: ticket.id ?? null,
    tokenHash,
    message: { to: `<hashed:${tokenHash.slice(0, 8)}…>` },
    status: ticket.status,
    details: ticket.details ?? null,
    createdAt: new Date(),
    receiptAt: null,
    receipt: null,
  };
}

function fakeClient(ticketFactory: (messages: ExpoPushMessage[]) => ExpoPushTicket[]) {
  return {
    sendBatch: jest.fn(async (messages: ExpoPushMessage[]) => ticketFactory(messages)),
  } as unknown as Parameters<typeof sendBatch>[0];
}

describe("sendBatch (push/index.ts)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mockPrisma.pushToken.findMany as any).mockResolvedValue([]);
    (mockPrisma.pushToken.updateMany as any).mockResolvedValue({ count: 1 });
  });

  it("stores one PushTicket per message and returns results in order", async () => {
    const messages: ExpoPushMessage[] = [
      { to: "ExponentPushToken[aaa]", title: "A" },
      { to: "ExponentPushToken[bbb]", title: "B" },
    ];
    const tickets: ExpoPushTicket[] = [
      { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" },
      { status: "ok", id: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB" },
    ];
    (mockPrisma.pushTicket.create as any)
      .mockResolvedValueOnce(storedRow("testnet", messages[0], tickets[0], 1))
      .mockResolvedValueOnce(storedRow("testnet", messages[1], tickets[1], 2));

    const client = fakeClient(() => tickets);
    const results = await sendBatch(client, messages, "testnet");

    expect(results).toHaveLength(2);
    expect(results[0].ok).toBe(true);
    expect(results[0].ticket.id).toBe(tickets[0].id);
    expect(results[1].ok).toBe(true);
    expect(results[1].index).toBe(1);
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(2);
  });

  it("skips registered tokens marked inactive without calling Expo", async () => {
    const messages: ExpoPushMessage[] = [
      { to: "ExponentPushToken[dead]" },
      { to: "ExponentPushToken[live]" },
    ];
    (mockPrisma.pushToken.findMany as any).mockResolvedValueOnce([
      { token: hashPushToken("ExponentPushToken[dead]"), label: null, active: false },
      { token: hashPushToken("ExponentPushToken[live]"), label: null, active: true },
    ]);
    (mockPrisma.pushTicket.create as any).mockResolvedValueOnce(
      storedRow("testnet", messages[1], { status: "ok", id: "live-ticket" }, 10),
    );

    const client = fakeClient((sent) => sent.map((_, i) => ({ status: "ok", id: `t-${i}` })));
    const results = await sendBatch(client, messages, "testnet");

    expect(results[0]).toEqual(
      expect.objectContaining({ ok: false, index: 0, error: "DeviceNotRegistered" }),
    );
    expect(results[1].ok).toBe(true);
    expect(client.sendBatch).toHaveBeenCalledTimes(1);
    expect(client.sendBatch).toHaveBeenCalledWith([messages[1]]);
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.pushTicket.create.mock.calls[0][0].data.tokenHash).toBe(
      hashPushToken(messages[1].to),
    );
  });

  it("stores error tickets and returns ok=false", async () => {
    const messages: ExpoPushMessage[] = [{ to: "ExponentPushToken[err]" }];
    const ticket: ExpoPushTicket = {
      status: "error",
      message: "bad token",
      details: { error: "InvalidCredentials" },
    };
    (mockPrisma.pushTicket.create as any).mockResolvedValueOnce(storedRow("testnet", messages[0], ticket, 3));

    const results = await sendBatch(fakeClient(() => [ticket]), messages, "testnet");
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe("InvalidCredentials");
    expect(mockPrisma.pushToken.updateMany).not.toHaveBeenCalled();
  });

  it("deactivates the exact hashed token on DeviceNotRegistered", async () => {
    const messages: ExpoPushMessage[] = [{ to: "ExponentPushToken[dead]" }];
    const ticket: ExpoPushTicket = {
      status: "error",
      details: { error: "DeviceNotRegistered" },
    };
    (mockPrisma.pushTicket.create as any).mockResolvedValueOnce(storedRow("testnet", messages[0], ticket, 4));

    const results = await sendBatch(fakeClient(() => [ticket]), messages, "testnet");
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe("DeviceNotRegistered");
    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { network: "testnet", token: hashPushToken(messages[0].to) },
      data: { active: false },
    });
  });

  it("does not mark the token inactive for other error codes", async () => {
    const messages: ExpoPushMessage[] = [{ to: "ExponentPushToken[other]" }];
    const ticket: ExpoPushTicket = {
      status: "error",
      details: { error: "InvalidCredentials" },
    };
    (mockPrisma.pushTicket.create as any).mockResolvedValueOnce(storedRow("testnet", messages[0], ticket, 5));

    await sendBatch(fakeClient(() => [ticket]), messages, "testnet");
    expect(mockPrisma.pushToken.updateMany).not.toHaveBeenCalled();
  });

  it("handles an empty message set gracefully", async () => {
    const client = fakeClient(() => []);
    const results = await sendBatch(client, [], "testnet");
    expect(results).toHaveLength(0);
    expect(client.sendBatch).not.toHaveBeenCalled();
    expect(mockPrisma.pushTicket.create).not.toHaveBeenCalled();
  });

  it("respects the batch size cap by chunking", async () => {
    const messages: ExpoPushMessage[] = Array.from({ length: 250 }, (_, i) => ({
      to: `ExponentPushToken[${i}]`,
      title: `Msg ${i}`,
    }));

    let rowId = 1000;
    (mockPrisma.pushTicket.create as any).mockImplementation(async (args: any) => ({
      id: rowId++,
      network: args.data.network,
      ticketId: null,
      tokenHash: args.data.tokenHash,
      message: args.data.message,
      status: "ok",
      details: null,
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    }));

    const client = fakeClient((sent) => sent.map((_, i) => ({ status: "ok", id: `ticket-${i}` })));
    const chunks = chunkMessages(messages);
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);

    const results = await sendBatch(client, messages, "testnet");
    expect(results).toHaveLength(250);
    expect(client.sendBatch).toHaveBeenCalledTimes(3);
    expect((client.sendBatch as jest.Mock).mock.calls.map((call: any[]) => call[0].length)).toEqual([
      100, 100, 50,
    ]);
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(250);
  });

  it("persists an earlier chunk when a later chunk fails", async () => {
    const messages: ExpoPushMessage[] = Array.from({ length: 150 }, (_, i) => ({
      to: `ExponentPushToken[${i}]`,
    }));
    (mockPrisma.pushTicket.create as any).mockResolvedValueOnce({
      id: 1,
      network: "testnet",
      ticketId: "ticket-0",
      tokenHash: hashPushToken(messages[0].to),
      message: { to: "<hashed:deadbeef…>" },
      status: "ok",
      details: null,
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });

    let call = 0;
    const client = {
      sendBatch: jest.fn(async (batch: ExpoPushMessage[]) => {
        call++;
        if (call === 1) return batch.map((_, i) => ({ status: "ok", id: `t-${i}` }));
        throw new Error("network timeout");
      }),
    } as unknown as Parameters<typeof sendBatch>[0];

    await expect(sendBatch(client, messages, "testnet")).rejects.toThrow("network timeout");
    expect(client.sendBatch).toHaveBeenCalledTimes(2);
    // The 100 tickets from the first chunk were written before the failure.
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(100);
  });
});

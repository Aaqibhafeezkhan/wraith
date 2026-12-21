import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { createReceiptScheduler } from "../../push/scheduler";
import type { ExpoClient } from "../../push/expoClient";

// Mock DB so the scheduler doesn't try to connect to a real database.
jest.mock("../../db", () => ({
  prisma: {
    pushTicket: {
      findMany: jest.fn().mockResolvedValue([] as never),
      findUnique: jest.fn().mockResolvedValue(null as never),
      update: jest.fn().mockResolvedValue({ id: 1 } as never),
      updateMany: jest.fn().mockResolvedValue({ count: 0 } as never),
    },
    pushToken: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 } as never),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 } as never),
    },
  },
}));

const { prisma: mockPrisma } = require("../../db");

type ReceiptData = Record<string, { status: string; details?: { error?: string; expoPushToken?: string } }>;

function makeOverdueTicket(id: number, ticketId: string | null, network = "testnet") {
  return {
    id,
    network,
    ticketId,
    createdAt: new Date(Date.now() - 20 * 60 * 1000), // 20 minutes ago (> 15 min threshold)
    receipt: null as null,
  };
}

function mockGetReceipts(resolves: ReceiptData) {
  return jest.fn((_ticketIds: string[]) => Promise.resolve({ data: resolves })) as jest.Mock;
}

function receiptUpdates() {
  return mockPrisma.pushTicket.updateMany.mock.calls.map((call: any[]) => call[0]);
}

describe("createReceiptScheduler", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([]);
    (mockPrisma.pushTicket.update as any).mockResolvedValue({ id: 1 });
    (mockPrisma.pushTicket.updateMany as any).mockResolvedValue({ count: 0 });
    (mockPrisma.pushTicket.findUnique as any).mockResolvedValue(null);
    (mockPrisma.pushToken.updateMany as any).mockResolvedValue({ count: 1 });
    (mockPrisma.pushToken.deleteMany as any).mockResolvedValue({ count: 0 });
  });

  it("returns a scheduler with start and stop", () => {
    const scheduler = createReceiptScheduler(
      { getReceipts: mockGetReceipts({}) } as unknown as ExpoClient,
      1000,
    );
    expect(typeof scheduler.start).toBe("function");
    expect(typeof scheduler.stop).toBe("function");
    scheduler.start();
    scheduler.stop();
  });

  it("polls up to 1000 receipts and narrows to pollable tickets", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    const client = { getReceipts: mockGetReceipts({ "ticket-1": { status: "ok" } }) } as unknown as ExpoClient;

    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(client.getReceipts).toHaveBeenCalledWith(["ticket-1"]);
    const query = mockPrisma.pushTicket.findMany.mock.calls[0][0];
    expect(query.take).toBe(1000);
    expect(query.where.ticketId).toEqual({ not: null });
    expect(query.where.createdAt.gt).toBeInstanceOf(Date);
    expect(query.where.createdAt.lt).toBeInstanceOf(Date);
    scheduler.stop();
  });

  it("batches more than 1000 matching tickets into 1000-ticket requests", async () => {
    const tickets = Array.from({ length: 1500 }, (_, i) => makeOverdueTicket(i + 1, `ticket-${i}`));
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue(tickets);
    const client = { getReceipts: mockGetReceipts({}) } as unknown as ExpoClient;

    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(client.getReceipts).toHaveBeenCalledTimes(2);
    expect((client.getReceipts as jest.Mock).mock.calls.map((call: any[]) => call[0].length)).toEqual([
      1000, 500,
    ]);
    scheduler.stop();
  });

  it("settles expired tickets and tickets with no ticketId", async () => {
    const client = { getReceipts: mockGetReceipts({}) } as unknown as ExpoClient;

    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const updates = receiptUpdates();
    expect(
      updates.some((update: any) => update.data.receipt?.details?.error === "ReceiptExpired"),
    ).toBe(true);
    const noTicket = updates.find(
      (update: any) => update.data.receipt?.details?.error === "NoTicketId",
    );
    expect(noTicket.where.ticketId).toBeNull();
    expect(noTicket.data.receiptAt).toBeInstanceOf(Date);
    scheduler.stop();
  });

  it("records receipts and strips any raw token echoed in details", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    const client = {
      getReceipts: mockGetReceipts({
        "ticket-1": { status: "ok", details: { expoPushToken: "ExponentPushToken[abc]" } },
      }),
    } as unknown as ExpoClient;

    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mockPrisma.pushTicket.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        receiptAt: expect.any(Date),
        receipt: { status: "ok", details: {} },
      },
    });
    scheduler.stop();
  });

  it("marks the token inactive when the receipt is DeviceNotRegistered", async () => {
    const tokenHash = "a".repeat(64);
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    (mockPrisma.pushTicket.findUnique as any).mockResolvedValue({
      id: 1,
      network: "testnet",
      ticketId: "ticket-1",
      tokenHash,
      message: { to: "<hashed:aaaaaaaa…>" },
      status: "error",
      details: { error: "DeviceNotRegistered" },
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });
    const client = {
      getReceipts: mockGetReceipts({
        "ticket-1": { status: "error", details: { error: "DeviceNotRegistered" } },
      }),
    } as unknown as ExpoClient;

    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { network: "testnet", token: tokenHash },
      data: { active: false },
    });
    expect(mockPrisma.pushTicket.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        receiptAt: expect.any(Date),
        receipt: expect.objectContaining({
          status: "error",
          details: { error: "DeviceNotRegistered" },
        }),
      },
    });
    scheduler.stop();
  });

  it("prunes inactive tokens older than the retention window", async () => {
    const client = { getReceipts: mockGetReceipts({}) } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mockPrisma.pushToken.deleteMany).toHaveBeenCalledWith({
      where: { active: false, updatedAt: { lt: expect.any(Date) } },
    });
    scheduler.stop();
  });

  it("does not start a second interval if start is called twice", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    const client = { getReceipts: mockGetReceipts({ "ticket-1": { status: "ok" } }) } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.getReceipts).toHaveBeenCalledTimes(1);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.getReceipts).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("does nothing when there are no overdue tickets", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([]);
    const client = { getReceipts: mockGetReceipts({}) } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.getReceipts).not.toHaveBeenCalled();
    scheduler.stop();
  });
});

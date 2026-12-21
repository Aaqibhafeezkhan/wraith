import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { ExpoClient, ExpoSendError } from "../../push/expoClient";

function okResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: () => Promise.resolve({ data }),
  } as unknown as Response;
}

function failingResponse(status: number): Response {
  return {
    ok: false,
    status,
    statusText: "Error",
    json: () => Promise.resolve({}),
  } as unknown as Response;
}

describe("ExpoClient", () => {
  beforeEach(() => {
    delete process.env.EXPO_ACCESS_TOKEN;
    delete process.env.EXPO_REQUEST_TIMEOUT_MS;
  });

  it("exposes sendOne, sendBatch and getReceipts", () => {
    const client = new ExpoClient();
    expect(typeof client.sendOne).toBe("function");
    expect(typeof client.sendBatch).toBe("function");
    expect(typeof client.getReceipts).toBe("function");
  });

  it("always sends a JSON array, even for one message", async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(okResponse([{ status: "ok", id: "abc" }]));
    const client = new ExpoClient({ fetchImpl });

    await client.sendBatch([{ to: "ExponentPushToken[single]" }]);

    const body = JSON.parse(String(fetchImpl.mock.calls[0][1].body));
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);
    expect(body[0].to).toBe("ExponentPushToken[single]");
  });

  it("normalises a single ticket object returned as data", async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(okResponse({ status: "ok", id: "single-ticket" }));
    const client = new ExpoClient({ fetchImpl });

    const tickets = await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    expect(tickets).toEqual([{ status: "ok", id: "single-ticket" }]);
  });

  it("rejects a message over Expo's 4 KiB payload limit without calling fetch", async () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>();
    const client = new ExpoClient({ fetchImpl });

    await expect(
      client.sendBatch([{ to: "ExponentPushToken[big]", body: "x".repeat(5000) }]),
    ).rejects.toMatchObject({ name: "ExpoSendError", statusCode: 413 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends the EXPO_ACCESS_TOKEN as a Bearer header on send and receipts", async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(okResponse([{ status: "ok", id: "abc" }]))
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ data: {} }) } as unknown as Response);
    const client = new ExpoClient({ fetchImpl, accessToken: "secret-expo-token" });

    await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    await client.getReceipts(["ticket-1"]);

    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe(
      "Bearer secret-expo-token",
    );
    expect((fetchImpl.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe(
      "Bearer secret-expo-token",
    );
  });

  it("aborts a request that exceeds its timeout", async () => {
    const fetchImpl = jest.fn((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    const client = new ExpoClient({ fetchImpl, timeoutMs: 20 });

    await expect(client.sendBatch([{ to: "ExponentPushToken[slow]" }])).rejects.toMatchObject({
      name: "ExpoSendError",
      statusCode: 408,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("ExpoClient retry behaviour", () => {
  beforeEach(() => {
    delete process.env.EXPO_ACCESS_TOKEN;
    delete process.env.EXPO_REQUEST_TIMEOUT_MS;
  });

  it("throws ExpoSendError on non-retryable 400", async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(failingResponse(400));
    const client = new ExpoClient({ fetchImpl });
    await expect(client.sendBatch([{ to: "ExponentPushToken[x]" }])).rejects.toThrow(ExpoSendError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws ExpoSendError on non-retryable 401", async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(failingResponse(401));
    const client = new ExpoClient({ fetchImpl });
    await expect(client.sendBatch([{ to: "ExponentPushToken[x]" }])).rejects.toThrow(ExpoSendError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries on 429 until a success", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      callCount++;
      if (callCount <= 3) return failingResponse(429);
      return okResponse([{ status: "ok", id: "abc" }]);
    });
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].status).toBe("ok");
    expect(callCount).toBeGreaterThan(1);
  }, 20000);

  it("retries a ticket-level MessageRateExceeded", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      callCount++;
      if (callCount === 1) {
        return okResponse([{ status: "error", details: { error: "MessageRateExceeded" } }]);
      }
      return okResponse([{ status: "ok", id: "abc" }]);
    });
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    expect(callCount).toBe(2);
    expect(tickets[0].status).toBe("ok");
  }, 10000);

  it("resends only the rate-limited message, not the ones already accepted", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>(async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) {
        return okResponse([
          { status: "ok", id: "first" },
          { status: "error", details: { error: "MessageRateExceeded" } },
          { status: "ok", id: "third" },
        ]);
      }
      return okResponse([{ status: "ok", id: "second" }]);
    });
    const client = new ExpoClient({ fetchImpl });
    const messages = [
      { to: "ExponentPushToken[a]" },
      { to: "ExponentPushToken[b]" },
      { to: "ExponentPushToken[c]" },
    ];

    const tickets = await client.sendBatch(messages);

    // The retry carries the one limited message. Sending all three again would
    // deliver a second notification to the two devices already accepted.
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual([messages[1]]);
    // And the tickets still line up with the messages they answer.
    expect(tickets.map((t) => t.id)).toEqual(["first", "second", "third"]);
  }, 10000);

  it("retries on 5xx", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      callCount++;
      if (callCount === 1) return failingResponse(503);
      return okResponse([{ status: "ok", id: "abc" }]);
    });
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].status).toBe("ok");
    expect(callCount).toBeGreaterThan(1);
  });

  it("returns tickets in the same order as messages", async () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(
      okResponse([
        { status: "ok", id: "a" },
        { status: "error", message: "bad", details: { error: "DeviceNotRegistered" } },
      ]),
    );
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([
      { to: "ExponentPushToken[first]" },
      { to: "ExponentPushToken[second]" },
    ]);
    expect(tickets).toHaveLength(2);
    expect(tickets[0].status).toBe("ok");
    expect(tickets[1].status).toBe("error");
  });

  it("throws when ticket count does not match message count", async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(okResponse([{ status: "ok", id: "a" }]));
    const client = new ExpoClient({ fetchImpl });
    await expect(
      client.sendBatch([{ to: "ExponentPushToken[a]" }, { to: "ExponentPushToken[b]" }]),
    ).rejects.toThrow(/expected 2 tickets, got 1/);
  });
});

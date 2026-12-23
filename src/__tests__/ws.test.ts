/**
 * Tests for the plain-WebSocket server in src/ws.ts (#407, #408).
 *
 * Every test drives the real {@link attachWebSocketServer} on a real HTTP
 * server (ephemeral port) with a real `ws` client — no re-implementation of
 * the connection handler, so a regression in src/ws.ts cannot be masked by a
 * copy of the same logic in the test.
 *
 * Backpressure: the client socket is paused and large transfers are emitted
 * synchronously.  Because the emit loop never yields to the event loop, the
 * server socket's writable buffer cannot drain between sends, so
 * `bufferedAmount` deterministically passes MAX_BUFFERED_BYTES and the next
 * matching transfer must close the subscriber with 1013.
 *
 * Heartbeat: Jest fake timers fake only setInterval/clearInterval
 * (`doNotFake` everything else), so the heartbeat tick is advanced manually
 * while real socket I/O, ping/pong frames and polling run on real timers.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import { createServer, type Server } from "http";
import WebSocket from "ws";
import { transferEmitter, type TransferEvent } from "../events";
import {
  attachWebSocketServer,
  heartbeatIntervalMs,
  MAX_HEARTBEAT_INTERVAL_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  type WebSocketServerHandle,
} from "../ws";
import { registry } from "../metrics";

// ── Harness ────────────────────────────────────────────────────────────────

const ADDR = "GRECV";
const OTHER = "GOTHER";

interface Client {
  ws: WebSocket;
  /** Raw message payloads, in arrival order. */
  messages: string[];
  /** Number of ping frames the client has received from the server. */
  pings: number;
  /** Resolves with the close code/reason once the socket closes. */
  closed: Promise<{ code: number; reason: string }>;
  /** Pause/resume reading from the underlying TCP socket. */
  pause(): void;
  resume(): void;
}

interface Harness {
  server: Server;
  handle: WebSocketServerHandle;
  url: string;
  clients: Client[];
  connect(path: string): Promise<Client>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Poll `cond` on real timers until it holds or `timeoutMs` elapses. */
async function waitFor(cond: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

async function startHarness(): Promise<Harness> {
  // Listener baseline before this harness exists; close() waits to return to
  // it so one test's socket cleanup cannot leak into the next test's counts.
  const baselineListeners = listenerCount();
  const server = createServer();
  const handle = attachWebSocketServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const clients: Client[] = [];
  return {
    server,
    handle,
    url: `ws://127.0.0.1:${port}`,
    clients,
    connect(path: string): Promise<Client> {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const client: Client = {
        ws,
        messages: [],
        pings: 0,
        closed: new Promise((resolve) => {
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        }),
        pause() {
          (ws as unknown as { _socket?: { pause(): void } })._socket?.pause();
        },
        resume() {
          (ws as unknown as { _socket?: { resume(): void } })._socket?.resume();
        },
      };
      // Attach collectors synchronously, before "open": a socket the server
      // rejects (bad network selector) can deliver its close frame in the
      // same chunk as the handshake response.
      ws.on("message", (data) => client.messages.push(data.toString()));
      ws.on("ping", () => { client.pings++; });
      clients.push(client);
      return new Promise((resolve, reject) => {
        ws.once("open", () => resolve(client));
        ws.once("error", reject);
      });
    },
    async close(): Promise<void> {
      handle.close();
      for (const c of clients) {
        c.resume();
        c.ws.terminate();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await waitFor(
        () => listenerCount() <= baselineListeners,
        "harness listeners cleaned up",
      );
    },
  };
}

function makeTransfer(overrides: Partial<TransferEvent> = {}): TransferEvent {
  return {
    contractId: "CTOKEN",
    eventType: "transfer",
    fromAddress: "GSENDER",
    toAddress: ADDR,
    amount: "10000000",
    ledger: 100,
    ledgerClosedAt: new Date("2025-01-01T00:00:00Z"),
    txHash: "txhash",
    eventId: "ev-1",
    network: "testnet",
    ...overrides,
  };
}

function emit(overrides: Partial<TransferEvent> = {}): void {
  transferEmitter.emit("transfer:new", makeTransfer(overrides));
}

const listenerCount = () => transferEmitter.listenerCount("transfer:new");

/** Await a client's close frame, failing clearly if the server never closes it. */
async function awaitClose(client: Client, what: string): Promise<{ code: number; reason: string }> {
  return Promise.race([
    client.closed,
    sleep(3_000).then(() => {
      throw new Error(`timed out waiting for ${what}: server did not close the socket`);
    }),
  ]);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("attachWebSocketServer (real sockets)", () => {
  const originalEnv = { ...process.env };
  let harness: Harness | undefined;

  beforeEach(() => {
    process.env.NETWORKS = "testnet,mainnet";
    process.env.STELLAR_NETWORK = "testnet";
    delete process.env.WS_HEARTBEAT_INTERVAL_MS;
    registry.resetMetrics();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await harness?.close();
    harness = undefined;
    process.env = { ...originalEnv };
  });

  it("sends matching transfers to a subscriber that is keeping up", async () => {
    harness = await startHarness();
    const client = await harness.connect(`/subscribe/${ADDR}`);

    emit({ eventId: "ev-1" });
    emit({ eventId: "ev-2", fromAddress: ADDR, toAddress: OTHER });

    await waitFor(() => client.messages.length === 2, "two transfers");
    const [first, second] = client.messages.map((m) => JSON.parse(m));
    expect(first.eventId).toBe("ev-1");
    expect(first.toAddress).toBe(ADDR);
    expect(first.displayAmount).toBe("1.0000000");
    expect(second.eventId).toBe("ev-2");
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes a saturated subscriber with 1013 and counts it by reason (#407)", async () => {
    harness = await startHarness();
    const listenersBefore = listenerCount();
    const client = await harness.connect(`/subscribe/${ADDR}`);
    await waitFor(() => listenerCount() === listenersBefore + 1, "listener registered");

    // Stop reading, then flood synchronously: the server's send buffer
    // cannot drain inside a synchronous loop, so bufferedAmount passes
    // MAX_BUFFERED_BYTES (1_000_000) after ~11 of these ~100 KB payloads
    // and the next matching transfer must trigger the slow-subscriber close.
    client.pause();
    const bigEventId = "x".repeat(100_000);
    for (let i = 0; i < 60; i++) emit({ eventId: `${i}-${bigEventId}` });

    // Let the client read again so it can observe the queued close frame.
    client.resume();
    const { code, reason } = await awaitClose(client, "1013 slow-subscriber close");
    expect(code).toBe(1013);
    expect(reason).toMatch(/buffer exceeded/i);

    // The emitter listener is gone, so the dead subscriber stops costing
    // work on every subsequent transfer.
    await waitFor(() => listenerCount() === listenersBefore, "listener removed after 1013");

    const metrics = await registry.getMetricsAsJSON();
    const counter = metrics.find((m) => m.name === "wraith_ws_slow_subscribers_total");
    expect(counter?.values).toHaveLength(1);
    expect(counter?.values[0]?.value).toBe(1);
    expect(counter?.values[0]?.labels).toEqual({ reason: "buffer_exceeded" });
    // The old unlabelled name must not linger alongside the new one.
    expect(metrics.find((m) => m.name === "ws_slow_subscribers_total")).toBeUndefined();
  });

  it("does not forward transfers for a different address", async () => {
    harness = await startHarness();
    const client = await harness.connect(`/subscribe/${ADDR}`);

    emit({ fromAddress: OTHER, toAddress: "GTHIRD", eventId: "not-for-you" });
    await sleep(50);
    expect(client.messages).toHaveLength(0);

    // The socket is still live and filtered, not silently dead.
    emit({ eventId: "for-you" });
    await waitFor(() => client.messages.length === 1, "matching transfer");
    expect(JSON.parse(client.messages[0]).eventId).toBe("for-you");
  });

  it("does not forward transfers on the wrong network", async () => {
    harness = await startHarness();
    const client = await harness.connect(`/subscribe/${ADDR}?network=mainnet`);

    emit({ network: "testnet", eventId: "testnet-row" });
    await sleep(50);
    expect(client.messages).toHaveLength(0);

    emit({ network: "mainnet", eventId: "mainnet-row" });
    await waitFor(() => client.messages.length === 1, "mainnet transfer");
    expect(JSON.parse(client.messages[0]).eventId).toBe("mainnet-row");
  });

  it("closes an invalid network selector with 1008, not 1013", async () => {
    harness = await startHarness();
    const listenersBefore = listenerCount();
    const client = await harness.connect(`/subscribe/${ADDR}?network=mainet`);

    const { code, reason } = await awaitClose(client, "1008 invalid-selector close");
    expect(code).toBe(1008);
    expect(reason).toMatch(/invalid network/i);
    // A rejected selector never registers an emitter listener.
    expect(listenerCount()).toBe(listenersBefore);
  });

  it("removes the emitter listener after a graceful close", async () => {
    harness = await startHarness();
    const listenersBefore = listenerCount();
    const client = await harness.connect(`/subscribe/${ADDR}`);
    await waitFor(() => listenerCount() === listenersBefore + 1, "listener registered");

    client.ws.close();
    await awaitClose(client, "graceful close");

    await waitFor(() => listenerCount() === listenersBefore, "listener removed after close");
    // Emitting after disconnect must not throw or reach the closed socket.
    expect(() => emit()).not.toThrow();
    await sleep(30);
    expect(client.messages).toHaveLength(0);
  });

  it("removes the emitter listener after an abrupt disconnect (error path)", async () => {
    harness = await startHarness();
    const listenersBefore = listenerCount();
    const client = await harness.connect(`/subscribe/${ADDR}`);
    await waitFor(() => listenerCount() === listenersBefore + 1, "listener registered");

    // Destroy the TCP connection without a close frame: the server socket
    // surfaces this as an error/close and its listener must be removed.
    client.ws.terminate();
    await awaitClose(client, "abrupt-disconnect close");

    await waitFor(
      () => listenerCount() === listenersBefore,
      "listener removed after abrupt disconnect",
    );
    expect(() => emit()).not.toThrow();
  });
});

// ── Heartbeat (#408) ───────────────────────────────────────────────────────

/**
 * Fake only the interval timers.  The heartbeat tick is then advanced by
 * hand, while socket I/O and the test's own polling keep real timers.
 */
function fakeIntervalTimersOnly(): void {
  jest.useFakeTimers({
    doNotFake: [
      "setTimeout",
      "clearTimeout",
      "setImmediate",
      "clearImmediate",
      "Date",
      "nextTick",
      "queueMicrotask",
      "performance",
      "hrtime",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "Temporal",
    ],
  });
}

describe("heartbeat (#408)", () => {
  const originalEnv = { ...process.env };
  let harness: Harness | undefined;

  beforeEach(() => {
    process.env.NETWORKS = "testnet,mainnet";
    process.env.STELLAR_NETWORK = "testnet";
    // The floor value: the fastest interval the server will honour.
    process.env.WS_HEARTBEAT_INTERVAL_MS = String(MIN_HEARTBEAT_INTERVAL_MS);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await harness?.close();
    harness = undefined;
    process.env = { ...originalEnv };
  });

  it("keeps a client that answers pings with pongs", async () => {
    fakeIntervalTimersOnly();
    harness = await startHarness();
    const listenersBefore = listenerCount();
    const client = await harness.connect(`/subscribe/${ADDR}`);
    await waitFor(() => listenerCount() === listenersBefore + 1, "listener registered");

    // Tick 1: server pings; the real ws client auto-pongs.
    jest.advanceTimersByTime(MIN_HEARTBEAT_INTERVAL_MS);
    await waitFor(() => client.pings === 1, "first ping");
    await sleep(50); // let the pong reach the server before the next tick

    // Tick 2: pong was seen, so the server pings again instead of killing.
    jest.advanceTimersByTime(MIN_HEARTBEAT_INTERVAL_MS);
    await waitFor(() => client.pings === 2, "second ping");
    await sleep(50);

    // Tick 3: still alive, still subscribed, still receiving transfers.
    jest.advanceTimersByTime(MIN_HEARTBEAT_INTERVAL_MS);
    await waitFor(() => client.pings === 3, "third ping");
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
    expect(listenerCount()).toBe(listenersBefore + 1);

    emit({ eventId: "still-alive" });
    await waitFor(() => client.messages.length === 1, "transfer after heartbeats");
    expect(JSON.parse(client.messages[0]).eventId).toBe("still-alive");
  });

  it("terminates a client that misses a pong and removes its listener", async () => {
    fakeIntervalTimersOnly();
    harness = await startHarness();
    const listenersBefore = listenerCount();
    const client = await harness.connect(`/subscribe/${ADDR}`);
    await waitFor(() => listenerCount() === listenersBefore + 1, "listener registered");

    // A paused client never processes the ping, so it never pongs — the
    // half-open connection the heartbeat exists to reap.
    client.pause();

    // Tick 1: ping sent (unseen by the paused client), socket marked.
    jest.advanceTimersByTime(MIN_HEARTBEAT_INTERVAL_MS);
    await sleep(50);
    expect(listenerCount()).toBe(listenersBefore + 1);

    // Tick 2: no pong since the ping — server terminates the socket and
    // the close handler removes its emitter listener.
    jest.advanceTimersByTime(MIN_HEARTBEAT_INTERVAL_MS);
    await waitFor(
      () => listenerCount() === listenersBefore,
      "listener removed after missed pong",
    );

    // The client observes the abnormal closure once it reads again.
    client.resume();
    const { code } = await awaitClose(client, "missed-pong termination");
    expect(code).toBe(1006);
  });

  it("handle.close() stops the heartbeat", async () => {
    fakeIntervalTimersOnly();
    harness = await startHarness();
    const client = await harness.connect(`/subscribe/${ADDR}`);

    harness.handle.close();
    jest.advanceTimersByTime(MIN_HEARTBEAT_INTERVAL_MS * 10);
    await sleep(50);

    expect(client.pings).toBe(0);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });
});

// ── Heartbeat interval parsing / floor ─────────────────────────────────────

describe("heartbeatIntervalMs", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("defaults to 30s when unset, invalid, or non-positive", () => {
    delete process.env.WS_HEARTBEAT_INTERVAL_MS;
    expect(heartbeatIntervalMs()).toBe(30_000);
    process.env.WS_HEARTBEAT_INTERVAL_MS = "not-a-number";
    expect(heartbeatIntervalMs()).toBe(30_000);
    process.env.WS_HEARTBEAT_INTERVAL_MS = "0";
    expect(heartbeatIntervalMs()).toBe(30_000);
    process.env.WS_HEARTBEAT_INTERVAL_MS = "-5000";
    expect(heartbeatIntervalMs()).toBe(30_000);
  });

  it("clamps values below the floor up to MIN_HEARTBEAT_INTERVAL_MS", () => {
    process.env.WS_HEARTBEAT_INTERVAL_MS = "1";
    expect(heartbeatIntervalMs()).toBe(MIN_HEARTBEAT_INTERVAL_MS);
    process.env.WS_HEARTBEAT_INTERVAL_MS = String(MIN_HEARTBEAT_INTERVAL_MS - 1);
    expect(heartbeatIntervalMs()).toBe(MIN_HEARTBEAT_INTERVAL_MS);
  });

  it("honours values at or above the floor", () => {
    process.env.WS_HEARTBEAT_INTERVAL_MS = String(MIN_HEARTBEAT_INTERVAL_MS);
    expect(heartbeatIntervalMs()).toBe(MIN_HEARTBEAT_INTERVAL_MS);
    process.env.WS_HEARTBEAT_INTERVAL_MS = "5000";
    expect(heartbeatIntervalMs()).toBe(5_000);
  });
});

// ── Heartbeat interval: text that is not a whole number (#649) ──────────────
//
// The setting was read with parseInt, which stops at the first letter. "30s"
// became 30, the floor made it 1000, and an operator who wanted 30 seconds got
// one second with no warning.

describe("heartbeatIntervalMs with a setting that is not a whole number (#649)", () => {
  const originalEnv = { ...process.env };
  let warn: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    process.env = { ...originalEnv };
  });

  it.each([
    ["a number with a unit", "30s"],
    ["a decimal", "1.5"],
    ["one above the largest timer delay", "2147483648"],
    ["a very large number", "99999999999999999999"],
    ["a number with a letter suffix", "10k"],
    ["an exponent", "3e4"],
    ["a decimal that is a whole number", "30000.0"],
    ["hexadecimal", "0x7530"],
    ["text", "not-a-number"],
  ])("gives 30000 and one warning for %s", (_name, value) => {
    process.env.WS_HEARTBEAT_INTERVAL_MS = value;

    expect(heartbeatIntervalMs()).toBe(30_000);

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain("WS_HEARTBEAT_INTERVAL_MS");
    expect(message).toContain(JSON.stringify(value));
    expect(message).toContain("using default 30000");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["only spaces", "   "],
  ])("gives 30000 and no warning when the setting is %s", (_name, value) => {
    if (value === undefined) delete process.env.WS_HEARTBEAT_INTERVAL_MS;
    else process.env.WS_HEARTBEAT_INTERVAL_MS = value;

    expect(heartbeatIntervalMs()).toBe(30_000);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["0", 30_000],
    ["-5000", 30_000],
    ["1", MIN_HEARTBEAT_INTERVAL_MS],
    ["999", MIN_HEARTBEAT_INTERVAL_MS],
    ["1000", 1_000],
    ["30000", 30_000],
    [" 45000 ", 45_000],
  ])("keeps today's rule for %j, with no warning", (value, expected) => {
    process.env.WS_HEARTBEAT_INTERVAL_MS = value;

    expect(heartbeatIntervalMs()).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts the largest delay a timer holds, and nothing above it", () => {
    expect(MAX_HEARTBEAT_INTERVAL_MS).toBe(2_147_483_647);

    process.env.WS_HEARTBEAT_INTERVAL_MS = "2147483647";
    expect(heartbeatIntervalMs()).toBe(2_147_483_647);
    expect(warn).not.toHaveBeenCalled();

    process.env.WS_HEARTBEAT_INTERVAL_MS = "2147483648";
    expect(heartbeatIntervalMs()).toBe(30_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never gives a delay that Node would turn into 1 ms", () => {
    for (const value of ["30s", "2147483648", "9007199254740993", "1e12"]) {
      process.env.WS_HEARTBEAT_INTERVAL_MS = value;
      const interval = heartbeatIntervalMs();
      expect(interval).toBeGreaterThanOrEqual(MIN_HEARTBEAT_INTERVAL_MS);
      expect(interval).toBeLessThanOrEqual(MAX_HEARTBEAT_INTERVAL_MS);
    }
  });
});

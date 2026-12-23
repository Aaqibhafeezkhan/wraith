import http from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

// checkRpcHealth lives in api/middleware, which imports db/indexer for the
// stale-read middleware. Mock those two so this suite exercises the real RPC
// transport (src/rpc.ts) without a database or Prisma client.
jest.mock("../db", () => ({
  getLastIndexedLedger: jest.fn().mockResolvedValue(null),
}));
jest.mock("../indexer", () => ({
  isIndexerStopped: jest.fn().mockReturnValue(false),
}));

import { checkRpcHealth, clearRpcHealthCache } from "../api/middleware";
import {
  getLatestLedger,
  withRetry,
  fetchEvents,
  fetchEventsSafe,
  validateNetworkConfig,
  _resetRpcClients,
} from "../rpc";
import { registry, _resetMetrics } from "../metrics";

// The credential a real provider puts in the RPC URL path (CONTRIBUTING:
// never log an RPC URL). Every failure path below must keep it out of logs
// and out of thrown error messages.
const FAKE_CREDENTIAL = "FAKE-CREDENTIAL-323-do-not-log";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const healthyBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: { id: "abc123", protocolVersion: 22, sequence: 424242 },
});

function respond(status: number, body: string, delayMs = 0): Handler {
  return (_req, res) => {
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    if (delayMs > 0) setTimeout(send, delayMs);
    else send();
  };
}

describe("RPC health check transport cases (#323)", () => {
  const originalEnv = { ...process.env };
  let server: http.Server;
  let handler: Handler = respond(200, healthyBody);
  let rpcUrl: string;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  const emittedText = (): string =>
    [...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 6 })))
      .join("\n");

  const expectNoCredentialLeak = (extra = "") => {
    expect(emittedText()).not.toContain(FAKE_CREDENTIAL);
    expect(emittedText()).not.toContain(rpcUrl);
    expect(extra).not.toContain(FAKE_CREDENTIAL);
    expect(extra).not.toContain(rpcUrl);
  };

  beforeAll((done) => {
    server = http.createServer((req, res) => handler(req, res));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      rpcUrl = `http://127.0.0.1:${addr.port}/${FAKE_CREDENTIAL}`;
      done();
    });
  });

  afterAll((done) => {
    process.env = originalEnv;
    _resetRpcClients();
    clearRpcHealthCache();
    server.close(done);
  });

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.SOROBAN_RPC_URL_TESTNET = rpcUrl;
    delete process.env.RPC_TIMEOUT_MS;
    handler = respond(200, healthyBody);
    _resetRpcClients();
    clearRpcHealthCache();
    _resetMetrics();
    warnSpy = jest.spyOn(console, "warn").mockImplementation();
    errorSpy = jest.spyOn(console, "error").mockImplementation();
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("healthy: resolves the sequence and the verdict is live (not stale)", async () => {
    await expect(getLatestLedger("testnet")).resolves.toBe(424242);
    clearRpcHealthCache();
    await expect(checkRpcHealth("testnet")).resolves.toBe(true);
    expectNoCredentialLeak();
  });

  it("slow within timeout: still live", async () => {
    process.env.RPC_TIMEOUT_MS = "2000";
    handler = respond(200, healthyBody, 150);
    await expect(checkRpcHealth("testnet")).resolves.toBe(true);
    expectNoCredentialLeak();
  });

  it("slow beyond timeout: rejects and the verdict is stale", async () => {
    process.env.RPC_TIMEOUT_MS = "100";
    handler = respond(200, healthyBody, 600);
    await expect(getLatestLedger("testnet")).rejects.toThrow();
    clearRpcHealthCache();
    await expect(checkRpcHealth("testnet")).resolves.toBe(false);
    expectNoCredentialLeak();
  });

  it.each([429, 500, 503])(
    "HTTP %i: rejects and the verdict is stale",
    async (status) => {
      handler = respond(status, JSON.stringify({ error: "provider says no" }));
      await expect(getLatestLedger("testnet")).rejects.toThrow();
      clearRpcHealthCache();
      await expect(checkRpcHealth("testnet")).resolves.toBe(false);
      expectNoCredentialLeak();
    }
  );

  it.each([
    ["non-JSON body", "this is not json{{{"],
    ["JSON without result", JSON.stringify({ jsonrpc: "2.0", id: 1 })],
    [
      "result with wrong shape",
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sequence: "soon" } }),
    ],
    [
      "JSON-RPC error object",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: "internal error" },
      }),
    ],
  ])("malformed (%s): verdict is stale", async (_label, body) => {
    handler = respond(200, body);
    // Whatever the SDK does with the payload, it must not report a healthy
    // ledger sequence from it.
    const verdict = await checkRpcHealth("testnet");
    expect(verdict).toBe(false);
    expectNoCredentialLeak();
  });

  it("unreachable (closed port): rejects and the verdict is stale", async () => {
    // Bind then release a port so nothing is listening there.
    const probe = http.createServer();
    const closedPort = await new Promise<number>((resolve) => {
      probe.listen(0, "127.0.0.1", () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(port));
      });
    });
    process.env.SOROBAN_RPC_URL_TESTNET =
      `http://127.0.0.1:${closedPort}/${FAKE_CREDENTIAL}`;
    _resetRpcClients();

    const err = await getLatestLedger("testnet").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    clearRpcHealthCache();
    await expect(checkRpcHealth("testnet")).resolves.toBe(false);
    expectNoCredentialLeak((err as Error).message);
  });

  it("total failure via withRetry: defined result, metrics, no credential in logs or thrown error", async () => {
    handler = respond(503, JSON.stringify({ error: "down" }));
    const err = await withRetry(() => getLatestLedger("testnet"), "testnet", 3, 1).catch(
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(Error);
    const metricsText = await registry.metrics();
    expect(metricsText).toMatch(/rpc_errors_total\{network="testnet",outcome="retry"\}\s+2/);
    expect(metricsText).toMatch(/rpc_errors_total\{network="testnet",outcome="exhausted"\}\s+1/);
    expectNoCredentialLeak((err as Error).message);
  });

  it("a failed getEvents carries no credential, even when the whole error is logged", async () => {
    handler = respond(503, JSON.stringify({ error: "down" }));
    const err = await fetchEvents(100, [], 10, "testnet").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    // The poll loop and the backfill log the error object itself.
    console.error("[indexer] Unhandled error in poll loop:", err);
    expect(emittedText()).toContain("Unhandled error in poll loop");
    expectNoCredentialLeak((err as Error).stack);
  });

  it("withRetry redacts a credentialed RPC URL embedded in the error message", async () => {
    // Transport errors from HTTP clients commonly embed the request URL.
    const leaky = () =>
      Promise.reject(
        new Error(`POST ${rpcUrl} failed: connect ECONNREFUSED 127.0.0.1`)
      );
    const err = await withRetry(leaky, "testnet", 2, 1).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expectNoCredentialLeak((err as Error).message);
    // The useful part of the message survives redaction.
    expect((err as Error).message).toContain("ECONNREFUSED");
  });

  it("fetchEventsSafe skip log redacts a credentialed RPC URL in the XDR error", async () => {
    const leakyFetch = () =>
      Promise.reject(
        new Error(`Failed to decode XDR from ${rpcUrl}: unknown type`)
      );
    const result = await fetchEventsSafe(
      100,
      100,
      [],
      10_000,
      leakyFetch as never,
      "testnet"
    );
    expect(result).toEqual({ events: [], highestLedger: 100 });
    expectNoCredentialLeak();
  });

  it("validateNetworkConfig accepts the configured testnet endpoint and rejects unconfigured mainnet without leaking", () => {
    expect(() => validateNetworkConfig(["testnet"])).not.toThrow();
    delete process.env.SOROBAN_RPC_URL_MAINNET;
    delete process.env.STELLAR_RPC_URL_MAINNET;
    expect(() => validateNetworkConfig(["mainnet"])).toThrow(
      /SOROBAN_RPC_URL_MAINNET is required/
    );
    expectNoCredentialLeak();
  });
});

/**
 * Numbers read from the settings, and the limiters built from them.
 *
 * `express-rate-limit` refuses a request when `hits > limit`. For a limit that
 * is not a number that is never true, so every limiter has to get a real number
 * whatever the setting says. Each one is asked here with an empty and with a
 * wrong setting, and has to refuse at its default.
 */
import express from "express";
import request from "supertest";

jest.mock("../db", () => ({ prisma: {}, getLastIndexedLedger: jest.fn() }));
jest.mock("../rpc", () => ({ getLatestLedger: jest.fn() }));
jest.mock("../indexer", () => ({ isIndexerStopped: jest.fn().mockReturnValue(false) }));

import { createNgnRouter } from "../api/ngn";
import { createOfframpRouter } from "../api/offramp";
import { createWebhooksRouter } from "../api/webhooks";
import { networkMiddleware } from "../middleware/network";
import { MAX_REQUESTS_RANGE, WINDOW_MS_RANGE, readLimitEnv } from "../utils/env";

const originalEnv = { ...process.env };
let warn: jest.SpyInstance;

/** The warnings about settings, and no other line. */
const warnings = (): string[] =>
  warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[env]"));

beforeEach(() => {
  process.env.LINQ_API_KEY = "example";
  process.env.NETWORKS = "testnet,mainnet";
  process.env.STELLAR_NETWORK = "testnet";
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  process.env = { ...originalEnv };
});

describe("readLimitEnv", () => {
  const read = (value: string | undefined) => {
    const log = jest.fn();
    const result = readLimitEnv("EXAMPLE_LIMIT", {
      defaultValue: 20,
      min: 1,
      max: 100,
      env: value === undefined ? {} : { EXAMPLE_LIMIT: value },
      warn: log,
    });
    return { result, lines: log.mock.calls.map((call) => String(call[0])) };
  };

  it("gives the default for a missing setting, and logs nothing", () => {
    expect(read(undefined)).toEqual({ result: 20, lines: [] });
  });

  it.each([
    ["1", 1],
    ["7", 7],
    [" 42 ", 42],
    ["100", 100],
  ])("reads %j", (value, expected) => {
    expect(read(value)).toEqual({ result: expected, lines: [] });
  });

  it.each([
    "", "   ", "sixty", "60s", "6 0", "1.5", "1e1", "0x10", "NaN", "Infinity",
    "0", "-5", "101", "99999999999999999999",
  ])("gives the default for %j and names the setting once", (value) => {
    const { result, lines } = read(value);

    expect(result).toBe(20);
    expect(lines).toEqual([
      expect.stringMatching(
        /^\[env\] (Invalid|Out-of-range) EXAMPLE_LIMIT \(expected a whole number between 1 and 100\); using default 20\.$/,
      ),
    ]);
  });

  it("never writes the value", () => {
    const { lines } = read("a-text-that-was-meant-for-another-setting");

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("a-text");
  });

  it("keeps every window inside what a timer can hold", () => {
    // Node runs a timer with a longer delay after one millisecond.
    expect(WINDOW_MS_RANGE.max).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(WINDOW_MS_RANGE.min).toBeGreaterThan(0);
    expect(MAX_REQUESTS_RANGE.min).toBe(0);
  });
});

function appWith(mount: string, router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use(networkMiddleware);
  app.use(mount, router);
  return app;
}

/** Sends `{ customerRef }` and nothing else: refused by the route, counted by the limiters. */
const post = (path: string, ref: (i: number) => string) => {
  const app = appWith("/ngn", createNgnRouter());
  return (i: number) =>
    request(app).post(path).set("x-network", "mainnet").send({ customerRef: ref(i) });
};
const everyRef = (i: number) => `ref-${i}`;
const oneRef = () => "ref";

type Send = (i: number) => request.Test;

/** name, setting of the window, setting of the limit, default limit, default window in seconds, requests */
const LIMITERS: [string, string, string, number, number, () => Send][] = [
  ["customers, per address", "NGN_PROVISION_WINDOW_MS", "NGN_PROVISION_MAX", 10, 600,
    () => post("/ngn/customers", everyRef)],
  ["customers, per reference", "NGN_PROVISION_REF_WINDOW_MS", "NGN_PROVISION_REF_MAX", 3, 600,
    () => post("/ngn/customers", oneRef)],
  ["identity check, per address", "NGN_KYC_WINDOW_MS", "NGN_KYC_MAX", 5, 1800,
    () => post("/ngn/customers/kyc", everyRef)],
  ["identity check, per reference", "NGN_KYC_REF_WINDOW_MS", "NGN_KYC_REF_MAX", 2, 1800,
    () => post("/ngn/customers/kyc", oneRef)],
  ["orders, per address", "NGN_ORDERS_WINDOW_MS", "NGN_ORDERS_MAX", 20, 900,
    () => post("/ngn/onramp/orders", everyRef)],
  ["orders, per reference", "NGN_ORDERS_REF_WINDOW_MS", "NGN_ORDERS_REF_MAX", 5, 900,
    () => post("/ngn/onramp/orders", oneRef)],
  ["cash-out order lookups", "OFFRAMP_LOOKUP_WINDOW_MS", "OFFRAMP_LOOKUP_MAX_FAILURES", 10, 900,
    () => {
      const app = appWith("/offramp", createOfframpRouter());
      return () => request(app).get("/offramp/orders/example");
    }],
  ["webhook lookups", "WEBHOOK_LOOKUP_WINDOW_MS", "WEBHOOK_LOOKUP_MAX_FAILURES", 10, 900,
    () => {
      const app = appWith("/webhooks", createWebhooksRouter());
      return () => request(app).get("/webhooks/1/deliveries");
    }],
  ["every request, per address", "RATE_LIMIT_WINDOW_MS", "RATE_LIMIT_MAX", 60, 60,
    () => {
      // Built when the module is loaded, so it is loaded again with the setting.
      let app = express();
      jest.isolateModules(() => {
        const { limiter } = require("../api/middleware") as typeof import("../api/middleware");
        app = express();
        app.use(limiter);
        app.get("/", (_req, res) => {
          res.json({ ok: true });
        });
      });
      // It lets everything through under test, and asks on each request.
      process.env.NODE_ENV = "production";
      return () => request(app).get("/");
    }],
];

describe.each(LIMITERS)("%s", (_name, windowSetting, limitSetting, limit, seconds, start) => {
  it.each([
    ["empty", ""],
    ["not a number", "many"],
    ["negative", "-1"],
    ["too large", "99999999999"],
  ])("still limits when its settings are %s", async (_label, value) => {
    process.env[windowSetting] = value;
    process.env[limitSetting] = value;

    const send = start();
    for (let i = 0; i < limit; i++) {
      expect((await send(i)).status).not.toBe(429);
    }
    const refused = await send(limit);

    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe("veil_rate_limited");
    expect(refused.headers["ratelimit-policy"]).toBe(`${limit};w=${seconds}`);
    for (const setting of [windowSetting, limitSetting]) {
      expect(warnings().filter((line) => line.includes(` ${setting} `))).toHaveLength(1);
    }
  });

  it("follows good settings, with no warning", async () => {
    process.env[windowSetting] = "120000";
    process.env[limitSetting] = "1";

    const send = start();
    expect((await send(0)).status).not.toBe(429);
    const refused = await send(1);

    expect(refused.status).toBe(429);
    expect(refused.headers["ratelimit-policy"]).toBe("1;w=120");
    expect(warnings()).toEqual([]);
  });
});

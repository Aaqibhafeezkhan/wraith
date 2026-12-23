import { Prisma } from "@prisma/client";
import request from "supertest";
import { createApp } from "../api";
import {
  ORDER_AGE_BUCKETS,
  ORDER_RAILS,
  _resetMetrics,
  registry,
} from "../metrics";
import {
  isNonTerminalOrderStatus,
  refreshNonTerminalOrdersGauge,
  startStuckOrdersGaugeJob,
  type RawQueryClient,
  type StuckOrderQueryRow,
} from "../jobs/stuckOrdersGauge";

interface SeededOfframpRow {
  status: string;
  createdAt: Date;
}

interface SeededNgnRow {
  kind: "onramp" | "bill";
  status: string;
  createdAt: Date;
}

/**
 * In-memory stand-in for the single `$queryRaw` query in
 * `refreshNonTerminalOrdersGauge`. Evaluates the same age-bucket boundaries
 * against seeded `OfframpOrder` and `NgnOrder` rows so tests assert the gauge
 * against realistic seeded data without needing a live Postgres instance.
 */
function makeSeededDb(seed: {
  offrampOrders: SeededOfframpRow[];
  ngnOrders: SeededNgnRow[];
}) {
  const $queryRaw = jest.fn(async <T = unknown>(sqlQuery: Prisma.Sql): Promise<T> => {
    const values = sqlQuery?.values ?? [];
    const oneHourAgo = values[0] as Date;
    const oneDayAgo = values[1] as Date;

    const grouped = new Map<string, StuckOrderQueryRow>();
    const add = (rail: string, status: string, createdAt: Date) => {
      const age_bucket =
        createdAt > oneHourAgo
          ? "lt_1h"
          : createdAt > oneDayAgo
            ? "lt_24h"
            : "gte_24h";
      const key = `${rail}|${status}|${age_bucket}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.count = Number(existing.count) + 1;
      } else {
        grouped.set(key, { rail, status, age_bucket, count: 1 });
      }
    };

    for (const row of seed.offrampOrders) {
      add("offramp", row.status, row.createdAt);
    }
    for (const row of seed.ngnOrders) {
      add(row.kind === "bill" ? "bills" : "onramp", row.status, row.createdAt);
    }

    return Array.from(grouped.values()) as T;
  });

  return { $queryRaw } as unknown as RawQueryClient & { $queryRaw: jest.Mock };
}

describe("non-terminal orders gauge (#274)", () => {
  const originalScrapeToken = process.env.METRICS_SCRAPE_TOKEN;

  beforeEach(() => {
    _resetMetrics();
    process.env.METRICS_SCRAPE_TOKEN = "test-scrape-token";
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalScrapeToken === undefined) {
      delete process.env.METRICS_SCRAPE_TOKEN;
    } else {
      process.env.METRICS_SCRAPE_TOKEN = originalScrapeToken;
    }
  });

  it("uses a fixed, small set of rails and age buckets", () => {
    expect(ORDER_RAILS).toEqual(["offramp", "onramp", "bills"]);
    expect(ORDER_AGE_BUCKETS).toEqual(["lt_1h", "lt_24h", "gte_24h"]);
  });

  it("classifies moving vs terminal provider statuses accurately", () => {
    expect(isNonTerminalOrderStatus("initiated")).toBe(true);
    expect(isNonTerminalOrderStatus("pending")).toBe(true);
    expect(isNonTerminalOrderStatus("processing: in bank queue")).toBe(true);
    expect(isNonTerminalOrderStatus("refund_pending")).toBe(true);
    expect(isNonTerminalOrderStatus("cancel_requested")).toBe(true);

    expect(isNonTerminalOrderStatus("completed")).toBe(false);
    expect(isNonTerminalOrderStatus("settled")).toBe(false);
    expect(isNonTerminalOrderStatus("order.failed")).toBe(false);
    expect(isNonTerminalOrderStatus("order.cancelled")).toBe(false);
    expect(isNonTerminalOrderStatus("expired")).toBe(false);
  });

  it("reflects seeded non-terminal rows by rail and age bucket in one query", async () => {
    const now = new Date("2026-10-25T12:00:00.000Z");
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60 * 1000);
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 60 * 60 * 1000);

    const db = makeSeededDb({
      offrampOrders: [
        { status: "initiated", createdAt: minutesAgo(10) }, // offramp lt_1h
        { status: "processing: in bank queue", createdAt: minutesAgo(45) }, // offramp lt_1h
        { status: "refund_pending", createdAt: hoursAgo(5) }, // offramp lt_24h
        { status: "pending", createdAt: hoursAgo(30) }, // offramp gte_24h
        { status: "completed", createdAt: minutesAgo(5) }, // terminal -> excluded
        { status: "order.failed", createdAt: hoursAgo(40) }, // terminal -> excluded
      ],
      ngnOrders: [
        { kind: "onramp", status: "initiated", createdAt: minutesAgo(20) }, // onramp lt_1h
        { kind: "onramp", status: "awaiting_deposit", createdAt: hoursAgo(26) }, // onramp gte_24h
        { kind: "onramp", status: "settled", createdAt: hoursAgo(2) }, // terminal -> excluded
        { kind: "bill", status: "processing", createdAt: hoursAgo(3) }, // bills lt_24h
        { kind: "bill", status: "pending", createdAt: hoursAgo(12) }, // bills lt_24h
        { kind: "bill", status: "order.cancelled", createdAt: hoursAgo(50) }, // terminal -> excluded
      ],
    });

    const counts = await refreshNonTerminalOrdersGauge({ now, db });

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(counts).toEqual({
      offramp: { lt_1h: 2, lt_24h: 1, gte_24h: 1 },
      onramp: { lt_1h: 1, lt_24h: 0, gte_24h: 1 },
      bills: { lt_1h: 0, lt_24h: 2, gte_24h: 0 },
    });

    const metricsText = await registry.metrics();
    expect(metricsText).toContain("# TYPE orders_non_terminal gauge");
    expect(metricsText).toContain('orders_non_terminal{rail="offramp",age_bucket="lt_1h"} 2');
    expect(metricsText).toContain('orders_non_terminal{rail="offramp",age_bucket="lt_24h"} 1');
    expect(metricsText).toContain('orders_non_terminal{rail="offramp",age_bucket="gte_24h"} 1');
    expect(metricsText).toContain('orders_non_terminal{rail="onramp",age_bucket="lt_1h"} 1');
    expect(metricsText).toContain('orders_non_terminal{rail="onramp",age_bucket="lt_24h"} 0');
    expect(metricsText).toContain('orders_non_terminal{rail="onramp",age_bucket="gte_24h"} 1');
    expect(metricsText).toContain('orders_non_terminal{rail="bills",age_bucket="lt_1h"} 0');
    expect(metricsText).toContain('orders_non_terminal{rail="bills",age_bucket="lt_24h"} 2');
    expect(metricsText).toContain('orders_non_terminal{rail="bills",age_bucket="gte_24h"} 0');
  });

  it("resets buckets to zero when previously stuck orders reach a terminal state", async () => {
    const now = new Date("2026-10-25T12:00:00.000Z");
    const seed = {
      offrampOrders: [{ status: "pending", createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000) }],
      ngnOrders: [] as SeededNgnRow[],
    };
    const db = makeSeededDb(seed);

    await refreshNonTerminalOrdersGauge({ now, db });
    expect(await registry.metrics()).toContain(
      'orders_non_terminal{rail="offramp",age_bucket="lt_24h"} 1',
    );

    seed.offrampOrders[0].status = "settled";
    await refreshNonTerminalOrdersGauge({ now, db });
    expect(await registry.metrics()).toContain(
      'orders_non_terminal{rail="offramp",age_bucket="lt_24h"} 0',
    );
  });

  it("refreshes on a timer and does not query the database per /metrics scrape", async () => {
    jest.useFakeTimers();
    const db = makeSeededDb({
      offrampOrders: [{ status: "initiated", createdAt: new Date() }],
      ngnOrders: [],
    });

    const handle = startStuckOrdersGaugeJob({ intervalMs: 30_000, db });
    expect(handle).not.toBeNull();

    // Immediate first tick
    await Promise.resolve();
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);

    // Scraping /metrics must not trigger a query
    const app = createApp();
    const res = await request(app)
      .get("/metrics")
      .set("Authorization", "Bearer test-scrape-token");
    expect(res.status).toBe(200);
    expect(res.text).toContain('orders_non_terminal{rail="offramp",age_bucket="lt_1h"} 1');
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);

    // Next timer tick refreshes the gauge
    jest.advanceTimersByTime(30_000);
    await Promise.resolve();
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);

    handle?.stop();
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("returns null when disabled via non-positive interval", () => {
    expect(startStuckOrdersGaugeJob({ intervalMs: 0 })).toBeNull();
    expect(startStuckOrdersGaugeJob({ intervalMs: -1000 })).toBeNull();
  });

  describe("STUCK_ORDERS_GAUGE_INTERVAL_MS", () => {
    const original = process.env.STUCK_ORDERS_GAUGE_INTERVAL_MS;

    afterEach(() => {
      if (original === undefined) delete process.env.STUCK_ORDERS_GAUGE_INTERVAL_MS;
      else process.env.STUCK_ORDERS_GAUGE_INTERVAL_MS = original;
      jest.restoreAllMocks();
    });

    it.each([
      ["", 0],
      ["1m", 1],
    ])("refreshes every minute when it is %j", (value, warnings) => {
      jest.useFakeTimers();
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const intervalSpy = jest.spyOn(global, "setInterval");
      process.env.STUCK_ORDERS_GAUGE_INTERVAL_MS = value;

      const handle = startStuckOrdersGaugeJob({
        db: makeSeededDb({ offrampOrders: [], ngnOrders: [] }),
      });

      expect(handle).not.toBeNull();
      expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
      expect(warnSpy).toHaveBeenCalledTimes(warnings);
      handle?.stop();
    });

    it("switches the refresh off at 0", () => {
      process.env.STUCK_ORDERS_GAUGE_INTERVAL_MS = "0";
      expect(startStuckOrdersGaugeJob()).toBeNull();
    });
  });
});

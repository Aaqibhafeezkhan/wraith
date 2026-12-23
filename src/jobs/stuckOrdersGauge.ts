/**
 * Periodic gauge refresh for orders stuck in a non-terminal state (#274).
 *
 * Publishes `orders_non_terminal{rail, age_bucket}` on a timer using a single
 * SQL query across `OfframpOrder` and `NgnOrder`, so scraping `GET /metrics`
 * never hits the database.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { isTerminalOrderStatus, TERMINAL_STATUS_VALUES } from "../linq/providerStatus";
import {
  ORDER_AGE_BUCKETS,
  ORDER_RAILS,
  setOrdersNonTerminal,
  type OrderAgeBucket,
  type OrderRail,
} from "../metrics";
import { readJobIntervalMs } from "../utils/env";

export const DEFAULT_STUCK_ORDERS_INTERVAL_MS = 60_000;

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

export type NonTerminalOrderCounts = Record<OrderRail, Record<OrderAgeBucket, number>>;

export interface StuckOrderQueryRow {
  rail: string;
  status: string;
  age_bucket: string;
  count: number | bigint;
}

export interface RawQueryClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface RefreshNonTerminalOrdersOptions {
  /** Reference time for age bucketing; tests pass a fixed value. */
  now?: Date;
  /** Database client to query; defaults to the shared Prisma client. */
  db?: RawQueryClient;
}

export interface StartStuckOrdersGaugeOptions {
  /** Override refresh interval in ms; defaults to STUCK_ORDERS_GAUGE_INTERVAL_MS or 60s. */
  intervalMs?: number;
  /** Database client to query; defaults to the shared Prisma client. */
  db?: RawQueryClient;
}

/** True when an order status is not yet terminal. */
export function isNonTerminalOrderStatus(status: string | null | undefined): boolean {
  return !isTerminalOrderStatus(status);
}

function emptyCounts(): NonTerminalOrderCounts {
  return {
    offramp: { lt_1h: 0, lt_24h: 0, gte_24h: 0 },
    onramp: { lt_1h: 0, lt_24h: 0, gte_24h: 0 },
    bills: { lt_1h: 0, lt_24h: 0, gte_24h: 0 },
  };
}

function isOrderRail(value: string): value is OrderRail {
  return (ORDER_RAILS as readonly string[]).includes(value);
}

function isOrderAgeBucket(value: string): value is OrderAgeBucket {
  return (ORDER_AGE_BUCKETS as readonly string[]).includes(value);
}

/**
 * Query non-terminal orders across all rails in a single SQL statement and
 * update the `orders_non_terminal` gauge.
 */
export async function refreshNonTerminalOrdersGauge(
  options: RefreshNonTerminalOrdersOptions = {},
): Promise<NonTerminalOrderCounts> {
  const now = options.now ?? new Date();
  const db = options.db ?? prisma;
  const oneHourAgo = new Date(now.getTime() - ONE_HOUR_MS);
  const oneDayAgo = new Date(now.getTime() - ONE_DAY_MS);

  // The exact terminal statuses are left out in SQL, so the database skips the
  // bulk of finished orders. Compound or unusual ones are read below.
  const rows = await db.$queryRaw<StuckOrderQueryRow[]>(Prisma.sql`
    SELECT
      rail,
      status,
      CASE
        WHEN "createdAt" > ${oneHourAgo} THEN 'lt_1h'
        WHEN "createdAt" > ${oneDayAgo} THEN 'lt_24h'
        ELSE 'gte_24h'
      END AS age_bucket,
      COUNT(*)::int AS count
    FROM (
      SELECT 'offramp'::text AS rail, status, "createdAt"
      FROM wraith."OfframpOrder"
      WHERE LOWER(TRIM(status)) NOT IN (${Prisma.join(TERMINAL_STATUS_VALUES)})
      UNION ALL
      SELECT
        CASE WHEN kind = 'bill' THEN 'bills' ELSE 'onramp' END AS rail,
        status,
        "createdAt"
      FROM wraith."NgnOrder"
      WHERE LOWER(TRIM(status)) NOT IN (${Prisma.join(TERMINAL_STATUS_VALUES)})
    ) AS orders
    GROUP BY rail, status, age_bucket
  `);

  const counts = emptyCounts();
  for (const row of rows) {
    if (!isNonTerminalOrderStatus(row.status)) continue;
    if (!isOrderRail(row.rail) || !isOrderAgeBucket(row.age_bucket)) continue;
    counts[row.rail][row.age_bucket] += Number(row.count);
  }

  setOrdersNonTerminal(counts);
  return counts;
}

/**
 * Start the periodic refresh timer for `orders_non_terminal`.
 *
 * Returns a handle with `stop()` for graceful shutdown, or `null` when
 * disabled via `STUCK_ORDERS_GAUGE_INTERVAL_MS <= 0`.
 */
export function startStuckOrdersGaugeJob(
  options: StartStuckOrdersGaugeOptions = {},
): { stop: () => void } | null {
  const intervalMs =
    options.intervalMs ??
    readJobIntervalMs("STUCK_ORDERS_GAUGE_INTERVAL_MS", DEFAULT_STUCK_ORDERS_INTERVAL_MS);
  if (intervalMs === null || intervalMs <= 0) return null;

  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void refreshNonTerminalOrdersGauge({ db: options.db })
      .catch((error) => {
        console.error("[stuck-orders-gauge] Refresh failed:", error);
      })
      .finally(() => {
        running = false;
      });
  };

  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
  };
}

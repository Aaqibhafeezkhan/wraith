/**
 * Periodic retention pruning, on its own timer (#373).
 *
 * This used to run inside the indexer poll loop, every 600 cycles that
 * ingested something. That had three holes, all of which end at the same
 * full disk the prune exists to prevent:
 *
 *  - A network whose loop never started (no RPC URL, an empty watch list —
 *    both handled by `planNetworks`) was never pruned, and neither was
 *    anything under `SKIP_INDEXER=true`. Its old rows stayed for ever.
 *  - A caught-up loop takes the `continue` before the counter moves, so
 *    "every ~1 hour" was only true for a loop that was always behind.
 *  - The loop awaited the deletes, so pruning blocked indexing for as long
 *    as four unbounded `deleteMany` statements took.
 *
 * So the prune is a job like the others, started from src/index.ts next to
 * them, pruning every enabled network whether or not its loop is running.
 * The deletes themselves — batched, paused, time-budgeted, one hand-written
 * table list — live in `pruneOldTransfersDetailed` in src/db.ts.
 */

import { pruneOldTransfersDetailed, type PruneOptions, type PruneResult } from "../db";
import { initPruneMetrics } from "../metrics";
import { enabledNetworks, type Network } from "../network";

/** Hourly, as the old 600-cycle cadence intended. */
export const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface PruneJobOptions extends PruneOptions {
  /** Networks to prune. Defaults to every enabled network. */
  networks?: Network[];
  /** One network's bounded prune; tests inject a stand-in. */
  pruneNetwork?: (network: Network, options: PruneOptions) => Promise<PruneResult>;
}

export interface PruneJobResult {
  /** One entry per network that was attempted, in order. */
  results: PruneResult[];
  /** Networks whose prune threw. The others were still pruned. */
  failed: Network[];
}

/**
 * One sweep over every enabled network.
 *
 * Networks are pruned one at a time, each with its own time budget, so a
 * huge backlog on one chain cannot spend the whole run and leave the other
 * unpruned — and a failure on one is logged and skipped, never thrown into
 * the service or the indexer. What failed is retried on the next tick; the
 * rows are still there and still expired.
 */
export async function runPruneJob(options: PruneJobOptions = {}): Promise<PruneJobResult> {
  const networks = options.networks ?? enabledNetworks();
  const pruneNetwork = options.pruneNetwork ?? pruneOldTransfersDetailed;
  const { networks: _networks, pruneNetwork: _pruneNetwork, ...pruneOptions } = options;

  const results: PruneResult[] = [];
  const failed: Network[] = [];
  for (const network of networks) {
    try {
      results.push(await pruneNetwork(network, pruneOptions));
    } catch (error) {
      failed.push(network);
      console.error(`[prune] Pruning ${network} failed; continuing with the rest:`, error);
    }
  }
  return { results, failed };
}

/**
 * The tick interval from `PRUNE_INTERVAL_MS`.
 *
 * Unset or empty is the default. A bad value also falls back to the default,
 * with a warning, rather than disabling the job: a typo that silently stops
 * pruning is the disk-full outage again, and there is no "off" here on
 * purpose — retention is not optional while the indexer is writing rows.
 */
export function resolvePruneIntervalMs(
  raw: string | undefined = process.env.PRUNE_INTERVAL_MS
): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PRUNE_INTERVAL_MS;

  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  // Capped at Node's 32-bit timer limit: a larger delay clamps to 1ms, which
  // would prune in a tight loop instead of rarely.
  if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647) return parsed;

  console.warn(
    `[prune] Invalid PRUNE_INTERVAL_MS=${JSON.stringify(raw)} ` +
      `(expected a positive whole number of milliseconds); using default ${DEFAULT_PRUNE_INTERVAL_MS}.`
  );
  return DEFAULT_PRUNE_INTERVAL_MS;
}

export interface PruneJobHandle {
  /** Stop future ticks. A run already in flight is left to finish its budget. */
  stop: () => void;
  timer: NodeJS.Timeout;
}

/**
 * Start the prune job: one run now, then on its own timer.
 *
 * The timer is `unref`'d — pruning is not a reason to keep a process alive —
 * and the returned handle stops it, for shutdown and for tests. Runs never
 * overlap, following `startOrderReconciliationJob`: a run is slowest exactly
 * when the database is struggling, which is when the next tick is most
 * likely to fire into it, and two runs deleting the same expired rows would
 * double the load the batching exists to bound. A skipped tick loses
 * nothing; the next one continues where the budget left off.
 */
export function startPruneJob(options: PruneJobOptions & { intervalMs?: number } = {}): PruneJobHandle {
  const intervalMs =
    options.intervalMs !== undefined &&
    Number.isSafeInteger(options.intervalMs) &&
    options.intervalMs > 0
      ? options.intervalMs
      : resolvePruneIntervalMs();
  const { intervalMs: _intervalMs, ...jobOptions } = options;

  initPruneMetrics(jobOptions.networks ?? enabledNetworks());

  let running = false;
  let stopped = false;
  const run = () => {
    if (stopped) return;
    if (running) {
      console.warn("[prune] previous run still running, skipping this tick");
      return;
    }
    running = true;
    void runPruneJob(jobOptions)
      .catch((error) => {
        // runPruneJob already isolates per-network failures; this is the
        // last line of defence so a prune can never take the service down.
        console.error("[prune] Job failed:", error);
      })
      .finally(() => {
        running = false;
      });
  };

  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return {
    timer,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

import "dotenv/config";
import http from "http";
import { execSync } from "child_process";
import { randomUUID } from "crypto";
import { createApp } from "./api";
import { startAllIndexers } from "./indexer";
import { prisma } from "./db";
import { attachWebSocketServer, type WebSocketServerHandle } from "./ws";
import { attachGraphQLSubscriptions, SUBSCRIPTIONS_PATH } from "./graphql/subscriptions";
import { startWebhookWorker } from "./workers/webhooks";
import { startPartitionRetentionJob } from "./jobs/retention";
import { startOrderReconciliationJob } from "./jobs/orderReconciliation";
import { startStuckOrdersGaugeJob } from "./jobs/stuckOrdersGauge";
import { startPruneJob, type PruneJobHandle } from "./jobs/prune";
import { startDiscordRolesJob } from "./discord/sync";
import { logTelegramAlertStartup } from "./linq/telegramAlert";
import { initTokenCache } from "./tokenCache";
import { enabledNetworks, unrecognisedNetworkEntries } from "./network";
import { ExpoClient } from "./push/expoClient";
import { createReceiptScheduler, type PushScheduler } from "./push/scheduler";
import {
  isRetryablePushFailure,
  onlyAddsUniqueConstraints,
  pushSchema,
  PUSH_SCHEMA_TIMEOUT_MS,
} from "./schemaGuard";
import { auditMigrationHistory, missingSchemaObjects } from "./schemaState";
import { startOhlcRefreshWorker } from "./workers/ohlc-refresh";
import { getOhlcRefreshIntervalMs } from "./ohlcConfig";
import { validateEnv } from "./validateEnv";
import { logger } from "./logger";
import { readLimitEnv } from "./utils/env";

const PORT = readLimitEnv("PORT", { defaultValue: 3000, min: 0, max: 65_535 });
// How long startup waits for an unreachable database before giving up: eight
// tries, fifteen seconds apart, about two minutes on top of each attempt's own
// connection timeout. Short enough that a deploy still fails visibly.
const CONVERGE_RETRIES = 8;
const CONVERGE_RETRY_DELAY_MS = 15_000;

async function main() {
  // First thing in `main`, not at module load. A missing DATABASE_URL should
  // stop the process with the name of what is missing, rather than surface
  // later as a connection error that says nothing about configuration. It runs
  // here rather than top-level because the startup-wiring tests import this
  // module, and a module-load throw would fail them on an env they do not need.
  validateEnv();

  const bootId = randomUUID();
  logTelegramAlertStartup();

  // A typo in NETWORKS (`testnet,mainet`) must not pass silently: the valid
  // networks still run, but the operator is told once, here at start-up,
  // which entries were ignored. `enabledNetworks()` itself stays silent
  // because request paths call it repeatedly.
  const unrecognisedNetworks = unrecognisedNetworkEntries();
  if (unrecognisedNetworks.length > 0) {
    logger.warn("networks.unrecognised_entries", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      variable: "NETWORKS",
      entries: unrecognisedNetworks,
      enabledNetworks: enabledNetworks(),
    });
  }

  // ── What the database actually has ──────────────────────────────────────────
  // Record the migration-history finding first. Diagnostic only: this database
  // was built by `db push`, so an absent or partial `_prisma_migrations` is the
  // expected finding (docs/drift-recovery.md records the investigation), and
  // this never writes to it, never baselines and never resolves a migration.
  // Doing so automatically would mark an unrecorded migration as applied —
  // hiding the one that genuinely is not.
  try {
    const audit = await auditMigrationHistory(prisma);
    logger.info("schema.migrations.audit", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      historyTablePresent: audit.historyTablePresent,
      historySchema: audit.historySchema,
      applied: audit.appliedCount,
      failed: audit.failedCount,
      unrecorded: audit.unrecorded.length,
      unexpected: audit.unexpected.length,
    });
    if (!audit.historyTablePresent) {
      logger.warn("schema.migrations.history_absent", {
        route: "startup",
        status: 0,
        durationMs: 0,
        requestId: bootId,
        unrecorded: audit.unrecorded.length,
      });
    } else if (audit.unrecorded.length > 0) {
      logger.warn("schema.migrations.unrecorded", {
        route: "startup",
        status: 0,
        durationMs: 0,
        requestId: bootId,
        count: audit.unrecorded.length,
        migrations: audit.unrecorded,
      });
    }
    if (audit.unexpected.length > 0) {
      logger.error("schema.migrations.unexpected", {
        route: "startup",
        status: 0,
        durationMs: 0,
        requestId: bootId,
        count: audit.unexpected.length,
        migrations: audit.unexpected,
      });
    }
    if (audit.failedCount > 0) {
      logger.error("schema.migrations.failed_rows", {
        route: "startup",
        status: 0,
        durationMs: 0,
        requestId: bootId,
        count: audit.failedCount,
      });
    }
  } catch (err) {
    // A history that cannot be read is not an empty history. The drift check
    // below is the one that gates startup; this is the record that the audit
    // itself failed, so nobody mistakes silence for "no unrecorded migrations".
    logger.warn("schema.migrations.audit_failed", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      errorName: (err as Error)?.name ?? "unknown error",
    });
  }

  // Detect before converging, so a deploy that is about to bring a column into
  // existence says so in the log instead of changing the schema silently. If
  // the database cannot be inspected, refuse to start: serving on an unverified
  // schema is the state this check exists to rule out.
  let missing = await missingSchemaObjects(prisma).catch((err) => {
    logger.error("schema.drift.check_failed", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      errorName: (err as Error)?.name ?? "unknown error",
    });
    process.exit(1);
  });
  if (missing.length > 0) {
    logger.warn("schema.drift.detected", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      count: missing.length,
      tables: missing.map((object) => object.table),
      missingColumns: missing.map((object) => object.missingColumns),
    });
  }

  // Converge the schema on every startup, so a deploy needs no separate
  // pre-deploy step.
  //
  // This is `db push` rather than `migrate deploy` because the migration
  // history cannot support the latter: the committed migrations do not create
  // the `wraith` schema or most of the tables — TokenTransfer, OfframpOrder
  // and NgnOrder have no migration at all — because this database was built by
  // `db push` from the beginning. A fresh database aborts on the first
  // migration (`schema "wraith" does not exist`); this one aborts with P3005
  // ("database schema is not empty"). docs/drift-recovery.md records the
  // investigation and the evidence.
  //
  // The drift detected above is logged, applied if additive, and checked again
  // below. Detection is not a substitute for convergence: an insertion into a
  // column the database does not have is the outage this guards against, and on
  // the offramp it means a real provider order with no local record.
  //
  // `--accept-data-loss` was removed deliberately. With it, any change Prisma
  // reads as destructive — a renamed column, a narrowed type, a dropped field
  // — applied silently on the next deploy, taking the column and everything in
  // it. This database holds offramp orders: records of real naira paid to real
  // bank accounts. A deploy that refuses to start is a problem someone fixes in
  // minutes; a column of payment records that vanished during a routine deploy
  // is not recoverable.
  //
  // Additive changes — a new table, a new nullable column — still apply on
  // their own. Anything destructive now fails loudly here instead.
  logger.info("schema.converge.start", { route: "startup", status: 0, durationMs: 0, requestId: bootId });
  let attempt = 1;
  let first = pushSchema();
  // Wait out a database that cannot be reached instead of exiting on the first
  // refused connection. A push that times out — the database accepted the
  // connection and then stalled — is retried the same way, but logged as a
  // timeout so the log says which of the two happened. Bounded either way:
  // after the last attempt this still exits, with a log line that says what
  // actually happened. See `isDatabaseUnreachable`.
  while (isRetryablePushFailure(first) && attempt <= CONVERGE_RETRIES) {
    if (!first.ok && first.timedOut) {
      logger.warn("schema.converge.timed_out", {
        route: "startup",
        status: 0,
        durationMs: PUSH_SCHEMA_TIMEOUT_MS,
        requestId: bootId,
        attempt,
        of: CONVERGE_RETRIES,
      });
    } else {
      logger.warn("schema.converge.database_unreachable_retrying", {
        route: "startup",
        status: 0,
        durationMs: 0,
        requestId: bootId,
        attempt,
        of: CONVERGE_RETRIES,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, CONVERGE_RETRY_DELAY_MS));
    attempt++;
    first = pushSchema();
  }
  if (!first.ok && first.timedOut) {
    logger.error("schema.converge.timed_out", {
      route: "startup",
      status: 0,
      durationMs: PUSH_SCHEMA_TIMEOUT_MS,
      requestId: bootId,
      attempt,
      of: CONVERGE_RETRIES,
    });
    process.exit(1);
  }
  if (isRetryablePushFailure(first)) {
    logger.error("schema.converge.database_unreachable", { route: "startup", status: 0, durationMs: 0, requestId: bootId });
    process.exit(1);
  }
  if (!first.ok) {
    // `--accept-data-loss` consents to two very different things at once, and
    // Prisma gives no way to agree to one without the other.
    //
    // Adding a unique constraint is NOT data loss: the index either builds or
    // fails on a duplicate, and nothing is dropped either way. Refusing it put
    // the service in a crash loop over a change that cannot destroy a row —
    // which is exactly how this guard took wraith down once.
    //
    // Dropping a column IS data loss, and that is what the guard is for.
    //
    // So the warnings get read rather than counted: if every one is an added
    // unique constraint, consent and retry. If even one is anything else,
    // refuse exactly as before.
    if (onlyAddsUniqueConstraints(first.output)) {
      logger.warn("schema.converge.unique_constraints_only", { route: "startup", status: 0, durationMs: 0, requestId: bootId });
      const retry = pushSchema("--accept-data-loss");
      if (!retry.ok) {
        logger.error("schema.converge.constraint_failed", { route: "startup", status: 0, durationMs: 0, requestId: bootId });
        process.exit(1);
      }
    } else {
      logger.error("schema.converge.refused_destructive", { route: "startup", status: 0, durationMs: 0, requestId: bootId });
      process.exit(1);
    }
  }
  logger.info("schema.converge.ready", { route: "startup", status: 0, durationMs: 0, requestId: bootId });

  // Verify, rather than assume, that convergence worked. A database still
  // behind the code after the push is fatal: the alternative is serving routes
  // whose writes fail, which is exactly the state #277 describes.
  missing = await missingSchemaObjects(prisma).catch((err) => {
    logger.error("schema.drift.verify_failed", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      errorName: (err as Error)?.name ?? "unknown error",
    });
    process.exit(1);
  });
  if (missing.length > 0) {
    logger.error("schema.drift.unresolved", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      count: missing.length,
      tables: missing.map((object) => object.table),
      missingColumns: missing.map((object) => object.missingColumns),
    });
    process.exit(1);
  }
  logger.info("schema.verified", { route: "startup", status: 0, durationMs: 0, requestId: bootId });

  // ── Graceful shutdown ──────────────────────────────────────────────────────
  let stopOhlcRefreshWorker: (() => void) | undefined;
  let stopStuckOrdersGauge: (() => void) | undefined;
  let stopWebhookWorker: (() => void) | undefined;
  // Assigned when the WS server is attached below; declared here so shutdown
  // (registered before the HTTP server exists) can stop its heartbeat.
  let wsHandle: WebSocketServerHandle | undefined;
  // Declared before the shutdown handler, not where it is started further
  // down: a signal that arrives in between would otherwise hit a variable that
  // does not exist yet, and the handler would throw instead of shutting down.
  let pushScheduler: PushScheduler | undefined;
  let pruneJob: PruneJobHandle | undefined;
  const shutdown = async (signal: string) => {
    logger.info("shutdown.received", { route: "startup", status: 0, durationMs: 0, requestId: bootId, signal });
    stopWebhookWorker?.();
    wsHandle?.close();
    stopOhlcRefreshWorker?.();
    stopStuckOrdersGauge?.();
    pushScheduler?.stop();
    pruneJob?.stop();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // ── Start REST API + WebSocket server ─────────────────────────────────────
  const app = createApp();
  const server = http.createServer(app);

  // Attach WebSocket upgrade handler — clients connect to /subscribe/:address
  wsHandle = attachWebSocketServer(server);

  // Attach GraphQL subscriptions — clients connect to /graphql/subscriptions
  attachGraphQLSubscriptions(server);

  server.listen(PORT, () => {
    logger.info("server.listen", { route: "startup", status: 0, durationMs: 0, requestId: bootId, port: PORT });
    logger.info("server.ws_ready", { route: "startup", status: 0, durationMs: 0, requestId: bootId, path: "/subscribe/:address" });
    logger.info("server.graphql_ready", { route: "startup", status: 0, durationMs: 0, requestId: bootId, path: SUBSCRIPTIONS_PATH });
  });

  // ── Start the Expo receipt poller ─────────────────────────────────────────
  // Receipts are polled through the same Expo client the sender uses. Push is
  // operational without EXPO_ACCESS_TOKEN (Expo only requires it when push
  // security is enabled), so an absent token must not block startup: the
  // scheduler catches every sweep error and the next tick retries. The
  // immediate first tick is backgrounded, never awaited here.
  try {
    pushScheduler = createReceiptScheduler(new ExpoClient());
    pushScheduler.start();
    logger.info("push.receipt_scheduler.started", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
    });
  } catch (err) {
    logger.error("push.receipt_scheduler.start_failed", {
      route: "startup",
      status: 0,
      durationMs: 0,
      requestId: bootId,
      errorName: (err as Error)?.name ?? "unknown error",
    });
  }

  // ── Start webhook worker ───────────────────────────────────────────────────
  stopWebhookWorker = startWebhookWorker();

  // ── Start partition retention scheduler ───────────────────────────────────
  startPartitionRetentionJob();

  // The webhook is the fast path; this catches orders whose event never arrived.
  startOrderReconciliationJob();

  // Periodic gauge of non-terminal orders by rail and age bucket (#274).
  stopStuckOrdersGauge = startStuckOrdersGaugeJob()?.stop;

  // Retention pruning (#373), on its own timer and deliberately outside the
  // SKIP_INDEXER branch below: every enabled network is pruned whether or
  // not its indexer loop started, and an API-only deployment still has old
  // rows to delete. A failing prune is logged inside the job and never
  // stops the service or the indexer.
  pruneJob = startPruneJob();

  // The Discord roles bot. A no-op unless DISCORD_* is configured, and nothing
  // it does is awaited here: a broken bot must not hold up the service.
  startDiscordRolesJob();

  // Seed token metadata for every served network before handling read paths.
  // API-only deployments skip the indexer, so without this explicit seed their
  // displayAmount values would silently fall back to 7 decimals for every token.
  await Promise.all(enabledNetworks().map((network) => initTokenCache(network)));


  // Opt in only after the OHLC tables and refresh functions are available.
  const ohlcIntervalMs = getOhlcRefreshIntervalMs();
  if (ohlcIntervalMs !== undefined) {
    stopOhlcRefreshWorker = startOhlcRefreshWorker(ohlcIntervalMs);
  }

  // ── Start indexer in the background ───────────────────────────────────────
  // startIndexer() runs an infinite loop; we intentionally don't await it
  // so the API stays responsive while indexing happens concurrently.
  //
  // SKIP_INDEXER lets a deployment serve the read API without a live Soroban
  // RPC connection — used by the integration test stack (docker-compose.test.yml),
  // which exercises the HTTP surface only. Without this guard the indexer throws
  // on the missing RPC endpoint and takes the whole process (and API) down.
  if (process.env.SKIP_INDEXER === "true") {
    logger.info("indexer.skipped", { route: "startup", status: 0, durationMs: 0, requestId: bootId });
  } else {
    // One loop per enabled network (NETWORKS env; defaults to STELLAR_NETWORK).
    // Each loop restarts itself on crash rather than taking the process down —
    // a mainnet RPC key expiring must not stop testnet indexing, nor the API.
    startAllIndexers();
  }
}

// Called unconditionally, not behind `require.main === module`:
// src/__tests__/ohlcStartup.test.ts boots the real entrypoint with
// `jest.isolateModules(() => require("../index"))` to assert the startup
// wiring, and under that require this module is not `require.main`.
main();

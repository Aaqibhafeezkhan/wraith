import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage, Server } from "http";
import { transferEmitter, TransferEvent } from "./events";
import { toDisplayAmount } from "./amount";
import { getCachedTokenDecimals } from "./tokenCache";
import { currentNetwork, enabledNetworks, isNetwork, NETWORKS, type Network } from "./network";
import { MAX_BUFFERED_BYTES } from "./graphql/subscriptions";
import { Counter } from "@prometheus-io/client";
import { registry } from "./metrics";
import { readIntEnv } from "./utils/env";

/**
 * Count of plain-WS subscribers closed because they stopped reading fast
 * enough (send buffer exceeded MAX_BUFFERED_BYTES; close code 1013).
 *
 * Labelled by `reason` only, from a fixed vocabulary — currently just
 * "buffer_exceeded".  Never a subscriber address: addresses are unbounded
 * cardinality and would make /metrics grow until it cannot be scraped.
 * The `wraith_` prefix matches the other service-owned counters that need
 * distinguishing from library/process metrics in a shared scrape.
 */
export const wsSlowSubscribersTotal = new Counter({
  name: "wraith_ws_slow_subscribers_total",
  help: "Plain-WS subscribers closed for not reading fast enough, by reason",
  labelNames: ["reason"] as const,
  registers: [registry],
});

/**
 * Default ping interval for the WebSocket heartbeat (30 seconds).
 * Override with WS_HEARTBEAT_INTERVAL_MS.
 */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Floor for WS_HEARTBEAT_INTERVAL_MS (1 second).
 *
 * A socket is terminated when it misses one pong, so the interval is also
 * the grace period a healthy client gets to answer.  Below ~1 s that grace
 * is shorter than a normal mobile-network round trip under load, so a
 * misconfigured tiny value (e.g. "30" meaning 30 s) would mass-terminate
 * healthy subscribers and churn pings.  Values under the floor are clamped
 * up to it rather than honoured or silently replaced with the default, so
 * an operator who asked for fast dead-connection detection still gets the
 * fastest safe setting.
 */
export const MIN_HEARTBEAT_INTERVAL_MS = 1_000;

/**
 * Ceiling for WS_HEARTBEAT_INTERVAL_MS: the largest delay a Node timer holds.
 * Above it Node uses 1 ms instead, so a very large setting would ping every
 * client all the time.
 */
export const MAX_HEARTBEAT_INTERVAL_MS = 2_147_483_647;

/**
 * Effective heartbeat interval: env override, floored, defaulting to 30 s.
 *
 * The setting must be a whole number of milliseconds. It was read with
 * `parseInt` before, which stops at the first letter: "30s" became 30, and the
 * floor then made it 1000, so an operator who wanted 30 seconds got one second
 * and no warning. `readIntEnv` refuses such text, a decimal and a number above
 * the ceiling, writes one warning that names the variable, and gives the
 * default.
 *
 * Unset or empty means the default with no warning: an empty line in an env
 * file is not a mistake worth a warning. `readIntEnv` would warn about it, so
 * it is checked first.
 */
export function heartbeatIntervalMs(): number {
  const raw = process.env.WS_HEARTBEAT_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HEARTBEAT_INTERVAL_MS;
  const n = readIntEnv("WS_HEARTBEAT_INTERVAL_MS", {
    defaultValue: DEFAULT_HEARTBEAT_INTERVAL_MS,
    max: MAX_HEARTBEAT_INTERVAL_MS,
  });
  // Zero and negative numbers are whole numbers, so they pass the read. They
  // mean the default, as before.
  if (n <= 0) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  return Math.max(n, MIN_HEARTBEAT_INTERVAL_MS);
}

// Matches /subscribe/<Stellar address>, ignoring any query string (#163).
const SUBSCRIBE_RE = /^\/subscribe\/([A-Z0-9]+)(?:\?.*)?$/;

/**
 * Resolve `?network=` on the upgrade URL.
 *
 * Returns the selected network, or a rejection reason to close the socket
 * with. A subscriber cannot be told "your filter was invalid" after the fact —
 * they would just sit on a silent socket — so an unusable selector closes the
 * connection with a message instead of quietly defaulting.
 */
export function resolveSocketNetwork(url: string): { network: Network } | { error: string } {
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  const raw = new URLSearchParams(query).get("network");
  if (raw === null || raw.trim() === "") return { network: currentNetwork() };

  const normalised = raw.trim().toLowerCase();
  if (!isNetwork(normalised)) {
    return { error: `Invalid network: "${raw}". Valid values: ${NETWORKS.join(", ")}.` };
  }

  const enabled = enabledNetworks();
  if (!enabled.includes(normalised)) {
    return {
      error: `Network "${normalised}" is not enabled on this deployment. Enabled networks: ${enabled.join(", ")}.`,
    };
  }

  return { network: normalised };
}

type WsPayload = TransferEvent & { displayAmount: string };

function buildPayload(t: TransferEvent): WsPayload {
  return {
    ...t,
    displayAmount: toDisplayAmount(
      t.amount,
      getCachedTokenDecimals(t.contractId, t.network),
    ),
  };
}

/** Handle returned by {@link attachWebSocketServer} to allow graceful shutdown. */
export interface WebSocketServerHandle {
  /** Stop the heartbeat interval so tests and shutdown do not hang. */
  close(): void;
}

/**
 * Attach a WebSocket server to an existing HTTP server.
 *
 * Clients connect to:  ws://host/subscribe/:address
 *
 * The server pushes a JSON-serialised transfer payload whenever a new
 * transfer is indexed where `address` matches either sender or recipient.
 * Each handler is bound to the specific socket and removed on close/error
 * so there are no dangling listeners.
 *
 * Returns a {@link WebSocketServerHandle} whose `close()` stops the heartbeat
 * interval — call it on server shutdown to prevent the process from hanging.
 *
 * **Backpressure** (#407): before each send, `ws.bufferedAmount` is checked
 * against MAX_BUFFERED_BYTES.  A subscriber whose buffer is full is closed with
 * code 1013 (try again later — the client did nothing wrong, it is just not
 * keeping up; 1008 stays reserved for an invalid path/network selector) and
 * counted in `wraith_ws_slow_subscribers_total{reason="buffer_exceeded"}`.
 * Closing is the honest choice for a payments feed: a client that silently
 * misses a transfer is worse off than one that reconnects and re-reads history
 * over REST.
 *
 * **Heartbeat** (#408): every WS_HEARTBEAT_INTERVAL_MS (default 30 s, floored
 * at MIN_HEARTBEAT_INTERVAL_MS) the server pings every connected socket.  A
 * socket that has not answered the previous ping with a pong is terminated and
 * its emitter listener is removed.  This catches half-open TCP connections
 * (phone loses signal, laptop sleeps) that never send a close frame.
 */
export function attachWebSocketServer(server: Server): WebSocketServerHandle {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    const url = req.url ?? "";
    // GraphQL subscriptions own /graphql/* upgrades — leave those to
    // attachGraphQLSubscriptions() rather than 404'ing them here.
    if (url.startsWith("/graphql/")) return;
    if (!SUBSCRIBE_RE.test(url)) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket & { _alive?: boolean }, req: IncomingMessage) => {
    const match = (req.url ?? "").match(SUBSCRIBE_RE);
    // Guaranteed by the upgrade guard, but required to satisfy TS
    if (!match) {
      ws.close(1008, "Invalid path");
      return;
    }
    const address = match[1];

    const selection = resolveSocketNetwork(req.url ?? "");
    if ("error" in selection) {
      // 1008 = policy violation, the closest close code for a bad parameter.
      ws.close(1008, selection.error);
      return;
    }
    const network = selection.network;

    // Mark this socket as alive; the heartbeat clears it and waits for a pong.
    ws._alive = true;
    ws.on("pong", () => { ws._alive = true; });

    const handler = (transfer: TransferEvent) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // A process indexing both chains emits both onto the same emitter, so a
      // subscriber that asked for one must not be handed the other.
      if (transfer.network !== network) return;
      if (transfer.toAddress !== address && transfer.fromAddress !== address) return;

      // A subscriber that stops reading grows ws.bufferedAmount without bound.
      // Closing with 1013 (try again later) is the honest choice for a
      // payments feed: a client that silently misses a transfer is worse off
      // than one that reconnects and re-reads history over REST, and 1013 —
      // unlike 1008, kept for an invalid path/network selector — tells the
      // client this is transient backpressure, not a request it must fix.
      // The GraphQL subscription path uses a drop-and-notice strategy because
      // GraphQL has a richer wire protocol to carry that notice; here the only
      // channel is the transfer stream itself, and inserting gap notices
      // inline would corrupt any consumer that expects only TransferEvent
      // objects.
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        wsSlowSubscribersTotal.inc({ reason: "buffer_exceeded" });
        ws.close(1013, "Send buffer exceeded: client is not reading fast enough");
        return;
      }

      ws.send(JSON.stringify(buildPayload(transfer)));
    };

    transferEmitter.on("transfer:new", handler);

    const cleanup = () => transferEmitter.off("transfer:new", handler);
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  // ── Heartbeat interval ────────────────────────────────────────────────────
  // Ping every connected socket.  Any socket that did not answer the previous
  // ping is terminated, which removes its emitter listener via the "close"
  // handler registered above.  This catches half-open TCP connections that
  // never send a close frame (phone drops signal, laptop sleeps).
  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      const socket = ws as WebSocket & { _alive?: boolean };
      if (socket._alive === false) {
        // No pong since the last ping — the connection is dead.
        socket.terminate();
        return;
      }
      socket._alive = false;
      socket.ping();
    });
  }, heartbeatIntervalMs());

  // `setInterval` holds a ref by default; `unref()` lets the Node process exit
  // even if the interval is still pending, which matters during tests.
  if (heartbeat.unref) heartbeat.unref();

  return {
    close() {
      clearInterval(heartbeat);
    },
  };
}

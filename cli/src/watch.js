import { WebSocket } from 'ws';
import { buildWsUrl } from './client.js';

export const DEFAULT_INITIAL_RECONNECT_MS = 1_000;
export const DEFAULT_MAX_RECONNECT_MS = 30_000;

/**
 * Create a resilient WebSocket watch session with exponential backoff reconnect
 * and clean shutdown support.
 */
export function createWatchSession({
  baseUrl,
  address,
  network,
  contract,
  initialDelayMs = DEFAULT_INITIAL_RECONNECT_MS,
  maxDelayMs = DEFAULT_MAX_RECONNECT_MS,
  WebSocketImpl = WebSocket,
  schedule = setTimeout,
  cancelSchedule = clearTimeout,
  onOpen = () => {},
  onTransfer = () => {},
  onClose = () => {},
  onReconnectScheduled = () => {},
  onError = () => {},
}) {
  const wsUrl = buildWsUrl(baseUrl, address, network);

  let currentSocket = null;
  let reconnectTimer = null;
  let stopped = false;
  let currentDelayMs = initialDelayMs;
  let attempt = 0;

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;

    const delayMs = currentDelayMs;
    attempt += 1;
    currentDelayMs = Math.min(currentDelayMs * 2, maxDelayMs);

    onReconnectScheduled({ delayMs, attempt, wsUrl });

    reconnectTimer = schedule(() => {
      reconnectTimer = null;
      if (!stopped) {
        connect();
      }
    }, delayMs);
  }

  function connect() {
    if (stopped) return;

    const ws = new WebSocketImpl(wsUrl);
    currentSocket = ws;

    ws.on('open', () => {
      if (stopped) {
        ws.close();
        return;
      }
      // Reset backoff once a connection succeeds.
      currentDelayMs = initialDelayMs;
      attempt = 0;
      onOpen({ wsUrl });
    });

    ws.on('message', (data) => {
      if (stopped) return;
      try {
        const transfer = JSON.parse(data.toString());
        if (contract && transfer.contractId !== contract) {
          return;
        }
        onTransfer(transfer);
      } catch (err) {
        onError(new Error(`Error processing live event: ${err.message}`));
      }
    });

    ws.on('error', (err) => {
      if (stopped) return;
      onError(err);
    });

    ws.on('close', (code, reason) => {
      if (currentSocket === ws) {
        currentSocket = null;
      }
      const reasonStr = reason ? reason.toString() : '';
      if (code === 1008) stopped = true; // refused by the server: trying again cannot help
      onClose({ code, reason: reasonStr, willReconnect: !stopped });

      if (!stopped) {
        scheduleReconnect();
      }
    });
  }

  function stop() {
    if (stopped) return;
    stopped = true;

    if (reconnectTimer !== null) {
      cancelSchedule(reconnectTimer);
      reconnectTimer = null;
    }

    if (currentSocket) {
      try {
        currentSocket.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      currentSocket = null;
    }
  }

  connect();

  return {
    wsUrl,
    stop,
    isStopped: () => stopped,
  };
}

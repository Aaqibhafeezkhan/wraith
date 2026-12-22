import { xdr } from "@stellar/stellar-sdk";
import type { RawEvent } from "../../rpc";
import type { EventSource } from "./rpc";
import { eventsSkippedTotal } from "../../metrics";
import { resolveNetwork, type Network } from "../../network";

export type FetchLike = (input: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type HorizonSourceConfig = {
  baseUrl: string;
  eventPath: string;
  fetchImpl: FetchLike;
  /** Which chain this source reads; labels dropped-event metrics. */
  network?: Network;
};

type HorizonEventPayload = {
  id?: string;
  paging_token?: string;
  ledger?: number;
  ledger_sequence?: number;
  ledgerClosedAt?: string;
  ledgerCloseTime?: string;
  ledger_close_time?: string;
  contractId?: string;
  contract_id?: string;
  txHash?: string;
  tx_hash?: string;
  topic?: unknown;
  topics?: unknown;
  value?: unknown;
};

function buildUrl(baseUrl: string, path: string, params: Record<string, string>): string {
  const query = Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${baseUrl}${path}${query ? `?${query}` : ""}`;
}

/**
 * Decode one Horizon topic/value into the `xdr.ScVal` the rest of the
 * pipeline expects.
 *
 * Horizon carries these as base64 XDR strings, while Soroban RPC hands us
 * already-decoded `ScVal`s. Casting the string through (the old behaviour)
 * left every downstream XDR call — `topic[0].switch()`, `scValToNative` —
 * throwing on a plain string, so each Horizon event was skipped as malformed
 * while the cursor advanced past it. Accept both shapes, and return null for
 * anything else so the caller can drop and count the record.
 *
 * The re-encode comparison rejects strings with trailing bytes appended:
 * `fromXDR` happily decodes the first value and ignores the rest, which
 * would silently accept a corrupt payload as a different event.
 */
function decodeScVal(input: unknown): xdr.ScVal | null {
  if (input instanceof xdr.ScVal) return input;
  if (typeof input !== "string" || input.length === 0) return null;
  try {
    const decoded = xdr.ScVal.fromXDR(input, "base64");
    return decoded.toXDR("base64") === input ? decoded : null;
  } catch {
    return null;
  }
}

/** A usable ledger sequence, or null when the record does not carry one. */
function ledgerOf(raw: HorizonEventPayload): number | null {
  const ledger = raw.ledger ?? raw.ledger_sequence;
  return typeof ledger === "number" && Number.isSafeInteger(ledger) && ledger > 0
    ? ledger
    : null;
}

type NormalizeResult =
  | { event: RawEvent }
  | {
      event: null;
      /**
       * Ledger of the dropped record, or null when the record does not say.
       * The caller holds the cursor before this ledger (see `fetchEvents`).
       */
      droppedLedger: number | null;
    };

/**
 * Normalise one Horizon record, or report it unusable.
 *
 * A record with no ledger or no close time is dropped rather than repaired:
 * inventing ledger 0 or "now" as the close time writes a transfer at a time
 * and place it never happened, and no later pass can tell it apart from real
 * data. The same goes for a topic/value that does not decode as XDR.
 */
function normalizeEvent(raw: HorizonEventPayload): NormalizeResult {
  const ledger = ledgerOf(raw);
  const dropped: NormalizeResult = { event: null, droppedLedger: ledger };

  const ledgerClosedAt = raw.ledgerClosedAt ?? raw.ledgerCloseTime ?? raw.ledger_close_time;
  if (
    ledger === null ||
    typeof ledgerClosedAt !== "string" ||
    ledgerClosedAt.length === 0 ||
    Number.isNaN(Date.parse(ledgerClosedAt))
  ) {
    return dropped;
  }

  const id = raw.id ?? raw.paging_token;
  const contractId = raw.contractId ?? raw.contract_id;
  if (typeof id !== "string" || id.length === 0) return dropped;
  if (typeof contractId !== "string" || contractId.length === 0) return dropped;

  const rawTopic = raw.topic ?? raw.topics;
  if (!Array.isArray(rawTopic) || rawTopic.length === 0) return dropped;

  const topic: xdr.ScVal[] = [];
  for (const entry of rawTopic) {
    const decoded = decodeScVal(entry);
    if (decoded === null) return dropped;
    topic.push(decoded);
  }

  const value = decodeScVal(raw.value);
  if (value === null) return dropped;

  const txHash = raw.txHash ?? raw.tx_hash;
  return {
    event: {
      id,
      type: "contract",
      ledger,
      ledgerClosedAt,
      contractId,
      txHash: typeof txHash === "string" ? txHash : "",
      topic,
      value,
    },
  };
}

async function fetchJson<T>(url: string, fetchImpl: FetchLike): Promise<T> {
  if (!fetchImpl) {
    throw new Error("[indexer] Global fetch is unavailable.");
  }

  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" },
  });

  if (!response.ok) {
    throw new Error(`[indexer] Horizon request failed with ${response.status}`);
  }

  return response.json() as Promise<T>;
}

export function createHorizonSource(config: HorizonSourceConfig): EventSource {
  const { baseUrl, eventPath, fetchImpl } = config;

  return {
    name: "horizon",
    async isHealthy() {
      try {
        await this.getLatestLedger();
        return true;
      } catch {
        return false;
      }
    },
    async getLatestLedger() {
      const url = buildUrl(baseUrl, "/ledgers", { order: "desc", limit: "1" });

      const payload = await fetchJson<{ _embedded?: { records?: Array<{ sequence?: number }> } }>(url, fetchImpl);
      const latest = payload._embedded?.records?.[0]?.sequence;
      if (typeof latest !== "number") {
        throw new Error("[indexer] Horizon ledger tip unavailable.");
      }
      return latest;
    },
    async fetchEvents(startLedger, endLedger, contractIds, limit = 10_000) {
      const params: Record<string, string> = {
        start_ledger: String(startLedger),
        end_ledger: String(endLedger),
        limit: String(limit),
      };
      if (contractIds.length > 0) {
        params.contract_ids = contractIds.join(",");
      }
      const url = buildUrl(baseUrl, eventPath, params);

      const payload = await fetchJson<{ records?: HorizonEventPayload[]; _embedded?: { records?: HorizonEventPayload[] } }>(url, fetchImpl);
      const records = payload.records ?? payload._embedded?.records ?? [];

      const events: RawEvent[] = [];
      let dropped = 0;
      // Highest ledger the cursor may reach. A dropped record means this page
      // was not fully read: advancing past its ledger would lose that event
      // for good, because nothing re-reads a ledger behind the cursor. Hold
      // the cursor before the earliest dropped ledger so the next poll —
      // which starts at the cursor, inclusively — reads it again. A record
      // with no ledger could sit anywhere in the range, so it holds the
      // cursor at `startLedger`.
      let cursorCap = Number.POSITIVE_INFINITY;
      for (const record of records) {
        const result = normalizeEvent(record);
        if (result.event) {
          events.push(result.event);
        } else {
          dropped++;
          cursorCap = Math.min(
            cursorCap,
            result.droppedLedger === null ? startLedger : result.droppedLedger - 1,
          );
        }
      }

      if (dropped > 0) {
        eventsSkippedTotal.inc(
          { network: resolveNetwork(config.network), reason: "malformed" },
          dropped,
        );
        console.warn(
          `[indexer] Dropped ${dropped} unusable Horizon event record(s); ` +
            `holding cursor at or before ledger ${Math.max(startLedger, cursorCap)}`,
        );
      }

      const highestLedger = events.reduce((max, event) => Math.max(max, event.ledger), startLedger);
      return {
        events,
        // Never below `startLedger`: the cursor must not move backwards when
        // the dropped record sits in the first ledger of the range.
        highestLedger: Math.min(highestLedger, Math.max(startLedger, cursorCap)),
      };
    },
  };
}

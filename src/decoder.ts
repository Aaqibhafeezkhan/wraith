import * as StellarSdk from "@stellar/stellar-sdk";
import type { RawEvent } from "./rpc";
import type { TransferRecord } from "./db";
import { eventsSkippedTotal } from "./metrics";
import type { Network } from "./network";

// ─── Recognised event types ───────────────────────────────────────────────────
// SEP-41 / CAP-67 standard topic[0] symbols
const KNOWN_EVENT_TYPES = new Set(["transfer", "mint", "burn", "clawback"]);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Safely decode an ScVal to its native JS equivalent using stellar-sdk.
 * Returns null if decoding fails so we can skip malformed events gracefully.
 */
function decode(scVal: StellarSdk.xdr.ScVal): unknown {
  return StellarSdk.scValToNative(scVal);
}

/**
 * Decode an Address ScVal to a Stellar/contract address string (G... or C...).
 * Returns null if the ScVal is not an address type.
 */
function decodeAddress(scVal: StellarSdk.xdr.ScVal): string | null {
  if (scVal.switch() !== StellarSdk.xdr.ScValType.scvAddress()) return null;
  const addr = StellarSdk.Address.fromScVal(scVal);
  return addr.toString();
}

/**
 * Decode an event value to a decimal amount string, or null when it carries
 * no amount.
 *
 * CAP-67 values come in two shapes: a bare i128, and — for a muxed
 * destination — a map `{ amount: i128, to_muxed_id: u64 }`. The muxed id is
 * not stored here (that is #351); only the amount is read. Anything else
 * (a string, void, a map without an i128 `amount`, …) has no amount and
 * must be treated as malformed, never stringified into the amount column.
 */
function decodeI128(scVal: StellarSdk.xdr.ScVal): string | null {
  const type = scVal.switch();
  if (type === StellarSdk.xdr.ScValType.scvI128()) {
    const native = StellarSdk.scValToNative(scVal);
    return typeof native === "bigint" ? native.toString() : null;
  }
  if (type === StellarSdk.xdr.ScValType.scvMap()) {
    const entries = scVal.map() ?? [];
    for (const entry of entries) {
      const key = entry.key();
      if (
        key.switch() === StellarSdk.xdr.ScValType.scvSymbol() &&
        key.sym().toString() === "amount"
      ) {
        const val = entry.val();
        if (val.switch() !== StellarSdk.xdr.ScValType.scvI128()) return null;
        const native = StellarSdk.scValToNative(val);
        return typeof native === "bigint" ? native.toString() : null;
      }
    }
    return null;
  }
  return null;
}

/**
 * Resolve the counterparty address of a mint/clawback event from its topics,
 * by topic type rather than fixed position.
 *
 * Protocol 23 (CAP-67) removed the admin topic:
 *   mint:     old ["mint", admin, to]        new ["mint", to] / ["mint", to, asset]
 *   clawback: old ["clawback", admin, from]  new ["clawback", from] / ["clawback", from, asset]
 *
 * The receiver/holder is the last Address topic; a trailing String topic is
 * the Stellar Asset Contract's asset name. Old events still arrive via
 * backfill, so both layouts must decode. Returns null for any other shape.
 */
export function decodeMintClawbackCounterparty(
  topic: StellarSdk.xdr.ScVal[]
): string | null {
  const rest = topic.slice(1);
  // Optional trailing asset string (SAC events).
  if (
    rest.length > 0 &&
    rest[rest.length - 1].switch() === StellarSdk.xdr.ScValType.scvString()
  ) {
    rest.pop();
  }
  // One address (new layout) or admin + counterparty (old layout).
  if (rest.length < 1 || rest.length > 2) return null;
  const addresses = rest.map(decodeAddress);
  if (addresses.some((a) => a === null)) return null;
  return addresses[addresses.length - 1];
}

// ─── Main parser ──────────────────────────────────────────────────────────────

/**
 * Parse a single raw RPC event into a normalised TransferRecord.
 *
 * SEP-41 event structures:
 *
 *   transfer (SEP-41):
 *     topics[0] = Symbol("transfer")
 *     topics[1] = Address(from)
 *     topics[2] = Address(to)
 *     value     = i128(amount)
 *
 *   transfer (SAC, CAP-67) — same, plus a trailing asset topic:
 *     topics[3] = String(asset)   ← ignored; from/to/amount are as above
 *
 * The value type is the fungible/NFT discriminator (#364): only an i128
 * value, or a map with an i128 under amount, is an amount. A `transfer` whose
 * value is a u32/u128 token id (the 3-topic NFT layout) or void (token id in
 * topics[3]) is not a fungible transfer and is refused here;
 * `isNftTransferEvent` claims it instead.
 *
 *   mint (CAP-67 removed the admin topic; old layout still backfilled):
 *     topics    = ["mint", to] | ["mint", to, asset] | ["mint", admin, to]
 *     value     = i128(amount) | { amount: i128, to_muxed_id }
 *
 *   burn:
 *     topics[0] = Symbol("burn")
 *     topics[1] = Address(from)
 *     value     = i128(amount)
 *
 *   clawback (same admin removal as mint):
 *     topics    = ["clawback", from] | ["clawback", from, asset]
 *               | ["clawback", admin, from]
 *     value     = i128(amount)
 *
 * Returns null if the event is not a recognised token event or is malformed.
 */
export function parseEvent(
  raw: RawEvent
): TransferRecord | null {
  const { topic, value, contractId, ledger, ledgerClosedAt, txHash, id: eventId } = raw;

  // ── Sanity checks ─────────────────────────────────────────
  if (!topic || topic.length === 0) return null;

  // topics[0] must be a Symbol naming the event type
  const eventTypeDec = decode(topic[0]);
  if (typeof eventTypeDec !== "string") return null;
  const eventType = eventTypeDec.toLowerCase();
  if (!KNOWN_EVENT_TYPES.has(eventType)) return null;

  // ── Decode amount (value) ─────────────────────────────────
  // A recognised token event whose value carries no i128 amount is
  // malformed: throw so parseEvents skips and counts it as such, rather
  // than storing a stringified non-amount.
  const amount = decodeI128(value);
  if (amount === null) {
    throw new Error(`Malformed ${eventType} event: value carries no i128 amount`);
  }

  // ── Decode addresses by event type ───────────────────────
  let fromAddress: string | null = null;
  let toAddress: string | null = null;

  if (eventType === "transfer") {
    // topics[1] = from, topics[2] = to
    if (topic.length < 3) {
      throw new Error(`Malformed transfer event: expected at least 3 topics, got ${topic.length}`);
    }
    fromAddress = decodeAddress(topic[1]);
    toAddress = decodeAddress(topic[2]);
    if (!fromAddress || !toAddress) {
      throw new Error("Malformed transfer event: invalid from/to address");
    }

  } else if (eventType === "mint") {
    // Receiver by topic type: last Address topic (see helper for layouts).
    toAddress = decodeMintClawbackCounterparty(topic);
    if (!toAddress) {
      throw new Error("Malformed mint event: invalid to address");
    }
    // fromAddress stays null — it's a mint, no sender

  } else if (eventType === "clawback") {
    // Holder by topic type: last Address topic, never the old admin topic.
    fromAddress = decodeMintClawbackCounterparty(topic);
    if (!fromAddress) {
      throw new Error("Malformed clawback event: invalid from address");
    }
    // toAddress stays null

  } else if (eventType === "burn") {
    // topics[1] = from (the holder being burned)
    if (topic.length < 2) {
      throw new Error(`Malformed burn event: expected at least 2 topics, got ${topic.length}`);
    }
    fromAddress = decodeAddress(topic[1]);
    if (!fromAddress) {
      throw new Error("Malformed burn event: invalid from address");
    }
    // toAddress stays null
  }

  return {
    contractId,
    eventType,
    fromAddress,
    toAddress,
    amount,
    ledger,
    ledgerClosedAt: new Date(ledgerClosedAt),
    txHash,
    eventId,
  };
}

/**
 * Parse a batch of raw events, skipping unrecognised or malformed ones.
 *
 * `parseEvent` throws on malformed token events; one such event must not fail
 * the whole batch, or the indexer retries the same ledger range forever.
 *
 * `network` is required so `events_skipped_total` can be pinned to a chain in
 * a process that runs a testnet loop and a mainnet loop simultaneously.
 */
export function parseEvents(rawEvents: RawEvent[], network: Network): TransferRecord[] {
  const records: TransferRecord[] = [];
  let skipped = 0;
  let failed = 0;

  for (const raw of rawEvents) {
    let record: TransferRecord | null;
    try {
      record = parseEvent(raw);
    } catch (err) {
      failed++;
      console.warn(`[parser] Failed to decode event ${raw.id}: ${(err as Error).message}`);
      continue;
    }
    if (record) {
      records.push(record);
    } else {
      skipped++;
    }
  }

  if (skipped > 0) {
    eventsSkippedTotal.inc({ network, reason: "unrecognised" }, skipped);
    console.debug(`[parser] Skipped ${skipped} non-token events out of ${rawEvents.length}`);
  }
  if (failed > 0) {
    eventsSkippedTotal.inc({ network, reason: "malformed" }, failed);
    console.warn(`[parser] Skipped ${failed} malformed events out of ${rawEvents.length}`);
  }

  return records;
}

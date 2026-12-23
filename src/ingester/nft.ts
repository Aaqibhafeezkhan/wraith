import {
  scValToNative,
  Address,
  Contract,
  TransactionBuilder,
  Account,
  Networks,
  xdr,
} from "@stellar/stellar-sdk";
import type { RawEvent } from "../rpc";
import { getRpc } from "../rpc";
import { resolveNetwork, type Network } from "../network";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface NftTransferRecord {
  contractId: string;
  tokenId: string;
  fromAddress: string | null;
  toAddress: string | null;
  ledger: number;
  ledgerClosedAt: Date;
  txHash: string;
  eventId: string;
}

export interface NftMetadataPayload {
  name?: string;
  tokenUri?: string;
}

// ─── Detection ────────────────────────────────────────────────────────────────

/**
 * Is this `transfer` event an NFT movement, rather than a fungible one?
 *
 * Topic count alone cannot decide it (#364). The layouts that reach here:
 *
 *   NFT, token id in a topic:
 *     topics = [Symbol("transfer"), Address(from), Address(to), ScVal(token_id)]
 *     value  = void
 *   NFT, token id in the value (the shape mint/burn already use):
 *     topics = [Symbol("transfer"), Address(from), Address(to)]
 *     value  = u32(token_id)  (u128 ids are accepted too)
 *   SEP-41 fungible:
 *     topics = [Symbol("transfer"), Address(from), Address(to)]
 *     value  = i128(amount)
 *   SAC fungible (CAP-67):
 *     topics = [Symbol("transfer"), Address(from), Address(to), String(asset)]
 *     value  = i128(amount)
 *
 * The SAC layout has four topics, so the old `length >= 4` test claimed it
 * for the NFT path and filed the asset string ("native", …) as a token id,
 * while the amount never reached `TokenTransfer`, account summaries, or the
 * transfer stream. Decide by the value instead, exactly as
 * {@link isNftMintOrBurnEvent} already does: an `i128` value is an amount,
 * so the event is fungible however many topics it carries. Only a
 * non-`i128` event is an NFT transfer — with its token id in the fourth
 * topic, or, on the three-topic layout, a `u32`/`u128` token id in the
 * value where a fungible amount would otherwise sit.
 */
export function isNftTransferEvent(raw: RawEvent): boolean {
  if (!raw.topic || raw.topic.length < 3) return false;
  try {
    const sym = scValToNative(raw.topic[0]);
    if (sym !== "transfer") return false;
    if (raw.topic[1].switch() !== xdr.ScValType.scvAddress()) return false;
    if (raw.topic[2].switch() !== xdr.ScValType.scvAddress()) return false;
    // An i128 value is a fungible amount, regardless of topic count. This
    // is what releases the 4-topic SAC transfer to the fungible decoder.
    // A map is the wrapped amount of a transfer to a muxed address:
    // { amount, to_muxed_id }.
    const valueType = raw.value.switch();
    if (valueType === xdr.ScValType.scvI128() || valueType === xdr.ScValType.scvMap()) return false;
    if (raw.topic.length >= 4) return true;
    // Three topics and no amount: an NFT only if the value is a token id
    // of the integer kinds this module already recognises (u32 on
    // mint/burn, u128 in a transfer topic). Anything else — void, a
    // string, a struct — is not claimed either way.
    return valueType === xdr.ScValType.scvU32() || valueType === xdr.ScValType.scvU128();
  } catch {
    return false;
  }
}

/**
 * A mint or a burn of a non-fungible token.
 *
 * These are not transfers and do not look like them. `stellar-tokens` emits
 *
 *     mint: topics = (Symbol("mint"), Address(to)),   data = u32(token_id)
 *     burn: topics = (Symbol("burn"), Address(from)), data = u32(token_id)
 *
 * — two topics, where a transfer has three or four, and the token id in the
 * DATA rather than a topic. `isNftTransferEvent` requires `"transfer"`, so
 * for a long time a minted NFT was invisible to this indexer until somebody
 * sent it on. Both Veil Names and Veil-ians mint straight to the buyer and are
 * usually never transferred at all, so their holders were shown an empty
 * gallery over a token the chain had recorded.
 *
 * The discriminator against a FUNGIBLE burn — which is also two topics,
 * `(Symbol("burn"), Address(from))` — is the data type: a token id is `u32`,
 * an amount is `i128`. Matching on the symbol alone would file every fungible
 * burn in the chain as an NFT.
 */
export function isNftMintOrBurnEvent(raw: RawEvent): boolean {
  if (!raw.topic || raw.topic.length !== 2) return false;
  try {
    const sym = scValToNative(raw.topic[0]);
    if (sym !== "mint" && sym !== "burn") return false;
    if (raw.topic[1].switch() !== xdr.ScValType.scvAddress()) return false;
    // A token id, not an amount.
    if (raw.value.switch() !== xdr.ScValType.scvU32()) return false;
  } catch {
    return false;
  }
  return true;
}

/** Any event this module can turn into a holding change. */
export function isNftEvent(raw: RawEvent): boolean {
  return isNftTransferEvent(raw) || isNftMintOrBurnEvent(raw);
}

// ─── Decoding ─────────────────────────────────────────────────────────────────

function decodeTokenId(scVal: xdr.ScVal): string {
  try {
    const native = scValToNative(scVal);
    if (typeof native === "bigint") return native.toString();
    if (typeof native === "number") return String(native);
    if (native instanceof Uint8Array) return Buffer.from(native).toString("hex");
    if (typeof native === "string") return native;
    return String(native);
  } catch {
    // Fall back to raw XDR base64 so we never lose the event
    return scVal.toXDR("base64");
  }
}

/**
 * Parse a single raw RPC event into a NftTransferRecord.
 * Returns null for non-NFT events; never throws.
 */
export function parseNftTransferEvent(raw: RawEvent): NftTransferRecord | null {
  const { topic, contractId, ledger, ledgerClosedAt, txHash, id: eventId } = raw;

  // A mint has no sender and a burn has no recipient; the record type has
  // always allowed both to be null, and `currentHoldings` already reads
  // ownership off `toAddress`, so a mint lands as a holding with nothing else
  // to change.
  if (isNftMintOrBurnEvent(raw)) {
    try {
      const party = Address.fromScVal(topic[1]).toString();
      const minting = scValToNative(topic[0]) === "mint";
      return {
        contractId,
        tokenId: decodeTokenId(raw.value),
        fromAddress: minting ? null : party,
        toAddress: minting ? party : null,
        ledger,
        ledgerClosedAt: new Date(ledgerClosedAt),
        txHash,
        eventId,
      };
    } catch {
      return null;
    }
  }

  if (!isNftTransferEvent(raw)) return null;
  try {
    const fromAddress = Address.fromScVal(topic[1]).toString();
    const toAddress = Address.fromScVal(topic[2]).toString();
    // Token id in the fourth topic, or in the value on the 3-topic layout.
    const tokenId = decodeTokenId(topic.length >= 4 ? topic[3] : raw.value);
    return {
      contractId,
      tokenId,
      fromAddress,
      toAddress,
      ledger,
      ledgerClosedAt: new Date(ledgerClosedAt),
      txHash,
      eventId,
    };
  } catch {
    return null;
  }
}

/**
 * Parse a batch of raw events, returning only NFT transfer records.
 */
export function parseNftEvents(
  rawEvents: RawEvent[]
): Array<{ record: NftTransferRecord; tokenIdScVal: xdr.ScVal }> {
  const results: Array<{ record: NftTransferRecord; tokenIdScVal: xdr.ScVal }> = [];
  for (const raw of rawEvents) {
    if (!isNftEvent(raw)) continue;
    const record = parseNftTransferEvent(raw);
    if (record) {
      // The token id is the fourth topic on a 4-topic transfer, and the
      // data everywhere else (mint/burn, and a 3-topic transfer).
      results.push({
        record,
        tokenIdScVal:
          isNftTransferEvent(raw) && raw.topic.length >= 4 ? raw.topic[3] : raw.value,
      });
    }
  }
  return results;
}

// ─── Metadata fetch ───────────────────────────────────────────────────────────

/**
 * Source account for read-only simulations. Any valid address works — it
 * doesn't need funds. Same constant `src/rpc.ts` uses for the same job; it
 * must stay a full, valid strkey (`StrKey.isValidEd25519PublicKey`), because
 * `new Account(...)` throws on anything else and the lookup then never runs.
 */
export const NFT_METADATA_SIMULATION_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/**
 * One simulated getter call, in three outcomes that must not be conflated:
 *  - `value`: the contract answered with a string;
 *  - `absent`: the chain answered that there is no such function (or no such
 *    contract) — that IS an answer, and it is worth saving;
 *  - `failed`: the call could not be made or its answer could not be read
 *    (transport error, timeout, an unrelated host trap) — nothing was
 *    learned, so nothing may be saved as if it were an answer.
 */
type GetterOutcome =
  | { kind: "value"; value: string }
  | { kind: "absent" }
  | { kind: "failed" };

/**
 * Simulation errors that mean "this contract has no such function" (or is not
 * there at all), as opposed to a call that failed for some other reason.
 * Soroban reports a missing export as a WasmVm InvalidAction trap with this
 * wording in the error/diagnostic text.
 */
const ABSENT_FUNCTION_PATTERNS: RegExp[] = [
  /non-existent contract function/i,
  /no such function/i,
  /unknown function/i,
  /function .* not found/i,
  /contract .* not found/i,
  /missing.*contract (instance|code)/i,
];

function isAbsentFunctionError(sim: unknown): boolean {
  if (!sim || typeof sim !== "object") return false;
  const error = (sim as { error?: unknown }).error;
  if (typeof error !== "string") return false;
  return ABSENT_FUNCTION_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * Lazily fetch NFT metadata by simulating contract calls.
 * Tries `token_uri(token_id)` and `name()` — both optional by spec.
 *
 * Returns the payload when both calls produced an answer (a value, or a
 * definite "no such function") — including `{}` for a contract that truly
 * has neither. Returns `null` when either call could not be made: nothing
 * was learned, the caller must write no row, and the token stays uncached
 * for a later retry. A value fetched alongside a failed call is discarded
 * for the same reason — saving it would cache the failed half as "absent"
 * forever. Never throws for RPC/transport failures.
 */
export async function fetchNftMetadata(
  contractId: string,
  tokenIdScVal: xdr.ScVal,
  network?: Network
): Promise<NftMetadataPayload | null> {
  // Read from the caller's network rather than the process-wide env var: with
  // one loop per network, a module-level lookup would sign every simulation
  // with whichever passphrase happened to be configured, so a mainnet metadata
  // read would be built against the testnet passphrase and simulate wrongly.
  const net = resolveNetwork(network);
  const networkPassphrase = net === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

  const dummy = new Account(NFT_METADATA_SIMULATION_SOURCE, "0");
  const contract = new Contract(contractId);
  const rpc = getRpc(net);

  async function callGetter(method: string, args: xdr.ScVal[]): Promise<GetterOutcome> {
    try {
      const tx = new TransactionBuilder(dummy, { fee: "100", networkPassphrase })
        .addOperation(contract.call(method, ...args))
        .setTimeout(30)
        .build();
      const sim = await rpc.simulateTransaction(tx);
      if ("result" in sim && sim.result) {
        const val = scValToNative(sim.result.retval);
        // A non-string answer is still an answer: this getter does not
        // provide metadata we can store, which is the same as absent.
        return typeof val === "string" ? { kind: "value", value: val } : { kind: "absent" };
      }
      if (isAbsentFunctionError(sim)) return { kind: "absent" };
      // A simulation error for any other reason, or no result at all: the
      // call did not produce an answer worth saving.
      return { kind: "failed" };
    } catch {
      // Transport failure / timeout / undecodable response: nothing learned.
      return { kind: "failed" };
    }
  }

  // Sequential, as before: the enrichment pool already bounds how many
  // tokens are looked up at once, and doubling each lookup's in-flight
  // simulations would double that bound against the RPC endpoint.
  const tokenUri = await callGetter("token_uri", [tokenIdScVal]);
  const name = await callGetter("name", []);

  if (tokenUri.kind === "failed" || name.kind === "failed") return null;

  const result: NftMetadataPayload = {};
  if (tokenUri.kind === "value") result.tokenUri = tokenUri.value;
  if (name.kind === "value") result.name = name.value;
  return result;
}

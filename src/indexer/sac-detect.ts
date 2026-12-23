/**
 * Stellar Asset Contract (SAC) detection (#136).
 *
 * A SAC is the canonical contract that wraps a *classic* Stellar asset (native
 * XLM or a `CODE:ISSUER` credit) so it can be used from Soroban. Unlike an
 * ordinary Soroban token — whose contract instance points at uploaded Wasm via
 * a code hash — a SAC's instance carries the special "Stellar Asset" executable
 * built into the host. Detecting this lets consumers tell a wrapped classic
 * asset apart from a native Soroban token.
 *
 * Detection strategy:
 *   1. Read the contract's instance ledger entry (the ContractData entry keyed
 *      by `ScVal::LedgerKeyContractInstance`).
 *   2. Inspect its executable: SACs use `ContractExecutableStellarAsset`, Wasm
 *      tokens use `ContractExecutableWasm(hash)`.
 *
 * A real answer (the instance was read, and it is or is not a SAC) is
 * immutable for the lifetime of a contract, so it is cached in memory keyed
 * by contract ID. A failed lookup is not an answer and is never cached as
 * one (#377): this batch is tagged `false` so ingest never blocks, and a
 * later batch asks again, with a growing wait between tries for a contract
 * that keeps failing.
 */

import { Address, xdr } from "@stellar/stellar-sdk";
import { getRpc } from "../rpc";
import { resolveNetwork, type Network } from "../network";

// ─── Known SACs ───────────────────────────────────────────────────────────────
// The native XLM SAC on mainnet and testnet. These are fixed by the network and
// never change, so we short-circuit detection (and any RPC call) for them.
const KNOWN_SAC_IDS = new Set<string>([
  "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA", // mainnet native XLM
  "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", // testnet native XLM
]);

// ─── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * True when a contract executable is the built-in Stellar Asset executable
 * (i.e. the contract is a SAC) rather than uploaded Wasm.
 */
export function executableIsSac(executable: xdr.ContractExecutable): boolean {
  return (
    executable.switch().value ===
    xdr.ContractExecutableType.contractExecutableStellarAsset().value
  );
}

/**
 * True when a decoded contract-instance ScVal describes a SAC.
 * Returns false for any non-instance value.
 */
export function instanceValIsSac(val: xdr.ScVal): boolean {
  if (val.switch().value !== xdr.ScValType.scvContractInstance().value) {
    return false;
  }
  return executableIsSac(val.instance().executable());
}

// ─── Instance fetch ───────────────────────────────────────────────────────────

/**
 * Outcome of one instance lookup. "failed" (the lookup itself did not
 * complete: timeout, rate limit, RPC error) is expressed separately from
 * "no-instance" (the lookup completed and the ledger holds no instance
 * entry for the contract), because only a read instance is a real answer.
 */
export type InstanceFetchResult =
  | { status: "found"; val: xdr.ScVal }
  | { status: "no-instance" }
  | { status: "failed" };

/** Fetches a contract's instance entry. Injectable for testing. */
export type InstanceFetcher = (contractId: string) => Promise<InstanceFetchResult>;

async function fetchInstanceVal(
  contractId: string,
  network?: Network,
): Promise<InstanceFetchResult> {
  try {
    // getLedgerEntries, not getContractData: the SDK's getContractData wraps
    // every underlying error (timeout, rate limit, …) in a 404 "not found",
    // which would make a failed lookup indistinguishable from a missing
    // entry — exactly the confusion #377 is about. Here a completed call
    // with no entries is "no-instance" and a throw is "failed".
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
    const result = await getRpc(network).getLedgerEntries(key);
    const entry = result.entries[0];
    if (!entry) return { status: "no-instance" };
    return { status: "found", val: entry.val.contractData().val() };
  } catch {
    return { status: "failed" };
  }
}

// ─── Cached detection ─────────────────────────────────────────────────────────

/** Real answers only: the instance was read and classified. */
const cache = new Map<string, boolean>();

/**
 * Unresolved lookups, per contract: how many tries have failed to produce a
 * real answer, and the earliest time the next try may run. Kept apart from
 * `cache` so a failure can never be read back as an answer.
 */
const failures = new Map<string, { attempts: number; nextRetryAt: number }>();

/**
 * Wait before retrying a contract whose lookups keep failing, by attempt:
 * the first failure retries on the very next batch (a single timeout should
 * heal immediately), then the wait doubles from 5s up to a 5-minute cap so a
 * persistently failing contract is not looked up on every batch.
 */
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 300_000;

function retryDelayMs(attempts: number): number {
  if (attempts <= 1) return 0;
  return Math.min(RETRY_BASE_MS * 2 ** (attempts - 2), RETRY_MAX_MS);
}

/** Cache key — namespaced by network so concurrent loops never share entries. */
const cacheKey = (network: Network, contractId: string) => `${network}:${contractId}`;

/**
 * Detect whether `contractId` is a Stellar Asset Contract. Real answers are
 * cached per contract; a failed lookup returns `false` for this batch only
 * and is retried by a later batch (see the retry wait above).
 *
 * A contract with no instance entry is treated like a failure, not a real
 * "no": an archived/evicted SAC instance also reads as no entry (notably
 * when backfilling old ledgers), and caching that as `false` would repeat
 * #377 for exactly the contracts it is about. The cost of retrying is one
 * backed-off lookup; the cost of caching a wrong "no" is wrong rows until
 * restart. The interface still reports "no-instance" separately from
 * "failed" so the two remain distinguishable if that policy ever changes.
 *
 * @param contractId    The C... contract address to classify.
 * @param fetchInstance Override the instance fetcher (used in tests).
 */
export async function detectSac(
  contractId: string,
  fetchInstance?: InstanceFetcher,
  network?: Network,
): Promise<boolean> {
  if (KNOWN_SAC_IDS.has(contractId)) return true;

  const net = resolveNetwork(network);
  const key = cacheKey(net, contractId);

  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const failure = failures.get(key);
  if (failure && Date.now() < failure.nextRetryAt) return false;

  const fetcher = fetchInstance ?? ((id: string) => fetchInstanceVal(id, net));
  let result: InstanceFetchResult;
  try {
    result = await fetcher(contractId);
  } catch {
    // A fetcher that throws instead of reporting "failed" is still just a
    // failed lookup: tag this batch false, never block ingest.
    result = { status: "failed" };
  }

  if (result.status === "found") {
    const isSac = instanceValIsSac(result.val);
    cache.set(key, isSac);
    failures.delete(key);
    return isSac;
  }

  const attempts = (failure?.attempts ?? 0) + 1;
  failures.set(key, { attempts, nextRetryAt: Date.now() + retryDelayMs(attempts) });
  return false;
}

/**
 * Resolve SAC status for many contracts at once, de-duplicating IDs so each
 * unique contract is looked up at most once. Returns a Map keyed by contract ID.
 */
export async function detectSacBatch(
  contractIds: Iterable<string>,
  fetchInstance?: InstanceFetcher,
  network?: Network,
): Promise<Map<string, boolean>> {
  const unique = [...new Set(contractIds)];
  const results = await Promise.all(
    unique.map(async (id) => [id, await detectSac(id, fetchInstance, network)] as const),
  );
  return new Map(results);
}

/**
 * Tag a batch of transfer-like records (anything carrying a `contractId` and a
 * mutable `isSac`) with their SAC status. Records are mutated in place and also
 * returned for convenience. One RPC lookup per unique, unknown contract.
 */
export async function tagSacTransfers<T extends { contractId: string; isSac?: boolean }>(
  records: T[],
  fetchInstance?: InstanceFetcher,
  network?: Network,
): Promise<T[]> {
  if (records.length === 0) return records;
  const byContract = await detectSacBatch(
    records.map((r) => r.contractId),
    fetchInstance,
    network,
  );
  for (const record of records) {
    record.isSac = byContract.get(record.contractId) ?? false;
  }
  return records;
}

/** Clear the in-memory SAC cache and failure backoff. Intended for tests. */
export function _clearSacCache(): void {
  cache.clear();
  failures.clear();
}

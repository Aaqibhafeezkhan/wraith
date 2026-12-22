import { StrKey } from "@stellar/stellar-sdk";

/**
 * Warnings already emitted, keyed by variable name and bad entry.
 *
 * The `resolve…ContractIds` functions run on loop starts, plans and some
 * request paths, so warning on every call would repeat the same line for the
 * life of the process. One warning per variable per bad entry per process is
 * enough for an operator to find and fix the typo; a restart re-reports it.
 */
const warnedInvalidEntries = new Set<string>();

/**
 * Parse a comma-separated contract-id setting.
 *
 * Trims entries, drops empties and duplicates, and keeps only ids that pass
 * `StrKey.isValidContract`. Anything else — a truncated id, a stray quote, a
 * `G…` account address pasted by mistake — is dropped with one warning naming
 * the variable and the bad entry, and never reaches the RPC: `getEvents`
 * answers a single bad id by failing the whole request
 * (`invalid contract ID: <id>`), which would take every other contract on the
 * network down with it and retry the same request for ever.
 *
 * Never throws: a bad setting is a warning, not a reason to stop the process.
 */
export function parseContractIdList(raw: string, variableName: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();

  for (const entry of raw.split(",")) {
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    if (StrKey.isValidContract(id)) {
      ids.push(id);
      continue;
    }

    const warningKey = `${variableName}\0${id}`;
    if (!warnedInvalidEntries.has(warningKey)) {
      warnedInvalidEntries.add(warningKey);
      console.warn(
        `[config] Ignoring "${id}" in ${variableName}: not a valid contract ` +
          `address, so it will not be watched. Check for a typo or a ` +
          `G… account address pasted in place of a C… contract id.`,
      );
    }
  }

  return ids;
}

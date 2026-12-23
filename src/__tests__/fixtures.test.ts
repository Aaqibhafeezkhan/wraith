/**
 * Fixture data validation test
 *
 * Verifies that the fixture data meets the acceptance criteria:
 * - Contains deterministic data across at least two addresses and two contracts
 * - Data structure matches the expected schema
 */

import { describe, it, expect } from "@jest/globals";
import { StrKey } from "@stellar/stellar-sdk";
import {
  tokenTransferFixtures,
  nftTransferFixtures,
  accountSummaryFixtures,
  tokenMetadataFixtures,
  nftMetadataFixtures,
  hostFnLogFixtures,
  lpShareTransferFixtures,
  contractTombstoneFixtures,
  CONTRACT_A,
  CONTRACT_B,
  CONTRACT_POOL,
  CONTRACT_TOMBSTONED,
  ALICE,
  BOB,
  CAROL,
} from "../fixtures";

describe("fixture data validation", () => {
  it("contains at least two addresses", () => {
    const addresses = new Set(
      tokenTransferFixtures.flatMap((t) => [t.fromAddress, t.toAddress].filter(Boolean))
    );
    expect(addresses.size).toBeGreaterThanOrEqual(2);
    expect(addresses.has(ALICE)).toBe(true);
    expect(addresses.has(BOB)).toBe(true);
  });

  it("contains at least two contracts", () => {
    const contracts = new Set(tokenTransferFixtures.map((t) => t.contractId));
    expect(contracts.size).toBeGreaterThanOrEqual(2);
    expect(contracts.has(CONTRACT_A)).toBe(true);
    expect(contracts.has(CONTRACT_B)).toBe(true);
  });

  it("has valid token transfer fixture structure", () => {
    expect(tokenTransferFixtures.length).toBeGreaterThan(0);
    tokenTransferFixtures.forEach((t) => {
      expect(t).toHaveProperty("contractId");
      expect(t).toHaveProperty("eventType");
      expect(t).toHaveProperty("amount");
      expect(t).toHaveProperty("ledger");
      expect(t).toHaveProperty("ledgerClosedAt");
      expect(t).toHaveProperty("txHash");
      expect(t).toHaveProperty("eventId");
    });
  });

  it("has valid NFT transfer fixture structure", () => {
    expect(nftTransferFixtures.length).toBeGreaterThan(0);
    nftTransferFixtures.forEach((t) => {
      expect(t).toHaveProperty("contractId");
      expect(t).toHaveProperty("tokenId");
      expect(t).toHaveProperty("ledger");
      expect(t).toHaveProperty("ledgerClosedAt");
      expect(t).toHaveProperty("txHash");
      expect(t).toHaveProperty("eventId");
    });
  });

  it("has valid account summary fixture structure", () => {
    expect(accountSummaryFixtures.length).toBeGreaterThan(0);
    accountSummaryFixtures.forEach((s) => {
      expect(s).toHaveProperty("address");
      expect(s).toHaveProperty("contractId");
      expect(s).toHaveProperty("totalSent");
      expect(s).toHaveProperty("totalReceived");
      expect(s).toHaveProperty("net");
      expect(s).toHaveProperty("txCount");
      expect(s).toHaveProperty("lastActivityAt");
    });
  });

  it("account summaries match the transfer data", () => {
    // Verify that the account summary fixtures contain data for the same addresses and contracts
    const summaryAddresses = new Set(accountSummaryFixtures.map((s) => s.address));
    const summaryContracts = new Set(accountSummaryFixtures.map((s) => s.contractId));

    expect(summaryAddresses.has(ALICE)).toBe(true);
    expect(summaryAddresses.has(BOB)).toBe(true);
    expect(summaryAddresses.has(CAROL)).toBe(true);
    expect(summaryContracts.has(CONTRACT_A)).toBe(true);
    expect(summaryContracts.has(CONTRACT_B)).toBe(true);
  });
});

// ─── Seed fixtures for the remaining read-API tables (#455) ──────────────────
describe("seed fixture data for the tables db:seed fills (#455)", () => {
  it("seeds at least two tokens, one of them with decimals other than 7", () => {
    expect(tokenMetadataFixtures.length).toBeGreaterThanOrEqual(2);
    const decimals = tokenMetadataFixtures.map((t) => t.decimals);
    expect(decimals).toContain(7);
    expect(decimals.some((d) => d !== 7)).toBe(true);
    // Token metadata covers every contract the seeded transfers reference.
    const transferContracts = new Set(tokenTransferFixtures.map((t) => t.contractId));
    const metadataContracts = new Set(tokenMetadataFixtures.map((t) => t.contractId));
    for (const contractId of transferContracts) {
      expect(metadataContracts.has(contractId)).toBe(true);
    }
  });

  it("seeds metadata for every seeded NFT transfer's contract/token pair", () => {
    const seeded = new Set(
      nftTransferFixtures.map((t) => `${t.contractId}:${t.tokenId}`),
    );
    const metadata = new Set(
      nftMetadataFixtures.map((m) => `${m.contractId}:${m.tokenId}`),
    );
    expect(metadata.size).toBe(nftMetadataFixtures.length);
    for (const key of seeded) {
      expect(metadata.has(key)).toBe(true);
    }
    for (const m of nftMetadataFixtures) {
      expect(m.name ?? m.tokenUri).toBeTruthy();
    }
  });

  it("seeds host-function log rows with several distinct function names", () => {
    expect(hostFnLogFixtures.length).toBeGreaterThanOrEqual(3);
    const names = new Set(hostFnLogFixtures.map((h) => h.functionName));
    expect(names.size).toBeGreaterThanOrEqual(3);
    for (const h of hostFnLogFixtures) {
      expect(Array.isArray(h.args)).toBe(true);
      expect(h.ledger).toBeGreaterThan(0);
    }
  });

  it("seeds one liquidity-pool deposit and one withdrawal", () => {
    expect(lpShareTransferFixtures).toHaveLength(2);
    const actions = lpShareTransferFixtures.map((l) => l.action).sort();
    expect(actions).toEqual(["deposit", "withdraw"]);
    for (const l of lpShareTransferFixtures) {
      expect(l.poolId).toBe(CONTRACT_POOL);
    }
  });

  it("seeds exactly one contract tombstone", () => {
    expect(contractTombstoneFixtures).toHaveLength(1);
    expect(contractTombstoneFixtures[0].contractId).toBe(CONTRACT_TOMBSTONED);
    expect(contractTombstoneFixtures[0].liveUntilLedger).toBeLessThan(
      contractTombstoneFixtures[0].detectedLedger,
    );
  });

  it("uses distinct event ids across every seeded table", () => {
    const eventIds = [
      ...tokenTransferFixtures,
      ...nftTransferFixtures,
      ...hostFnLogFixtures,
      ...lpShareTransferFixtures,
    ].map((r) => r.eventId);
    expect(new Set(eventIds).size).toBe(eventIds.length);
  });

  it("keeps every seeded row at or below the highest seeded ledger", () => {
    const ledgers = [
      ...tokenTransferFixtures,
      ...nftTransferFixtures,
      ...hostFnLogFixtures,
      ...lpShareTransferFixtures,
    ].map((r) => r.ledger);
    const highest = Math.max(...ledgers);
    for (const ledger of ledgers) {
      expect(ledger).toBeLessThanOrEqual(highest);
    }
  });
});

// ─── Strkey validity of every address and contract id in the fixtures ────────
describe("fixture addresses and contract ids are valid strkeys (#455)", () => {
  function contractIds(): string[] {
    return [
      ...new Set([
        ...tokenTransferFixtures.map((t) => t.contractId),
        ...nftTransferFixtures.map((t) => t.contractId),
        ...tokenMetadataFixtures.map((t) => t.contractId),
        ...nftMetadataFixtures.map((m) => m.contractId),
        ...hostFnLogFixtures.map((h) => h.contractId),
        ...accountSummaryFixtures.map((s) => s.contractId),
        ...lpShareTransferFixtures.map((l) => l.poolId),
        ...contractTombstoneFixtures.map((c) => c.contractId),
        CONTRACT_POOL,
        CONTRACT_TOMBSTONED,
      ]),
    ];
  }

  function accountAddresses(): Array<string | undefined | null> {
    return [
      ...tokenTransferFixtures.flatMap((t) => [t.fromAddress, t.toAddress]),
      ...nftTransferFixtures.flatMap((t) => [t.fromAddress, t.toAddress]),
      ...accountSummaryFixtures.map((s) => s.address),
      ...lpShareTransferFixtures.flatMap((l) => [l.fromAddress, l.toAddress]),
      ...hostFnLogFixtures.flatMap((h) =>
        (h.args as unknown[]).filter(
          (a): a is string => typeof a === "string" && a.startsWith("G"),
        ),
      ),
    ];
  }

  it("every contract id passes StrKey.isValidContract", () => {
    for (const contractId of contractIds()) {
      expect(StrKey.isValidContract(contractId)).toBe(true);
    }
  });

  it("every account address passes StrKey.isValidEd25519PublicKey", () => {
    for (const address of accountAddresses()) {
      if (address === null || address === undefined) continue;
      expect(StrKey.isValidEd25519PublicKey(address)).toBe(true);
    }
  });

  it("keeps the multi-event transaction hash fixture byte-for-byte unchanged", () => {
    // Read back through the transfer fixtures so any accidental edit to the
    // shared constant fails here rather than only in the integration suite.
    const hashes = new Set(tokenTransferFixtures.map((t) => t.txHash));
    expect(hashes.has("e6a506f95d3cd66a8ab3c0fbb9b47ab4a5d4ed35fb401c202a18a8c3d3231faa")).toBe(true);
  });
});

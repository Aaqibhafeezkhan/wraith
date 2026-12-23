/**
 * Unit tests for the seed script's pure logic (#455): argument parsing for both
 * --network spellings and each new flag, the production refusal for --reset,
 * the reset table list, and the --fresh-dates shift. Nothing here touches a
 * database — scripts/seed.ts is a thin driver over these decisions.
 */

import { describe, it, expect } from "@jest/globals";
import {
  assertResetAllowed,
  buildSeedRows,
  highestSeededLedger,
  parseSeedArgs,
  SEED_TABLE_NAMES,
} from "../seed";
import {
  accountSummaryFixtures,
  contractTombstoneFixtures,
  hostFnLogFixtures,
  lpShareTransferFixtures,
  nftMetadataFixtures,
  nftTransferFixtures,
  tokenMetadataFixtures,
  tokenTransferFixtures,
} from "../fixtures";

const NO_ENV: { STELLAR_NETWORK?: string; NODE_ENV?: string } = {};

/**
 * Fixture rows come back in Prisma create-many input shape, whose date columns
 * accept `string | Date` and may be optional; every assertion goes through this
 * normalizer so the fixtures stay compared by value, not by TS narrowing.
 */
const ms = (value: string | Date | undefined): number =>
  new Date(value ?? 0).getTime();

describe("parseSeedArgs", () => {
  it("defaults to testnet when nothing is given", () => {
    expect(parseSeedArgs([], NO_ENV)).toEqual({
      network: "testnet",
      freshDates: false,
      reset: false,
    });
  });

  it("reads --network=mainnet (equals spelling)", () => {
    expect(parseSeedArgs(["--network=mainnet"], NO_ENV).network).toBe("mainnet");
  });

  it("reads --network mainnet (spaced spelling)", () => {
    expect(parseSeedArgs(["--network", "mainnet"], NO_ENV).network).toBe("mainnet");
  });

  it("falls back to STELLAR_NETWORK when no flag is present", () => {
    expect(parseSeedArgs([], { STELLAR_NETWORK: "mainnet" }).network).toBe("mainnet");
    // An explicit flag still wins over the environment.
    expect(
      parseSeedArgs(["--network=testnet"], { STELLAR_NETWORK: "mainnet" }).network,
    ).toBe("testnet");
  });

  it("throws for an unknown network, naming the value it refused", () => {
    expect(() => parseSeedArgs(["--network", "mainet"], NO_ENV)).toThrow(
      /Invalid network: "mainet"/,
    );
    expect(() => parseSeedArgs(["--network=devnet"], NO_ENV)).toThrow(
      /Valid values: testnet, mainnet/,
    );
  });

  it("parses --fresh-dates bare, absent, and with an explicit false", () => {
    expect(parseSeedArgs(["--fresh-dates"], NO_ENV).freshDates).toBe(true);
    expect(parseSeedArgs([], NO_ENV).freshDates).toBe(false);
    expect(parseSeedArgs(["--fresh-dates=false"], NO_ENV).freshDates).toBe(false);
    expect(parseSeedArgs(["--fresh-dates=true"], NO_ENV).freshDates).toBe(true);
  });

  it("parses --reset bare, absent, and with an explicit true", () => {
    expect(parseSeedArgs(["--reset"], NO_ENV).reset).toBe(true);
    expect(parseSeedArgs([], NO_ENV).reset).toBe(false);
    expect(parseSeedArgs(["--reset=true"], NO_ENV).reset).toBe(true);
    expect(parseSeedArgs(["--reset=false"], NO_ENV).reset).toBe(false);
  });

  it("parses several flags together in either spelling", () => {
    expect(
      parseSeedArgs(
        ["--network", "mainnet", "--fresh-dates", "--reset=false"],
        NO_ENV,
      ),
    ).toEqual({ network: "mainnet", freshDates: true, reset: false });
  });
});

describe("assertResetAllowed", () => {
  const resetArgs = { network: "testnet" as const, freshDates: false, reset: true };
  const plainArgs = { network: "testnet" as const, freshDates: false, reset: false };

  it("refuses --reset when NODE_ENV is production", () => {
    expect(() =>
      assertResetAllowed(resetArgs, { NODE_ENV: "production" }),
    ).toThrow(/--reset refuses to run with NODE_ENV=production/);
  });

  it("allows --reset outside production and ignores NODE_ENV without the flag", () => {
    expect(() =>
      assertResetAllowed(resetArgs, { NODE_ENV: "development" }),
    ).not.toThrow();
    expect(() =>
      assertResetAllowed(plainArgs, { NODE_ENV: "production" }),
    ).not.toThrow();
  });
});

describe("SEED_TABLE_NAMES — the only tables --reset may delete", () => {
  it("lists exactly the tables the seed writes", () => {
    expect([...SEED_TABLE_NAMES]).toEqual([
      "TokenTransfer",
      "NftTransfer",
      "AccountSummary",
      "TokenMetadata",
      "NftMetadata",
      "HostFnLog",
      "LpShareTransfer",
      "ContractTombstone",
      "IndexerState",
    ]);
  });

  it("never includes an order, fee, webhook, push or Discord table", () => {
    const forbidden = /order|fee|webhook|push|discord|ticket|moneyfailure|retention/i;
    for (const table of SEED_TABLE_NAMES) {
      expect(forbidden.test(table)).toBe(false);
    }
  });
});

describe("buildSeedRows — --fresh-dates (#455)", () => {
  const FIXED_NOW = Date.parse("2026-06-01T12:00:00.000Z");

  it("leaves every fixture date untouched when the flag is off", () => {
    const rows = buildSeedRows({ freshDates: false, nowMs: FIXED_NOW });

    expect(rows.tokenTransfers).toEqual(tokenTransferFixtures);
    expect(rows.nftTransfers).toEqual(nftTransferFixtures);
    expect(rows.accountSummaries).toEqual(accountSummaryFixtures);
    expect(rows.tokenMetadata).toEqual(tokenMetadataFixtures);
    expect(rows.nftMetadata).toEqual(nftMetadataFixtures);
    expect(rows.hostFnLogs).toEqual(hostFnLogFixtures);
    expect(rows.lpShareTransfers).toEqual(lpShareTransferFixtures);
    expect(rows.contractTombstones).toEqual(contractTombstoneFixtures);
  });

  it("puts the newest seeded row within a second of now", () => {
    const rows = buildSeedRows({ freshDates: true, nowMs: FIXED_NOW });

    const newest = Math.max(
      ...rows.tokenTransfers.map((r) => ms(r.ledgerClosedAt)),
      ...rows.nftTransfers.map((r) => ms(r.ledgerClosedAt)),
      ...rows.accountSummaries.map((r) => ms(r.lastActivityAt)),
      ...rows.nftMetadata.map((r) => ms(r.fetchedAt)),
      ...rows.hostFnLogs.map((r) => ms(r.ledgerClosedAt)),
      ...rows.lpShareTransfers.map((r) => ms(r.ledgerClosedAt)),
    );

    expect(Math.abs(newest - FIXED_NOW)).toBeLessThan(1_000);
  });

  it("preserves the order and the exact gaps between rows", () => {
    const plain = buildSeedRows({ freshDates: false, nowMs: FIXED_NOW });
    const fresh = buildSeedRows({ freshDates: true, nowMs: FIXED_NOW });

    const gapsOf = (rows: ReadonlyArray<{ ledgerClosedAt: string | Date | undefined }>) =>
      rows.map((r) => ms(r.ledgerClosedAt));
    const diffs = (times: number[]) =>
      times.slice(1).map((t, i) => t - times[i]);

    expect(fresh.tokenTransfers.map((r) => r.eventId)).toEqual(
      plain.tokenTransfers.map((r) => r.eventId),
    );
    expect(diffs(gapsOf(fresh.tokenTransfers))).toEqual(
      diffs(gapsOf(plain.tokenTransfers)),
    );
    expect(diffs(gapsOf(fresh.hostFnLogs))).toEqual(diffs(gapsOf(plain.hostFnLogs)));
    expect(diffs(gapsOf(fresh.nftMetadata.map((r) => ({ ledgerClosedAt: r.fetchedAt }))))).toEqual(
      diffs(gapsOf(plain.nftMetadata.map((r) => ({ ledgerClosedAt: r.fetchedAt })))),
    );
  });

  it("still shifts rows whose dates sit far in the past relative to the newest", () => {
    const rows = buildSeedRows({ freshDates: true, nowMs: FIXED_NOW });
    // The oldest transfer sits months before the newest; after the shift it
    // must sit exactly the same span before the (near-now) newest row.
    const plainTimes = tokenTransferFixtures.map((r) => ms(r.ledgerClosedAt));
    const freshTimes = rows.tokenTransfers.map((r) => ms(r.ledgerClosedAt));
    const plainSpan = plainTimes[plainTimes.length - 1] - plainTimes[0];
    const freshSpan = freshTimes[freshTimes.length - 1] - freshTimes[0];
    expect(freshSpan).toBe(plainSpan);
    expect(freshTimes[0]).toBeGreaterThan(FIXED_NOW - 400 * 24 * 60 * 60 * 1000);
  });
});

describe("seeded IndexerState row", () => {
  it("reports the highest ledger any seeded row carries", () => {
    expect(highestSeededLedger()).toBe(2006);
    const ledgers = [
      ...tokenTransferFixtures,
      ...nftTransferFixtures,
      ...hostFnLogFixtures,
      ...lpShareTransferFixtures,
    ].map((r) => r.ledger);
    expect(highestSeededLedger()).toBe(Math.max(...ledgers));
    expect(buildSeedRows().indexerState.lastIndexedLedger).toBe(2006);
  });
});

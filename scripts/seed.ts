/**
 * Seed script — inserts deterministic test data
 *
 * Fills every table the read API serves from (#455): TokenTransfer,
 * NftTransfer, AccountSummary, plus TokenMetadata (so /tokens answers and
 * displayAmount uses real decimals), NftMetadata (so NFT owner lookups carry
 * metadata), HostFnLog, LpShareTransfer, one ContractTombstone, and an
 * IndexerState row at the highest seeded ledger (so /status reports progress).
 *
 * Safe to run multiple times: every insert uses skipDuplicates on a unique key,
 * and the IndexerState row is only created when absent — an existing cursor is
 * never moved, in either direction.
 *
 * Usage:
 *   npm run db:seed
 *   npm run db:seed -- --network=mainnet
 *   npm run db:seed -- --network mainnet --fresh-dates --reset
 *
 * Flags:
 *   --network <testnet|mainnet> | --network=<...>   target chain (default: testnet)
 *   --fresh-dates       shift every seeded timestamp so the newest row is close
 *                       to now, keeping the gaps between rows (default: off —
 *                       the fixed early-2025 fixture dates are unchanged)
 *   --reset             delete the seeded network's rows from the tables this
 *                       script writes, and only those tables, before inserting.
 *                       Refuses to run with NODE_ENV=production.
 *
 * Environment variables:
 *   DATABASE_URL          — Postgres connection string (required)
 */

import "dotenv/config";
import { prisma } from "../src/db";
import {
  assertResetAllowed,
  buildSeedRows,
  parseSeedArgs,
  SEED_TABLE_NAMES,
  type SeedTableName,
} from "../src/seed";
import { resolveNetwork, type Network } from "../src/network";

/**
 * One deleter per seeded table, keyed by the model name the reset prints.
 *
 * Every delete is scoped to `where: { network }` — resetting testnet must never
 * remove mainnet rows — and the list is exactly {@link SEED_TABLE_NAMES}: order,
 * fee, webhook, push and Discord tables are never touched.
 */
function resetDeleters(
  net: Network,
): Array<[SeedTableName, () => Promise<{ count: number }>]> {
  return [
    ["TokenTransfer", () => prisma.tokenTransfer.deleteMany({ where: { network: net } })],
    ["NftTransfer", () => prisma.nftTransfer.deleteMany({ where: { network: net } })],
    ["AccountSummary", () => prisma.accountSummary.deleteMany({ where: { network: net } })],
    ["TokenMetadata", () => prisma.tokenMetadata.deleteMany({ where: { network: net } })],
    ["NftMetadata", () => prisma.nftMetadata.deleteMany({ where: { network: net } })],
    ["HostFnLog", () => prisma.hostFnLog.deleteMany({ where: { network: net } })],
    ["LpShareTransfer", () => prisma.lpShareTransfer.deleteMany({ where: { network: net } })],
    ["ContractTombstone", () => prisma.contractTombstone.deleteMany({ where: { network: net } })],
    ["IndexerState", () => prisma.indexerState.deleteMany({ where: { network: net } })],
  ];
}

async function resetSeededTables(net: Network): Promise<void> {
  const deleters = resetDeleters(net);

  // Say what is about to happen before it happens: the operator gets the
  // network and the full table list, and the list is the audited one above.
  console.log(`[seed] --reset: deleting network=${net} rows from:`);
  for (const [table] of deleters) {
    console.log(`[seed]   ${table}`);
  }

  for (const [table, del] of deleters) {
    const result = await del();
    console.log(`[seed]   ${table}: deleted ${result.count} row(s)`);
  }
}

async function main() {
  const args = parseSeedArgs(process.argv.slice(2));
  assertResetAllowed(args);

  const networkName = resolveNetwork(args.network);
  console.log(
    `[seed] Seeding database for network: ${networkName}` +
      (args.freshDates ? " (fresh dates)" : "") +
      (args.reset ? " (reset first)" : ""),
  );

  if (args.reset) {
    await resetSeededTables(networkName);
  }

  const rows = buildSeedRows({ freshDates: args.freshDates });

  const inserts: Array<[SeedTableName, () => Promise<{ count: number }>]> = [
    ["TokenTransfer", () => prisma.tokenTransfer.createMany({
      data: rows.tokenTransfers.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["NftTransfer", () => prisma.nftTransfer.createMany({
      data: rows.nftTransfers.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["AccountSummary", () => prisma.accountSummary.createMany({
      data: rows.accountSummaries.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["TokenMetadata", () => prisma.tokenMetadata.createMany({
      data: rows.tokenMetadata.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["NftMetadata", () => prisma.nftMetadata.createMany({
      data: rows.nftMetadata.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["HostFnLog", () => prisma.hostFnLog.createMany({
      data: rows.hostFnLogs.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["LpShareTransfer", () => prisma.lpShareTransfer.createMany({
      data: rows.lpShareTransfers.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
    ["ContractTombstone", () => prisma.contractTombstone.createMany({
      data: rows.contractTombstones.map((r) => ({ ...r, network: networkName })),
      skipDuplicates: true,
    })],
  ];

  for (const [table, insert] of inserts) {
    const result = await insert();
    console.log(`[seed] Inserted ${result.count} ${table} row(s)`);
  }

  // Create the cursor only when absent: overwriting it would either fake
  // progress the indexer has not made or drag a live cursor backwards, and a
  // no-op update keeps a second run idempotent.
  await prisma.indexerState.upsert({
    where: { network: networkName },
    create: {
      network: networkName,
      lastIndexedLedger: rows.indexerState.lastIndexedLedger,
    },
    update: {},
  });
  console.log(
    `[seed] IndexerState present for ${networkName} at ledger ${rows.indexerState.lastIndexedLedger}` +
      ` (seeded tables: ${SEED_TABLE_NAMES.join(", ")})`,
  );

  console.log(`[seed] Done. Seeded ${networkName} with deterministic fixtures.`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error("[seed] Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});

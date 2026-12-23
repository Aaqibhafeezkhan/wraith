/**
 * Pure seed-script logic (#455).
 *
 * Everything here is decidable without a database: argument parsing, the
 * table list `--reset` is allowed to touch, the `--fresh-dates` shift, and the
 * assembled row sets. scripts/seed.ts holds only the Prisma calls, so the
 * decisions are unit-testable and the script stays a thin driver.
 */

import {
  accountSummaryFixtures,
  contractTombstoneFixtures,
  hostFnLogFixtures,
  lpShareTransferFixtures,
  nftMetadataFixtures,
  nftTransferFixtures,
  tokenMetadataFixtures,
  tokenTransferFixtures,
} from "./fixtures";
import { type Network } from "./network";

// ─── Argument parsing ─────────────────────────────────────────────────────────

export interface SeedArgs {
  network: Network;
  /** Shift every seeded timestamp so the newest row lands near now (#455). */
  freshDates: boolean;
  /** Delete the seeded network's rows from the seeded tables first (#455). */
  reset: boolean;
}

/** The shape of the environment the parser reads; tests pass a plain object. */
export interface SeedEnv {
  STELLAR_NETWORK?: string;
  NODE_ENV?: string;
}

function flagValue(argv: readonly string[], name: string): boolean | undefined {
  const eq = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (eq) {
    const value = eq.slice(`--${name}=`.length).trim().toLowerCase();
    return value === "true" || value === "1";
  }
  return argv.includes(`--${name}`) ? true : undefined;
}

function networkFromArgs(argv: readonly string[], env: SeedEnv): Network {
  // Both spellings: `--network=mainnet` and `--network mainnet`. Accepting only
  // the first silently seeded testnet when the second was typed, which is the
  // worst outcome for a flag whose whole job is picking the target.
  const eq = argv.find((arg) => arg.startsWith("--network="));
  const spaced = argv.indexOf("--network");
  const networkValue = eq
    ? eq.slice("--network=".length)
    : spaced !== -1
      ? argv[spaced + 1]
      : env.STELLAR_NETWORK || "testnet";

  if (networkValue !== "testnet" && networkValue !== "mainnet") {
    throw new Error(
      `Invalid network: "${networkValue}". Valid values: testnet, mainnet.`,
    );
  }

  // Already validated against the two legal values above, so the cast is a
  // no-op at runtime; keep the type check local rather than reaching for the
  // process-wide env default a second time.
  return networkValue as Network;
}

/**
 * Parse the seed script's arguments.
 *
 * Throws on an unknown network rather than guessing: seeding the wrong chain
 * writes rows a reader will treat as real. Boolean flags accept both the bare
 * spelling (`--reset`) and an explicit value (`--reset=false`), so a shell
 * wrapper can turn one off without editing the invocation apart.
 */
export function parseSeedArgs(
  argv: readonly string[] = [],
  env: SeedEnv = process.env,
): SeedArgs {
  return {
    network: networkFromArgs(argv, env),
    freshDates: flagValue(argv, "fresh-dates") ?? false,
    reset: flagValue(argv, "reset") ?? false,
  };
}

/**
 * Refuse `--reset` in production. The flag deletes rows; a fat-fingered
 * NODE_ENV must not be the only thing between it and live data. Deliberately
 * the only thing this script refuses to do — a seed target is a database, and
 * the database is the one part whose failure may stop the process.
 */
export function assertResetAllowed(args: SeedArgs, env: SeedEnv = process.env): void {
  if (args.reset && env.NODE_ENV === "production") {
    throw new Error(
      "[seed] --reset refuses to run with NODE_ENV=production. " +
        "Drop the flag, or run the seed against a development database.",
    );
  }
}

// ─── The tables the seed writes ──────────────────────────────────────────────

/**
 * Every table `npm run db:seed` writes, and the only tables `--reset` deletes.
 *
 * Spelled out and asserted in tests so the list cannot quietly grow to include
 * an order, fee, webhook, push or Discord table: `--reset` deletes rows, and
 * deleting a live order or a delivered webhook payload is data loss, not a
 * reset. Registry tables the indexer maintains (KnownLpPool,
 * ContractLivenessObservation, IndexerCheckpoint) are not seeded and therefore
 * not listed either.
 */
export const SEED_TABLE_NAMES = [
  "TokenTransfer",
  "NftTransfer",
  "AccountSummary",
  "TokenMetadata",
  "NftMetadata",
  "HostFnLog",
  "LpShareTransfer",
  "ContractTombstone",
  "IndexerState",
] as const;

export type SeedTableName = (typeof SEED_TABLE_NAMES)[number];

// ─── Date shifting (--fresh-dates) ───────────────────────────────────────────

type DateFields = "ledgerClosedAt" | "lastActivityAt" | "fetchedAt";

/** Fixture rows arrive in Prisma create-many input shape, so dates may be strings. */
type DateValue = string | Date | undefined;

type RowWithDates = Partial<Record<DateFields, DateValue>>;

function asTime(value: DateValue): number | null {
  if (value === undefined) return null;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function latestFixtureDate(rows: ReadonlyArray<RowWithDates>): Date {
  let latest = 0;
  for (const row of rows) {
    for (const field of ["ledgerClosedAt", "lastActivityAt", "fetchedAt"] as const) {
      const time = asTime(row[field]);
      if (time !== null && Number.isFinite(time)) latest = Math.max(latest, time);
    }
  }
  return new Date(latest);
}

/**
 * Every date a seeded row carries, so the shift can be computed once and
 * applied uniformly — that is what keeps the gaps between rows intact.
 */
function allSeedRows(): RowWithDates[] {
  return [
    ...tokenTransferFixtures,
    ...nftTransferFixtures,
    ...accountSummaryFixtures,
    ...nftMetadataFixtures,
    ...hostFnLogFixtures,
    ...lpShareTransferFixtures,
  ] as RowWithDates[];
}

function shiftRow(row: RowWithDates, offsetMs: number): RowWithDates {
  const shifted: RowWithDates = { ...row };
  for (const field of ["ledgerClosedAt", "lastActivityAt", "fetchedAt"] as const) {
    const time = asTime(row[field]);
    if (time !== null && Number.isFinite(time)) {
      shifted[field] = new Date(time + offsetMs);
    }
  }
  return shifted;
}

/**
 * Build every row set the seed inserts, optionally with `--fresh-dates`.
 *
 * The shift is one constant added to every timestamp: the newest seeded row
 * lands within a second of `nowMs`, and every gap between rows is preserved
 * exactly. Without the flag the fixture dates are passed through untouched, so
 * anything relying on the fixed early-2025 dates — including the integration
 * fixtures, which this never rewrites — sees no change.
 */
export function buildSeedRows(
  options: { freshDates?: boolean; nowMs?: number } = {},
): {
  tokenTransfers: typeof tokenTransferFixtures;
  nftTransfers: typeof nftTransferFixtures;
  accountSummaries: typeof accountSummaryFixtures;
  tokenMetadata: typeof tokenMetadataFixtures;
  nftMetadata: typeof nftMetadataFixtures;
  hostFnLogs: typeof hostFnLogFixtures;
  lpShareTransfers: typeof lpShareTransferFixtures;
  contractTombstones: typeof contractTombstoneFixtures;
  indexerState: { lastIndexedLedger: number };
} {
  const freshDates = options.freshDates ?? false;
  const nowMs = options.nowMs ?? Date.now();
  const offsetMs = freshDates
    ? nowMs - latestFixtureDate(allSeedRows()).getTime()
    : 0;

  const shift = <T extends object>(rows: readonly T[]): T[] =>
    rows.map((row) => shiftRow(row as RowWithDates, offsetMs) as T);

  return {
    tokenTransfers: shift(tokenTransferFixtures),
    nftTransfers: shift(nftTransferFixtures),
    accountSummaries: shift(accountSummaryFixtures),
    tokenMetadata: shift(tokenMetadataFixtures),
    nftMetadata: shift(nftMetadataFixtures),
    hostFnLogs: shift(hostFnLogFixtures),
    lpShareTransfers: shift(lpShareTransferFixtures),
    contractTombstones: contractTombstoneFixtures.map((row) => ({ ...row })),
    indexerState: { lastIndexedLedger: highestSeededLedger() },
  };
}

/**
 * The ledger the seeded IndexerState row reports: the highest ledger any seeded
 * row carries, so /status never claims the indexer got further than the data.
 */
export function highestSeededLedger(): number {
  const ledgers = [
    ...tokenTransferFixtures,
    ...nftTransferFixtures,
    ...hostFnLogFixtures,
    ...lpShareTransferFixtures,
  ].map((row) => row.ledger);
  return Math.max(...ledgers);
}

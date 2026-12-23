import { Prisma } from "@prisma/client";
import type { TransferRecord } from "./db";

export const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
export const CONTRACT_B = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";

export const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
export const BOB = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF";
export const CAROL = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGO6V";

export const MULTI_EVENT_TX_HASH = "e6a506f95d3cd66a8ab3c0fbb9b47ab4a5d4ed35fb401c202a18a8c3d3231faa";

// A liquidity-pool contract for the seeded LP-share rows, and a contract whose
// storage is seeded as already expired. Both are strkey-encoded from a filled
// byte buffer (see src/__tests__/ingestParity.test.ts) so they are valid ids
// that belong to nobody.
export const CONTRACT_POOL =
  "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";
export const CONTRACT_TOMBSTONED =
  "CAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQMCJ";


const at = (iso: string) => new Date(iso);

export const tokenTransferFixtures: Prisma.TokenTransferCreateManyInput[] = [
  {
    contractId: CONTRACT_A,
    eventType: "transfer",
    fromAddress: BOB,
    toAddress: ALICE,
    amount: "10000000",
    ledger: 2001,
    ledgerClosedAt: at("2025-01-01T00:00:00Z"),
    txHash: "tx-incoming-a-1",
    eventId: "integration-001",
  },
  {
    contractId: CONTRACT_A,
    eventType: "mint",
    fromAddress: null,
    toAddress: ALICE,
    amount: "25000000",
    ledger: 2002,
    ledgerClosedAt: at("2025-01-02T00:00:00Z"),
    txHash: "tx-mint-a-1",
    eventId: "integration-002",
  },
  {
    contractId: CONTRACT_A,
    eventType: "transfer",
    fromAddress: ALICE,
    toAddress: BOB,
    amount: "5000000",
    ledger: 2003,
    ledgerClosedAt: at("2025-01-03T00:00:00Z"),
    txHash: "tx-outgoing-a-1",
    eventId: "integration-003",
  },
  {
    contractId: CONTRACT_B,
    eventType: "transfer",
    fromAddress: CAROL,
    toAddress: ALICE,
    amount: "40000000",
    ledger: 2004,
    ledgerClosedAt: at("2025-02-01T00:00:00Z"),
    txHash: MULTI_EVENT_TX_HASH,
    eventId: "integration-004",
  },
  {
    contractId: CONTRACT_B,
    eventType: "clawback",
    fromAddress: ALICE,
    toAddress: null,
    amount: "15000000",
    ledger: 2005,
    ledgerClosedAt: at("2025-02-02T00:00:00Z"),
    txHash: MULTI_EVENT_TX_HASH,
    eventId: "integration-005",
  },
  {
    contractId: CONTRACT_A,
    eventType: "transfer",
    fromAddress: BOB,
    toAddress: CAROL,
    amount: "999000000",
    ledger: 2006,
    ledgerClosedAt: at("2025-03-01T00:00:00Z"),
    txHash: "tx-unrelated",
    eventId: "integration-006",
  },
];

export const nftTransferFixtures: Prisma.NftTransferCreateManyInput[] = [
  {
    contractId: CONTRACT_A,
    tokenId: "token-001",
    fromAddress: BOB,
    toAddress: ALICE,
    ledger: 2001,
    ledgerClosedAt: at("2025-01-01T00:00:00Z"),
    txHash: "tx-nft-incoming-a-1",
    eventId: "nft-integration-001",
  },
  {
    contractId: CONTRACT_B,
    tokenId: "token-002",
    fromAddress: CAROL,
    toAddress: ALICE,
    ledger: 2004,
    ledgerClosedAt: at("2025-02-01T00:00:00Z"),
    txHash: "tx-nft-incoming-b-1",
    eventId: "nft-integration-002",
  },
  {
    contractId: CONTRACT_A,
    tokenId: "token-003",
    fromAddress: ALICE,
    toAddress: BOB,
    ledger: 2003,
    ledgerClosedAt: at("2025-01-03T00:00:00Z"),
    txHash: "tx-nft-outgoing-a-1",
    eventId: "nft-integration-003",
  },
];

export const accountSummaryFixtures: Prisma.AccountSummaryCreateManyInput[] = [
  {
    address: ALICE,
    contractId: CONTRACT_A,
    totalSent: "5000000",
    totalReceived: "35000000",
    net: "30000000",
    txCount: 3,
    lastActivityAt: at("2025-01-03T00:00:00Z"),
  },
  {
    address: ALICE,
    contractId: CONTRACT_B,
    totalSent: "15000000",
    totalReceived: "40000000",
    net: "25000000",
    txCount: 2,
    lastActivityAt: at("2025-02-02T00:00:00Z"),
  },
  {
    address: BOB,
    contractId: CONTRACT_A,
    totalSent: "10000000",
    totalReceived: "5000000",
    net: "-5000000",
    txCount: 2,
    lastActivityAt: at("2025-03-01T00:00:00Z"),
  },
  {
    address: CAROL,
    contractId: CONTRACT_B,
    totalSent: "40000000",
    totalReceived: "0",
    net: "-40000000",
    txCount: 1,
    lastActivityAt: at("2025-02-01T00:00:00Z"),
  },
];

// ─── Seed fixtures for the tables npm run db:seed fills (#455) ────────────────
// Every value below is made up. Contract ids and account addresses are valid
// strkeys that belong to nobody; transaction-hash-shaped strings are not real
// hashes; token names are seed markers. The integration fixtures above are
// byte-for-byte unchanged — tests/integration/setup.ts reads them and asserts
// exact values — so these rows only *add* tables to the seed, never alter the
// existing ones.

export const tokenMetadataFixtures: Prisma.TokenMetadataCreateManyInput[] = [
  {
    contractId: CONTRACT_A,
    symbol: "SEEDALPHA",
    name: "Seed Token Alpha",
    decimals: 7,
  },
  {
    // Not 7: a contributor working on amounts needs to see a token whose
    // decimals actually differ, or every displayAmount looks the same.
    contractId: CONTRACT_B,
    symbol: "SEEDBETA",
    name: "Seed Token Beta",
    decimals: 6,
  },
];

export const nftMetadataFixtures: Prisma.NftMetadataCreateManyInput[] = [
  {
    contractId: CONTRACT_A,
    tokenId: "token-001",
    name: "Seed NFT 001",
    tokenUri: "ipfs://seed-nft-001",
    fetchedAt: at("2025-02-15T00:00:00Z"),
  },
  {
    contractId: CONTRACT_B,
    tokenId: "token-002",
    name: "Seed NFT 002",
    tokenUri: "ipfs://seed-nft-002",
    fetchedAt: at("2025-02-16T00:00:00Z"),
  },
  {
    contractId: CONTRACT_A,
    tokenId: "token-003",
    name: "Seed NFT 003",
    tokenUri: "ipfs://seed-nft-003",
    fetchedAt: at("2025-02-17T00:00:00Z"),
  },
];

export const hostFnLogFixtures: Prisma.HostFnLogCreateManyInput[] = [
  {
    contractId: CONTRACT_A,
    functionName: "transfer",
    args: [ALICE, BOB, "10000000"],
    result: Prisma.JsonNull,
    gasUsed: 12_345n,
    ledger: 2001,
    ledgerClosedAt: at("2025-01-01T00:00:00Z"),
    txHash: "tx-incoming-a-1",
    eventId: "hostfn-integration-001",
  },
  {
    contractId: CONTRACT_A,
    functionName: "mint",
    args: [ALICE, "25000000"],
    result: "25000000",
    gasUsed: 13_456n,
    ledger: 2002,
    ledgerClosedAt: at("2025-01-02T00:00:00Z"),
    txHash: "tx-mint-a-1",
    eventId: "hostfn-integration-002",
  },
  {
    contractId: CONTRACT_POOL,
    functionName: "deposit",
    args: [ALICE, "1000000"],
    result: "1000000",
    gasUsed: 20_001n,
    ledger: 2002,
    ledgerClosedAt: at("2025-01-02T00:00:00Z"),
    txHash: "tx-lp-deposit-1",
    eventId: "hostfn-integration-003",
  },
  {
    contractId: CONTRACT_B,
    functionName: "swap",
    args: ["1000000", "900000"],
    result: Prisma.JsonNull,
    gasUsed: 8_888n,
    ledger: 2004,
    ledgerClosedAt: at("2025-02-01T00:00:00Z"),
    txHash: MULTI_EVENT_TX_HASH,
    eventId: "hostfn-integration-004",
  },
  {
    contractId: CONTRACT_B,
    functionName: "clawback",
    args: [ALICE],
    result: Prisma.JsonNull,
    gasUsed: null,
    ledger: 2005,
    ledgerClosedAt: at("2025-02-02T00:00:00Z"),
    txHash: MULTI_EVENT_TX_HASH,
    eventId: "hostfn-integration-005",
  },
];

export const lpShareTransferFixtures: Prisma.LpShareTransferCreateManyInput[] = [
  {
    poolId: CONTRACT_POOL,
    action: "deposit",
    fromAddress: null,
    toAddress: ALICE,
    shares: "1000000",
    ledger: 2002,
    ledgerClosedAt: at("2025-01-02T00:00:00Z"),
    txHash: "tx-lp-deposit-1",
    eventId: "lp-integration-001",
  },
  {
    poolId: CONTRACT_POOL,
    action: "withdraw",
    fromAddress: CAROL,
    toAddress: null,
    shares: "500000",
    ledger: 2005,
    ledgerClosedAt: at("2025-02-02T00:00:00Z"),
    txHash: "tx-lp-withdraw-1",
    eventId: "lp-integration-002",
  },
];

export const contractTombstoneFixtures: Prisma.ContractTombstoneCreateManyInput[] =
  [
    {
      contractId: CONTRACT_TOMBSTONED,
      liveUntilLedger: 1_900,
      detectedLedger: 1_950,
    },
  ];

export const transferRecords: TransferRecord[] = tokenTransferFixtures.map((r) => ({
  contractId: r.contractId,
  eventType: r.eventType,
  fromAddress: r.fromAddress ?? null,
  toAddress: r.toAddress ?? null,
  amount: r.amount,
  ledger: r.ledger,
  ledgerClosedAt: new Date(r.ledgerClosedAt),
  txHash: r.txHash,
  eventId: r.eventId,
}));

/**
 * A typo in NETWORKS or in a contract list is reported, not silently
 * accepted (#452).
 *
 * The bad entries below are unique per case on purpose: warnings are
 * emitted once per variable per bad entry per process, so reusing the same
 * bad value across cases would (correctly) suppress the later warning.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { enabledNetworks, unrecognisedNetworkEntries } from "../network";
import {
  getIndexerUnstartedReason,
  planNetworks,
  resolveNftContractIds,
  resolveSacContractIds,
  resolveWatchedContractIds,
} from "../indexer";
import { resolveLpPoolIds } from "../indexer/lp-shares";
import { resolveStealthAnnouncerContractIds } from "../stealth/announcements";

const ENV_KEYS = [
  "NETWORKS",
  "STELLAR_NETWORK",
  "SAC_CONTRACT_IDS",
  "SAC_CONTRACT_IDS_TESTNET",
  "SAC_CONTRACT_IDS_MAINNET",
  "CONTRACT_IDS",
  "NFT_CONTRACT_IDS",
  "NFT_CONTRACT_IDS_TESTNET",
  "NFT_CONTRACT_IDS_MAINNET",
  "LP_POOL_CONTRACT_IDS",
  "LP_POOL_CONTRACT_IDS_TESTNET",
  "LP_POOL_CONTRACT_IDS_MAINNET",
  "STEALTH_ANNOUNCER_CONTRACT_IDS",
  "STEALTH_ANNOUNCER_CONTRACT_IDS_TESTNET",
  "STEALTH_ANNOUNCER_CONTRACT_IDS_MAINNET",
  "SOROBAN_RPC_URL_MAINNET",
];

const validId = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  jest.restoreAllMocks();
});

describe("NETWORKS typos (#452)", () => {
  it("reports the unrecognised entry and still runs the valid network", () => {
    process.env.NETWORKS = "testnet,mainet";

    expect(unrecognisedNetworkEntries()).toEqual(["mainet"]);
    expect(enabledNetworks()).toEqual(["testnet"]);
  });

  it("enabledNetworks itself stays silent, however often it is called", () => {
    process.env.NETWORKS = "testnet,mainet";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    for (let i = 0; i < 10; i++) {
      expect(enabledNetworks()).toEqual(["testnet"]);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports each bad entry once, as written, and ignores empty entries", () => {
    process.env.NETWORKS = " testnet , mainet,,futurenet,mainet, MAINNET ";

    expect(unrecognisedNetworkEntries()).toEqual(["mainet", "futurenet"]);
    expect(enabledNetworks()).toEqual(["testnet", "mainnet"]);
  });

  it("reports nothing for an unset, empty or fully valid NETWORKS", () => {
    expect(unrecognisedNetworkEntries()).toEqual([]);

    process.env.NETWORKS = "  ,  ";
    expect(unrecognisedNetworkEntries()).toEqual([]);

    process.env.NETWORKS = "testnet,mainnet";
    expect(unrecognisedNetworkEntries()).toEqual([]);
    expect(enabledNetworks()).toEqual(["testnet", "mainnet"]);
  });
});

describe("contract-list typos (#452)", () => {
  it("drops a bad SAC id, keeps the valid one, and warns once over ten calls", () => {
    const good = validId(51);
    process.env.SAC_CONTRACT_IDS_TESTNET = `${good},${good},CBADSAC452ONCE`;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    for (let i = 0; i < 10; i++) {
      // The duplicate valid id is de-duplicated too.
      expect(resolveSacContractIds("testnet")).toEqual([good]);
    }

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("SAC_CONTRACT_IDS_TESTNET");
    expect(warn.mock.calls[0][0]).toContain("CBADSAC452ONCE");
  });

  it("rejects a G… account address in a contract list the same way", () => {
    const good = validId(52);
    const account = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 53));
    process.env.NFT_CONTRACT_IDS = `${good},${account}`;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(resolveNftContractIds("testnet")).toEqual([good]);
    expect(resolveWatchedContractIds("testnet")).not.toContain(account);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("NFT_CONTRACT_IDS");
    expect(warn.mock.calls[0][0]).toContain(account);
  });

  it("names the legacy CONTRACT_IDS variable when the bad id came from it", () => {
    const good = validId(54);
    process.env.CONTRACT_IDS = `${good},CBADLEGACY452`;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(resolveSacContractIds("testnet")).toEqual([good]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("CONTRACT_IDS");
    expect(warn.mock.calls[0][0]).not.toContain("SAC_CONTRACT_IDS");
  });

  it("applies the same rule to LP pool ids, including de-duplication", () => {
    const good = validId(55);
    process.env.LP_POOL_CONTRACT_IDS_MAINNET = `${good}, ${good} ,CBADPOOL452`;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(resolveLpPoolIds("mainnet")).toEqual([good]);
    expect(resolveLpPoolIds("mainnet")).toEqual([good]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("LP_POOL_CONTRACT_IDS_MAINNET");
    expect(warn.mock.calls[0][0]).toContain("CBADPOOL452");
  });

  it("applies the same rule to stealth-announcer ids, which join the RPC watch list", () => {
    const good = validId(56);
    process.env.STEALTH_ANNOUNCER_CONTRACT_IDS_TESTNET = `${good},CBADSTEALTH452`;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(resolveStealthAnnouncerContractIds("testnet")).toEqual([good]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("STEALTH_ANNOUNCER_CONTRACT_IDS_TESTNET");
  });

  it("a configured SAC list with no valid entry does not fall back to the testnet default", () => {
    process.env.SAC_CONTRACT_IDS_TESTNET = "CBADONLY452";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(resolveSacContractIds("testnet")).toEqual([]);
    expect(resolveWatchedContractIds("testnet")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("planNetworks' no-contracts path handles a network left with nothing to watch", () => {
    process.env.SOROBAN_RPC_URL_MAINNET = "https://mainnet.example.invalid";
    process.env.SAC_CONTRACT_IDS_MAINNET = "CBADMAINNET452";
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);

    expect(planNetworks(["mainnet"])).toEqual([]);
    expect(getIndexerUnstartedReason("mainnet")).toMatch(
      /no contracts to watch on mainnet/,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("SAC_CONTRACT_IDS_MAINNET");
    expect(error).toHaveBeenCalled();
  });

  it("no junk input throws or stops the process", () => {
    process.env.NETWORKS = "nope,alsonope";
    process.env.SAC_CONTRACT_IDS_TESTNET = "'quoted',,CBADJUNK452";
    process.env.NFT_CONTRACT_IDS_TESTNET = "not-a-contract";
    process.env.LP_POOL_CONTRACT_IDS_TESTNET = "also-not-a-contract";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(() => enabledNetworks()).not.toThrow();
    expect(enabledNetworks()).toEqual(["testnet"]);
    expect(() => resolveSacContractIds("testnet")).not.toThrow();
    expect(resolveSacContractIds("testnet")).toEqual([]);
    expect(resolveNftContractIds("testnet")).toEqual([]);
    expect(resolveLpPoolIds("testnet")).toEqual([]);
  });
});

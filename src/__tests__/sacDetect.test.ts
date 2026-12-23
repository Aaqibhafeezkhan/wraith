/**
 * Tests for SAC (Stellar Asset Contract) detection (#136).
 *
 * Covers the pure executable/instance classifiers plus the cached, injectable
 * detectSac / detectSacBatch / tagSacTransfers helpers. No network is used — a
 * fake instance fetcher is injected throughout.
 */

import { Asset, Networks, xdr } from "@stellar/stellar-sdk";
import { DEFAULT_XLM_SAC_MAINNET, DEFAULT_XLM_SAC_TESTNET } from "../indexer";
import {
  executableIsSac,
  instanceValIsSac,
  detectSac,
  detectSacBatch,
  tagSacTransfers,
  _clearSacCache,
  type InstanceFetcher,
} from "../indexer/sac-detect";

function sacInstanceVal(): xdr.ScVal {
  return xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      storage: null,
    }),
  );
}

const found = (val: xdr.ScVal) => ({ status: "found", val }) as const;
const failed = { status: "failed" } as const;
const noInstance = { status: "no-instance" } as const;

function wasmInstanceVal(): xdr.ScVal {
  return xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 7)),
      storage: null,
    }),
  );
}

beforeEach(() => {
  _clearSacCache();
});

describe("executableIsSac", () => {
  it("is true for the Stellar Asset executable", () => {
    expect(executableIsSac(xdr.ContractExecutable.contractExecutableStellarAsset())).toBe(true);
  });

  it("is false for a Wasm executable", () => {
    expect(executableIsSac(xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)))).toBe(false);
  });
});

describe("instanceValIsSac", () => {
  it("is true for a SAC contract instance", () => {
    expect(instanceValIsSac(sacInstanceVal())).toBe(true);
  });

  it("is false for a Wasm contract instance", () => {
    expect(instanceValIsSac(wasmInstanceVal())).toBe(false);
  });

  it("is false for a non-instance ScVal", () => {
    expect(instanceValIsSac(xdr.ScVal.scvU32(1))).toBe(false);
  });
});

describe("detectSac", () => {
  it("returns true for known native XLM SACs without fetching", async () => {
    const fetcher = jest.fn<ReturnType<InstanceFetcher>, [string]>();
    await expect(
      Promise.all([
        detectSac(DEFAULT_XLM_SAC_MAINNET, fetcher),
        detectSac(DEFAULT_XLM_SAC_TESTNET, fetcher),
      ]),
    ).resolves.toEqual([true, true]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  // Derived from the SDK rather than from our own constants, so a wrong
  // constant fails here instead of being confirmed by a test that reads it.
  it.each([
    ["mainnet", Networks.PUBLIC],
    ["testnet", Networks.TESTNET],
  ] as const)("recognizes the SDK-derived %s native XLM SAC without fetching", async (network, passphrase) => {
    const fetcher = jest.fn<ReturnType<InstanceFetcher>, [string]>();
    const contractId = Asset.native().contractId(passphrase);
    await expect(detectSac(contractId, fetcher, network)).resolves.toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not treat the standalone native SAC as a known mainnet or testnet contract", async () => {
    const contractId = Asset.native().contractId(Networks.STANDALONE);
    const fetcher = jest.fn(async () => noInstance);
    await expect(detectSac(contractId, fetcher, "mainnet")).resolves.toBe(false);
    await expect(detectSac(contractId, fetcher, "testnet")).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("classifies a SAC via the injected fetcher", async () => {
    const fetcher: InstanceFetcher = async () => found(sacInstanceVal());
    await expect(detectSac("CSACTOKEN", fetcher)).resolves.toBe(true);
  });

  it("classifies a Wasm token as not a SAC", async () => {
    const fetcher: InstanceFetcher = async () => found(wasmInstanceVal());
    await expect(detectSac("CWASMTOKEN", fetcher)).resolves.toBe(false);
  });

  it("treats an unresolvable instance as not a SAC", async () => {
    const fetcher = jest.fn(async () => failed);
    await expect(detectSac("CUNKNOWN", fetcher)).resolves.toBe(false);
    // The missing half (#377): a failure is not an answer, so the next
    // call asks again instead of reading a cached false.
    await expect(detectSac("CUNKNOWN", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("retries after a failed lookup and caches the eventual answer", async () => {
    const fetcher = jest
      .fn<ReturnType<InstanceFetcher>, [string]>()
      .mockResolvedValueOnce(failed)
      .mockResolvedValue(found(sacInstanceVal()));
    await expect(detectSac("CFLAKY", fetcher)).resolves.toBe(false);
    await expect(detectSac("CFLAKY", fetcher)).resolves.toBe(true);
    await expect(detectSac("CFLAKY", fetcher)).resolves.toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("treats a throwing fetcher as a failed lookup, not an answer", async () => {
    const fetcher = jest
      .fn<ReturnType<InstanceFetcher>, [string]>()
      .mockRejectedValueOnce(new Error("rpc timeout"))
      .mockResolvedValue(found(wasmInstanceVal()));
    await expect(detectSac("CTHROWS", fetcher)).resolves.toBe(false);
    await expect(detectSac("CTHROWS", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not cache no-instance as a real no", async () => {
    const fetcher = jest
      .fn<ReturnType<InstanceFetcher>, [string]>()
      .mockResolvedValueOnce(noInstance)
      .mockResolvedValue(found(sacInstanceVal()));
    await expect(detectSac("CARCHIVED", fetcher)).resolves.toBe(false);
    await expect(detectSac("CARCHIVED", fetcher)).resolves.toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("backs off a contract that keeps failing instead of asking every batch", async () => {
    let now = 1_000_000;
    const spy = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const fetcher = jest.fn(async () => failed);
      await detectSac("CDOWN", fetcher); // 1st failure: retry next batch
      await detectSac("CDOWN", fetcher); // 2nd failure: wait starts
      expect(fetcher).toHaveBeenCalledTimes(2);

      await detectSac("CDOWN", fetcher); // inside the wait: no lookup
      expect(fetcher).toHaveBeenCalledTimes(2);

      now += 5_000;
      await detectSac("CDOWN", fetcher); // wait over: 3rd try, wait doubles
      expect(fetcher).toHaveBeenCalledTimes(3);

      now += 5_000;
      await detectSac("CDOWN", fetcher); // still inside doubled wait
      expect(fetcher).toHaveBeenCalledTimes(3);

      now += 5_000;
      await detectSac("CDOWN", fetcher);
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally {
      spy.mockRestore();
    }
  });

  it("caches results so each contract is fetched at most once", async () => {
    const fetcher = jest.fn(async () => found(wasmInstanceVal()));
    await detectSac("CCACHED", fetcher);
    await detectSac("CCACHED", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("detectSacBatch", () => {
  it("de-duplicates contract IDs", async () => {
    const fetcher = jest.fn(async () => found(sacInstanceVal()));
    const result = await detectSacBatch(["CA", "CA", "CB"], fetcher);
    expect(result.get("CA")).toBe(true);
    expect(result.get("CB")).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("tagSacTransfers", () => {
  it("sets isSac on every record based on its contract", async () => {
    const fetcher: InstanceFetcher = async (id) =>
      found(id === "CSAC" ? sacInstanceVal() : wasmInstanceVal());

    const records = [
      { contractId: "CSAC", isSac: false },
      { contractId: "CWASM", isSac: false },
      { contractId: "CSAC", isSac: false },
    ];

    await tagSacTransfers(records, fetcher);

    expect(records.map((r) => r.isSac)).toEqual([true, false, true]);
  });

  it("returns the same array reference for empty input", async () => {
    const empty: Array<{ contractId: string; isSac?: boolean }> = [];
    await expect(tagSacTransfers(empty)).resolves.toBe(empty);
  });
});

import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";

// The push CLI imports the Prisma client; stub it so importing the module in a
// test never constructs a real client. `list` reads tickets through it.
const mockFindMany = jest.fn<(query: unknown) => Promise<unknown[]>>();
jest.mock("../../db", () => ({ prisma: { pushTicket: { findMany: mockFindMany } } }));

// `src/cli.ts` loads the backfill, which loads the RPC client and the indexer.
// Stub that module, never `parseArgs`: the tests below call the real one.
jest.mock("../../ingest/backfill", () => ({ runBackfill: jest.fn() }));

import { parseArgs } from "../../cli";
import { DEFAULT_LIST_LIMIT, cliNetwork, cmdList, jsonTrim, listLimit } from "../../push/cli";

describe("push/cli parseArgs", () => {
  it("is the real function from src/cli.ts, not a mock", () => {
    expect(jest.isMockFunction(parseArgs)).toBe(false);
  });

  it("parses --dry-run as a boolean", () => {
    const args = parseArgs(["--dry-run"]);
    expect(args["dry-run"]).toBe(true);
  });

  it("parses --message as a string", () => {
    const args = parseArgs(["--message", '{"to":"ExponentPushToken[abc]"}']);
    expect(args["message"]).toBe('{"to":"ExponentPushToken[abc]"}');
  });

  it("parses --batch-file as a string", () => {
    const args = parseArgs(["--batch-file", "msgs.json"]);
    expect(args["batch-file"]).toBe("msgs.json");
  });

  it("parses --limit as a number", () => {
    const args = parseArgs(["--limit", "50"]);
    expect(args["limit"]).toBe(50);
  });

  it("parses --limit as a string when non-numeric", () => {
    const args = parseArgs(["--limit", "unlimited"]);
    expect(args["limit"]).toBe("unlimited");
  });

  it("parses multiple flags together", () => {
    const args = parseArgs(["--dry-run", "--message", '{"to":"t1"}', "--limit", "10"]);
    expect(args["dry-run"]).toBe(true);
    expect(args["message"]).toBe('{"to":"t1"}');
    expect(args["limit"]).toBe(10);
  });
});

describe("push/cli jsonTrim", () => {
  it.each([
    ['{"to":"t1"}', '{"to":"t1"}'],
    ['  {"to":"t1"}  ', '{"to":"t1"}'],
    [`'{"to":"t1"}'`, '{"to":"t1"}'],
    [`"[1,2]"`, "[1,2]"],
    [`  '[1,2]'\n`, "[1,2]"],
    [`''{"a":1}''`, '{"a":1}'],
    ["", ""],
  ])("turns %j into %j", (input, expected) => {
    expect(jsonTrim(input)).toBe(expected);
  });

  it("leaves the quotes inside the JSON alone", () => {
    const trimmed = jsonTrim(`'{"to":"ExponentPushToken[abc]","title":"it's here"}'`);
    expect(JSON.parse(trimmed)).toEqual({ to: "ExponentPushToken[abc]", title: "it's here" });
  });
});

describe("push/cli cliNetwork", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.STELLAR_NETWORK;
    delete process.env.STELLAR_NETWORK;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.STELLAR_NETWORK;
    else process.env.STELLAR_NETWORK = saved;
  });

  it("uses the configured network when there is no flag", () => {
    process.env.STELLAR_NETWORK = "mainnet";
    expect(cliNetwork(parseArgs([]))).toBe("mainnet");

    process.env.STELLAR_NETWORK = "testnet";
    expect(cliNetwork(parseArgs(["--limit", "5"]))).toBe("testnet");
  });

  it("reads --network mainnet", () => {
    process.env.STELLAR_NETWORK = "testnet";
    expect(cliNetwork(parseArgs(["--network", "mainnet"]))).toBe("mainnet");
  });

  it("reads --network MAINNET, whatever the case", () => {
    process.env.STELLAR_NETWORK = "testnet";
    expect(cliNetwork(parseArgs(["--network", "MAINNET"]))).toBe("mainnet");
  });

  it("reads --network testnet over a mainnet default", () => {
    process.env.STELLAR_NETWORK = "mainnet";
    expect(cliNetwork(parseArgs(["--network", "testnet"]))).toBe("testnet");
  });

  it("refuses a typo, and shows the two valid values", () => {
    process.env.STELLAR_NETWORK = "mainnet";
    expect(() => cliNetwork(parseArgs(["--network", "mainet"]))).toThrow(
      '--network must be "testnet" or "mainnet" (got "mainet").',
    );
  });

  it("refuses --network with no value", () => {
    const message = '--network must be "testnet" or "mainnet" (got (missing value)).';
    expect(() => cliNetwork(parseArgs(["--network"]))).toThrow(message);
    // Followed by another flag, it has no value either.
    expect(() => cliNetwork(parseArgs(["--network", "--limit", "5"]))).toThrow(message);
  });
});

describe("push/cli listLimit", () => {
  it("is 20 when the flag is missing", () => {
    expect(DEFAULT_LIST_LIMIT).toBe(20);
    expect(listLimit(parseArgs([]))).toBe(20);
    expect(listLimit(parseArgs(["--network", "mainnet"]))).toBe(20);
  });

  it.each([
    ["1", 1],
    ["20", 20],
    ["500", 500],
  ])("accepts --limit %s", (value, expected) => {
    expect(listLimit(parseArgs(["--limit", value]))).toBe(expected);
  });

  it.each([
    ["unlimited", '--limit must be a whole number of 1 or more (got "unlimited").'],
    ["0", "--limit must be a whole number of 1 or more (got 0)."],
    ["2.5", "--limit must be a whole number of 1 or more (got 2.5)."],
    ["-3", "--limit must be a whole number of 1 or more (got -3)."],
    ["Infinity", '--limit must be a whole number of 1 or more (got "Infinity").'],
  ])("refuses --limit %s with an error that names the flag", (value, message) => {
    expect(() => listLimit(parseArgs(["--limit", value]))).toThrow(message);
  });

  it("refuses --limit with no value", () => {
    const message = "--limit must be a whole number of 1 or more (got (missing value)).";
    expect(() => listLimit(parseArgs(["--limit"]))).toThrow(message);
    expect(() => listLimit(parseArgs(["--limit", "--network", "mainnet"]))).toThrow(message);
  });
});

describe("push/cli list", () => {
  let saved: string | undefined;
  let log: ReturnType<typeof jest.spyOn>;

  const printed = (): string[] => log.mock.calls.map((call: unknown[]) => String(call[0]));

  beforeEach(() => {
    saved = process.env.STELLAR_NETWORK;
    process.env.STELLAR_NETWORK = "testnet";
    mockFindMany.mockReset();
    mockFindMany.mockResolvedValue([]);
    log = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    if (saved === undefined) delete process.env.STELLAR_NETWORK;
    else process.env.STELLAR_NETWORK = saved;
  });

  it("asks for 20 tickets of the configured network, newest first, by default", async () => {
    await cmdList(parseArgs([]));

    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockFindMany.mock.calls[0][0]).toMatchObject({
      where: { network: "testnet" },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    expect(printed()).toEqual(["[push] no tickets stored."]);
  });

  it("passes --limit and --network to the query", async () => {
    await cmdList(parseArgs(["--limit", "5", "--network", "mainnet"]));

    expect(mockFindMany.mock.calls[0][0]).toMatchObject({ where: { network: "mainnet" }, take: 5 });
  });

  it.each([["unlimited"], ["0"], ["2.5"]])(
    "refuses --limit %s before any query runs",
    async (value) => {
      await expect(cmdList(parseArgs(["--limit", value]))).rejects.toThrow("--limit must be");
      expect(mockFindMany).not.toHaveBeenCalled();
    },
  );

  it("refuses a network typo before any query runs", async () => {
    await expect(cmdList(parseArgs(["--network", "mainet"]))).rejects.toThrow("--network must be");
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("prints a ticket with the token as a short hash only", async () => {
    const tokenHash = "0123456789abcdef".repeat(4);
    mockFindMany.mockResolvedValue([
      {
        id: 7,
        ticketId: "ticket-7",
        tokenHash,
        status: "ok",
        details: null,
        createdAt: new Date("2026-01-02T03:04:05Z"),
        receiptAt: null,
        receipt: null,
      },
    ]);

    await cmdList(parseArgs([]));

    expect(printed()).toEqual([
      "[push] #7 ok | ticketId=ticket-7 | to=<hashed:01234567…> | 2026-01-02T03:04:05.000Z",
      "  receipt=(not polled yet) | receiptAt=(none)",
    ]);
    expect(printed().join("\n")).not.toContain(tokenHash);
  });
});

describe("push/cli entrypoint guard", () => {
  it("does not run main() when the module is imported", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const error = jest.spyOn(console, "error").mockImplementation(() => {});

    jest.isolateModules(() => {
      require("../../push/cli");
    });

    expect(exit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    exit.mockRestore();
    error.mockRestore();
  });
});

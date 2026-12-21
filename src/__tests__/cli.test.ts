jest.mock("../ingest/backfill", () => ({
  MAX_BACKFILL_CONCURRENCY: 64,
  runBackfill: jest.fn(async () => undefined),
}));

import { parseArgs, validateBackfillArgs } from "../cli";
import { runBackfill } from "../ingest/backfill";

const mockRunBackfill = runBackfill as jest.MockedFunction<typeof runBackfill>;

describe("cli module import", () => {
  it("does not start a backfill when imported", () => {
    expect(mockRunBackfill).not.toHaveBeenCalled();
  });
});

describe("parseArgs", () => {
  it("parses numeric values as numbers and leaves other values as strings", () => {
    expect(parseArgs(["--from", "100", "--to", "200", "--network", "testnet"])).toEqual({
      from: 100,
      to: 200,
      network: "testnet",
    });
    expect(parseArgs(["--from", "abc"])).toEqual({ from: "abc" });
  });

  it("reads a negative number as the flag value", () => {
    expect(parseArgs(["--from", "-5", "--to", "10"])).toEqual({ from: -5, to: 10 });
  });

  it("marks a flag with no value as true", () => {
    expect(parseArgs(["--from"])).toEqual({ from: true });
    expect(parseArgs(["--from", "--to", "10"])).toEqual({ from: true, to: 10 });
  });

  it("parses boolean flags", () => {
    expect(parseArgs(["--force"])).toEqual({ force: true });
  });
});

describe("validateBackfillArgs", () => {
  it("accepts a valid command, with and without optional flags", () => {
    expect(validateBackfillArgs(parseArgs(["--from", "100", "--to", "200"]))).toEqual({
      fromLedger: 100,
      toLedger: 200,
      chunkSize: undefined,
      concurrency: undefined,
    });
    expect(
      validateBackfillArgs(
        parseArgs([
          "--from", "1",
          "--to", "1000",
          "--chunk-size", "64",
          "--concurrency", "64",
          "--force",
        ]),
      ),
    ).toEqual({ fromLedger: 1, toLedger: 1000, chunkSize: 64, concurrency: 64 });
  });

  it.each([
    [["--from", "abc", "--to", "200"], /--from must be a whole number of at least 1 \(got "abc"\)/],
    [["--from", "--to", "200"], /--from must be a whole number of at least 1 \(got \(missing value\)\)/],
    [["--to", "200"], /--from must be a whole number of at least 1 \(got \(missing value\)\)/],
    [["--from", "100"], /--to must be a whole number of at least 1 \(got \(missing value\)\)/],
    [["--from", "-5", "--to", "200"], /--from must be a whole number of at least 1 \(got "-5"\)/],
    [["--from", "0", "--to", "200"], /--from must be a whole number of at least 1 \(got "0"\)/],
    [["--from", "10.5", "--to", "200"], /--from must be a whole number of at least 1 \(got "10\.5"\)/],
    [["--from", "100", "--to", "1e99"], /--to must be a whole number of at least 1 \(got "1e\+99"\)/],
    [["--from", "200", "--to", "200"], /--from must be less than --to \(got --from 200, --to 200\)/],
    [["--from", "300", "--to", "200"], /--from must be less than --to \(got --from 300, --to 200\)/],
    [
      ["--from", "100", "--to", "200", "--chunk-size", "-64"],
      /--chunk-size must be a whole number of at least 1 \(got "-64"\)/,
    ],
    [
      ["--from", "100", "--to", "200", "--chunk-size", "0"],
      /--chunk-size must be a whole number of at least 1 \(got "0"\)/,
    ],
    [
      ["--from", "100", "--to", "200", "--chunk-size"],
      /--chunk-size must be a whole number of at least 1 \(got \(missing value\)\)/,
    ],
    [
      ["--from", "100", "--to", "200", "--concurrency", "-2"],
      /--concurrency must be a whole number between 1 and 64 \(got "-2"\)/,
    ],
    [
      ["--from", "100", "--to", "200", "--concurrency", "0"],
      /--concurrency must be a whole number between 1 and 64 \(got "0"\)/,
    ],
    [
      ["--from", "100", "--to", "200", "--concurrency", "2.5"],
      /--concurrency must be a whole number between 1 and 64 \(got "2\.5"\)/,
    ],
    [
      ["--from", "100", "--to", "200", "--concurrency", "65"],
      /--concurrency must be a whole number between 1 and 64 \(got "65"\)/,
    ],
  ])("rejects %j naming the flag and value", (argv, message) => {
    expect(() => validateBackfillArgs(parseArgs(argv))).toThrow(message);
  });
});

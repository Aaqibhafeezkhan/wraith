import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { parseEvent, parseEvents } from "../decoder";
import { eventsSkippedTotal } from "../metrics";
import * as fixtures from "./fixtures/events.json";

describe("Soroban XDR Decoder", () => {
  const common = {
    ledger: 100,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    contractId: fixtures.contractId,
    txHash: "abc123txhash",
    id: "0000000000000000001-00001",
    type: "contract",
  };

  it("correctly parses a 'transfer' event", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("transfer");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("1000000000");
  });

  it("correctly parses a 4-topic SAC 'transfer' event, ignoring the asset topic (#364)", () => {
    // CAP-67 SAC layout: [transfer, from, to, String(asset)], value i128.
    // The fungible decoder must accept the trailing asset topic so the event
    // the NFT predicate now releases actually lands as a TokenTransfer.
    const raw = {
      ...common,
      topic: [
        nativeToScVal("transfer", { type: "symbol" }),
        Address.fromString(fixtures.alice).toScVal(),
        Address.fromString(fixtures.bob).toScVal(),
        nativeToScVal("native", { type: "string" }),
      ],
      value: nativeToScVal(250_0000000n, { type: "i128" }),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("transfer");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("2500000000");
  });

  it("refuses a 3-topic NFT transfer with the token id in the value", () => {
    // The reverse layout: [transfer, from, to], value u32(token_id). A
    // non-i128 value is not an amount, so the fungible decoder must not
    // file the token id as one.
    const raw = {
      ...common,
      topic: [
        nativeToScVal("transfer", { type: "symbol" }),
        Address.fromString(fixtures.alice).toScVal(),
        Address.fromString(fixtures.bob).toScVal(),
      ],
      value: nativeToScVal(9, { type: "u32" }),
    };
    expect(() => parseEvent(raw)).toThrow(/carries no i128 amount/);
  });

  it("correctly parses a 'mint' event", () => {
    const raw = {
      ...common,
      topic: fixtures.mint.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.mint.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("mint");
    expect(result?.fromAddress).toBeNull(); // mint has no from for our purposes
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("5000000000");
  });

  it("correctly parses a 'burn' event", () => {
    const raw = {
      ...common,
      topic: fixtures.burn.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.burn.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("burn");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBeNull();
    expect(result?.amount).toBe("100");
  });

  it("correctly parses a 'clawback' event", () => {
    const raw = {
      ...common,
      topic: fixtures.clawback.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.clawback.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("clawback");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBeNull();
    expect(result?.amount).toBe("200");
  });

  it("throws on malformed XDR topics", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.slice(0, 1).map((t) => xdr.ScVal.fromXDR(t, "base64")), // Missing topics
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow(/Malformed transfer event/);
  });

  it("throws on invalid ScVal type in topics", () => {
    const raw = {
      ...common,
      topic: [
        xdr.ScVal.fromXDR(fixtures.transfer.topic[0], "base64"),
        xdr.ScVal.scvVoid(), // Invalid address type
        xdr.ScVal.scvVoid(),
      ],
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow();
  });

  it("returns null for non-token events", () => {
    const raw = {
      ...common,
      topic: [xdr.ScVal.scvSymbol("something_else")],
      value: xdr.ScVal.scvVoid(),
    };

    const result = parseEvent(raw);
    expect(result).toBeNull();
  });
});

describe("CAP-67 event layouts (#365)", () => {
  const common = {
    ledger: 100,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    contractId: fixtures.contractId,
    txHash: "abc123txhash",
    id: "0000000000000000001-00001",
    type: "contract",
  };
  const fromFixture = (f: { topic: string[]; value: string }) => ({
    ...common,
    topic: f.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(f.value, "base64"),
  });

  it("stores a SAC mint [mint, to, asset] with the right receiver", () => {
    const result = parseEvent(fromFixture(fixtures.mintSac));
    expect(result?.eventType).toBe("mint");
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("5000000000");
  });

  it("stores an ordinary-token mint [mint, to] with the right receiver", () => {
    const result = parseEvent(fromFixture(fixtures.mintNew));
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("5000000000");
  });

  it("still decodes the old [mint, admin, to] layout (backfill)", () => {
    const result = parseEvent(fromFixture(fixtures.mint));
    expect(result?.toAddress).toBe(fixtures.bob);
  });

  it("clawback records the holder, not the admin, in the old layout", () => {
    const result = parseEvent(fromFixture(fixtures.clawbackOld));
    expect(result?.eventType).toBe("clawback");
    expect(result?.fromAddress).toBe(fixtures.bob); // holder, not alice the admin
    expect(result?.amount).toBe("200");
  });

  it("clawback records the holder in the new and SAC layouts", () => {
    expect(parseEvent(fromFixture(fixtures.clawback))?.fromAddress).toBe(fixtures.alice);
    expect(parseEvent(fromFixture(fixtures.clawbackSac))?.fromAddress).toBe(fixtures.alice);
  });

  it("stores a wrapped { amount, to_muxed_id } value with the decimal amount", () => {
    const transfer = parseEvent(fromFixture(fixtures.transferMuxed));
    expect(transfer?.amount).toBe("123456789");
    expect(transfer?.toAddress).toBe(fixtures.bob);
    const mint = parseEvent(fromFixture(fixtures.mintMuxed));
    expect(mint?.amount).toBe("123456789");
    expect(mint?.toAddress).toBe(fixtures.bob);
  });

  it("amount is always a decimal integer string: map/string/void values are malformed", () => {
    const topics = fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64"));
    const badValues = [
      // map without an amount entry
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("to_muxed_id"),
          val: nativeToScVal(42n, { type: "u64" }),
        }),
      ]),
      // map whose amount is not an i128
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("amount"),
          val: xdr.ScVal.scvString("123"),
        }),
      ]),
      xdr.ScVal.scvString("123456789"),
      xdr.ScVal.scvVoid(),
    ];
    for (const value of badValues) {
      expect(() => parseEvent({ ...common, topic: topics, value })).toThrow(
        /Malformed transfer event: value carries no i128 amount/
      );
    }
  });

  it("new layouts do not move eventsSkippedTotal{reason=malformed}", async () => {
    const malformedCount = async () => {
      const metric = await eventsSkippedTotal.get();
      return metric.values
        .filter((v) => "reason" in v.labels && v.labels.reason === "malformed")
        .reduce((sum, v) => sum + v.value, 0);
    };
    const before = await malformedCount();
    const records = parseEvents(
      [
        { ...fromFixture(fixtures.mintSac), id: "0000000000000000001-00011" },
        { ...fromFixture(fixtures.mintNew), id: "0000000000000000001-00012" },
        { ...fromFixture(fixtures.mint), id: "0000000000000000001-00013" },
        { ...fromFixture(fixtures.clawbackOld), id: "0000000000000000001-00014" },
        { ...fromFixture(fixtures.transferMuxed), id: "0000000000000000001-00015" },
      ],
      "testnet"
    );
    expect(records).toHaveLength(5);
    expect(await malformedCount()).toBe(before);
  });
});

describe("parseEvents", () => {
  const common = {
    ledger: 100,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    contractId: fixtures.contractId,
    txHash: "abc123txhash",
    type: "contract",
  };
  const good = (id: string) => ({
    ...common,
    id,
    topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
  });
  // A "transfer" with only the symbol topic: parseEvent throws on this.
  const malformed = {
    ...common,
    id: "0000000000000000001-00002",
    topic: [xdr.ScVal.fromXDR(fixtures.transfer.topic[0], "base64")],
    value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
  };

  it("skips a malformed event instead of failing the batch", () => {
    expect(() => parseEvent(malformed)).toThrow();
    const records = parseEvents([good("0000000000000000001-00001"), malformed, good("0000000000000000001-00003")], "testnet");
    expect(records).toHaveLength(2);
  });
});

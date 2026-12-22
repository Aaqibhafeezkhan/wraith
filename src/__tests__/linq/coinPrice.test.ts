import { usdPerCoin, __clearCoinPriceCache } from "../../linq/coinPrice";
import { renderMetrics, _resetMetrics } from "../../metrics";
import { sendLinqError } from "../../api/errors";

/**
 * Pricing a coin in dollars, and refusing to when it cannot be done.
 *
 * This module exists because both naira screens priced XLM as though one XLM
 * were one dollar — ₦1,000 bought 0.6 XLM instead of 3.6, and ₦500 of airtime
 * was paid for with 6 cents. So the tests that matter most here are the ones
 * asserting it throws: a wrong price that looks plausible is the failure this
 * code is for, and a fallback value would reintroduce it.
 */
describe("usdPerCoin", () => {
  const realFetch = global.fetch;

  const book = (bid: string, ask: string) => ({
    ok: true,
    json: async () => ({ bids: [{ price: bid }], asks: [{ price: ask }] }),
  });

  beforeEach(() => {
    __clearCoinPriceCache();
    global.fetch = jest.fn();
    // Failures now write one structured log line each (#421); capture it
    // rather than printing it into the suite output.
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it("prices USDC as a dollar without asking anyone", async () => {
    await expect(usdPerCoin("usdc")).resolves.toBe(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("prices XLM at the mid of the book", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(book("0.1968071", "0.1970800"));
    await expect(usdPerCoin("xlm")).resolves.toBeCloseTo(0.19694355, 8);
  });

  it("caches, so a burst of users is not a burst at Horizon", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(book("0.20", "0.21"));
    await usdPerCoin("xlm");
    await usdPerCoin("xlm");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an empty book", { bids: [], asks: [] }],
    ["one side missing", { bids: [{ price: "0.2" }], asks: [] }],
    ["a crossed book", { bids: [{ price: "0.3" }], asks: [{ price: "0.2" }] }],
    ["a non-numeric price", { bids: [{ price: "oops" }], asks: [{ price: "0.2" }] }],
    ["a zero price", { bids: [{ price: "0" }], asks: [{ price: "0" }] }],
    ["an absurd price", { bids: [{ price: "500" }], asks: [{ price: "501" }] }],
  ])("refuses rather than guessing on %s", async (_label, payload) => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => payload });
    await expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
  });

  it("refuses when Horizon errors", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: false, json: async () => ({}) });
    await expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
  });

  it("refuses when Horizon is unreachable", async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error("network down"));
    await expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
  });

  it("does not cache a failure", async () => {
    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("blip"));
    await expect(usdPerCoin("xlm")).rejects.toThrow();
    (global.fetch as jest.Mock).mockResolvedValue(book("0.19", "0.20"));
    await expect(usdPerCoin("xlm")).resolves.toBeCloseTo(0.195, 6);
  });

  describe("a refusal is not cached: the next call tries Horizon again", () => {
    // First call refuses, second call (a good book) succeeds, and fetch ran
    // twice — the failure left nothing behind for the next call to reuse.
    const expectRefusalThenRetry = async (firstResponse: unknown) => {
      const fetchMock = global.fetch as jest.Mock;
      fetchMock.mockResolvedValueOnce(firstResponse);
      await expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
      fetchMock.mockResolvedValue(book("0.19", "0.20"));
      await expect(usdPerCoin("xlm")).resolves.toBeCloseTo(0.195, 6);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    };

    const badBook = (payload: unknown) => ({ ok: true, json: async () => payload });

    it("refuses an empty book and retries", async () => {
      await expectRefusalThenRetry(badBook({ bids: [], asks: [] }));
    });

    it("refuses a crossed book and retries", async () => {
      await expectRefusalThenRetry(
        badBook({ bids: [{ price: "0.30" }], asks: [{ price: "0.20" }] }),
      );
    });

    it("refuses a non-numeric price and retries", async () => {
      await expectRefusalThenRetry(
        badBook({ bids: [{ price: "oops" }], asks: [{ price: "0.20" }] }),
      );
    });

    it("refuses a mid below the minimum and retries", async () => {
      await expectRefusalThenRetry(
        badBook({ bids: [{ price: "0.0005" }], asks: [{ price: "0.0005" }] }),
      );
    });

    it("refuses a mid above the maximum and retries", async () => {
      await expectRefusalThenRetry(
        badBook({ bids: [{ price: "101" }], asks: [{ price: "102" }] }),
      );
    });

    it("refuses a non-JSON response and retries", async () => {
      await expectRefusalThenRetry({
        ok: true,
        json: async () => {
          throw new SyntaxError("Unexpected token in JSON");
        },
      });
    });

    it("aborts the request after 8s and retries", async () => {
      jest.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        (global.fetch as jest.Mock).mockImplementation(
          (_url: string, init?: { signal?: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              signal = init?.signal;
              signal?.addEventListener("abort", () =>
                reject(new DOMException("The operation was aborted.", "AbortError")),
              );
            }),
        );
        const refusal = expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
        await jest.advanceTimersByTimeAsync(8_000);
        await refusal;
        expect(signal?.aborted).toBe(true);
      } finally {
        jest.useRealTimers();
      }

      // The timed-out failure is not cached either.
      (global.fetch as jest.Mock).mockResolvedValue(book("0.19", "0.20"));
      await expect(usdPerCoin("xlm")).resolves.toBeCloseTo(0.195, 6);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });
  });

  it("fetches again once the 15s cache window has passed", async () => {
    const now = jest.spyOn(Date, "now");
    try {
      let t = 1_000_000;
      now.mockImplementation(() => t);
      (global.fetch as jest.Mock).mockResolvedValue(book("0.20", "0.21"));
      await usdPerCoin("xlm");
      await usdPerCoin("xlm");
      expect(global.fetch).toHaveBeenCalledTimes(1);
      t += 15_001;
      await usdPerCoin("xlm");
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  // The band edges in coinPrice.ts are MIN_XLM_USD = 0.001 and
  // MAX_XLM_USD = 100, and the guards reject only strictly outside them.
  it.each([
    ["the minimum", "0.001", "0.001", 0.001],
    ["the maximum", "100", "100", 100],
  ])("accepts a mid at exactly %s", async (_label, bid, ask, expected) => {
    (global.fetch as jest.Mock).mockResolvedValue(book(bid, ask));
    await expect(usdPerCoin("xlm")).resolves.toBe(expected);
  });
});

/**
 * Operator visibility for the price fetch (#421).
 *
 * A failure here used to be invisible: no metric saw it (it does not go
 * through `linqCall`), nothing was logged, and the client body blamed the
 * payment provider, which was never called. These tests pin the new signal —
 * one counter + histogram sample per fetch under a bounded outcome label, one
 * structured log line per failure — and pin the client body as unchanged.
 */
describe("xlm price fetch metrics, logging and sharing (#421)", () => {
  const realFetch = global.fetch;
  const book = (bid: string, ask: string) => ({
    ok: true,
    status: 200,
    json: async () => ({ bids: [{ price: bid }], asks: [{ price: ask }] }),
  });

  beforeEach(() => {
    __clearCoinPriceCache();
    _resetMetrics();
    global.fetch = jest.fn();
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  /** One sample from the Prometheus exposition, as a scraper would see it. */
  async function sample(metric: string, outcome: string): Promise<number | undefined> {
    const text = await renderMetrics();
    const line = text
      .split("\n")
      .find(
        (candidate) =>
          candidate.startsWith(`${metric}{`) && candidate.includes(`outcome="${outcome}"`),
      );
    return line === undefined ? undefined : Number(line.slice(line.lastIndexOf(" ") + 1));
  }

  const fetchCount = (outcome: string) => sample("xlm_price_fetches_total", outcome);
  const fetchDurationCount = (outcome: string) =>
    sample("xlm_price_fetch_duration_seconds_count", outcome);

  /** The structured failure lines written so far, parsed. */
  function failureLogs(): Array<Record<string, unknown>> {
    return (console.warn as jest.Mock).mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(String(line)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((line) => line?.event === "xlm_price.fetch_failed") as Array<
      Record<string, unknown>
    >;
  }

  it("counts a successful fetch once, with a duration, and logs nothing", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(book("0.20", "0.21"));
    await usdPerCoin("xlm");
    // The second caller is served from cache: not a fetch, not counted.
    await usdPerCoin("xlm");

    expect(await fetchCount("success")).toBe(1);
    expect(await fetchDurationCount("success")).toBe(1);
    expect(failureLogs()).toEqual([]);
  });

  it.each([
    [
      "http_error",
      async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
          ok: false,
          status: 503,
          json: async () => ({}),
        });
      },
    ],
    [
      "unreachable",
      async () => {
        (global.fetch as jest.Mock).mockRejectedValue(new Error("connect ECONNREFUSED"));
      },
    ],
    [
      "bad_book",
      async () => {
        (global.fetch as jest.Mock).mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ bids: [], asks: [] }),
        });
      },
    ],
    [
      "bad_book",
      async () => {
        // A 200 with a non-JSON body is a book we cannot price from.
        (global.fetch as jest.Mock).mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("Unexpected token in JSON");
          },
        });
      },
    ],
    [
      "out_of_band",
      async () => {
        (global.fetch as jest.Mock).mockResolvedValue(book("500", "501"));
      },
    ],
  ])("counts and logs a %s failure exactly once", async (outcome, arrange) => {
    await arrange();
    await expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);

    expect(await fetchCount(outcome)).toBe(1);
    expect(await fetchDurationCount(outcome)).toBe(1);
    const logs = failureLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: "warn", outcome });
    expect(typeof logs[0]!.durationMs).toBe("number");
    // No URL and no price in the log line, for the same reason neither is a
    // metric label.
    expect(JSON.stringify(logs[0])).not.toMatch(/horizon|order_book|500/);
  });

  it("records the HTTP status on an http_error log line", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({}),
    });
    await expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
    expect(failureLogs()[0]).toMatchObject({ outcome: "http_error", status: 429 });
  });

  it("counts a fetch that hits the 8s abort as timeout, not unreachable", async () => {
    jest.useFakeTimers();
    try {
      (global.fetch as jest.Mock).mockImplementation(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted.", "AbortError")),
            );
          }),
      );
      const refusal = expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
      await jest.advanceTimersByTimeAsync(8_000);
      await refusal;
    } finally {
      jest.useRealTimers();
    }

    expect(await fetchCount("timeout")).toBe(1);
    expect(await fetchCount("unreachable")).toBeUndefined();
    expect(failureLogs()).toHaveLength(1);
    expect(failureLogs()[0]).toMatchObject({ outcome: "timeout" });
  });

  it("counts a body that stalls until the 8s abort as timeout, not bad_book", async () => {
    jest.useFakeTimers();
    try {
      // Headers arrive with a 200; the body never does.
      (global.fetch as jest.Mock).mockImplementation(
        async (_url: string, init?: { signal?: AbortSignal }) => ({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("The operation was aborted.", "AbortError")),
              );
            }),
        }),
      );
      const refusal = expect(usdPerCoin("xlm")).rejects.toThrow(/price XLM/i);
      await jest.advanceTimersByTimeAsync(8_000);
      await refusal;
    } finally {
      jest.useRealTimers();
    }

    expect(await fetchCount("timeout")).toBe(1);
    expect(await fetchCount("bad_book")).toBeUndefined();
    expect(failureLogs()).toHaveLength(1);
    expect(failureLogs()[0]).toMatchObject({ outcome: "timeout" });
  });

  it("shares one in-flight fetch among five concurrent callers on a cold cache", async () => {
    let release!: (value: unknown) => void;
    (global.fetch as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const callers = Promise.all([
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
    ]);
    release(book("0.20", "0.21"));

    const prices = await callers;
    expect(prices).toHaveLength(5);
    for (const price of prices) expect(price).toBeCloseTo(0.205, 10);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    // Counted once per fetch, not once per caller.
    expect(await fetchCount("success")).toBe(1);
  });

  it("shares one in-flight failure, then fetches again for the next caller", async () => {
    let rejectFetch!: (err: Error) => void;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );

    const callers = Promise.allSettled([
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
      usdPerCoin("xlm"),
    ]);
    rejectFetch(new Error("network down"));
    const results = await callers;

    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(await fetchCount("unreachable")).toBe(1);
    expect(failureLogs()).toHaveLength(1);

    // The shared failure is not cached: the next caller tries Horizon again.
    (global.fetch as jest.Mock).mockResolvedValue(book("0.19", "0.20"));
    await expect(usdPerCoin("xlm")).resolves.toBeCloseTo(0.195, 6);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("leaves the client-facing error body exactly as it was", async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({}),
    });

    const err = await usdPerCoin("xlm").catch((e: unknown) => e);

    const res = {
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
      setHeader() {},
    };
    sendLinqError(res as never, err);

    // Same status, same code, same message installed apps handle today —
    // the outcome vocabulary is for operators, never for clients.
    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ error: "Could not price XLM right now", code: "provider_error" });
  });
});

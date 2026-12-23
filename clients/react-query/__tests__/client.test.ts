import { describe, expect, it } from "vitest";
import { createWraithClient } from "../src/index";

/**
 * How the client writes a list in the query string.
 *
 * The API reads a list as one comma-separated value. For a repeated key
 * (`eventType=transfer&eventType=mint`) it keeps only the first value, so the
 * client must send every value in a single entry.
 */

const EMPTY_PAGE = { total: 0, limit: 50, offset: 0, nextCursor: null, transfers: [] };

/** A fetch that records the URL of every request and answers with an empty page. */
function stubFetch(): { fetch: typeof fetch; urls: URL[] } {
  const urls: URL[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();
    urls.push(new URL(url));
    return new Response(JSON.stringify(EMPTY_PAGE), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, urls };
}

type IncomingQuery = NonNullable<
  import("../src/schema").paths["/transfers/incoming/{address}"]["get"]["parameters"]["query"]
>;

/** Call the incoming-transfers route and return the URL the client asked for. */
async function requestedUrl(query?: IncomingQuery): Promise<URL> {
  const { fetch, urls } = stubFetch();
  const client = createWraithClient({ baseUrl: "https://wraith.test", fetch });

  const { error } = await client.GET("/transfers/incoming/{address}", {
    params: { path: { address: "GABC" }, query },
  });

  expect(error).toBeUndefined();
  expect(urls).toHaveLength(1);
  expect(urls[0].pathname).toBe("/transfers/incoming/GABC");
  return urls[0];
}

describe("createWraithClient query lists", () => {
  it("sends two event types as one comma-separated value", async () => {
    const url = await requestedUrl({ eventType: ["transfer", "mint"] });

    expect(url.searchParams.getAll("eventType")).toEqual(["transfer,mint"]);
    expect(url.searchParams.get("eventType")).toBe("transfer,mint");
    // What the server does: take the first entry, split it on commas.
    expect(url.searchParams.getAll("eventType")[0].split(",")).toEqual(["transfer", "mint"]);
  });

  it("sends all four event types in one key", async () => {
    const url = await requestedUrl({ eventType: ["transfer", "mint", "burn", "clawback"] });

    expect(url.searchParams.getAll("eventType")).toEqual(["transfer,mint,burn,clawback"]);
  });

  it("sends one event type as it is", async () => {
    const url = await requestedUrl({ eventType: ["burn"] });

    expect(url.searchParams.getAll("eventType")).toEqual(["burn"]);
    expect(url.search).toBe("?eventType=burn");
  });

  it("sends no eventType key when there is no event type", async () => {
    const withoutQuery = await requestedUrl();
    expect(withoutQuery.searchParams.has("eventType")).toBe(false);
    expect(withoutQuery.search).toBe("");

    const withOtherParams = await requestedUrl({ limit: 10 });
    expect(withOtherParams.searchParams.has("eventType")).toBe(false);
  });

  it("sends a two-field $select as one comma-separated value", async () => {
    const url = await requestedUrl({ $select: ["amount", "txHash"] });

    expect(url.searchParams.getAll("$select")).toEqual(["amount,txHash"]);
    expect(url.searchParams.get("$select")).toBe("amount,txHash");
  });

  it("sends a plain parameter such as limit as before", async () => {
    const url = await requestedUrl({ limit: 50, offset: 100, contractId: "CSAC" });

    expect(url.searchParams.getAll("limit")).toEqual(["50"]);
    expect(url.searchParams.get("offset")).toBe("100");
    expect(url.searchParams.get("contractId")).toBe("CSAC");
  });

  it("sends lists and plain parameters together", async () => {
    const url = await requestedUrl({
      eventType: ["transfer", "mint"],
      $select: ["amount", "txHash"],
      limit: 25,
    });

    expect([...url.searchParams.keys()].sort()).toEqual(["$select", "eventType", "limit"]);
    expect(url.searchParams.get("eventType")).toBe("transfer,mint");
    expect(url.searchParams.get("$select")).toBe("amount,txHash");
    expect(url.searchParams.get("limit")).toBe("25");
  });

  it("still removes a trailing slash from the base URL", async () => {
    const { fetch, urls } = stubFetch();
    const client = createWraithClient({ baseUrl: "https://wraith.test/", fetch });

    await client.GET("/transfers/incoming/{address}", {
      params: { path: { address: "GABC" }, query: { eventType: ["transfer", "mint"] } },
    });

    expect(urls[0].href).toBe("https://wraith.test/transfers/incoming/GABC?eventType=transfer,mint");
  });
});

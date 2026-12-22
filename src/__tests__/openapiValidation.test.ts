import type { Response } from "express";
import { z } from "zod";
import { parseOr400, sendValidationError } from "../openapi/validation";

/** A response that records what was sent to it. */
function fakeResponse() {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  return { res: { status } as unknown as Response, status, json };
}

function sent(issues: Array<{ message: string; path?: Array<string | number> }>) {
  const { res, status, json } = fakeResponse();
  sendValidationError(res, { issues });
  expect(status).toHaveBeenCalledTimes(1);
  expect(status).toHaveBeenCalledWith(400);
  expect(json).toHaveBeenCalledTimes(1);
  return json.mock.calls[0][0] as { error: string; code: string };
}

/**
 * A 400 names the parameter that was refused (#601).
 *
 * The name was in `issues[0].path` and was thrown away, so
 * `?limit=500&offset=0&fromLedger=1` answered "Must be <= 200" and the caller
 * had to guess which of the three it was about.
 */
describe("sendValidationError", () => {
  it("puts a simple path in front of the message", () => {
    expect(sent([{ path: ["limit"], message: "Must be <= 200" }])).toEqual({
      error: "limit: Must be <= 200",
      code: "invalid_request",
    });
  });

  it("joins a nested path with dots", () => {
    expect(sent([{ path: ["filter", "min_amount"], message: "Must be a number" }])).toEqual({
      error: "filter.min_amount: Must be a number",
      code: "invalid_request",
    });
  });

  it("keeps an array index in the path", () => {
    expect(sent([{ path: ["events", 2, "type"], message: "Required" }]).error).toBe(
      "events.2.type: Required",
    );
  });

  it("leaves a message that already names the parameter", () => {
    expect(sent([{ path: ["maxRows"], message: "maxRows must be >= 1" }])).toEqual({
      error: "maxRows must be >= 1",
      code: "invalid_request",
    });
  });

  it("leaves a message that names the parameter in the middle or at the end", () => {
    expect(sent([{ path: ["eventType"], message: 'Invalid eventType: "mnt".' }]).error).toBe(
      'Invalid eventType: "mnt".',
    );
    expect(sent([{ path: ["cursor"], message: "Could not read the cursor" }]).error).toBe(
      "Could not read the cursor",
    );
  });

  it("leaves a message that names the last part of a nested path", () => {
    expect(
      sent([{ path: ["filter", "min_amount"], message: "min_amount must be >= 0" }]).error,
    ).toBe("min_amount must be >= 0");
  });

  it("counts the name only as a whole word", () => {
    // "limit" is inside "unlimited" and "limits", but neither is the parameter.
    expect(sent([{ path: ["limit"], message: "unlimited is not allowed" }]).error).toBe(
      "limit: unlimited is not allowed",
    );
    expect(sent([{ path: ["limit"], message: "Above the limits" }]).error).toBe(
      "limit: Above the limits",
    );
    expect(sent([{ path: ["to"], message: "Must be a token address" }]).error).toBe(
      "to: Must be a token address",
    );
  });

  it("does not read a name with special characters as a pattern", () => {
    expect(sent([{ path: ["$filter"], message: "Unknown field" }]).error).toBe(
      "$filter: Unknown field",
    );
    expect(sent([{ path: ["$filter"], message: "$filter has an unknown field" }]).error).toBe(
      "$filter has an unknown field",
    );
    expect(sent([{ path: ["a.b"], message: "axb is wrong" }]).error).toBe("a.b: axb is wrong");
  });

  it("keeps the message as it is when there is no path", () => {
    const message = "fromDate and toDate are not supported on the all-time account summary";
    expect(sent([{ message }])).toEqual({ error: message, code: "invalid_request" });
  });

  it("keeps the message as it is when the path is empty", () => {
    expect(sent([{ path: [], message: "Expected an object" }])).toEqual({
      error: "Expected an object",
      code: "invalid_request",
    });
  });

  it("uses only the first issue", () => {
    expect(
      sent([
        { path: ["limit"], message: "Must be <= 200" },
        { path: ["offset"], message: "Must be >= 0" },
      ]).error,
    ).toBe("limit: Must be <= 200");
  });

  it("answers Invalid request for an empty issue list", () => {
    expect(sent([])).toEqual({ error: "Invalid request", code: "invalid_request" });
  });
});

describe("parseOr400", () => {
  const schema = z.object({
    limit: z.coerce.number().int().max(200, "Must be <= 200").default(50),
    filter: z.object({ min_amount: z.coerce.number({ message: "Must be a number" }) }).optional(),
    secret: z.string().max(5, "Too long").optional(),
  });

  it("returns the parsed data and sends nothing when the input is valid", () => {
    const { res, status, json } = fakeResponse();

    const parsed = parseOr400(schema, { limit: "20", filter: { min_amount: "1.5" } }, res);

    expect(parsed).toEqual({ limit: 20, filter: { min_amount: 1.5 } });
    expect(status).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it("returns null and sends a 400 that names the parameter", () => {
    const { res, status, json } = fakeResponse();

    const parsed = parseOr400(schema, { limit: "500" }, res);

    expect(parsed).toBeNull();
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: "limit: Must be <= 200", code: "invalid_request" });
  });

  it("names a nested parameter from a real Zod error", () => {
    const { res, json } = fakeResponse();

    expect(parseOr400(schema, { filter: { min_amount: "abc" } }, res)).toBeNull();

    expect(json).toHaveBeenCalledWith({
      error: "filter.min_amount: Must be a number",
      code: "invalid_request",
    });
  });

  it("does not put the value the caller sent in the message", () => {
    const { res, json } = fakeResponse();

    parseOr400(schema, { secret: "hunter2-hunter2" }, res);

    const body = json.mock.calls[0][0] as { error: string };
    expect(body.error).toBe("secret: Too long");
    expect(body.error).not.toContain("hunter2");
  });
});

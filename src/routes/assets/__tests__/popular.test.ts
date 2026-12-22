import express from "express";
import request from "supertest";
import { createPopularAssetsRouter } from "../popular";
import { queryPopularAssets } from "../../../db";

jest.mock("../../../db", () => ({
  queryPopularAssets: jest.fn(),
  toDisplayAmount: jest.fn((raw: string) => raw),
}));

jest.mock("../../../tokenCache", () => ({
  getCachedTokenDecimals: jest.fn(() => 7),
}));

const mockQueryPopularAssets = queryPopularAssets as jest.MockedFunction<typeof queryPopularAssets>;

function buildApp() {
  const app = express();
  app.use("/assets", createPopularAssetsRouter());
  return app;
}

describe("GET /assets/popular", () => {
  const FIXED_NOW = new Date("2026-06-01T12:00:00.000Z");

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(FIXED_NOW);
    mockQueryPopularAssets.mockResolvedValue({
      total: 1,
      assets: [
        {
          contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
          transferCount: 5n,
          volume: "10000000",
        },
      ],
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it("defaults to 24h when window is absent", async () => {
    const res = await request(buildApp()).get("/assets/popular");

    expect(res.status).toBe(200);
    expect(res.body.window).toBe("24h");
    expect(mockQueryPopularAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        fromDate: new Date(FIXED_NOW.getTime() - 24 * 60 * 60 * 1000),
      }),
    );
  });

  it.each([
    ["1h", 60 * 60 * 1000],
    ["24h", 24 * 60 * 60 * 1000],
    ["7d", 7 * 24 * 60 * 60 * 1000],
  ] as const)("accepts window=%s and queries the matching time range", async (win, ms) => {
    const res = await request(buildApp()).get(`/assets/popular?window=${win}`);

    expect(res.status).toBe(200);
    expect(res.body.window).toBe(win);
    expect(mockQueryPopularAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        fromDate: new Date(FIXED_NOW.getTime() - ms),
      }),
    );
  });

  it.each(["7days", "30d", "invalid", ""])(
    "rejects unrecognised window=%j with 400 naming the field and valid values",
    async (badWindow) => {
      const res = await request(buildApp()).get(
        `/assets/popular?window=${encodeURIComponent(badWindow)}`,
      );

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("invalid_request");
      expect(res.body.error).toContain("window");
      expect(res.body.error).toContain("1h");
      expect(res.body.error).toContain("24h");
      expect(res.body.error).toContain("7d");
      expect(mockQueryPopularAssets).not.toHaveBeenCalled();
    },
  );
});

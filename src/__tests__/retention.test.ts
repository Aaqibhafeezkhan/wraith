import {
  planPartitionRetention,
  planPartitionRetentionFromRows,
  inferPartitionRangeEnd,
  formatQualifiedIdentifier,
  runPartitionRetentionJob,
  startPartitionRetentionJob,
  type PartitionMetadata,
} from "../jobs/retention";
import { prisma } from "../db";

jest.mock("../db", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRawUnsafe: jest.fn(),
  },
}));

describe("Partition retention unit tests (#294)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("formatQualifiedIdentifier", () => {
    it("wraps single identifier in double quotes", () => {
      expect(formatQualifiedIdentifier("token_transfers")).toBe('"token_transfers"');
    });

    it("formats schema-qualified identifier", () => {
      expect(formatQualifiedIdentifier("wraith.token_transfers")).toBe('"wraith"."token_transfers"');
    });

    it("doubles embedded double quotes to safely quote identifiers", () => {
      expect(formatQualifiedIdentifier('table"with"quotes')).toBe('"table""with""quotes"');
      expect(formatQualifiedIdentifier('wraith."weird".table')).toBe('"wraith"."""weird"""."table"');
    });

    it("filters empty segments", () => {
      expect(formatQualifiedIdentifier(".wraith..table.")).toBe('"wraith"."table"');
    });
  });

  describe("inferPartitionRangeEnd", () => {
    it("parses year and month from _YYYYMM suffix", () => {
      const date = inferPartitionRangeEnd("token_transfers_202406");
      expect(date).toEqual(new Date(Date.UTC(2024, 5, 1)));
    });

    it("parses year, month, and day from _YYYYMMDD suffix", () => {
      const date = inferPartitionRangeEnd("token_transfers_20240615");
      expect(date).toEqual(new Date(Date.UTC(2024, 5, 15)));
    });

    it("returns null when no valid date suffix is present", () => {
      expect(inferPartitionRangeEnd("token_transfers")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_latest")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_123")).toBeNull();
    });

    it("returns null for a date that is not real", () => {
      expect(inferPartitionRangeEnd("token_transfers_202413")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20241301")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_202400")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20240230")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20240600")).toBeNull();
    });
  });

  describe("planPartitionRetentionFromRows", () => {
    it("skips a partition with no date in its name instead of archiving it", () => {
      const plan = planPartitionRetentionFromRows(
        [
          { name: "token_transfers_default", schema: "wraith", parentTable: "token_transfers", sizeBytes: 9_999n },
          { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 5_000n },
        ],
        new Date("2024-12-01T00:00:00.000Z"),
        3,
        6,
      );

      expect(plan.skipped.map((partition) => partition.name)).toEqual(["token_transfers_default"]);
      expect(plan.skipped[0].rangeEnd).toBeNull();
      expect(plan.compress).toEqual([]);
      expect(plan.archive.map((partition) => partition.name)).toEqual(["token_transfers_202401"]);
    });

    it("carries the real sizeBytes and parentTable from the query row", () => {
      const plan = planPartitionRetentionFromRows(
        [
          { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 123_456_789n },
        ],
        new Date("2024-12-01T00:00:00.000Z"),
        3,
        6,
      );

      expect(plan.archive).toHaveLength(1);
      expect(plan.archive[0].sizeBytes).toBe(123_456_789);
      expect(plan.archive[0].parentTable).toBe("token_transfers");
    });
  });

  describe("planPartitionRetention", () => {
    it("compresses older partitions and archives partitions beyond the retention window", () => {
      const now = new Date("2024-12-15T00:00:00.000Z");
      const partitions: PartitionMetadata[] = [
        {
          name: "token_transfers_202406",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: new Date("2024-06-01T00:00:00.000Z"),
          sizeBytes: 1_024,
        },
        {
          name: "token_transfers_202409",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: new Date("2024-09-01T00:00:00.000Z"),
          sizeBytes: 2_048,
        },
        {
          name: "token_transfers_202411",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: new Date("2024-11-01T00:00:00.000Z"),
          sizeBytes: 4_096,
        },
      ];

      const plan = planPartitionRetention(partitions, now, 3, 6);

      expect(plan.compress.map((partition) => partition.name)).toEqual(["token_transfers_202409"]);
      expect(plan.archive.map((partition) => partition.name)).toEqual(["token_transfers_202406"]);
      expect(plan.skipped.map((partition) => partition.name)).toEqual(["token_transfers_202411"]);
    });
  });

  describe("runPartitionRetentionJob unit flow", () => {
    it("executes compression, archive DDL and logs run to database", async () => {
      const mockPartitions = [
        { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 5000 },
        { name: "token_transfers_202407", schema: "wraith", parentTable: "token_transfers", sizeBytes: 3000 },
        { name: "token_transfers_202411", schema: "wraith", parentTable: "token_transfers", sizeBytes: 1000 },
      ];

      (prisma.$queryRaw as jest.Mock).mockResolvedValue(mockPartitions);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      const result = await runPartitionRetentionJob({
        compressionWindowMonths: 3,
        retentionWindowMonths: 6,
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result).toEqual({
        compressed: 0,
        archived: 1,
        reclaimedBytes: 5000,
        skipped: 1,
      });

      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith('CREATE SCHEMA IF NOT EXISTS "wraith_archive"');
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('ALTER TABLE "token_transfers_202407" SET (toast_tuple_target = 128)')
      );
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('ALTER TABLE "token_transfers_202401" SET SCHEMA "wraith_archive"')
      );
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining("'completed'")
      );
    });

    it("skips an undated partition, logs its name once, and never archives it", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { name: "token_transfers_default", schema: "wraith", parentTable: "token_transfers", sizeBytes: 9_999n },
      ]);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = await runPartitionRetentionJob({
        compressionWindowMonths: 3,
        retentionWindowMonths: 6,
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result).toEqual({ compressed: 0, archived: 0, reclaimedBytes: 0, skipped: 1 });
      const ddl = (prisma.$executeRawUnsafe as jest.Mock).mock.calls.map((call) => String(call[0]));
      expect(ddl.some((sql) => sql.includes("SET SCHEMA"))).toBe(false);
      expect(ddl.some((sql) => sql.includes("toast_tuple_target"))).toBe(false);
      const skipWarnings = warnSpy.mock.calls.filter((call) =>
        String(call[0]).includes("token_transfers_default"),
      );
      expect(skipWarnings).toHaveLength(1);

      warnSpy.mockRestore();
    });

    it("writes no RetentionJobRun row when no partitions are found", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      const result = await runPartitionRetentionJob({
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result).toEqual({ compressed: 0, archived: 0, reclaimedBytes: 0, skipped: 0 });
      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    it("queries with column aliases matching the row type", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      await runPartitionRetentionJob({ now: new Date("2024-12-01T00:00:00.000Z") });

      const [strings] = (prisma.$queryRaw as jest.Mock).mock.calls[0];
      const sql = (strings as string[]).join("?");
      expect(sql).toContain('AS "parentTable"');
      expect(sql).toContain('AS "sizeBytes"');
      expect(sql).not.toContain("parent_table");
      expect(sql).not.toContain("size_bytes");
    });

    it("continues, logs warning, and records partial_failure if an individual partition DDL throws", async () => {
      const mockPartitions = [
        { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 5000 },
        { name: "token_transfers_202402", schema: "wraith", parentTable: "token_transfers", sizeBytes: 4000 },
      ];

      (prisma.$queryRaw as jest.Mock).mockResolvedValue(mockPartitions);
      (prisma.$executeRawUnsafe as jest.Mock)
        .mockResolvedValueOnce(1) // CREATE SCHEMA
        .mockRejectedValueOnce(new Error("relation does not exist")) // first archive fails
        .mockResolvedValueOnce(1) // second archive succeeds
        .mockResolvedValueOnce(1); // INSERT log

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = await runPartitionRetentionJob({
        compressionWindowMonths: 3,
        retentionWindowMonths: 6,
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result.archived).toBe(1);
      expect(result.reclaimedBytes).toBe(4000);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to archive partition token_transfers_202401:"),
        expect.any(Error)
      );
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining("'partial_failure'")
      );

      warnSpy.mockRestore();
    });
  });

  describe("startPartitionRetentionJob", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("returns null if the interval is switched off", () => {
      process.env.PARTITION_RETENTION_INTERVAL_MS = "0";
      expect(startPartitionRetentionJob()).toBeNull();

      process.env.PARTITION_RETENTION_INTERVAL_MS = "-100";
      expect(startPartitionRetentionJob()).toBeNull();
    });

    it.each([
      ["empty, as docker-compose passes it when it is not set", "", 0],
      ["not a number of milliseconds", "6h", 1],
    ])("runs every six hours when the setting is %s", (_label, value, warnings) => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const intervalSpy = jest.spyOn(global, "setInterval");

      process.env.PARTITION_RETENTION_INTERVAL_MS = value;
      const timer = startPartitionRetentionJob();

      expect(timer).not.toBeNull();
      expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 6 * 60 * 60 * 1000);
      expect(warnSpy).toHaveBeenCalledTimes(warnings);

      if (timer) clearInterval(timer);
      intervalSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it("schedules recurring retention job when interval is positive", () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      process.env.PARTITION_RETENTION_INTERVAL_MS = "3600000";
      const timer = startPartitionRetentionJob();

      expect(timer).not.toBeNull();
      if (timer) clearInterval(timer);
    });

    it("handles and logs unhandled errors from runPartitionRetentionJob", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB Connection Error"));
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      process.env.PARTITION_RETENTION_INTERVAL_MS = "5000";
      const timer = startPartitionRetentionJob();

      // Flush microtasks and interval tick
      await jest.advanceTimersByTimeAsync(5000);

      expect(errSpy).toHaveBeenCalledWith("[retention] Job failed:", expect.any(Error));

      if (timer) clearInterval(timer);
      errSpy.mockRestore();
    });
  });
});

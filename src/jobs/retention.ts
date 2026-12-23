import { prisma } from "../db";
import { readJobIntervalMs } from "../utils/env";

const DEFAULT_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type PartitionMetadata = {
  name: string;
  schema: string;
  parentTable: string;
  // Null when the partition name carries no readable date; such partitions
  // are always skipped, never compressed or archived.
  rangeEnd: Date | null;
  sizeBytes: number;
};

// Shape of one row from the partition listing query below. The SQL aliases
// must match these field names exactly (quoted, so Postgres preserves the
// camelCase); pg_total_relation_size returns bigint.
export type PartitionQueryRow = {
  name: string;
  schema: string;
  parentTable: string;
  sizeBytes: number | bigint;
};

export type RetentionPlan = {
  compress: PartitionMetadata[];
  archive: PartitionMetadata[];
  skipped: PartitionMetadata[];
};

function monthsBetween(start: Date, end: Date): number {
  return (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
}

export function inferPartitionRangeEnd(name: string): Date | null {
  const match = name.match(/_(\d{4})(\d{2})(\d{2})?$/);
  if (!match) return null;

  const [, year, month, day] = match;
  const yearNum = parseInt(year, 10);
  const monthNum = parseInt(month, 10);
  const dayNum = day ? parseInt(day, 10) : 1;
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return null;

  const date = new Date(Date.UTC(2000, monthNum - 1, dayNum));
  date.setUTCFullYear(yearNum);
  // Reject dates that are not real (e.g. month 13, February 30) instead of
  // letting Date roll them over into a different month.
  if (
    date.getUTCFullYear() !== yearNum ||
    date.getUTCMonth() !== monthNum - 1 ||
    date.getUTCDate() !== dayNum
  ) {
    return null;
  }
  return date;
}

export function formatQualifiedIdentifier(identifier: string): string {
  return identifier
    .split(".")
    .filter(Boolean)
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join(".");
}

export function planPartitionRetention(
  partitions: PartitionMetadata[],
  now: Date,
  compressionWindowMonths = 3,
  retentionWindowMonths = 6
): RetentionPlan {
  const compress: PartitionMetadata[] = [];
  const archive: PartitionMetadata[] = [];
  const skipped: PartitionMetadata[] = [];

  for (const partition of partitions) {
    if (!partition.rangeEnd) {
      skipped.push(partition);
      continue;
    }
    const ageMonths = monthsBetween(partition.rangeEnd, now);

    if (ageMonths >= retentionWindowMonths) {
      archive.push(partition);
    } else if (ageMonths >= compressionWindowMonths) {
      compress.push(partition);
    } else {
      skipped.push(partition);
    }
  }

  return { compress, archive, skipped };
}

// Pure mapping from query rows to a retention plan, so it can be tested
// with a fake query result and no database. A partition whose name has no
// readable date keeps rangeEnd: null and lands in `skipped`.
export function planPartitionRetentionFromRows(
  rows: PartitionQueryRow[],
  now: Date,
  compressionWindowMonths = 3,
  retentionWindowMonths = 6
): RetentionPlan {
  return planPartitionRetention(
    rows.map((row) => ({
      name: row.name,
      schema: row.schema,
      parentTable: row.parentTable,
      rangeEnd: inferPartitionRangeEnd(row.name),
      sizeBytes: Number(row.sizeBytes),
    })),
    now,
    compressionWindowMonths,
    retentionWindowMonths,
  );
}

export async function runPartitionRetentionJob(options?: {
  compressionWindowMonths?: number;
  retentionWindowMonths?: number;
  now?: Date;
}): Promise<{ compressed: number; archived: number; reclaimedBytes: number; skipped: number }> {
  const compressionWindowMonths = options?.compressionWindowMonths ?? 3;
  const retentionWindowMonths = options?.retentionWindowMonths ?? 6;
  const now = options?.now ?? new Date();

  const partitions = await prisma.$queryRaw<PartitionQueryRow[]>`
    SELECT
      c.oid::regclass::text AS name,
      n.nspname AS schema,
      p.relname AS "parentTable",
      pg_total_relation_size(c.oid) AS "sizeBytes"
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'wraith'
      AND p.relnamespace = n.oid
      AND c.relkind = 'r'
  `;

  if (partitions.length === 0) {
    // Nothing to plan: do not write an empty RetentionJobRun row.
    return { compressed: 0, archived: 0, reclaimedBytes: 0, skipped: 0 };
  }

  const plan = planPartitionRetentionFromRows(
    partitions,
    now,
    compressionWindowMonths,
    retentionWindowMonths,
  );

  for (const partition of plan.skipped) {
    if (!partition.rangeEnd) {
      console.warn(
        `[retention] Skipping partition ${partition.name}: no date in its name, so its age cannot be determined`
      );
    }
  }

  let reclaimedBytes = 0;
  let compressed = 0;
  let archived = 0;
  let failed = 0;

  await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS "wraith_archive"');

  for (const partition of plan.compress) {
    try {
      // Adjusts TOAST tuple threshold for future writes without recompressing existing rows,
      // so neither `compressed` nor `reclaimedBytes` is incremented here.
      await prisma.$executeRawUnsafe(
        `ALTER TABLE ${formatQualifiedIdentifier(partition.name)} SET (toast_tuple_target = 128)`
      );
    } catch (err) {
      failed += 1;
      console.warn(`[retention] Failed to update TOAST target for partition ${partition.name}:`, err);
    }
  }

  for (const partition of plan.archive) {
    try {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE ${formatQualifiedIdentifier(partition.name)} SET SCHEMA "wraith_archive"`
      );
      archived += 1;
      reclaimedBytes += partition.sizeBytes;
    } catch (err) {
      failed += 1;
      console.warn(`[retention] Failed to archive partition ${partition.name}:`, err);
    }
  }

  const status = failed > 0 ? "partial_failure" : "completed";

  await prisma.$executeRawUnsafe(`
    INSERT INTO "wraith"."RetentionJobRun" ("compressed", "archived", "reclaimedBytes", "skipped", "status", "finishedAt")
    VALUES (${compressed}, ${archived}, ${reclaimedBytes}, ${plan.skipped.length}, '${status}', NOW())
  `);

  console.log(
    `[retention] compressed=${compressed} archived=${archived} reclaimedBytes=${reclaimedBytes} skipped=${plan.skipped.length}`
  );

  return { compressed, archived, reclaimedBytes, skipped: plan.skipped.length };
}

export function startPartitionRetentionJob(): NodeJS.Timeout | null {
  const intervalMs = readJobIntervalMs(
    "PARTITION_RETENTION_INTERVAL_MS",
    DEFAULT_RETENTION_INTERVAL_MS,
  );
  if (intervalMs === null) return null;

  void runPartitionRetentionJob().catch((error) => {
    console.error("[retention] Job failed:", error);
  });

  return setInterval(() => {
    void runPartitionRetentionJob().catch((error) => {
      console.error("[retention] Job failed:", error);
    });
  }, intervalMs);
}

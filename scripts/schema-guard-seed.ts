/**
 * Seed every table in the scratch database for the schema-guard CI job (#389).
 *
 * The job pushes the base branch's schema, seeds, then pushes the pull
 * request's schema exactly as a deploy would. For that second push to refuse
 * what production would refuse, the database has to look inhabited:
 *
 *  - Every table gets rows, not just the three `scripts/seed.ts` covers. A
 *    required column added to an empty table applies cleanly; the same column
 *    on a table with rows is refused, and only the second is the deploy.
 *  - Every column is filled, including nullable and defaulted ones. Prisma's
 *    data-loss warning for a dropped column counts non-null values; a column
 *    of NULLs can be dropped without one, so seeding NULLs would let exactly
 *    the change this job exists to catch sail through.
 *  - Two rows per table, identical except where an existing primary key or
 *    unique constraint forces them apart. A new unique constraint over any
 *    other column set then meets duplicates and fails, as it would against
 *    real data, instead of building cleanly over one row.
 *
 * Tables and columns are read from the database the base schema just built
 * (information_schema / pg_catalog), never from the pull request's Prisma
 * client: the point is to seed the schema production is running today, and a
 * PR that renames a model must not rename what gets seeded. All values are
 * plainly made up.
 */
import { PrismaClient } from "@prisma/client";

/** The Postgres schema every model lives in (`@@schema("wraith")`). */
export const SEED_SCHEMA = "wraith";

/** Rows per table. Two, so a new unique constraint meets duplicates. */
export const SEED_ROWS_PER_TABLE = 2;

export interface ColumnInfo {
  tableName: string;
  columnName: string;
  dataType: string;
  udtName: string;
  isIdentity: boolean;
  characterMaximumLength: number | null;
}

export interface ForeignKeyInfo {
  tableName: string;
  columnName: string;
  referencedTable: string;
  referencedColumn: string;
}

/** Quote an identifier read from the catalog. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * SQL literal for one made-up value.
 *
 * `rowIndex` is 0-based. The second row repeats the first row's value unless
 * the column is already covered by a primary key or unique constraint
 * (`uniqueColumns`), where repeating it would violate the existing schema
 * instead of probing the new one.
 */
export function fakeValueSql(
  column: ColumnInfo,
  rowIndex: number,
  uniqueColumns: ReadonlySet<string>,
): string | null {
  // Identity columns generate their own values; supplying one would also
  // leave the sequence behind the rows we inserted.
  if (column.isIdentity) return null;

  const distinct = rowIndex > 0 && uniqueColumns.has(column.columnName);
  const suffix = distinct ? `-${rowIndex + 1}` : "";

  switch (column.dataType) {
    case "smallint":
    case "integer":
    case "bigint":
    case "numeric":
    case "real":
    case "double precision":
      return distinct ? String(rowIndex + 1) : "1";
    case "boolean":
      return "true";
    case "timestamp without time zone":
    case "timestamp with time zone":
      return quoteLiteral("2025-01-01T00:00:00.000Z");
    case "date":
      return quoteLiteral("2025-01-01");
    case "time without time zone":
    case "time with time zone":
      return quoteLiteral("00:00:00");
    case "json":
    case "jsonb":
      return `'{}'::${column.dataType}`;
    case "uuid":
      return quoteLiteral(
        `00000000-0000-4000-8000-${String(rowIndex + 1).padStart(12, "0")}`,
      );
    case "bytea":
      return "'\\x00'::bytea";
    case "ARRAY": {
      // udt_name is the element type with a leading underscore (_text, _int4).
      const element = column.udtName.replace(/^_/, "");
      return `ARRAY[${quoteLiteral(`seed${suffix}`)}]::${element}[]`;
    }
    default: {
      // text, character varying, character, and anything unrecognised: a
      // plainly fake string naming where it came from, cut to fit a
      // length-limited column.
      let value = `seed-${column.tableName}-${column.columnName}${suffix}`;
      if (column.characterMaximumLength && value.length > column.characterMaximumLength) {
        value = value.slice(0, column.characterMaximumLength);
      }
      return quoteLiteral(value);
    }
  }
}

/** SQL literal for a value read back from a seeded parent row (a foreign key). */
export function literalForValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return quoteLiteral(value.toISOString());
  return quoteLiteral(String(value));
}

/**
 * One INSERT for one seeded row. `foreignKeyValues` maps column name to the
 * SQL literal of the parent row it must point at.
 */
export function buildInsertSql(
  schema: string,
  tableName: string,
  columns: ColumnInfo[],
  uniqueColumns: ReadonlySet<string>,
  foreignKeyValues: ReadonlyMap<string, string>,
  rowIndex: number,
): string {
  const names: string[] = [];
  const values: string[] = [];
  for (const column of columns) {
    const fk = foreignKeyValues.get(column.columnName);
    const value = fk ?? fakeValueSql(column, rowIndex, uniqueColumns);
    if (value === null) continue;
    names.push(quoteIdent(column.columnName));
    values.push(value);
  }
  return (
    `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(tableName)} ` +
    `(${names.join(", ")}) VALUES (${values.join(", ")}) RETURNING *`
  );
}

/**
 * Tables in an order where a referenced table is seeded before the tables
 * that reference it. A cycle (none today) falls back to catalog order for
 * the tables left in it rather than looping forever.
 */
export function orderTables(
  tables: string[],
  foreignKeys: ForeignKeyInfo[],
): string[] {
  const remaining = new Set(tables);
  const ordered: string[] = [];
  const dependsOn = new Map<string, Set<string>>();
  for (const fk of foreignKeys) {
    if (fk.tableName === fk.referencedTable) continue;
    if (!dependsOn.has(fk.tableName)) dependsOn.set(fk.tableName, new Set());
    dependsOn.get(fk.tableName)!.add(fk.referencedTable);
  }

  while (remaining.size > 0) {
    const ready = [...remaining].filter((table) =>
      [...(dependsOn.get(table) ?? [])].every((dep) => !remaining.has(dep)),
    );
    const next = ready.length > 0 ? ready : [...remaining];
    for (const table of next) {
      ordered.push(table);
      remaining.delete(table);
    }
  }
  return ordered;
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const tableRows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
      SEED_SCHEMA,
    );
    const tables = tableRows.map((r) => r.table_name);
    if (tables.length === 0) {
      throw new Error(`no tables found in schema "${SEED_SCHEMA}" — did the base schema push run?`);
    }

    const columnRows = await prisma.$queryRawUnsafe<
      Array<{
        table_name: string;
        column_name: string;
        data_type: string;
        udt_name: string;
        is_identity: string;
        character_maximum_length: number | null;
      }>
    >(
      `SELECT table_name, column_name, data_type, udt_name, is_identity,
              character_maximum_length
         FROM information_schema.columns
        WHERE table_schema = $1
        ORDER BY table_name, ordinal_position`,
      SEED_SCHEMA,
    );
    const columnsByTable = new Map<string, ColumnInfo[]>();
    for (const row of columnRows) {
      const column: ColumnInfo = {
        tableName: row.table_name,
        columnName: row.column_name,
        dataType: row.data_type,
        udtName: row.udt_name,
        isIdentity: row.is_identity === "YES",
        characterMaximumLength: row.character_maximum_length,
      };
      if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, []);
      columnsByTable.get(row.table_name)!.push(column);
    }

    // Columns already covered by a primary key or unique index: the second
    // seeded row must differ there, and only there.
    const uniqueRows = await prisma.$queryRawUnsafe<
      Array<{ table_name: string; column_name: string }>
    >(
      `SELECT t.relname AS table_name, a.attname AS column_name
         FROM pg_index i
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (i.indkey)
        WHERE n.nspname = $1 AND i.indisunique`,
      SEED_SCHEMA,
    );
    const uniqueByTable = new Map<string, Set<string>>();
    for (const row of uniqueRows) {
      if (!uniqueByTable.has(row.table_name)) uniqueByTable.set(row.table_name, new Set());
      uniqueByTable.get(row.table_name)!.add(row.column_name);
    }

    const fkRows = await prisma.$queryRawUnsafe<
      Array<{
        table_name: string;
        column_name: string;
        referenced_table: string;
        referenced_column: string;
      }>
    >(
      `SELECT tc.table_name, kcu.column_name,
              ccu.table_name AS referenced_table,
              ccu.column_name AS referenced_column
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name
          AND kcu.constraint_schema = tc.constraint_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
          AND ccu.constraint_schema = tc.constraint_schema
        WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
      SEED_SCHEMA,
    );
    const foreignKeys: ForeignKeyInfo[] = fkRows.map((r) => ({
      tableName: r.table_name,
      columnName: r.column_name,
      referencedTable: r.referenced_table,
      referencedColumn: r.referenced_column,
    }));

    const firstRowByTable = new Map<string, Record<string, unknown>>();
    for (const table of orderTables(tables, foreignKeys)) {
      const columns = columnsByTable.get(table) ?? [];
      const uniqueColumns = uniqueByTable.get(table) ?? new Set<string>();

      const foreignKeyValues = new Map<string, string>();
      for (const fk of foreignKeys.filter((f) => f.tableName === table)) {
        const parent = firstRowByTable.get(fk.referencedTable);
        if (!parent) {
          throw new Error(
            `cannot seed "${table}": referenced table "${fk.referencedTable}" was not seeded first`,
          );
        }
        foreignKeyValues.set(fk.columnName, literalForValue(parent[fk.referencedColumn]));
      }

      for (let rowIndex = 0; rowIndex < SEED_ROWS_PER_TABLE; rowIndex++) {
        const sql = buildInsertSql(
          SEED_SCHEMA,
          table,
          columns,
          uniqueColumns,
          foreignKeyValues,
          rowIndex,
        );
        const inserted = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(sql);
        if (rowIndex === 0 && inserted[0]) firstRowByTable.set(table, inserted[0]);
      }
      console.log(`[schema-guard-seed] ${table}: ${SEED_ROWS_PER_TABLE} rows`);
    }
    console.log(
      `[schema-guard-seed] seeded ${tables.length} tables with made-up data`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    // Name only: a raw Prisma error can carry the connection string, and
    // logs are not the place for one even when the database is scratch.
    console.error(
      `[schema-guard-seed] failed: ${err instanceof Error ? err.name : "unknown error"}`,
    );
    process.exit(1);
  });
}

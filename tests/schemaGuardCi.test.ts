/**
 * The schema-guard CI job's moving parts (#389).
 *
 * The job itself needs GitHub Actions and a Postgres service container, so
 * what is pinned here is the logic that decides whether it catches anything:
 * the seeder filling every column (a column of NULLs can be dropped without
 * a data-loss warning), the second row duplicating everything an existing
 * unique constraint does not force apart (so a new unique constraint meets
 * duplicates), foreign-key ordering, and the refusal summary carrying
 * Prisma's warnings.
 */
import {
  buildInsertSql,
  fakeValueSql,
  literalForValue,
  orderTables,
  type ColumnInfo,
} from "../scripts/schema-guard-seed";
import { refusalSummary } from "../scripts/schema-guard-push";

function column(overrides: Partial<ColumnInfo> = {}): ColumnInfo {
  return {
    tableName: "OfframpOrder",
    columnName: "settledNGN",
    dataType: "text",
    udtName: "text",
    isIdentity: false,
    characterMaximumLength: null,
    ...overrides,
  };
}

describe("schema-guard seed values", () => {
  it("fills a nullable text column instead of leaving it NULL", () => {
    // Prisma counts non-null values in its drop warning; NULLs would let a
    // dropped column through the guard.
    expect(fakeValueSql(column(), 0, new Set())).toBe(
      "'seed-OfframpOrder-settledNGN'",
    );
  });

  it("repeats values on the second row so a new unique constraint meets duplicates", () => {
    const col = column();
    expect(fakeValueSql(col, 1, new Set())).toBe(fakeValueSql(col, 0, new Set()));
  });

  it("differs on the second row where an existing unique constraint forces it", () => {
    const col = column({ columnName: "publicId" });
    const unique = new Set(["publicId"]);
    expect(fakeValueSql(col, 1, unique)).not.toBe(fakeValueSql(col, 0, unique));
  });

  it("leaves identity columns to the database", () => {
    expect(
      fakeValueSql(column({ columnName: "id", dataType: "integer", isIdentity: true }), 0, new Set()),
    ).toBeNull();
  });

  it("makes a made-up value for every column type the schema uses", () => {
    const types: Array<[string, string]> = [
      ["integer", "int4"],
      ["bigint", "int8"],
      ["numeric", "numeric"],
      ["boolean", "bool"],
      ["timestamp without time zone", "timestamp"],
      ["jsonb", "jsonb"],
      ["ARRAY", "_text"],
    ];
    for (const [dataType, udtName] of types) {
      const value = fakeValueSql(column({ dataType, udtName }), 0, new Set());
      expect(value).toBeTruthy();
      expect(value).not.toBe("NULL");
    }
  });

  it("cuts a text value to a length-limited column", () => {
    const value = fakeValueSql(column({ characterMaximumLength: 5 }), 0, new Set());
    expect(value).toBe("'seed-'");
  });
});

describe("buildInsertSql", () => {
  it("inserts every non-identity column, with foreign keys pointing at the parent row", () => {
    const columns = [
      column({ tableName: "WebhookDelivery", columnName: "id", dataType: "integer", isIdentity: true }),
      column({ tableName: "WebhookDelivery", columnName: "subscriptionId", dataType: "integer" }),
      column({ tableName: "WebhookDelivery", columnName: "status" }),
    ];
    const sql = buildInsertSql(
      "wraith",
      "WebhookDelivery",
      columns,
      new Set(["id"]),
      new Map([["subscriptionId", "7"]]),
      0,
    );
    expect(sql).toBe(
      'INSERT INTO "wraith"."WebhookDelivery" ("subscriptionId", "status") ' +
        "VALUES (7, 'seed-WebhookDelivery-status') RETURNING *",
    );
  });
});

describe("orderTables", () => {
  it("seeds a referenced table before the table that references it", () => {
    const ordered = orderTables(
      ["WebhookDelivery", "WebhookSubscription", "TokenTransfer"],
      [
        {
          tableName: "WebhookDelivery",
          columnName: "subscriptionId",
          referencedTable: "WebhookSubscription",
          referencedColumn: "id",
        },
      ],
    );
    expect(ordered.indexOf("WebhookSubscription")).toBeLessThan(
      ordered.indexOf("WebhookDelivery"),
    );
    expect(ordered).toHaveLength(3);
  });
});

describe("literalForValue", () => {
  it("quotes strings and leaves numbers bare", () => {
    expect(literalForValue("o'clock")).toBe("'o''clock'");
    expect(literalForValue(7)).toBe("7");
    expect(literalForValue(7n)).toBe("7");
  });
});

describe("refusalSummary", () => {
  it("carries Prisma's warnings and the additive rule", () => {
    const summary = refusalSummary(
      "  • You are about to drop the column `settledNGN` on the `OfframpOrder` table",
    );
    expect(summary).toContain("drop the column `settledNGN`");
    expect(summary).toContain("additive");
    expect(summary).toContain("CONTRIBUTING.md");
  });
});

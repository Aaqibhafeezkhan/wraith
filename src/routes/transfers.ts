import { Router, Request, Response, NextFunction } from "express";
import { queryTransfers, queryAllTransfers, queryByTxHash, querySummary } from "../db";
import { parseOr400 } from "../openapi/validation";
import { transferQuerySchema, txHashParamsSchema, summaryQuerySchema } from "../openapi/schemas";
import { requestNetwork } from "../middleware/network";
import { getCachedTokenDecimals } from "../tokenCache";
import { toDisplayAmount } from "../amount";
import { type Network } from "../network";

const withDisplay = <T extends { amount: string; contractId?: string; displayAmount?: string }>(
  transfer: T,
  network: Network,
) => ({
  ...transfer,
  displayAmount:
    transfer.displayAmount ??
    toDisplayAmount(
      transfer.amount,
      transfer.contractId ? getCachedTokenDecimals(transfer.contractId, network) : undefined,
    ),
});

/**
 * Escape a value for CSV output.
 * If the value contains comma, quote, or a line break (LF or CR), wrap in
 * quotes and escape inner quotes. A bare CR is a row terminator to some
 * parsers, so it needs quoting exactly as LF does (#398).
 */
function escapeCSVValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Hard cap on rows in one per-address CSV export (#398). */
const EXPORT_ROW_LIMIT = 10_000;

/**
 * Rows per page while exporting. `queryAllTransfers` caps every call at 200
 * (the JSON list routes rely on that), so the export pages through with the
 * cursor instead of asking for 10,000 and silently receiving 200.
 */
const EXPORT_PAGE_SIZE = 200;

/** Write one chunk, waiting for drain so a slow client cannot buffer the file. */
async function writeChunk(res: Response, chunk: string): Promise<void> {
  if (res.destroyed) return;
  if (!res.write(chunk)) {
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
    });
  }
}

/**
 * Format a row of values as a CSV line.
 */
function formatCSVRow(values: unknown[]): string {
  return values.map(escapeCSVValue).join(",");
}

/**
 * Transfers and summary router.
 *
 * Endpoints:
 *   GET /transfers/incoming/:address
 *   GET /transfers/outgoing/:address
 *   GET /transfers/address/:address
 *   GET /transfers/address/:address/export.csv
 *   GET /transfers/tx/:txHash
 *   GET /summary/:address
 */
export function createTransfersRouter(): Router {
  const router = Router();

  // ─── GET /transfers/incoming/:address ────────────────────────────────────
  /**
   * All token transfers received by `address`.
   *
   * Query params:
   *   contractId  — filter to a specific token contract
   *   fromLedger  — inclusive lower bound
   *   toLedger    — inclusive upper bound
   *   limit       — page size (max 200, default 50)
   *   offset      — pagination offset (default 0)
   *   includeTotal— also return `total`, which costs a full COUNT (#206)
   *
   * Response:
   *   { total?, hasMore, nextCursor, limit, offset, transfers: [...] }
   */
  router.get(
    "/transfers/incoming/:address",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(transferQuerySchema, { ...req.params, ...req.query }, res);
        if (!parsed) return;
        const { address, contractId, fromLedger, toLedger, fromDate, toDate, eventType, limit, offset, cursor, $filter, $select, token } = parsed as {
          address: string;
          contractId?: string;
          fromLedger?: number;
          toLedger?: number;
          fromDate?: Date;
          toDate?: Date;
          eventType?: string[];
          limit: number;
          offset: number;
          cursor?: string;
          $filter?: string;
          $select?: string[];
          token?: string;
        };

        const network = requestNetwork(req);
        const result = await queryTransfers({
          network,
          tokenDecimals: getCachedTokenDecimals,
          address,
          direction: "incoming",
          contractId,
          token,
          filter: $filter,
          select: $select as string[] | undefined,
          cursor,
          fromLedger,
          toLedger,
          fromDate,
          toDate,
          eventTypes: eventType as string[] | undefined,
          limit,
          offset,
          includeTotal: (parsed as { includeTotal?: boolean }).includeTotal,
        });

        res.json({
          ...result,
          transfers: result.transfers.map((transfer) => {
            if (transfer && typeof (transfer as { amount?: unknown }).amount === "string") {
              return withDisplay(transfer as { amount: string; contractId?: string; displayAmount?: string }, network);
            }
            return transfer;
          }),
          limit,
          offset,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /transfers/outgoing/:address ────────────────────────────────────
  /**
   * All token transfers sent by `address`.
   * Same query params & response shape as /incoming/:address.
   */
  router.get(
    "/transfers/outgoing/:address",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(transferQuerySchema, { ...req.params, ...req.query }, res);
        if (!parsed) return;
        const { address, contractId, fromLedger, toLedger, fromDate, toDate, eventType, limit, offset, cursor, $filter, $select, token } = parsed as {
          address: string;
          contractId?: string;
          fromLedger?: number;
          toLedger?: number;
          fromDate?: Date;
          toDate?: Date;
          eventType?: string[];
          limit: number;
          offset: number;
          cursor?: string;
          $filter?: string;
          $select?: string[];
          token?: string;
        };

        const network = requestNetwork(req);
        const result = await queryTransfers({
          network,
          tokenDecimals: getCachedTokenDecimals,
          address,
          direction: "outgoing",
          contractId,
          token,
          filter: $filter,
          select: $select as string[] | undefined,
          cursor,
          fromLedger,
          toLedger,
          fromDate,
          toDate,
          eventTypes: eventType as string[] | undefined,
          limit,
          offset,
          includeTotal: (parsed as { includeTotal?: boolean }).includeTotal,
        });

        res.json({
          ...result,
          transfers: result.transfers.map((transfer) => {
            if (transfer && typeof (transfer as { amount?: unknown }).amount === "string") {
              return withDisplay(transfer as { amount: string; contractId?: string; displayAmount?: string }, network);
            }
            return transfer;
          }),
          limit,
          offset,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /transfers/address/:address ─────────────────────────────────────
  /**
   * All token transfers sent or received by `address`, merged and sorted by
   * ledger descending. Each record includes a `direction` field
   * ("incoming" | "outgoing").
   *
   * Query params:
   *   contractId  — filter to a specific token contract
   *   fromLedger  — inclusive lower bound
   *   toLedger    — inclusive upper bound
   *   limit       — page size (max 200, default 50)
   *   offset      — pagination offset (default 0)
   *   includeTotal— also return `total`, which costs a full COUNT (#206)
   *
   * Response:
   *   { total?, hasMore, nextCursor, limit, offset, transfers: [{ ...fields, direction }] }
   */
  router.get(
    "/transfers/address/:address",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(transferQuerySchema, { ...req.params, ...req.query }, res);
        if (!parsed) return;
        const { address, contractId, fromLedger, toLedger, fromDate, toDate, eventType, limit, offset, token, cursor, $filter, $select } = parsed as {
          address: string;
          contractId?: string;
          fromLedger?: number;
          toLedger?: number;
          fromDate?: Date;
          toDate?: Date;
          eventType?: string[];
          limit: number;
          offset: number;
          token?: string;
          cursor?: string;
          $filter?: string;
          $select?: string[];
        };

        const network = requestNetwork(req);
        const result = await queryAllTransfers({
          network,
          tokenDecimals: getCachedTokenDecimals,
          address,
          contractId,
          token,
          filter: $filter,
          select: $select as string[] | undefined,
          cursor,
          fromLedger,
          toLedger,
          fromDate,
          toDate,
          eventTypes: eventType as string[] | undefined,
          limit,
          offset,
          includeTotal: (parsed as { includeTotal?: boolean }).includeTotal,
        });

        res.json({
          ...result,
          transfers: result.transfers.map((transfer) => {
            if (transfer && typeof (transfer as { amount?: unknown }).amount === "string") {
              return withDisplay(transfer as { amount: string; contractId?: string; displayAmount?: string }, network);
            }
            return transfer;
          }),
          limit,
          offset,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /transfers/address/:address/export.csv ───────────────────────────
  /**
   * Export all token transfers for `address` as a downloadable CSV file.
   * Re-uses the same filtering logic as /transfers/address/:address but returns
   * a CSV file instead of JSON. Caps at 10,000 rows to avoid memory issues.
   *
   * Query params (same as /transfers/address/:address):
   *   contractId  — filter to a specific token contract
   *   fromLedger  — inclusive lower bound
   *   toLedger    — inclusive upper bound
   *   fromDate    — ISO 8601 inclusive lower bound on ledgerClosedAt
   *   toDate      — ISO 8601 inclusive upper bound on ledgerClosedAt
   *   eventType   — comma-separated event types (transfer, mint, burn, clawback)
   *
   * Response: CSV file with columns: date, type, from, to, amount, token, ledger
   */
  router.get(
    "/transfers/address/:address/export.csv",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(
          transferQuerySchema.omit({ limit: true, offset: true, cursor: true, $filter: true, $select: true }),
          { ...req.params, ...req.query },
          res,
        );
        if (!parsed) return;
        const { address, contractId, fromLedger, toLedger, fromDate, toDate, eventType, token } = parsed as {
          address: string;
          contractId?: string;
          fromLedger?: number;
          toLedger?: number;
          fromDate?: Date;
          toDate?: Date;
          eventType?: string[];
          token?: string;
        };

        const network = requestNetwork(req);
        const queryPage = (cursor: string | undefined, limit: number, offset: number) =>
          queryAllTransfers({
            network,
            tokenDecimals: getCachedTokenDecimals,
            address,
            contractId,
            token,
            fromLedger,
            toLedger,
            fromDate,
            toDate,
            eventTypes: eventType as string[] | undefined,
            limit,
            offset,
            ...(cursor ? { cursor } : {}),
          });

        // Is there a row past the cap? Asked before any byte is written,
        // because that is the only time the answer can still go in a header
        // — the same reason `hasRowsBeyond` exists in src/routes/exports.ts.
        // One row at offset EXPORT_ROW_LIMIT is the cheapest form of the
        // question; the pages below are then read by cursor.
        const beyond = await queryPage(undefined, 1, EXPORT_ROW_LIMIT);
        const truncated = beyond.transfers.length > 0;

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", `attachment; filename="transfers-${address}.csv"`);
        if (truncated) {
          res.setHeader("X-Truncated", "true");
          res.setHeader("X-Row-Limit", String(EXPORT_ROW_LIMIT));
        }

        // Streamed batch by batch: the whole file is never held in one
        // array or one string, however many rows the cap allows.
        await writeChunk(res, formatCSVRow(["date", "type", "from", "to", "amount", "token", "ledger"]));

        let written = 0;
        let cursor: string | undefined = undefined;
        while (written < EXPORT_ROW_LIMIT && !res.destroyed) {
          const page = await queryPage(
            cursor,
            Math.min(EXPORT_PAGE_SIZE, EXPORT_ROW_LIMIT - written),
            0,
          );
          if (page.transfers.length === 0) break;

          const lines: string[] = [];
          for (const transfer of page.transfers) {
            const t = transfer as Record<string, unknown>;
            const displayAmount = toDisplayAmount(
              String(t.amount ?? "0"),
              typeof t.contractId === "string"
                ? getCachedTokenDecimals(t.contractId, network)
                : undefined,
            );
            const closedAt = t.ledgerClosedAt instanceof Date
              ? t.ledgerClosedAt
              : new Date(String(t.ledgerClosedAt ?? 0));
            lines.push(
              formatCSVRow([
                closedAt.toISOString(),
                t.eventType,
                t.fromAddress || "",
                t.toAddress || "",
                displayAmount,
                t.contractId,
                t.ledger,
              ]),
            );
          }
          await writeChunk(res, `\n${lines.join("\n")}`);
          written += page.transfers.length;

          if (!page.hasMore || !page.nextCursor) break;
          cursor = page.nextCursor;
        }

        res.end();
      } catch (err) {
        // Headers and part of the file are already sent. Break the connection,
        // so the client sees a failed download and not a shorter file that
        // looks complete.
        if (res.headersSent) {
          res.destroy();
        } else {
          next(err);
        }
      }
    }
  );

  // ─── GET /transfers/tx/:txHash ───────────────────────────────────────────
  /**
   * All token events emitted within a given transaction.
   *
   * Response:
   *   { transfers: [...] }
   */
  router.get(
    "/transfers/tx/:txHash",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseOr400(txHashParamsSchema, req.params, res);
        if (!parsed) return;
        const network = requestNetwork(req);
        const transfers = await queryByTxHash(parsed.txHash, network);
        res.json({
          transfers: transfers.map((transfer) => ({
            ...transfer,
            displayAmount: toDisplayAmount(
              transfer.amount,
              getCachedTokenDecimals(transfer.contractId, network),
            ),
          })),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /summary/:address ───────────────────────────────────────────────
  /**
   * Aggregate token stats for `address`, grouped by contractId.
   *
   * Computed over the transfer rows, which is what makes the date window below
   * mean something. `GET /accounts/:address/summary` is the other question —
   * one all-time row per asset, read from the materialised rollup — and it
   * refuses these two parameters rather than ignoring them.
   *
   * Query params:
   *   contractId  — filter to a specific token contract
   *   fromDate    — ISO 8601 inclusive lower bound on ledgerClosedAt
   *   toDate      — ISO 8601 inclusive upper bound on ledgerClosedAt
   *
   * Response:
   *   { address, window: { fromDate, toDate }, tokens: [{ contractId,
   *     totalReceived, totalSent, netFlow,
   *     displayTotalReceived, displayTotalSent, displayNetFlow, txCount }] }
   */
  const summaryHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = parseOr400(summaryQuerySchema, { ...req.params, ...req.query }, res);
      if (!parsed) return;
      const { address, contractId, fromDate, toDate } = parsed;

      const network = requestNetwork(req);
      const rows = await querySummary({
        network,
        address,
        contractId,
        fromDate,
        toDate,
      });

      const tokens = rows.map((row) => {
        const received = BigInt(row.totalReceived);
        const sent = BigInt(row.totalSent);
        const net = received - sent;
        return {
          contractId: row.contractId,
          totalReceived: row.totalReceived,
          totalSent: row.totalSent,
          netFlow: net.toString(),
          displayTotalReceived: toDisplayAmount(row.totalReceived, getCachedTokenDecimals(row.contractId, network)),
          displayTotalSent: toDisplayAmount(row.totalSent, getCachedTokenDecimals(row.contractId, network)),
          displayNetFlow: toDisplayAmount(net.toString(), getCachedTokenDecimals(row.contractId, network)),
          txCount: Number(row.txCount),
        };
      });

      res.json({
        address,
        window: {
          fromDate: fromDate?.toISOString() ?? null,
          toDate: toDate?.toISOString() ?? null,
        },
        tokens,
      });
    } catch (err) {
      next(err);
    }
  };

  // Only this path. `/accounts/:address/summary` is the accounts router's, which
  // mounts first and answers a different question (all-time, per asset); this
  // second registration sat below it and could never run.
  router.get("/summary/:address", summaryHandler);

  return router;
}

#!/usr/bin/env node
import "dotenv/config";
import { parseArgs } from "../cli";
import { prisma } from "../db";
import { currentNetwork, parseNetwork, type Network } from "../network";
import type { ExpoPushMessage } from "./types";
import { chunkMessages } from "./rateLimiter";
import { hashPushToken } from "./store";

const USAGE = `Usage:
  ts-node src/push/cli.ts send --message <json> [options]
  ts-node src/push/cli.ts list --limit <n> [--network <net>]

Commands:

  send     Send one push message (or --batch-file) to Expo and store the ticket.
           --message is a JSON string of the ExpoPushMessage body.
           --batch-file is a path to a JSON file containing an array of messages.

Options for send:
  --dry-run            Do not actually POST to Expo; print what would be sent.
  --batch-file <path>  Read messages from a JSON file (array of ExpoPushMessage).
  --message <json>     One message as a JSON string.
  --network <net>      Target network: testnet | mainnet (default: STELLAR_NETWORK).

Options for list:
  --limit <n>          Number of tickets to show (default: 20).
  --network <net>      Target network: testnet | mainnet (default: STELLAR_NETWORK).
`;

/** Remove the spaces and the quotes a shell may leave around a JSON argument. */
export function jsonTrim(s: string): string {
  return s.trim().replace(/^['"]+|['"]+$/g, "");
}

/** Resolve `--network`, rejecting typos instead of silently using the default. */
export function cliNetwork(args: Record<string, string | number | boolean>): Network {
  if (args.network === undefined) return currentNetwork();
  const value = args.network === true ? null : parseNetwork(String(args.network));
  if (value === null) {
    const shown = args.network === true ? "(missing value)" : JSON.stringify(String(args.network));
    throw new Error(`--network must be "testnet" or "mainnet" (got ${shown}).`);
  }
  return value;
}

/** How many tickets `list` shows when `--limit` is not given. */
export const DEFAULT_LIST_LIMIT = 20;

/**
 * Read `--limit` for `list`: a whole number of 1 or more.
 *
 * Missing means the default. Anything else is an error, not the default: with
 * `--limit unlimited` the text used to go to the database query as it was.
 */
export function listLimit(args: Record<string, string | number | boolean>): number {
  const value = args.limit;
  if (value === undefined) return DEFAULT_LIST_LIMIT;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
  const shown = value === true ? "(missing value)" : JSON.stringify(value);
  throw new Error(`--limit must be a whole number of 1 or more (got ${shown}).`);
}

/** A token is only ever printed as a hash prefix. */
function redactedToken(token: string): string {
  return `<hashed:${hashPushToken(token).slice(0, 8)}…>`;
}

async function cmdSend(args: Record<string, string | number | boolean>): Promise<void> {
  const dryRun = args["dry-run"] === true;
  const network = cliNetwork(args);

  let messages: ExpoPushMessage[];

  if (args["batch-file"]) {
    const raw = require("fs").readFileSync(String(args["batch-file"]), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      console.error("ERROR: --batch-file must contain a JSON array of messages.\n");
      process.exit(1);
    }
    messages = parsed as ExpoPushMessage[];
  } else if (args["message"]) {
    const parsed = JSON.parse(jsonTrim(String(args["message"])));
    messages = Array.isArray(parsed) ? (parsed as ExpoPushMessage[]) : [(parsed as ExpoPushMessage)];
  } else {
    console.error("ERROR: --message or --batch-file is required.\n");
    console.error(USAGE);
    process.exit(1);
  }

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (typeof m.to !== "string" || m.to.trim().length === 0) {
      console.error(`ERROR: message[${i}] is not a valid ExpoPushMessage (missing 'to').\n`);
      process.exit(1);
    }
  }

  if (dryRun) {
    const batches = chunkMessages(messages);
    console.log(
      `[push] dry-run: would send ${messages.length} message(s) on ${network} in ${batches.length} batch(es).`,
    );
    batches.forEach((batch, i) => {
      console.log(`[push] dry-run batch ${i + 1}: ${batch.length} message(s)`);
      batch.forEach((m) => {
        console.log(`  to=${redactedToken(m.to)} title=${m.title ? "(set)" : "(none)"}`);
      });
    });
    return;
  }

  const { sendBatch } = await import("./index");
  const { ExpoClient } = await import("./expoClient");
  const client = new ExpoClient();
  const results = await sendBatch(client, messages, network);
  console.log(`[push] sent ${results.filter((r) => r.ok).length}/${results.length} message(s).`);
  for (const r of results) {
    if (!r.ok) {
      console.log(`  FAIL ${r.index}: ${r.error}`);
    }
  }
}

export async function cmdList(args: Record<string, string | number | boolean>): Promise<void> {
  const limit = listLimit(args);
  const network = cliNetwork(args);
  const tickets = await prisma.pushTicket.findMany({
    where: { network },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      ticketId: true,
      tokenHash: true,
      status: true,
      details: true,
      createdAt: true,
      receiptAt: true,
      receipt: true,
    },
  });

  if (tickets.length === 0) {
    console.log("[push] no tickets stored.");
    return;
  }

  for (const t of tickets) {
    console.log(
      `[push] #${t.id} ${t.status} | ticketId=${t.ticketId ?? "(none)"} | to=<hashed:${t.tokenHash.slice(0, 8)}…> | ${t.createdAt.toISOString()}`,
    );
    if (t.details && typeof t.details === "object") {
      console.log(`  details=${JSON.stringify(t.details)}`);
    }
    if (t.ticketId) {
      console.log(
        `  receipt=${t.receipt ? JSON.stringify(t.receipt) : "(not polled yet)"} | receiptAt=${t.receiptAt ? t.receiptAt.toISOString() : "(none)"}`,
      );
    }
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  switch (cmd) {
    case "send":
      await cmdSend(args);
      break;
    case "list":
      await cmdList(args);
      break;
    default:
      console.error(`Unknown command: ${cmd ?? "(none)"}\n`);
      console.error(USAGE);
      process.exit(1);
  }
}

// Only run when invoked as a script. Tests import this module (and jest sets
// `require.main` to the test runner), so an unconditional `main()` would parse
// the wrong argv and call process.exit().
if (require.main === module) {
  main().catch((err) => {
    console.error("[push/cli] fatal:", err);
    process.exit(1);
  });
}

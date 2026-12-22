/**
 * Deciding whether a refused `prisma db push` is safe to consent to.
 *
 * Separate from index.ts because that module runs `main()` on import — these
 * have to be testable without booting the server.
 */
import { execSync } from "child_process";
import * as path from "path";

/**
 * How long `prisma db push` may run before it is killed.
 *
 * Without a bound, a database that accepts the connection and then stalls
 * (a lock held by another session, a pooler that stops answering) hangs
 * start-up forever: no port, no log line after `schema.converge.start`, and
 * none of the unreachable-database retry in index.ts, because the call never
 * returns. Two minutes is far longer than a healthy push and short enough
 * that the bounded retry still finishes in deploy-visible time.
 */
export const PUSH_SCHEMA_TIMEOUT_MS = 120_000;

export type PushSchemaResult =
  | { ok: true }
  | { ok: false; output: string; timedOut: boolean };

/**
 * Remove database URLs from Prisma's output before it reaches stdout.
 *
 * A connection error can echo the connection string, credentials included,
 * and a leaked connection string is a leaked database. Both the configured
 * URLs themselves and anything shaped like one are replaced; the rest of the
 * output (warnings, Prisma error codes) is left intact for the checks below.
 */
export function redactDatabaseUrls(output: string): string {
  let redacted = output;
  for (const url of [process.env.DATABASE_URL, process.env.DIRECT_DATABASE_URL]) {
    if (url) redacted = redacted.split(url).join("[REDACTED]");
  }
  return redacted.replace(
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s"'`]+/gi,
    "[REDACTED]",
  );
}

/**
 * Run `prisma db push`, keeping the output so the warnings can be read.
 *
 * `stdio: "inherit"` sends them to the console and nowhere else, which is why
 * the earlier version could only treat every refusal identically.
 *
 * The local Prisma binary is called directly: through `npx`, a CLI missing
 * from the image would be downloaded at start-up. The path is resolved from
 * this file (src/ in dev and tests, dist/ once built — both one level below
 * the package root) rather than the working directory.
 *
 * A timeout is reported as its own result (`timedOut`) so the caller can log
 * it as a timeout and retry it like an unreachable database. `SIGKILL` is
 * deliberate: a stalled child that ignores `SIGTERM` would keep `execSync`
 * blocked past the timeout, which is the hang this exists to end.
 */
export function pushSchema(extraArgs = ""): PushSchemaResult {
  const prismaBin = path.join(__dirname, "..", "node_modules", ".bin", "prisma");
  const command = `"${prismaBin}" db push${extraArgs ? ` ${extraArgs}` : ""}`;
  try {
    const out = execSync(command, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PUSH_SCHEMA_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    process.stdout.write(redactDatabaseUrls(out));
    return { ok: true };
  } catch (err) {
    const e = err as {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      code?: string;
    };
    const output = redactDatabaseUrls(`${e.stdout ?? ""}${e.stderr ?? ""}`);
    process.stdout.write(output);
    return { ok: false, output, timedOut: e.code === "ETIMEDOUT" };
  }
}

/**
 * True when a failed push is worth retrying: the database could not be
 * reached, or the push timed out waiting on it. A refused destructive change
 * is neither — retrying it would loop on a change that never applies itself.
 */
export function isRetryablePushFailure(result: PushSchemaResult): boolean {
  return !result.ok && (result.timedOut || isDatabaseUnreachable(result.output));
}

/**
 * True when every data-loss warning Prisma raised is an added unique
 * constraint, and there is at least one.
 *
 * Strict on purpose: an empty warning list returns false, so a failure with no
 * warnings at all — a connection error, a syntax error — is never mistaken for
 * something worth consenting to. The bullets look like:
 *
 *   • A unique constraint covering the columns `[network,publicId]` on the
 *     table `OfframpOrder` will be added. If there are existing duplicate
 *     values, this will fail.
 */
export function onlyAddsUniqueConstraints(output: string): boolean {
  const warnings = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("•"));

  if (warnings.length === 0) return false;
  return warnings.every((line) => /unique constraint .* will be added/i.test(line));
}

/**
 * True when `prisma db push` failed because it could not reach the database,
 * as opposed to reaching it and being refused.
 *
 * The two used to be indistinguishable to the caller, and both were logged as
 * `refused_destructive`. They need opposite responses. A refusal is permanent
 * until someone changes the schema, so exiting is right. An unreachable
 * database is usually temporary, and exiting is what turned one into a trap on
 * 2026-11-10: the running instance was starving the database, so every deploy
 * carrying the fix failed its first connection, exited, and left the starving
 * instance in place.
 *
 *   P1001  Can't reach database server
 *   P1002  The database server was reached but timed out
 *   P1008  Operations timed out
 *   P1017  Server has closed the connection
 */
export function isDatabaseUnreachable(output: string): boolean {
  return /\bP10(01|02|08|17)\b/.test(output) || /can't reach database server/i.test(output);
}

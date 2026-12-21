/**
 * The boot-time schema guard.
 *
 * It decides whether a refused `prisma db push` is safe to consent to. Getting
 * that wrong in either direction is expensive: too strict and the service sits
 * in a crash loop over a harmless index (which happened); too loose and a
 * column of offramp orders — records of real naira paid to real bank accounts —
 * disappears during a routine deploy.
 */
import { execSync } from "child_process";
import {
  isDatabaseUnreachable,
  isRetryablePushFailure,
  onlyAddsUniqueConstraints,
  pushSchema,
  PUSH_SCHEMA_TIMEOUT_MS,
} from "../schemaGuard";

jest.mock("child_process", () => ({ execSync: jest.fn() }));

const mockExecSync = execSync as jest.MockedFunction<typeof execSync>;

/** Verbatim from the Render deploy that put wraith in a crash loop. */
const ADDED_UNIQUE_CONSTRAINT = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.


Error: Use the --accept-data-loss flag to ignore the data loss warnings like prisma db push --accept-data-loss
`;

describe("onlyAddsUniqueConstraints", () => {
  it("consents to an added unique constraint", () => {
    // Nothing is dropped: the index either builds or fails on a duplicate.
    expect(onlyAddsUniqueConstraints(ADDED_UNIQUE_CONSTRAINT)).toBe(true);
  });

  it("consents when every warning is an added constraint", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.
  • A unique constraint covering the columns \`[network,orderId]\` on the table \`NgnOrder\` will be added. If there are existing duplicate values, this will fail.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(true);
  });

  // The reason the guard exists.
  it("refuses a dropped column", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • You are about to drop the column \`settledNGN\` on the \`OfframpOrder\` table, which still contains 412 non-null values.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(false);
  });

  // The dangerous case: one real drop hiding behind something harmless. All or
  // nothing is what makes this safe.
  it("refuses a drop even when an added constraint is alongside it", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.
  • You are about to drop the column \`depositTxHash\` on the \`OfframpOrder\` table, which still contains 97 non-null values.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(false);
  });

  it("refuses a narrowed column type", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • You are about to alter the column \`amountNGN\` on the \`OfframpOrder\` table, which contains 412 non-null values. The data in that column will be cast from \`Text\` to \`Decimal(10,2)\`.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(false);
  });

  // A failure with no warnings is not a data-loss refusal at all — it is a
  // connection error, a bad DATABASE_URL, a syntax error. Consenting to those
  // would retry with --accept-data-loss for no reason.
  it("refuses when there are no warnings to read", () => {
    expect(onlyAddsUniqueConstraints("")).toBe(false);
    expect(
      onlyAddsUniqueConstraints("Error: P1001: Can't reach database server at `db:5432`"),
    ).toBe(false);
  });
});

describe("isDatabaseUnreachable", () => {
  /** Verbatim from the Render deploy of 2026-11-10, host elided. */
  const UNREACHABLE = `
Prisma schema loaded from prisma/schema.prisma
Datasource "db": PostgreSQL database "postgres", schema "wraith" at "db.example.invalid:5432"

Error: P1001: Can't reach database server at \`db.example.invalid:5432\`

Please make sure your database server is running at \`db.example.invalid:5432\`.
`;

  it("recognises a database that could not be reached", () => {
    expect(isDatabaseUnreachable(UNREACHABLE)).toBe(true);
  });

  it("recognises the timeout and closed-connection codes", () => {
    expect(isDatabaseUnreachable("Error: P1002: The database server was reached but timed out")).toBe(true);
    expect(isDatabaseUnreachable("Error: P1008: Operations timed out")).toBe(true);
    expect(isDatabaseUnreachable("Error: P1017: Server has closed the connection")).toBe(true);
  });

  it("does not mistake a refused schema change for an unreachable database", () => {
    // Retrying this would loop on a change that will never apply by itself.
    expect(isDatabaseUnreachable(ADDED_UNIQUE_CONSTRAINT)).toBe(false);
    expect(isDatabaseUnreachable("")).toBe(false);
  });

  it("is never something onlyAddsUniqueConstraints consents to", () => {
    expect(onlyAddsUniqueConstraints(UNREACHABLE)).toBe(false);
  });
});

describe("pushSchema", () => {
  let written: string[];
  let stdoutSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    written = [];
    stdoutSpy = jest
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string) => {
        written.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  it("calls the local Prisma binary with a bounded timeout, never npx", () => {
    mockExecSync.mockReturnValue("Your database is now in sync.\n" as never);

    expect(pushSchema()).toEqual({ ok: true });

    const [command, options] = mockExecSync.mock.calls[0];
    expect(command).toContain("node_modules/.bin/prisma");
    expect(command).toContain("db push");
    expect(command).not.toContain("npx");
    expect(options).toMatchObject({
      timeout: PUSH_SCHEMA_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    expect(PUSH_SCHEMA_TIMEOUT_MS).toBe(120_000);
  });

  it("passes extra args through, still bounded", () => {
    mockExecSync.mockReturnValue("" as never);

    pushSchema("--accept-data-loss");

    const [command, options] = mockExecSync.mock.calls[0];
    expect(command).toContain("db push --accept-data-loss");
    expect(options).toMatchObject({ timeout: PUSH_SCHEMA_TIMEOUT_MS });
  });

  // The hang this issue is about: the database accepts the connection and
  // then stalls, so the child never ends on its own. execSync kills it at
  // the timeout and throws ETIMEDOUT; that must come back as its own result,
  // retryable like an unreachable database, not as a refused change.
  it("reports a timeout as its own retryable result", () => {
    const err = Object.assign(new Error("spawnSync ETIMEDOUT"), {
      code: "ETIMEDOUT",
      signal: "SIGKILL",
      stdout: "Prisma schema loaded from prisma/schema.prisma\n",
      stderr: "",
    });
    mockExecSync.mockImplementation(() => {
      throw err;
    });

    const result = pushSchema();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.timedOut).toBe(true);
    expect(isRetryablePushFailure(result)).toBe(true);
  });

  it("does not call an ordinary failure a timeout", () => {
    const err = Object.assign(new Error("Command failed"), {
      code: undefined,
      status: 1,
      stdout: ADDED_UNIQUE_CONSTRAINT,
      stderr: "",
    });
    mockExecSync.mockImplementation(() => {
      throw err;
    });

    const result = pushSchema();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.timedOut).toBe(false);
      // Refused destructive changes behave exactly as before: the warnings
      // survive for onlyAddsUniqueConstraints to read, and the failure is
      // not retried.
      expect(onlyAddsUniqueConstraints(result.output)).toBe(true);
    }
    expect(isRetryablePushFailure(result)).toBe(false);
  });

  it("retries an unreachable database but not a success", () => {
    expect(
      isRetryablePushFailure({
        ok: false,
        timedOut: false,
        output: "Error: P1001: Can't reach database server",
      }),
    ).toBe(true);
    expect(isRetryablePushFailure({ ok: true })).toBe(false);
  });

  // A connection error from Prisma can echo the database URL, credentials
  // included. None of it may reach stdout — on the failure path or the
  // success path — and the returned output is scrubbed too.
  it("never lets a database URL reach stdout", () => {
    const url = "postgresql://wraith:fake-password@db.example.invalid:5432/postgres?schema=wraith";
    const err = Object.assign(new Error("Command failed"), {
      status: 1,
      stdout: `Error: P1001: Can't reach database server\nDatasource URL: ${url}\n`,
      stderr: `also in stderr: ${url}\n`,
    });
    mockExecSync.mockImplementation(() => {
      throw err;
    });

    const result = pushSchema();

    expect(written.join("")).not.toContain(url);
    expect(written.join("")).not.toContain("fake-password");
    expect(written.join("")).toContain("[REDACTED]");
    // The Prisma error code survives redaction, so the unreachable check and
    // the bounded retry still work on the scrubbed output.
    if (!result.ok) {
      expect(result.output).not.toContain("fake-password");
      expect(isDatabaseUnreachable(result.output)).toBe(true);
    }
  });

  it("redacts the configured DATABASE_URL even without a recognisable scheme", () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "wraith://fake-user:fake-password@db.example.invalid/postgres";
    try {
      mockExecSync.mockReturnValue(
        `connected via ${process.env.DATABASE_URL}\n` as never,
      );

      expect(pushSchema()).toEqual({ ok: true });
      expect(written.join("")).not.toContain("fake-password");
      expect(written.join("")).toContain("[REDACTED]");
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});

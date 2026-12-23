/**
 * The numbers the Discord roles bot reads from the environment (#603).
 *
 * They were read with `Number.parseInt`, which stops at the first character
 * that is not a digit: `DISCORD_RECHECK_TICK_MS=15m` became 15, and the recheck
 * job then ran every 15 milliseconds with nothing in the log.
 */

type Config = typeof import("../../discord/config");

const TICK = "DISCORD_RECHECK_TICK_MS";
const TICK_DEFAULT = 15 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

const NUMBER_VARIABLES = [
  "DISCORD_RECHECK_TICK_MS",
  "DISCORD_RECHECK_INTERVAL_MS",
  "DISCORD_ABSENT_RECHECK_INTERVAL_MS",
  "DISCORD_ABSENT_CHECKS_BEFORE_BACKOFF",
  "DISCORD_MAX_FAILURE_BACKOFF_MS",
  "DISCORD_ACTIVE_MIN_TX",
  "DISCORD_POWER_MIN_TX",
  "DISCORD_CONTRIBUTOR_MIN_PRS",
  "DISCORD_CORE_MIN_PRS",
  "DISCORD_TOP_MIN_PRS",
  "DISCORD_EARLY_BEFORE",
];

let saved: Record<string, string | undefined>;
let warn: jest.SpyInstance;

/** A fresh copy of the module, so "warned once" starts from nothing in each test. */
function load(): Config {
  let config!: Config;
  jest.isolateModules(() => {
    config = require("../../discord/config") as Config;
  });
  return config;
}

const warnings = (): string[] => warn.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  saved = {};
  for (const name of NUMBER_VARIABLES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  for (const name of NUMBER_VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("a number setting", () => {
  it("uses the default when the variable is unset, with no warning", () => {
    expect(load().recheckTickMs()).toBe(TICK_DEFAULT);
    expect(warnings()).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   "],
  ])("uses the default when the variable is %s, with no warning", (_name, value) => {
    // docker-compose.yml passes these variables through as empty strings.
    process.env[TICK] = value;

    expect(load().recheckTickMs()).toBe(TICK_DEFAULT);
    expect(warnings()).toEqual([]);
  });

  it.each([
    ["60000", 60000],
    ["1", 1],
    [" 5000 ", 5000],
  ])("reads the valid number %j", (value, expected) => {
    process.env[TICK] = value;

    expect(load().recheckTickMs()).toBe(expected);
    expect(warnings()).toEqual([]);
  });

  it.each(["15m", "0", "-5", "1.5", "24h", "10k", "1e3", "abc"])(
    "refuses %j: the default, and a warning that names the variable",
    (value) => {
      process.env[TICK] = value;

      expect(load().recheckTickMs()).toBe(TICK_DEFAULT);

      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(TICK);
      expect(warnings()[0]).toContain(JSON.stringify(value));
      expect(warnings()[0]).toContain(`using default ${TICK_DEFAULT}`);
    },
  );

  it("warns exactly once for 15m, even after two calls", () => {
    process.env[TICK] = "15m";
    const config = load();

    expect(config.recheckTickMs()).toBe(TICK_DEFAULT);
    expect(config.recheckTickMs()).toBe(TICK_DEFAULT);
    expect(config.recheckTickMs()).toBe(TICK_DEFAULT);

    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(TICK);
  });

  it("warns once for each variable, not once for all of them", () => {
    process.env[TICK] = "15m";
    process.env.DISCORD_RECHECK_INTERVAL_MS = "24h";
    const config = load();

    for (let i = 0; i < 2; i++) {
      expect(config.recheckTickMs()).toBe(TICK_DEFAULT);
      expect(config.recheckIntervalMs()).toBe(DAY);
    }

    expect(warnings()).toHaveLength(2);
    expect(warnings().filter((w) => w.includes(TICK))).toHaveLength(1);
    expect(warnings().filter((w) => w.includes("DISCORD_RECHECK_INTERVAL_MS"))).toHaveLength(1);
  });

  it("reads a corrected value after a bad one", () => {
    process.env[TICK] = "15m";
    const config = load();
    expect(config.recheckTickMs()).toBe(TICK_DEFAULT);

    process.env[TICK] = "900000";

    expect(config.recheckTickMs()).toBe(900000);
    expect(warnings()).toHaveLength(1);
  });
});

describe("the defaults", () => {
  it("are unchanged", () => {
    const config = load();

    expect(config.recheckTickMs()).toBe(15 * 60 * 1000);
    expect(config.recheckIntervalMs()).toBe(DAY);
    expect(config.absentRecheckIntervalMs()).toBe(7 * DAY);
    expect(config.absentChecksBeforeBackoff()).toBe(3);
    expect(config.maxFailureBackoffMs()).toBe(DAY);
    expect(config.thresholds()).toEqual({
      active: 3,
      power: 20,
      contributor: 1,
      coreContributor: 5,
      topContributor: 15,
      earlyBefore: null,
    });
    expect(warnings()).toEqual([]);
  });

  it.each([
    ["recheckIntervalMs", "DISCORD_RECHECK_INTERVAL_MS", DAY],
    ["absentRecheckIntervalMs", "DISCORD_ABSENT_RECHECK_INTERVAL_MS", 7 * DAY],
    ["absentChecksBeforeBackoff", "DISCORD_ABSENT_CHECKS_BEFORE_BACKOFF", 3],
    ["maxFailureBackoffMs", "DISCORD_MAX_FAILURE_BACKOFF_MS", DAY],
  ] as const)("%s reads %s strictly", (fn, name, fallback) => {
    process.env[name] = "42";
    expect(load()[fn]()).toBe(42);
    expect(warnings()).toEqual([]);

    process.env[name] = "7d";
    expect(load()[fn]()).toBe(fallback);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(name);
  });
});

describe("thresholds", () => {
  it("reads a good value and refuses a bad one, in the same call", () => {
    process.env.DISCORD_ACTIVE_MIN_TX = "7";
    process.env.DISCORD_POWER_MIN_TX = "20x";
    const config = load();

    const first = config.thresholds();
    const second = config.thresholds();

    expect(first.active).toBe(7);
    expect(first.power).toBe(20); // the default
    expect(first.contributor).toBe(1);
    expect(first.coreContributor).toBe(5);
    expect(first.topContributor).toBe(15);
    expect(second).toEqual(first);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("DISCORD_POWER_MIN_TX");
    expect(warnings()[0]).not.toContain("DISCORD_ACTIVE_MIN_TX");
  });

  it("still reads the early-user date", () => {
    process.env.DISCORD_EARLY_BEFORE = "2026-01-01T00:00:00Z";
    expect(load().thresholds().earlyBefore).toEqual(new Date("2026-01-01T00:00:00Z"));

    process.env.DISCORD_EARLY_BEFORE = "not a date";
    expect(load().thresholds().earlyBefore).toBeNull();
  });
});

describe("isDiscordConfigured", () => {
  it("is gone: nothing called it", () => {
    expect(load()).not.toHaveProperty("isDiscordConfigured");
  });
});

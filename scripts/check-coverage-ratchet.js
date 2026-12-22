#!/usr/bin/env node
/**
 * Coverage ratchet for the paths that carry money, webhooks, and jobs.
 *
 * Jest's per-path `coverageThreshold` entries in package.json are integer
 * floors. This script is the finer lock on top of them: it compares the
 * exact percentages from `coverage/coverage-summary.json` (the
 * `json-summary` reporter) against the committed baseline in
 * `scripts/coverage-baseline.json` and fails if any protected path has
 * dropped on any metric, however small the drop.
 *
 * The baseline only ever moves up. `--update` rewrites it with
 * `max(baseline, current)` per metric, so it structurally cannot lower a
 * number; if current coverage is below the baseline it still exits
 * non-zero and leaves the higher baseline in place. Lowering protection
 * therefore requires a deliberate, reviewable edit to the baseline file
 * (and to the jest thresholds), never a side effect of running a command.
 *
 * Only the listed paths are checked. Coverage elsewhere is governed by
 * the global jest threshold alone, so an unrelated change does not go red
 * because of this ratchet.
 *
 * Usage:
 *   node scripts/check-coverage-ratchet.js [--summary <path>]
 *                                          [--baseline <path>] [--update]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const METRICS = ['lines', 'statements', 'functions', 'branches'];
// Percentages are recomputed from covered/total counts, so identical
// coverage reproduces the identical float. This epsilon only absorbs
// representation noise; a single uncovered line in any protected path
// moves its percentage by far more than this.
const EPSILON = 0.0001;

function parseArgs(argv) {
  const args = {
    summary: path.join(process.cwd(), 'coverage', 'coverage-summary.json'),
    baseline: path.join(__dirname, 'coverage-baseline.json'),
    update: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') {
      args.update = true;
    } else if (arg === '--summary' || arg === '--baseline') {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} requires a path argument`);
      args[arg.slice(2)] = path.resolve(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-coverage-ratchet.js ' +
          '[--summary <path>] [--baseline <path>] [--update]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function readJson(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(
      `${label} not found at ${file}. ` +
        (label === 'coverage summary'
          ? 'Run `npm run test:coverage` first (it emits the json-summary reporter).'
          : 'The committed baseline is required; restore scripts/coverage-baseline.json.'),
    );
  }
  return JSON.parse(raw);
}

/** Aggregate covered/total counts for one baseline path. A key ending in
 *  `/` is a directory prefix; anything else is an exact file. */
function aggregate(summary, baselinePath) {
  const totals = {};
  for (const metric of METRICS) totals[metric] = { total: 0, covered: 0 };
  let matched = 0;
  for (const [file, entry] of Object.entries(summary)) {
    if (file === 'total') continue;
    const relative = path.relative(process.cwd(), file).split(path.sep).join('/');
    const hit = baselinePath.endsWith('/')
      ? relative.startsWith(baselinePath)
      : relative === baselinePath;
    if (!hit) continue;
    matched += 1;
    for (const metric of METRICS) {
      totals[metric].total += entry[metric].total;
      totals[metric].covered += entry[metric].covered;
    }
  }
  if (matched === 0) return null;
  const percentages = {};
  for (const metric of METRICS) {
    const { total, covered } = totals[metric];
    percentages[metric] = total === 0 ? 100 : (covered / total) * 100;
  }
  return percentages;
}

/** Floor to 4 decimal places so a freshly written baseline never sits
 *  above the coverage it was measured from. */
function floor4(value) {
  return Math.floor(value * 10000) / 10000;
}

function format(value) {
  return value.toFixed(2);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const summary = readJson(args.summary, 'coverage summary');
  const baseline = readJson(args.baseline, 'coverage baseline');
  if (!baseline.paths || typeof baseline.paths !== 'object') {
    throw new Error(`baseline at ${args.baseline} has no "paths" object`);
  }

  const failures = [];
  const improvements = [];
  const nextPaths = {};

  for (const [baselinePath, floor] of Object.entries(baseline.paths)) {
    const current = aggregate(summary, baselinePath);
    if (current === null) {
      // A renamed or deleted path must not silently drop its protection.
      failures.push(
        `${baselinePath}: no files in the coverage summary match this path. ` +
          'If it moved, update scripts/coverage-baseline.json and the jest ' +
          'coverageThreshold entries in package.json in the same change.',
      );
      nextPaths[baselinePath] = floor;
      continue;
    }
    nextPaths[baselinePath] = {};
    const cells = [];
    for (const metric of METRICS) {
      const baselineValue = floor[metric];
      if (typeof baselineValue !== 'number') {
        throw new Error(`baseline for ${baselinePath} is missing "${metric}"`);
      }
      if (current[metric] + EPSILON < baselineValue) {
        failures.push(
          `${baselinePath} ${metric}: ${format(current[metric])}% is below ` +
            `the baseline ${format(baselineValue)}%`,
        );
      } else if (current[metric] > baselineValue + 0.01) {
        improvements.push(
          `${baselinePath} ${metric}: ${format(baselineValue)}% -> ${format(current[metric])}%`,
        );
      }
      // Ratchet: the written baseline is the higher of the two, always.
      nextPaths[baselinePath][metric] = Math.max(baselineValue, floor4(current[metric]));
      cells.push(`${metric} ${format(current[metric])}% (floor ${format(baselineValue)}%)`);
    }
    console.log(`${baselinePath}\n  ${cells.join('  ')}`);
  }

  if (args.update) {
    const next = { ...baseline, paths: nextPaths };
    fs.writeFileSync(args.baseline, `${JSON.stringify(next, null, 2)}\n`);
    console.log(
      improvements.length > 0
        ? `\nBaseline raised:\n  ${improvements.join('\n  ')}`
        : '\nBaseline unchanged (no metric improved; it is never lowered).',
    );
  } else if (improvements.length > 0) {
    console.log(
      '\nCoverage improved above the baseline. Ratchet it up with ' +
        '`npm run coverage:ratchet:update` and commit the baseline:\n  ' +
        improvements.join('\n  '),
    );
  }

  if (failures.length > 0) {
    console.error(
      `\nCoverage ratchet failed — protected coverage decreased:\n  ${failures.join('\n  ')}\n` +
        'Add tests for the uncovered code instead of lowering the baseline: ' +
        'these paths carry money, webhooks, and jobs.',
    );
    process.exit(1);
  }
  console.log('\nCoverage ratchet passed: no protected path decreased.');
}

try {
  main();
} catch (error) {
  console.error(`coverage ratchet: ${error.message}`);
  process.exit(1);
}

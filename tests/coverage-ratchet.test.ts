import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The ratchet script is plain Node with no imports from src/, so it is
 * exercised the way CI runs it: as a child process against fixture
 * coverage summaries and baselines in a temp directory.
 */
const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-coverage-ratchet.js');

type Metric = { total: number; covered: number; skipped: number; pct: number };

function metric(covered: number, total: number): Metric {
  return { total, covered, skipped: 0, pct: total === 0 ? 100 : (covered / total) * 100 };
}

/** One protected file at 80% lines / 80% statements / 50% functions /
 *  50% branches, plus an unprotected file the ratchet must ignore. */
function summary(overrides: Partial<Record<string, Metric>> = {}) {
  const file = {
    lines: metric(8, 10),
    statements: metric(8, 10),
    functions: metric(1, 2),
    branches: metric(2, 4),
    ...overrides,
  };
  return {
    total: file,
    [path.join(process.cwd(), 'src', 'linq', 'client.ts')]: file,
    [path.join(process.cwd(), 'src', 'routes', 'assets', 'popular.ts')]: {
      lines: metric(0, 10),
      statements: metric(0, 10),
      functions: metric(0, 2),
      branches: metric(0, 4),
    },
  };
}

const BASELINE = {
  paths: {
    'src/linq/': { lines: 80, statements: 80, functions: 50, branches: 50 },
  },
};

describe('coverage ratchet script', () => {
  let dir: string;
  let summaryPath: string;
  let baselinePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-ratchet-'));
    summaryPath = path.join(dir, 'coverage-summary.json');
    baselinePath = path.join(dir, 'coverage-baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify(BASELINE));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(extraArgs: string[] = []) {
    return spawnSync(
      process.execPath,
      [SCRIPT, '--summary', summaryPath, '--baseline', baselinePath, ...extraArgs],
      { encoding: 'utf8' },
    );
  }

  function writeSummary(value: unknown) {
    fs.writeFileSync(summaryPath, JSON.stringify(value));
  }

  it('passes when protected coverage equals the baseline, ignoring unprotected paths', () => {
    writeSummary(summary());
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Coverage ratchet passed');
  });

  it('passes when protected coverage increases', () => {
    writeSummary(summary({ lines: metric(9, 10), branches: metric(3, 4) }));
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Ratchet it up');
  });

  it('fails when any protected metric decreases, naming the path and metric', () => {
    writeSummary(summary({ branches: metric(1, 4) }));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/linq/ branches: 25.00% is below the baseline 50.00%');
  });

  it('--update raises improved metrics and never lowers decreased ones', () => {
    writeSummary(summary({ lines: metric(10, 10), branches: metric(1, 4) }));
    const result = run(['--update']);
    // The decrease still fails the run...
    expect(result.status).toBe(1);
    // ...the improvement is written, and the decreased metric keeps its
    // higher baseline instead of being ratcheted down.
    const written = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    expect(written.paths['src/linq/'].lines).toBe(100);
    expect(written.paths['src/linq/'].branches).toBe(50);
  });

  it('fails when a baseline path matches no file in the summary', () => {
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({ paths: { 'src/renamed/': BASELINE.paths['src/linq/'] } }),
    );
    writeSummary(summary());
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/renamed/: no files in the coverage summary');
  });

  it('fails with guidance when the coverage summary is missing', () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Run `npm run test:coverage` first');
  });
});

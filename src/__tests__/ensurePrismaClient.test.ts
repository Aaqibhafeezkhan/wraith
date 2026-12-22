import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  checkPrismaClient,
  ensurePrismaClient,
} = require('../../scripts/ensure-prisma-client.js');

function createTempFixture(schemaContent: string, clientFiles?: Record<string, string>) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wraith-prisma-check-'));
  const schemaPath = path.join(rootDir, 'prisma', 'schema.prisma');
  const clientDir = path.join(rootDir, 'node_modules', '.prisma', 'client');

  fs.mkdirSync(path.dirname(schemaPath), { recursive: true });
  fs.writeFileSync(schemaPath, schemaContent, 'utf8');

  if (clientFiles) {
    fs.mkdirSync(clientDir, { recursive: true });
    for (const [name, content] of Object.entries(clientFiles)) {
      fs.writeFileSync(path.join(clientDir, name), content, 'utf8');
    }
  }

  return { rootDir, schemaPath, clientDir };
}

describe('ensure-prisma-client', () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports missing when the generated client directory does not exist', () => {
    const fixture = createTempFixture('model Foo { id Int @id }\n');
    createdDirs.push(fixture.rootDir);

    const status = checkPrismaClient(fixture);
    expect(status.upToDate).toBe(false);
    expect(status.reason).toBe('missing');
    expect(status.message).toMatch(/missing/i);
  });

  it('reports stale when prisma/schema.prisma differs from the generated client schema', () => {
    const fixture = createTempFixture('model Foo { id Int @id\n name String }\n', {
      'index.d.ts': 'export type PrismaClient = {};',
      'index.js': 'module.exports = {};',
      'schema.prisma': 'model Foo { id Int @id }\n',
    });
    createdDirs.push(fixture.rootDir);

    const status = checkPrismaClient(fixture);
    expect(status.upToDate).toBe(false);
    expect(status.reason).toBe('stale');
    expect(status.message).toMatch(/stale/i);
  });

  it('reports fresh when schema matches (ignoring CRLF vs LF differences)', () => {
    const fixture = createTempFixture('model Foo {\r\n  id Int @id\r\n}\r\n', {
      'index.d.ts': 'export type PrismaClient = {};',
      'index.js': 'module.exports = {};',
      'schema.prisma': 'model Foo {\n  id Int @id\n}\n',
    });
    createdDirs.push(fixture.rootDir);

    const status = checkPrismaClient(fixture);
    expect(status.upToDate).toBe(true);
    expect(status.reason).toBe('fresh');
  });

  it('skips running prisma generate on a warm run', () => {
    const schema = 'model Foo { id Int @id }\n';
    const fixture = createTempFixture(schema, {
      'index.d.ts': 'export type PrismaClient = {};',
      'index.js': 'module.exports = {};',
      'schema.prisma': schema,
    });
    createdDirs.push(fixture.rootDir);

    const runGenerate = jest.fn(() => 0);
    const result = ensurePrismaClient({ ...fixture, runGenerate });

    expect(result.upToDate).toBe(true);
    expect(result.generated).toBe(false);
    expect(runGenerate).not.toHaveBeenCalled();
  });

  it('runs prisma generate when client is missing or stale', () => {
    const fixture = createTempFixture('model Foo { id Int @id }\n');
    createdDirs.push(fixture.rootDir);

    const runGenerate = jest.fn(() => 0);
    const result = ensurePrismaClient({ ...fixture, runGenerate });

    expect(result.upToDate).toBe(true);
    expect(result.generated).toBe(true);
    expect(runGenerate).toHaveBeenCalledTimes(1);
    expect(runGenerate).toHaveBeenCalledWith(fixture.rootDir);
  });

  it('fails without regenerating in checkOnly mode when client is stale', () => {
    const fixture = createTempFixture('model Foo { id Int @id\n name String }\n', {
      'index.d.ts': 'export type PrismaClient = {};',
      'index.js': 'module.exports = {};',
      'schema.prisma': 'model Foo { id Int @id }\n',
    });
    createdDirs.push(fixture.rootDir);

    const runGenerate = jest.fn(() => 0);
    const result = ensurePrismaClient({ ...fixture, checkOnly: true, runGenerate });

    expect(result.upToDate).toBe(false);
    expect(result.reason).toBe('stale');
    expect(result.generated).toBe(false);
    expect(runGenerate).not.toHaveBeenCalled();
  });
});

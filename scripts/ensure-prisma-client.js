#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REQUIRED_CLIENT_FILES = ['index.d.ts', 'index.js', 'schema.prisma'];

function hashNormalized(content) {
  const normalized = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/[ \t]+/g, ' '))
    .filter((line) => line.length > 0)
    .join('\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function resolvePaths(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const schemaPath = options.schemaPath || path.join(rootDir, 'prisma', 'schema.prisma');
  const clientDir = options.clientDir || path.join(rootDir, 'node_modules', '.prisma', 'client');
  return { rootDir, schemaPath, clientDir };
}

/**
 * Checks whether the generated Prisma client exists and matches prisma/schema.prisma.
 */
function checkPrismaClient(options = {}) {
  const { schemaPath, clientDir } = resolvePaths(options);

  if (!fs.existsSync(schemaPath)) {
    return {
      upToDate: false,
      reason: 'schema_missing',
      message: `Prisma schema not found at ${schemaPath}.`,
    };
  }

  for (const file of REQUIRED_CLIENT_FILES) {
    if (!fs.existsSync(path.join(clientDir, file))) {
      return {
        upToDate: false,
        reason: 'missing',
        message:
          'Prisma client is missing or incomplete. Run `npx prisma generate` (or `npm run db:generate`) to generate it.',
      };
    }
  }

  const committedSchema = fs.readFileSync(schemaPath, 'utf8');
  const generatedSchema = fs.readFileSync(path.join(clientDir, 'schema.prisma'), 'utf8');

  if (hashNormalized(committedSchema) !== hashNormalized(generatedSchema)) {
    return {
      upToDate: false,
      reason: 'stale',
      message:
        'Prisma client is stale (out of sync with prisma/schema.prisma). Run `npx prisma generate` (or `npm run db:generate`) to regenerate it.',
    };
  }

  return {
    upToDate: true,
    reason: 'fresh',
    message: 'Prisma client is up to date.',
  };
}

function defaultRunGenerate(rootDir) {
  let prismaCli;
  try {
    prismaCli = require.resolve('prisma/build/index.js', { paths: [rootDir] });
  } catch {
    prismaCli = null;
  }

  const result = prismaCli
    ? spawnSync(process.execPath, [prismaCli, 'generate'], {
        cwd: rootDir,
        stdio: 'inherit',
      })
    : spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--no-install', 'prisma', 'generate'], {
        cwd: rootDir,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });

  if (result.error) {
    throw result.error;
  }

  return result.status ?? 1;
}

/**
 * Ensures the generated Prisma client is present and up to date.
 * In checkOnly mode, reports staleness without regenerating.
 */
function ensurePrismaClient(options = {}) {
  const { rootDir, schemaPath, clientDir } = resolvePaths(options);
  const checkOnly = Boolean(options.checkOnly);
  const runGenerate = options.runGenerate || defaultRunGenerate;

  const status = checkPrismaClient({ rootDir, schemaPath, clientDir });
  if (status.upToDate) {
    return { ...status, generated: false };
  }

  if (checkOnly) {
    return { ...status, generated: false };
  }

  const exitCode = runGenerate(rootDir);
  if (exitCode !== 0) {
    return {
      upToDate: false,
      reason: 'generate_failed',
      generated: false,
      exitCode,
      message: `prisma generate failed with exit code ${exitCode}.`,
    };
  }

  return {
    upToDate: true,
    reason: 'generated',
    generated: true,
    message: 'Prisma client generated.',
  };
}

function main(argv = process.argv.slice(2)) {
  const checkOnly = argv.includes('--check');
  const result = ensurePrismaClient({ checkOnly });

  if (!result.upToDate) {
    process.stderr.write(`${result.message}\n`);
    process.exit(result.exitCode || 1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  REQUIRED_CLIENT_FILES,
  hashNormalized,
  checkPrismaClient,
  ensurePrismaClient,
  main,
};

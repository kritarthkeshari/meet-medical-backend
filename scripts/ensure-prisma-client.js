#!/usr/bin/env node
/**
 * Regenerates the Prisma client, but only when it is actually out of date.
 *
 * Two problems this solves:
 *
 *  1. The generated client lives in node_modules and is not committed, so a
 *     server that pulls a schema change still has the old client and `tsc`
 *     fails on fields that genuinely exist. Running generate as part of the
 *     build fixes that.
 *
 *  2. On Windows, `prisma generate` cannot replace query_engine-windows.dll
 *     while a node process (the dev server, Prisma Studio) holds it open, so an
 *     unconditional generate breaks `npm run build` whenever `npm run dev` is
 *     running.
 *
 * So: hash the schema, compare against a stamp written after the last good
 * generate, and skip when nothing changed. When the schema HAS changed and
 * generate fails, exit non-zero — continuing would compile against a stale
 * client and reintroduce problem 1.
 */

const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const schemaPath = path.join(root, 'prisma', 'schema.prisma');
const clientDir = path.join(root, 'node_modules', '.prisma', 'client');
const stampPath = path.join(clientDir, '.schema-hash');

function schemaHash() {
  return createHash('sha256').update(fs.readFileSync(schemaPath)).digest('hex');
}

function clientExists() {
  return fs.existsSync(path.join(clientDir, 'index.d.ts'));
}

function readStamp() {
  try {
    return fs.readFileSync(stampPath, 'utf8').trim();
  } catch {
    return null;
  }
}

function main() {
  if (!fs.existsSync(schemaPath)) {
    console.error('[prisma] schema.prisma not found at', schemaPath);
    process.exit(1);
  }

  const hash = schemaHash();
  const upToDate = clientExists() && readStamp() === hash;

  if (upToDate) {
    console.log('[prisma] Client matches schema — skipping generate.');
    return;
  }

  console.log('[prisma] Schema changed (or no client yet) — generating...');

  try {
    execFileSync('npx', ['prisma', 'generate'], {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  } catch (err) {
    const locked = /EPERM|EBUSY|resource busy|operation not permitted/i.test(
      String(err.stderr || err.message || '')
    );

    // The message is the point here: on Windows this is nearly always a running
    // dev server, and the fix is not obvious from Prisma's raw EPERM.
    console.error('\n[prisma] Failed to generate the client.');
    if (locked || process.platform === 'win32') {
      console.error(
        '[prisma] A running process is holding the query engine open.\n' +
          '[prisma] Stop `npm run dev` and Prisma Studio, then run the build again.'
      );
    }
    console.error(
      '[prisma] Not continuing: the schema changed, so building now would compile\n' +
        '[prisma] against a stale client and fail (or ship wrong types).\n'
    );
    process.exit(1);
  }

  try {
    fs.writeFileSync(stampPath, hash);
  } catch {
    // A missing stamp only costs a regenerate next time.
  }
}

main();

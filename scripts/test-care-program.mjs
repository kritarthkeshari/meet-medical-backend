// Isolated PostgreSQL only: never touches the .env database. Pushes the current
// schema to a throwaway embedded server, runs the care program suite, drops it.
import EmbeddedPostgres from '../node_modules/.provider-test-tools/node_modules/embedded-postgres/dist/index.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createServer } from 'node:net';

const root = process.cwd();
const database = `docnity_care_program_test_${process.pid}`;
const portProbe = createServer();
await new Promise((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve); });
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const toolRoot = path.resolve(root, 'node_modules/.provider-test-tools');
const startupLog = [];
const capture = message => { startupLog.push(String(message)); if (startupLog.length > 12) startupLog.shift(); };
const pg = new EmbeddedPostgres({ databaseDir: path.join(toolRoot, `care-program-pg-${process.pid}`), port,
  user: 'postgres', password: 'isolated-test-only', persistent: false, createPostgresUser: false,
  initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1'], onLog: capture, onError: capture });

const env = { ...process.env, NODE_ENV: 'test',
  DATABASE_URL: `postgresql://postgres:isolated-test-only@127.0.0.1:${port}/${database}?connection_limit=10`,
  CARE_PROGRAM_REAL_DB: '1', JWT_SECRET: 'isolated-care-program-secret', ENCRYPTION_KEY: 'a'.repeat(64),
  RAZORPAY_KEY_ID: 'rzp_test_isolated', RAZORPAY_KEY_SECRET: 'isolated-secret', RAZORPAY_WEBHOOK_SECRET: 'isolated-webhook',
  RAZORPAY_MODE: 'test', REDIS_URL: 'redis://127.0.0.1:1' };
const run = args => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  child.on('error', reject);
  child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Test command exited ${code}`)));
});

let started = false, failure;
try {
  await pg.initialise(); await pg.start(); started = true; await pg.createDatabase(database);
  // Prove the migration, not just the schema: start from the schema as it was
  // before this change, apply the migration twice (it must be idempotent), then
  // require zero drift between the migrated database and schema.prisma.
  const before = path.join(toolRoot, `care-program-before-${process.pid}.prisma`);
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  fs.writeFileSync(before, execFileSync('git', ['show', `${process.env.CARE_BASE_REF ?? 'HEAD'}:prisma/schema.prisma`], { cwd: root }));
  const migration = 'prisma/migrations/202611270001_care_program/migration.sql';
  try {
    await run(['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate', '--accept-data-loss', '--schema', before]);
    await run(['node_modules/prisma/build/index.js', 'db', 'execute', '--url', env.DATABASE_URL, '--file', migration]);
    await run(['node_modules/prisma/build/index.js', 'db', 'execute', '--url', env.DATABASE_URL, '--file', migration]);
    console.log('Migration applied twice without error.');
    // `Int? @default(autoincrement())` columns always report drift (a serial is
    // NOT NULL); that predates this change, so only care_* objects are judged.
    const drift = execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'diff', '--from-url', env.DATABASE_URL, '--to-schema-datamodel', 'prisma/schema.prisma', '--script'], { cwd: root, env, encoding: 'utf8' });
    const careDrift = drift.split(/\r?\n/).filter((l) => /care_|"Care[A-Z]/.test(l));
    if (careDrift.length) throw new Error(`Care program migration drifts from schema.prisma: ${careDrift.join(' | ')}`);
    console.log('No drift: every care_* table, index, key and enum matches schema.prisma.');
  } finally {
    fs.rmSync(before, { force: true });
  }
  await run(['node_modules/jest/bin/jest.js', '--config', 'jest.care-program.config.cjs', '--runInBand', ...process.argv.slice(2)]);
} catch (error) {
  console.error(error?.message ?? 'PostgreSQL test setup failed');
  if (!started) console.error(startupLog.join('\n'));
  failure = error;
} finally {
  if (started) { await pg.dropDatabase(database).catch(() => {}); await pg.stop(); }
}
process.exit(failure ? 1 : 0);

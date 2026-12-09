// Isolated PostgreSQL only: never touches the .env database. Builds the
// pre-feature schema, applies the instant-visit migrations exactly as it will
// run in production, then runs the end-to-end suite against it.
import EmbeddedPostgres from '../node_modules/.provider-test-tools/node_modules/embedded-postgres/dist/index.js';
import { execFileSync, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
const root = process.cwd();
const migrations = ['202611010001_instant_home_visit', '202611020001_instant_zone_location_pricing', '202611030001_service_bookings_patient_index', '202611030002_system_controls', '202611040001_booking_serial_numbers'];
const database = `docnity_instant_test_${process.pid}`;
const portProbe = createServer();
await new Promise((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve); });
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const toolRoot = path.resolve(root, 'node_modules/.provider-test-tools');
const startupLog = [];
const capture = message => { startupLog.push(String(message)); if (startupLog.length > 12) startupLog.shift(); };
const pg = new EmbeddedPostgres({ databaseDir: path.join(toolRoot, `instant-pg-${process.pid}-${randomUUID().slice(0, 8)}`), port,
  user: 'postgres', password: 'isolated-test-only', persistent: false, createPostgresUser: false,
  initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1'], onLog: capture, onError: capture });
const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: `postgresql://postgres:isolated-test-only@127.0.0.1:${port}/${database}`,
  INSTANT_VISIT_REAL_DB: '1', JWT_SECRET: 'isolated-instant-test-secret', ENCRYPTION_KEY: 'a'.repeat(64),
  RAZORPAY_KEY_ID: 'rzp_test_isolated', RAZORPAY_KEY_SECRET: 'isolated-secret', RAZORPAY_WEBHOOK_SECRET: 'isolated-webhook',
  BOOKING_AUTO_REFUNDS_ENABLED: 'false', RAZORPAY_MODE: 'test', REDIS_URL: 'redis://127.0.0.1:1' };
const run = args => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Test command exited ${code}`)));
});
let started = false, failure;
try {
  await pg.initialise(); await pg.start(); started = true; await pg.createDatabase(database);
  // The schema as it was before this feature, straight from git: the parent of
  // the commit that added the first migration, or HEAD if it is not committed.
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  const added = git(['log', '--diff-filter=A', '--format=%H', '--', `prisma/migrations/${migrations[0]}/migration.sql`]).trim().split(/\s+/).pop();
  const baseline = git(['show', `${added ? `${added}^` : 'HEAD'}:prisma/schema.prisma`]);
  const baselinePath = path.join(toolRoot, 'instant-baseline.prisma');
  await writeFile(baselinePath, baseline);
  await run(['node_modules/prisma/build/index.js', 'db', 'push', '--schema', baselinePath, '--skip-generate']);
  const connection = pg.getPgClient(database, '127.0.0.1'); await connection.connect();
  try { for (const m of migrations) await connection.query(await readFile(`prisma/migrations/${m}/migration.sql`, 'utf8')); }
  finally { await connection.end(); }
  // The migrated database must match the schema the code is generated from.
  await run(['node_modules/prisma/build/index.js', 'migrate', 'diff', '--from-url', env.DATABASE_URL,
    '--to-schema-datamodel', 'prisma/schema.prisma', '--exit-code']);
  await run(['node_modules/jest/bin/jest.js', '--config', 'jest.instant-visit.config.cjs', '--runInBand', ...process.argv.slice(2)]);
} catch (error) { console.error(error?.message ?? 'PostgreSQL test setup failed'); if (!started) console.error(startupLog.join('\n')); failure = error ?? new Error('PostgreSQL test setup failed'); }
finally { if (started) { await pg.dropDatabase(database).catch(() => {}); await pg.stop(); } }
process.exit(failure ? 1 : 0);

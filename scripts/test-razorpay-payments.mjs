// Isolated PostgreSQL only. Never runs against the .env database, and Razorpay is
// fully mocked, so no gateway call or refund can leave this machine.
import EmbeddedPostgres from '../node_modules/.provider-test-tools/node_modules/embedded-postgres/dist/index.js';
import { spawn, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

const root = process.cwd();
const database = `docnity_razorpay_test_${process.pid}`;
const portProbe = createServer();
await new Promise((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve); });
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const toolRoot = path.resolve(root, 'node_modules/.provider-test-tools');
const startupLog = [];
const capture = message => { startupLog.push(String(message)); if (startupLog.length > 12) startupLog.shift(); };
const pg = new EmbeddedPostgres({ databaseDir: path.join(toolRoot, `razorpay-pg-${process.pid}-${randomUUID().slice(0, 8)}`), port,
  user: 'postgres', password: 'isolated-test-only', persistent: false, createPostgresUser: false,
  initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1'], onLog: capture, onError: capture });
const url = `postgresql://postgres:isolated-test-only@127.0.0.1:${port}/${database}`;
const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: url,
  REFUNDS_REAL_DB: '1', REFUND_TEST_PORT: String(port), JWT_SECRET: 'isolated-razorpay-test-secret', ENCRYPTION_KEY: 'a'.repeat(64),
  RAZORPAY_KEY_ID: 'rzp_test_isolated', RAZORPAY_KEY_SECRET: 'isolated-secret', RAZORPAY_WEBHOOK_SECRET: 'isolated-webhook',
  BOOKING_AUTO_REFUNDS_ENABLED: 'false', RAZORPAY_MODE: 'test' };
const run = args => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Test command exited ${code}: ${args.slice(0, 3).join(' ')}`)));
});
const prismaCli = 'node_modules/prisma/build/index.js';
let started = false, failure;
try {
  await pg.initialise(); await pg.start(); started = true; await pg.createDatabase(database);
  // Everything except the tables under test comes from the schema; those come from
  // their real migrations, so the migration SQL itself is what gets exercised.
  const baseline = (await readFile('prisma/schema.prisma', 'utf8')).replace(/\r\n/g, '\n')
    .replace(/\nmodel BookingRefund \{[\s\S]*?\n\}\n/, '\n')
    .replace(/\nmodel RazorpayPayment \{[\s\S]*?\n\}\n/, '\n')
    .replace(/\nmodel RazorpayRefund \{[\s\S]*?\n\}\n/, '\n')
    .replace(/\nmodel RazorpayPaymentAction \{[\s\S]*?\n\}\n/, '\n');
  const baselinePath = path.join(toolRoot, `razorpay-baseline-${process.pid}.prisma`);
  await writeFile(baselinePath, baseline);
  await run([prismaCli, 'db', 'push', '--schema', baselinePath, '--skip-generate']);
  const connection = pg.getPgClient(database, '127.0.0.1'); await connection.connect();
  try {
    await connection.query(await readFile('prisma/migrations/202610160003_booking_refunds/migration.sql', 'utf8'));
    await connection.query(await readFile('prisma/migrations/202611090001_razorpay_payment_ledger/migration.sql', 'utf8'));
  } finally { await connection.end(); }
  // Fails if the hand-written SQL and schema.prisma ever disagree.
  const diff = spawnSync(process.execPath, [prismaCli, 'migrate', 'diff', '--from-url', url, '--to-schema-datamodel', 'prisma/schema.prisma'], { cwd: root, env, encoding: 'utf8', windowsHide: true });
  if (diff.status !== 0 || /razorpay/i.test(diff.stdout)) throw new Error(`Ledger migration and schema disagree:
${diff.stdout}${diff.stderr}`);
  await run(['node_modules/jest/bin/jest.js', '--config', 'jest.razorpay-payments.config.cjs', '--runInBand']);
} catch (error) { console.error(error?.message ?? 'PostgreSQL test setup failed'); if (!started) console.error(startupLog.join('\n')); failure = error ?? new Error('PostgreSQL test setup failed'); }
finally { if (started) { await pg.dropDatabase(database).catch(() => {}); await pg.stop(); } }
process.exit(failure ? 1 : 0);

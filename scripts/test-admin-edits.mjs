// Isolated PostgreSQL only: never touches the .env database. Pushes the current
// schema to a throwaway embedded server, runs the admin edit round-trip suite, drops it.
import EmbeddedPostgres from '../node_modules/.provider-test-tools/node_modules/embedded-postgres/dist/index.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createServer } from 'node:net';

const root = process.cwd();
const database = `docnity_admin_edits_test_${process.pid}`;
const portProbe = createServer();
await new Promise((resolve, reject) => { portProbe.once('error', reject); portProbe.listen(0, '127.0.0.1', resolve); });
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const toolRoot = path.resolve(root, 'node_modules/.provider-test-tools');
const startupLog = [];
const capture = message => { startupLog.push(String(message)); if (startupLog.length > 12) startupLog.shift(); };
const pg = new EmbeddedPostgres({ databaseDir: path.join(toolRoot, `admin-edits-pg-${process.pid}`), port,
  user: 'postgres', password: 'isolated-test-only', persistent: false, createPostgresUser: false,
  initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1'], onLog: capture, onError: capture });

const env = { ...process.env, NODE_ENV: 'test',
  DATABASE_URL: `postgresql://postgres:isolated-test-only@127.0.0.1:${port}/${database}?connection_limit=10`,
  ADMIN_EDITS_REAL_DB: '1', JWT_SECRET: 'isolated-admin-edits-secret', ENCRYPTION_KEY: 'a'.repeat(64),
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
  await run(['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate', '--accept-data-loss']);
  await run(['node_modules/jest/bin/jest.js', '--config', 'jest.admin-edits.config.cjs', '--runInBand', ...process.argv.slice(2)]);
} catch (error) {
  console.error(error?.message ?? 'PostgreSQL test setup failed');
  if (!started) console.error(startupLog.join('\n'));
  failure = error;
} finally {
  if (started) { await pg.dropDatabase(database).catch(() => {}); await pg.stop(); }
}
process.exit(failure ? 1 : 0);

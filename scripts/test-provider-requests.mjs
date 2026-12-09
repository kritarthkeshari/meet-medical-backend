// Dedicated temporary PostgreSQL. Never uses .env or the general destructive test setup.
import EmbeddedPostgres from '../node_modules/.provider-test-tools/node_modules/embedded-postgres/dist/index.js';
import { PrismaClient } from '@prisma/client';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const database = `docnity_provider_requests_test_${process.pid}`;
const port = 54429;
const toolRoot = path.resolve(root, 'node_modules/.provider-test-tools');
const databaseDir = path.join(toolRoot, `pg-${process.pid}`);
const pg = new EmbeddedPostgres({ databaseDir, port, user: 'postgres', password: 'isolated-test-only', persistent: true,
  createPostgresUser: false, postgresFlags: ['-h', '127.0.0.1'], onLog: () => {}, onError: () => {} });
const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: `postgresql://postgres:isolated-test-only@127.0.0.1:${port}/${database}`, PROVIDER_REQUESTS_REAL_DB: '1' };
const run = (args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true, ...options });
  child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(`Test command exited ${code}`)));
});
let started = false;
let failure;
try {
  await pg.initialise(); await pg.start(); started = true; await pg.createDatabase(database);
  const baselinePath = path.join(toolRoot, 'baseline.prisma');
  const current = await readFile(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const baseline = current.replace(/\r\n/g, '\n')
    .replace(/\nmodel ProviderRequest \{[\s\S]*?\n\}\n/g, '\n')
    .replace(/\nenum ProviderRequest(?:Kind|Status) \{[\s\S]*?\n\}\n/g, '\n')
    .replace(/\nmodel AccountDeletion(?:Request|Event) \{[\s\S]*?\n\}\n/g, '\n')
    .replace(/\nenum AccountDeletionStatus \{[\s\S]*?\n\}\n/g, '\n')
    .replace(/^.*deletionRequests\s+AccountDeletionRequest\[\].*$/gm, '')
    .replace(/^.*providerRequests\s+ProviderRequest\[\].*$/gm, '');
  await writeFile(baselinePath, baseline);
  await run(['node_modules/prisma/build/index.js', 'db', 'push', '--schema', baselinePath, '--skip-generate']);
  const client = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
  await client.user.create({ data: { name: 'Legacy Applicant', phone: '+910000000001', role: 'STAFF', staffProfile: { create: {
    staffType: 'NURSE', verificationStatus: 'PENDING', documents: { create: { documentType: 'IDENTITY_PROOF', fileUrl: 'https://example.com/legacy.pdf' } },
  } } } });
  await client.$disconnect();
  const sql = await readFile(path.join(root, 'prisma/migrations/202610160001_provider_requests/migration.sql'), 'utf8');
  const connection = pg.getPgClient(database, '127.0.0.1'); await connection.connect();
  try { await connection.query(sql); await connection.query(await readFile(path.join(root, 'prisma/migrations/202610160002_account_deletion_requests/migration.sql'), 'utf8')); } finally { await connection.end(); }
  console.log('Isolated PostgreSQL ready; new migration and legacy backfill applied.');
  await run(['node_modules/jest/bin/jest.js', '--config', 'jest.provider-requests.config.cjs', '--runInBand']);
} catch (error) {
  console.error(error.message); failure = error;
} finally {
  if (started) { await pg.dropDatabase(database).catch(() => {}); await pg.stop(); }
}

// Keep a failing exit code even if the database helper changes process.exitCode during shutdown.
if (failure) process.exitCode = 1;

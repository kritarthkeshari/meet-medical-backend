// Apply this additive migration without replaying unrelated historical migrations.
require('dotenv').config({ quiet: true });
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const migration = '202610290001_booking_reminder_deliveries';
const expected = {
  id: ['text', 'NO'], leaseToken: ['text', 'NO'], leaseUntil: ['timestamp without time zone', 'NO'],
  nextAttemptAt: ['timestamp without time zone', 'NO'], attempts: ['integer', 'NO'],
  sentAt: ['timestamp without time zone', 'YES'], createdAt: ['timestamp without time zone', 'NO'],
};
const indexes = {
  booking_reminder_deliveries_createdAt_idx: ['createdAt'],
  attendance_sessions_date_isCompleted_idx: ['date', 'isCompleted'],
  attendance_sessions_bookingId_date_idx: ['bookingId', 'date'],
  attendance_sessions_nursingRequestId_date_idx: ['nursingRequestId', 'date'],
};
async function inspect(client, requireComplete = false) {
  const attendance = await client.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'attendance_sessions'`;
  for (const name of ['date', 'isCompleted', 'bookingId', 'nursingRequestId']) {
    if (!attendance.some(c => c.column_name === name)) throw Error(`Missing attendance prerequisite: ${name}`);
  }
  const columns = await client.$queryRaw`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'booking_reminder_deliveries' ORDER BY ordinal_position`;
  if (columns.length || requireComplete) {
    if (columns.length !== Object.keys(expected).length) throw Error('Reminder table has unexpected columns; no history will be resolved.');
    for (const [name, [type, nullable]] of Object.entries(expected)) {
      if (!columns.some(c => c.column_name === name && c.data_type === type && c.is_nullable === nullable)) throw Error(`Reminder column mismatch: ${name}`);
    }
    const pk = await client.$queryRaw`SELECT a.attname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) WHERE c.conrelid = 'public.booking_reminder_deliveries'::regclass AND c.contype = 'p'`;
    if (pk.length !== 1 || pk[0].attname !== 'id') throw Error('Reminder primary key mismatch.');
  }
  const actualIndexes = await client.$queryRaw`
    SELECT i.relname AS name, array_agg(a.attname::text ORDER BY k.ordinality) AS columns, x.indisvalid AS valid
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_namespace n ON n.oid = i.relnamespace
    JOIN LATERAL unnest(x.indkey) WITH ORDINALITY k(attnum, ordinality) ON true
    JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
    WHERE n.nspname = 'public' AND i.relname IN (
      'booking_reminder_deliveries_createdAt_idx', 'attendance_sessions_date_isCompleted_idx',
      'attendance_sessions_bookingId_date_idx', 'attendance_sessions_nursingRequestId_date_idx')
    GROUP BY i.relname, x.indisvalid`;
  for (const [name, names] of Object.entries(indexes)) {
    const found = actualIndexes.find(i => i.name === name);
    if (found && (!found.valid || JSON.stringify(found.columns) !== JSON.stringify(names))) throw Error(`Index mismatch: ${name}`);
    if (requireComplete && !found) throw Error(`Missing index: ${name}`);
  }
  return { reminderTableExists: columns.length > 0, verifiedIndexes: actualIndexes.map(i => i.name) };
}
async function main() {
  const history = await db.$queryRaw`SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" WHERE migration_name = ${migration}`;
  if (history.some(row => !row.finished_at && !row.rolled_back_at)) throw Error('This migration has an unresolved failure; inspect history before retrying.');
  const applied = history.some(row => row.finished_at && !row.rolled_back_at);
  const state = await inspect(db, applied);
  if (process.argv.includes('--check') || applied) {
    console.log(JSON.stringify({ migration, applied, ...state }));
    return;
  }
  const sql = readFileSync(join(__dirname, '..', 'prisma', 'migrations', migration, 'migration.sql'), 'utf8');
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:booking-reminders-migration'))::text`;
    await inspect(tx);
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement);
    await inspect(tx, true);
  }, { timeout: 60000 });
  console.log('Reminder table and four indexes verified; booking and attendance rows unchanged.');
  const result = spawnSync(process.execPath, [join(__dirname, '..', 'node_modules/prisma/build/index.js'), 'migrate', 'resolve', '--applied', migration], {
    cwd: join(__dirname, '..'), stdio: 'inherit', windowsHide: true,
  });
  if (result.status !== 0) throw Error('Schema is ready, but recording migration history failed. Rerun this helper after inspecting the error.');
  const verified = await inspect(db, true);
  const historyAfter = await db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = ${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (historyAfter.length !== 1) throw Error('Migration history verification failed.');
  console.log(JSON.stringify({ migration, applied: true, historyVerified: true, ...verified }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

// Apply ONLY the additive refund table migration. This environment has older
// migration-history drift, so a blanket migrate deploy is not appropriate.
require('dotenv').config();
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const migration = '202610160003_booking_refunds';
async function main() {
  const history = await db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = ${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (history.length) {
    await db.bookingRefund.count();
    console.log('Refund migration already applied; table query passed.');
    return;
  }
  const sql = readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8');
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:booking-refunds-migration'))`;
    const [state] = await tx.$queryRaw`SELECT to_regclass('public.booking_refunds')::text AS refunds`;
    if (state.refunds) throw Error('Refund table already exists without resolved migration history. Inspect schema before resolving; no changes made.');
    for (const statement of sql.split(';').map(s => s.trim()).filter(s => s && !['BEGIN', 'COMMIT'].includes(s))) {
      await tx.$executeRawUnsafe(statement);
    }
  }, { timeout: 60000 });
  console.log('Refund table created atomically; no bookings or payments modified.');
  const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'resolve', '--applied', migration], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error('Table exists; migration history needs manual verification and resolve.');
  console.log(JSON.stringify({ refundRows: await db.bookingRefund.count(), migration }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

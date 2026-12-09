// Apply ONLY the additive Razorpay ledger tables. This environment has older
// migration-history drift, so a blanket migrate deploy is not appropriate.
require('dotenv').config();
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const migration = '202611090001_razorpay_payment_ledger';
const tables = ['razorpay_payments', 'razorpay_refunds', 'razorpay_payment_actions'];
async function main() {
  const history = await db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = ${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (history.length) {
    await db.razorpayPayment.count();
    console.log('Razorpay ledger migration already applied; table query passed.');
    return;
  }
  const sql = readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8').replace(/^--.*$/gm, '');
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:razorpay-ledger-migration'))`;
    for (const table of tables) {
      const [state] = await tx.$queryRawUnsafe(`SELECT to_regclass('public.${table}')::text AS found`);
      if (state.found) throw Error(`${table} already exists without resolved migration history. Inspect schema before resolving; no changes made.`);
    }
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) {
      await tx.$executeRawUnsafe(statement);
    }
  }, { timeout: 60000 });
  console.log('Ledger tables created atomically; no bookings or payments modified.');
  const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'resolve', '--applied', migration], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error('Tables exist; migration history needs manual verification and resolve.');
  console.log(JSON.stringify({ migration, payments: await db.razorpayPayment.count() }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

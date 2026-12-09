// Apply ONLY the serial booking number migration. This environment has older
// migration-history drift, so a blanket migrate deploy is not appropriate.
require('dotenv').config();
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const name = '202611040001_booking_serial_numbers';
const tables = ['service_bookings', 'doctor_bookings', 'nursing_requests', 'lab_test_bookings', 'pharmacy_orders', 'ambulance_bookings'];

const countRows = async (tx, table) =>
  (await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}"`))[0].n;

async function main() {
  const history = await db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = ${name} AND finished_at IS NOT NULL`;
  if (history.length) { console.log(`${name}: already applied.`); return; }

  const sql = readFileSync(`prisma/migrations/${name}/migration.sql`, 'utf8');
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:booking-number-migration'))`;
    const before = {};
    for (const table of tables) before[table] = await countRows(tx, table);

    // Comments go first: a ';' inside one must not split a statement.
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) {
      await tx.$executeRawUnsafe(statement);
    }

    // Anything unexpected throws here, which undoes the whole migration.
    for (const table of tables) {
      const after = await countRows(tx, table);
      const numbered = (await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}" WHERE "bookingNumber" IS NOT NULL`))[0].n;
      if (after !== before[table]) throw Error(`${table}: row count changed from ${before[table]} to ${after}.`);
      if (numbered !== 0) throw Error(`${table}: ${numbered} existing bookings were given a number.`);
      console.log(`  ${table}: ${after} existing rows, none renumbered.`);
    }
  }, { timeout: 60000 });
  console.log(`${name}: applied atomically; no existing bookings modified.`);

  const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'resolve', '--applied', name], { stdio: 'inherit' });
  if (result.status !== 0) throw Error(`${name}: applied but migration history needs manual verification and resolve.`);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

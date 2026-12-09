// Apply ONLY the additive instant-home-visit migrations, in order. This
// environment has older migration-history drift, so a blanket migrate deploy
// is not appropriate.
require('dotenv').config();
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const migrations = [
  {
    name: '202611010001_instant_home_visit',
    async precheck(tx) {
      const [state] = await tx.$queryRaw`SELECT to_regclass('public.instant_visits')::text AS visits`;
      if (state.visits) throw Error('Instant visit tables already exist without resolved migration history. Inspect schema before resolving; no changes made.');
    },
  },
  {
    name: '202611020001_instant_zone_location_pricing',
    // Converts each zone's doctor share to the equivalent flat commission;
    // printed so the result can be checked.
    async precheck(tx) {
      const zones = await tx.$queryRaw`SELECT name, "baseFee"::float AS fee, "doctorSharePercent"::float AS share FROM "instant_visit_zones"`;
      for (const z of zones) console.log(`  ${z.name}: ${z.share}% doctor share of ₹${z.fee} -> ₹${Math.round(z.fee * (100 - z.share) / 100)} flat commission`);
    },
  },
  {
    name: '202611030001_service_bookings_patient_index',
    // Adds an index only. Writes to service_bookings wait while it builds.
    async precheck(tx) {
      const [row] = await tx.$queryRaw`SELECT count(*)::int AS rows FROM "service_bookings"`;
      console.log(`  Indexing ${row.rows} service bookings.`);
    },
  },
  {
    name: '202611030002_system_controls',
    // New tables only; nothing existing changes.
    async precheck() {},
  },
];
async function apply({ name, precheck }) {
  const history = await db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = ${name} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (history.length) { console.log(`${name}: already applied.`); return; }
  const sql = readFileSync(`prisma/migrations/${name}/migration.sql`, 'utf8');
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:instant-visit-migration'))`;
    await precheck(tx);
    // Comments go first: a ';' inside one must not split a statement.
    for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(s => s && !['BEGIN', 'COMMIT'].includes(s))) {
      await tx.$executeRawUnsafe(statement);
    }
  }, { timeout: 60000 });
  console.log(`${name}: applied atomically; no existing bookings or payments modified.`);
  const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'resolve', '--applied', name], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error(`${name}: applied but migration history needs manual verification and resolve.`);
}
async function main() {
  for (const migration of migrations) await apply(migration);
  console.log(JSON.stringify({ zones: await db.instantVisitZone.count() }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

// Apply only this migration when older database migration history is incomplete.
// Schema changes, backfill, and its Prisma history entry commit together.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const name = '20261010000000_service_ratings_eta';
const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');

async function main() {
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
    const applied = await tx.$queryRaw`SELECT finished_at FROM _prisma_migrations WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
    if (applied.length) {
      if (!applied[0].finished_at) throw new Error('This migration has an unfinished history entry; inspect it before retrying.');
      console.log('Rating/ETA migration is already applied.');
      return;
    }
    const existing = await tx.$queryRaw`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND ((table_name = 'nursing_services' AND column_name IN ('reviewCount', 'ratingConfig', 'eta'))
      OR (table_name = 'reviews' AND column_name = 'providerRating'))`;
    if (existing.length) throw new Error('Some rating/ETA columns already exist without a migration record; refusing to overwrite existing data.');
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) {
      await tx.$executeRawUnsafe(statement);
    }
    const checksum = createHash('sha256').update(sql).digest('hex');
    const id = randomUUID();
    await tx.$executeRaw`INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
      VALUES (${id}, ${checksum}, ${name}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`;
    console.log('Applied rating/ETA schema, legacy score backfill, and migration history atomically.');
  }, { maxWait: 10000, timeout: 60000 });
  const columns = await db.$queryRaw`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND ((table_name = 'nursing_services' AND column_name IN ('reviewCount', 'ratingConfig', 'eta'))
    OR (table_name = 'reviews' AND column_name = 'providerRating')) ORDER BY table_name, column_name`;
  console.log(JSON.stringify({ verifiedColumns: columns }));
  const inconsistent = await db.$queryRaw`SELECT COUNT(*)::int AS count FROM nursing_services s
    LEFT JOIN (SELECT "nursingServiceId", AVG(rating)::double precision AS average, COUNT(*)::int AS count
      FROM reviews WHERE status = 'APPROVED' GROUP BY "nursingServiceId") a ON a."nursingServiceId" = s.id
    WHERE s."reviewCount" <> COALESCE(a.count, 0) OR ABS(s.rating - COALESCE(a.average, 0)) > 0.0001`;
  console.log(JSON.stringify({ servicesWithInconsistentAggregates: inconsistent[0].count }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.$disconnect());

// Apply only the manual care-team migration when legacy migration history is incomplete.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');

const db = new PrismaClient();
const name = '202611080001_manual_care_team_members';
const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');

async function main() {
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
    const applied = await tx.$queryRaw`SELECT finished_at FROM _prisma_migrations
      WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
    if (applied.length) {
      if (applied.some(row => !row.finished_at)) throw new Error('Unfinished migration history entry; inspect before retrying.');
      console.log('Manual care-team migration already applied.');
      return;
    }
    const existing = await tx.$queryRaw`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'care_team_members'
      AND column_name IN ('name', 'category', 'speciality')`;
    if (existing.length) throw new Error('Manual care-team columns already exist without migration history; refusing to overwrite.');
    for (const statement of sql.split(';').map(value => value.trim()).filter(Boolean)) {
      await tx.$executeRawUnsafe(statement);
    }
    const id = randomUUID();
    const checksum = createHash('sha256').update(sql).digest('hex');
    await tx.$executeRaw`INSERT INTO _prisma_migrations
      (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
      VALUES (${id}, ${checksum}, ${name}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`;
    console.log('Applied manual care-team schema and migration history atomically.');
  }, { maxWait: 10000, timeout: 60000 });

  const columns = await db.$queryRaw`SELECT column_name, is_nullable FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'care_team_members'
    AND column_name IN ('staffProfileId', 'name', 'category', 'speciality') ORDER BY column_name`;
  if (columns.length !== 4 || columns.some(column => column.is_nullable !== 'YES')) {
    throw new Error('Care-team column verification failed.');
  }
  await db.careTeamMember.findMany({ take: 1 });
  console.log('Verified nullable manual fields and successful careTeamMember.findMany().');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.$disconnect());

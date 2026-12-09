require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const name = '20261010020000_coupon_image';
const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');
async function main() {
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
    const checksum = createHash('sha256').update(sql).digest('hex');
    const applied = await tx.$queryRaw`SELECT finished_at, checksum FROM _prisma_migrations WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
    if (applied.length) {
      if (!applied[0].finished_at || applied[0].checksum !== checksum) throw new Error('Migration history does not match the file.');
      console.log('Coupon image migration already applied.');
      return;
    }
    await tx.$executeRawUnsafe(sql);
    await tx.$executeRaw`INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
      VALUES (${randomUUID()}, ${checksum}, ${name}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`;
    console.log('Applied nullable coupon image column; existing coupons preserved.');
  }, { maxWait: 10000, timeout: 60000 });
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.$disconnect());

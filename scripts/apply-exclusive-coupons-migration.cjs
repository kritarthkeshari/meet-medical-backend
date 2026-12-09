require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const name = '20261029000000_user_exclusive_coupons';
const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');

async function main() {
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
    const checksum = createHash('sha256').update(sql).digest('hex');
    const applied = await tx.$queryRaw`SELECT finished_at, checksum FROM _prisma_migrations WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
    if (applied.length) {
      if (applied.length !== 1 || !applied[0].finished_at || applied[0].checksum !== checksum) {
        throw new Error('Migration history does not match the file.');
      }
      console.log('Exclusive coupons migration already applied.');
    } else {
      // This migration contains only three simple DDL statements, without SQL bodies.
      for (const statement of sql.split(';').map(value => value.trim()).filter(Boolean)) {
        await tx.$executeRawUnsafe(statement);
      }
      await tx.$executeRaw`INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
        VALUES (${randomUUID()}, ${checksum}, ${name}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`;
      console.log('Applied exclusive coupons migration.');
    }
    const columns = await tx.$queryRaw`SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'coupons' AND column_name = 'assignedUserId'`;
    const indexes = await tx.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'coupons' AND indexname = 'coupons_assignedUserId_idx'`;
    const constraints = await tx.$queryRaw`SELECT conname FROM pg_constraint WHERE conrelid = 'public.coupons'::regclass AND conname = 'coupons_assignedUserId_fkey' AND contype = 'f' AND confrelid = 'public.users'::regclass AND confdeltype = 'c'`;
    if (columns.length !== 1 || columns[0].is_nullable !== 'YES' || indexes.length !== 1 || constraints.length !== 1) {
      throw new Error('Exclusive coupon schema verification failed.');
    }
    console.log('Verified nullable user assignment column, index and cascading user foreign key.');
  }, { maxWait: 10000, timeout: 60000 });
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

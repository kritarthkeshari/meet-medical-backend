// Apply only the additive form-capture migration, without replaying unrelated
// historical migrations on an already populated database.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const name = '20261010010000_website_form_capture';
const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');
async function main() {
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
    const applied = await tx.$queryRaw`SELECT finished_at, checksum FROM _prisma_migrations WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
    const checksum = createHash('sha256').update(sql).digest('hex');
    if (applied.length) {
      if (!applied[0].finished_at || applied[0].checksum !== checksum) throw new Error('Migration history does not match this file. Inspect it before retrying.');
      console.log('Website form migration is already applied.'); return;
    }
    const existing = await tx.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('website_submissions', 'newsletter_subscribers', 'newsletter_signup_sources')`;
    if (existing.length) throw new Error('Form capture tables already exist without a migration record. Refusing to overwrite data.');
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement);
    await tx.$executeRaw`INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
      VALUES (${randomUUID()}, ${checksum}, ${name}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`;
    console.log('Applied website submissions, newsletter subscribers and signup sources atomically.');
  }, { maxWait: 10000, timeout: 60000 });
  console.log(JSON.stringify({ submissions: await db.websiteSubmission.count(), subscribers: await db.newsletterSubscriber.count() }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.$disconnect());

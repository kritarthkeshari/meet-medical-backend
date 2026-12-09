// Apply only the additive registration-draft migration on databases with older history drift.
require('dotenv').config({ quiet: true });
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const migration = '202610240001_provider_registration_drafts';
async function main() {
  const history = await db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE migration_name = ${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (history.length) {
    console.log(JSON.stringify({ migration, status: 'already applied', draftRows: await db.providerRegistrationDraft.count() }));
    return;
  }
  const sql = readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8');
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:registration-drafts-migration'))::text`;
    const [state] = await tx.$queryRaw`SELECT to_regclass('public.provider_registration_drafts')::text AS drafts`;
    if (state.drafts) throw Error('Draft table exists without resolved history. Inspect before resolving; no changes made.');
    await tx.$executeRawUnsafe(sql);
  }, { timeout: 60000 });
  console.log('Registration draft table created atomically.');
  const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'resolve', '--applied', migration], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error('Table created; migration history still needs verification and resolve.');
  const columns = await db.$queryRaw`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'provider_registration_drafts' ORDER BY ordinal_position`;
  const constraints = await db.$queryRaw`SELECT conname, contype FROM pg_constraint WHERE conrelid = 'public.provider_registration_drafts'::regclass ORDER BY conname`;
  console.log(JSON.stringify({ migration, draftRows: await db.providerRegistrationDraft.count(), columns, constraints }));
}
main().catch(error => { console.error(error.code || error.message); process.exitCode = 1; }).finally(() => db.$disconnect());

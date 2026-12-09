// Apply named Prisma migrations one by one on a database whose migration
// history is incomplete (where `prisma migrate deploy` would re-run old ones).
//
//   node scripts/apply-named-migrations.cjs --dry-run 202611270001_care_program 202611270002_ai_assistant
//   node scripts/apply-named-migrations.cjs 202611270001_care_program 202611270002_ai_assistant
//
// Each migration runs in its own transaction together with its
// _prisma_migrations row, so it is applied completely or not at all. It is
// skipped if already recorded, and refused if a table it creates already exists
// without a history row (inspect by hand rather than overwrite).
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { PrismaClient } = require('@prisma/client');

/** Splits SQL into statements on top-level semicolons, keeping $$ … $$ bodies and quoted text intact. */
function splitSql(sql) {
  const out = [];
  let current = '';
  let i = 0;
  let dollar = null; // active dollar-quote tag, e.g. "$$"
  let quote = null; // ' or "
  while (i < sql.length) {
    const ch = sql[i];
    const rest = sql.slice(i);
    if (!dollar && !quote && rest.startsWith('--')) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
      current += '\n';
      continue;
    }
    if (!quote) {
      const tag = rest.match(/^\$[A-Za-z_]*\$/);
      if (tag) {
        if (!dollar) dollar = tag[0];
        else if (tag[0] === dollar) dollar = null;
        current += tag[0];
        i += tag[0].length;
        continue;
      }
    }
    if (!dollar && (ch === "'" || ch === '"')) {
      if (!quote) quote = ch;
      else if (quote === ch) quote = null;
    }
    if (ch === ';' && !dollar && !quote) {
      if (current.trim()) out.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
    i++;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function createdTables(statements) {
  return statements
    .map((s) => s.match(/^CREATE TABLE(?: IF NOT EXISTS)?\s+"([^"]+)"/i))
    .filter(Boolean)
    .map((m) => m[1]);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const names = args.filter((a) => !a.startsWith('--'));
  if (!names.length) throw new Error('Name at least one migration folder.');
  const db = new PrismaClient();
  try {
    for (const name of names) {
      const file = path.join(__dirname, '../prisma/migrations', name, 'migration.sql');
      const sql = fs.readFileSync(file, 'utf8');
      const statements = splitSql(sql);
      const tables = createdTables(statements);
      const checksum = createHash('sha256').update(sql).digest('hex');

      const history = await db.$queryRaw`SELECT finished_at FROM _prisma_migrations
        WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
      if (history.some((row) => !row.finished_at)) throw new Error(`${name}: unfinished history entry; inspect before retrying.`);
      if (history.length) { console.log(`${name}: already applied, skipped.`); continue; }
      const existing = await db.$queryRaw`SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY(${tables})`;
      if (existing.length) {
        throw new Error(`${name}: tables already exist without history (${existing.map((r) => r.table_name).join(', ')}); refusing.`);
      }

      console.log(`${name}: ${statements.length} statements, creates ${tables.join(', ')}`);
      if (dryRun) {
        for (const s of statements) console.log(`  · ${s.replace(/\s+/g, ' ').slice(0, 110)}`);
        continue;
      }
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
        // Never queue behind a long-running lock on a live table.
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
        for (const statement of statements) await tx.$executeRawUnsafe(statement);
        await tx.$executeRaw`INSERT INTO _prisma_migrations
          (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
          VALUES (${randomUUID()}, ${checksum}, ${name}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)`;
      }, { maxWait: 10000, timeout: 120000 });

      const created = await db.$queryRaw`SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY(${tables})`;
      if (created.length !== tables.length) throw new Error(`${name}: verification failed (${created.length}/${tables.length} tables).`);
      console.log(`${name}: applied and verified (${created.length} tables).`);
    }
  } finally {
    await db.$disconnect();
  }
}

module.exports = { splitSql };
if (require.main === module) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

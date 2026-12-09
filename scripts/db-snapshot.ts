/**
 * Row counts for every table in the public schema.
 *
 * Run before and after a schema change to prove nothing was lost. Reads only —
 * it never writes, and it queries the catalog rather than the Prisma client so
 * it works whether or not the client matches the database.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient({ log: [] });

async function main() {
  const [{ version }] = await prisma.$queryRawUnsafe<{ version: string }[]>('SELECT version()');
  console.log(version.split(',')[0]);
  console.log('');

  const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );

  let total = 0;
  const rows: string[] = [];
  for (const { tablename } of tables) {
    const [{ count }] = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT COUNT(*)::bigint AS count FROM "public"."${tablename}"`,
    );
    const n = Number(count);
    total += n;
    if (n > 0) rows.push(`${String(n).padStart(8)}  ${tablename}`);
  }

  console.log(`tables: ${tables.length}   rows with data: ${rows.length}   total rows: ${total}`);
  console.log('');
  console.log(rows.join('\n'));
}

main()
  .catch((e) => {
    console.error('snapshot failed:', e.message);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

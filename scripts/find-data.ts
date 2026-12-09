/**
 * READ-ONLY. Finds where the data actually is on this Postgres host.
 *
 * Runs nothing but SELECTs against the system catalogs. It opens each database
 * on the server in turn and reports how many rows each table holds, so a
 * database that still has the application's data is obvious immediately.
 */
import { PrismaClient } from '@prisma/client';

function urlFor(database: string): string {
  const base = process.env.DATABASE_URL!;
  // Swap only the path segment, preserving credentials, host, port and params.
  return base.replace(/(:\/\/[^/]+\/)[^?]*/, `$1${database}`);
}

async function listDatabases(): Promise<string[]> {
  const p = new PrismaClient();
  try {
    const rows = await p.$queryRawUnsafe<{ datname: string }[]>(
      `SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname`,
    );
    return rows.map((r) => r.datname);
  } finally {
    await p.$disconnect();
  }
}

async function inspect(database: string) {
  const p = new PrismaClient({ datasourceUrl: urlFor(database) });
  try {
    const tables = await p.$queryRawUnsafe<{ schemaname: string; tablename: string }[]>(
      `SELECT schemaname, tablename FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog','information_schema')
        ORDER BY schemaname, tablename`,
    );

    let total = 0;
    const populated: string[] = [];
    for (const t of tables) {
      try {
        const [{ c }] = await p.$queryRawUnsafe<{ c: bigint }[]>(
          `SELECT COUNT(*)::bigint AS c FROM "${t.schemaname}"."${t.tablename}"`,
        );
        const n = Number(c);
        total += n;
        if (n > 0) populated.push(`${String(n).padStart(9)}  ${t.schemaname}.${t.tablename}`);
      } catch {
        /* unreadable table — skip rather than abort the scan */
      }
    }

    console.log(`\n=== ${database} ===`);
    console.log(`  tables: ${tables.length}   populated: ${populated.length}   total rows: ${total}`);
    if (populated.length) {
      console.log(populated.slice(0, 25).join('\n'));
      if (populated.length > 25) console.log(`  … and ${populated.length - 25} more`);
    }
  } catch (e) {
    console.log(`\n=== ${database} ===`);
    console.log(`  could not open: ${(e as Error).message.split('\n')[0]}`);
  } finally {
    await p.$disconnect();
  }
}

(async () => {
  const dbs = await listDatabases();
  console.log(`Databases on this host: ${dbs.join(', ')}`);
  for (const db of dbs) await inspect(db);
})().catch((e) => {
  console.error('scan failed:', e.message);
  process.exit(1);
});

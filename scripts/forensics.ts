/**
 * READ-ONLY forensics: did this database ever hold data, and was any of it
 * deleted?
 *
 * Postgres keeps cumulative counters per database and per table. They answer
 * the question directly:
 *
 *   tup_inserted / n_tup_ins   rows ever written since the stats were reset
 *   tup_deleted  / n_tup_del   rows ever deleted
 *   n_dead_tup                 deleted-but-not-yet-vacuumed rows still on disk
 *
 * A database that held thousands of bookings and lost them shows large
 * tup_inserted and tup_deleted. A database that was always empty shows almost
 * nothing. Dead tuples are also what a row-level recovery would work from, so
 * if they exist it is worth knowing before anything vacuums them away.
 */
import { PrismaClient } from '@prisma/client';

const p = new PrismaClient();

(async () => {
  const [db] = await p.$queryRawUnsafe<
    {
      datname: string;
      xact_commit: bigint;
      tup_inserted: bigint;
      tup_updated: bigint;
      tup_deleted: bigint;
      stats_reset: Date | null;
    }[]
  >(`SELECT datname, xact_commit, tup_inserted, tup_updated, tup_deleted, stats_reset
       FROM pg_stat_database WHERE datname = current_database()`);

  console.log('=== Lifetime activity for this database ===');
  console.log(`  database        ${db.datname}`);
  console.log(`  stats since     ${db.stats_reset ? db.stats_reset.toISOString() : '(never reset)'}`);
  console.log(`  transactions    ${Number(db.xact_commit).toLocaleString()}`);
  console.log(`  rows INSERTED   ${Number(db.tup_inserted).toLocaleString()}`);
  console.log(`  rows UPDATED    ${Number(db.tup_updated).toLocaleString()}`);
  console.log(`  rows DELETED    ${Number(db.tup_deleted).toLocaleString()}`);

  const tables = await p.$queryRawUnsafe<
    { relname: string; n_tup_ins: bigint; n_tup_del: bigint; n_dead_tup: bigint }[]
  >(`SELECT relname, n_tup_ins, n_tup_del, n_dead_tup
       FROM pg_stat_user_tables
      WHERE n_tup_ins > 0 OR n_tup_del > 0 OR n_dead_tup > 0
      ORDER BY n_tup_ins DESC, n_tup_del DESC`);

  console.log('\n=== Tables that ever saw a row ===');
  if (tables.length === 0) {
    console.log('  none — not one row has ever been inserted into any table here');
  } else {
    console.log('  inserted   deleted      dead  table');
    for (const t of tables) {
      console.log(
        `  ${String(Number(t.n_tup_ins)).padStart(8)}  ${String(Number(t.n_tup_del)).padStart(8)}  ${String(
          Number(t.n_dead_tup),
        ).padStart(8)}  ${t.relname}`,
      );
    }
  }

  // Database age tells us roughly when it was created.
  const [{ size, created }] = await p.$queryRawUnsafe<{ size: string; created: string }[]>(
    `SELECT pg_size_pretty(pg_database_size(current_database())) AS size,
            (pg_stat_file('base/'||(SELECT oid FROM pg_database WHERE datname=current_database())||'/PG_VERSION')).modification::text AS created`,
  ).catch(() => [{ size: 'unknown', created: 'unknown' }] as never);
  console.log(`\n=== Database ===`);
  console.log(`  on-disk size    ${size}`);
  console.log(`  created around  ${created}`);

  await p.$disconnect();
})().catch((e) => {
  console.error('forensics failed:', e.message.split('\n')[0]);
  process.exit(1);
});

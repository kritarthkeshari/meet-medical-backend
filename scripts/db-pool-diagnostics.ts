/** Read-only production diagnostics. Never prints DATABASE_URL or query text. */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const url = new URL(process.env.DATABASE_URL);
  console.log(JSON.stringify({ configuredApplicationPool: {
    connectionLimit: url.searchParams.get('connection_limit') ?? 'Prisma default',
    poolTimeoutSeconds: url.searchParams.get('pool_timeout') ?? '10 (Prisma default)',
    pgbouncer: url.searchParams.get('pgbouncer') ?? 'not specified',
  } }, null, 2));
  // A separate single-connection diagnostic client; no application workers start.
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('pool_timeout', '5');
  url.searchParams.set('connect_timeout', '5');
  const client = new PrismaClient({ datasourceUrl: url.toString(), log: [] });
  try {
    const report = await client.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '5s'");
      const limits = await tx.$queryRaw`
        SELECT name, setting FROM pg_settings
        WHERE name IN ('max_connections', 'superuser_reserved_connections', 'statement_timeout', 'idle_in_transaction_session_timeout')`;
      const connections = await tx.$queryRaw`
        SELECT datname, application_name, state, count(*)::int AS connections
        FROM pg_stat_activity WHERE backend_type = 'client backend'
        GROUP BY datname, application_name, state ORDER BY connections DESC`;
      const waitingOrLongRunning = await tx.$queryRaw`
        SELECT pid, application_name, state, wait_event_type, wait_event,
          extract(epoch FROM (clock_timestamp() - query_start))::int AS query_age_seconds,
          extract(epoch FROM (clock_timestamp() - xact_start))::int AS transaction_age_seconds,
          pg_blocking_pids(pid) AS blocking_pids
        FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND (state <> 'idle' OR cardinality(pg_blocking_pids(pid)) > 0)
        ORDER BY xact_start ASC NULLS LAST LIMIT 30`;
      return { limits, connections, waitingOrLongRunning };
    }, { maxWait: 5000, timeout: 20000 });
    console.log(JSON.stringify(report, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2));
  } finally {
    await client.$disconnect();
  }
}
main().catch(error => {
  console.error('Database diagnostics could not complete.', { code: error?.code ?? 'UNKNOWN' });
  process.exitCode = 1;
});

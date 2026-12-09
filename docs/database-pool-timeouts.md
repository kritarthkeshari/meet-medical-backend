# Prisma connection-pool timeouts on EC2

`P2024` means a query could not obtain a connection before the pool deadline. A pool limit of three does not prove PostgreSQL's own connection limit is three. Slow queries, blocked transactions, database connectivity and concurrency can all keep the application pool occupied.

Run these from `/var/www/docnityBE` after deploying the source changes:

```sh
npx tsx scripts/db-pool-diagnostics.ts
pm2 status
```

The diagnostic script uses the deployed `DATABASE_URL`, opens at most one diagnostic connection and reads PostgreSQL monitoring views in a read-only transaction. It does not print credentials or query text, change schema/data, or start workers. Restricted database roles may only see full session details for their own sessions.

Interpret the output:

- `blocking_pids` identifies lock waits; inspect those transactions before changing pool capacity.
- Long transaction ages, especially `idle in transaction`, indicate connections held by unfinished transactions.
- Many active sessions with long query ages require query/index and database-resource investigation.
- Compare connection counts across applications with `max_connections` and the database's CPU/memory capacity. Other applications and administrative connections need headroom.
- Check whether `connection_limit=3` is explicit in `DATABASE_URL` or Prisma's computed default. Every application process and independent Prisma client has its own pool.

Only size `connection_limit` after checking the database budget and the number of PM2 instances. Increasing `pool_timeout` merely lets requests queue longer; it does not release occupied connections or solve slow queries. Keep a finite timeout. Do not terminate database sessions or increase limits without investigating their workload.

After deploying the fixes, build the backend and restart the existing process:

```sh
npm run build
pm2 restart docnity_bknd --update-env
```

Confirm that pool errors stop under representative traffic. `/health` is process liveness and does not establish database health. The notification service now reuses the application's Prisma client, and auth database failures return a temporary 503 instead of falsely rejecting valid tokens. These fixes do not establish the cause of existing long-running database queries.

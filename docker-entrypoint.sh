#!/bin/sh
set -e

# The migration history in prisma/migrations does not start from an empty
# database (the base tables were originally created with `db push`), so
# `prisma migrate deploy` fails on a fresh database. Sync the schema directly
# instead. Without --accept-data-loss this refuses any destructive change.
echo "Syncing database schema..."
npx prisma db push --skip-generate

echo "Starting application..."
exec npm run start

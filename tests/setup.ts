import { execSync } from 'child_process';
import prisma from '../src/utils/prisma';

jest.setTimeout(30000);

// 1. Run migrations on the test database before tests start
beforeAll(async () => {
  console.log('Running test database migration...');
  // Ensure we are using the test environment DB URL
  execSync('npx dotenv -e .env.test -- npx prisma db push --accept-data-loss', { stdio: 'inherit' });
});

// 2. Clean up database tables between each test suite to ensure isolation
afterAll(async () => {
  const tableNames = await prisma.$queryRaw<
    Array<{ tablename: string }>
  >`SELECT tablename FROM pg_tables WHERE schemaname='public'`;

  const tables = tableNames
    .map(({ tablename }) => tablename)
    .filter((name) => name !== '_prisma_migrations')
    .map((name) => `"public"."${name}"`)
    .join(', ');

  try {
    if (tables.length > 0) {
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} CASCADE;`);
    }
  } catch (error) {
    console.error('Error truncating tables:', error);
  }
});

// 3. Disconnect Prisma after all tests finish
afterAll(async () => {
  await prisma.$disconnect();
});

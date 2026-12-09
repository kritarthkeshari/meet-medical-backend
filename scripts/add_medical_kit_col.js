const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  await prisma.$executeRawUnsafe('ALTER TABLE nursing_services ADD COLUMN IF NOT EXISTS "medicalKit" JSONB;');
  console.log('ALTER TABLE nursing_services executed successfully');

  await prisma.$executeRawUnsafe('ALTER TABLE nursing_requests ADD COLUMN IF NOT EXISTS "medicalKit" JSONB;');
  console.log('ALTER TABLE nursing_requests executed successfully');

  const check = await prisma.$queryRawUnsafe(`
    SELECT column_name, data_type 
    FROM information_schema.columns 
    WHERE table_name = 'nursing_services' AND column_name = 'medicalKit';
  `);
  console.log('Check nursing_services medicalKit column:', check);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

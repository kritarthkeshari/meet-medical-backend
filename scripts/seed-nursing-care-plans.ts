import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding Nursing Service Packages / Care Plans...');

  const services = await prisma.nursingService.findMany({
    include: { carePlans: true },
  });

  console.log(`Found ${services.length} nursing services in database.`);

  for (const service of services) {
    // If no care plans exist yet for this nursing service, seed default care plans
    if (service.carePlans.length === 0) {
      console.log(`Seeding care plans for service: "${service.name}" (${service.id})`);

      const basePrice = service.basePrice ? Number(service.basePrice) : 450;

      await prisma.carePlan.createMany({
        data: [
          {
            nursingServiceId: service.id,
            name: '3 Days Quick Care Package',
            description: '3 visits/sessions of dedicated quick care nursing',
            durationDays: 3,
            price: Math.round(basePrice * 3 * 0.95),
            strikePrice: basePrice * 3,
            isActive: true,
          },
          {
            nursingServiceId: service.id,
            name: '7 Days Weekly Package',
            description: '1 week regular nursing sessions with priority scheduling',
            durationDays: 7,
            price: Math.round(basePrice * 7 * 0.90),
            strikePrice: basePrice * 7,
            isActive: true,
          },
          {
            nursingServiceId: service.id,
            name: '14 Days Fortnight Package',
            description: '2 weeks comprehensive nursing sessions with dedicated supervisor',
            durationDays: 14,
            price: Math.round(basePrice * 14 * 0.85),
            strikePrice: basePrice * 14,
            isActive: true,
          },
          {
            nursingServiceId: service.id,
            name: '30 Days Monthly Package',
            description: 'Complete 1-month care plan with maximum long-stay savings',
            durationDays: 30,
            price: Math.round(basePrice * 30 * 0.80),
            strikePrice: basePrice * 30,
            isActive: true,
          },
        ],
      });
    } else {
      console.log(`Service "${service.name}" already has ${service.carePlans.length} care plans.`);
    }
  }

  console.log('Successfully seeded Nursing Service Packages / Care Plans!');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

/**
 * Care plans for the long-term nursing services.
 *
 * `seed_nursing_services.ts` creates the four LONG_TERM services but no plans,
 * and the long-term booking flow prices a booking from a plan — so without
 * these the duration picker opens empty and the service cannot be booked at
 * all. Nothing errors; the screen is simply blank, which is why it went
 * unnoticed.
 *
 * Kept in its own file rather than folded into the nursing seed so that seed
 * stays exactly as it was.
 *
 * Idempotent: matched on service + plan name.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

interface Plan {
  name: string;
  description: string;
  durationDays: number;
  price: number;
  strikePrice: number;
}

/// Priced from each service's monthly rate: a week is roughly a third of a
/// month rather than exactly a quarter, because short bookings carry the same
/// onboarding effort as long ones.
const PLANS: Record<string, Plan[]> = {
  'Elderly Care': [
    { name: 'Weekly Care Plan', description: '12-hour attendant, 7 days.', durationDays: 7, price: 8500, strikePrice: 11900 },
    { name: 'Fortnightly Care Plan', description: '12-hour attendant, 15 days.', durationDays: 15, price: 16500, strikePrice: 23100 },
    { name: 'Monthly Care Plan', description: '12-hour attendant, 30 days.', durationDays: 30, price: 30000, strikePrice: 42000 },
    { name: 'Monthly Plan · 24-Hour', description: 'Round-the-clock cover, 30 days.', durationDays: 30, price: 52000, strikePrice: 74000 },
  ],
  'Chronic Illness Care': [
    { name: 'Weekly Care Plan', description: 'Trained nurse, 12-hour shift, 7 days.', durationDays: 7, price: 9800, strikePrice: 13700 },
    { name: 'Fortnightly Care Plan', description: 'Trained nurse, 12-hour shift, 15 days.', durationDays: 15, price: 19000, strikePrice: 26600 },
    { name: 'Monthly Care Plan', description: 'Trained nurse, 12-hour shift, 30 days.', durationDays: 30, price: 35000, strikePrice: 49000 },
    { name: 'Monthly Plan · 24-Hour', description: 'Round-the-clock nursing, 30 days.', durationDays: 30, price: 61000, strikePrice: 86000 },
  ],
  'Palliative Care': [
    { name: 'Weekly Care Plan', description: 'Palliative-trained nurse, 12-hour shift, 7 days.', durationDays: 7, price: 11200, strikePrice: 15700 },
    { name: 'Fortnightly Care Plan', description: 'Palliative-trained nurse, 15 days.', durationDays: 15, price: 21500, strikePrice: 30100 },
    { name: 'Monthly Care Plan', description: 'Palliative-trained nurse, 30 days.', durationDays: 30, price: 40000, strikePrice: 56000 },
    { name: 'Monthly Plan · 24-Hour', description: 'Continuous palliative support, 30 days.', durationDays: 30, price: 70000, strikePrice: 98000 },
  ],
  'Dementia Care': [
    { name: 'Weekly Care Plan', description: 'Dementia-trained attendant, 12-hour shift, 7 days.', durationDays: 7, price: 12600, strikePrice: 17600 },
    { name: 'Fortnightly Care Plan', description: 'Dementia-trained attendant, 15 days.', durationDays: 15, price: 24200, strikePrice: 33900 },
    { name: 'Monthly Care Plan', description: 'Dementia-trained attendant, 30 days.', durationDays: 30, price: 45000, strikePrice: 63000 },
    { name: 'Monthly Plan · 24-Hour', description: 'Round-the-clock dementia care, 30 days.', durationDays: 30, price: 78000, strikePrice: 109000 },
  ],
};

async function main() {
  for (const [serviceName, plans] of Object.entries(PLANS)) {
    const service = await prisma.nursingService.findFirst({ where: { name: serviceName } });
    if (!service) {
      console.log(`  SKIPPED  ${serviceName} — service not found`);
      continue;
    }

    for (const p of plans) {
      const existing = await prisma.carePlan.findFirst({
        where: { nursingServiceId: service.id, name: p.name },
      });
      const data = {
        nursingServiceId: service.id,
        name: p.name,
        description: p.description,
        durationDays: p.durationDays,
        price: p.price,
        strikePrice: p.strikePrice,
        isActive: true,
      };
      if (existing) {
        await prisma.carePlan.update({ where: { id: existing.id }, data });
      } else {
        await prisma.carePlan.create({ data });
      }
    }
    console.log(`  ${serviceName.padEnd(24)} ${plans.length} plan(s)`);
  }
}

main()
  .catch((e) => {
    console.error('Care plan seed failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

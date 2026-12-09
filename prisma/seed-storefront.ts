/**
 * Starter content for the website storefront: membership packages, home
 * services and one offer. Each kind is seeded only while its table is empty,
 * so it is safe to re-run and never overwrites what an admin has edited.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  if (!(await prisma.membershipPackage.count())) {
    await prisma.membershipPackage.createMany({ data: [
      { title: 'Basic Care', subtitle: 'For individuals', price: 199, originalPrice: 299, billingCycle: 'MONTHLY', displayOrder: 1,
        features: ['10% off lab tests', 'Free home sample collection', 'Priority phone support'] },
      { title: 'Family Care', subtitle: 'Covers up to 4 members', price: 1999, originalPrice: 2999, billingCycle: 'YEARLY', displayOrder: 2,
        isPopular: true, badgeText: 'Most Popular', features: ['20% off lab tests', 'Free home sample collection', 'One annual full-body checkup', 'Dedicated care manager'] },
      { title: 'Senior Care', subtitle: 'Complete care at home', price: 4999, originalPrice: 6499, billingCycle: 'YEARLY', displayOrder: 3,
        features: ['30% off lab tests', 'Quarterly doctor home visit', 'Two annual full-body checkups', '24x7 helpline'] },
    ] });
  }
  if (!(await prisma.homeService.count())) {
    await prisma.homeService.createMany({ data: [
      { name: 'Home Nursing', slug: 'home-nursing', shortDescription: 'Qualified nurses for injections, wound care and recovery.', startingPrice: 499, pricingUnit: 'per visit', displayOrder: 1, availabilityHours: '24x7', keyBenefits: ['Verified nurses', 'Post-surgery care', 'Vitals monitoring'] },
      { name: 'Physiotherapy at Home', slug: 'physiotherapy-at-home', shortDescription: 'Personal physiotherapy sessions without the travel.', startingPrice: 599, pricingUnit: 'per session', displayOrder: 2, availabilityHours: '7 AM - 8 PM', keyBenefits: ['Certified therapists', 'Personal recovery plan'] },
      { name: 'Elderly Care', slug: 'elderly-care', shortDescription: 'Trained attendants for day-to-day support.', startingPrice: 999, pricingUnit: 'per day', displayOrder: 3, availabilityHours: 'Day and night shifts', keyBenefits: ['Background-checked staff', 'Medication reminders'] },
      { name: 'ECG at Home', slug: 'ecg-at-home', shortDescription: 'A 12-lead ECG with a doctor-reviewed report.', startingPrice: 699, pricingUnit: 'per visit', displayOrder: 4, availabilityHours: '8 AM - 8 PM', keyBenefits: ['12-lead ECG', 'Same-day report'] },
      { name: 'Doctor Home Visit', slug: 'doctor-home-visit', shortDescription: 'An experienced doctor at your doorstep.', startingPrice: 899, pricingUnit: 'per visit', displayOrder: 5, availabilityHours: '8 AM - 8 PM', keyBenefits: ['Qualified doctors', 'Digital prescription'] },
    ] });
  }
  if (!(await prisma.offer.count())) {
    const now = Date.now();
    await prisma.offer.create({ data: {
      title: '20% off blood tests', description: 'Save on every blood test and health panel.', promoCode: 'HEALTH20',
      discountType: 'PERCENTAGE', discountValue: 20, applicableOn: 'BLOOD_TESTS',
      validFrom: new Date(now), validUntil: new Date(now + 60 * 86_400_000), terms: 'Cannot be combined with other offers.',
    } });
  }
}

main().finally(() => prisma.$disconnect());

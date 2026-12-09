/**
 * Seeds the four Elderly Care plans (Essential, Smart, Premium, Complete) with
 * monthly and yearly prices (yearly ≈ 15% off) and their monthly benefits.
 * Safe to run again: plans are matched by code and only created when missing,
 * so an admin's later edits are never overwritten.
 *
 *   npx tsx prisma/seed-care-subscriptions.ts
 */
import { PrismaClient, SubscriptionBenefitType as T, SubscriptionProviderRole as R } from '@prisma/client';

const prisma = new PrismaClient();
const yearly = (monthly: number) => Math.round((monthly * 12 * 0.85) / 10) * 10 - 1;

type B = { type: T; label: string; quantity?: number | null; frequencyLabel?: string; requiresVisit?: boolean; providerRole?: R; description?: string };
const call = (q: number, f: string): B => ({ type: 'CARE_MANAGER_CALL', label: 'Care Manager Phone Call', quantity: q, frequencyLabel: f, requiresVisit: false, providerRole: 'CARE_MANAGER', description: 'Health & wellness check-in' });
const included = (type: T, label: string, description: string): B => ({ type, label, quantity: null, requiresVisit: false, description });
const core: B[] = [
  included('HEALTH_MONITORING', 'Health Monitoring', 'BP, sugar, SpO₂, pulse and weight tracking'),
  included('MEDICINE_MANAGEMENT', 'Medicine Management & Reminders', 'Reminders, refills and adherence'),
  included('FAMILY_UPDATES', 'Family Updates & Dashboard', 'Care updates for the family'),
  included('HEALTH_REPORT', 'Monthly Health Review & Care Report', 'A summary of care every month'),
];

const plans = [
  {
    code: 'elderly-essential', name: 'Essential Care', theme: 'teal', maxMembers: 1, monthly: 999, sortOrder: 1,
    tagline: 'Basic health support & 1 doctor visit / month',
    highlights: ['1 doctor home visit every month', 'Weekly care manager calls', 'Health monitoring & medicine reminders'],
    benefits: [{ type: 'DOCTOR_VISIT', label: 'Doctor Home Visit', quantity: 1, providerRole: 'DOCTOR', description: 'General check-up & health review' }, call(4, 'Weekly'), ...core] as B[],
  },
  {
    code: 'elderly-smart', name: 'Smart Care', theme: 'blue', maxMembers: 2, monthly: 2999, sortOrder: 2,
    tagline: 'Health monitoring, nursing visits & regular follow-up',
    highlights: ['1 doctor + 2 nursing visits a month', 'Covers 2 family members', 'Care manager calls twice a week'],
    benefits: [
      { type: 'DOCTOR_VISIT', label: 'Doctor Home Visit', quantity: 1, providerRole: 'DOCTOR', description: 'General check-up & health review' },
      { type: 'NURSING_VISIT', label: 'Nursing Home Visit', quantity: 2, providerRole: 'NURSE', description: 'Vitals, medication & basic care' },
      call(8, 'Twice a week'), ...core,
    ] as B[],
  },
  {
    code: 'elderly-premium', name: 'Premium Care', theme: 'amber', maxMembers: 2, monthly: 4999, sortOrder: 3,
    tagline: 'Dedicated care manager, alternate-day calls & coordination support',
    highlights: ['Dedicated care manager', 'Hospital appointment booking', 'Household assistance coordination'],
    benefits: [
      { type: 'DOCTOR_VISIT', label: 'Doctor Home Visit', quantity: 2, providerRole: 'DOCTOR', description: 'General check-up & health review' },
      { type: 'NURSING_VISIT', label: 'Nursing Home Visit', quantity: 4, providerRole: 'NURSE', description: 'Vitals, medication & basic care' },
      call(15, 'Alternate day'),
      { type: 'HOSPITAL_APPOINTMENT', label: 'Hospital Appointment Booking', quantity: 1, requiresVisit: false, providerRole: 'CARE_MANAGER', description: 'We call the hospital and confirm for you' },
      included('HOUSEHOLD_ASSISTANCE', 'Household Assistance', 'Grocery, cleaning, plumber, electrician — booked for you'),
      ...core,
    ] as B[],
  },
  {
    code: 'elderly-complete', name: 'Complete Care', theme: 'purple', badge: 'Most Comprehensive', isFeatured: true, maxMembers: 2, monthly: 7999, sortOrder: 4,
    tagline: 'End-to-end care with home visits, daily care manager support & household assistance',
    highlights: ['2 doctor + 2 nursing home visits a month', '2 care manager home visits + daily calls', 'Hospital appointments & household help'],
    benefits: [
      { type: 'DOCTOR_VISIT', label: 'Doctor Home Visit', quantity: 2, providerRole: 'DOCTOR', description: 'General check-up & health review' },
      { type: 'NURSING_VISIT', label: 'Nursing Home Visit', quantity: 2, providerRole: 'NURSE', description: 'Vitals, medication & basic care' },
      { type: 'CARE_MANAGER_VISIT', label: 'Care Manager Home Visit', quantity: 2, providerRole: 'CARE_MANAGER', description: 'Health & care coordination at home' },
      call(30, 'Daily'),
      { type: 'HOSPITAL_APPOINTMENT', label: 'Hospital Appointment Booking', quantity: 1, requiresVisit: false, providerRole: 'CARE_MANAGER', description: 'Appointment & visit coordination' },
      included('HOUSEHOLD_ASSISTANCE', 'Household Assistance', 'Grocery, cleaning, plumber, electrician & more'),
      ...core,
    ] as B[],
  },
];

const exclusions = ['Medicines and consumables', 'Lab tests and diagnostic fees', 'Hospital treatment or admission charges', 'Household services (arranged on request via partners)'];

async function main() {
  for (const p of plans) {
    if (await prisma.subscriptionPlan.findUnique({ where: { code: p.code } })) {
      console.log(`= ${p.name} already exists`);
      continue;
    }
    await prisma.subscriptionPlan.create({
      data: {
        code: p.code, name: p.name, category: 'ELDERLY_CARE', tagline: p.tagline, theme: p.theme, badge: (p as { badge?: string }).badge ?? null,
        isFeatured: !!(p as { isFeatured?: boolean }).isFeatured, maxMembers: p.maxMembers, sortOrder: p.sortOrder, gstPercent: 18,
        highlights: p.highlights, exclusions,
        terms: 'Service booking & coordination included. Actual service/material cost extra. Unused visits do not carry over to the next month.',
        prices: { create: [{ billingCycle: 'MONTHLY', price: p.monthly }, { billingCycle: 'YEARLY', price: yearly(p.monthly), strikePrice: p.monthly * 12 }] },
        // Each cycle has its own services. Monthly: the allowance for the month.
        // Yearly: the same allowance renewing every month of the year.
        benefits: {
          create: [
            ...p.benefits.map((b, i) => ({ ...b, billingCycle: 'MONTHLY' as const, resetEvery: 'CYCLE' as const, requiresVisit: b.requiresVisit ?? true, quantity: b.quantity ?? null, sortOrder: i })),
            ...p.benefits.map((b, i) => ({ ...b, billingCycle: 'YEARLY' as const, resetEvery: 'MONTH' as const, requiresVisit: b.requiresVisit ?? true, quantity: b.quantity ?? null, sortOrder: i })),
          ],
        },
      },
    });
    console.log(`+ ${p.name}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());

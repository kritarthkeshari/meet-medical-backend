import crypto from 'crypto';
import { Prisma, SubscriptionBillingCycle, SubscriptionOfferType } from '@prisma/client';

/**
 * Pure rules of the care-subscription module: billing cycles, price maths,
 * offer eligibility, monthly entitlement windows and visit OTPs. Nothing here
 * touches the database, so it is unit-tested directly.
 */

export const CYCLE_MONTHS: Record<SubscriptionBillingCycle, number> = {
  MONTHLY: 1,
  QUARTERLY: 3,
  HALF_YEARLY: 6,
  YEARLY: 12,
};

export const CYCLE_LABEL: Record<SubscriptionBillingCycle, string> = {
  MONTHLY: 'Monthly',
  QUARTERLY: '3 Months',
  HALF_YEARLY: '6 Months',
  YEARLY: 'Yearly',
};

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const num = (v: Prisma.Decimal | number | string | null | undefined): number =>
  v === null || v === undefined ? 0 : Number(v);

/** Adds calendar months, clamping to the last day (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * The monthly benefit window that contains `at`, counted from the subscription
 * start. A yearly plan therefore has twelve windows, each with a fresh quota.
 * Null when `at` is outside the subscription.
 */
export function periodFor(start: Date, end: Date, at: Date): { index: number; start: Date; end: Date } | null {
  if (at < start || at >= end) return null;
  let index = (at.getUTCFullYear() - start.getUTCFullYear()) * 12 + (at.getUTCMonth() - start.getUTCMonth());
  if (index < 0) index = 0;
  while (index > 0 && addMonths(start, index) > at) index -= 1;
  while (addMonths(start, index + 1) <= at) index += 1;
  const pStart = addMonths(start, index);
  const pEnd = addMonths(start, index + 1);
  return { index, start: pStart, end: pEnd < end ? pEnd : end };
}

export interface OfferLike {
  id: string;
  code: string | null;
  title: string;
  discountType: SubscriptionOfferType;
  value: Prisma.Decimal | number;
  maxDiscount: Prisma.Decimal | number | null;
  planIds: unknown;
  billingCycles: unknown;
  validFrom: Date | null;
  validTo: Date | null;
  usageLimit: number | null;
  usedCount: number;
  isActive: boolean;
}

const asStringList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);

/** Why an offer cannot be used for this plan and cycle, or null when it can. */
export function offerProblem(offer: OfferLike, planId: string, cycle: SubscriptionBillingCycle, now = new Date()): string | null {
  if (!offer.isActive) return 'This offer is no longer active.';
  if (offer.validFrom && now < offer.validFrom) return 'This offer has not started yet.';
  if (offer.validTo && now > offer.validTo) return 'This offer has expired.';
  if (offer.usageLimit !== null && offer.usedCount >= offer.usageLimit) return 'This offer has been fully used.';
  const plans = asStringList(offer.planIds);
  if (plans.length && !plans.includes(planId)) return 'This offer does not apply to this plan.';
  const cycles = asStringList(offer.billingCycles);
  if (cycles.length && !cycles.includes(cycle)) return `This offer does not apply to ${CYCLE_LABEL[cycle].toLowerCase()} billing.`;
  return null;
}

export function offerDiscount(offer: Pick<OfferLike, 'discountType' | 'value' | 'maxDiscount'>, base: number): number {
  const value = num(offer.value);
  let d = offer.discountType === 'PERCENTAGE' ? (base * value) / 100 : value;
  if (offer.maxDiscount !== null && offer.maxDiscount !== undefined) d = Math.min(d, num(offer.maxDiscount));
  return round2(Math.max(0, Math.min(d, base)));
}

export interface Quote {
  billingCycle: SubscriptionBillingCycle;
  months: number;
  basePrice: number;
  strikePrice: number | null;
  discount: number;
  taxable: number;
  gstPercent: number;
  gstAmount: number;
  totalAmount: number;
  monthlyEquivalent: number;
  /** What paying monthly for the same months would cost, and the saving against it. */
  monthlyReference: number | null;
  cycleSavings: number;
  offer: { id: string; code: string | null; title: string } | null;
}

export function buildQuote(input: {
  cycle: SubscriptionBillingCycle;
  price: number;
  strikePrice?: number | null;
  monthlyPrice?: number | null;
  gstPercent: number;
  offer?: OfferLike | null;
  /** An admin's manual discount, applied after any offer. */
  extraDiscount?: number;
}): Quote {
  const months = CYCLE_MONTHS[input.cycle];
  const base = round2(input.price);
  let discount = input.offer ? offerDiscount(input.offer, base) : 0;
  if (input.extraDiscount && input.extraDiscount > 0) discount = round2(Math.min(base, discount + input.extraDiscount));
  const taxable = round2(base - discount);
  const gstAmount = round2((taxable * input.gstPercent) / 100);
  const monthlyReference = input.monthlyPrice ? round2(input.monthlyPrice * months) : null;
  return {
    billingCycle: input.cycle,
    months,
    basePrice: base,
    strikePrice: input.strikePrice ?? null,
    discount,
    taxable,
    gstPercent: input.gstPercent,
    gstAmount,
    totalAmount: round2(taxable + gstAmount),
    monthlyEquivalent: round2(taxable / months),
    monthlyReference,
    cycleSavings: monthlyReference ? round2(Math.max(0, monthlyReference - base)) : 0,
    offer: input.offer ? { id: input.offer.id, code: input.offer.code, title: input.offer.title } : null,
  };
}

/** A 4-digit OTP from a CSPRNG (visits are paid services; Math.random is guessable). */
export const newOtp = () => crypto.randomInt(1000, 10000).toString();

/** Constant-time OTP comparison. */
export function otpMatches(expected: string, given: unknown): boolean {
  const g = String(given ?? '').trim();
  if (g.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(g));
}

export const MAX_OTP_ATTEMPTS = 5;
/** How early before the slot a provider may start a visit. */
export const START_WINDOW_MS = 12 * 60 * 60 * 1000;

export const subscriptionRef = (n: number | null | undefined) => (n ? `SUB-${n}` : 'SUB');
export const visitRef = (n: number | null | undefined) => (n ? `CV-${n}` : 'CV');

/** The benefit shape stored in planSnapshot. */
export interface SnapshotBenefit {
  id: string;
  billingCycle: string;
  type: string;
  label: string;
  description: string | null;
  /** Uses per window (see resetEvery). Null = included without a count. */
  quantity: number | null;
  /** CYCLE: one pool for the whole subscription term. MONTH: renews monthly. */
  resetEvery: 'CYCLE' | 'MONTH';
  frequencyLabel: string | null;
  perMember: boolean;
  requiresVisit: boolean;
  providerRole: string | null;
  sortOrder: number;
}

export interface PlanSnapshot {
  id: string;
  code: string;
  name: string;
  tagline: string | null;
  badge: string | null;
  theme: string;
  maxMembers: number;
  gstPercent: number;
  billingCycle?: string;
  benefits: SnapshotBenefit[];
}

/**
 * The services a subscription bought. Snapshots taken before services were
 * per billing cycle carry `quantityPerMonth`; those keep renewing monthly.
 */
export function snapshotBenefits(snapshot: unknown): SnapshotBenefit[] {
  const list = (snapshot as PlanSnapshot | null)?.benefits;
  if (!Array.isArray(list)) return [];
  return list.map((b) => {
    const legacy = b as SnapshotBenefit & { quantityPerMonth?: number | null };
    const isLegacy = legacy.quantity === undefined && legacy.quantityPerMonth !== undefined;
    return {
      ...legacy,
      billingCycle: legacy.billingCycle ?? (snapshot as PlanSnapshot).billingCycle ?? 'MONTHLY',
      quantity: isLegacy ? legacy.quantityPerMonth ?? null : legacy.quantity ?? null,
      resetEvery: isLegacy ? 'MONTH' : legacy.resetEvery === 'MONTH' ? 'MONTH' : 'CYCLE',
    };
  });
}

/**
 * The window a benefit's quantity is counted in at `at`: the whole term for a
 * CYCLE benefit, the current month of the term for a MONTH one.
 */
export function benefitWindow(start: Date, end: Date, at: Date, resetEvery: 'CYCLE' | 'MONTH'): { start: Date; end: Date } | null {
  if (at < start || at >= end) return null;
  if (resetEvery === 'CYCLE') return { start, end };
  const p = periodFor(start, end, at);
  return p ? { start: p.start, end: p.end } : null;
}

/** "6 per 3 months", "2 / month", "Daily", "Included". */
export function allowanceText(b: Pick<SnapshotBenefit, 'quantity' | 'resetEvery' | 'frequencyLabel' | 'perMember'>, cycle: SubscriptionBillingCycle): string {
  if (b.frequencyLabel) return b.frequencyLabel;
  if (b.quantity === null) return 'Included';
  const per = b.resetEvery === 'MONTH' ? 'month' : CYCLE_MONTHS[cycle] === 1 ? 'month' : CYCLE_MONTHS[cycle] === 12 ? 'year' : `${CYCLE_MONTHS[cycle]} months`;
  return `${b.quantity} / ${per}${b.perMember ? ' each' : ''}`;
}

export interface ParsedVitals {
  systolic?: number;
  diastolic?: number;
  sugar?: number;
  spo2?: number;
  pulse?: number;
  temperature?: number;
  weight?: number;
}

/** Reads the free-form vitals a provider recorded ("128/82", "98 %") into numbers. */
export function parseVitals(v: Record<string, unknown>): ParsedVitals {
  const n = (x: unknown) => {
    const m = String(x ?? '').match(/-?\d+(\.\d+)?/);
    return m ? Number(m[0]) : undefined;
  };
  const out: ParsedVitals = {};
  const bp = String(v.bp ?? v.BP ?? '').match(/(\d{2,3})\s*\/\s*(\d{2,3})/);
  if (bp) { out.systolic = Number(bp[1]); out.diastolic = Number(bp[2]); }
  for (const [key, field] of [['sugar', 'sugar'], ['spo2', 'spo2'], ['pulse', 'pulse'], ['temperature', 'temperature'], ['weight', 'weight']] as const) {
    const value = n(v[key]);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

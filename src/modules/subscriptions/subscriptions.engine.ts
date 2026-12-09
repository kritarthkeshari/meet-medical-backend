import {
  PatientSubscriptionStatus,
  Prisma,
  SubscriptionBenefitType,
  SubscriptionBillingCycle,
  SubscriptionPaymentStatus,
  SubscriptionProviderRole,
  SubscriptionSource,
  SubscriptionVisitStatus,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { NotificationsService } from '../notifications/notifications.service';
import { serializableTransaction } from '../../utils/serializable-transaction';
import { notifyAdmins } from '../admin-notifications/admin-notifications.service';
import {
  CYCLE_LABEL,
  CYCLE_MONTHS,
  PlanSnapshot,
  Quote,
  SnapshotBenefit,
  addMonths,
  buildQuote,
  newOtp,
  num,
  offerProblem,
  periodFor,
  round2,
  snapshotBenefits,
  benefitWindow,
  subscriptionRef,
  visitRef,
} from './subscriptions.core';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const planInclude = {
  prices: { orderBy: { billingCycle: 'asc' } },
  benefits: { orderBy: { sortOrder: 'asc' } },
} satisfies Prisma.SubscriptionPlanInclude;

export type PlanWithParts = Prisma.SubscriptionPlanGetPayload<{ include: typeof planInclude }>;

/** Statuses in which a subscription has been paid for (or given) and counts as "bought". */
export const SETTLED_PAYMENTS: SubscriptionPaymentStatus[] = ['PAID', 'OFFLINE_PAID', 'WAIVED'];
/** Visits still holding a unit of quota. */
export const OPEN_VISITS: SubscriptionVisitStatus[] = ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'];

/** Which provider role delivers a benefit when the admin did not say. */
export const DEFAULT_ROLE: Partial<Record<SubscriptionBenefitType, SubscriptionProviderRole>> = {
  DOCTOR_VISIT: 'DOCTOR',
  NURSING_VISIT: 'NURSE',
  CARE_MANAGER_VISIT: 'CARE_MANAGER',
  CARE_MANAGER_CALL: 'CARE_MANAGER',
  PHYSIO_SESSION: 'PHYSIOTHERAPIST',
  CARETAKER_VISIT: 'CARETAKER',
  LAB_TEST: 'LAB_TECHNICIAN',
  HOSPITAL_APPOINTMENT: 'CARE_MANAGER',
  HOUSEHOLD_ASSISTANCE: 'CARE_MANAGER',
};

export function serializePlan(plan: PlanWithParts) {
  const monthly = plan.prices.find((p) => p.billingCycle === 'MONTHLY' && p.isActive);
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    category: plan.category,
    tagline: plan.tagline,
    description: plan.description,
    badge: plan.badge,
    theme: plan.theme,
    iconKey: plan.iconKey,
    imageUrl: plan.imageUrl,
    maxMembers: plan.maxMembers,
    gstPercent: num(plan.gstPercent),
    highlights: plan.highlights,
    exclusions: plan.exclusions,
    terms: plan.terms,
    isActive: plan.isActive,
    isPublic: plan.isPublic,
    isFeatured: plan.isFeatured,
    sortOrder: plan.sortOrder,
    prices: plan.prices.map((p) => {
      const months = CYCLE_MONTHS[p.billingCycle];
      const price = num(p.price);
      const reference = monthly ? num(monthly.price) * months : null;
      return {
        id: p.id,
        billingCycle: p.billingCycle,
        label: CYCLE_LABEL[p.billingCycle],
        months,
        price,
        strikePrice: p.strikePrice === null ? null : num(p.strikePrice),
        monthlyEquivalent: round2(price / months),
        savingsPercent: reference && reference > price ? Math.round(((reference - price) / reference) * 100) : 0,
        isActive: p.isActive,
        // This cycle's own services: what one payment of this cycle buys.
        benefits: plan.benefits.filter((b) => b.billingCycle === p.billingCycle).map(serializeBenefit),
      };
    }),
    benefits: plan.benefits.map(serializeBenefit),
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function serializeBenefit(b: PlanWithParts['benefits'][number]): SnapshotBenefit {
  return {
    id: b.id,
    type: b.type,
    label: b.label,
    description: b.description,
    billingCycle: b.billingCycle,
    quantity: b.quantity,
    resetEvery: b.resetEvery,
    frequencyLabel: b.frequencyLabel,
    perMember: b.perMember,
    requiresVisit: b.requiresVisit,
    providerRole: b.providerRole ?? DEFAULT_ROLE[b.type] ?? null,
    sortOrder: b.sortOrder,
  };
}

/** The plan as sold for one billing cycle: only that cycle's services. */
export function snapshotOf(plan: PlanWithParts, cycle: SubscriptionBillingCycle): PlanSnapshot {
  return {
    billingCycle: cycle,
    id: plan.id,
    code: plan.code,
    name: plan.name,
    tagline: plan.tagline,
    badge: plan.badge,
    theme: plan.theme,
    maxMembers: plan.maxMembers,
    gstPercent: num(plan.gstPercent),
    benefits: plan.benefits.filter((b) => b.billingCycle === cycle).map(serializeBenefit),
  };
}

export async function loadPlan(planId: string, opts: { forSale?: boolean; allowHidden?: boolean } = {}) {
  const plan = await prisma.subscriptionPlan.findUnique({ where: { id: planId }, include: planInclude });
  if (!plan) throw new NotFoundError('Plan not found.');
  if (opts.forSale && !plan.isActive) throw new BadRequestError('This plan is not available right now.');
  if (opts.forSale && !plan.isPublic && !opts.allowHidden) throw new NotFoundError('Plan not found.');
  return plan;
}

/**
 * Finds the offer for a checkout: the typed code when there is one, otherwise
 * the best automatic (code-less) offer that applies. A typed code that does not
 * apply is an error; an automatic offer that does not apply is just skipped.
 */
export async function resolveOffer(input: {
  code?: string | null;
  planId: string;
  cycle: SubscriptionBillingCycle;
  patientId?: string | null;
  basePrice: number;
}) {
  const now = new Date();
  const code = input.code?.trim().toUpperCase();
  const candidates = code
    ? await prisma.subscriptionOffer.findMany({ where: { code } })
    : await prisma.subscriptionOffer.findMany({ where: { code: null, isActive: true } });
  if (code && candidates.length === 0) throw new BadRequestError('That offer code is not valid.');

  let best: (typeof candidates)[number] | null = null;
  let bestValue = -1;
  for (const offer of candidates) {
    const problem = offerProblem(offer, input.planId, input.cycle, now) ?? (await patientProblem(offer, input.patientId));
    if (problem) {
      if (code) throw new BadRequestError(problem);
      continue;
    }
    const value = buildQuote({ cycle: input.cycle, price: input.basePrice, gstPercent: 0, offer }).discount;
    if (value > bestValue) {
      best = offer;
      bestValue = value;
    }
  }
  return best;
}

async function patientProblem(
  offer: { id: string; perUserLimit: number | null; firstTimeOnly: boolean },
  patientId?: string | null,
): Promise<string | null> {
  if (!patientId) return null;
  if (offer.perUserLimit !== null) {
    const used = await prisma.patientSubscription.count({
      where: { patientId, offerId: offer.id, paymentStatus: { in: SETTLED_PAYMENTS } },
    });
    if (used >= offer.perUserLimit) return 'You have already used this offer.';
  }
  if (offer.firstTimeOnly) {
    const prior = await prisma.patientSubscription.count({ where: { patientId, paymentStatus: { in: SETTLED_PAYMENTS } } });
    if (prior > 0) return 'This offer is for first-time subscribers only.';
  }
  return null;
}

export async function quoteFor(input: {
  plan: PlanWithParts;
  cycle: SubscriptionBillingCycle;
  offerCode?: string | null;
  patientId?: string | null;
  extraDiscount?: number;
  skipAutoOffer?: boolean;
}): Promise<Quote> {
  const price = input.plan.prices.find((p) => p.billingCycle === input.cycle && p.isActive);
  if (!price) throw new BadRequestError(`${input.plan.name} is not sold ${CYCLE_LABEL[input.cycle].toLowerCase()}.`);
  const monthly = input.plan.prices.find((p) => p.billingCycle === 'MONTHLY' && p.isActive);
  const offer =
    input.skipAutoOffer && !input.offerCode
      ? null
      : await resolveOffer({
          code: input.offerCode,
          planId: input.plan.id,
          cycle: input.cycle,
          patientId: input.patientId,
          basePrice: num(price.price),
        });
  return buildQuote({
    cycle: input.cycle,
    price: num(price.price),
    strikePrice: price.strikePrice === null ? null : num(price.strikePrice),
    monthlyPrice: monthly ? num(monthly.price) : null,
    gstPercent: num(input.plan.gstPercent),
    offer,
    extraDiscount: input.extraDiscount,
  });
}

export interface MemberInput {
  name: string;
  relation?: string;
  gender?: string | null;
  dob?: string | Date | null;
  age?: number | null;
  phone?: string | null;
  photoUrl?: string | null;
  address?: string | null;
  lat?: number | null;
  lng?: number | null;
  bloodGroup?: string | null;
  conditions?: string[];
  medications?: unknown[];
  allergies?: string | null;
  notes?: string | null;
  isPrimary?: boolean;
}

export interface ContactInput {
  name: string;
  relation?: string | null;
  phone: string;
  isEmergency?: boolean;
  isPrimary?: boolean;
  notifyCareUpdates?: boolean;
  notifyReports?: boolean;
  notifyPayments?: boolean;
}

export const memberData = (m: MemberInput) => ({
  name: m.name.trim(),
  relation: m.relation?.trim() || 'Self',
  gender: m.gender ?? null,
  dob: m.dob ? new Date(m.dob) : null,
  age: m.age ?? null,
  phone: m.phone ?? null,
  photoUrl: m.photoUrl ?? null,
  address: m.address ?? null,
  lat: m.lat ?? null,
  lng: m.lng ?? null,
  bloodGroup: m.bloodGroup ?? null,
  conditions: (m.conditions ?? []) as Prisma.InputJsonValue,
  medications: (m.medications ?? []) as Prisma.InputJsonValue,
  allergies: m.allergies ?? null,
  notes: m.notes ?? null,
  isPrimary: !!m.isPrimary,
});

export const contactData = (c: ContactInput) => ({
  name: c.name.trim(),
  relation: c.relation ?? null,
  phone: c.phone.trim(),
  isEmergency: !!c.isEmergency,
  isPrimary: !!c.isPrimary,
  notifyCareUpdates: c.notifyCareUpdates ?? true,
  notifyReports: c.notifyReports ?? true,
  notifyPayments: c.notifyPayments ?? false,
});

export async function createSubscription(
  tx: Tx,
  input: {
    patientId: string;
    plan: PlanWithParts;
    quote: Quote;
    source: SubscriptionSource;
    members: MemberInput[];
    contacts?: ContactInput[];
    autoRenew?: boolean;
    assignedByUserId?: string | null;
    adminNotes?: string | null;
    renewedFromId?: string | null;
  },
) {
  if (input.members.length === 0) throw new BadRequestError('Add at least one person to be covered.');
  if (input.members.length > input.plan.maxMembers) {
    throw new BadRequestError(`${input.plan.name} covers up to ${input.plan.maxMembers} member${input.plan.maxMembers === 1 ? '' : 's'}.`);
  }
  if (!input.plan.benefits.some((b) => b.billingCycle === input.quote.billingCycle)) {
    throw new BadRequestError(`${input.plan.name} has no services set for ${CYCLE_LABEL[input.quote.billingCycle].toLowerCase()} billing yet.`);
  }
  const members = input.members.map(memberData);
  if (!members.some((m) => m.isPrimary)) members[0].isPrimary = true;
  return tx.patientSubscription.create({
    data: {
      patientId: input.patientId,
      planId: input.plan.id,
      planSnapshot: snapshotOf(input.plan, input.quote.billingCycle) as unknown as Prisma.InputJsonValue,
      billingCycle: input.quote.billingCycle,
      status: 'PENDING_PAYMENT',
      source: input.source,
      maxMembers: input.plan.maxMembers,
      autoRenew: !!input.autoRenew,
      basePrice: input.quote.basePrice,
      discount: input.quote.discount,
      gstAmount: input.quote.gstAmount,
      totalAmount: input.quote.totalAmount,
      offerId: input.quote.offer?.id ?? null,
      offerCode: input.quote.offer?.code ?? null,
      assignedByUserId: input.assignedByUserId ?? null,
      adminNotes: input.adminNotes ?? null,
      renewedFromId: input.renewedFromId ?? null,
      members: { create: members },
      contacts: input.contacts?.length ? { create: input.contacts.map(contactData) } : undefined,
    },
  });
}

/**
 * Turns a pending subscription on. Idempotent: the PENDING_PAYMENT → ACTIVE
 * flip is a conditional update, so the client callback and the webhook can both
 * call it and only one activates. Returns false when someone else got there first.
 */
export async function activate(
  tx: Tx,
  subscriptionId: string,
  payment: {
    status: SubscriptionPaymentStatus;
    method?: string | null;
    reference?: string | null;
    razorpayPaymentId?: string | null;
    startDate?: Date | null;
    actorRole?: string;
    actorId?: string | null;
  },
): Promise<boolean> {
  const sub = await tx.patientSubscription.findUnique({ where: { id: subscriptionId } });
  if (!sub) throw new NotFoundError('Subscription not found.');
  if (sub.status !== 'PENDING_PAYMENT') return false;

  let start = payment.startDate ?? new Date();
  // A renewal carries on from where the previous cycle ends, never overlapping it.
  if (sub.renewedFromId) {
    const prev = await tx.patientSubscription.findUnique({ where: { id: sub.renewedFromId }, select: { endDate: true, status: true } });
    if (prev?.endDate && prev.status === 'ACTIVE' && prev.endDate > start) start = prev.endDate;
  }
  const end = addMonths(start, CYCLE_MONTHS[sub.billingCycle]);
  const claimed = await tx.patientSubscription.updateMany({
    where: { id: sub.id, status: 'PENDING_PAYMENT' },
    data: {
      status: 'ACTIVE',
      startDate: start,
      endDate: end,
      paymentStatus: payment.status,
      paymentMethod: payment.method ?? null,
      paymentReference: payment.reference ?? null,
      razorpayPaymentId: payment.razorpayPaymentId ?? null,
      paidAt: payment.status === 'WAIVED' ? null : new Date(),
    },
  });
  if (claimed.count !== 1) return false;
  if (sub.offerId) await tx.subscriptionOffer.update({ where: { id: sub.offerId }, data: { usedCount: { increment: 1 } } });
  await logEvent(tx, sub.id, {
    type: 'ACTIVATED',
    title: 'Plan activated',
    description: `Valid ${fmtDate(start)} – ${fmtDate(end)}. Payment: ${payment.status.replace('_', ' ').toLowerCase()}.`,
    actorRole: payment.actorRole ?? 'SYSTEM',
    actorId: payment.actorId ?? null,
  });
  return true;
}

const fmtDate = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

/**
 * Makes sure the monthly entitlement rows exist for the window containing
 * `at`, then returns them. Per-member benefits get one row per active member.
 */
export async function ensureEntitlements(db: Db, subscriptionId: string, at = new Date()) {
  const sub = await db.patientSubscription.findUnique({
    where: { id: subscriptionId },
    include: { members: { where: { isActive: true }, select: { id: true } } },
  });
  if (!sub?.startDate || !sub.endDate || at < sub.startDate || at >= sub.endDate) return { period: null, rows: [] };
  const benefits = snapshotBenefits(sub.planSnapshot);
  const data: Prisma.SubscriptionEntitlementCreateManyInput[] = [];
  for (const b of benefits) {
    // Each service counts in its own window: the whole term, or this month.
    const w = benefitWindow(sub.startDate, sub.endDate, at, b.resetEvery);
    if (!w) continue;
    const keys = b.perMember ? sub.members.map((m) => m.id) : ['ALL'];
    for (const memberKey of keys) {
      data.push({
        subscriptionId,
        benefitId: b.id,
        type: b.type as SubscriptionBenefitType,
        label: b.label,
        memberKey,
        periodStart: w.start,
        periodEnd: w.end,
        total: b.quantity,
      });
    }
  }
  if (data.length) await db.subscriptionEntitlement.createMany({ data, skipDuplicates: true });
  const rows = await db.subscriptionEntitlement.findMany({
    where: { subscriptionId, periodStart: { lte: at }, periodEnd: { gt: at } },
    orderBy: { createdAt: 'asc' },
  });
  const month = periodFor(sub.startDate, sub.endDate, at);
  return { period: month ?? { index: 0, start: sub.startDate, end: sub.endDate }, rows };
}

export function serializeEntitlements(rows: Awaited<ReturnType<typeof ensureEntitlements>>['rows'], snapshot: unknown) {
  const benefits = snapshotBenefits(snapshot);
  return rows.map((r) => {
    const b = benefits.find((x) => x.type === r.type && x.label === r.label);
    return {
      id: r.id,
      type: r.type,
      label: r.label,
      memberKey: r.memberKey,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      total: r.total,
      used: r.used,
      reserved: r.reserved,
      remaining: r.total === null ? null : Math.max(0, r.total - r.used - r.reserved),
      frequencyLabel: b?.frequencyLabel ?? null,
      resetEvery: b?.resetEvery ?? 'CYCLE',
      requiresVisit: b?.requiresVisit ?? true,
      providerRole: b?.providerRole ?? null,
    };
  });
}

/**
 * Books one use of a benefit. Runs serializable so two bookings racing for the
 * last unit cannot both get it. The provider is picked from the subscription's
 * assigned team when one fits the benefit; otherwise it waits for an admin.
 */
export async function bookVisit(input: {
  subscriptionId: string;
  memberId: string;
  type: SubscriptionBenefitType;
  label?: string | null;
  scheduledAt: Date;
  timeSlot?: string | null;
  notes?: string | null;
  details?: Record<string, unknown> | null;
  staffId?: string | null;
  requestedBy: 'PATIENT' | 'ADMIN' | 'PROVIDER';
  actorId: string;
  /** Logging a phone call: done the moment it is recorded, no OTP. */
  completeNow?: { providerNotes?: string | null };
}) {
  const visit = await serializableTransaction(async (tx) => {
    const sub = await tx.patientSubscription.findUnique({
      where: { id: input.subscriptionId },
      include: { members: true, providers: { where: { isActive: true } } },
    });
    if (!sub) throw new NotFoundError('Subscription not found.');
    if (sub.status !== 'ACTIVE') throw new BadRequestError('Visits can be booked only on an active plan.');
    if (!sub.startDate || !sub.endDate || input.scheduledAt < sub.startDate || input.scheduledAt >= sub.endDate) {
      throw new BadRequestError(`Pick a date between ${fmtDate(sub.startDate ?? new Date())} and ${fmtDate(sub.endDate ?? new Date())}.`);
    }
    if (!input.completeNow && input.scheduledAt.getTime() < Date.now() - 60 * 60 * 1000) {
      throw new BadRequestError('Pick a time in the future.');
    }
    const member = sub.members.find((m) => m.id === input.memberId && m.isActive);
    if (!member) throw new BadRequestError('This person is not covered by the plan.');

    const benefits = snapshotBenefits(sub.planSnapshot).filter((b) => b.type === input.type);
    const benefit = input.label ? benefits.find((b) => b.label === input.label) : benefits[0];
    if (!benefit) throw new BadRequestError('This service is not included in the plan.');
    // Hospital appointments are requested like visits but coordinated by the care team (no home visit, no OTP).
    if (!input.completeNow && !benefit.requiresVisit && !isCoordinated(benefit.type)) throw new BadRequestError(`${benefit.label} is handled by your care team and is not booked as a visit.`);

    const { rows } = await ensureEntitlements(tx, sub.id, input.scheduledAt);
    const memberKey = benefit.perMember ? member.id : 'ALL';
    const ent = rows.find((r) => r.type === benefit.type && r.label === benefit.label && r.memberKey === memberKey);
    if (!ent) throw new BadRequestError('This service is not available for that date.');
    if (ent.total !== null && ent.used + ent.reserved >= ent.total) {
      throw new BadRequestError(`No ${benefit.label.toLowerCase()} left for ${fmtDate(ent.periodStart)} – ${fmtDate(ent.periodEnd)}. ${benefit.resetEvery === 'MONTH' ? 'It renews next month' : 'It renews with your next billing cycle'}, or upgrade your plan.`);
    }

    let staffId = input.staffId ?? null;
    if (staffId) {
      const ok = sub.providers.some((p) => p.staffId === staffId);
      if (!ok) throw new BadRequestError('That provider is not assigned to this subscription.');
    } else if (benefit.providerRole) {
      staffId = sub.providers.find((p) => p.role === benefit.providerRole)?.staffId ?? null;
    }

    const done = !!input.completeNow;
    await tx.subscriptionEntitlement.update({
      where: { id: ent.id },
      data: done ? { used: { increment: 1 } } : { reserved: { increment: 1 } },
    });
    const created = await tx.subscriptionVisit.create({
      data: {
        subscriptionId: sub.id,
        memberId: member.id,
        entitlementId: ent.id,
        type: benefit.type as SubscriptionBenefitType,
        label: benefit.label,
        staffId,
        status: done ? 'COMPLETED' : staffId ? 'SCHEDULED' : 'REQUESTED',
        scheduledAt: input.scheduledAt,
        timeSlot: input.timeSlot ?? null,
        patientNotes: input.notes ?? null,
        details: (isCoordinated(benefit.type)
          ? { ...(input.details ?? {}), stages: [{ key: 'RECEIVED', at: new Date().toISOString(), note: 'Your request has been received.' }] }
          : input.details ?? undefined) as Prisma.InputJsonValue | undefined,
        startOtp: newOtp(),
        completionOtp: newOtp(),
        requestedBy: input.requestedBy,
        startedAt: done ? new Date() : null,
        completedAt: done ? new Date() : null,
        providerNotes: input.completeNow?.providerNotes ?? null,
      },
    });
    await logEvent(tx, sub.id, {
      type: done ? 'CALL_LOGGED' : 'VISIT_BOOKED',
      title: done ? `${benefit.label} completed` : `${benefit.label} ${staffId ? 'scheduled' : 'requested'}`,
      description: `${member.name} · ${fmtDate(input.scheduledAt)}${input.timeSlot ? ` · ${input.timeSlot}` : ''}`,
      actorRole: input.requestedBy,
      actorId: input.actorId,
      meta: { visitId: created.id },
    });
    return { created, patientId: sub.patientId, subscriptionNumber: sub.subscriptionNumber };
  });

  const v = visit.created;
  void notifyPatient(visit.patientId, `${v.label} ${v.status === 'REQUESTED' ? 'requested' : v.status === 'COMPLETED' ? 'completed' : 'scheduled'}`,
    v.status === 'REQUESTED'
      ? 'Your care team will confirm the provider and time shortly.'
      : `${fmtDate(v.scheduledAt)}${v.timeSlot ? `, ${v.timeSlot}` : ''}. Share the visit OTP only when the provider arrives.`,
    { type: 'SUBSCRIPTION_VISIT', subscriptionId: v.subscriptionId, visitId: v.id });
  if (input.requestedBy === 'PATIENT') void notifyAdminsOfRequest(v.id);
  if (v.staffId && v.status === 'SCHEDULED') {
    void notifyStaff(v.staffId, 'New care-plan visit', `${v.label} on ${fmtDate(v.scheduledAt)} (${subscriptionRef(visit.subscriptionNumber)}).`, {
      type: 'SUBSCRIPTION_VISIT', subscriptionId: v.subscriptionId, visitId: v.id,
    });
  }
  return v;
}

/** Cancels an open visit and gives its unit of quota back. */
export async function cancelVisit(visitId: string, by: { role: string; id: string; reason?: string | null }, guard?: (v: { subscriptionId: string; staffId: string | null }) => void) {
  return serializableTransaction(async (tx) => {
    const visit = await tx.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    guard?.(visit);
    if (visit.status !== 'REQUESTED' && visit.status !== 'SCHEDULED') {
      throw new BadRequestError(visit.status === 'IN_PROGRESS' ? 'This visit has already started.' : 'This visit can no longer be cancelled.');
    }
    await releaseReservation(tx, visit.entitlementId);
    const updated = await tx.subscriptionVisit.update({
      where: { id: visit.id },
      data: { status: 'CANCELLED', cancelReason: by.reason ?? null, cancelledBy: by.role },
    });
    await logEvent(tx, visit.subscriptionId, {
      type: 'VISIT_CANCELLED',
      title: `${visit.label} cancelled`,
      description: by.reason ?? undefined,
      actorRole: by.role,
      actorId: by.id,
      meta: { visitId: visit.id },
    });
    return updated;
  });
}

export async function releaseReservation(tx: Tx, entitlementId: string | null) {
  if (!entitlementId) return;
  await tx.subscriptionEntitlement.updateMany({ where: { id: entitlementId, reserved: { gt: 0 } }, data: { reserved: { decrement: 1 } } });
}

export async function consumeReservation(tx: Tx, entitlementId: string | null) {
  if (!entitlementId) return;
  const moved = await tx.subscriptionEntitlement.updateMany({
    where: { id: entitlementId, reserved: { gt: 0 } },
    data: { reserved: { decrement: 1 }, used: { increment: 1 } },
  });
  if (moved.count === 0) await tx.subscriptionEntitlement.update({ where: { id: entitlementId }, data: { used: { increment: 1 } } });
}

export async function logEvent(
  db: Db,
  subscriptionId: string,
  e: { type: string; title: string; description?: string | null; actorRole?: string | null; actorId?: string | null; meta?: Record<string, unknown> },
) {
  await db.subscriptionEvent.create({
    data: {
      subscriptionId,
      type: e.type,
      title: e.title,
      description: e.description ?? null,
      actorRole: e.actorRole ?? null,
      actorId: e.actorId ?? null,
      meta: (e.meta ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}

/** Push + inbox for the patient. Never throws: a notification must not fail the action. */
export async function notifyPatient(patientId: string, title: string, body: string, data: Record<string, string>) {
  try {
    const p = await prisma.patientProfile.findUnique({ where: { id: patientId }, select: { userId: true } });
    if (p) await NotificationsService.sendNotificationToUser(p.userId, title, body, data);
  } catch (error) {
    logger.warn(`Subscription notification to patient ${patientId} failed: ${(error as Error).message}`);
  }
}

export async function notifyStaff(staffId: string, title: string, body: string, data: Record<string, string>) {
  try {
    const s = await prisma.staffProfile.findUnique({ where: { id: staffId }, select: { userId: true } });
    if (s) await NotificationsService.sendNotificationToUser(s.userId, title, body, data);
  } catch (error) {
    logger.warn(`Subscription notification to staff ${staffId} failed: ${(error as Error).message}`);
  }
}

// ── Serialisers ─────────────────────────────────────────────────────────────

export const detailInclude = {
  plan: { select: { id: true, name: true, code: true, theme: true, badge: true, imageUrl: true } },
  members: { orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
  contacts: { orderBy: { createdAt: 'asc' } },
  providers: {
    where: { isActive: true },
    include: { staff: { select: { id: true, staffType: true, profilePicUrl: true, rating: true, user: { select: { name: true, phone: true } } } } },
  },
  patient: { select: { id: true, profilePicUrl: true, user: { select: { id: true, name: true, phone: true, email: true } } } },
} satisfies Prisma.PatientSubscriptionInclude;

export type SubscriptionDetail = Prisma.PatientSubscriptionGetPayload<{ include: typeof detailInclude }>;

export type Audience = 'PATIENT' | 'ADMIN' | 'PROVIDER';

export function serializeSubscription(sub: SubscriptionDetail, audience: Audience) {
  const snapshot = sub.planSnapshot as unknown as PlanSnapshot;
  const now = Date.now();
  return {
    id: sub.id,
    subscriptionNumber: sub.subscriptionNumber,
    reference: subscriptionRef(sub.subscriptionNumber),
    plan: { ...sub.plan, name: snapshot?.name ?? sub.plan.name, tagline: snapshot?.tagline ?? null },
    benefits: snapshotBenefits(snapshot),
    billingCycle: sub.billingCycle,
    billingLabel: CYCLE_LABEL[sub.billingCycle],
    status: sub.status,
    source: sub.source,
    maxMembers: sub.maxMembers,
    startDate: sub.startDate,
    endDate: sub.endDate,
    daysLeft: sub.endDate ? Math.max(0, Math.ceil((sub.endDate.getTime() - now) / 86_400_000)) : null,
    autoRenew: sub.autoRenew,
    pricing: audience === 'PROVIDER' ? undefined : {
      basePrice: num(sub.basePrice),
      discount: num(sub.discount),
      gstAmount: num(sub.gstAmount),
      totalAmount: num(sub.totalAmount),
      offerCode: sub.offerCode,
    },
    payment: audience === 'PROVIDER' ? undefined : {
      status: sub.paymentStatus,
      method: sub.paymentMethod,
      reference: audience === 'ADMIN' ? sub.paymentReference : undefined,
      paidAt: sub.paidAt,
    },
    members: sub.members.filter((m) => audience !== 'PROVIDER' || m.isActive).map((m) => ({
      id: m.id,
      name: m.name,
      relation: m.relation,
      gender: m.gender,
      dob: m.dob,
      age: m.age ?? (m.dob ? Math.floor((now - m.dob.getTime()) / (365.25 * 86_400_000)) : null),
      phone: m.phone,
      photoUrl: m.photoUrl,
      address: m.address,
      lat: m.lat,
      lng: m.lng,
      bloodGroup: m.bloodGroup,
      conditions: m.conditions,
      medications: m.medications,
      allergies: m.allergies,
      notes: m.notes,
      isPrimary: m.isPrimary,
      isActive: m.isActive,
    })),
    contacts: audience === 'PROVIDER' ? sub.contacts.filter((c) => c.isEmergency).map((c) => ({ name: c.name, relation: c.relation, phone: c.phone, isEmergency: true })) : sub.contacts,
    careTeam: sub.providers.map((p) => ({
      assignmentId: p.id,
      role: p.role,
      staffId: p.staffId,
      name: p.staff.user.name,
      phone: p.staff.user.phone,
      photoUrl: p.staff.profilePicUrl,
      staffType: p.staff.staffType,
      rating: p.staff.rating,
      assignedAt: p.assignedAt,
    })),
    patient: audience === 'PATIENT' ? undefined : {
      id: sub.patient.id,
      userId: sub.patient.user.id,
      name: sub.patient.user.name,
      phone: sub.patient.user.phone,
      profilePicUrl: sub.patient.profilePicUrl,
      email: audience === 'ADMIN' ? sub.patient.user.email : undefined,
    },
    adminNotes: audience === 'ADMIN' ? sub.adminNotes : undefined,
    cancelledAt: sub.cancelledAt,
    cancelReason: sub.cancelReason,
    renewedFromId: sub.renewedFromId,
    createdAt: sub.createdAt,
  };
}

export const visitInclude = {
  member: { select: { id: true, name: true, relation: true, age: true, dob: true, gender: true, address: true, lat: true, lng: true, phone: true, photoUrl: true } },
  staff: { select: { id: true, staffType: true, profilePicUrl: true, user: { select: { name: true, phone: true } } } },
  reports: { select: { id: true, title: true, type: true, createdAt: true } },
} satisfies Prisma.SubscriptionVisitInclude;

export type VisitWithParts = Prisma.SubscriptionVisitGetPayload<{ include: typeof visitInclude }>;

/**
 * Only the patient ever sees the OTPs: they read them out to the provider at
 * the door, which is the proof the visit happened. The start OTP shows until
 * the visit starts, the completion OTP only once it is under way.
 */
/** Services the care team arranges on the patient's behalf rather than visiting. */
export const isCoordinated = (type: string) => type === 'HOSPITAL_APPOINTMENT';

export const COORDINATION_STAGES = ['RECEIVED', 'COORDINATING', 'SLOT_CONFIRMED', 'CONFIRMED'] as const;
export type CoordinationStage = (typeof COORDINATION_STAGES)[number];

export function serializeVisit(v: VisitWithParts, audience: Audience) {
  return {
    id: v.id,
    visitNumber: v.visitNumber,
    reference: visitRef(v.visitNumber),
    subscriptionId: v.subscriptionId,
    type: v.type,
    label: v.label,
    status: v.status,
    scheduledAt: v.scheduledAt,
    timeSlot: v.timeSlot,
    patientNotes: v.patientNotes,
    details: v.details,
    member: v.member,
    provider: v.staff ? { staffId: v.staff.id, name: v.staff.user.name, phone: v.staff.user.phone, photoUrl: v.staff.profilePicUrl, staffType: v.staff.staffType } : null,
    // Visits start without an OTP; the patient shares the completion OTP when
    // the visit is done. Hospital appointments have no OTP at all.
    startOtp: undefined,
    completionOtp:
      audience === 'PATIENT' && !isCoordinated(v.type) && ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'].includes(v.status) ? v.completionOtp : undefined,
    otpRequired: !isCoordinated(v.type),
    otpLocked: v.otpAttempts >= 5,
    onTheWayAt: v.onTheWayAt,
    arrivedAt: v.arrivedAt,
    startedAt: v.startedAt,
    completedAt: v.completedAt,
    providerNotes: v.providerNotes,
    vitals: v.vitals,
    cancelReason: v.cancelReason,
    cancelledBy: v.cancelledBy,
    requestedBy: v.requestedBy,
    reports: v.reports,
    createdAt: v.createdAt,
  };
}

export function serializeReport(r: Prisma.SubscriptionReportGetPayload<{ include: { member: { select: { id: true; name: true; relation: true } }; staff: { select: { id: true; staffType: true; user: { select: { name: true } } } } } }>) {
  return {
    id: r.id,
    subscriptionId: r.subscriptionId,
    member: r.member,
    visitId: r.visitId,
    type: r.type,
    title: r.title,
    summary: r.summary,
    vitals: r.vitals,
    recommendations: r.recommendations,
    fileUrl: r.fileUrl,
    fileName: r.fileName,
    uploadedBy: r.staff ? { staffId: r.staff.id, name: r.staff.user.name, staffType: r.staff.staffType } : { name: r.uploadedByRole === 'ADMIN' ? 'Docnity Care Team' : 'Care team' },
    uploadedByRole: r.uploadedByRole,
    createdAt: r.createdAt,
  };
}

export const reportInclude = {
  member: { select: { id: true, name: true, relation: true } },
  staff: { select: { id: true, staffType: true, user: { select: { name: true } } } },
} satisfies Prisma.SubscriptionReportInclude;

export type { PatientSubscriptionStatus };

// ── Hospital coordination & visit timelines ─────────────────────────────────

const STAGE_TEXT: Record<string, { title: string; note: string }> = {
  RECEIVED: { title: 'Request received', note: 'Your appointment request has been received.' },
  COORDINATING: { title: 'Care manager is coordinating', note: 'Our care manager is calling the hospital for slot availability.' },
  SLOT_CONFIRMED: { title: 'Slot confirmed with hospital', note: 'The appointment has been booked with the hospital.' },
  CONFIRMED: { title: 'Appointment confirmed', note: 'Details are shared below.' },
  COMPLETED: { title: 'Appointment completed', note: 'Your appointment is done.' },
};

type Stage = { key: string; at: string; note?: string | null };

/**
 * Moves a hospital appointment through its stages: the care team calls the
 * hospital (COORDINATING), confirms a slot with its details (CONFIRMED), and
 * closes it once the appointment has happened (COMPLETED, which uses the unit).
 */
export async function coordinateVisit(
  visitId: string,
  input: {
    stage: 'COORDINATING' | 'CONFIRMED' | 'COMPLETED';
    note?: string | null;
    confirmed?: { date: string; time?: string | null; doctor?: string | null; department?: string | null; hospital: string; address?: string | null; instructions?: string | null };
  },
  actor: { role: string; id: string; staffId?: string | null },
) {
  const updated = await prisma.$transaction(async (tx) => {
    const visit = await tx.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    if (!isCoordinated(visit.type)) throw new BadRequestError('Only hospital appointments are coordinated.');
    if (!['REQUESTED', 'SCHEDULED'].includes(visit.status)) throw new BadRequestError('This request is already closed.');
    const details: Record<string, unknown> = { ...((visit.details as Record<string, unknown> | null) ?? {}) };
    const stages: Stage[] = Array.isArray(details.stages) ? [...(details.stages as Stage[])] : [];
    const now = new Date().toISOString();
    const push = (key: string, note?: string | null) => {
      if (!stages.some((s) => s.key === key)) stages.push({ key, at: now, note: note ?? STAGE_TEXT[key]?.note });
    };
    const data: Prisma.SubscriptionVisitUncheckedUpdateInput = {};
    if (actor.staffId && !visit.staffId) data.staffId = actor.staffId;

    if (input.stage === 'COORDINATING') {
      push('COORDINATING', input.note);
    } else if (input.stage === 'CONFIRMED') {
      const c = input.confirmed;
      if (!c?.hospital?.trim() || !c.date) throw new BadRequestError('Add the hospital and the appointment date.');
      const at = new Date(c.date);
      if (Number.isNaN(at.getTime())) throw new BadRequestError('The appointment date is not valid.');
      push('COORDINATING');
      push('SLOT_CONFIRMED');
      push('CONFIRMED', input.note);
      details.confirmed = { ...c, date: at.toISOString() };
      data.scheduledAt = at;
      data.timeSlot = c.time ?? visit.timeSlot;
      data.status = 'SCHEDULED';
    } else {
      if (visit.status !== 'SCHEDULED' || !details.confirmed) throw new BadRequestError('Confirm the appointment before closing it.');
      push('COMPLETED', input.note);
      data.status = 'COMPLETED';
      data.completedAt = new Date();
      await consumeReservation(tx, visit.entitlementId);
    }
    details.stages = stages;
    data.details = details as Prisma.InputJsonValue;
    const v = await tx.subscriptionVisit.update({ where: { id: visitId }, data });
    const title = input.stage === 'COORDINATING' ? 'Care manager is coordinating' : input.stage === 'CONFIRMED' ? 'Hospital appointment confirmed' : 'Hospital appointment completed';
    const c = input.confirmed;
    await logEvent(tx, visit.subscriptionId, {
      type: `HOSPITAL_${input.stage}`,
      title,
      description: input.note ?? (c ? `${c.hospital}${c.doctor ? ` · ${c.doctor}` : ''}` : undefined),
      actorRole: actor.role,
      actorId: actor.id,
      meta: { visitId },
    });
    const sub = await tx.patientSubscription.findUniqueOrThrow({ where: { id: visit.subscriptionId }, select: { patientId: true } });
    return { v, patientId: sub.patientId, title };
  });
  const c = input.confirmed;
  void notifyPatient(
    updated.patientId,
    updated.title,
    input.stage === 'CONFIRMED' && c
      ? `${c.hospital} · ${fmtDate(new Date(c.date))}${c.time ? `, ${c.time}` : ''}`
      : input.note ?? STAGE_TEXT[input.stage]?.note ?? 'Your hospital appointment was updated.',
    { type: 'SUBSCRIPTION_VISIT', subscriptionId: updated.v.subscriptionId, visitId },
  );
  return updated.v;
}

/**
 * A visit with the steps it has been through, for the visit-detail screens.
 * Home visits: requested → provider assigned → started → completed.
 * Hospital appointments: the coordination stages.
 */
export async function visitTimeline(visit: VisitWithParts, audience: Audience) {
  const events = await prisma.subscriptionEvent.findMany({
    where: { subscriptionId: visit.subscriptionId, meta: { path: ['visitId'], equals: visit.id } },
    orderBy: { createdAt: 'asc' },
  });
  const reports = await prisma.subscriptionReport.findMany({ where: { visitId: visit.id }, include: reportInclude, orderBy: { createdAt: 'desc' } });
  const details = (visit.details as Record<string, unknown> | null) ?? {};
  const closedBad = visit.status === 'CANCELLED' || visit.status === 'MISSED';
  type Step = { key: string; title: string; description: string | null; at: Date | string | null; done: boolean };
  let steps: Step[];
  if (isCoordinated(visit.type)) {
    const stages = (Array.isArray(details.stages) ? details.stages : []) as Stage[];
    steps = [...COORDINATION_STAGES, 'COMPLETED'].map((k) => {
      const s = stages.find((x) => x.key === k);
      const text = STAGE_TEXT[k];
      return { key: k, title: text.title, description: s ? s.note ?? text.note : null, at: s?.at ?? null, done: !!s };
    });
  } else {
    const assigned = events.find((e) => e.type === 'PROVIDER_ASSIGNED' || e.type === 'VISIT_UPDATED' || e.type === 'VISIT_BOOKED');
    steps = [
      { key: 'REQUESTED', title: 'Visit requested', description: `For ${visit.member.name}${visit.timeSlot ? ` · ${visit.timeSlot}` : ''}`, at: visit.createdAt, done: true },
      {
        key: 'ASSIGNED',
        title: visit.staff ? `${visit.staff.user.name} assigned` : 'Assigning a provider',
        description: visit.staff ? 'Your provider is confirmed.' : 'Your care team is confirming the provider.',
        at: visit.staff ? assigned?.createdAt ?? visit.createdAt : null,
        done: !!visit.staff,
      },
      { key: 'ON_THE_WAY', title: 'On the way', description: visit.onTheWayAt ? 'Your provider set off. Follow them live.' : null, at: visit.onTheWayAt, done: !!visit.onTheWayAt },
      { key: 'ARRIVED', title: 'Arrived', description: visit.arrivedAt ? 'Your provider is at the door.' : null, at: visit.arrivedAt, done: !!visit.arrivedAt },
      { key: 'STARTED', title: 'Visit started', description: visit.startedAt ? 'Care is under way.' : null, at: visit.startedAt, done: !!visit.startedAt },
      { key: 'COMPLETED', title: 'Visit completed', description: visit.completedAt ? visit.providerNotes ?? 'Completion OTP verified.' : null, at: visit.completedAt, done: !!visit.completedAt },
    ];
  }
  if (closedBad) steps.push({ key: visit.status, title: visit.status === 'CANCELLED' ? 'Cancelled' : 'Missed', description: visit.cancelReason, at: visit.updatedAt, done: true });
  return {
    visit: serializeVisit(visit, audience),
    steps,
    request: isCoordinated(visit.type)
      ? { hospital: details.hospital ?? null, speciality: details.speciality ?? null, doctor: details.doctor ?? null, notes: visit.patientNotes }
      : null,
    confirmed: (details.confirmed as Record<string, unknown> | undefined) ?? null,
    activity: events.map((e) => ({ id: e.id, type: e.type, title: e.title, description: e.description, createdAt: e.createdAt })),
    reports: reports.map(serializeReport),
  };
}

/**
 * Tells the back office a subscriber asked for a visit, so someone confirms
 * the provider, time and address. Opens the visit desk from the notification.
 */
async function notifyAdminsOfRequest(visitId: string) {
  try {
    const v = await prisma.subscriptionVisit.findUnique({
      where: { id: visitId },
      select: {
        id: true, visitNumber: true, label: true, type: true, status: true, scheduledAt: true, timeSlot: true, staffId: true,
        member: { select: { name: true, relation: true, lat: true, lng: true, address: true } },
        subscription: { select: { id: true, subscriptionNumber: true, patient: { select: { user: { select: { name: true, phone: true } } } } } },
      },
    });
    if (!v) return;
    const who = v.subscription.patient.user.name ?? 'A subscriber';
    const when = `${fmtDate(v.scheduledAt)}${v.timeSlot ? `, ${v.timeSlot}` : ''}`;
    const gaps = [!v.staffId ? 'needs a provider' : null, v.member.lat == null || v.member.lng == null ? 'no map location' : null].filter(Boolean).join(' · ');
    await notifyAdmins({
      eventKey: 'care.visit_requested',
      title: `${v.label} requested`,
      message: `${who} requested ${v.label} for ${v.member.name} (${v.member.relation}) on ${when}.${gaps ? ` ${gaps[0].toUpperCase()}${gaps.slice(1)}.` : ''}`,
      entityType: 'SubscriptionVisit',
      entityId: v.id,
      reference: visitRef(v.visitNumber),
      data: {
        subscriptionId: v.subscription.id,
        subscription: subscriptionRef(v.subscription.subscriptionNumber),
        patientName: who,
        patientPhone: v.subscription.patient.user.phone,
        member: v.member.name,
        type: v.type,
        scheduledAt: v.scheduledAt.toISOString(),
        address: v.member.address,
        needsProvider: !v.staffId,
        needsLocation: v.member.lat == null || v.member.lng == null,
      },
      dedupeKey: `care.visit_requested:${v.id}`,
    });
  } catch {
    // A notification must never break the booking itself.
  }
}

export async function notifyAdminsOfPatientCancel(visitId: string, reason?: string | null) {
  try {
    const v = await prisma.subscriptionVisit.findUnique({
      where: { id: visitId },
      select: { id: true, visitNumber: true, label: true, member: { select: { name: true } }, subscription: { select: { id: true, patient: { select: { user: { select: { name: true } } } } } } },
    });
    if (!v) return;
    await notifyAdmins({
      eventKey: 'care.visit_cancelled',
      title: `${v.label} cancelled by family`,
      message: `${v.subscription.patient.user.name ?? 'The subscriber'} cancelled ${v.label} for ${v.member.name}.${reason ? ` Reason: ${reason}` : ''}`,
      entityType: 'SubscriptionVisit',
      entityId: v.id,
      reference: visitRef(v.visitNumber),
      data: { subscriptionId: v.subscription.id },
      dedupeKey: `care.visit_cancelled:${v.id}`,
    });
  } catch {
    // Best effort.
  }
}

import {
  PatientSubscriptionStatus,
  Prisma,
  SubscriptionBenefitType,
  SubscriptionBillingCycle,
  SubscriptionOfferType,
  SubscriptionProviderRole,
  SubscriptionReportType,
  StaffType,
  SubscriptionVisitStatus,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { serializableTransaction } from '../../utils/serializable-transaction';
import { CYCLE_MONTHS, addMonths, newOtp, num, round2, snapshotBenefits } from './subscriptions.core';
import {
  ContactInput,
  MemberInput,
  activate,
  bookVisit,
  cancelVisit,
  consumeReservation,
  coordinateVisit,
  contactData,
  createSubscription,
  detailInclude,
  ensureEntitlements,
  loadPlan,
  logEvent,
  memberData,
  notifyPatient,
  notifyStaff,
  planInclude,
  quoteFor,
  reportInclude,
  serializePlan,
  serializeReport,
  serializeSubscription,
  serializeVisit,
  visitInclude,
} from './subscriptions.engine';
import { SubscriptionsService, closeSubscription } from './subscriptions.service';

export interface PlanInput {
  code: string;
  name: string;
  category?: string;
  tagline?: string | null;
  description?: string | null;
  badge?: string | null;
  theme?: string;
  iconKey?: string | null;
  imageUrl?: string | null;
  maxMembers: number;
  gstPercent?: number;
  highlights?: string[];
  exclusions?: string[];
  terms?: string | null;
  isActive?: boolean;
  isPublic?: boolean;
  isFeatured?: boolean;
  sortOrder?: number;
  prices: { billingCycle: SubscriptionBillingCycle; price: number; strikePrice?: number | null; isActive?: boolean }[];
  benefits: {
    billingCycle: SubscriptionBillingCycle;
    type: SubscriptionBenefitType;
    label: string;
    description?: string | null;
    quantity?: number | null;
    resetEvery?: 'CYCLE' | 'MONTH';
    frequencyLabel?: string | null;
    perMember?: boolean;
    requiresVisit?: boolean;
    providerRole?: SubscriptionProviderRole | null;
  }[];
}

export interface OfferInput {
  code?: string | null;
  title: string;
  description?: string | null;
  discountType: SubscriptionOfferType;
  value: number;
  maxDiscount?: number | null;
  planIds?: string[];
  billingCycles?: SubscriptionBillingCycle[];
  validFrom?: string | null;
  validTo?: string | null;
  usageLimit?: number | null;
  perUserLimit?: number | null;
  firstTimeOnly?: boolean;
  isActive?: boolean;
}

/** Staff types that can fill each care-team role. */
const ROLE_STAFF: Record<SubscriptionProviderRole, StaffType[]> = {
  DOCTOR: ['DOCTOR'],
  NURSE: ['NURSE'],
  CARE_MANAGER: ['NURSE', 'CARETAKER', 'DOCTOR', 'PHYSIOTHERAPIST'],
  PHYSIOTHERAPIST: ['PHYSIOTHERAPIST'],
  CARETAKER: ['CARETAKER', 'NURSE'],
  LAB_TECHNICIAN: ['LAB_TECHNICIAN'],
};

/**
 * The back office for care subscriptions. Every route here sits under
 * /subscriptions/admin, which the access-control map ties to the
 * "subscriptions" module: view needs READ, any change WRITE, and deletes the
 * role's delete grant as well.
 */
export class SubscriptionsAdminService {
  // ── Plans ─────────────────────────────────────────────────────────────────

  static async listPlans() {
    const plans = await prisma.subscriptionPlan.findMany({ include: planInclude, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
    const counts = await prisma.patientSubscription.groupBy({ by: ['planId'], where: { status: 'ACTIVE' }, _count: { _all: true } });
    return plans.map((p) => ({ ...serializePlan(p), activeSubscribers: counts.find((c) => c.planId === p.id)?._count._all ?? 0 }));
  }

  private static validatePlan(input: PlanInput) {
    if (!input.prices.length) throw new BadRequestError('Add at least one price (monthly or yearly).');
    const cycles = new Set(input.prices.map((p) => p.billingCycle));
    if (cycles.size !== input.prices.length) throw new BadRequestError('Each billing cycle can have only one price.');
    for (const p of input.prices) {
      if (p.strikePrice != null && p.strikePrice < p.price) throw new BadRequestError('The struck-through price must be higher than the selling price.');
    }
    // Each billing cycle stands on its own: its own services and quantities.
    for (const p of input.prices) {
      const label = p.billingCycle.replace('_', ' ').toLowerCase();
      const list = input.benefits.filter((b) => b.billingCycle === p.billingCycle);
      if (!list.length) throw new BadRequestError(`Add the services included in the ${label} plan.`);
      const keys = new Set(list.map((b) => `${b.type}|${b.label.trim().toLowerCase()}`));
      if (keys.size !== list.length) throw new BadRequestError(`Two ${label} services have the same type and name.`);
    }
    if (input.benefits.some((b) => !cycles.has(b.billingCycle))) throw new BadRequestError('Some services belong to a billing cycle that is not sold. Remove them or turn that cycle on.');
  }

  private static planData(input: PlanInput) {
    return {
      code: input.code.trim().toLowerCase(),
      name: input.name.trim(),
      category: input.category ?? 'ELDERLY_CARE',
      tagline: input.tagline ?? null,
      description: input.description ?? null,
      badge: input.badge ?? null,
      theme: input.theme ?? 'teal',
      iconKey: input.iconKey ?? null,
      imageUrl: input.imageUrl ?? null,
      maxMembers: input.maxMembers,
      gstPercent: input.gstPercent ?? 18,
      highlights: (input.highlights ?? []) as Prisma.InputJsonValue,
      exclusions: (input.exclusions ?? []) as Prisma.InputJsonValue,
      terms: input.terms ?? null,
      isActive: input.isActive ?? true,
      isPublic: input.isPublic ?? true,
      isFeatured: input.isFeatured ?? false,
      sortOrder: input.sortOrder ?? 0,
    };
  }

  private static children(input: PlanInput) {
    return {
      prices: input.prices.map((p) => ({ billingCycle: p.billingCycle, price: p.price, strikePrice: p.strikePrice ?? null, isActive: p.isActive ?? true })),
      benefits: input.benefits.map((b, i) => ({
        billingCycle: b.billingCycle,
        type: b.type,
        label: b.label.trim(),
        description: b.description ?? null,
        quantity: b.quantity ?? null,
        resetEvery: b.resetEvery ?? 'CYCLE',
        frequencyLabel: b.frequencyLabel ?? null,
        perMember: !!b.perMember,
        requiresVisit: b.requiresVisit ?? true,
        providerRole: b.providerRole ?? null,
        sortOrder: i,
      })),
    };
  }

  static async createPlan(input: PlanInput) {
    this.validatePlan(input);
    const exists = await prisma.subscriptionPlan.findUnique({ where: { code: input.code.trim().toLowerCase() } });
    if (exists) throw new ConflictError('A plan with this code already exists.');
    const c = this.children(input);
    const plan = await prisma.subscriptionPlan.create({
      data: { ...this.planData(input), prices: { create: c.prices }, benefits: { create: c.benefits } },
      include: planInclude,
    });
    return serializePlan(plan);
  }

  /**
   * Editing a plan changes it for new buyers only: every subscription keeps the
   * snapshot it was sold with, so replacing prices and benefits here is safe.
   */
  static async updatePlan(id: string, input: PlanInput) {
    this.validatePlan(input);
    await loadPlan(id);
    const clash = await prisma.subscriptionPlan.findFirst({ where: { code: input.code.trim().toLowerCase(), id: { not: id } } });
    if (clash) throw new ConflictError('Another plan already uses this code.');
    const c = this.children(input);
    const plan = await prisma.$transaction(async (tx) => {
      await tx.subscriptionPlanPrice.deleteMany({ where: { planId: id } });
      await tx.subscriptionPlanBenefit.deleteMany({ where: { planId: id } });
      return tx.subscriptionPlan.update({
        where: { id },
        data: { ...this.planData(input), prices: { create: c.prices }, benefits: { create: c.benefits } },
        include: planInclude,
      });
    });
    return serializePlan(plan);
  }

  static async setPlanStatus(id: string, input: { isActive?: boolean; isPublic?: boolean; isFeatured?: boolean }) {
    await loadPlan(id);
    const plan = await prisma.subscriptionPlan.update({ where: { id }, data: input, include: planInclude });
    return serializePlan(plan);
  }

  /** A plan anyone ever bought cannot be deleted (their records point at it); deactivate it instead. */
  static async deletePlan(id: string) {
    await loadPlan(id);
    const used = await prisma.patientSubscription.count({ where: { planId: id } });
    if (used > 0) throw new ConflictError(`This plan has ${used} subscription${used === 1 ? '' : 's'}. Deactivate it instead of deleting.`);
    await prisma.subscriptionPlan.delete({ where: { id } });
    return { deleted: true };
  }

  static async duplicatePlan(id: string) {
    const plan = await loadPlan(id);
    let code = `${plan.code}-copy`;
    for (let i = 2; await prisma.subscriptionPlan.findUnique({ where: { code } }); i += 1) code = `${plan.code}-copy-${i}`;
    const copy = await prisma.subscriptionPlan.create({
      data: {
        code,
        name: `${plan.name} (copy)`,
        category: plan.category,
        tagline: plan.tagline,
        description: plan.description,
        badge: plan.badge,
        theme: plan.theme,
        iconKey: plan.iconKey,
        imageUrl: plan.imageUrl,
        maxMembers: plan.maxMembers,
        gstPercent: plan.gstPercent,
        highlights: plan.highlights as Prisma.InputJsonValue,
        exclusions: plan.exclusions as Prisma.InputJsonValue,
        terms: plan.terms,
        isActive: false,
        isPublic: plan.isPublic,
        sortOrder: plan.sortOrder + 1,
        prices: { create: plan.prices.map((p) => ({ billingCycle: p.billingCycle, price: p.price, strikePrice: p.strikePrice, isActive: p.isActive })) },
        benefits: {
          create: plan.benefits.map((b) => ({
            billingCycle: b.billingCycle, type: b.type, label: b.label, description: b.description, quantity: b.quantity, resetEvery: b.resetEvery, frequencyLabel: b.frequencyLabel,
            perMember: b.perMember, requiresVisit: b.requiresVisit, providerRole: b.providerRole, sortOrder: b.sortOrder,
          })),
        },
      },
      include: planInclude,
    });
    return serializePlan(copy);
  }

  // ── Offers ────────────────────────────────────────────────────────────────

  static async listOffers() {
    const offers = await prisma.subscriptionOffer.findMany({ orderBy: { createdAt: 'desc' } });
    return offers.map((o) => ({ ...o, value: num(o.value), maxDiscount: o.maxDiscount === null ? null : num(o.maxDiscount) }));
  }

  private static offerData(input: OfferInput) {
    if (input.discountType === 'PERCENTAGE' && (input.value <= 0 || input.value > 100)) throw new BadRequestError('A percentage must be between 1 and 100.');
    if (input.discountType === 'FLAT' && input.value <= 0) throw new BadRequestError('The discount must be more than zero.');
    if (input.validFrom && input.validTo && new Date(input.validTo) <= new Date(input.validFrom)) throw new BadRequestError('The end date must be after the start date.');
    return {
      code: input.code?.trim() ? input.code.trim().toUpperCase() : null,
      title: input.title.trim(),
      description: input.description ?? null,
      discountType: input.discountType,
      value: input.value,
      maxDiscount: input.maxDiscount ?? null,
      planIds: (input.planIds ?? []) as Prisma.InputJsonValue,
      billingCycles: (input.billingCycles ?? []) as Prisma.InputJsonValue,
      validFrom: input.validFrom ? new Date(input.validFrom) : null,
      validTo: input.validTo ? new Date(input.validTo) : null,
      usageLimit: input.usageLimit ?? null,
      perUserLimit: input.perUserLimit === undefined ? 1 : input.perUserLimit,
      firstTimeOnly: !!input.firstTimeOnly,
      isActive: input.isActive ?? true,
    };
  }

  static async createOffer(input: OfferInput) {
    const data = this.offerData(input);
    if (data.code && (await prisma.subscriptionOffer.findUnique({ where: { code: data.code } }))) throw new ConflictError('An offer with this code already exists.');
    return prisma.subscriptionOffer.create({ data });
  }

  static async updateOffer(id: string, input: OfferInput) {
    const data = this.offerData(input);
    if (!(await prisma.subscriptionOffer.findUnique({ where: { id } }))) throw new NotFoundError('Offer not found.');
    if (data.code && (await prisma.subscriptionOffer.findFirst({ where: { code: data.code, id: { not: id } } }))) throw new ConflictError('Another offer uses this code.');
    return prisma.subscriptionOffer.update({ where: { id }, data });
  }

  static async setOfferStatus(id: string, isActive: boolean) {
    if (!(await prisma.subscriptionOffer.findUnique({ where: { id } }))) throw new NotFoundError('Offer not found.');
    return prisma.subscriptionOffer.update({ where: { id }, data: { isActive } });
  }

  static async deleteOffer(id: string) {
    if (!(await prisma.subscriptionOffer.findUnique({ where: { id } }))) throw new NotFoundError('Offer not found.');
    // Subscriptions keep the code they used (offerCode); the link is nulled.
    await prisma.subscriptionOffer.delete({ where: { id } });
    return { deleted: true };
  }

  // ── Subscriptions ─────────────────────────────────────────────────────────

  static async overview() {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const in7 = new Date(now.getTime() + 7 * 86_400_000);
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const [byStatus, active, paidThisMonth, renewals, unassignedVisits, todayVisits, members] = await Promise.all([
      prisma.patientSubscription.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.patientSubscription.findMany({ where: { status: 'ACTIVE' }, select: { totalAmount: true, gstAmount: true, billingCycle: true, planId: true } }),
      prisma.patientSubscription.aggregate({ where: { paidAt: { gte: monthStart }, paymentStatus: { in: ['PAID', 'OFFLINE_PAID'] } }, _sum: { totalAmount: true }, _count: { _all: true } }),
      prisma.patientSubscription.count({ where: { status: 'ACTIVE', endDate: { gte: now, lte: in7 } } }),
      prisma.subscriptionVisit.count({ where: { status: 'REQUESTED' } }),
      prisma.subscriptionVisit.count({ where: { scheduledAt: { gte: startOfDay, lt: new Date(startOfDay.getTime() + 86_400_000) }, status: { in: ['SCHEDULED', 'IN_PROGRESS', 'COMPLETED'] } } }),
      prisma.subscriptionMember.count({ where: { isActive: true, subscription: { status: 'ACTIVE' } } }),
    ]);
    // Monthly recurring revenue: each active subscription's pre-tax price spread over its months.
    const mrr = round2(active.reduce((s, a) => s + (num(a.totalAmount) - num(a.gstAmount)) / CYCLE_MONTHS[a.billingCycle], 0));
    return {
      statusCounts: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      activeSubscriptions: active.length,
      coveredMembers: members,
      mrr,
      revenueThisMonth: num(paidThisMonth._sum.totalAmount),
      salesThisMonth: paidThisMonth._count._all,
      renewalsDueIn7Days: renewals,
      visitsAwaitingAssignment: unassignedVisits,
      visitsToday: todayVisits,
      cycleSplit: {
        MONTHLY: active.filter((a) => a.billingCycle === 'MONTHLY').length,
        QUARTERLY: active.filter((a) => a.billingCycle === 'QUARTERLY').length,
        HALF_YEARLY: active.filter((a) => a.billingCycle === 'HALF_YEARLY').length,
        YEARLY: active.filter((a) => a.billingCycle === 'YEARLY').length,
      },
    };
  }

  static async list(query: { status?: string; planId?: string; q?: string; page?: number; limit?: number; source?: string; expiring?: string; autoRenew?: string | boolean }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const q = query.q?.trim();
    const num_ = q && /^(sub-?)?\d+$/i.test(q) ? Number(q.replace(/\D/g, '')) : null;
    const hiddenStatuses: PatientSubscriptionStatus[] = ['ABANDONED', 'CANCELLED'];
    const requestedHiddenStatus = hiddenStatuses.includes(query.status as PatientSubscriptionStatus);
    const where: Prisma.PatientSubscriptionWhereInput = {
      ...(requestedHiddenStatus
        ? { status: { in: [] } }
        : query.status && query.status !== 'ALL'
          ? { status: query.status as PatientSubscriptionStatus }
          : { status: { notIn: hiddenStatuses } }),
      ...(query.planId ? { planId: query.planId } : {}),
      ...(query.autoRenew === true || query.autoRenew === 'true' ? { autoRenew: true } : {}),
      ...(query.source ? { source: query.source as never } : {}),
      ...(query.expiring ? { status: 'ACTIVE', endDate: { lte: new Date(Date.now() + Number(query.expiring) * 86_400_000) } } : {}),
      ...(q
        ? {
            OR: [
              ...(num_ ? [{ subscriptionNumber: num_ }] : []),
              { patient: { user: { name: { contains: q, mode: 'insensitive' } } } },
              { patient: { user: { phone: { contains: q } } } },
              { members: { some: { name: { contains: q, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.patientSubscription.findMany({ where, include: detailInclude, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      prisma.patientSubscription.count({ where }),
    ]);
    return {
      items: rows.map((r) => serializeSubscription(r, 'ADMIN')),
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    };
  }

  static async detail(id: string) {
    return SubscriptionsService.buildDashboard(id, 'ADMIN');
  }

  /**
   * Gives an existing patient a plan from the back office: bought over the
   * phone and paid offline, complimentary, or left pending for the patient to
   * pay in their app. The care team can be assigned in the same step.
   */
  static async assign(
    actorUserId: string,
    input: {
      patientId: string;
      planId: string;
      billingCycle: SubscriptionBillingCycle;
      paymentMode: 'OFFLINE_PAID' | 'WAIVED' | 'PAY_IN_APP';
      paymentMethod?: string | null;
      paymentReference?: string | null;
      offerCode?: string | null;
      extraDiscount?: number;
      startDate?: string | null;
      autoRenew?: boolean;
      members: MemberInput[];
      contacts?: ContactInput[];
      providers?: { staffId: string; role: SubscriptionProviderRole }[];
      notes?: string | null;
    },
  ) {
    const patient = await prisma.patientProfile.findUnique({ where: { id: input.patientId }, include: { user: { select: { status: true } } } });
    if (!patient) throw new NotFoundError('Patient not found.');
    const plan = await loadPlan(input.planId);
    if (!plan.isActive) throw new BadRequestError('This plan is inactive. Activate it before assigning.');
    const quote = await quoteFor({ plan, cycle: input.billingCycle, offerCode: input.offerCode, patientId: patient.id, extraDiscount: input.extraDiscount, skipAutoOffer: true });
    if (input.paymentMode === 'OFFLINE_PAID' && !input.paymentReference?.trim()) throw new BadRequestError('Add the receipt or transaction reference for an offline payment.');
    for (const p of input.providers ?? []) await this.assertStaffFits(p.staffId, p.role);

    const start = input.startDate ? new Date(input.startDate) : null;
    const sub = await prisma.$transaction(async (tx) => {
      const created = await createSubscription(tx, {
        patientId: patient.id,
        plan,
        quote,
        source: 'ADMIN_ASSIGNED',
        members: input.members,
        contacts: input.contacts,
        autoRenew: input.autoRenew,
        assignedByUserId: actorUserId,
        adminNotes: input.notes,
      });
      await logEvent(tx, created.id, { type: 'ASSIGNED', title: 'Plan assigned by Docnity', description: input.notes ?? undefined, actorRole: 'ADMIN', actorId: actorUserId });
      for (const p of input.providers ?? []) {
        await tx.subscriptionProviderAssignment.create({ data: { subscriptionId: created.id, staffId: p.staffId, role: p.role, assignedByUserId: actorUserId } });
      }
      if (input.paymentMode !== 'PAY_IN_APP' || num(created.totalAmount) < 1) {
        await activate(tx, created.id, {
          status: input.paymentMode === 'OFFLINE_PAID' ? 'OFFLINE_PAID' : 'WAIVED',
          method: input.paymentMode === 'OFFLINE_PAID' ? input.paymentMethod ?? 'OFFLINE' : 'COMPLIMENTARY',
          reference: input.paymentReference ?? null,
          startDate: start,
          actorRole: 'ADMIN',
          actorId: actorUserId,
        });
      }
      return created;
    });

    const fresh = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: sub.id } });
    if (fresh.status === 'ACTIVE') void SubscriptionsService.afterActivation(sub.id);
    else void notifyPatient(patient.id, `${plan.name} is ready for you`, 'Docnity has set up a care plan for you. Open My Bookings → Care Plans to complete payment.', { type: 'SUBSCRIPTION_PENDING', subscriptionId: sub.id });
    for (const p of input.providers ?? []) void notifyStaff(p.staffId, 'New care plan assigned', `You have been added to a ${plan.name} care team.`, { type: 'SUBSCRIPTION_ASSIGNED', subscriptionId: sub.id });
    return this.detail(sub.id);
  }

  static async update(actorUserId: string, id: string, input: { autoRenew?: boolean; adminNotes?: string | null; endDate?: string | null; status?: 'ACTIVE' | 'PAUSED' }) {
    const sub = await prisma.patientSubscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundError('Subscription not found.');
    const data: Prisma.PatientSubscriptionUpdateInput = {};
    const notes: string[] = [];
    if (input.autoRenew !== undefined) { data.autoRenew = input.autoRenew; notes.push(`auto-renew ${input.autoRenew ? 'on' : 'off'}`); }
    if (input.adminNotes !== undefined) data.adminNotes = input.adminNotes;
    if (input.endDate) {
      const end = new Date(input.endDate);
      if (!sub.startDate || end <= sub.startDate) throw new BadRequestError('The end date must be after the start date.');
      data.endDate = end;
      notes.push(`validity changed to ${end.toDateString()}`);
    }
    if (input.status && input.status !== sub.status) {
      if (!['ACTIVE', 'PAUSED'].includes(sub.status)) throw new BadRequestError('Only an active or paused plan can be paused or resumed.');
      data.status = input.status;
      notes.push(input.status === 'PAUSED' ? 'paused' : 'resumed');
    }
    await prisma.patientSubscription.update({ where: { id }, data });
    if (notes.length) await logEvent(prisma, id, { type: 'ADMIN_UPDATE', title: 'Plan updated by Docnity', description: notes.join(', '), actorRole: 'ADMIN', actorId: actorUserId });
    return this.detail(id);
  }

  /** Marks a pending (pay-in-app) subscription as paid offline, or waives it. */
  static async recordPayment(actorUserId: string, id: string, input: { mode: 'OFFLINE_PAID' | 'WAIVED'; method?: string | null; reference?: string | null; startDate?: string | null }) {
    const sub = await prisma.patientSubscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundError('Subscription not found.');
    if (sub.status !== 'PENDING_PAYMENT') throw new BadRequestError('This subscription is not awaiting payment.');
    if (input.mode === 'OFFLINE_PAID' && !input.reference?.trim()) throw new BadRequestError('Add the receipt or transaction reference.');
    const ok = await prisma.$transaction((tx) =>
      activate(tx, id, { status: input.mode, method: input.method ?? (input.mode === 'WAIVED' ? 'COMPLIMENTARY' : 'OFFLINE'), reference: input.reference ?? null, startDate: input.startDate ? new Date(input.startDate) : null, actorRole: 'ADMIN', actorId: actorUserId }),
    );
    if (!ok) throw new ConflictError('This subscription was activated by another payment.');
    void SubscriptionsService.afterActivation(id);
    return this.detail(id);
  }

  static async cancel(actorUserId: string, id: string, reason: string) {
    const sub = await prisma.patientSubscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundError('Subscription not found.');
    if (sub.status === 'PENDING_PAYMENT') {
      await prisma.patientSubscription.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason } });
      await logEvent(prisma, id, { type: 'CANCELLED', title: 'Plan cancelled', description: reason, actorRole: 'ADMIN', actorId: actorUserId });
    } else {
      if (!['ACTIVE', 'PAUSED'].includes(sub.status)) throw new BadRequestError('This plan is not active.');
      await closeSubscription(id, { status: 'CANCELLED', reason, actorRole: 'ADMIN', actorId: actorUserId });
    }
    void notifyPatient(sub.patientId, 'Care plan cancelled', reason, { type: 'SUBSCRIPTION_CANCELLED', subscriptionId: id });
    return this.detail(id);
  }

  // ── Members & contacts (admin) ───────────────────────────────────────────

  static async addMember(actorUserId: string, id: string, input: MemberInput) {
    const sub = await prisma.patientSubscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundError('Subscription not found.');
    await serializableTransaction(async (tx) => {
      const count = await tx.subscriptionMember.count({ where: { subscriptionId: id, isActive: true } });
      if (count >= sub.maxMembers) throw new BadRequestError(`This plan covers up to ${sub.maxMembers} member${sub.maxMembers === 1 ? '' : 's'}.`);
      const m = await tx.subscriptionMember.create({ data: { ...memberData(input), isPrimary: count === 0, subscriptionId: id } });
      await logEvent(tx, id, { type: 'MEMBER_ADDED', title: `${m.name} added to the plan`, actorRole: 'ADMIN', actorId: actorUserId });
    });
    if (sub.status === 'ACTIVE') await ensureEntitlements(prisma, id);
    return this.detail(id);
  }

  static async updateMember(actorUserId: string, id: string, memberId: string, input: Partial<MemberInput> & { isActive?: boolean }) {
    const member = await prisma.subscriptionMember.findFirst({ where: { id: memberId, subscriptionId: id } });
    if (!member) throw new NotFoundError('Member not found.');
    if (input.isActive === true && !member.isActive) {
      const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id } });
      const count = await prisma.subscriptionMember.count({ where: { subscriptionId: id, isActive: true } });
      if (count >= sub.maxMembers) throw new BadRequestError('The plan is already at its member limit.');
    }
    const { isPrimary: _p, ...rest } = memberData({ ...(member as unknown as MemberInput), ...input, name: input.name ?? member.name });
    await prisma.subscriptionMember.update({ where: { id: memberId }, data: { ...rest, ...(input.isActive !== undefined ? { isActive: input.isActive } : {}) } });
    if (input.isActive === false) {
      const open = await prisma.subscriptionVisit.findMany({ where: { memberId, status: { in: ['REQUESTED', 'SCHEDULED'] } } });
      for (const v of open) await cancelVisit(v.id, { role: 'ADMIN', id: actorUserId, reason: 'Member removed from plan' });
      await logEvent(prisma, id, { type: 'MEMBER_REMOVED', title: `${member.name} removed from the plan`, actorRole: 'ADMIN', actorId: actorUserId });
    }
    return this.detail(id);
  }

  static async addContact(id: string, input: ContactInput) {
    await prisma.subscriptionContact.create({ data: { ...contactData(input), subscriptionId: id } });
    return this.detail(id);
  }

  static async removeContact(id: string, contactId: string) {
    const r = await prisma.subscriptionContact.deleteMany({ where: { id: contactId, subscriptionId: id } });
    if (!r.count) throw new NotFoundError('Contact not found.');
    return this.detail(id);
  }

  // ── Care team ─────────────────────────────────────────────────────────────

  private static async assertStaffFits(staffId: string, role: SubscriptionProviderRole) {
    const staff = await prisma.staffProfile.findUnique({ where: { id: staffId }, include: { user: { select: { status: true, name: true } } } });
    if (!staff) throw new NotFoundError('Provider not found.');
    if (staff.verificationStatus !== 'APPROVED') throw new BadRequestError(`${staff.user.name} is not an approved provider yet.`);
    if (!ROLE_STAFF[role].includes(staff.staffType)) throw new BadRequestError(`A ${staff.staffType.toLowerCase().replace('_', ' ')} cannot be assigned as ${role.toLowerCase().replace('_', ' ')}.`);
    return staff;
  }

  static async assignProvider(actorUserId: string, id: string, input: { staffId: string; role: SubscriptionProviderRole; reassignOpenVisits?: boolean }) {
    const sub = await prisma.patientSubscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundError('Subscription not found.');
    const staff = await this.assertStaffFits(input.staffId, input.role);
    await prisma.$transaction(async (tx) => {
      await tx.subscriptionProviderAssignment.upsert({
        where: { subscriptionId_staffId_role: { subscriptionId: id, staffId: input.staffId, role: input.role } },
        create: { subscriptionId: id, staffId: input.staffId, role: input.role, assignedByUserId: actorUserId },
        update: { isActive: true, removedAt: null, assignedByUserId: actorUserId, assignedAt: new Date() },
      });
      // Visits waiting for someone in this role go to the new provider.
      const benefits = ((sub.planSnapshot as { benefits?: { type: string; providerRole: string | null }[] })?.benefits ?? [])
        .filter((b) => b.providerRole === input.role).map((b) => b.type);
      if (benefits.length) {
        await tx.subscriptionVisit.updateMany({
          where: {
            subscriptionId: id,
            type: { in: benefits as SubscriptionBenefitType[] },
            ...(input.reassignOpenVisits ? { status: { in: ['REQUESTED', 'SCHEDULED'] } } : { status: 'REQUESTED' }),
          },
          data: { staffId: input.staffId, status: 'SCHEDULED' },
        });
      }
      await logEvent(tx, id, { type: 'PROVIDER_ASSIGNED', title: `${staff.user.name} assigned as ${input.role.replace('_', ' ').toLowerCase()}`, actorRole: 'ADMIN', actorId: actorUserId });
    });
    void notifyStaff(input.staffId, 'New care plan assigned', 'You have been added to a care-plan team. Open the Care Plans tab.', { type: 'SUBSCRIPTION_ASSIGNED', subscriptionId: id });
    void notifyPatient(sub.patientId, 'Your care team is updated', `${staff.user.name} is now your ${input.role.replace('_', ' ').toLowerCase()}.`, { type: 'SUBSCRIPTION_TEAM', subscriptionId: id });
    return this.detail(id);
  }

  static async removeProvider(actorUserId: string, id: string, assignmentId: string) {
    const a = await prisma.subscriptionProviderAssignment.findFirst({ where: { id: assignmentId, subscriptionId: id }, include: { staff: { include: { user: { select: { name: true } } } } } });
    if (!a) throw new NotFoundError('Assignment not found.');
    await prisma.$transaction(async (tx) => {
      await tx.subscriptionProviderAssignment.update({ where: { id: a.id }, data: { isActive: false, removedAt: new Date() } });
      // Their not-yet-started visits go back to the queue rather than silently staying with them.
      await tx.subscriptionVisit.updateMany({ where: { subscriptionId: id, staffId: a.staffId, status: 'SCHEDULED' }, data: { staffId: null, status: 'REQUESTED' } });
      await logEvent(tx, id, { type: 'PROVIDER_REMOVED', title: `${a.staff.user.name} removed from the care team`, actorRole: 'ADMIN', actorId: actorUserId });
    });
    return this.detail(id);
  }

  static async searchStaff(query: { q?: string; role?: SubscriptionProviderRole }) {
    const types = query.role ? ROLE_STAFF[query.role] : undefined;
    const q = query.q?.trim();
    const staff = await prisma.staffProfile.findMany({
      where: {
        verificationStatus: 'APPROVED',
        ...(types ? { staffType: { in: types } } : {}),
        ...(q ? { user: { OR: [{ name: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }] } } : {}),
      },
      include: { user: { select: { name: true, phone: true } }, _count: { select: { subscriptionAssignments: { where: { isActive: true } } } } },
      take: 25,
      orderBy: { rating: 'desc' },
    });
    return staff.map((s) => ({
      staffId: s.id,
      name: s.user.name,
      phone: s.user.phone,
      staffType: s.staffType,
      rating: s.rating,
      isOnline: s.isOnline,
      photoUrl: s.profilePicUrl,
      activeSubscriptions: s._count.subscriptionAssignments,
    }));
  }

  static async searchPatients(q?: string) {
    const term = q?.trim();
    if (!term || term.length < 2) return [];
    const patients = await prisma.patientProfile.findMany({
      where: { user: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }, { email: { contains: term, mode: 'insensitive' } }] } },
      include: {
        user: { select: { id: true, name: true, phone: true, email: true } },
        savedDetails: { take: 10, orderBy: { createdAt: 'desc' } },
        addresses: { take: 3 },
        _count: { select: { careSubscriptions: { where: { status: 'ACTIVE' } } } },
      },
      take: 20,
    });
    return patients.map((p) => ({
      patientId: p.id,
      userId: p.user.id,
      name: p.user.name,
      phone: p.user.phone,
      email: p.user.email,
      gender: p.gender,
      dob: p.dob,
      activeSubscriptions: p._count.careSubscriptions,
      savedPeople: p.savedDetails.map((d) => ({ name: d.name, age: d.age, gender: d.gender, phone: d.phone, relation: d.relation })),
      addresses: p.addresses,
    }));
  }

  static async quote(input: { planId: string; billingCycle: SubscriptionBillingCycle; offerCode?: string | null; patientId?: string | null; extraDiscount?: number }) {
    const plan = await loadPlan(input.planId);
    return quoteFor({ plan, cycle: input.billingCycle, offerCode: input.offerCode, patientId: input.patientId, extraDiscount: input.extraDiscount, skipAutoOffer: true });
  }

  // ── Visits ────────────────────────────────────────────────────────────────

  /**
   * The visit desk: every care-plan visit, filtered by a status pill, a
   * search and a type, with counts for every pill so the admin sees at a
   * glance what needs them. "Needs action" is anything open with no provider
   * or no map pin, which is what stops a provider from reaching the home.
   */
  static async listVisits(query: { id?: string; status?: string; q?: string; type?: string; subscriptionId?: string; staffId?: string; from?: string; to?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
    const base: Prisma.SubscriptionVisitWhereInput = {
      ...(query.id ? { id: query.id } : {}),
      ...(query.subscriptionId ? { subscriptionId: query.subscriptionId } : {}),
      ...(query.staffId ? { staffId: query.staffId } : {}),
      ...(query.type && query.type !== 'ALL' ? { type: query.type as SubscriptionBenefitType } : {}),
      ...(query.from || query.to ? { scheduledAt: { ...(query.from ? { gte: new Date(query.from) } : {}), ...(query.to ? { lte: new Date(query.to) } : {}) } } : {}),
      ...searchWhere(query.q),
    };
    const where: Prisma.SubscriptionVisitWhereInput = { AND: [base, statusWhere(query.status)] };
    const newestFirst = ['COMPLETED', 'CANCELLED', 'MISSED', 'ALL'].includes(query.status ?? '');
    const [rows, total, byStatus, needsAction, today] = await Promise.all([
      prisma.subscriptionVisit.findMany({
        where,
        include: { ...visitInclude, subscription: { select: { subscriptionNumber: true, planSnapshot: true, patient: { select: { user: { select: { name: true, phone: true } } } } } } },
        orderBy: { scheduledAt: newestFirst ? 'desc' : 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.subscriptionVisit.count({ where }),
      prisma.subscriptionVisit.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      prisma.subscriptionVisit.count({ where: { AND: [base, statusWhere('NEEDS_ACTION')] } }),
      prisma.subscriptionVisit.count({ where: { AND: [base, statusWhere('TODAY')] } }),
    ]);
    const counts: Record<string, number> = { NEEDS_ACTION: needsAction, TODAY: today, ALL: 0 };
    for (const g of byStatus) {
      counts[g.status] = g._count._all;
      counts.ALL += g._count._all;
    }
    counts.ACTIVE = (counts.ON_THE_WAY ?? 0) + (counts.ARRIVED ?? 0) + (counts.IN_PROGRESS ?? 0);
    return {
      items: rows.map((v) => ({
        ...serializeVisit(v, 'ADMIN'),
        subscriptionNumber: v.subscription.subscriptionNumber,
        planName: (v.subscription.planSnapshot as { name?: string })?.name ?? 'Care plan',
        account: v.subscription.patient.user,
        providerRole: roleForVisit(v.subscription.planSnapshot, v.type),
        needsLocation: v.member.lat == null || v.member.lng == null,
      })),
      counts,
      total, page, limit, pages: Math.ceil(total / limit),
    };
  }

  /**
   * Who can take a visit, best first: the plan's own care team, then every
   * other approved provider who can do the job, nearest and least busy first.
   * Picking someone from outside the team adds them to it (see updateVisit).
   */
  static async visitCandidates(visitId: string, q?: string) {
    const visit = await prisma.subscriptionVisit.findUnique({
      where: { id: visitId },
      include: { member: { select: { lat: true, lng: true } }, subscription: { select: { planSnapshot: true, providers: { where: { isActive: true }, select: { staffId: true, role: true } } } } },
    });
    if (!visit) throw new NotFoundError('Visit not found.');
    const role = roleForVisit(visit.subscription.planSnapshot, visit.type);
    const types = role ? ROLE_STAFF[role] : Object.values(ROLE_STAFF).flat();
    const term = q?.trim();
    const staff = await prisma.staffProfile.findMany({
      where: {
        verificationStatus: 'APPROVED',
        staffType: { in: [...new Set(types)] },
        ...(term ? { user: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] } } : {}),
      },
      include: { user: { select: { name: true, phone: true } } },
      take: 60,
      orderBy: { rating: 'desc' },
    });
    // The plan's team is always listed, even when it falls outside the page above.
    const missing = visit.subscription.providers.map((p) => p.staffId).filter((id) => !staff.some((s) => s.id === id));
    if (missing.length && !term) {
      staff.push(...(await prisma.staffProfile.findMany({ where: { id: { in: missing } }, include: { user: { select: { name: true, phone: true } } } })));
    }
    const start = new Date(visit.scheduledAt);
    start.setHours(0, 0, 0, 0);
    const busy = await prisma.subscriptionVisit.groupBy({
      by: ['staffId'],
      where: {
        staffId: { in: staff.map((s) => s.id) },
        scheduledAt: { gte: start, lt: new Date(start.getTime() + 86_400_000) },
        status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] },
        id: { not: visit.id },
      },
      _count: { _all: true },
    });
    const busyBy = new Map(busy.map((b) => [b.staffId, b._count._all]));
    const { lat, lng } = visit.member;
    const items = staff.map((s) => {
      const teamRoles = visit.subscription.providers.filter((p) => p.staffId === s.id).map((p) => p.role);
      const distanceKm = lat != null && lng != null && s.latitude != null && s.longitude != null ? Math.round(haversineKm(lat, lng, s.latitude, s.longitude) * 10) / 10 : null;
      return {
        staffId: s.id,
        name: s.user.name,
        phone: s.user.phone,
        staffType: s.staffType,
        rating: s.rating,
        isOnline: s.isOnline,
        photoUrl: s.profilePicUrl,
        onTeam: teamRoles.length > 0,
        teamRoles,
        distanceKm,
        visitsThatDay: busyBy.get(s.id) ?? 0,
        isCurrent: s.id === visit.staffId,
      };
    });
    items.sort((x, y) =>
      Number(y.isCurrent) - Number(x.isCurrent) ||
      Number(y.onTeam) - Number(x.onTeam) ||
      (x.distanceKm ?? 1e9) - (y.distanceKm ?? 1e9) ||
      x.visitsThatDay - y.visitsThatDay);
    return { role, items };
  }

  /**
   * Fixes where a visit happens: sets the member's home address and map pin,
   * which every visit for them (and the provider's navigation) uses.
   */
  static async setVisitLocation(actorUserId: string, visitId: string, input: { address: string; lat: number; lng: number }) {
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId }, include: { member: { select: { id: true, name: true } } } });
    if (!visit) throw new NotFoundError('Visit not found.');
    if (['COMPLETED', 'CANCELLED', 'MISSED'].includes(visit.status)) throw new BadRequestError('This visit is closed.');
    const address = input.address.trim();
    await prisma.subscriptionMember.update({ where: { id: visit.memberId }, data: { address, lat: input.lat, lng: input.lng } });
    await logEvent(prisma, visit.subscriptionId, {
      type: 'MEMBER_UPDATED',
      title: `Address updated for ${visit.member.name}`,
      description: address,
      actorRole: 'ADMIN',
      actorId: actorUserId,
      meta: { visitId, memberId: visit.memberId },
    });
    if (visit.staffId) {
      void notifyStaff(visit.staffId, 'Visit address updated', `${visit.label} for ${visit.member.name}: ${address}`, { type: 'SUBSCRIPTION_VISIT', subscriptionId: visit.subscriptionId, visitId });
    }
    return serializeVisit(await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visitId }, include: visitInclude }), 'ADMIN');
  }

  static async scheduleVisit(actorUserId: string, id: string, input: { memberId: string; type: SubscriptionBenefitType; label?: string; scheduledAt: string; timeSlot?: string; notes?: string; staffId?: string | null; details?: Record<string, unknown> }) {
    await bookVisit({
      subscriptionId: id,
      memberId: input.memberId,
      type: input.type,
      label: input.label,
      scheduledAt: new Date(input.scheduledAt),
      timeSlot: input.timeSlot,
      notes: input.notes,
      staffId: input.staffId ?? null,
      details: input.details,
      requestedBy: 'ADMIN',
      actorId: actorUserId,
    });
    return this.detail(id);
  }

  /**
   * Picking a provider who is not on the plan's team yet adds them to it in
   * the same step, in the role the visit needs, instead of sending the admin
   * off to the care-team screen first.
   */
  private static async joinTeamFor(actorUserId: string, visit: { subscriptionId: string; type: SubscriptionBenefitType }, staffId: string) {
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: visit.subscriptionId }, select: { planSnapshot: true } });
    const row = await prisma.staffProfile.findUnique({ where: { id: staffId }, select: { staffType: true } });
    if (!row) throw new NotFoundError('Provider not found.');
    const role = roleForVisit(sub.planSnapshot, visit.type)
      ?? (Object.keys(ROLE_STAFF) as SubscriptionProviderRole[]).find((r) => ROLE_STAFF[r][0] === row.staffType)
      ?? null;
    if (!role) throw new BadRequestError('This provider cannot take this visit.');
    const staff = await this.assertStaffFits(staffId, role);
    await prisma.subscriptionProviderAssignment.upsert({
      where: { subscriptionId_staffId_role: { subscriptionId: visit.subscriptionId, staffId, role } },
      create: { subscriptionId: visit.subscriptionId, staffId, role, assignedByUserId: actorUserId },
      update: { isActive: true, removedAt: null, assignedByUserId: actorUserId, assignedAt: new Date() },
    });
    await logEvent(prisma, visit.subscriptionId, { type: 'PROVIDER_ASSIGNED', title: `${staff.user.name} added as ${role.replace('_', ' ').toLowerCase()}`, actorRole: 'ADMIN', actorId: actorUserId });
    void notifyStaff(staffId, 'New care plan assigned', 'You have been added to a care-plan team. Open the Plans tab.', { type: 'SUBSCRIPTION_ASSIGNED', subscriptionId: visit.subscriptionId });
  }

  static async updateVisit(actorUserId: string, visitId: string, input: { staffId?: string | null; scheduledAt?: string; timeSlot?: string | null; details?: Record<string, unknown> | null }) {
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    if (!['REQUESTED', 'SCHEDULED'].includes(visit.status)) throw new BadRequestError('Only a visit that has not started can be changed.');
    const data: Prisma.SubscriptionVisitUncheckedUpdateInput = {};
    if (input.staffId !== undefined) {
      if (input.staffId) {
        const onTeam = await prisma.subscriptionProviderAssignment.findFirst({ where: { subscriptionId: visit.subscriptionId, staffId: input.staffId, isActive: true } });
        if (!onTeam) await this.joinTeamFor(actorUserId, visit, input.staffId);
      }
      data.staffId = input.staffId;
      data.status = input.staffId ? 'SCHEDULED' : 'REQUESTED';
    }
    if (input.scheduledAt) {
      const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: visit.subscriptionId } });
      const at = new Date(input.scheduledAt);
      if (!sub.startDate || !sub.endDate || at < sub.startDate || at >= sub.endDate) throw new BadRequestError('The new date is outside the plan validity.');
      data.scheduledAt = at;
      data.startOtp = newOtp();
    }
    if (input.timeSlot !== undefined) data.timeSlot = input.timeSlot;
    if (input.details !== undefined) data.details = (input.details ?? Prisma.JsonNull) as Prisma.InputJsonValue;
    const updated = await prisma.subscriptionVisit.update({ where: { id: visitId }, data });
    await logEvent(prisma, visit.subscriptionId, { type: 'VISIT_UPDATED', title: `${visit.label} updated`, description: input.scheduledAt ? `Rescheduled to ${new Date(input.scheduledAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : undefined, actorRole: 'ADMIN', actorId: actorUserId, meta: { visitId } });
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: visit.subscriptionId }, select: { patientId: true } });
    if (updated.staffId && updated.staffId !== visit.staffId) void notifyStaff(updated.staffId, 'Care-plan visit assigned', `${visit.label} on ${updated.scheduledAt.toLocaleDateString('en-IN')}.`, { type: 'SUBSCRIPTION_VISIT', subscriptionId: visit.subscriptionId, visitId });
    void notifyPatient(sub.patientId, `${visit.label} confirmed`, `Scheduled for ${updated.scheduledAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })}.`, { type: 'SUBSCRIPTION_VISIT', subscriptionId: visit.subscriptionId, visitId });
    return serializeVisit(await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visitId }, include: visitInclude }), 'ADMIN');
  }

  static async cancelVisit(actorUserId: string, visitId: string, reason: string) {
    await cancelVisit(visitId, { role: 'ADMIN', id: actorUserId, reason });
    return { cancelled: true };
  }

  /**
   * Closes a visit without the patient's OTP — for a phone that died at the door,
   * say. Always needs a reason and lands on the timeline, so it is never silent.
   */
  static async overrideComplete(actorUserId: string, visitId: string, input: { reason: string; notes?: string | null }) {
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    if (!['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'].includes(visit.status)) throw new BadRequestError('Only a scheduled or started visit can be completed.');
    if (!visit.staffId) throw new BadRequestError('Assign a provider before completing the visit.');
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.subscriptionVisit.updateMany({
        where: { id: visitId, status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } },
        data: { status: 'COMPLETED', startedAt: visit.startedAt ?? new Date(), completedAt: new Date(), providerNotes: input.notes ?? visit.providerNotes },
      });
      if (claimed.count !== 1) throw new ConflictError('The visit changed meanwhile. Refresh and try again.');
      await consumeReservation(tx, visit.entitlementId);
      await logEvent(tx, visit.subscriptionId, { type: 'VISIT_OVERRIDE', title: `${visit.label} completed by Docnity without OTP`, description: input.reason, actorRole: 'ADMIN', actorId: actorUserId, meta: { visitId } });
    });
    return { completed: true };
  }

  static async coordinate(actorUserId: string, visitId: string, input: { stage: 'COORDINATING' | 'CONFIRMED' | 'COMPLETED'; note?: string | null; confirmed?: { date: string; time?: string | null; doctor?: string | null; department?: string | null; hospital: string; address?: string | null; instructions?: string | null } }) {
    await coordinateVisit(visitId, input, { role: 'ADMIN', id: actorUserId });
    return { updated: true };
  }

  static async markMissed(actorUserId: string, visitId: string, reason?: string) {
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    if (!['REQUESTED', 'SCHEDULED'].includes(visit.status)) throw new BadRequestError('Only a visit that has not started can be marked missed.');
    await prisma.$transaction(async (tx) => {
      await tx.subscriptionVisit.update({ where: { id: visitId }, data: { status: 'MISSED', cancelReason: reason ?? null, cancelledBy: 'ADMIN' } });
      // A missed visit gives its unit back so the patient can rebook it.
      if (visit.entitlementId) await tx.subscriptionEntitlement.updateMany({ where: { id: visit.entitlementId, reserved: { gt: 0 } }, data: { reserved: { decrement: 1 } } });
      await logEvent(tx, visit.subscriptionId, { type: 'VISIT_MISSED', title: `${visit.label} marked missed`, description: reason, actorRole: 'ADMIN', actorId: actorUserId, meta: { visitId } });
    });
    return { missed: true };
  }

  /** Adds or takes away units of a benefit for the current month (goodwill credit, correction). */
  static async adjustEntitlement(actorUserId: string, id: string, entitlementId: string, input: { total: number | null; reason: string }) {
    const ent = await prisma.subscriptionEntitlement.findFirst({ where: { id: entitlementId, subscriptionId: id } });
    if (!ent) throw new NotFoundError('Benefit not found.');
    if (input.total !== null && input.total < ent.used + ent.reserved) throw new BadRequestError(`At least ${ent.used + ent.reserved} are already used or booked.`);
    await prisma.subscriptionEntitlement.update({ where: { id: entitlementId }, data: { total: input.total } });
    await logEvent(prisma, id, { type: 'ENTITLEMENT_ADJUSTED', title: `${ent.label}: ${ent.total ?? '∞'} → ${input.total ?? '∞'} this month`, description: input.reason, actorRole: 'ADMIN', actorId: actorUserId });
    return this.detail(id);
  }

  // ── Reports ───────────────────────────────────────────────────────────────

  static async addReport(actorUserId: string, id: string, input: { memberId: string; visitId?: string | null; title: string; type?: SubscriptionReportType; summary?: string | null; vitals?: Record<string, unknown> | null; recommendations?: string[]; fileUrl?: string | null; fileName?: string | null }) {
    const member = await prisma.subscriptionMember.findFirst({ where: { id: input.memberId, subscriptionId: id } });
    if (!member) throw new BadRequestError('This person is not covered by the plan.');
    if (!input.summary && !input.fileUrl) throw new BadRequestError('Add a summary or attach a file.');
    const report = await prisma.subscriptionReport.create({
      data: {
        subscriptionId: id,
        memberId: member.id,
        visitId: input.visitId ?? null,
        uploadedByUserId: actorUserId,
        uploadedByRole: 'ADMIN',
        type: input.type ?? 'MONTHLY_SUMMARY',
        title: input.title,
        summary: input.summary ?? null,
        vitals: (input.vitals ?? undefined) as Prisma.InputJsonValue | undefined,
        recommendations: (input.recommendations ?? []) as Prisma.InputJsonValue,
        fileUrl: input.fileUrl ?? null,
        fileName: input.fileName ?? null,
      },
      include: reportInclude,
    });
    await logEvent(prisma, id, { type: 'REPORT_SHARED', title: `Report shared: ${input.title}`, description: member.name, actorRole: 'ADMIN', actorId: actorUserId });
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id }, select: { patientId: true } });
    void notifyPatient(sub.patientId, 'New health report', `${input.title} for ${member.name} is ready to view.`, { type: 'SUBSCRIPTION_REPORT', subscriptionId: id, reportId: report.id });
    return serializeReport(report);
  }

  static async deleteReport(actorUserId: string, id: string, reportId: string) {
    const r = await prisma.subscriptionReport.findFirst({ where: { id: reportId, subscriptionId: id } });
    if (!r) throw new NotFoundError('Report not found.');
    await prisma.subscriptionReport.delete({ where: { id: reportId } });
    await logEvent(prisma, id, { type: 'REPORT_REMOVED', title: `Report removed: ${r.title}`, actorRole: 'ADMIN', actorId: actorUserId });
    return { deleted: true };
  }
}

export { addMonths };

// ── Visit desk helpers ───────────────────────────────────────────────────────

const OPEN_STATUSES: SubscriptionVisitStatus[] = ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'];

function statusWhere(status?: string): Prisma.SubscriptionVisitWhereInput {
  switch (status) {
    case undefined:
    case '':
    case 'ALL':
      return {};
    case 'NEEDS_ACTION':
      return {
        OR: [
          { status: 'REQUESTED' },
          { status: 'SCHEDULED', staffId: null },
          { status: { in: ['REQUESTED', 'SCHEDULED'] }, type: { not: 'HOSPITAL_APPOINTMENT' }, member: { OR: [{ lat: null }, { lng: null }] } },
        ],
      };
    case 'ACTIVE':
      return { status: { in: ['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } };
    case 'TODAY': {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      return { status: { in: OPEN_STATUSES }, scheduledAt: { gte: start, lt: new Date(start.getTime() + 86_400_000) } };
    }
    default:
      return { status: status as SubscriptionVisitStatus };
  }
}

function searchWhere(q?: string): Prisma.SubscriptionVisitWhereInput {
  const term = q?.trim();
  if (!term) return {};
  const num = Number(term.replace(/^(CV|SUB)-?/i, ''));
  return {
    OR: [
      { label: { contains: term, mode: 'insensitive' } },
      { member: { name: { contains: term, mode: 'insensitive' } } },
      { subscription: { patient: { user: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] } } } },
      { staff: { user: { name: { contains: term, mode: 'insensitive' } } } },
      ...(Number.isInteger(num) && num > 0 ? [{ visitNumber: num }, { subscription: { subscriptionNumber: num } }] : []),
    ],
  };
}

function roleForVisit(planSnapshot: unknown, type: SubscriptionBenefitType): SubscriptionProviderRole | null {
  return (snapshotBenefits(planSnapshot).find((b) => b.type === type)?.providerRole as SubscriptionProviderRole | null | undefined) ?? null;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}


import crypto from 'crypto';
import { Prisma, SubscriptionBenefitType, SubscriptionBillingCycle } from '@prisma/client';
import prisma from '../../utils/prisma';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import logger from '../../utils/logger';
import config from '../../config';
import { razorpay } from '../../utils/razorpay';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { serializableTransaction } from '../../utils/serializable-transaction';
import { CYCLE_MONTHS, num, subscriptionRef } from './subscriptions.core';
import {
  ContactInput,
  MemberInput,
  activate,
  bookVisit,
  cancelVisit,
  notifyAdminsOfPatientCancel,
  contactData,
  createSubscription,
  detailInclude,
  ensureEntitlements,
  loadPlan,
  logEvent,
  memberData,
  notifyPatient,
  planInclude,
  quoteFor,
  reportInclude,
  serializeEntitlements,
  serializePlan,
  serializeReport,
  serializeSubscription,
  serializeVisit,
  visitInclude,
  visitTimeline,
} from './subscriptions.engine';
import { NotificationsService } from '../notifications/notifications.service';
import { ParsedVitals, parseVitals } from './subscriptions.core';
import { newOtp } from './subscriptions.core';

/**
 * The patient's side of care subscriptions: browse and buy plans, pay through
 * Razorpay, and run the subscription afterwards — members, family contacts,
 * visit requests with OTPs, reports and the activity timeline.
 */
export class SubscriptionsService {
  static async patientIdFor(userId: string) {
    const p = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!p) throw new ForbiddenError('Only patient accounts can use care plans.');
    return p.id;
  }

  /** A subscription that belongs to this patient, or a 404 (never a 403, so ids cannot be probed). */
  static async owned(userId: string, subscriptionId: string) {
    const patientId = await this.patientIdFor(userId);
    const sub = await prisma.patientSubscription.findFirst({ where: { id: subscriptionId, patientId } });
    if (!sub) throw new NotFoundError('Subscription not found.');
    return sub;
  }

  // ── Catalogue ─────────────────────────────────────────────────────────────

  static async listPlans(category?: string) {
    const plans = await prisma.subscriptionPlan.findMany({
      where: { isActive: true, isPublic: true, ...(category ? { category } : {}) },
      include: planInclude,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const now = new Date();
    const offers = await prisma.subscriptionOffer.findMany({
      where: {
        isActive: true,
        AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] }, { OR: [{ validTo: null }, { validTo: { gte: now } }] }],
      },
      orderBy: { createdAt: 'desc' },
    });
    return {
      plans: plans.map((p) => serializePlan({ ...p, prices: p.prices.filter((x) => x.isActive) })),
      // Shown as banners ("Save 10% on yearly"); codes of private offers are not listed.
      offers: offers
        .filter((o) => o.usageLimit === null || o.usedCount < o.usageLimit)
        .map((o) => ({
          id: o.id,
          code: o.code,
          title: o.title,
          description: o.description,
          discountType: o.discountType,
          value: num(o.value),
          maxDiscount: o.maxDiscount === null ? null : num(o.maxDiscount),
          planIds: o.planIds,
          billingCycles: o.billingCycles,
          automatic: o.code === null,
          validTo: o.validTo,
        })),
    };
  }

  static async getPlan(planId: string) {
    const plan = await loadPlan(planId, { forSale: true });
    return serializePlan({ ...plan, prices: plan.prices.filter((x) => x.isActive) });
  }

  static async quote(userId: string, input: { planId: string; billingCycle: SubscriptionBillingCycle; offerCode?: string | null }) {
    const patientId = await this.patientIdFor(userId);
    const plan = await loadPlan(input.planId, { forSale: true });
    return quoteFor({ plan, cycle: input.billingCycle, offerCode: input.offerCode, patientId });
  }

  // ── Checkout ──────────────────────────────────────────────────────────────

  static async checkout(
    userId: string,
    input: {
      planId: string;
      billingCycle: SubscriptionBillingCycle;
      offerCode?: string | null;
      members: MemberInput[];
      contacts?: ContactInput[];
      autoRenew?: boolean;
      renewFromId?: string | null;
      paymentMethod?: 'ONLINE' | 'WALLET';
    },
  ) {
    const patientId = await this.patientIdFor(userId);
    const plan = await loadPlan(input.planId, { forSale: true, allowHidden: !!input.renewFromId });
    const quote = await quoteFor({ plan, cycle: input.billingCycle, offerCode: input.offerCode, patientId });

    if (input.renewFromId) {
      const prev = await prisma.patientSubscription.findFirst({ where: { id: input.renewFromId, patientId } });
      if (!prev) throw new NotFoundError('Subscription to renew not found.');
    }

    // Unfinished checkouts for the same plan are replaced, not stacked.
    await prisma.patientSubscription.updateMany({
      where: { patientId, planId: plan.id, status: 'PENDING_PAYMENT', source: { not: 'ADMIN_ASSIGNED' } },
      data: { status: 'ABANDONED' },
    });

    const sub = await prisma.$transaction((tx) =>
      createSubscription(tx, {
        patientId,
        plan,
        quote,
        source: input.renewFromId ? 'RENEWAL' : 'SELF',
        members: input.members,
        contacts: input.contacts,
        autoRenew: input.autoRenew,
        renewedFromId: input.renewFromId ?? null,
      }),
    );
    if (input.paymentMethod === 'WALLET' && num(sub.totalAmount) >= 1) {
      return this.payWithWallet(userId, sub.id, quote);
    }
    return this.startPayment(userId, sub.id, quote);
  }

  /**
   * Pays a pending subscription in full from the patient's Docnity wallet.
   * The debit and the activation happen in one transaction, so money never
   * leaves the wallet without the plan starting (and vice versa). A balance
   * short of the total is refused; part-wallet payments are not offered.
   */
  static async payWithWallet(userId: string, subscriptionId: string, quote?: unknown) {
    const sub = await this.owned(userId, subscriptionId);
    if (sub.status !== 'PENDING_PAYMENT') throw new BadRequestError('This subscription is not awaiting payment.');
    const total = num(sub.totalAmount);
    if (total < 1) return this.startPayment(userId, subscriptionId, quote);
    const ref = subscriptionRef(sub.subscriptionNumber);
    await prisma.$transaction(async (tx) => {
      const debit = await PatientWalletService.debitWithin(tx, {
        userId,
        amount: total,
        // The ledger links the debit to what it paid for; here, the subscription.
        bookingId: sub.id,
        serviceType: 'CARE_PLAN',
        title: `Care plan ${ref}`,
      });
      const activated = await activate(tx, sub.id, {
        status: 'PAID',
        method: 'WALLET',
        reference: debit.referenceId,
        actorRole: 'PATIENT',
        actorId: userId,
      });
      if (!activated) throw new BadRequestError('This plan was already paid for.');
    });
    void this.afterActivation(sub.id);
    return { subscriptionId: sub.id, activated: true, paidBy: 'WALLET', quote };
  }

  /**
   * Opens (or reopens) the Razorpay order for a pending subscription. Also used
   * for a plan an admin assigned with "patient pays in the app".
   */
  static async startPayment(userId: string, subscriptionId: string, quote?: unknown) {
    const sub = await this.owned(userId, subscriptionId);
    if (sub.status !== 'PENDING_PAYMENT') throw new BadRequestError('This subscription is not awaiting payment.');
    const total = num(sub.totalAmount);

    if (total < 1) {
      await prisma.$transaction((tx) => activate(tx, sub.id, { status: 'WAIVED', method: 'OFFER', actorRole: 'PATIENT', actorId: userId }));
      void this.afterActivation(sub.id);
      return { subscriptionId: sub.id, activated: true, quote };
    }
    if (!razorpay) throw new BadRequestError('Online payment is not available right now.');

    const amountInPaise = Math.round(total * 100);
    if (sub.razorpayOrderId) {
      try {
        const existing = await razorpay.orders.fetch(sub.razorpayOrderId);
        if (existing && Number(existing.amount) === amountInPaise && existing.status !== 'paid') {
          return this.orderPayload(sub, existing, quote, userId);
        }
      } catch (error) {
        logger.warn(`Could not reuse subscription order ${sub.razorpayOrderId}: ${(error as Error).message}`);
      }
    }

    let order: any;
    try {
      order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: 'INR',
        receipt: `SUB-${sub.subscriptionNumber}-${crypto.randomBytes(3).toString('hex')}`.substring(0, 40),
        notes: { purpose: 'SUBSCRIPTION', subscriptionId: sub.id, patientId: sub.patientId },
      });
    } catch (error) {
      const description = (error as { error?: { description?: string } })?.error?.description ?? (error as Error).message;
      logger.error(`Subscription order creation failed: ${description}`);
      throw new BadRequestError('Could not start the payment. Please try again.');
    }
    await prisma.patientSubscription.update({ where: { id: sub.id }, data: { razorpayOrderId: order.id } });
    await logEvent(prisma, sub.id, { type: 'PAYMENT_STARTED', title: 'Payment started', actorRole: 'PATIENT', actorId: userId });
    return this.orderPayload(sub, order, quote, userId);
  }

  private static async orderPayload(sub: { id: string; subscriptionNumber: number; totalAmount: Prisma.Decimal }, order: any, quote: unknown, userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true, phone: true } });
    return {
      subscriptionId: sub.id,
      reference: subscriptionRef(sub.subscriptionNumber),
      activated: false,
      orderId: order.id,
      amount: num(sub.totalAmount),
      amountInPaise: Number(order.amount),
      currency: 'INR',
      keyId: config.RAZORPAY_KEY_ID,
      prefill: { name: user?.name ?? '', email: user?.email ?? '', contact: user?.phone ?? '' },
      quote,
    };
  }

  /** Called by the app after Razorpay returns. Signature, order and amount are all checked. */
  static async verifyPayment(userId: string, subscriptionId: string, input: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string }) {
    const sub = await this.owned(userId, subscriptionId);
    if (sub.razorpayOrderId !== input.razorpayOrderId) throw new BadRequestError('This payment does not belong to the subscription.');
    const expected = crypto.createHmac('sha256', config.RAZORPAY_KEY_SECRET as string).update(`${input.razorpayOrderId}|${input.razorpayPaymentId}`).digest('hex');
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(String(input.razorpaySignature || ''), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new BadRequestError('This payment could not be verified.');
    await this.settlePayment({ orderId: input.razorpayOrderId, paymentId: input.razorpayPaymentId });
    return this.detail(userId, subscriptionId);
  }

  /**
   * Activates the subscription paid by this order. Shared by the app callback
   * and the Razorpay webhook; whichever arrives second finds it already active.
   */
  static async settlePayment(input: { orderId: string; paymentId: string; payment?: any }) {
    const sub = await prisma.patientSubscription.findUnique({ where: { razorpayOrderId: input.orderId } });
    if (!sub) throw new NotFoundError(`No subscription for order ${input.orderId}.`);
    if (sub.status !== 'PENDING_PAYMENT') return { alreadySettled: true, subscriptionId: sub.id };
    const payment = input.payment ?? (await razorpay.payments.fetch(input.paymentId));
    if (payment?.order_id !== input.orderId || payment?.currency !== 'INR' || Number(payment?.amount) !== Math.round(num(sub.totalAmount) * 100)) {
      throw new BadRequestError('Payment does not match the subscription amount.');
    }
    if (payment.status === 'authorized') {
      await razorpay.payments.capture(input.paymentId, payment.amount, 'INR');
    } else if (payment.status !== 'captured') {
      throw new BadRequestError('Payment is not complete yet. Please retry confirmation.');
    }
    const activated = await prisma.$transaction((tx) =>
      activate(tx, sub.id, { status: 'PAID', method: payment.method ?? 'ONLINE', reference: input.paymentId, razorpayPaymentId: input.paymentId, actorRole: 'PATIENT' }),
    );
    if (activated) void this.afterActivation(sub.id);
    logger.info(`Subscription ${sub.id} settled by payment ${input.paymentId} (activated=${activated})`);
    return { alreadySettled: !activated, subscriptionId: sub.id };
  }

  static async afterActivation(subscriptionId: string) {
    try {
      const sub = await prisma.patientSubscription.findUnique({ where: { id: subscriptionId } });
      if (!sub) return;
      await ensureEntitlements(prisma, sub.id);
      const name = (sub.planSnapshot as { name?: string })?.name ?? 'Care plan';
      await notifyPatient(sub.patientId, `${name} is active`, `Your ${subscriptionRef(sub.subscriptionNumber)} plan is active. Book visits and track care from My Bookings → Care Plans.`, {
        type: 'SUBSCRIPTION_ACTIVATED',
        subscriptionId: sub.id,
      });
    } catch (error) {
      logger.warn(`After-activation steps failed for ${subscriptionId}: ${(error as Error).message}`);
    }
  }

  // ── My subscriptions ──────────────────────────────────────────────────────

  static async listMine(userId: string) {
    const patientId = await this.patientIdFor(userId);
    const subs = await prisma.patientSubscription.findMany({
      where: { patientId, status: { not: 'ABANDONED' } },
      include: detailInclude,
      orderBy: [{ createdAt: 'desc' }],
    });
    const result = [];
    for (const s of subs) {
      const ent = s.status === 'ACTIVE' ? await ensureEntitlements(prisma, s.id) : { rows: [] };
      const nextVisit = await prisma.subscriptionVisit.findFirst({
        where: { subscriptionId: s.id, status: { in: ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } },
        orderBy: { scheduledAt: 'asc' },
        include: visitInclude,
      });
      result.push({
        ...serializeSubscription(s, 'PATIENT'),
        usage: serializeEntitlements(ent.rows, s.planSnapshot),
        nextVisit: nextVisit ? serializeVisit(nextVisit, 'PATIENT') : null,
      });
    }
    return result;
  }

  /** Everything the subscription dashboard shows, in one call. */
  static async detail(userId: string, subscriptionId: string) {
    await this.owned(userId, subscriptionId);
    return this.buildDashboard(subscriptionId, 'PATIENT');
  }

  static async buildDashboard(subscriptionId: string, audience: 'PATIENT' | 'ADMIN') {
    const sub = await prisma.patientSubscription.findUnique({ where: { id: subscriptionId }, include: detailInclude });
    if (!sub) throw new NotFoundError('Subscription not found.');
    const ent = sub.status === 'ACTIVE' ? await ensureEntitlements(prisma, sub.id) : { period: null, rows: [] };
    const [upcoming, recent, reports, events] = await Promise.all([
      prisma.subscriptionVisit.findMany({
        where: { subscriptionId, status: { in: ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } },
        include: visitInclude,
        orderBy: { scheduledAt: 'asc' },
      }),
      prisma.subscriptionVisit.findMany({
        where: { subscriptionId, status: { in: ['COMPLETED', 'CANCELLED', 'MISSED'] } },
        include: visitInclude,
        orderBy: { scheduledAt: 'desc' },
        take: 50,
      }),
      prisma.subscriptionReport.findMany({ where: { subscriptionId }, include: reportInclude, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.subscriptionEvent.findMany({ where: { subscriptionId }, orderBy: { createdAt: 'desc' }, take: 60 }),
    ]);
    return {
      subscription: serializeSubscription(sub, audience),
      period: ent.period ? { start: ent.period.start, end: ent.period.end, index: ent.period.index } : null,
      usage: serializeEntitlements(ent.rows, sub.planSnapshot),
      upcomingVisits: upcoming.map((v) => serializeVisit(v, audience)),
      pastVisits: recent.map((v) => serializeVisit(v, audience)),
      reports: reports.map(serializeReport),
      activity: events.map((e) => ({ id: e.id, type: e.type, title: e.title, description: e.description, actorRole: e.actorRole, createdAt: e.createdAt })),
    };
  }

  static async reports(userId: string, subscriptionId: string, memberId?: string) {
    await this.owned(userId, subscriptionId);
    const rows = await prisma.subscriptionReport.findMany({
      where: { subscriptionId, ...(memberId ? { memberId } : {}) },
      include: reportInclude,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(serializeReport);
  }

  // ── Visits ────────────────────────────────────────────────────────────────

  static async requestVisit(
    userId: string,
    subscriptionId: string,
    input: { memberId: string; type: SubscriptionBenefitType; label?: string; scheduledAt: string; timeSlot?: string; notes?: string; details?: Record<string, unknown> },
  ) {
    await this.owned(userId, subscriptionId);
    const visit = await bookVisit({
      subscriptionId,
      memberId: input.memberId,
      type: input.type,
      label: input.label,
      scheduledAt: new Date(input.scheduledAt),
      timeSlot: input.timeSlot,
      notes: input.notes,
      details: input.details,
      requestedBy: 'PATIENT',
      actorId: userId,
    });
    const full = await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visit.id }, include: visitInclude });
    return serializeVisit(full, 'PATIENT');
  }

  static async cancelMyVisit(userId: string, subscriptionId: string, visitId: string, reason?: string) {
    await this.owned(userId, subscriptionId);
    await cancelVisit(visitId, { role: 'PATIENT', id: userId, reason: reason ?? 'Cancelled by patient' }, (v) => {
      if (v.subscriptionId !== subscriptionId) throw new NotFoundError('Visit not found.');
    });
    void notifyAdminsOfPatientCancel(visitId, reason);
    return { cancelled: true };
  }

  /** New OTPs, e.g. after a provider was locked out by wrong attempts. */
  static async regenerateOtp(userId: string, subscriptionId: string, visitId: string) {
    await this.owned(userId, subscriptionId);
    const visit = await prisma.subscriptionVisit.findFirst({ where: { id: visitId, subscriptionId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    if (!['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'].includes(visit.status)) throw new BadRequestError('This visit is closed.');
    const updated = await prisma.subscriptionVisit.update({
      where: { id: visit.id },
      data: { completionOtp: newOtp(), otpAttempts: 0 },
      include: visitInclude,
    });
    await logEvent(prisma, subscriptionId, { type: 'OTP_REGENERATED', title: 'Visit OTP regenerated', actorRole: 'PATIENT', actorId: userId, meta: { visitId } });
    return serializeVisit(updated, 'PATIENT');
  }

  // ── Members & contacts ────────────────────────────────────────────────────

  static async addMember(userId: string, subscriptionId: string, input: MemberInput) {
    const sub = await this.owned(userId, subscriptionId);
    if (!['ACTIVE', 'PENDING_PAYMENT', 'PAUSED'].includes(sub.status)) throw new BadRequestError('Members can be added only to a current plan.');
    const member = await serializableTransaction(async (tx) => {
      const count = await tx.subscriptionMember.count({ where: { subscriptionId, isActive: true } });
      if (count >= sub.maxMembers) throw new BadRequestError(`This plan covers up to ${sub.maxMembers} member${sub.maxMembers === 1 ? '' : 's'}. Upgrade to add more.`);
      const m = await tx.subscriptionMember.create({ data: { ...memberData(input), isPrimary: false, subscriptionId } });
      await logEvent(tx, subscriptionId, { type: 'MEMBER_ADDED', title: `${m.name} added to the plan`, actorRole: 'PATIENT', actorId: userId });
      return m;
    });
    if (sub.status === 'ACTIVE') await ensureEntitlements(prisma, subscriptionId);
    return member;
  }

  static async updateMember(userId: string, subscriptionId: string, memberId: string, input: Partial<MemberInput>) {
    await this.owned(userId, subscriptionId);
    const member = await prisma.subscriptionMember.findFirst({ where: { id: memberId, subscriptionId } });
    if (!member) throw new NotFoundError('Member not found.');
    const data = memberData({ ...(member as unknown as MemberInput), ...input, name: input.name ?? member.name });
    const { isPrimary: _ignored, ...rest } = data;
    return prisma.subscriptionMember.update({ where: { id: memberId }, data: rest });
  }

  static async addContact(userId: string, subscriptionId: string, input: ContactInput) {
    await this.owned(userId, subscriptionId);
    const count = await prisma.subscriptionContact.count({ where: { subscriptionId } });
    if (count >= 10) throw new BadRequestError('Up to 10 family and emergency contacts can be added.');
    return prisma.subscriptionContact.create({ data: { ...contactData(input), subscriptionId } });
  }

  static async updateContact(userId: string, subscriptionId: string, contactId: string, input: Partial<ContactInput>) {
    await this.owned(userId, subscriptionId);
    const c = await prisma.subscriptionContact.findFirst({ where: { id: contactId, subscriptionId } });
    if (!c) throw new NotFoundError('Contact not found.');
    return prisma.subscriptionContact.update({
      where: { id: contactId },
      data: contactData({ ...c, ...input, name: input.name ?? c.name, phone: input.phone ?? c.phone } as ContactInput),
    });
  }

  static async removeContact(userId: string, subscriptionId: string, contactId: string) {
    await this.owned(userId, subscriptionId);
    const removed = await prisma.subscriptionContact.deleteMany({ where: { id: contactId, subscriptionId } });
    if (removed.count === 0) throw new NotFoundError('Contact not found.');
    return { removed: true };
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  static async setAutoRenew(userId: string, subscriptionId: string, autoRenew: boolean) {
    const sub = await this.owned(userId, subscriptionId);
    if (sub.status !== 'ACTIVE') throw new BadRequestError('Auto-renew can be changed only on an active plan.');
    await prisma.patientSubscription.update({ where: { id: sub.id }, data: { autoRenew } });
    await logEvent(prisma, sub.id, { type: 'AUTO_RENEW', title: `Auto-renew turned ${autoRenew ? 'on' : 'off'}`, actorRole: 'PATIENT', actorId: userId });
    return { autoRenew };
  }

  /**
   * Cancelling stops renewal and closes the plan now; open visits are cancelled
   * and their quota released. No automatic refund — that stays with the admin,
   * who can see what was used.
   */
  static async cancel(userId: string, subscriptionId: string, reason?: string) {
    const sub = await this.owned(userId, subscriptionId);
    if (sub.status === 'PENDING_PAYMENT') {
      await prisma.patientSubscription.update({ where: { id: sub.id }, data: { status: 'ABANDONED' } });
      return { cancelled: true };
    }
    if (sub.status !== 'ACTIVE' && sub.status !== 'PAUSED') throw new BadRequestError('This plan is not active.');
    await closeSubscription(sub.id, { status: 'CANCELLED', reason: reason ?? 'Cancelled by patient', actorRole: 'PATIENT', actorId: userId });
    return { cancelled: true };
  }

  /** Renewal (same or another plan / cycle) is a new subscription that starts when this one ends. */
  static async renew(userId: string, subscriptionId: string, input: { planId?: string; billingCycle?: SubscriptionBillingCycle; offerCode?: string | null; autoRenew?: boolean }) {
    const sub = await this.owned(userId, subscriptionId);
    if (!['ACTIVE', 'EXPIRED'].includes(sub.status)) throw new BadRequestError('Only an active or expired plan can be renewed.');
    const members = await prisma.subscriptionMember.findMany({ where: { subscriptionId, isActive: true } });
    const contacts = await prisma.subscriptionContact.findMany({ where: { subscriptionId } });
    return this.checkout(userId, {
      planId: input.planId ?? sub.planId,
      billingCycle: input.billingCycle ?? sub.billingCycle,
      offerCode: input.offerCode,
      autoRenew: input.autoRenew ?? sub.autoRenew,
      renewFromId: sub.status === 'ACTIVE' ? sub.id : null,
      members: members.map((m) => ({ ...(m as unknown as MemberInput), conditions: m.conditions as string[], medications: m.medications as unknown[] })),
      contacts: contacts as unknown as ContactInput[],
    });
  }
  // ── Visit detail, member dashboard ────────────────────────────────────────

  static async visitDetail(userId: string, subscriptionId: string, visitId: string) {
    await this.owned(userId, subscriptionId);
    const visit = await prisma.subscriptionVisit.findFirst({ where: { id: visitId, subscriptionId }, include: visitInclude });
    if (!visit) throw new NotFoundError('Visit not found.');
    return visitTimeline(visit, 'PATIENT');
  }

  /**
   * One covered person's own dashboard: latest vitals and 7-day averages,
   * readings history, their visits, reports and what is left for them.
   */
  static async memberDashboard(userId: string, subscriptionId: string, memberId: string) {
    await this.owned(userId, subscriptionId);
    const member = await prisma.subscriptionMember.findFirst({ where: { id: memberId, subscriptionId } });
    if (!member) throw new NotFoundError('Member not found.');
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: detailInclude });
    const [visits, reports, home] = await Promise.all([
      prisma.subscriptionVisit.findMany({ where: { subscriptionId, memberId }, include: visitInclude, orderBy: { scheduledAt: 'desc' }, take: 100 }),
      prisma.subscriptionReport.findMany({ where: { subscriptionId, memberId }, include: reportInclude, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.careVitalReading.findMany({ where: { memberId }, orderBy: { recordedAt: 'desc' }, take: 100 }),
    ]);
    const ent = sub.status === 'ACTIVE' ? await ensureEntitlements(prisma, subscriptionId) : { rows: [] };
    const usage = serializeEntitlements(ent.rows, sub.planSnapshot).filter((u) => u.memberKey === 'ALL' || u.memberKey === memberId);

    // Every vitals record, from visits and reports, newest first.
    const readings = [
      ...visits.filter((v) => v.vitals && typeof v.vitals === 'object').map((v) => ({ at: v.completedAt ?? v.scheduledAt, source: v.label, vitals: v.vitals as Record<string, unknown> })),
      ...reports.filter((r) => r.vitals && typeof r.vitals === 'object' && !r.visitId).map((r) => ({ at: r.createdAt, source: r.title, vitals: r.vitals as Record<string, unknown> })),
    ]
      .map((r) => ({ at: r.at, source: r.source, ...parseVitals(r.vitals) }))
      // Readings taken at home through the care program.
      .concat(
        home.map((v) => {
          const out: ParsedVitals & { at: Date; source: string } = { at: v.recordedAt, source: v.source === 'PATIENT' ? 'Recorded at home' : `Recorded by ${v.recordedByName ?? 'care team'}` };
          for (const k of ['systolic', 'diastolic', 'sugar', 'spo2', 'pulse', 'temperature', 'weight'] as const) if (v[k] != null) out[k] = v[k] as number;
          return out;
        }),
      )
      .filter((r) => Object.keys(r).length > 2)
      .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

    const weekAgo = Date.now() - 7 * 86_400_000;
    const recent = readings.filter((r) => new Date(r.at).getTime() >= weekAgo);
    const avg = (key: keyof ParsedVitals) => {
      const values = recent.map((r) => r[key]).filter((x): x is number => typeof x === 'number');
      return values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : null;
    };
    const latest = (key: keyof ParsedVitals) => readings.find((r) => typeof r[key] === 'number')?.[key] ?? null;

    const serialized = serializeSubscription(sub, 'PATIENT');
    return {
      subscription: { id: serialized.id, reference: serialized.reference, plan: serialized.plan, status: serialized.status, endDate: serialized.endDate, careTeam: serialized.careTeam },
      member: serialized.members.find((m) => m.id === memberId),
      latest: { systolic: latest('systolic'), diastolic: latest('diastolic'), sugar: latest('sugar'), spo2: latest('spo2'), pulse: latest('pulse'), temperature: latest('temperature'), weight: latest('weight'), at: readings[0]?.at ?? null },
      weekAverage: { systolic: avg('systolic'), diastolic: avg('diastolic'), sugar: avg('sugar'), spo2: avg('spo2'), pulse: avg('pulse'), temperature: avg('temperature'), weight: avg('weight'), readings: recent.length },
      readings: readings.slice(0, 60),
      usage,
      upcomingVisits: visits.filter((v) => ['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'].includes(v.status)).reverse().map((v) => serializeVisit(v, 'PATIENT')),
      pastVisits: visits.filter((v) => !['REQUESTED', 'SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'].includes(v.status)).map((v) => serializeVisit(v, 'PATIENT')),
      reports: reports.map(serializeReport),
    };
  }

  // ── Talking to the care team in the app ───────────────────────────────────

  /**
   * The in-app chat room with one member of the care team, opened on first
   * use. `callRoomId` is what the in-app voice call joins.
   */
  static async careTeamContact(userId: string, subscriptionId: string, assignmentId: string) {
    const sub = await this.owned(userId, subscriptionId);
    if (!['ACTIVE', 'PAUSED'].includes(sub.status)) throw new BadRequestError('Chat and calls are available while the plan is active.');
    const a = await prisma.subscriptionProviderAssignment.findFirst({ where: { id: assignmentId, subscriptionId, isActive: true } });
    if (!a) throw new NotFoundError('This care team member is no longer on your plan.');
    const room = await prisma.chatRoom.upsert({
      where: { patientId_staffProfileId: { patientId: sub.patientId, staffProfileId: a.staffId } },
      create: { patientId: sub.patientId, staffProfileId: a.staffId },
      update: {},
    });
    return { roomId: room.id, callRoomId: a.id };
  }

  // ── Sharing reports with family ───────────────────────────────────────────

  /**
   * Shares a report with a family member by mobile number. When that number
   * has a Docnity account the report appears in their Profile → Shared
   * reports and they are notified; otherwise nothing is shared and the app
   * offers to invite them or download the report instead.
   */
  static async shareReport(userId: string, subscriptionId: string, reportId: string, input: { phone: string; note?: string | null }) {
    await this.owned(userId, subscriptionId);
    const report = await prisma.subscriptionReport.findFirst({ where: { id: reportId, subscriptionId }, include: { member: { select: { name: true } } } });
    if (!report) throw new NotFoundError('Report not found.');
    const digits = input.phone.replace(/\D/g, '');
    if (digits.length < 10) throw new BadRequestError('Enter a valid 10-digit mobile number.');
    const last10 = digits.slice(-10);
    const sharer = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, phone: true } });
    // Sharing to your own number: you already have the report, so say so
    // instead of sending a notification to yourself.
    if (sharer?.phone && sharer.phone.replace(/\D/g, '').slice(-10) === last10) {
      return { onPlatform: true as const, self: true as const, recipientName: sharer.name };
    }
    const recipient = await prisma.user.findFirst({
      where: { phone: { endsWith: last10 }, role: 'PATIENT', status: 'ACTIVE' },
      select: { id: true, name: true },
    });
    if (!recipient) return { onPlatform: false as const, phone: last10 };
    if (recipient.id === userId) return { onPlatform: true as const, self: true as const, recipientName: recipient.name };
    await prisma.subscriptionReportShare.upsert({
      where: { reportId_recipientUserId: { reportId, recipientUserId: recipient.id } },
      create: { reportId, sharedByUserId: userId, recipientUserId: recipient.id, phone: last10, note: input.note ?? null },
      update: { note: input.note ?? null, createdAt: new Date(), viewedAt: null },
    });
    await logEvent(prisma, subscriptionId, { type: 'REPORT_SHARED_FAMILY', title: `Report shared with ${recipient.name}`, description: report.title, actorRole: 'PATIENT', actorId: userId });
    try {
      await NotificationsService.sendNotificationToUser(recipient.id, `${sharer?.name ?? 'Your family'} shared a health report`, `${report.title} for ${report.member.name}`, {
        type: 'SHARED_REPORT',
        screen: 'SHARED_REPORTS',
        reportId,
      });
    } catch (error) {
      logger.warn(`Shared-report notification failed: ${(error as Error).message}`);
    }
    return { onPlatform: true as const, recipientName: recipient.name };
  }

  /** Reports other people shared with this account. */
  static async sharedWithMe(userId: string) {
    const shares = await prisma.subscriptionReportShare.findMany({
      where: { recipientUserId: userId },
      include: { report: { include: { ...reportInclude, subscription: { select: { planSnapshot: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const sharers = await prisma.user.findMany({ where: { id: { in: [...new Set(shares.map((s) => s.sharedByUserId))] } }, select: { id: true, name: true } });
    return shares.map((s) => ({
      shareId: s.id,
      sharedBy: sharers.find((u) => u.id === s.sharedByUserId)?.name ?? 'Family member',
      sharedAt: s.createdAt,
      note: s.note,
      viewed: !!s.viewedAt,
      planName: (s.report.subscription.planSnapshot as { name?: string } | null)?.name ?? 'Care plan',
      report: serializeReport(s.report),
    }));
  }

  static async markSharedViewed(userId: string, shareId: string) {
    const r = await prisma.subscriptionReportShare.updateMany({ where: { id: shareId, recipientUserId: userId, viewedAt: null }, data: { viewedAt: new Date() } });
    return { updated: r.count };
  }

}

/** Ends a subscription (cancel or expire) and releases every open visit. */
export async function closeSubscription(
  subscriptionId: string,
  input: { status: 'CANCELLED' | 'EXPIRED'; reason?: string | null; actorRole: string; actorId?: string | null },
) {
  await prisma.$transaction(async (tx) => {
    const open = await tx.subscriptionVisit.findMany({ where: { subscriptionId, status: { in: ['REQUESTED', 'SCHEDULED'] } } });
    for (const v of open) {
      await tx.subscriptionVisit.update({ where: { id: v.id }, data: { status: 'CANCELLED', cancelReason: `Plan ${input.status.toLowerCase()}`, cancelledBy: input.actorRole } });
    }
    await tx.subscriptionEntitlement.updateMany({ where: { subscriptionId, reserved: { gt: 0 } }, data: { reserved: 0 } });
    await tx.patientSubscription.update({
      where: { id: subscriptionId },
      data: {
        status: input.status,
        autoRenew: false,
        ...(input.status === 'CANCELLED' ? { cancelledAt: new Date(), cancelReason: input.reason ?? null } : {}),
      },
    });
    await logEvent(tx, subscriptionId, {
      type: input.status,
      title: input.status === 'CANCELLED' ? 'Plan cancelled' : 'Plan expired',
      description: input.reason ?? undefined,
      actorRole: input.actorRole,
      actorId: input.actorId ?? null,
    });
  });
}

export { CYCLE_MONTHS };

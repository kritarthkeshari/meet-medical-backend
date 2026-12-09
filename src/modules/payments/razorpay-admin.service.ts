import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import { razorpay } from '../../utils/razorpay';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { ProviderCollectionService } from './provider-collection.service';
import { PaymentsService } from './payments.service';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import { refundRisk } from './razorpay-classify';
import { classifyStored, gatewayMode, logPaymentAction, PaymentActor, readSyncState, refreshFromGateway, syncPaymentsFromGateway } from './razorpay-ledger.service';
import { findCandidates, readAutomationSettings, flushRazorpayLedger } from './razorpay-automation.service';
import { RazorpayRefundService } from './razorpay-refund.service';

export interface ListFilters {
  search?: string;
  status?: string;
  service?: string;
  flag?: string;
  attention?: boolean;
  refund?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const OPEN_REFUND_STATUSES = ['QUEUED', 'RETRY', 'SUBMITTED', 'REVIEW'];

function listWhere(filters: ListFilters): Prisma.RazorpayPaymentWhereInput {
  const where: Prisma.RazorpayPaymentWhereInput = { gatewayMode: gatewayMode() };
  if (filters.status) where.status = filters.status;
  if (filters.service) where.service = filters.service;
  if (filters.flag) where.flag = filters.flag;
  if (filters.attention) where.needsAttention = true;
  if (filters.refund === 'none') where.amountRefundedPaise = 0;
  if (filters.refund === 'partial') where.refundStatus = 'partial';
  if (filters.refund === 'full') where.refundStatus = 'full';
  if (filters.refund === 'open') where.refunds = { some: { status: { in: OPEN_REFUND_STATUSES } } };
  if (filters.from || filters.to) {
    where.gatewayCreatedAt = {
      ...(filters.from ? { gte: new Date(filters.from) } : {}),
      ...(filters.to ? { lte: new Date(filters.to) } : {}),
    };
  }
  const search = filters.search?.trim();
  if (search) {
    const text = { contains: search, mode: 'insensitive' as const };
    const serial = /^\d{1,9}$/.test(search) ? Number(search) : null;
    where.OR = [
      { id: text }, { orderId: text }, { bookingId: text }, { contact: text }, { email: text },
      { patientName: text }, { patientPhone: text },
      { refunds: { some: { gatewayRefundId: text } } },
      ...(serial !== null ? [{ bookingNumber: serial }] : []),
    ];
  }
  return where;
}

const view = (payment: any) => ({
  ...payment,
  amount: payment.amountPaise / 100,
  amountRefunded: payment.amountRefundedPaise / 100,
  remainingPaise: Math.max(0, payment.amountPaise - payment.amountRefundedPaise),
});

export class RazorpayAdminService {
  static async list(filters: ListFilters) {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 25));
    const where = listWhere(filters);
    const [rows, total] = await Promise.all([
      prisma.razorpayPayment.findMany({ where, orderBy: { gatewayCreatedAt: 'desc' }, skip: (page - 1) * limit, take: limit,
        include: { refunds: { where: { status: { in: OPEN_REFUND_STATUSES } }, select: { id: true, status: true, amountPaise: true } } } }),
      prisma.razorpayPayment.count({ where }),
    ]);
    return { payments: rows.map(view), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  static async listRefunds(filters: { status?: string; source?: string; search?: string; page?: number; limit?: number }) {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 25));
    const search = filters.search?.trim();
    const where: Prisma.RazorpayRefundWhereInput = {
      payment: { gatewayMode: gatewayMode() },
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.source ? { source: filters.source } : {}),
      ...(search ? { OR: [
        { paymentId: { contains: search, mode: 'insensitive' } },
        { gatewayRefundId: { contains: search, mode: 'insensitive' } },
        { requestedByName: { contains: search, mode: 'insensitive' } },
        { payment: { patientName: { contains: search, mode: 'insensitive' } } },
      ] } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.razorpayRefund.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
        include: { payment: { select: { patientName: true, patientPhone: true, contact: true, bookingId: true, bookingNumber: true, service: true, amountPaise: true } } } }),
      prisma.razorpayRefund.count({ where }),
    ]);
    return { refunds: rows, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  static async detail(paymentId: string) {
    const payment = await prisma.razorpayPayment.findUnique({ where: { id: paymentId },
      include: { refunds: { orderBy: { createdAt: 'desc' } } } });
    if (!payment) throw new NotFoundError('Payment not found.');
    const [actions, intents, candidates, settings] = await Promise.all([
      prisma.razorpayPaymentAction.findMany({ where: { paymentId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.bookingRefund.findMany({ where: { paymentId, method: 'ONLINE' }, orderBy: { createdAt: 'desc' } }),
      prisma.razorpayRefund.aggregate({ where: { paymentId, status: { notIn: ['FAILED', 'VOIDED'] } }, _sum: { amountPaise: true } }),
      readAutomationSettings(),
    ]);
    const claimed = Math.max(candidates._sum.amountPaise ?? 0, payment.amountRefundedPaise);
    return {
      payment: view(payment),
      refundablePaise: payment.status === 'captured' ? Math.max(0, payment.amountPaise - claimed) : 0,
      refundWarning: refundRisk(payment),
      canRetrySettlement: this.settleable(payment),
      cancellationRefunds: intents,
      actions,
      stuckBookingHours: settings.stuckBookingHours,
    };
  }

  private static settleable(payment: { flag: string | null }) {
    return ['CAPTURED_NOT_SETTLED', 'TOPUP_NOT_CREDITED', 'COLLECTION_NOT_SETTLED'].includes(payment.flag ?? '');
  }

  static async stats() {
    const base = { gatewayMode: gatewayMode() };
    const [captured, refundedSum, attention, byFlag, openRefunds, sync, settings] = await Promise.all([
      prisma.razorpayPayment.aggregate({ where: { ...base, status: { in: ['captured', 'refunded'] } }, _sum: { amountPaise: true }, _count: true }),
      prisma.razorpayPayment.aggregate({ where: base, _sum: { amountRefundedPaise: true } }),
      prisma.razorpayPayment.count({ where: { ...base, needsAttention: true } }),
      prisma.razorpayPayment.groupBy({ by: ['flag'], where: { ...base, needsAttention: true }, _count: true, _sum: { amountPaise: true } }),
      prisma.razorpayRefund.count({ where: { payment: base, status: { in: OPEN_REFUND_STATUSES } } }),
      readSyncState(),
      readAutomationSettings(),
    ]);
    return {
      mode: gatewayMode(),
      gatewayConfigured: Boolean(razorpay),
      keyMatchesMode: Boolean(config.RAZORPAY_KEY_ID?.startsWith(`rzp_${config.RAZORPAY_MODE}_`)),
      autoCancellationRefunds: config.BOOKING_AUTO_REFUNDS_ENABLED,
      capturedCount: captured._count,
      capturedPaise: captured._sum.amountPaise ?? 0,
      refundedPaise: refundedSum._sum.amountRefundedPaise ?? 0,
      needsAttention: attention,
      byFlag: byFlag.map((row) => ({ flag: row.flag, count: row._count, amountPaise: row._sum.amountPaise ?? 0 })),
      openRefunds,
      sync,
      automation: { enabled: settings.enabled, dryRun: settings.dryRun },
    };
  }

  /** Runs a full cycle now, or pulls a chosen date range without moving the saved cursor. */
  static async sync(range: { from?: string; to?: string }, actor: PaymentActor) {
    if (!razorpay) throw new BadRequestError('Razorpay is not configured.');
    if (!range.from && !range.to) {
      await flushRazorpayLedger();
      await logPaymentAction(prisma, { action: 'SYNC_RUN', actor });
      return readSyncState();
    }
    const from = range.from ? Math.floor(new Date(range.from).getTime() / 1000) : undefined;
    const to = range.to ? Math.floor(new Date(range.to).getTime() / 1000) : undefined;
    const result = await syncPaymentsFromGateway({ from, to }, (refund) => RazorpayRefundService.recordGatewayRefund(refund));
    await logPaymentAction(prisma, { action: 'SYNC_RANGE', actor, details: { from: range.from ?? null, to: range.to ?? null, payments: result.payments.seen, refunds: result.refunds.seen } });
    return { ...(await readSyncState()), lastCounts: { payments: result.payments.seen, refunds: result.refunds.seen } };
  }

  static async refresh(paymentId: string, actor: PaymentActor) {
    if (!razorpay) throw new BadRequestError('Razorpay is not configured.');
    await refreshFromGateway(paymentId);
    const refunds = await razorpay.payments.fetchMultipleRefund(paymentId, { count: 100 });
    for (const refund of refunds?.items ?? []) await RazorpayRefundService.recordGatewayRefund(refund);
    await classifyStored(paymentId);
    await logPaymentAction(prisma, { paymentId, action: 'REFRESHED', actor });
    return this.detail(paymentId);
  }

  /** Finishes what a lost callback left undone. Whatever paid, settles; nothing is refunded. */
  static async settle(paymentId: string) {
    const payment = await refreshFromGateway(paymentId);
    if (!payment) throw new NotFoundError('Payment not found.');
    if (payment.status !== 'captured') throw new BadRequestError(`A ${payment.status} payment cannot be settled.`);

    if (payment.purpose === 'WALLET_TOPUP') {
      if (!payment.orderId) throw new BadRequestError('This top-up has no order to settle.');
      await PatientWalletService.settleTopup({ orderId: payment.orderId, paymentId, trusted: true });
    } else if (payment.purpose === 'PROVIDER_COLLECTION') {
      await ProviderCollectionService.handlePaymentWebhook(paymentId);
    } else if (payment.purpose === 'BOOKING' && payment.bookingId && payment.orderId) {
      if (!['SERVICE', 'DOCTOR', 'NURSING'].includes(payment.bookingType ?? '')) throw new BadRequestError('This booking type cannot be settled from here.');
      await PaymentsService.settleFromAdmin(payment.bookingId, payment.bookingType!, payment.orderId, paymentId);
    } else {
      throw new BadRequestError('Nothing is linked to this payment, so there is nothing to settle.');
    }
    return classifyStored(paymentId);
  }

  static async retrySettlement(paymentId: string, actor: PaymentActor, reason: string) {
    const payment = await prisma.razorpayPayment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundError('Payment not found.');
    await logPaymentAction(prisma, { paymentId, action: 'SETTLEMENT_RETRIED', actor, reason });
    await this.settle(paymentId);
    return this.detail(paymentId);
  }

  /** "I've looked at this." Hides it from the attention view until a different problem appears. */
  static async review(paymentId: string, actor: PaymentActor, reason: string) {
    const payment = await prisma.razorpayPayment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundError('Payment not found.');
    if (!payment.flag) throw new BadRequestError('This payment has nothing to review.');
    await prisma.razorpayPayment.update({ where: { id: paymentId }, data: {
      reviewedFlag: payment.flag, reviewedAt: new Date(), reviewedByUserId: actor.userId ?? null,
      reviewedByName: actor.name ?? null, reviewNote: reason.slice(0, 500), needsAttention: false,
    } });
    await logPaymentAction(prisma, { paymentId, action: 'FLAG_REVIEWED', actor, reason, details: { flag: payment.flag } });
    return this.detail(paymentId);
  }

  static async reopen(paymentId: string, actor: PaymentActor, reason: string) {
    const payment = await prisma.razorpayPayment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundError('Payment not found.');
    await prisma.razorpayPayment.update({ where: { id: paymentId }, data: {
      reviewedFlag: null, reviewedAt: null, reviewedByUserId: null, reviewedByName: null, reviewNote: null,
      needsAttention: Boolean(payment.flag),
    } });
    await logPaymentAction(prisma, { paymentId, action: 'FLAG_REOPENED', actor, reason, details: { flag: payment.flag } });
    return this.detail(paymentId);
  }

  /**
   * What the rules would match right now, with every rule counted as on. Dry run is
   * forced so the daily limit is not spent on the preview. Refunds nothing.
   */
  static async automationPreview() {
    const settings = await readAutomationSettings();
    const everyRuleOn = Object.fromEntries(Object.entries(settings.rules).map(([key, value]) => [key, { ...value, enabled: true }])) as typeof settings.rules;
    const candidates = await findCandidates({ ...settings, dryRun: true, rules: everyRuleOn, enabledAt: settings.enabledAt ?? new Date().toISOString() });
    return { candidates, settings };
  }

  static async automationLog(limit = 50) {
    return prisma.razorpayPaymentAction.findMany({
      where: { OR: [{ action: { startsWith: 'AUTO_' } }, { action: 'AUTOMATION_SETTINGS_CHANGED' }] },
      orderBy: { createdAt: 'desc' }, take: Math.min(200, limit),
    });
  }
}

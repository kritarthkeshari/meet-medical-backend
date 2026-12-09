import crypto from 'crypto';
import axios from 'axios';
import { RazorpayRefund } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import logger from '../../utils/logger';
import { razorpay } from '../../utils/razorpay';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { BookingRefundService } from './booking-refund.service';
import { refundRisk } from './razorpay-classify';
import { classifyStored, gatewayMode, logPaymentAction, PaymentActor, refreshFromGateway, SYSTEM_ACTOR, upsertPayment } from './razorpay-ledger.service';

const MIN_REFUND_PAISE = 100;
/** Rows holding a claim on the paid amount. FAILED and VOIDED have released theirs. */
const NOT_RELEASED = ['QUEUED', 'RETRY', 'SUBMITTED', 'PROCESSED', 'REVIEW'];
/** A cancellation intent in these states will refund the whole payment by itself. */
const LIVE_INTENTS = ['QUEUED', 'RETRY', 'SUBMITTED'];

export interface CreateRefundInput {
  paymentId: string;
  /** Omit together with `full: true` to refund everything still unrefunded. */
  amountPaise?: number;
  full?: boolean;
  reason: string;
  idempotencyKey: string;
  acknowledgeRisk?: boolean;
  actor: PaymentActor;
  source?: 'ADMIN' | 'AUTOMATION';
  ruleKey?: string;
}

function assertGatewayMatchesMode() {
  if (!razorpay || !config.RAZORPAY_KEY_SECRET || !config.RAZORPAY_KEY_ID?.startsWith(`rzp_${config.RAZORPAY_MODE}_`)) {
    throw new BadRequestError('Razorpay keys do not match the configured mode. Refunds are blocked until they do.');
  }
}

export class RazorpayRefundService {
  /**
   * Records the intent to refund, then submits it. The per-payment lock plus the
   * sum of every claim is what stops two admins refunding the same rupee twice.
   */
  static async create(input: CreateRefundInput) {
    assertGatewayMatchesMode();
    const replay = await prisma.razorpayRefund.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (replay) return this.replay(replay, input);

    // Decide from what Razorpay says now, never from a possibly stale local copy.
    const payment = await refreshFromGateway(input.paymentId);
    if (!payment) throw new NotFoundError('Payment not found.');
    if (payment.gatewayMode !== gatewayMode()) throw new BadRequestError(`This payment belongs to Razorpay ${payment.gatewayMode} mode.`);
    if (payment.status !== 'captured') throw new BadRequestError(`Only a captured payment can be refunded. This one is ${payment.status}.`);
    if (payment.currency !== 'INR') throw new BadRequestError('Only INR payments can be refunded here.');

    const risk = refundRisk(payment);
    if (risk && !input.acknowledgeRisk) throw new ConflictError(risk);

    const row = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`razorpay-payment:${input.paymentId}`}))`;
      const again = await tx.razorpayRefund.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (again) return again;

      const intents = await tx.bookingRefund.findMany({ where: { paymentId: input.paymentId, method: 'ONLINE', status: { in: LIVE_INTENTS } } });
      if (intents.some((intent) => !intent.gatewayRefundId)) {
        throw new ConflictError('A cancellation refund is already queued for this payment. Release that one instead of creating another.');
      }

      const claims = await tx.razorpayRefund.aggregate({ where: { paymentId: input.paymentId, status: { in: NOT_RELEASED } }, _sum: { amountPaise: true } });
      const claimed = Math.max(claims._sum.amountPaise ?? 0, payment.amountRefundedPaise);
      const remaining = payment.amountPaise - claimed;
      const amount = input.full ? remaining : Number(input.amountPaise);

      if (!Number.isSafeInteger(amount) || amount < MIN_REFUND_PAISE) throw new BadRequestError('A refund must be at least ₹1.');
      if (amount > remaining) {
        throw new BadRequestError(`Only ₹${(Math.max(remaining, 0) / 100).toFixed(2)} of this payment is left to refund.`);
      }

      const created = await tx.razorpayRefund.create({ data: {
        paymentId: input.paymentId,
        idempotencyKey: input.idempotencyKey,
        amountPaise: amount,
        source: input.source ?? 'ADMIN',
        ruleKey: input.ruleKey,
        reason: input.reason.slice(0, 500),
        requestedByUserId: input.actor.userId ?? null,
        requestedByName: input.actor.name ?? null,
      } });
      await logPaymentAction(tx, { paymentId: input.paymentId, refundId: created.id, action: 'REFUND_REQUESTED', actor: input.actor,
        reason: input.reason, details: { amountPaise: amount, full: Boolean(input.full), acknowledgedRisk: risk ? Boolean(input.acknowledgeRisk) : undefined, ruleKey: input.ruleKey } });
      return created;
    });

    await this.process(row);
    return prisma.razorpayRefund.findUniqueOrThrow({ where: { id: row.id } });
  }

  private static replay(row: RazorpayRefund, input: CreateRefundInput) {
    const sameAmount = input.full || input.amountPaise === row.amountPaise;
    if (row.paymentId !== input.paymentId || !sameAmount) {
      throw new ConflictError('This request id was already used for a different refund.');
    }
    return row;
  }

  /** Submits one refund. Retries reuse the same id, so a lost response cannot pay twice. */
  static async process(row: RazorpayRefund) {
    const token = crypto.randomUUID();
    const claimed = await prisma.razorpayRefund.updateMany({ where: { id: row.id,
      status: { in: ['QUEUED', 'RETRY', 'SUBMITTED'] }, nextAttemptAt: { lte: new Date() },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
    }, data: { leaseToken: token, leaseUntil: new Date(Date.now() + 120_000), attempts: { increment: 1 } } });
    if (!claimed.count) return;

    try {
      assertGatewayMatchesMode();
      await this.record(row, await this.submit(row));
    } catch (error: any) {
      const status = error?.response?.status ?? error?.statusCode;
      const review = error?.definitive || (status >= 400 && status < 500 && ![408, 409, 429].includes(status)) || row.attempts >= 19;
      const message = String(error?.response?.data?.error?.description ?? error?.error?.description ?? error?.message ?? 'Refund failed').slice(0, 500);
      await prisma.razorpayRefund.updateMany({ where: { id: row.id, leaseToken: token, status: { notIn: ['PROCESSED', 'FAILED'] } }, data: {
        status: review ? 'REVIEW' : 'RETRY', lastError: message, leaseUntil: null, leaseToken: null,
        nextAttemptAt: new Date(Date.now() + Math.min(3_600_000, 15_000 * 2 ** Math.min(row.attempts, 8))),
      } });
      await logPaymentAction(prisma, { paymentId: row.paymentId, refundId: row.id, action: review ? 'REFUND_NEEDS_REVIEW' : 'REFUND_WILL_RETRY', actor: SYSTEM_ACTOR, reason: message });
      logger.error(`Razorpay refund ${row.id}: ${message}`);
      await classifyStored(row.paymentId).catch(() => null);
    }
  }

  private static async submit(row: RazorpayRefund) {
    if (row.gatewayRefundId) return razorpay.refunds.fetch(row.gatewayRefundId);

    // An earlier attempt may have succeeded with its response lost.
    const existing = await razorpay.payments.fetchMultipleRefund(row.paymentId, { count: 100 });
    const ours = (existing?.items ?? []).find((item: any) => item?.notes?.docnityPaymentRefundId === row.id);
    if (ours) return ours;

    const payment = await razorpay.payments.fetch(row.paymentId);
    const left = Number(payment.amount) - Number(payment.amount_refunded ?? 0);
    if (payment.status !== 'captured' || payment.currency !== 'INR' || row.amountPaise > left) {
      throw Object.assign(new Error(`Razorpay shows ₹${(Math.max(left, 0) / 100).toFixed(2)} left to refund on a ${payment.status} payment. Refund not sent.`), { definitive: true });
    }

    // SDK 2.x drops custom headers. Same endpoint and reasoning as BookingRefundService.
    const response = await axios.post(`https://api.razorpay.com/v1/payments/${encodeURIComponent(row.paymentId)}/refund`, {
      amount: row.amountPaise, speed: 'normal', receipt: row.id,
      notes: { docnityPaymentRefundId: row.id },
    }, { auth: { username: config.RAZORPAY_KEY_ID!, password: config.RAZORPAY_KEY_SECRET! },
      headers: { 'X-Refund-Idempotency': row.id }, timeout: 30_000 });
    return response.data;
  }

  private static statusFrom(gatewayStatus: string) {
    if (gatewayStatus === 'processed') return 'PROCESSED';
    if (gatewayStatus === 'failed') return 'FAILED';
    return 'SUBMITTED';
  }

  /** Applies a refund entity to its row. Safe to run repeatedly and out of order. */
  private static async record(row: RazorpayRefund, refund: any) {
    if (!refund?.id || refund.payment_id !== row.paymentId || Number(refund.amount) !== row.amountPaise || (refund.currency && refund.currency !== 'INR')) {
      throw Object.assign(new Error('Gateway refund identity or amount does not match this refund.'), { definitive: true });
    }
    const status = this.statusFrom(refund.status);
    const completed = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`razorpay-payment:${row.paymentId}`}))`;
      const changed = await tx.razorpayRefund.updateMany({ where: { id: row.id, status: { not: 'PROCESSED' } }, data: {
        gatewayRefundId: refund.id, status, attempts: 0,
        processedAt: status === 'PROCESSED' ? new Date() : null,
        lastError: status === 'FAILED' ? 'Razorpay reported this refund as failed.' : null,
        nextAttemptAt: new Date(Date.now() + 5 * 60_000), leaseUntil: null, leaseToken: null,
      } });
      if (!changed.count) return false;
      await logPaymentAction(tx, { paymentId: row.paymentId, refundId: row.id, action: `REFUND_${status}`, actor: SYSTEM_ACTOR, details: { gatewayRefundId: refund.id } });
      return status === 'PROCESSED';
    });
    if (completed) await this.afterProcessed(row.paymentId, row);
    else await classifyStored(row.paymentId).catch(() => null);
  }

  /** Once the whole payment is back with the patient, the records around it must say so. */
  private static async afterProcessed(paymentId: string, row: Pick<RazorpayRefund, 'source'>) {
    const payment = razorpay ? await refreshFromGateway(paymentId).catch(() => null) : null;
    const current = payment ?? await prisma.razorpayPayment.findUnique({ where: { id: paymentId } });
    if (!current) return;

    const processed = await prisma.razorpayRefund.aggregate({ where: { paymentId, status: 'PROCESSED' }, _sum: { amountPaise: true } });
    const fullyReturned = Math.max(processed._sum.amountPaise ?? 0, current.amountRefundedPaise) >= current.amountPaise;
    if (!fullyReturned || row.source === 'CANCELLATION') {
      await classifyStored(paymentId);
      return;
    }

    await prisma.$transaction(async (tx) => {
      const intents = await tx.bookingRefund.findMany({ where: { paymentId, method: 'ONLINE', status: { not: 'PROCESSED' } } });
      for (const intent of intents) await BookingRefundService.closeCovered(tx, intent);
      if (!current.bookingId || !current.linkSettled || current.purpose !== 'BOOKING') return;
      // A duplicate capture never paid for the booking, so it never gets here.
      await BookingRefundService.markPaymentReturned(tx, current.bookingId, paymentId);
    });
    await classifyStored(paymentId);
  }

  /**
   * Takes in any refund Razorpay knows about: our own, the cancellation flow's or
   * one made on the dashboard. Called by the webhook and the sync, so missing one
   * is recoverable and seeing one twice is harmless.
   */
  static async recordGatewayRefund(entity: any, paymentEntity?: any) {
    if (!entity?.id || !entity?.payment_id) return;

    if (paymentEntity?.id === entity.payment_id) {
      await upsertPayment(paymentEntity, 'WEBHOOK', { classify: false });
    } else if (!(await prisma.razorpayPayment.findUnique({ where: { id: entity.payment_id }, select: { id: true } }))) {
      if (!razorpay) return;
      await upsertPayment(await razorpay.payments.fetch(entity.payment_id), 'SYNC', { authoritative: true, classify: false });
    }

    const ownId = entity.notes?.docnityPaymentRefundId ? String(entity.notes.docnityPaymentRefundId) : null;
    const known = await prisma.razorpayRefund.findFirst({ where: { OR: [
      { gatewayRefundId: entity.id }, ...(ownId ? [{ id: ownId }] : []),
    ] } });
    if (known) {
      if (Number(entity.amount) === known.amountPaise && known.status !== 'PROCESSED') await this.record(known, entity);
      return;
    }

    const bookingRefundId = entity.notes?.docnityRefundId ? String(entity.notes.docnityRefundId) : null;
    const status = this.statusFrom(entity.status);
    const source = bookingRefundId ? 'CANCELLATION' : 'EXTERNAL';
    const mirrored = await prisma.razorpayRefund.upsert({
      where: { gatewayRefundId: entity.id },
      update: {},
      create: {
        paymentId: entity.payment_id, idempotencyKey: `gateway_${entity.id}`, gatewayRefundId: entity.id,
        bookingRefundId, amountPaise: Number(entity.amount), status, source,
        requestedByName: source === 'EXTERNAL' ? 'Razorpay dashboard' : 'Cancellation flow',
        reason: source === 'EXTERNAL' ? 'Refund made outside Docnity' : 'Booking cancellation',
        processedAt: status === 'PROCESSED' ? new Date() : null,
      },
    });
    await logPaymentAction(prisma, { paymentId: entity.payment_id, refundId: mirrored.id, action: `REFUND_SEEN_${source}`, actor: SYSTEM_ACTOR,
      details: { gatewayRefundId: entity.id, amountPaise: Number(entity.amount), status } });
    if (status === 'PROCESSED') await this.afterProcessed(entity.payment_id, mirrored);
    else await classifyStored(entity.payment_id);
  }

  /** Puts a reviewed refund back in the queue under the same id. */
  static async retry(refundId: string, actor: PaymentActor, reason: string) {
    const row = await prisma.razorpayRefund.findUnique({ where: { id: refundId } });
    if (!row) throw new NotFoundError('Refund not found.');
    if (row.source !== 'ADMIN' && row.source !== 'AUTOMATION') throw new BadRequestError('This refund was not issued from this screen.');
    if (!['REVIEW', 'RETRY'].includes(row.status)) throw new BadRequestError(`A ${row.status} refund cannot be retried.`);
    await prisma.razorpayRefund.update({ where: { id: row.id }, data: { status: 'QUEUED', attempts: 0, lastError: null, nextAttemptAt: new Date(), leaseUntil: null, leaseToken: null } });
    await logPaymentAction(prisma, { paymentId: row.paymentId, refundId: row.id, action: 'REFUND_RETRIED', actor, reason });
    await this.process({ ...row, status: 'QUEUED', attempts: 0 });
    return prisma.razorpayRefund.findUniqueOrThrow({ where: { id: row.id } });
  }

  /** Gives up on a refund Razorpay never accepted, releasing its claim on the amount. */
  static async void(refundId: string, actor: PaymentActor, reason: string) {
    assertGatewayMatchesMode();
    const row = await prisma.razorpayRefund.findUnique({ where: { id: refundId } });
    if (!row) throw new NotFoundError('Refund not found.');
    if (row.status !== 'REVIEW' || row.gatewayRefundId) throw new BadRequestError('Only a refund under review that never reached Razorpay can be voided.');
    const existing = await razorpay.payments.fetchMultipleRefund(row.paymentId, { count: 100 });
    if ((existing?.items ?? []).some((item: any) => item?.notes?.docnityPaymentRefundId === row.id)) {
      throw new ConflictError('Razorpay does have this refund. Refresh the payment instead of voiding it.');
    }
    await prisma.razorpayRefund.updateMany({ where: { id: row.id, status: 'REVIEW' }, data: { status: 'VOIDED', leaseUntil: null, leaseToken: null } });
    await logPaymentAction(prisma, { paymentId: row.paymentId, refundId: row.id, action: 'REFUND_VOIDED', actor, reason });
    await classifyStored(row.paymentId);
    return prisma.razorpayRefund.findUniqueOrThrow({ where: { id: row.id } });
  }

  /** Runs one cancellation intent on an admin's word, even with automatic refunds off. */
  static async releaseCancellationRefund(paymentId: string, bookingRefundId: string, actor: PaymentActor, reason: string) {
    assertGatewayMatchesMode();
    const intent = await prisma.bookingRefund.findUnique({ where: { id: bookingRefundId } });
    if (!intent || intent.paymentId !== paymentId || intent.method !== 'ONLINE') throw new NotFoundError('Cancellation refund not found for this payment.');
    if (intent.status === 'PROCESSED') throw new BadRequestError('This cancellation refund has already completed.');
    if (intent.status === 'REVIEW' && intent.gatewayRefundId) {
      throw new BadRequestError('Razorpay reported this refund as failed. Issue a new refund instead of replaying it.');
    }
    await logPaymentAction(prisma, { paymentId, action: 'CANCELLATION_REFUND_RELEASED', actor, reason, details: { bookingRefundId } });
    await BookingRefundService.release(bookingRefundId);
    await refreshFromGateway(paymentId).catch(() => null);
    await this.syncIntentMirror(bookingRefundId);
    return prisma.bookingRefund.findUniqueOrThrow({ where: { id: bookingRefundId } });
  }

  private static async syncIntentMirror(bookingRefundId: string) {
    const intent = await prisma.bookingRefund.findUnique({ where: { id: bookingRefundId } });
    if (!intent?.gatewayRefundId) return;
    const entity = await razorpay.refunds.fetch(intent.gatewayRefundId).catch(() => null);
    if (entity) await this.recordGatewayRefund(entity);
  }

  static async drain() {
    const rows = await prisma.razorpayRefund.findMany({ where: {
      status: { in: ['QUEUED', 'RETRY', 'SUBMITTED'] }, nextAttemptAt: { lte: new Date() },
      // A row from the other Razorpay mode can only fail here. Leave it alone.
      payment: { gatewayMode: gatewayMode() },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
    }, orderBy: { nextAttemptAt: 'asc' }, take: 50 });
    for (const row of rows) await this.process(row);
  }
}

let running = false;
let lastWorkerError: string | null = null;
export async function flushRazorpayRefunds() {
  if (running) return;
  running = true;
  try {
    await RazorpayRefundService.drain();
    lastWorkerError = null;
  } catch (error) {
    const message = (error as Error).message;
    if (message !== lastWorkerError) logger.error(`Razorpay refund worker (check migration 202611090001_razorpay_payment_ledger): ${message}`);
    lastWorkerError = message;
  } finally {
    running = false;
  }
}

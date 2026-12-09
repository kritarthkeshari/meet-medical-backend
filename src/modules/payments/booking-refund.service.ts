import crypto from 'crypto';
import axios from 'axios';
import { BookingRefund, PaymentMethod, Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import { razorpay } from '../../utils/razorpay';
import logger from '../../utils/logger';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';

type Tx = Prisma.TransactionClient;
const paise = (value: unknown) => Math.round(Number(value) * 100);
const terminal = ['PROCESSED', 'REVIEW'];

/** Persist intent in the SAME transaction that cancels the booking. Network
 * calls run after commit; unique keys and gateway idempotency survive crashes. */
export class BookingRefundService {
  static async enqueue(tx: Tx, bookingId: string, reason?: string) {
    const service = await tx.serviceBooking.findUnique({ where: { id: bookingId },
      include: { patient: { select: { userId: true } }, paymentSplits: true } });
    const companion = service && (!service.razorpayPaymentId || !service.razorpayOrderId)
      ? await tx.doctorBooking.findUnique({ where: { id: bookingId } }) ?? await tx.nursingRequest.findUnique({ where: { id: bookingId } }) : null;
    const booking = service ? { ...service, razorpayPaymentId: service.razorpayPaymentId ?? companion?.razorpayPaymentId ?? null,
      razorpayOrderId: service.razorpayOrderId ?? companion?.razorpayOrderId ?? null,
      isPaid: service.isPaid || Boolean(companion?.isPaid) } : await tx.doctorBooking.findUnique({ where: { id: bookingId },
      include: { patient: { select: { userId: true } } } }) ??
      await tx.nursingRequest.findUnique({ where: { id: bookingId },
        include: { patient: { select: { userId: true } } } });
    if (!booking || booking.status !== 'CANCELLED') return;
    const shares = service?.paymentSplits.length ? service.paymentSplits : [
      ...(Number(service?.walletAmount) > 0 ? [{ id: undefined, method: PaymentMethod.WALLET,
        amount: service!.walletAmount, status: 'PAID', reference: null }] : []),
      ...(booking.isPaid && booking.paymentMethod !== 'WALLET' ? [{ id: undefined,
        method: booking.paymentMethod, amount: Number('amount' in booking ? booking.amount : booking.estimatedPrice) - Number(service?.walletAmount ?? 0),
        status: 'PAID', reference: booking.razorpayPaymentId }] : []),
      ...(booking.isPaid && booking.paymentMethod === 'WALLET' && !Number(service?.walletAmount) ? [{ id: undefined,
        method: PaymentMethod.WALLET, amount: 'amount' in booking ? booking.amount : booking.estimatedPrice,
        status: 'PAID', reference: null }] : []),
    ];
    // Settlement and cancellation both write the booking row first. A capture
    // arriving after this commit uses enqueueLateCapture rather than reopening it.
    await tx.bookingPaymentSplit.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'FAILED' } });
    for (const share of shares) {
      const companionCaptured = share.method === 'ONLINE' && booking.isPaid && booking.razorpayPaymentId && ['PENDING', 'FAILED'].includes(share.status);
      if ((share.status !== 'PAID' && !companionCaptured) || paise(share.amount) <= 0) continue;
      const paymentId = share.method === 'ONLINE' ? share.reference || booking.razorpayPaymentId : null;
      const key = share.method === 'ONLINE' && paymentId ? `online_${paymentId}` : `share_${share.id ?? `${bookingId}_${share.method}`}`;
      await tx.bookingRefund.upsert({ where: { key }, update: {}, create: {
        key, bookingId, userId: booking.patient.userId, splitId: share.id,
        method: share.method, amountPaise: paise(share.amount), paymentId,
        orderId: booking.razorpayOrderId, reason: reason?.slice(0, 500),
        status: share.method === 'WALLET' || (share.method === 'ONLINE' && paymentId && booking.razorpayOrderId) ? 'QUEUED' : 'REVIEW',
        lastError: share.method === 'ONLINE' && (!paymentId || !booking.razorpayOrderId) ? 'Missing captured payment/order reference' :
          !['WALLET', 'ONLINE'].includes(share.method) ? 'Payment collected outside Razorpay; manual refund required' : null,
      } });
    }
    if (service?.couponCode) {
      for (const redemption of await tx.couponRedemption.findMany({ where: { bookingId } })) {
        await tx.couponRedemption.delete({ where: { id: redemption.id } });
        await tx.coupon.update({ where: { id: redemption.couponId }, data: { usedCount: { decrement: 1 } } });
      }
    }
  }

  static async enqueueLateCapture(bookingId: string, payment: any) {
    return prisma.$transaction(async tx => {
      const service = await tx.serviceBooking.findUnique({ where: { id: bookingId } });
      const companion = await tx.doctorBooking.findUnique({ where: { id: bookingId } }) ?? await tx.nursingRequest.findUnique({ where: { id: bookingId } });
      const booking = service ? { ...service, razorpayOrderId: service.razorpayOrderId ?? companion?.razorpayOrderId ?? null } : companion;
      if (!booking || booking.status !== 'CANCELLED' || booking.razorpayOrderId !== payment.order_id ||
          !['captured', 'refunded'].includes(payment.status) || payment.currency !== 'INR') throw new Error('Invalid late capture');
      const patient = await tx.patientProfile.findUniqueOrThrow({ where: { id: booking.patientId } });
      const split = await tx.bookingPaymentSplit.findFirst({ where: { bookingId, method: 'ONLINE' } });
      const expected = split ? paise(split.amount) : paise('amount' in booking ? booking.amount : booking.estimatedPrice) - paise(service?.walletAmount ?? 0);
      if (Number(payment.amount) !== expected || !Number.isSafeInteger(expected) || expected <= 0) throw new Error('Late capture amount mismatch');
      if (split && split.status !== 'REFUNDED') await tx.bookingPaymentSplit.update({ where: { id: split.id },
        data: { status: 'PAID', reference: payment.id, settledAt: new Date() } });
      const intent = await tx.bookingRefund.upsert({ where: { key: `online_${payment.id}` }, update: {}, create: {
        key: `online_${payment.id}`, bookingId, userId: patient.userId, splitId: split?.id,
        method: 'ONLINE', amountPaise: expected, paymentId: payment.id, orderId: payment.order_id,
        reason: 'Payment captured after booking cancellation',
      } });
      if (intent.status !== 'PROCESSED') {
        // A wallet refund may have finished before the late online capture.
        // The booking now has another collected portion awaiting return.
        await tx.serviceBooking.updateMany({ where: { id: bookingId }, data: { paymentStatus: 'PAID', isPaid: false } });
        await tx.doctorBooking.updateMany({ where: { id: bookingId }, data: { paymentStatus: 'PAID', isPaid: false } });
        await tx.nursingRequest.updateMany({ where: { id: bookingId }, data: { paymentStatus: 'PAID', isPaid: false } });
      }
    });
  }

  /** Fetching current gateway state makes duplicate/out-of-order webhooks harmless. */
  static async reconcileGateway(entity: any) {
    if (!entity?.id) return;
    const row = await prisma.bookingRefund.findFirst({ where: { OR: [
      { gatewayRefundId: entity.id }, ...(entity.notes?.docnityRefundId ? [{ id: String(entity.notes.docnityRefundId) }] : []),
    ] } });
    if (!row) return;
    const current = await razorpay.refunds.fetch(entity.id);
    await this.recordGateway(row, current);
  }

  private static async recordGateway(row: BookingRefund, refund: any) {
    if (!refund?.id || refund.payment_id !== row.paymentId || Number(refund.amount) !== row.amountPaise || refund.currency !== 'INR') {
      throw new Error('Gateway refund identity/amount mismatch');
    }
    await prisma.$transaction(async tx => {
      // Serialize completion, webhook and polling; never regress processed state.
      const changed = await tx.bookingRefund.updateMany({ where: { id: row.id, status: { not: 'PROCESSED' } }, data: {
        gatewayRefundId: refund.id, status: refund.status === 'processed' ? 'PROCESSED' : refund.status === 'failed' ? 'REVIEW' : 'SUBMITTED',
        // Count consecutive unsuccessful checks, not days of successful polling.
        attempts: 0,
        processedAt: refund.status === 'processed' ? new Date() : null,
        lastError: refund.status === 'failed' ? 'Razorpay refund failed; inspect dashboard before a replacement refund' : null,
        nextAttemptAt: new Date(Date.now() + 60_000), leaseUntil: null, leaseToken: null,
      } });
      if (changed.count && refund.status === 'processed') await this.complete(tx, row);
    });
    if (refund.status === 'failed') logger.error(`Booking refund ${row.id} requires review: gateway refund ${refund.id} failed.`);
  }

  private static async complete(tx: Tx, row: BookingRefund) {
    // Two different portions can finish concurrently. Serialize aggregate
    // calculation so the last completion sees all committed earlier portions.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-refund:${row.bookingId}`}))`;
    if (row.splitId) await tx.bookingPaymentSplit.updateMany({ where: { id: row.splitId }, data: { status: 'REFUNDED', settledAt: new Date() } });
    const remaining = await tx.bookingRefund.count({ where: { bookingId: row.bookingId, status: { not: 'PROCESSED' } } });
    const paid = await tx.bookingPaymentSplit.count({ where: { bookingId: row.bookingId, status: 'PAID' } });
    if (remaining === 0 && paid === 0) {
      await tx.serviceBooking.updateMany({ where: { id: row.bookingId, status: 'CANCELLED' }, data: { paymentStatus: 'REFUNDED', isPaid: false } });
      await tx.doctorBooking.updateMany({ where: { id: row.bookingId, status: 'CANCELLED' }, data: { paymentStatus: 'REFUNDED', isPaid: false } });
      await tx.nursingRequest.updateMany({ where: { id: row.bookingId, status: 'CANCELLED' }, data: { paymentStatus: 'REFUNDED', isPaid: false } });
    }
  }

  /**
   * Closes an intent because the same money already went back through the admin
   * payments screen. Sending it again would be refused by Razorpay at best.
   */
  static async closeCovered(tx: Tx, row: BookingRefund) {
    const closed = await tx.bookingRefund.updateMany({ where: { id: row.id, status: { not: 'PROCESSED' } }, data: {
      status: 'PROCESSED', processedAt: new Date(), lastError: 'Already refunded from the admin payments screen',
      leaseUntil: null, leaseToken: null,
    } });
    if (closed.count) await this.complete(tx, row);
  }

  /** Records that an online payment was returned in full, without changing the booking's own status. */
  static async markPaymentReturned(tx: Tx, bookingId: string, paymentId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-refund:${bookingId}`}))`;
    await tx.bookingPaymentSplit.updateMany({ where: { bookingId, method: 'ONLINE', reference: paymentId },
      data: { status: 'REFUNDED', settledAt: new Date() } });
    const open = await tx.bookingRefund.count({ where: { bookingId, status: { not: 'PROCESSED' } } });
    const paid = await tx.bookingPaymentSplit.count({ where: { bookingId, status: 'PAID' } });
    if (open > 0 || paid > 0) return;
    const where = { id: bookingId, OR: [{ razorpayPaymentId: paymentId }, { razorpayPaymentId: null }] };
    const data = { paymentStatus: 'REFUNDED' as const, isPaid: false };
    await tx.serviceBooking.updateMany({ where, data });
    await tx.doctorBooking.updateMany({ where, data });
    await tx.nursingRequest.updateMany({ where, data });
  }

  /** An admin's explicit go-ahead for one intent, so it runs even with automatic refunds off. */
  static async release(id: string) {
    const released = await prisma.bookingRefund.updateMany({ where: { id, method: 'ONLINE', status: { in: ['QUEUED', 'RETRY', 'REVIEW'] }, gatewayRefundId: null,
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
    data: { status: 'QUEUED', nextAttemptAt: new Date(), lastError: null } });
    const row = await prisma.bookingRefund.findUniqueOrThrow({ where: { id } });
    if (released.count || row.status === 'SUBMITTED') await this.process(row, { released: true });
  }

  static async process(row: BookingRefund, options: { released?: boolean } = {}) {
    if (terminal.includes(row.status)) return;
    if (row.method === 'ONLINE' && !config.BOOKING_AUTO_REFUNDS_ENABLED && !options.released) return;
    const token = crypto.randomUUID();
    const claimed = await prisma.bookingRefund.updateMany({ where: { id: row.id,
      status: { in: ['QUEUED', 'RETRY', 'SUBMITTED'] }, nextAttemptAt: { lte: new Date() },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
    }, data: { leaseToken: token, leaseUntil: new Date(Date.now() + 120_000), attempts: { increment: 1 } } });
    if (!claimed.count) return;
    try {
      if (row.method === 'WALLET') {
        await prisma.$transaction(async tx => {
          // Credit, balance increment and outbox completion commit together.
          const lock = await tx.bookingRefund.updateMany({ where: { id: row.id, leaseToken: token, status: { not: 'PROCESSED' } }, data: { status: 'PROCESSED', processedAt: new Date(), leaseToken: null, leaseUntil: null } });
          if (!lock.count) return;
          const credit = await PatientWalletService.credit({ userId: row.userId, amount: row.amountPaise / 100,
            type: 'REFUND', bucket: 'REFUND', title: 'Booking refund', description: row.reason ?? 'Booking cancelled', bookingId: row.bookingId,
            reference: row.splitId ? `PWREF-SPLIT-${row.splitId}` : `PWREF-${row.bookingId}` }, tx);
          if (paise(credit.amount) !== row.amountPaise) throw new Error('Existing wallet refund amount differs from refund intent');
          await this.complete(tx, row);
        });
      } else if (row.method === 'ONLINE') {
        if (!config.RAZORPAY_KEY_ID?.startsWith(`rzp_${config.RAZORPAY_MODE}_`) || !config.RAZORPAY_KEY_SECRET || !razorpay) throw new Error('Razorpay key does not match configured refund mode');
        if (row.gatewayRefundId) {
          await this.recordGateway(row, await razorpay.refunds.fetch(row.gatewayRefundId));
        } else {
          const payment = await razorpay.payments.fetch(row.paymentId);
          if (payment.order_id !== row.orderId || !['captured', 'refunded'].includes(payment.status) || payment.currency !== 'INR' || Number(payment.amount) !== row.amountPaise) throw new Error('Captured payment does not match refund ledger');
          // Money already returned through the admin payments screen must not be
          // requested again. A part refund leaves this full intent impossible.
          const others = await prisma.razorpayRefund.findMany({ where: { paymentId: row.paymentId!,
            source: { in: ['ADMIN', 'AUTOMATION', 'EXTERNAL'] }, status: { notIn: ['FAILED', 'VOIDED'] } } }).catch(() => []);
          const returned = others.filter(other => other.status === 'PROCESSED').reduce((sum, other) => sum + other.amountPaise, 0);
          if (returned >= row.amountPaise) {
            await prisma.$transaction(tx => this.closeCovered(tx, row));
            return;
          }
          if (others.length) throw Object.assign(new Error('Part of this payment was refunded separately. Refund the rest from the admin payments screen.'), { definitive: true });
          // SDK 2.x drops custom headers. Use the documented HTTP endpoint with
          // an immutable body and durable idempotency key, including after timeout.
          const response = await axios.post(`https://api.razorpay.com/v1/payments/${encodeURIComponent(row.paymentId!)}/refund`, {
            amount: row.amountPaise, speed: 'normal', receipt: row.id,
            notes: { docnityRefundId: row.id, bookingId: row.bookingId },
          }, { auth: { username: config.RAZORPAY_KEY_ID, password: config.RAZORPAY_KEY_SECRET },
            headers: { 'X-Refund-Idempotency': row.id }, timeout: 30_000 });
          await this.recordGateway(row, response.data);
        }
      }
    } catch (error: any) {
      const status = error?.response?.status ?? error?.statusCode;
      // Ambiguous failures remain retryable with the SAME key. Definitive 4xx
      // or exhausted retries require operator review, never a new payment/key.
      const review = error?.definitive || (status >= 400 && status < 500 && ![408, 409, 429].includes(status)) || row.attempts >= 19;
      const message = String(error?.response?.data?.error?.description ?? error?.error?.description ?? error?.message ?? 'Refund failed').slice(0, 500);
      await prisma.bookingRefund.updateMany({ where: { id: row.id, leaseToken: token, status: { not: 'PROCESSED' } }, data: {
        status: review ? 'REVIEW' : 'RETRY', lastError: message, leaseUntil: null, leaseToken: null,
        nextAttemptAt: new Date(Date.now() + Math.min(3_600_000, 15_000 * 2 ** Math.min(row.attempts, 8))),
      } });
      logger.error(`Booking refund ${row.id}: ${message}`);
    }
  }

  static async drain(bookingId?: string) {
    const rows = await prisma.bookingRefund.findMany({ where: { ...(bookingId ? { bookingId } : {}),
      ...(!config.BOOKING_AUTO_REFUNDS_ENABLED ? { method: PaymentMethod.WALLET } : {}),
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
      status: { in: ['QUEUED', 'RETRY', 'SUBMITTED'] }, nextAttemptAt: { lte: new Date() } }, orderBy: { nextAttemptAt: 'asc' }, take: 50 });
    for (const row of rows) await this.process(row);
  }

  static async summary(bookingId: string) {
    const rows = await prisma.bookingRefund.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' } });
    const intents = rows.map(r => ({ id: r.id, method: r.method as string, amount: r.amountPaise / 100,
      destination: r.method === 'WALLET' ? 'DOCNITY_WALLET' : r.method === 'ONLINE' ? 'ORIGINAL_PAYMENT_SOURCE' : 'MANUAL',
      status: r.status, refundId: r.gatewayRefundId, processedAt: r.processedAt }));
    // Refunds issued from the admin payments screen belong on the same list. A
    // ledger that is not there yet must never break a cancellation.
    const direct = await prisma.razorpayRefund.findMany({ where: { source: { in: ['ADMIN', 'AUTOMATION', 'EXTERNAL'] }, status: { not: 'VOIDED' }, payment: { bookingId } }, orderBy: { createdAt: 'asc' } })
      .catch(() => []);
    return [...intents, ...direct.map(r => ({ id: r.id, method: 'ONLINE', amount: r.amountPaise / 100,
      destination: 'ORIGINAL_PAYMENT_SOURCE', status: r.status, refundId: r.gatewayRefundId, processedAt: r.processedAt }))];
  }
}

let running = false;
let lastWorkerError: string | null = null;
export async function flushBookingRefunds() {
  if (running) return;
  running = true;
  try { await BookingRefundService.drain(); lastWorkerError = null; }
  catch (error) {
    const message = (error as Error).message;
    if (message !== lastWorkerError) logger.error(`Booking refund worker (check database and migration 202610160003_booking_refunds): ${message}`);
    lastWorkerError = message;
  }
  finally { running = false; }
}

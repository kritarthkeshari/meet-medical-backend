import { BookingRefundService } from './booking-refund.service';
import { ProviderCollectionService } from './provider-collection.service';
import { razorpay } from '../../utils/razorpay';
import { onBookingCreated, onPaymentFailed } from '../admin-notifications/admin-notifications.hooks';
import crypto from 'crypto';
import prisma from '../../utils/prisma';
import { NotFoundError, BadRequestError, ConflictError, ForbiddenError } from '../../utils/errors';
import config from '../../config';
import { BookingPaymentStatus, BookingStatus, PaymentMethod, PaymentStatus, Role, Prisma } from '@prisma/client';
import logger from '../../utils/logger';
import { eventEmitter } from '../../utils/emitter';
import { syncBookingPayment, syncBookingStatus } from '../../utils/booking-sync.util';
import { onBookingCreated as leadsOnBookingCreated, onPaymentAttemptFailed, onPaymentStarted } from '../crm/lead-capture.service';
import { SettingsService } from '../settings/settings.service';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import { broadcastNewBooking, parseBookingNotesForBroadcast } from '../../utils/booking-broadcast.util';
import { InstantVisitService } from '../instant-visit/instant-visit.service';
import { BookingPaymentService } from '../bookings/booking-payment.service';
import { PushNotificationService } from '../../utils/push-notification';
import { classifyStored, upsertPayment } from './razorpay-ledger.service';
import { RazorpayRefundService } from './razorpay-refund.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';

class CancelledBookingPaymentRefunded extends Error {}

export class PaymentsService {
  private static async refundLateCapture(bookingId: string, paymentId: string) {
    const payment = await razorpay.payments.fetch(paymentId);
    await BookingRefundService.enqueueLateCapture(bookingId, payment);
    await BookingRefundService.drain(bookingId);
  }
  private static requireGateway() {
    if (!razorpay || !config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) {
      throw new BadRequestError('Online payments are not configured yet. Choose another payment method.');
    }
  }

  private static async ownedBooking(bookingId: string, bookingType: string, userId: string) {
    const delegate = this.getModelDelegate(bookingType) as any;
    const booking = await delegate.findUnique({
      where: { id: bookingId },
      include: { patient: { select: { userId: true } },
        ...(bookingType.toUpperCase() === 'SERVICE' ? { paymentSplits: true } : {}) },
    });
    if (!booking) throw new NotFoundError('Booking not found');
    if (booking.patient?.userId !== userId) throw new ForbiddenError('This booking belongs to another account.');
    return booking;
  }

  private static duePaise(booking: any, bookingType: string): number {
    if (bookingType.toUpperCase() === 'SERVICE' && booking.paymentSplits?.length) {
      const online = booking.paymentSplits.filter((s: any) => s.method === PaymentMethod.ONLINE);
      if (online.length !== 1) throw new BadRequestError('This booking has no online payment due.');
      if (online[0].status === BookingPaymentStatus.PAID) return 0;
      return Math.round(Number(online[0].amount) * 100);
    }
    if (booking.paymentMethod !== PaymentMethod.ONLINE) {
      throw new BadRequestError('This booking was not placed for online payment.');
    }
    return Math.round(Number(booking.amount ?? booking.estimatedPrice) * 100);
  }

  private static assertCaptured(payment: any, orderId: string, amount: number): void {
    if (payment?.order_id !== orderId || payment?.status !== 'captured' ||
        payment?.currency !== 'INR' || Number(payment?.amount) !== amount) {
      throw new BadRequestError('Payment is not captured for the expected order and amount yet. Please retry confirmation.');
    }
  }

  private static async settle(bookingId: string, bookingType: string, orderId: string, paymentId: string, payment: any) {
    const type = bookingType.toUpperCase();
    const delegate = this.getModelDelegate(type) as any;
    const current = await delegate.findUnique({ where: { id: bookingId },
      include: type === 'SERVICE' ? { paymentSplits: true } : undefined });
    if (!current || current.razorpayOrderId !== orderId) throw new BadRequestError('Payment order does not match this booking.');
    if (current.razorpayPaymentId === paymentId && current.status !== 'CANCELLED') return current;
    if (current.isPaid && current.status !== 'CANCELLED') throw new BadRequestError('This booking was already settled by another payment. Contact support for a refund.');
    if (current.status === 'CANCELLED') {
      await this.refundLateCapture(bookingId, paymentId);
      throw new CancelledBookingPaymentRefunded('Booking remains cancelled; refund is tracked separately.');
    }
    this.assertCaptured(payment, orderId, this.duePaise(current, type));

    const updated = await prisma.$transaction(async (tx) => {
      // A conditional write is the settlement lock. Only one callback/webhook
      // can claim this booking, even when both arrive concurrently.
      const txModel = type === 'SERVICE' ? tx.serviceBooking :
        type === 'DOCTOR' ? tx.doctorBooking : tx.nursingRequest;
      const claimed = await (txModel as any).updateMany({
        where: { id: bookingId, razorpayOrderId: orderId, razorpayPaymentId: null,
          isPaid: false, status: { not: 'CANCELLED' } },
        data: { razorpayPaymentId: paymentId },
      });
      if (claimed.count !== 1) return null;
      if (type === 'SERVICE') {
        const online = await tx.bookingPaymentSplit.findFirst({
          where: { bookingId, method: PaymentMethod.ONLINE, status: BookingPaymentStatus.PENDING },
        });
        if (!online) throw new BadRequestError('Online payment share is missing.');
        await tx.bookingPaymentSplit.update({ where: { id: online.id }, data: {
          status: BookingPaymentStatus.PAID, reference: paymentId, settledAt: new Date(),
        } });
        const pending = await tx.bookingPaymentSplit.count({
          where: { bookingId, status: BookingPaymentStatus.PENDING },
        });
        if (pending === 0) await tx.serviceBooking.update({ where: { id: bookingId },
          data: { isPaid: true, paymentStatus: PaymentStatus.PAID } });
      } else {
        await (txModel as any).update({ where: { id: bookingId },
          data: { isPaid: true, paymentStatus: PaymentStatus.PAID } });
      }
      return (txModel as any).findUnique({ where: { id: bookingId } });
    });
    if (!updated) {
      const latest = await delegate.findUnique({ where: { id: bookingId } });
      if (latest?.status === 'CANCELLED') {
        await this.refundLateCapture(bookingId, paymentId);
        throw new CancelledBookingPaymentRefunded('Captured payment refunded; booking remains cancelled.');
      }
      if (!latest?.isPaid) throw new BadRequestError('Payment settlement is still pending. Please retry confirmation.');
      return latest;
    }
    await syncBookingPayment(bookingId, updated.isPaid, updated.paymentStatus, paymentId);
    eventEmitter.emit('booking_paid', { ...updated, bookingType: type });
    if (type === 'SERVICE' && updated.isPaid) {
      onBookingCreated(updated.id);
      const patient = await prisma.patientProfile.findUnique({ where: { id: updated.patientId },
        select: { userId: true } });
      if (patient) leadsOnBookingCreated({ userId: patient.userId, bookingId: updated.id,
        serviceType: updated.serviceType, amount: updated.amount });
      if (updated.serviceType === 'NURSE_VISIT' && updated.notes) {
        try {
          const serviceName = JSON.parse(updated.notes).serviceName;
          const { default: redis, isRedisReady } = require('../../utils/redis');
          if (serviceName && isRedisReady()) await redis.incr(`nursing:bookedCount:${serviceName}`);
        } catch (error) { logger.warn(`Could not update booked count for ${updated.id}: ${(error as Error).message}`); }
      }
    }
    if (type === 'SERVICE' && updated.isPaid && updated.staffId) {
      const staff = await prisma.staffProfile.findUnique({ where: { id: updated.staffId },
        select: { userId: true } });
      if (staff) {
        const info = parseBookingNotesForBroadcast(updated.notes);
        void PushNotificationService.sendBookingToUser(staff.userId, {
          id: updated.id, patientName: info.patientName ?? 'Patient',
          patientPhone: info.patientPhone ?? '', age: info.age ?? 0,
          gender: info.gender ?? 'MALE', concern: info.concern ?? '',
          consultationType: updated.serviceType, amount: updated.amount,
          paymentMode: 'ONLINE',
        }).catch((error) => logger.warn(`Paid booking push failed for ${updated.id}: ${(error as Error).message}`));
      }
    } else if (type === 'SERVICE' && updated.isPaid && !updated.staffId &&
        await InstantVisitService.onPaymentSettled(updated.id)) {
      // An instant home visit is dispatched by admin, not broadcast on payment.
    } else if (type === 'SERVICE' && updated.isPaid && !updated.staffId) {
      const info = parseBookingNotesForBroadcast(updated.notes);
      void broadcastNewBooking({ id: updated.id, serviceType: updated.serviceType,
        startLocationLat: updated.startLocationLat, startLocationLng: updated.startLocationLng,
        amount: updated.amount, scheduledAt: updated.scheduledAt,
        patientName: info.patientName, patientPhone: info.patientPhone,
        age: info.age, gender: info.gender, concern: info.concern,
        address: info.address, paymentMode: 'ONLINE' });
    }
    return updated;
  }
  private static getModelDelegate(bookingType: string) {
    switch (bookingType.toUpperCase()) {
      case 'SERVICE':
        return prisma.serviceBooking;
      case 'DOCTOR':
        return prisma.doctorBooking;
      case 'NURSING':
        return prisma.nursingRequest;
      default:
        throw new BadRequestError('Invalid booking type');
    }
  }

  /**
   * What Razorpay holds on a booking's order, before any checkout reopens.
   *
   * Reopening for money already taken is how a patient pays twice, so anything but
   * a clear "nothing has been paid" stops here, including not being able to ask.
   * A captured payment settles the booking, which is what a retry was after anyway.
   */
  private static async checkExistingOrder(bookingId: string, bookingType: string, orderId: string): Promise<'PAID' | any> {
    let order: any;
    let items: any[];
    try {
      const [fetched, list] = await Promise.all([razorpay.orders.fetch(orderId), razorpay.orders.fetchPayments(orderId)]);
      order = fetched;
      items = list?.items ?? [];
    } catch (error: any) {
      logger.error(`Could not check order ${orderId} before checkout: ${error?.error?.description ?? error?.message}`);
      throw new BadRequestError('We could not check your earlier payment, so payment was not reopened. Please try again in a moment.');
    }

    const captured = items.find((payment) => payment.status === 'captured');
    if (captured) {
      try {
        await this.settle(bookingId, bookingType, orderId, captured.id, captured);
      } catch (error) {
        // Stays flagged on the admin payments screen for someone to look at.
        logger.error(`Captured payment ${captured.id} could not settle booking ${bookingId}: ${(error as Error).message}`);
        throw new ConflictError('We have received your payment and are still confirming it. Please do not pay again. Contact support if this does not update soon.');
      }
      return 'PAID';
    }
    if (items.some((payment) => payment.status === 'authorized')) {
      throw new ConflictError('Your payment is still being processed. Please do not pay again. This usually clears within a few minutes.');
    }
    if (order.status === 'paid' || items.some((payment) => payment.status === 'refunded')) {
      throw new ConflictError('The payment for this booking was refunded, so it cannot be paid again. Please place a new booking.');
    }
    return order;
  }

  /**
   * Create Razorpay order for a specific booking
   */
  static async createOrder(bookingId: string, bookingType: string, userId: string) {
    this.requireGateway();
    const delegate = this.getModelDelegate(bookingType) as any;
    const booking = await this.ownedBooking(bookingId, bookingType, userId);
    if (booking.status === 'CANCELLED') throw new BadRequestError('This booking was cancelled after payment failed. Please place a new booking.');
    if (booking.isPaid) throw new BadRequestError('Booking is already paid');
    const amountInPaise = this.duePaise(booking, bookingType);
    if (!Number.isSafeInteger(amountInPaise) || amountInPaise < 100) {
      throw new BadRequestError('No valid online amount is due for this booking.');
    }
    if (booking.razorpayOrderId) {
      const existing = await this.checkExistingOrder(bookingId, bookingType, booking.razorpayOrderId);
      if (existing === 'PAID') return { alreadyPaid: true, paid: true, bookingId };
      if (Number(existing.amount) !== amountInPaise || existing.currency !== 'INR') {
        throw new BadRequestError('Existing payment order amount differs from the booking. Contact support.');
      }
      return { ...existing, keyId: config.RAZORPAY_KEY_ID };
    }

    const options = {
      amount: amountInPaise,
      currency: 'INR',
      receipt: booking.id,
      notes: {
        bookingId: booking.id,
        bookingType: bookingType.toUpperCase()
      }
    };

    try {
      const order = await razorpay.orders.create(options);
      
      // Update booking with razorpayOrderId
      const claimed = await delegate.updateMany({ where: { id: bookingId, razorpayOrderId: null, isPaid: false },
        data: { razorpayOrderId: order.id } });
      if (claimed.count !== 1) {
        const latest = await delegate.findUnique({ where: { id: bookingId } });
        if (!latest?.razorpayOrderId) throw new BadRequestError('Booking changed during checkout. Please refresh.');
        return { ...(await razorpay.orders.fetch(latest.razorpayOrderId)), keyId: config.RAZORPAY_KEY_ID };
      }

      // The booking now waits on this payment; if it is never made, the
      // patient becomes a "left at payment" lead.
      onPaymentStarted(bookingId, bookingType);

      return { ...order, keyId: config.RAZORPAY_KEY_ID };
    } catch (error) {
      logger.error(`Razorpay order creation failed: ${(error as Error).message}`);
      if (error instanceof BadRequestError) throw error;
      throw new BadRequestError('Could not start online payment. Please retry.');
    }
  }

  /**
   * Verify Razorpay payment signature
   */
  static async verifyPayment(bookingId: string, bookingType: string, razorpayOrderId: string, razorpayPaymentId: string, signature: string, userId: string) {
    this.requireGateway();
    const booking = await this.ownedBooking(bookingId, bookingType, userId);
    if (booking.razorpayOrderId !== razorpayOrderId) throw new BadRequestError('Order does not belong to this booking.');

    const text = `${razorpayOrderId}|${razorpayPaymentId}`;
    const expectedSignature = crypto
      .createHmac('sha256', config.RAZORPAY_KEY_SECRET!)
      .update(text)
      .digest('hex');

    const a = Buffer.from(expectedSignature, 'hex');
    const b = Buffer.from(signature, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new BadRequestError('Invalid payment signature');
    const payment = await razorpay.payments.fetch(razorpayPaymentId);
    return this.settle(bookingId, bookingType, razorpayOrderId, razorpayPaymentId, payment);
  }

  /** Recover a captured payment after the client lost its callback/connection. */
  static async reconcile(bookingId: string, bookingType: string, userId: string) {
    this.requireGateway();
    const booking = await this.ownedBooking(bookingId, bookingType, userId);
    if (booking.isPaid) return { paid: true, booking };
    if (!booking.razorpayOrderId) return { paid: false, booking };
    const list = await razorpay.orders.fetchPayments(booking.razorpayOrderId);
    for (const payment of list.items ?? []) {
      if (payment.status !== 'captured') continue;
      const settled = await this.settle(bookingId, bookingType,
        booking.razorpayOrderId, payment.id, payment);
      return { paid: Boolean(settled.isPaid), booking: settled };
    }
    return { paid: false, booking };
  }

  /** Admin's retry of a settlement that never happened. Uses Razorpay's current state. */
  static async settleFromAdmin(bookingId: string, bookingType: string, orderId: string, paymentId: string) {
    this.requireGateway();
    const payment = await razorpay.payments.fetch(paymentId);
    try {
      const settled = await this.settle(bookingId, bookingType, orderId, paymentId, payment);
      return { settled: settled?.razorpayPaymentId === paymentId, cancelled: false };
    } catch (error) {
      if (error instanceof CancelledBookingPaymentRefunded) return { settled: false, cancelled: true };
      throw error;
    }
  }

  /** End an unsuccessful SERVICE retry without ever converting it to cash-on-visit. */
  static async cancelUnpaidService(bookingId: string, userId: string) {
    const booking = await this.ownedBooking(bookingId, 'SERVICE', userId);
    if (booking.status === BookingStatus.CANCELLED) return { cancelled: true, paid: false };
    if (booking.isPaid) return { cancelled: false, paid: true };
    if (booking.paymentMethod !== PaymentMethod.ONLINE || booking.status !== BookingStatus.PENDING) {
      throw new BadRequestError('Only an unpaid, pending online service booking can be cancelled here.');
    }
    if (booking.razorpayOrderId) {
      this.requireGateway();
      // A failed app callback is not proof that no money moved. Never cancel
      // unless Razorpay confirms the order has no captured/authorised payment.
      const [order, payments] = await Promise.all([
        razorpay.orders.fetch(booking.razorpayOrderId),
        razorpay.orders.fetchPayments(booking.razorpayOrderId),
      ]);
      if (order.status === 'paid' || (payments.items ?? []).some((p: any) => p.status === 'captured')) {
        const reconciled = await this.reconcile(bookingId, 'SERVICE', userId);
        if (reconciled.paid) return { cancelled: false, paid: true };
        throw new BadRequestError('Payment was captured but could not be confirmed yet. Booking remains pending.');
      }
      if ((payments.items ?? []).some((p: any) => p.status !== 'failed')) {
        throw new BadRequestError('Payment is still being processed. Booking remains pending until its status is clear.');
      }
    }
    const claimed = await prisma.$transaction(async (tx) => {
      const result = await tx.serviceBooking.updateMany({
        where: { id: bookingId, status: BookingStatus.PENDING, isPaid: false,
          razorpayPaymentId: null, paymentMethod: PaymentMethod.ONLINE },
        data: { status: BookingStatus.CANCELLED },
      });
      if (result.count !== 1) return false;
      await tx.bookingPaymentSplit.updateMany({
        where: { bookingId, method: PaymentMethod.ONLINE, status: BookingPaymentStatus.PENDING },
        data: { status: BookingPaymentStatus.FAILED },
      });
      await BookingRefundService.enqueue(tx, bookingId, 'Online checkout cancelled');
      await tx.attendanceSession.deleteMany({ where: { bookingId } });
      await tx.doctorBooking.updateMany({ where: { id: bookingId, isPaid: false },
        data: { status: BookingStatus.CANCELLED } });
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!claimed) {
      const latest = await this.ownedBooking(bookingId, 'SERVICE', userId);
      if (latest.isPaid) return { cancelled: false, paid: true };
      if (latest.status === BookingStatus.CANCELLED) return { cancelled: true, paid: false };
      throw new BadRequestError('Payment status changed during cancellation. Please refresh.');
    }
    await syncBookingStatus(bookingId, BookingStatus.CANCELLED);
    const refund = await BookingPaymentService.refundOnCancellation({ bookingId,
      reason: 'Online payment and secure retry were not completed', actor: 'SYSTEM' });
    onPaymentAttemptFailed(bookingId, 'Online payment retry failed; booking cancelled');
    logger.info(`Online payment retry failed; service booking ${bookingId} cancelled (wallet refund ${refund.walletRefunded}).`);
    return { cancelled: true, paid: false, walletRefunded: refund.walletRefunded,
      refundPending: refund.failed.length > 0 };
  }

  /**
   * Razorpay Webhook handler
   */
  static async handleWebhook(event: any, signature: string, webhookBody: string) {
    if (!config.RAZORPAY_WEBHOOK_SECRET) throw new BadRequestError('Webhook secret is not configured.');
    const expectedSignature = crypto
      .createHmac('sha256', config.RAZORPAY_WEBHOOK_SECRET)
      .update(webhookBody)
      .digest('hex');

    const a = Buffer.from(expectedSignature, 'hex');
    const b = Buffer.from(signature || '', 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
       logger.warn('Invalid webhook signature');
       throw new BadRequestError('Invalid signature');
    }

    logger.info(`Received Razorpay webhook: ${event.event}`);

    // The ledger hears about the payment before anything can go wrong with it, so
    // a capture that fails to settle is still on record. It never blocks settlement.
    const recorded = await this.recordInLedger(event);
    try {
      await this.applyWebhook(event, recorded);
    } finally {
      const paymentId = event.payload?.payment?.entity?.id;
      if (recorded && paymentId) await classifyStored(paymentId).catch((error) => logger.error(`Ledger classify failed for ${paymentId}: ${(error as Error).message}`));
    }
  }

  private static async recordInLedger(event: any): Promise<boolean> {
    try {
      const payment = event.payload?.payment?.entity;
      if (String(event.event).startsWith('refund.')) {
        await RazorpayRefundService.recordGatewayRefund(event.payload?.refund?.entity, payment);
        return true;
      }
      if (['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'qr_code.credited'].includes(event.event) && payment) {
        return Boolean(await upsertPayment(payment, 'WEBHOOK', { enrich: true }));
      }
      return false;
    } catch (error) {
      logger.error(`Razorpay ledger could not record ${event.event}: ${(error as Error).message}`);
      return false;
    }
  }

  private static async applyWebhook(event: any, recorded: boolean) {
    if (event.event === 'qr_code.credited') {
      const qrId = event.payload?.qr_code?.entity?.id;
      if (!qrId) throw new BadRequestError('Malformed QR payment webhook.');
      await ProviderCollectionService.handleQrWebhook(qrId);
      return;
    }
    if (['refund.created', 'refund.processed', 'refund.failed'].includes(event.event)) {
      await BookingRefundService.reconcileGateway(event.payload?.refund?.entity);
      return;
    }

    // A failed attempt changes nothing in the ledger, but the back office wants
    // to know: repeated failures on one booking are usually a patient stuck at
    // checkout. Wallet top-ups are left out, since those are patient-side only.
    if (event.event === 'payment.failed') {
      const entity = event.payload?.payment?.entity;
      const bookingId = entity?.notes?.bookingId;
      if (bookingId && entity?.notes?.purpose !== 'WALLET_TOPUP' && entity?.notes?.purpose !== 'SUBSCRIPTION') {
        onPaymentFailed({
          bookingId,
          amount: typeof entity.amount === 'number' ? entity.amount / 100 : undefined,
          reason: entity.error_description ?? entity.error_reason ?? null,
          attemptId: entity.id,
        });
        onPaymentAttemptFailed(bookingId, entity.error_description ?? entity.error_reason ?? null);
      }
      return;
    }
    
    if (event.event === 'payment.captured') {
      const paymentEntity = event.payload?.payment?.entity;
      if (!paymentEntity?.order_id || !paymentEntity?.id) throw new BadRequestError('Malformed payment webhook.');
      const orderId = paymentEntity.order_id;
      const paymentId = paymentEntity.id;
      let bookingType = paymentEntity.notes?.bookingType;

      // Wallet top-ups are not bookings. They carry their own marker, and are
      // settled here so a user who never returns to the app still gets the
      // money they paid for.
      // Care-subscription checkouts carry their own marker, like wallet top-ups.
      if (paymentEntity.notes?.purpose === 'SUBSCRIPTION') {
        await SubscriptionsService.settlePayment({ orderId, paymentId, payment: paymentEntity });
        logger.info(`Subscription order ${orderId} settled via webhook.`);
        return;
      }

      if (paymentEntity.notes?.purpose === 'WALLET_TOPUP') {
        try {
          await PatientWalletService.settleTopup({ orderId, paymentId, trusted: true });
          logger.info(`Wallet top-up for order ${orderId} settled via webhook.`);
        } catch (error) {
          logger.error(`Error settling wallet top-up for order ${orderId}: ${(error as Error).message}`);
          throw error;
        }
        return;
      }

      if (!bookingType) {
        if (await prisma.serviceBooking.findUnique({ where: { razorpayOrderId: orderId }, select: { id: true } })) bookingType = 'SERVICE';
        else if (await prisma.doctorBooking.findUnique({ where: { razorpayOrderId: orderId }, select: { id: true } })) bookingType = 'DOCTOR';
        else if (await prisma.nursingRequest.findUnique({ where: { razorpayOrderId: orderId }, select: { id: true } })) bookingType = 'NURSING';
      }
      if (!bookingType) {
        if (await ProviderCollectionService.handlePaymentWebhook(paymentId)) return;
        // On the ledger and flagged for an operator. A retry cannot help, and
        // repeated failures would make Razorpay disable the webhook altogether.
        if (recorded) { logger.warn(`Captured payment ${paymentId} on order ${orderId} has no booking; flagged for review.`); return; }
        throw new NotFoundError(`Webhook order ${orderId} not found.`);
      }

      try {
        const delegate = this.getModelDelegate(bookingType) as any;
        const booking = await delegate.findFirst({
          where: { razorpayOrderId: orderId }
        });

        if (!booking) throw new NotFoundError(`Webhook order ${orderId} not found.`);
        await this.settle(booking.id, bookingType, orderId, paymentId, paymentEntity);
        logger.info(`Booking ${booking.id} of type ${bookingType} settled via webhook.`);
      } catch (error) {
        if (error instanceof CancelledBookingPaymentRefunded) return;
        logger.error(`Error processing webhook for order ${orderId}: ${(error as Error).message}`);
        throw error;
      }
    }
  }

  static async getPaymentStatus(bookingId: string, actorUserId: string, actorRole: Role) {
    let booking: any = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
    
    if (!booking) {
      booking = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
      if (!booking) {
        booking = await prisma.nursingRequest.findUnique({ where: { id: bookingId } });
      }
    }

    if (!booking) throw new NotFoundError('Booking not found');

    if (actorRole !== Role.ADMIN) {
      const [patient, staff] = await Promise.all([
        prisma.patientProfile.findUnique({ where: { userId: actorUserId }, select: { id: true } }),
        prisma.staffProfile.findUnique({ where: { userId: actorUserId }, select: { id: true } }),
      ]);
      const assignedDoctor = staff && booking.doctorId
        ? await prisma.doctorProfile.findFirst({
            where: { id: booking.doctorId, staffProfileId: staff.id }, select: { id: true },
          }) : null;
      const ownsBooking = Boolean(patient && booking.patientId === patient.id);
      const assignedStaff = Boolean(staff && (booking.staffId === staff.id || booking.nurseId === staff.id || assignedDoctor));
      if (!ownsBooking && !assignedStaff) {
        throw new ForbiddenError('This booking belongs to another account.');
      }
    }

    const paymentType = booking.paymentMethod || 'ONLINE';
    let paymentSlip = null;

    if (booking.isPaid || booking.paymentStatus === 'PAID') {
      paymentSlip = {
        receiptNo: `PS-${new Date().toISOString().split('T')[0].replace(/-/g, '')}-${bookingId.substring(0,4).toUpperCase()}`,
        url: `https://api-docnity.digontom.com/payment-slips/${bookingId}.pdf`
      };
    }

    // The admin-configured payment details, the same ones the nurse endpoint
    // returns. They used to be resolved only when the booking's stored
    // paymentMethod happened to be 'QR', so a doctor collecting for a
    // cash-on-visit booking got no QR at all and no way to switch to online.
    // Which method to use is the provider's call at the door, not something
    // fixed when the booking was made.
    const config = await SettingsService.getPaymentConfig();

    return {
      bookingId,
      amount: booking.isPaid || booking.paymentStatus === PaymentStatus.PAID ? 0 : Math.max(0, Number(booking.amount ?? booking.estimatedPrice) - Number(booking.walletAmount ?? 0)),
      currency: 'INR',
      paymentType,
      /** Normalised hint for the app's default selection. */
      paymentMode:
        String(paymentType).toUpperCase().includes('COD') ||
        String(paymentType).toUpperCase().includes('CASH')
          ? 'CASH'
          : 'ONLINE',
      paymentStatus: booking.paymentStatus,
      refunds: await BookingRefundService.summary(bookingId),
      qrImageUrl: config.qrImageUrl,
      upiId: config.upiId,
      payeeName: config.payeeName,
      // Retained for older clients that read `qrCode`.
      qrCode: config.qrImageUrl,
      paymentSlip
    };
  }

  static async completePayment(bookingId: string, actorUserId: string, actorRole: Role) {
    let delegate: any;
    let bookingType = '';
    let booking: any = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
    
    if (booking) {
      delegate = prisma.serviceBooking;
      bookingType = 'SERVICE';
    } else {
      booking = await prisma.doctorBooking.findUnique({ where: { id: bookingId } });
      if (booking) {
        delegate = prisma.doctorBooking;
        bookingType = 'DOCTOR';
      } else {
        booking = await prisma.nursingRequest.findUnique({ where: { id: bookingId } });
        if (booking) {
          delegate = prisma.nursingRequest;
          bookingType = 'NURSING';
        }
      }
    }

    if (!booking) throw new NotFoundError('Booking not found');

    if (actorRole !== Role.ADMIN) {
      const staff = await prisma.staffProfile.findUnique({ where: { userId: actorUserId } });
      if (!staff) throw new ForbiddenError('Only assigned staff can complete collection.');
      const assigned = bookingType === 'SERVICE' ? booking.staffId === staff.id :
        bookingType === 'NURSING' ? booking.nurseId === staff.id :
        Boolean(booking.doctorId && await prisma.doctorProfile.findFirst({
          where: { id: booking.doctorId, staffProfileId: staff.id }, select: { id: true },
        }));
      if (!assigned) throw new ForbiddenError('This booking is not assigned to you.');
    }
    if (booking.status === 'CANCELLED') throw new BadRequestError('Cannot collect payment for a cancelled booking.');
    await ProviderCollectionService.assertSettled(bookingType === 'SERVICE' ? 'SERVICE' : bookingType === 'DOCTOR' ? 'DOCTOR' : 'NURSING', bookingId);
    if (booking.isPaid || booking.paymentStatus === PaymentStatus.PAID) return { paymentStatus: 'PAID', amount: 0 };
    if (booking.paymentMethod !== PaymentMethod.COD && booking.paymentMethod !== PaymentMethod.QR) {
      throw new BadRequestError('Online and wallet payments must be verified through their payment providers.');
    }

    const updatedBooking = bookingType === 'SERVICE'
      ? await prisma.$transaction(async (tx) => {
          const split = await tx.bookingPaymentSplit.findFirst({
            where: { bookingId, method: booking.paymentMethod, status: BookingPaymentStatus.PENDING },
          });
          if (split) await tx.bookingPaymentSplit.update({ where: { id: split.id }, data: {
            status: BookingPaymentStatus.PAID, reference: `collected-${bookingId}`,
            settledAt: new Date(),
          } });
          const pending = await tx.bookingPaymentSplit.count({
            where: { bookingId, status: BookingPaymentStatus.PENDING },
          });
          if (pending > 0) throw new BadRequestError('Other payment shares remain unsettled.');
          return tx.serviceBooking.update({ where: { id: bookingId }, data: {
            isPaid: true, paymentStatus: PaymentStatus.PAID,
          } });
        })
      : await delegate.update({ where: { id: bookingId }, data: {
          isPaid: true, paymentStatus: PaymentStatus.PAID,
        } });

    await syncBookingPayment(bookingId, true, PaymentStatus.PAID);
    eventEmitter.emit('booking_paid', { ...updatedBooking, bookingType });

    return {
      paymentStatus: 'PAID',
      paymentSlip: {
        receiptNo: `PS-${new Date().toISOString().split('T')[0].replace(/-/g, '')}-${bookingId.substring(0,4).toUpperCase()}`,
        url: `https://api-docnity.digontom.com/payment-slips/${bookingId}.pdf`
      }
    };
  }
}

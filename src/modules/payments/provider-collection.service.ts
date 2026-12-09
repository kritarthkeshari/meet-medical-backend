import crypto from 'crypto';
import { Prisma, PaymentStatus, PaymentMethod, BookingPaymentStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import { razorpay } from '../../utils/razorpay';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors';

export type CollectionDomain = 'SERVICE' | 'NURSING' | 'DOCTOR' | 'LAB' | 'PHARMACY';
const tables = { SERVICE: 'serviceBooking', NURSING: 'nursingRequest', DOCTOR: 'doctorBooking', LAB: 'labTestBooking', PHARMACY: 'pharmacyOrder' } as const;
const links = { SERVICE: 'bookingId', NURSING: 'nursingRequestId', DOCTOR: 'doctorBookingId', LAB: 'labBookingId', PHARMACY: 'pharmacyOrderId' } as const;
export const paise = (value: unknown) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1_000_000) throw new BadRequestError('Invalid collection amount.');
  return Math.round(number * 100);
};
export function collectionItems(input: unknown) {
  if (!Array.isArray(input) || input.length > 100) throw new BadRequestError('Provide up to 100 extra medical items.');
  return input.map(item => {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const quantity = item?.quantity ?? 1;
    if (!name || name.length > 160 || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) throw new BadRequestError('Invalid extra item or quantity.');
    const price = paise(item.price);
    if (typeof item.price !== 'number') throw new BadRequestError('Extra item price must be a number.');
    if (price <= 0) throw new BadRequestError('Extra item prices must be greater than zero.');
    return { name, quantity, price: price / 100 };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.price - b.price || a.quantity - b.quantity);
}
export function bookingDue(booking: any, splits?: any[]) {
  if (booking.paymentStatus === 'REFUNDED') throw new BadRequestError('A refunded booking cannot be collected again.');
  if (booking.isPaid === true || booking.paymentStatus === 'PAID') return 0;
  if (booking.isPaid == null && booking.paymentStatus == null) throw new BadRequestError('Payment history is unavailable. Contact support to reconcile this booking before collecting.');
  if (splits?.length) {
    if (splits.some(s => !['PENDING', 'PAID'].includes(s.status))) throw new BadRequestError('Payment shares require reconciliation before collection.');
    return splits.filter(s => s.status === 'PENDING').reduce((sum, s) => sum + paise(s.amount), 0);
  }
  return Math.max(0, paise(booking.amount ?? booking.estimatedPrice ?? booking.totalAmount) - paise(booking.walletAmount ?? 0));
}

/** All money mutations are serialized by booking, including competing cash/QR requests. */
export class ProviderCollectionService {
  private static async locked<T>(domain: string, bookingId: string, work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`collection:${bookingId}`}))`;
      const table = { SERVICE: 'service_bookings', NURSING: 'nursing_requests', DOCTOR: 'doctor_bookings', LAB: 'lab_test_bookings', PHARMACY: 'pharmacy_orders' }[domain];
      if (!table) throw new BadRequestError('Invalid booking domain.');
      await tx.$queryRaw(Prisma.sql`SELECT id FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${bookingId} FOR UPDATE`);
      return work(tx);
    }, { timeout: 45000 });
  }

  static async resource(userId: string, kind: string, bookingId: string, db: any = prisma) {
    const domains: CollectionDomain[] = kind === 'CARE' ? ['SERVICE', 'NURSING'] :
      Object.prototype.hasOwnProperty.call(tables, kind) ? [kind as CollectionDomain] : [];
    if (!domains.length) throw new BadRequestError('Invalid provider collection type.');
    for (const domain of domains) {
      const booking = await db[tables[domain]].findUnique({ where: { id: bookingId },
        ...(domain === 'SERVICE' ? { include: { paymentSplits: true } } : {}) });
      if (!booking) continue;
      const vendor = domain === 'LAB' || domain === 'PHARMACY';
      const owner = await db[vendor ? 'vendorProfile' : 'staffProfile'].findUnique({ where: { userId }, select: { id: true } });
      const assigned = vendor ? booking.vendorId : domain === 'SERVICE' ? booking.staffId : domain === 'NURSING' ? booking.nurseId :
        (booking.doctorId ? (await db.doctorProfile.findUnique({ where: { id: booking.doctorId }, select: { staffProfileId: true } }))?.staffProfileId : null);
      if (!owner || owner.id !== assigned) throw new ForbiddenError('This booking is not assigned to you.');
      if (domain === 'DOCTOR') {
        const linked = await db.serviceBooking.findUnique({ where: { id: bookingId }, include: { paymentSplits: true } });
        if (linked) {
          booking.walletAmount = linked.walletAmount;
          booking.paymentSplits = linked.paymentSplits;
          booking.paymentMethod = linked.paymentMethod ?? booking.paymentMethod;
          booking.razorpayOrderId = linked.razorpayOrderId ?? booking.razorpayOrderId;
          if (linked.isPaid || linked.paymentStatus === 'PAID') { booking.isPaid = true; booking.paymentStatus = 'PAID'; }
        }
      }
      return { domain, booking, ownerId: owner.id, ownerType: vendor ? 'VENDOR' : 'STAFF' };
    }
    throw new NotFoundError('Booking not found.');
  }

  static view(invoice: any) {
    return { id: invoice.id, bookingId: invoice.bookingId, amount: Number(invoice.amount),
      baseDue: Number(invoice.baseDue), extraAmount: Number(invoice.extraAmount),
      paymentStatus: invoice.status, currency: 'INR', items: invoice.items, itemsHash: invoice.itemsHash,
      qrImageUrl: invoice.qrImageUrl, qrExpiresAt: invoice.qrExpiresAt,
      method: invoice.method, cashWalletDeduction: invoice.method === 'CASH' ? Number(invoice.extraAmount) : 0 };
  }

  static async prepare(userId: string, kind: string, bookingId: string, rawItems?: unknown) {
    const resource = await this.resource(userId, kind, bookingId);
    return this.locked(resource.domain, bookingId, async tx => {
      const current = await this.resource(userId, resource.domain, bookingId, tx);
      if (['CANCELLED', 'REJECTED', 'EXPIRED'].includes(current.booking.status)) throw new BadRequestError('This booking is closed for collection.');
      const existing = await tx.providerCollection.findUnique({ where: { bookingId } });
      if (existing && (existing.qrId || (existing.status === 'PAID' && Number(existing.amount) > 0)) &&
          (rawItems === undefined || (Array.isArray(rawItems) && rawItems.length === 0))) return this.view(existing);
      const items = rawItems === undefined && existing ? existing.items : collectionItems(rawItems ?? []);
      const itemsHash = crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex');
      const baseDue = bookingDue(current.booking, current.booking.paymentSplits);
      if (baseDue > 0 && current.booking.paymentMethod === 'ONLINE') throw new BadRequestError('The original online booking payment is unconfirmed. Reconcile that checkout before collecting again.');
      if (baseDue > 0 && current.booking.razorpayOrderId) throw new BadRequestError('A booking checkout payment is already in progress. Reconcile that payment before collecting again.');
      if (existing && (existing.qrId || (existing.status === 'PAID' && Number(existing.amount) > 0))) {
        if (itemsHash !== existing.itemsHash) throw new BadRequestError('This collection is already issued. Extra items cannot be changed after collection starts.');
        return this.view(existing);
      }
      const extra = (items as any[]).reduce((sum, item) => sum + paise(item.price) * item.quantity, 0);
      if (extra > 0 && current.booking.status === 'PENDING') throw new BadRequestError('Extra medical items can only be billed after the booking has been accepted.');
      paise((baseDue + extra) / 100);
      if (current.booking.status === 'COMPLETED' && baseDue + extra > 0) throw new BadRequestError('A completed booking cannot receive new charges.');
      const values = { ownerUserId: userId, ownerId: current.ownerId, ownerType: current.ownerType,
        items: items as Prisma.InputJsonValue, itemsHash, baseDue: baseDue / 100, extraAmount: extra / 100,
        amount: (baseDue + extra) / 100, status: baseDue + extra === 0 ? 'PAID' : 'PENDING' };
      const invoice = await tx.providerCollection.upsert({ where: { bookingId },
        create: { ...values, domain: current.domain, bookingId }, update: values });
      return this.view(invoice);
    });
  }

  private static gateway() {
    if (!razorpay?.qrCode) throw new BadRequestError('Live Razorpay QR collection is not configured. Please use cash or contact support.');
    return razorpay;
  }

  static async createQr(userId: string, kind: string, bookingId: string) {
    const resource = await this.resource(userId, kind, bookingId);
    return this.locked(resource.domain, bookingId, async tx => {
      const invoice = await this.invoice(tx, userId, resource.domain, bookingId);
      if (invoice.status === 'PAID') return this.view(invoice);
      await this.assertCurrentBalance(tx, userId, invoice);
      if (invoice.qrId) {
        await this.reconcile(tx, invoice);
        return this.view(await tx.providerCollection.findUniqueOrThrow({ where: { id: invoice.id } }));
      }
      // Razorpay creates the order when the QR is scanned. This is a fixed,
      // single-use dynamic QR, never a reusable admin-uploaded QR image.
      const qr = await this.gateway().qrCode.create({ type: 'upi_qr', usage: 'single_use', fixed_amount: true,
        payment_amount: paise(invoice.amount), name: 'Docnity visit collection',
        close_by: Math.floor(Date.now() / 1000) + 1800,
        notes: { collectionId: invoice.id, bookingId, domain: resource.domain } });
      if (!qr.id || !qr.image_url || Number(qr.payment_amount) !== paise(invoice.amount)) throw new BadRequestError('Razorpay returned an invalid collection QR.');
      return this.view(await tx.providerCollection.update({ where: { id: invoice.id }, data: {
        qrId: qr.id, qrImageUrl: qr.image_url, qrExpiresAt: new Date(qr.close_by * 1000), method: 'ONLINE',
      } }));
    });
  }

  private static async invoice(tx: Prisma.TransactionClient, userId: string, domain: string, bookingId: string) {
    await this.resource(userId, domain, bookingId, tx);
    const invoice = await tx.providerCollection.findUnique({ where: { bookingId } });
    if (!invoice || invoice.ownerUserId !== userId) throw new BadRequestError('Prepare the collection first.');
    return invoice;
  }

  private static async reconcile(tx: Prisma.TransactionClient, invoice: any) {
    if (invoice.status === 'PAID' || !invoice.qrId) return invoice;
    const response = await this.gateway().qrCode.fetchAllPayments(invoice.qrId, { count: 100 });
    const captured = (response.items ?? []).filter((payment: any) => payment.status === 'captured');
    if (captured.length === 0) return invoice;
    if (captured.length !== 1 || captured[0].currency !== 'INR' || Number(captured[0].amount) !== paise(invoice.amount)) {
      throw new BadRequestError('QR payment does not match this collection. Contact support.');
    }
    // Fetch the payment independently; never accept a client-supplied paid flag.
    const payment = await this.gateway().payments.fetch(captured[0].id);
    if (payment.status !== 'captured' || payment.currency !== 'INR' || Number(payment.amount) !== paise(invoice.amount) || Number(payment.amount_refunded ?? 0) > 0) {
      throw new BadRequestError('Payment has not been captured for this amount.');
    }
    await this.assertCurrentBalance(tx, invoice.ownerUserId, invoice);
    return this.settle(tx, invoice, 'ONLINE', payment.id);
  }

  static async verify(userId: string, kind: string, bookingId: string) {
    const resource = await this.resource(userId, kind, bookingId);
    return this.locked(resource.domain, bookingId, async tx =>
      this.view(await this.reconcile(tx, await this.invoice(tx, userId, resource.domain, bookingId))));
  }

  static async cash(userId: string, kind: string, bookingId: string, expectedId: string, expectedAmount?: number, expectedItemsHash?: string, switchFromQr = false) {
    const resource = await this.resource(userId, kind, bookingId);
    return this.locked(resource.domain, bookingId, async tx => {
      let invoice = await this.invoice(tx, userId, resource.domain, bookingId);
      if (invoice.id !== expectedId) throw new BadRequestError('Collection changed. Refresh before confirming cash.');
      if (expectedAmount !== undefined && paise(expectedAmount) !== paise(invoice.amount)) throw new BadRequestError('Collection amount changed. Review the new amount before confirming cash.');
      if (expectedItemsHash !== undefined && expectedItemsHash !== invoice.itemsHash) throw new BadRequestError('Extra items changed. Review them before confirming cash.');
      if (invoice.status === 'PAID') return this.view(invoice);
      await this.assertCurrentBalance(tx, userId, invoice);
      if (invoice.qrId) {
        // Reconcile first, then close the QR, then reconcile once more so a
        // payment racing the cash confirmation cannot also trigger a debit.
        invoice = await this.reconcile(tx, invoice);
        if (invoice.status === 'PAID') return this.view(invoice);
        // Only an explicit switch may abandon an issued QR (the patient chose
        // cash instead). Close it at Razorpay first so it cannot be paid, then
        // reconcile again: a payment that raced the close settles as ONLINE.
        if (!switchFromQr) throw new BadRequestError('A QR has already been issued. Verify its payment or contact support before changing collection mode.');
        await this.closeQr(invoice.qrId!);
        invoice = await this.reconcile(tx, invoice);
        if (invoice.status === 'PAID') return this.view(invoice);
        // An authorized payment can still be captured after the QR closes.
        const late = await this.gateway().qrCode.fetchAllPayments(invoice.qrId, { count: 100 });
        if ((late.items ?? []).some((payment: any) => ['created', 'authorized'].includes(payment.status))) {
          throw new BadRequestError('A QR payment is still being processed. Verify it before switching to cash.');
        }
        // Keep qrId for audit and webhook matching; drop the image so no
        // stale QR is shown again.
        invoice = await tx.providerCollection.update({ where: { id: invoice.id }, data: { qrImageUrl: null, qrExpiresAt: null } });
      }
      return this.view(await this.settle(tx, invoice, 'CASH'));
    });
  }

  /** Close a collection QR at Razorpay; an already-closed QR is fine. */
  private static async closeQr(qrId: string) {
    try {
      await this.gateway().qrCode.close(qrId);
    } catch {
      const qr = await this.gateway().qrCode.fetch(qrId).catch(() => null);
      if (qr?.status !== 'closed') throw new BadRequestError('Could not cancel the payment QR. Please try again.');
    }
  }

  private static async settle(tx: Prisma.TransactionClient, invoice: any, method: 'CASH' | 'ONLINE', paymentId?: string) {
    const domain = invoice.domain as CollectionDomain;
    const booking = await (tx[tables[domain]] as any).findUnique({ where: { id: invoice.bookingId } });
    if (['CANCELLED', 'REJECTED', 'EXPIRED'].includes(booking.status)) throw new BadRequestError('Booking is closed; contact support to reconcile the captured payment.');
    if (method === 'CASH' && Number(invoice.extraAmount) > 0) {
      await tx.walletTransaction.create({ data: {
        staffProfileId: invoice.ownerType === 'STAFF' ? invoice.ownerId : null,
        vendorProfileId: invoice.ownerType === 'VENDOR' ? invoice.ownerId : null,
        [links[domain]]: invoice.bookingId, type: 'DEDUCTION', status: 'COMPLETED',
        amount: invoice.extraAmount, reference: `TX-CASH-EXTRAS-${invoice.id}`,
        note: 'Cash retained for extra medical items; matching amount deducted from provider wallet.',
      } });
      const owner = invoice.ownerType === 'STAFF' ? tx.staffProfile : tx.vendorProfile;
      await (owner as any).update({ where: { id: invoice.ownerId }, data: { walletBalance: { decrement: invoice.extraAmount } } });
    }
    // Preserve the original payment method for a prepaid booking: collecting
    // cash for extras must never rewrite an online booking as a cash booking.
    if (Number(invoice.baseDue) > 0) {
      await (tx[tables[domain]] as any).update({ where: { id: invoice.bookingId }, data: {
        isPaid: true, paymentStatus: PaymentStatus.PAID,
        paymentMethod: method === 'CASH' ? PaymentMethod.COD : PaymentMethod.QR,
      } });
      if (domain === 'SERVICE') {
        await tx.bookingPaymentSplit.updateMany({ where: { bookingId: invoice.bookingId, status: BookingPaymentStatus.PENDING },
          data: { status: BookingPaymentStatus.PAID, settledAt: new Date(), reference: paymentId ?? `cash-${invoice.id}` } });
        await tx.doctorBooking.updateMany({ where: { id: invoice.bookingId }, data: { isPaid: true, paymentStatus: PaymentStatus.PAID } });
      } else if (domain === 'DOCTOR') {
        await tx.serviceBooking.updateMany({ where: { id: invoice.bookingId }, data: { isPaid: true, paymentStatus: PaymentStatus.PAID } });
        await tx.bookingPaymentSplit.updateMany({ where: { bookingId: invoice.bookingId, status: BookingPaymentStatus.PENDING },
          data: { status: BookingPaymentStatus.PAID, settledAt: new Date(), reference: paymentId ?? `cash-${invoice.id}` } });
      }
    }
    return tx.providerCollection.update({ where: { id: invoice.id }, data: {
      status: 'PAID', method, paymentId, settledAt: new Date(),
    } });
  }

  private static async assertCurrentBalance(tx: Prisma.TransactionClient, userId: string, invoice: any) {
    const resource = await this.resource(userId, invoice.domain, invoice.bookingId, tx);
    if (['CANCELLED', 'REJECTED', 'EXPIRED'].includes(resource.booking.status)) throw new BadRequestError('This booking is closed for collection.');
    const due = bookingDue(resource.booking, resource.booking.paymentSplits);
    if (due !== paise(invoice.baseDue)) throw new BadRequestError('The booking payment changed. Refresh the collection before requesting money.');
    if (due > 0 && resource.booking.paymentMethod === 'ONLINE') throw new BadRequestError('Reconcile the original online checkout first.');
    if (due > 0 && resource.booking.razorpayOrderId) throw new BadRequestError('Reconcile the existing checkout payment first.');
  }

  static async assertSettled(domain: CollectionDomain, bookingId: string) {
    const invoice = await prisma.providerCollection.findUnique({ where: { bookingId } });
    if (invoice && invoice.status !== 'PAID') throw new BadRequestError('Collect the outstanding booking balance and extra items before completing.');
  }

  static async handleQrWebhook(qrId: string) {
    const invoice = await prisma.providerCollection.findUnique({ where: { qrId } });
    if (!invoice) return false;
    await this.verify(invoice.ownerUserId, invoice.domain, invoice.bookingId);
    return true;
  }

  static async handlePaymentWebhook(paymentId: string) {
    const codes = await this.gateway().qrCode.all({ payment_id: paymentId });
    for (const code of codes.items ?? []) {
      if (await this.handleQrWebhook(code.id)) return true;
    }
    return false;
  }
}

import crypto from 'crypto';
import { MembershipBillingCycle, MembershipEnquiryStatus, MembershipStatus, MembershipSubscription } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import logger from '../../utils/logger';
import { razorpay } from '../../utils/razorpay';
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { pageOf, plainMoney } from '../../utils/storefront';
import { OffersService } from '../offers/offers.service';

const pkg = (p: any) => plainMoney(p, ['price', 'originalPrice']);
const sub = (s: MembershipSubscription) => ({
  ...plainMoney(s, ['price', 'discount', 'amount']),
  isExpired: s.status === 'ACTIVE' && !!s.endDate && s.endDate < new Date(),
});

const MONTHS: Record<MembershipBillingCycle, number | null> = { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12, ONE_TIME: null };

/** Calendar months on: 31 Jan + 1 month is the last day of February, not 3 March. */
function endOf(start: Date, cycle: MembershipBillingCycle): Date | null {
  const months = MONTHS[cycle];
  if (!months) return null;
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + months);
  if (end.getUTCDate() !== start.getUTCDate()) end.setUTCDate(0);
  return end;
}

const findPackage = async (id: string) => {
  const p = await prisma.membershipPackage.findUnique({ where: { id } });
  if (!p) throw new NotFoundError('Membership package not found.');
  return p;
};

function assertSane(p: { price: unknown; originalPrice?: unknown }) {
  if (p.originalPrice != null && Number(p.originalPrice) < Number(p.price)) {
    throw new BadRequestError('The original price cannot be lower than the price.');
  }
}

function requireGateway() {
  if (!razorpay) throw new AppError('Online payment is not available right now. Please send an enquiry instead.', 503);
}

export class MembershipsService {
  // ── Packages ──────────────────────────────────────────────────────────────
  static async listActive() {
    return (await prisma.membershipPackage.findMany({ where: { isActive: true }, orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }] })).map(pkg);
  }

  static async listAll() {
    return (await prisma.membershipPackage.findMany({ orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }] })).map(pkg);
  }

  static async create(data: any) {
    assertSane(data);
    return pkg(await prisma.membershipPackage.create({ data }));
  }

  static async update(id: string, data: any) {
    assertSane({ ...(await findPackage(id)), ...data });
    return pkg(await prisma.membershipPackage.update({ where: { id }, data }));
  }

  static async remove(id: string) {
    await findPackage(id);
    await prisma.membershipPackage.delete({ where: { id } });
  }

  // ── Enquiries ─────────────────────────────────────────────────────────────
  static async enquire(userId: string | undefined, data: any) {
    const p = await prisma.membershipPackage.findFirst({ where: { id: data.packageId, isActive: true, enquiryEnabled: true } });
    if (!p) throw new NotFoundError('This package is not taking enquiries.');
    await prisma.membershipEnquiry.create({ data: { ...data, packageTitle: p.title, userId: userId ?? null } });
  }

  static async listEnquiries(query: any) {
    const where = query.status ? { status: query.status as MembershipEnquiryStatus } : {};
    const { page, limit, skip, take } = pageOf(query);
    const [items, total] = await Promise.all([
      prisma.membershipEnquiry.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.membershipEnquiry.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  static async updateEnquiry(id: string, status: MembershipEnquiryStatus) {
    if (!(await prisma.membershipEnquiry.findUnique({ where: { id } }))) throw new NotFoundError('Enquiry not found.');
    return prisma.membershipEnquiry.update({ where: { id }, data: { status } });
  }

  // ── Buying ────────────────────────────────────────────────────────────────
  static async checkout(userId: string, packageId: string, promoCode?: string | null) {
    const p = await prisma.membershipPackage.findFirst({ where: { id: packageId, isActive: true, paymentEnabled: true } });
    if (!p) throw new NotFoundError('This package cannot be bought online.');
    const held = await prisma.membershipSubscription.findFirst({
      where: { userId, packageId, status: 'ACTIVE', OR: [{ endDate: null }, { endDate: { gt: new Date() } }] },
    });
    if (held) throw new ConflictError('You already have this membership.');

    const priced = await OffersService.price(promoCode, 'MEMBERSHIPS', Number(p.price));
    const paise = Math.round(priced.total * 100);
    if (paise > 0 && paise < 100) throw new BadRequestError('The amount is too small to pay online.');
    if (paise > 0) requireGateway();

    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const row = await prisma.membershipSubscription.create({
      data: {
        userId, packageId, packageTitle: p.title, billingCycle: p.billingCycle,
        customerName: user.name, customerPhone: user.phone, customerEmail: user.email,
        price: p.price, discount: priced.discount, amount: priced.total, promoCode: priced.promoCode,
      },
    });
    if (paise === 0) return { subscription: await this.activate(row, null), order: null };

    try {
      const order = await razorpay.orders.create({
        amount: paise, currency: 'INR', receipt: row.id, notes: { membershipSubscriptionId: row.id },
      });
      const saved = await prisma.membershipSubscription.update({ where: { id: row.id }, data: { razorpayOrderId: order.id } });
      return {
        subscription: sub(saved),
        order: { id: order.id, amount: paise, currency: 'INR', keyId: config.RAZORPAY_KEY_ID },
      };
    } catch (error: any) {
      logger.error(`Membership order failed: ${error?.message ?? error?.error?.description ?? 'unknown'}`);
      await prisma.membershipSubscription.delete({ where: { id: row.id } });
      throw new AppError('Could not start the payment. Please try again, or send an enquiry instead.', 502);
    }
  }

  private static async activate(row: MembershipSubscription, paymentId: string | null) {
    const startDate = new Date();
    // Only the first caller (verify, or a retry) starts the clock.
    await prisma.membershipSubscription.updateMany({
      where: { id: row.id, status: 'PENDING_PAYMENT' },
      data: { status: 'ACTIVE', razorpayPaymentId: paymentId, startDate, endDate: endOf(startDate, row.billingCycle) },
    });
    return sub(await prisma.membershipSubscription.findUniqueOrThrow({ where: { id: row.id } }));
  }

  private static async settle(row: MembershipSubscription, payment: any) {
    const paise = Math.round(Number(row.amount) * 100);
    if (payment.order_id !== row.razorpayOrderId || Number(payment.amount) !== paise || payment.currency !== 'INR') {
      throw new BadRequestError('This payment does not match the membership. Please contact support.');
    }
    if (payment.status === 'authorized') payment = await razorpay.payments.capture(payment.id, paise, 'INR');
    if (payment.status !== 'captured') throw new BadRequestError('The payment has not completed yet.');
    return this.activate(row, payment.id);
  }

  private static async owned(userId: string, id: string) {
    const row = await prisma.membershipSubscription.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundError('Membership not found.');
    return row;
  }

  static async verify(userId: string, id: string, data: { orderId: string; paymentId: string; signature: string }) {
    const row = await this.owned(userId, id);
    if (row.status === 'ACTIVE') return sub(row);
    requireGateway();
    if (!row.razorpayOrderId || row.razorpayOrderId !== data.orderId) throw new BadRequestError('Order does not belong to this membership.');
    const expected = crypto.createHmac('sha256', config.RAZORPAY_KEY_SECRET!).update(`${data.orderId}|${data.paymentId}`).digest();
    const given = Buffer.from(data.signature, 'hex');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new BadRequestError('Invalid payment signature.');
    return this.settle(row, await razorpay.payments.fetch(data.paymentId));
  }

  /** For when the browser closed between paying and telling us. */
  static async reconcile(userId: string, id: string) {
    const row = await this.owned(userId, id);
    if (row.status !== 'PENDING_PAYMENT' || !row.razorpayOrderId) return sub(row);
    requireGateway();
    const { items } = await razorpay.orders.fetchPayments(row.razorpayOrderId);
    const paid = items.find((p: any) => p.status === 'captured') ?? items.find((p: any) => p.status === 'authorized');
    if (!paid) throw new BadRequestError('No completed payment was found for this membership.');
    return this.settle(row, paid);
  }

  static async mine(userId: string) {
    return (await prisma.membershipSubscription.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 })).map(sub);
  }

  static async listSubscriptions(query: any) {
    const where = query.status ? { status: query.status as MembershipStatus } : {};
    const { page, limit, skip, take } = pageOf(query);
    const [rows, total] = await Promise.all([
      prisma.membershipSubscription.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      prisma.membershipSubscription.count({ where }),
    ]);
    return { items: rows.map(sub), total, page, limit };
  }
}

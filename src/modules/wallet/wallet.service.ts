import prisma from '../../utils/prisma';
import { NotFoundError, BadRequestError } from '../../utils/errors';
import { Prisma, TransactionStatus, TransactionType } from '@prisma/client';
import logger from '../../utils/logger';
import { withEntryText } from './wallet-entry';
import { bookingReferenceById } from '../../utils/booking-reference';

export type WalletOwnerType = 'STAFF' | 'VENDOR';

export interface WalletOwner {
  type: WalletOwnerType;
  /** StaffProfile.id or VendorProfile.id */
  id: string;
  balance: Prisma.Decimal;
}

/** Which WalletTransaction FK carries the source booking, per domain. */
export type EarningDomain =
  | 'SERVICE_BOOKING'
  | 'DOCTOR_BOOKING'
  | 'NURSING_REQUEST'
  | 'LAB_BOOKING'
  | 'PHARMACY_ORDER';

const DOMAIN_FK: Record<EarningDomain, string> = {
  SERVICE_BOOKING: 'bookingId',
  DOCTOR_BOOKING: 'doctorBookingId',
  NURSING_REQUEST: 'nursingRequestId',
  LAB_BOOKING: 'labBookingId',
  PHARMACY_ORDER: 'pharmacyOrderId',
};

const EARNING_TYPES = [TransactionType.EARNING, TransactionType.BONUS];

/** Ledger types shown on the wallet tab (everything but booking earnings). */
const WALLET_TAB_TYPES = [
  TransactionType.WITHDRAWAL,
  TransactionType.DEDUCTION,
  TransactionType.BONUS,
];

const ALL_DOMAINS: EarningDomain[] = [
  'SERVICE_BOOKING',
  'DOCTOR_BOOKING',
  'NURSING_REQUEST',
  'LAB_BOOKING',
  'PHARMACY_ORDER',
];

const COLLECTION_LABEL: Record<string, string> = {
  SERVICE: 'Home visit',
  NURSING: 'Nursing care',
  DOCTOR: 'Doctor consultation',
  LAB: 'Lab test',
  PHARMACY: 'Pharmacy order',
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Wallets for every provider section.
 *
 * Staff (doctor, nurse, physio, caretaker) and vendors (lab, pharmacy) both have
 * a walletBalance column and both now share this one service, so the balance
 * column and the transaction ledger can no longer drift apart the way they did
 * when each partner module rolled its own credit and debit logic.
 */
export class WalletService {
  /**
   * Resolves the caller to exactly one wallet owner. A user is a staff member or
   * a vendor, never both — the transaction table relies on that invariant, since
   * the database cannot express "exactly one of these two FKs is set".
   */
  static async resolveWalletOwner(userId: string): Promise<WalletOwner> {
    const [staff, vendor] = await Promise.all([
      prisma.staffProfile.findUnique({
        where: { userId },
        select: { id: true, walletBalance: true },
      }),
      prisma.vendorProfile.findUnique({
        where: { userId },
        select: { id: true, walletBalance: true },
      }),
    ]);

    if (staff) return { type: 'STAFF', id: staff.id, balance: staff.walletBalance };
    if (vendor) return { type: 'VENDOR', id: vendor.id, balance: vendor.walletBalance };

    throw new BadRequestError('Wallets are only available to staff and vendor accounts.');
  }

  private static ownerWhere(owner: WalletOwner): Prisma.WalletTransactionWhereInput {
    return owner.type === 'STAFF'
      ? { staffProfileId: owner.id }
      : { vendorProfileId: owner.id };
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** Balance plus the transaction feed. */
  static async getWalletDetails(userId: string) {
    const owner = await this.resolveWalletOwner(userId);

    const transactions = await prisma.walletTransaction.findMany({
      where: this.ownerWhere(owner),
      include: {
        booking: { select: { id: true, serviceType: true } },
        doctorBooking: { select: { id: true, consultationType: true } },
        nursingRequest: { select: { id: true } },
        labBooking: { select: { id: true, testPackage: true } },
        pharmacyOrder: { select: { id: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    return {
      ownerType: owner.type,
      walletBalance: owner.balance,
      transactions: transactions.map(withEntryText),
    };
  }

  static async getTransactions(
    userId: string,
    params: { page?: number; limit?: number; kind?: string } = {}
  ) {
    const owner = await this.resolveWalletOwner(userId);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    const page = Math.max(params.page ?? 1, 1);

    // kind=wallet: withdrawals, deductions (commission, extra items,
    // penalties) and rewards — everything except booking earnings.
    const where: Prisma.WalletTransactionWhereInput = {
      ...this.ownerWhere(owner),
      ...(params.kind === 'wallet' ? { type: { in: WALLET_TAB_TYPES } } : {}),
    };
    const [transactions, total] = await Promise.all([
      prisma.walletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.walletTransaction.count({ where }),
    ]);

    return { transactions: transactions.map(withEntryText), total, page, limit, hasMore: page * limit < total };
  }

  /**
   * Every booking that moved the provider's wallet, with what was collected
   * for it — cash, online (QR) or prepaid in the app — and its extra items.
   *
   * Built from the earnings ledger as well as collection records: older
   * bookings, and bookings the patient prepaid, have no collection record but
   * still earned money, and leaving them out made this list disagree with the
   * wallet balance.
   */
  static async getCollections(userId: string, params: { page?: number; limit?: number } = {}) {
    const owner = await this.resolveWalletOwner(userId);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    const page = Math.max(params.page ?? 1, 1);

    const [earnings, cols] = await Promise.all([
      prisma.walletTransaction.findMany({
        where: { ...this.ownerWhere(owner), reference: { startsWith: 'TX-EARN-' } },
        orderBy: { createdAt: 'desc' },
        take: 1000,
      }),
      prisma.providerCollection.findMany({
        where: { ownerId: owner.id, status: 'PAID' },
        orderBy: [{ settledAt: 'desc' }, { createdAt: 'desc' }],
        take: 1000,
      }),
    ]);

    type Row = {
      bookingId: string;
      domain: string;
      collection?: (typeof cols)[number];
      earning?: (typeof earnings)[number];
      at: Date;
    };
    const byBooking = new Map<string, Row>();
    for (const c of cols) {
      byBooking.set(c.bookingId, { bookingId: c.bookingId, domain: c.domain, collection: c, at: c.settledAt ?? c.createdAt });
    }
    for (const e of earnings) {
      const id = e.bookingId ?? e.doctorBookingId ?? e.nursingRequestId ?? e.labBookingId ?? e.pharmacyOrderId;
      if (!id) continue;
      const domain = e.doctorBookingId ? 'DOCTOR' : e.nursingRequestId ? 'NURSING' : e.labBookingId ? 'LAB' : e.pharmacyOrderId ? 'PHARMACY' : 'SERVICE';
      const row = byBooking.get(id);
      if (row) {
        row.earning = row.earning ?? e;
      } else {
        byBooking.set(id, { bookingId: id, domain, earning: e, at: e.createdAt });
      }
    }

    const all = [...byBooking.values()].sort((x, y) => y.at.getTime() - x.at.getTime());
    const total = all.length;
    const rows = all.slice((page - 1) * limit, page * limit);

    // The booking's own amount and how the patient paid, for every row: a
    // collection record only holds what was due at the visit, which is ₹0 for
    // a booking the patient prepaid in the app. Doctor bookings share their id
    // with the service booking.
    const svcIds = rows.filter((r) => r.domain === 'SERVICE' || r.domain === 'DOCTOR').map((r) => r.bookingId);
    const nrIds = rows.filter((r) => r.domain === 'NURSING').map((r) => r.bookingId);
    const [svc, nrs, extrasLedger] = await Promise.all([
      svcIds.length
        ? prisma.serviceBooking.findMany({ where: { id: { in: svcIds } }, select: { id: true, amount: true, paymentMethod: true } })
        : Promise.resolve([] as { id: string; amount: Prisma.Decimal; paymentMethod: string | null }[]),
      nrIds.length
        ? prisma.nursingRequest.findMany({ where: { id: { in: nrIds } }, select: { id: true, estimatedPrice: true, paymentMethod: true } })
        : Promise.resolve([] as { id: string; estimatedPrice: unknown; paymentMethod: string | null }[]),
      prisma.walletTransaction.findMany({
        where: {
          ...this.ownerWhere(owner),
          reference: { in: rows.filter((r) => r.collection).map((r) => `TX-CASH-EXTRAS-${r.collection!.id}`) },
        },
        select: { reference: true, amount: true },
      }),
    ]);
    const svcById = new Map(svc.map((x) => [x.id, x]));
    const nrById = new Map(nrs.map((x) => [x.id, x]));
    const extrasByRef = new Map(extrasLedger.map((l) => [l.reference, Number(l.amount)]));

    const collections = await Promise.all(
      rows.map(async (r) => {
        const c = r.collection;
        const sb = svcById.get(r.bookingId);
        const nr = nrById.get(r.bookingId);
        const pm = String(sb?.paymentMethod ?? nr?.paymentMethod ?? '');
        const bookingAmount = Number(sb?.amount ?? nr?.estimatedPrice ?? 0);
        const extra = c ? Number(c.extraAmount) : 0;
        const items = c
          ? (Array.isArray(c.items) ? (c.items as any[]) : []).map((i) => ({
              name: String(i?.name ?? ''),
              quantity: Number(i?.quantity ?? 1),
              price: Number(i?.price ?? 0),
            }))
          : [];
        // CASH / ONLINE (QR) when money was collected at the visit; PREPAID
        // when the patient paid in the app before it.
        let method: 'CASH' | 'ONLINE' | 'PREPAID';
        let collected: number;
        if (c && c.method && Number(c.baseDue) + extra > 0) {
          method = c.method === 'CASH' ? 'CASH' : 'ONLINE';
          collected = Number(c.amount);
        } else if (pm === 'COD' || pm === 'CASH') {
          method = 'CASH';
          collected = bookingAmount + extra;
        } else {
          method = 'PREPAID';
          collected = 0;
        }
        const base = bookingAmount || (c ? Number(c.baseDue) : 0);
        return {
          id: c?.id ?? r.earning?.id ?? r.bookingId,
          bookingId: r.bookingId,
          bookingReference: await bookingReferenceById(r.bookingId),
          service: COLLECTION_LABEL[r.domain] ?? r.domain,
          method,
          baseAmount: base,
          extraAmount: extra,
          totalAmount: base + extra,
          collectedAmount: collected,
          items,
          settledAt: r.at,
          walletEffect: r.earning
            ? {
                direction: r.earning.type === TransactionType.DEDUCTION ? 'debit' : 'credit',
                amount: Number(r.earning.amount),
              }
            : null,
          extrasDeducted: c ? extrasByRef.get(`TX-CASH-EXTRAS-${c.id}`) ?? 0 : 0,
        };
      })
    );

    return { collections, total, page, limit, hasMore: page * limit < total };
  }

  /**
   * The provider-app wallet screen payload. Shaped to match what the doctor app's
   * WalletController already parses, so every role can reuse that one screen.
   */
  static async getSummary(userId: string) {
    const owner = await this.resolveWalletOwner(userId);
    const where = this.ownerWhere(owner);

    const startOfWindow = new Date();
    startOfWindow.setHours(0, 0, 0, 0);
    startOfWindow.setDate(startOfWindow.getDate() - 6);

    const [earningAgg, pendingAgg, weeklyTransactions, recentTransactions] = await Promise.all([
      prisma.walletTransaction.aggregate({
        where: { ...where, type: { in: EARNING_TYPES }, status: TransactionStatus.COMPLETED },
        _sum: { amount: true },
      }),
      prisma.walletTransaction.aggregate({
        where: { ...where, type: TransactionType.WITHDRAWAL, status: TransactionStatus.PENDING },
        _sum: { amount: true },
      }),
      prisma.walletTransaction.findMany({
        // Net of deductions (extra items, penalties, commission) so the week
        // adds up to what reached the wallet. Withdrawals are not earnings.
        where: {
          ...where,
          type: { in: [...EARNING_TYPES, TransactionType.DEDUCTION] },
          status: TransactionStatus.COMPLETED,
          createdAt: { gte: startOfWindow },
        },
        select: { amount: true, createdAt: true, type: true },
      }),
      prisma.walletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);

    return {
      ownerType: owner.type,
      // The column is authoritative: every mutation goes through this service and
      // moves the column and the ledger row inside one transaction.
      balance: Number(owner.balance),
      availableToWithdraw: Number(owner.balance),
      pendingWithdrawals: Number(pendingAgg._sum.amount ?? 0),
      lifetimeEarnings: Number(earningAgg._sum.amount ?? 0),
      weeklyGraph: this.buildWeeklyGraph(weeklyTransactions, startOfWindow),
      // Each entry says what it was and why, so a penalty reads as a penalty
      // with its reason rather than as another credit.
      recentTransactions: recentTransactions.map(withEntryText),
      bankDetails: owner.type === 'STAFF' ? (await prisma.staffProfile.findUnique({ where: { id: owner.id }, select: { bankDetails: true } }))?.bankDetails : (await prisma.vendorProfile.findUnique({ where: { id: owner.id }, select: { bankDetails: true } }))?.bankDetails,
    };
  }

  static async updateBankDetails(userId: string, bankDetails: any) {
    const owner = await this.resolveWalletOwner(userId);

    if (owner.type === 'STAFF') {
      return prisma.staffProfile.update({
        where: { id: owner.id },
        data: { bankDetails },
      });
    } else {
      return prisma.vendorProfile.update({
        where: { id: owner.id },
        data: { bankDetails },
      });
    }
  }

  /** Seven daily buckets, oldest first, aligned to local midnight. */
  private static buildWeeklyGraph(
    transactions: Array<{ amount: Prisma.Decimal; createdAt: Date; type?: TransactionType }>,
    startOfWindow: Date
  ): number[] {
    const buckets: number[] = new Array(7).fill(0);
    const dayMs = 24 * 60 * 60 * 1000;

    for (const t of transactions) {
      const index = Math.floor((t.createdAt.getTime() - startOfWindow.getTime()) / dayMs);
      const sign = t.type === TransactionType.DEDUCTION ? -1 : 1;
      if (index >= 0 && index < 7) buckets[index] += sign * Number(t.amount);
    }

    return buckets.map((v) => Math.round(v * 100) / 100);
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  /**
   * Credits a completed job to a provider's wallet.
   *
   * Idempotent by construction: the reference is derived from the domain and the
   * booking id, and that column is unique — so a retried completion, or a webhook
   * delivered twice, cannot pay the provider twice.
   */
  static async creditEarning(params: {
    ownerType: WalletOwnerType;
    ownerId: string;
    amount: number | Prisma.Decimal;
    domain: EarningDomain;
    refId: string;
    type?: typeof TransactionType.EARNING | typeof TransactionType.BONUS;
  }) {
    const share = round2(Number(params.amount));
    if (!Number.isFinite(share) || share <= 0) {
      logger.warn(
        `Skipping wallet credit for ${params.domain}:${params.refId} — invalid amount ${params.amount}`
      );
      return null;
    }

    // Cash or online, the provider is credited their share of the booking.
    // (Extra items paid in cash are settled separately at collection.)
    const amount = share;

    const reference = `TX-EARN-${params.domain}-${params.refId}`;

    const existing = await prisma.walletTransaction.findUnique({ where: { reference } });
    if (existing) {
      logger.info(`Wallet credit ${reference} already recorded; skipping duplicate.`);
      return existing;
    }

    try {
      return await prisma.$transaction(async (tx) => {
        const txLog = await tx.walletTransaction.create({
          data: {
            staffProfileId: params.ownerType === 'STAFF' ? params.ownerId : null,
            vendorProfileId: params.ownerType === 'VENDOR' ? params.ownerId : null,
            [DOMAIN_FK[params.domain]]: params.refId,
            amount,
            type: params.type ?? TransactionType.EARNING,
            status: TransactionStatus.COMPLETED,
            reference,
          } as Prisma.WalletTransactionUncheckedCreateInput,
        });

        const balance = { increment: amount };
        if (params.ownerType === 'STAFF') {
          await tx.staffProfile.update({
            where: { id: params.ownerId },
            data: { walletBalance: balance },
          });
        } else {
          await tx.vendorProfile.update({
            where: { id: params.ownerId },
            data: { walletBalance: balance },
          });
        }

        return txLog;
      });
    } catch (e: any) {
      // A concurrent completion won the unique-reference race. That is the
      // idempotency guard working, not a failure.
      if (e?.code === 'P2002') {
        logger.info(`Wallet credit ${reference} raced with a concurrent write; skipping.`);
        return prisma.walletTransaction.findUnique({ where: { reference } });
      }
      throw e;
    }
  }

  /**
   * A penalty or credit an admin applies to a provider's wallet by hand.
   *
   * The ledger row and the balance move in one transaction, as with every other
   * wallet change. A penalty may take the balance below zero: the amount is
   * owed, and is recovered from what the provider earns next rather than being
   * silently reduced to whatever happened to be in the wallet.
   */
  static async applyAdminAdjustment(params: {
    staffProfileId: string;
    kind: 'PENALTY' | 'CREDIT';
    amount: number;
    reason: string;
    adminUserId: string;
    /** The booking the entry is about, in whichever table it lives. */
    link?: { bookingId?: string; doctorBookingId?: string; nursingRequestId?: string };
  }) {
    const amount = Math.round(Number(params.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestError('Enter an amount greater than zero.');
    }
    const reason = params.reason?.trim();
    if (!reason || reason.length < 3) {
      throw new BadRequestError('Give a reason — the provider sees it in their wallet.');
    }

    const penalty = params.kind === 'PENALTY';
    const reference = `TX-${penalty ? 'PEN' : 'CRD'}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    return prisma.$transaction(async (tx) => {
      const entry = await tx.walletTransaction.create({
        data: {
          staffProfileId: params.staffProfileId,
          ...(params.link ?? {}),
          amount,
          type: penalty ? TransactionType.DEDUCTION : TransactionType.BONUS,
          status: TransactionStatus.COMPLETED,
          reference,
          note: reason.slice(0, 1000),
          createdByUserId: params.adminUserId,
        },
      });

      const staff = await tx.staffProfile.update({
        where: { id: params.staffProfileId },
        data: { walletBalance: penalty ? { decrement: amount } : { increment: amount } },
        select: { walletBalance: true },
      });

      return { entry: withEntryText(entry), balance: Number(staff.walletBalance) };
    });
  }

  /** Debits the balance immediately to hold funds, pending admin settlement. */
  static async requestWithdrawal(userId: string, amount: number) {
    const owner = await this.resolveWalletOwner(userId);

    if (Number(owner.balance) < amount) {
      throw new BadRequestError('Insufficient wallet balance.');
    }

    const transaction = await prisma.$transaction(async (tx) => {
      if (owner.type === 'STAFF') {
        await tx.staffProfile.update({
          where: { id: owner.id },
          data: { walletBalance: { decrement: amount } },
        });
      } else {
        await tx.vendorProfile.update({
          where: { id: owner.id },
          data: { walletBalance: { decrement: amount } },
        });
      }

      return tx.walletTransaction.create({
        data: {
          staffProfileId: owner.type === 'STAFF' ? owner.id : null,
          vendorProfileId: owner.type === 'VENDOR' ? owner.id : null,
          amount,
          type: TransactionType.WITHDRAWAL,
          status: TransactionStatus.PENDING,
          reference: `TX-WITHDRAW-${owner.id}-${Date.now()}`,
        },
      });
    });

    logger.info(
      `Withdrawal request created: ${transaction.id} for ${amount} by ${owner.type.toLowerCase()} ${owner.id}`
    );
    return transaction;
  }

  /**
   * Admin settlement. COMPLETED disburses (the funds were already held at request
   * time); FAILED returns them to the balance.
   */
  static async settleTransaction(
    adminUserId: string,
    transactionId: string,
    status: TransactionStatus
  ) {
    const transaction = await prisma.walletTransaction.findUnique({
      where: { id: transactionId },
    });

    if (!transaction) {
      throw new NotFoundError('Transaction record not found.');
    }

    if (
      transaction.type !== TransactionType.WITHDRAWAL ||
      transaction.status !== TransactionStatus.PENDING
    ) {
      throw new BadRequestError('Only pending withdrawal requests can be settled.');
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.walletTransaction.update({
        where: { id: transactionId },
        data: { status },
      });

      if (status === TransactionStatus.FAILED) {
        if (transaction.staffProfileId) {
          await tx.staffProfile.update({
            where: { id: transaction.staffProfileId },
            data: { walletBalance: { increment: transaction.amount } },
          });
        } else if (transaction.vendorProfileId) {
          await tx.vendorProfile.update({
            where: { id: transaction.vendorProfileId },
            data: { walletBalance: { increment: transaction.amount } },
          });
        }
        logger.info(
          `Withdrawal ${transactionId} rejected by ${adminUserId}. Refunded ${transaction.amount}.`
        );
      } else {
        logger.info(
          `Withdrawal ${transactionId} approved by ${adminUserId}. Disbursed ${transaction.amount}.`
        );
      }

      return updated;
    });
  }
}

export default WalletService;

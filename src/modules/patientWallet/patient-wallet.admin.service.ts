import crypto from 'crypto';
import {
  Prisma,
  PatientWalletBucket,
  PatientWalletTxnStatus,
  PatientWalletTxnType,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import logger from '../../utils/logger';
import { PatientWalletService } from './patient-wallet.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * The admin side of the patient wallet.
 *
 * Read access is broad — every wallet, every movement, searchable and
 * filterable — because reconciling a balance a customer is arguing about is
 * the whole job. Write access is deliberately narrow: credit, debit, settle a
 * withdrawal, reverse a debit. Each one demands a reason, each one writes a
 * ledger row, and nothing edits a balance without leaving a trace.
 */

const toNumber = (value: Prisma.Decimal | number | null | undefined): number =>
  value == null ? 0 : Number(value);

const money = (value: number): number => Math.round(value * 100) / 100;

interface ListWalletsOptions {
  page?: number;
  limit?: number;
  /** Matches name, phone or email. */
  search?: string;
  /** Only wallets holding something. */
  hasBalance?: boolean;
  sortBy?: 'balance' | 'earned' | 'spent' | 'recent' | 'available';
  sortDir?: 'asc' | 'desc';
  /** Only wallets holding at least this much. */
  minBalance?: number;
  /** Only wallets with a withdrawal waiting to be settled. */
  pendingWithdrawal?: boolean;
}

interface ListTransactionsOptions {
  page?: number;
  limit?: number;
  userId?: string;
  type?: PatientWalletTxnType;
  status?: PatientWalletTxnStatus;
  direction?: 'CREDIT' | 'DEBIT';
  search?: string;
  from?: string;
  to?: string;
}

export class PatientWalletAdminService {
  // ── Reporting ──────────────────────────────────────────────────────────────

  /**
   * The numbers finance asks for.
   *
   * `outstandingLiability` is the one that matters: promotional money the
   * business has promised but not yet been asked to honour, plus refund money
   * it still owes. Reward and refund are reported apart because only the
   * second is real cash owed.
   */
  static async getStats() {
    const [wallets, credits, debits, pendingWithdrawals, referralCredits, walletCount] =
      await Promise.all([
        prisma.patientWallet.aggregate({
          _sum: {
            rewardBalance: true,
            refundBalance: true,
            cashBalance: true,
            pendingBalance: true,
            lifetimeEarned: true,
            lifetimeSpent: true,
          },
        }),
        prisma.patientWalletTransaction.aggregate({
          _sum: { amount: true },
          _count: true,
          where: { isCredit: true, status: PatientWalletTxnStatus.COMPLETED },
        }),
        prisma.patientWalletTransaction.aggregate({
          _sum: { amount: true },
          _count: true,
          where: { isCredit: false, status: PatientWalletTxnStatus.COMPLETED },
        }),
        prisma.patientWalletTransaction.aggregate({
          _sum: { amount: true },
          _count: true,
          where: {
            type: PatientWalletTxnType.WITHDRAWAL,
            status: PatientWalletTxnStatus.PENDING,
          },
        }),
        prisma.patientWalletTransaction.aggregate({
          _sum: { amount: true },
          _count: true,
          where: { type: PatientWalletTxnType.REFERRAL_REWARD, isCredit: true },
        }),
        prisma.patientWallet.count(),
      ]);

    const topUps = await prisma.patientWalletTransaction.aggregate({
      _sum: { amount: true },
      _count: true,
      where: { type: PatientWalletTxnType.TOPUP, status: PatientWalletTxnStatus.COMPLETED },
    });

    const rewardOutstanding = money(toNumber(wallets._sum.rewardBalance));
    const refundOutstanding = money(toNumber(wallets._sum.refundBalance));
    // Money customers paid in and have not spent. Held on their behalf, so it
    // is reported apart from promotional liability and from refunds owed.
    const cashHeld = money(toNumber(wallets._sum.cashBalance));

    return {
      walletCount,
      outstandingLiability: money(rewardOutstanding + refundOutstanding + cashHeld),
      rewardOutstanding,
      refundOutstanding,
      cashHeld,
      pendingVerification: money(toNumber(wallets._sum.pendingBalance)),
      lifetimeIssued: money(toNumber(wallets._sum.lifetimeEarned)),
      lifetimeRedeemed: money(toNumber(wallets._sum.lifetimeSpent)),
      credits: {
        total: money(toNumber(credits._sum.amount)),
        count: credits._count,
      },
      debits: {
        total: money(toNumber(debits._sum.amount)),
        count: debits._count,
      },
      pendingWithdrawals: {
        total: money(toNumber(pendingWithdrawals._sum.amount)),
        count: pendingWithdrawals._count,
      },
      referralPayout: {
        total: money(toNumber(referralCredits._sum.amount)),
        count: referralCredits._count,
      },
      topUps: {
        total: money(toNumber(topUps._sum.amount)),
        count: topUps._count,
      },
    };
  }

  /** Every wallet, with its owner, searchable and sortable. */
  static async listWallets(options: ListWalletsOptions = {}) {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    const search = options.search?.trim();

    const where: Prisma.PatientWalletWhereInput = {
      ...(search
        ? {
            user: {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { phone: { contains: search } },
                { email: { contains: search, mode: 'insensitive' } },
              ],
            },
          }
        : {}),
      ...(options.hasBalance
        ? {
            OR: [
              { rewardBalance: { gt: 0 } },
              { refundBalance: { gt: 0 } },
              { cashBalance: { gt: 0 } },
            ],
          }
        : {}),
      ...(options.minBalance && options.minBalance > 0
        ? {
            OR: [
              { rewardBalance: { gte: options.minBalance } },
              { refundBalance: { gte: options.minBalance } },
              { cashBalance: { gte: options.minBalance } },
            ],
          }
        : {}),
      ...(options.pendingWithdrawal
        ? {
            transactions: {
              some: {
                type: PatientWalletTxnType.WITHDRAWAL,
                status: PatientWalletTxnStatus.PENDING,
              },
            },
          }
        : {}),
    };

    const dir: Prisma.SortOrder = options.sortDir === 'asc' ? 'asc' : 'desc';
    const orderBy: Prisma.PatientWalletOrderByWithRelationInput = (() => {
      switch (options.sortBy) {
        case 'earned':
          return { lifetimeEarned: dir };
        case 'spent':
          return { lifetimeSpent: dir };
        case 'recent':
          return { updatedAt: dir };
        // Postgres cannot order by the sum of three columns through Prisma, so
        // "available" sorts by the largest pot — close enough to rank holders,
        // and the exact total is on every row.
        case 'available':
        case 'balance':
        default:
          return { rewardBalance: dir };
      }
    })();

    const [total, wallets] = await Promise.all([
      prisma.patientWallet.count({ where }),
      prisma.patientWallet.findMany({
        where,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: { id: true, name: true, phone: true, email: true, role: true, status: true },
          },
          _count: { select: { transactions: true } },
        },
      }),
    ]);

    return {
      wallets: wallets.map((wallet) => ({
        id: wallet.id,
        user: wallet.user,
        rewardBalance: money(toNumber(wallet.rewardBalance)),
        refundBalance: money(toNumber(wallet.refundBalance)),
        cashBalance: money(toNumber(wallet.cashBalance)),
        pendingBalance: money(toNumber(wallet.pendingBalance)),
        availableBalance: money(
          toNumber(wallet.rewardBalance) +
            toNumber(wallet.refundBalance) +
            toNumber(wallet.cashBalance)
        ),
        lifetimeEarned: money(toNumber(wallet.lifetimeEarned)),
        lifetimeSpent: money(toNumber(wallet.lifetimeSpent)),
        transactionCount: wallet._count.transactions,
        updatedAt: wallet.updatedAt,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasMore: page * limit < total,
      },
    };
  }

  /** One wallet in full: the owner, the balances and the whole ledger. */
  static async getWallet(userId: string, options: { page?: number; limit?: number } = {}) {
    const wallet = await prisma.patientWallet.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            role: true,
            status: true,
            referralCode: true,
            referredBy: true,
            referralPoints: true,
            createdAt: true,
          },
        },
      },
    });

    if (!wallet) {
      // A user with no wallet row yet is not an error — they simply have not
      // earned anything. Report an empty wallet rather than a 404 the admin
      // has to interpret.
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          status: true,
          referralCode: true,
          referredBy: true,
          referralPoints: true,
          createdAt: true,
        },
      });
      if (!user) throw new NotFoundError('User not found.');

      return {
        user,
        exists: false,
        rewardBalance: 0,
        refundBalance: 0,
        cashBalance: 0,
        pendingBalance: 0,
        availableBalance: 0,
        lifetimeEarned: 0,
        lifetimeSpent: 0,
        transactions: [],
        pagination: { page: 1, limit: 0, total: 0, totalPages: 1, hasMore: false },
      };
    }

    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));

    const [total, transactions] = await Promise.all([
      prisma.patientWalletTransaction.count({ where: { walletId: wallet.id } }),
      prisma.patientWalletTransaction.findMany({
        where: { walletId: wallet.id },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      user: wallet.user,
      exists: true,
      rewardBalance: money(toNumber(wallet.rewardBalance)),
      refundBalance: money(toNumber(wallet.refundBalance)),
      cashBalance: money(toNumber(wallet.cashBalance)),
      pendingBalance: money(toNumber(wallet.pendingBalance)),
      availableBalance: money(
        toNumber(wallet.rewardBalance) +
          toNumber(wallet.refundBalance) +
          toNumber(wallet.cashBalance)
      ),
      lifetimeEarned: money(toNumber(wallet.lifetimeEarned)),
      lifetimeSpent: money(toNumber(wallet.lifetimeSpent)),
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
      transactions: transactions.map((txn) => ({
        id: txn.id,
        type: txn.type,
        bucket: txn.bucket,
        status: txn.status,
        direction: txn.isCredit ? 'CREDIT' : 'DEBIT',
        amount: money(toNumber(txn.amount)),
        title: txn.title,
        description: txn.description,
        serviceType: txn.serviceType,
        bookingId: txn.bookingId,
        referenceId: txn.reference,
        createdAt: txn.createdAt,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasMore: page * limit < total,
      },
    };
  }

  /**
   * Every movement across every wallet — the reconciliation view.
   *
   * `search` matches the owner (name/phone/email) or the transaction's own
   * reference and booking id, which is what someone holding a customer
   * complaint actually has to hand.
   */
  static async listTransactions(options: ListTransactionsOptions = {}) {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(200, Math.max(1, options.limit ?? 25));
    const search = options.search?.trim();

    const where: Prisma.PatientWalletTransactionWhereInput = {
      ...(options.type ? { type: options.type } : {}),
      ...(options.status ? { status: options.status } : {}),
      ...(options.direction ? { isCredit: options.direction === 'CREDIT' } : {}),
      ...(options.userId ? { wallet: { userId: options.userId } } : {}),
      ...(options.from || options.to
        ? {
            createdAt: {
              ...(options.from ? { gte: new Date(options.from) } : {}),
              ...(options.to ? { lte: new Date(options.to) } : {}),
            },
          }
        : {}),
      ...(search
        ? {
            OR: [
              { reference: { contains: search, mode: 'insensitive' } },
              { bookingId: { contains: search, mode: 'insensitive' } },
              { title: { contains: search, mode: 'insensitive' } },
              {
                wallet: {
                  user: {
                    OR: [
                      { name: { contains: search, mode: 'insensitive' } },
                      { phone: { contains: search } },
                      { email: { contains: search, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [total, transactions, totals] = await Promise.all([
      prisma.patientWalletTransaction.count({ where }),
      prisma.patientWalletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          wallet: {
            select: {
              userId: true,
              user: { select: { id: true, name: true, phone: true, email: true } },
            },
          },
        },
      }),
      // Totals for the filtered set, so the admin sees the sum of what they
      // are looking at rather than of everything.
      prisma.patientWalletTransaction.groupBy({
        by: ['isCredit'],
        where,
        _sum: { amount: true },
      }),
    ]);

    const creditTotal = totals.find((t) => t.isCredit)?._sum.amount;
    const debitTotal = totals.find((t) => !t.isCredit)?._sum.amount;

    return {
      transactions: transactions.map((txn) => ({
        id: txn.id,
        user: txn.wallet.user,
        type: txn.type,
        bucket: txn.bucket,
        status: txn.status,
        direction: txn.isCredit ? 'CREDIT' : 'DEBIT',
        amount: money(toNumber(txn.amount)),
        title: txn.title,
        description: txn.description,
        serviceType: txn.serviceType,
        bookingId: txn.bookingId,
        referenceId: txn.reference,
        createdAt: txn.createdAt,
      })),
      totals: {
        credited: money(toNumber(creditTotal)),
        debited: money(toNumber(debitTotal)),
        net: money(toNumber(creditTotal) - toNumber(debitTotal)),
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasMore: page * limit < total,
      },
    };
  }

  // ── Manual adjustments ─────────────────────────────────────────────────────

  /**
   * Puts money into a wallet by hand — goodwill, a campaign the system does
   * not model, a correction.
   *
   * The reason is mandatory and stored on the ledger row: a balance that
   * changed for no recorded cause is the thing that makes a wallet
   * unauditable.
   */
  static async creditByAdmin(input: {
    adminId: string;
    userId: string;
    amount: number;
    reason: string;
    bucket?: PatientWalletBucket;
    pending?: boolean;
  }) {
    const transaction = await PatientWalletService.credit({
      userId: input.userId,
      amount: input.amount,
      type: input.bucket === PatientWalletBucket.REFUND
        ? PatientWalletTxnType.REFUND
        : PatientWalletTxnType.ADJUSTMENT,
      bucket: input.bucket ?? PatientWalletBucket.REWARD,
      title: 'Added by Docnity',
      description: input.reason,
      pending: input.pending,
      reference: `PWADJ-${crypto.randomUUID()}`,
    });

    logger.info(
      `Admin ${input.adminId} credited ${input.amount} to user ${input.userId}: ${input.reason}`
    );

    return {
      transactionId: transaction.id,
      balance: await PatientWalletService.getBalance(input.userId),
    };
  }

  /**
   * Credits many wallets at once — a campaign payout, or goodwill after an
   * outage.
   *
   * Each user is credited under its own idempotency key derived from
   * [batchId], so re-running the same batch after a partial failure tops up
   * nobody twice. One bad user id does not abort the rest; the result reports
   * per-user outcomes so the admin can see exactly who got paid.
   */
  static async creditManyByAdmin(input: {
    adminId: string;
    userIds: string[];
    amount: number;
    reason: string;
    bucket?: PatientWalletBucket;
    /** Reuse to retry a batch safely. Generated when absent. */
    batchId?: string;
  }) {
    const amount = money(input.amount);
    if (!(amount > 0)) throw new BadRequestError('Enter an amount to credit.');

    const batchId = input.batchId?.trim() || crypto.randomUUID();
    const unique = [...new Set(input.userIds)];

    const credited: string[] = [];
    const skipped: string[] = [];
    const failed: { userId: string; reason: string }[] = [];

    for (const userId of unique) {
      const reference = `PWBATCH-${batchId}-${userId}`;
      try {
        // Checked up front so a retry reports honestly. `credit` is already
        // idempotent on the reference, but it cannot tell the caller whether
        // money actually moved — and "2 credited" on a replay that paid nobody
        // is exactly the report an admin would act on wrongly.
        const already = await prisma.patientWalletTransaction.findUnique({
          where: { reference },
          select: { id: true },
        });
        if (already) {
          skipped.push(userId);
          continue;
        }

        await PatientWalletService.credit({
          userId,
          amount,
          type: input.bucket === PatientWalletBucket.REFUND
            ? PatientWalletTxnType.REFUND
            : PatientWalletTxnType.PROMO_REWARD,
          bucket: input.bucket ?? PatientWalletBucket.REWARD,
          title: 'Added by Docnity',
          description: input.reason,
          reference,
        });
        credited.push(userId);
      } catch (error) {
        failed.push({ userId, reason: (error as Error).message });
      }
    }

    logger.info(
      `Admin ${input.adminId} bulk-credited ${amount} to ${credited.length}/${unique.length} ` +
      `wallets (batch ${batchId}): ${input.reason}`
    );

    return {
      batchId,
      amount,
      requested: unique.length,
      creditedCount: credited.length,
      /// Already paid under this batch id on an earlier run.
      skippedCount: skipped.length,
      totalDisbursed: money(amount * credited.length),
      failed,
    };
  }

  /**
   * Takes money out by hand — clawing back a reward given in error, or one
   * earned fraudulently.
   *
   * Refuses to overdraw: a negative wallet is a bug that surfaces as a
   * customer being unable to pay, so the guard lives here rather than in the
   * caller.
   */
  static async debitByAdmin(input: {
    adminId: string;
    userId: string;
    amount: number;
    reason: string;
  }) {
    const amount = money(input.amount);
    if (!(amount > 0)) throw new BadRequestError('Enter an amount to deduct.');

    const result = await prisma.$transaction(async (tx) => {
      const wallet = await tx.patientWallet.findUnique({ where: { userId: input.userId } });
      if (!wallet) throw new NotFoundError('This user has no wallet yet.');

      const rewards = toNumber(wallet.rewardBalance);
      const refunds = toNumber(wallet.refundBalance);
      const cash = toNumber(wallet.cashBalance);
      const available = money(rewards + refunds + cash);

      if (amount > available) {
        throw new BadRequestError(
          `This wallet holds ₹${available.toFixed(2)}. Deduct that or less.`
        );
      }

      // Same order as a customer's own spend: promotional money first, the
      // customer's own last.
      const fromRewards = money(Math.min(rewards, amount));
      const fromRefunds = money(Math.min(refunds, amount - fromRewards));
      const fromCash = money(amount - fromRewards - fromRefunds);

      await tx.patientWallet.update({
        where: { id: wallet.id },
        data: {
          rewardBalance: { decrement: fromRewards },
          refundBalance: { decrement: fromRefunds },
          cashBalance: { decrement: fromCash },
        },
      });

      return tx.patientWalletTransaction.create({
        data: {
          walletId: wallet.id,
          type: PatientWalletTxnType.ADJUSTMENT,
          bucket: fromRewards >= amount
            ? PatientWalletBucket.REWARD
            : fromRefunds >= fromCash
              ? PatientWalletBucket.REFUND
              : PatientWalletBucket.CASH,
          status: PatientWalletTxnStatus.COMPLETED,
          isCredit: false,
          amount,
          title: 'Deducted by Docnity',
          description: input.reason,
          reference: `PWADJ-${crypto.randomUUID()}`,
        },
      });
    });

    logger.info(
      `Admin ${input.adminId} debited ${amount} from user ${input.userId}: ${input.reason}`
    );

    NotificationsService.sendNotificationToUser(
      input.userId,
      `₹${amount} Deducted by Docnity`,
      `₹${amount} was deducted from your wallet. Reason: ${input.reason}`,
      { type: 'ADMIN_WALLET_DEBIT', amount: amount.toString() }
    ).catch((err) =>
      logger.warn(`Admin wallet debit notification failed: ${(err as Error).message}`)
    );

    return {
      transactionId: result.id,
      balance: await PatientWalletService.getBalance(input.userId),
    };
  }

  /**
   * Approves or rejects a pending withdrawal.
   *
   * The money already left the spendable balance when the request was made, so
   * approving only marks it paid; rejecting is what has to put it back.
   */
  static async settleWithdrawal(input: {
    adminId: string;
    transactionId: string;
    approve: boolean;
    note?: string;
  }) {
    const transaction = await prisma.patientWalletTransaction.findUnique({
      where: { id: input.transactionId },
    });

    if (!transaction) throw new NotFoundError('Transaction not found.');
    if (transaction.type !== PatientWalletTxnType.WITHDRAWAL) {
      throw new BadRequestError('Only a withdrawal request can be settled.');
    }
    if (transaction.status !== PatientWalletTxnStatus.PENDING) {
      throw new BadRequestError(
        `This withdrawal is already ${transaction.status.toLowerCase()}.`
      );
    }

    const amount = toNumber(transaction.amount);

    const settled = await prisma.$transaction(async (tx) => {
      const updated = await tx.patientWalletTransaction.update({
        where: { id: transaction.id },
        data: {
          status: input.approve
            ? PatientWalletTxnStatus.COMPLETED
            : PatientWalletTxnStatus.FAILED,
          description: input.note ?? transaction.description,
        },
      });

      if (!input.approve) {
        await tx.patientWallet.update({
          where: { id: transaction.walletId },
          data: { refundBalance: { increment: amount } },
        });

        await tx.patientWalletTransaction.create({
          data: {
            walletId: transaction.walletId,
            type: PatientWalletTxnType.ADJUSTMENT,
            bucket: PatientWalletBucket.REFUND,
            status: PatientWalletTxnStatus.COMPLETED,
            isCredit: true,
            amount,
            title: 'Withdrawal returned',
            description: input.note ?? 'Withdrawal request declined',
            reference: `PWWR-${transaction.reference}`,
          },
        });
      }

      return updated;
    });

    logger.info(
      `Admin ${input.adminId} ${input.approve ? 'approved' : 'rejected'} withdrawal ${transaction.id}`
    );

    const userWallet = await prisma.patientWallet.findUnique({
      where: { id: transaction.walletId },
      select: { userId: true },
    });

    if (userWallet) {
      if (input.approve) {
        NotificationsService.sendNotificationToUser(
          userWallet.userId,
          `Withdrawal Approved`,
          `Your bank withdrawal of ₹${amount} has been approved and processed.`,
          { type: 'WITHDRAWAL_APPROVED', amount: amount.toString() }
        ).catch((err) =>
          logger.warn(`Withdrawal approved notification failed: ${(err as Error).message}`)
        );
      } else {
        NotificationsService.sendNotificationToUser(
          userWallet.userId,
          `Withdrawal Declined`,
          `Your bank withdrawal request of ₹${amount} was declined. ₹${amount} has been returned to your wallet. Reason: ${input.note ?? 'Declined'}`,
          { type: 'WITHDRAWAL_DECLINED', amount: amount.toString() }
        ).catch((err) =>
          logger.warn(`Withdrawal declined notification failed: ${(err as Error).message}`)
        );
      }
    }

    return settled;
  }

  /** Undoes a debit, putting the money back where it came from. */
  static async reverseTransaction(input: {
    adminId: string;
    transactionId: string;
    reason?: string;
  }) {
    const transaction = await prisma.patientWalletTransaction.findUnique({
      where: { id: input.transactionId },
    });
    if (!transaction) throw new NotFoundError('Transaction not found.');

    const reversal = await PatientWalletService.reverseRedemption(
      transaction.reference,
      input.reason ?? 'Reversed by Docnity'
    );

    logger.info(`Admin ${input.adminId} reversed transaction ${transaction.id}`);
    return reversal;
  }

  /** Clears a pending reward into the spendable balance. */
  static async approvePending(input: { adminId: string; transactionId: string }) {
    const transaction = await prisma.patientWalletTransaction.findUnique({
      where: { id: input.transactionId },
    });
    if (!transaction) throw new NotFoundError('Transaction not found.');
    if (transaction.status !== PatientWalletTxnStatus.PENDING) {
      throw new BadRequestError('Only a pending reward can be approved.');
    }

    const cleared = await PatientWalletService.clearPending(transaction.reference);
    logger.info(`Admin ${input.adminId} approved pending reward ${transaction.id}`);
    return cleared;
  }
}

import { Prisma, PatientWalletTxnStatus, PatientWalletTxnType } from '@prisma/client';
import prisma from '../../utils/prisma';
import { NotFoundError } from '../../utils/errors';

/**
 * Reporting over patient wallets.
 *
 * Kept apart from the admin service, which is about acting on a wallet. This
 * one only reads, and it reads in bulk: the queries here scan the whole ledger
 * to answer "what is happening to our money", so they are grouped aggregates
 * rather than row fetches.
 */

const toNumber = (value: Prisma.Decimal | number | null | undefined): number =>
  value == null ? 0 : Number(value);

const money = (value: number): number => Math.round(value * 100) / 100;

/** Midnight-to-midnight, so a day bucket means a whole day. */
function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function rangeOrDefault(from?: string, to?: string) {
  const end = to ? new Date(to) : new Date();
  const start = from
    ? new Date(from)
    : new Date(end.getTime() - 29 * 24 * 60 * 60 * 1000);
  return { start, end };
}

/** Every day in the range, so a chart has no gaps where nothing happened. */
function eachDay(start: Date, end: Date): string[] {
  const days: string[] = [];
  const cursor = new Date(Date.UTC(
    start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()
  ));
  const last = new Date(Date.UTC(
    end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()
  ));
  // A year of daily buckets is the most any chart can usefully show.
  let guard = 0;
  while (cursor <= last && guard < 400) {
    days.push(dayKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard += 1;
  }
  return days;
}

export class PatientWalletAnalyticsService {
  /**
   * The money-movement dashboard: what came in, what went out, and where it
   * went, day by day.
   */
  static async getOverview(options: { from?: string; to?: string } = {}) {
    const { start, end } = rangeOrDefault(options.from, options.to);

    const where: Prisma.PatientWalletTransactionWhereInput = {
      createdAt: { gte: start, lte: end },
      status: PatientWalletTxnStatus.COMPLETED,
    };

    const [rows, byType, wallets, newWallets, topHolders] = await Promise.all([
      // Day buckets are built in memory: Postgres date_trunc through Prisma
      // would need raw SQL, and the ledger for a range this size is small.
      prisma.patientWalletTransaction.findMany({
        where,
        select: { createdAt: true, amount: true, isCredit: true, type: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.patientWalletTransaction.groupBy({
        by: ['type'],
        where,
        _sum: { amount: true },
        _count: true,
      }),
      prisma.patientWallet.aggregate({
        _sum: { rewardBalance: true, refundBalance: true, cashBalance: true },
        _avg: { rewardBalance: true },
        _count: true,
      }),
      prisma.patientWallet.count({ where: { createdAt: { gte: start, lte: end } } }),
      prisma.patientWallet.findMany({
        orderBy: { lifetimeSpent: 'desc' },
        take: 8,
        select: {
          lifetimeSpent: true,
          lifetimeEarned: true,
          rewardBalance: true,
          refundBalance: true,
          cashBalance: true,
          user: { select: { id: true, name: true, phone: true } },
        },
      }),
    ]);

    const buckets = new Map<string, { credited: number; debited: number; count: number }>();
    for (const day of eachDay(start, end)) {
      buckets.set(day, { credited: 0, debited: 0, count: 0 });
    }

    for (const row of rows) {
      const key = dayKey(row.createdAt);
      const bucket = buckets.get(key);
      if (!bucket) continue;
      const amount = toNumber(row.amount);
      if (row.isCredit) bucket.credited += amount;
      else bucket.debited += amount;
      bucket.count += 1;
    }

    const series = [...buckets.entries()].map(([date, value]) => ({
      date,
      credited: money(value.credited),
      debited: money(value.debited),
      net: money(value.credited - value.debited),
      count: value.count,
    }));

    const issued = rows
      .filter((r) => r.isCredit)
      .reduce((sum, r) => sum + toNumber(r.amount), 0);
    const redeemed = rows
      .filter((r) => !r.isCredit && r.type === PatientWalletTxnType.BOOKING_DEBIT)
      .reduce((sum, r) => sum + toNumber(r.amount), 0);

    return {
      range: { from: start.toISOString(), to: end.toISOString() },
      series,
      byType: byType
        .map((row) => ({
          type: row.type,
          total: money(toNumber(row._sum.amount)),
          count: row._count,
        }))
        .sort((a, b) => b.total - a.total),
      totals: {
        issued: money(issued),
        redeemed: money(redeemed),
        // What share of the money handed out actually came back as bookings.
        // A low number means rewards are being issued and never used.
        redemptionRate: issued > 0 ? Math.round((redeemed / issued) * 100) : 0,
        outstanding: money(
          toNumber(wallets._sum.rewardBalance) +
            toNumber(wallets._sum.refundBalance) +
            toNumber(wallets._sum.cashBalance)
        ),
        averageRewardBalance: money(toNumber(wallets._avg.rewardBalance)),
        walletCount: wallets._count,
        newWallets,
      },
      topHolders: topHolders.map((wallet) => ({
        user: wallet.user,
        spent: money(toNumber(wallet.lifetimeSpent)),
        earned: money(toNumber(wallet.lifetimeEarned)),
        balance: money(
          toNumber(wallet.rewardBalance) +
            toNumber(wallet.refundBalance) +
            toNumber(wallet.cashBalance)
        ),
      })),
    };
  }

  /**
   * One customer, in depth.
   *
   * The question behind this screen is usually "is this balance right, and does
   * this person's activity look normal" — so it reports where their money came
   * from, where it went, the shape of it month by month, and the handful of
   * patterns worth a second look.
   */
  static async getUserAnalytics(userId: string) {
    const wallet = await prisma.patientWallet.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            createdAt: true,
            referralCode: true,
            referredBy: true,
            referralPoints: true,
          },
        },
      },
    });

    if (!wallet) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, phone: true, email: true, createdAt: true },
      });
      if (!user) throw new NotFoundError('User not found.');
      return {
        user,
        exists: false,
        byType: [],
        monthly: [],
        counts: { credits: 0, debits: 0, bookingsPaid: 0, topUps: 0, withdrawals: 0 },
        totals: { earned: 0, spent: 0, balance: 0 },
        firstActivityAt: null,
        lastActivityAt: null,
        signals: [],
      };
    }

    const [byType, transactions, bookingsPaid] = await Promise.all([
      prisma.patientWalletTransaction.groupBy({
        by: ['type', 'isCredit'],
        where: { walletId: wallet.id, status: PatientWalletTxnStatus.COMPLETED },
        _sum: { amount: true },
        _count: true,
      }),
      prisma.patientWalletTransaction.findMany({
        where: { walletId: wallet.id },
        select: { createdAt: true, amount: true, isCredit: true, type: true, status: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.patientWalletTransaction.count({
        where: {
          walletId: wallet.id,
          type: PatientWalletTxnType.BOOKING_DEBIT,
          status: PatientWalletTxnStatus.COMPLETED,
          bookingId: { not: null },
        },
      }),
    ]);

    // Month buckets, oldest first — enough to see whether someone is winding
    // up or winding down.
    const months = new Map<string, { credited: number; debited: number }>();
    for (const txn of transactions) {
      if (txn.status !== PatientWalletTxnStatus.COMPLETED) continue;
      const key = txn.createdAt.toISOString().slice(0, 7);
      const bucket = months.get(key) ?? { credited: 0, debited: 0 };
      const amount = toNumber(txn.amount);
      if (txn.isCredit) bucket.credited += amount;
      else bucket.debited += amount;
      months.set(key, bucket);
    }

    const counts = {
      credits: transactions.filter((t) => t.isCredit).length,
      debits: transactions.filter((t) => !t.isCredit).length,
      bookingsPaid,
      topUps: transactions.filter(
        (t) => t.type === PatientWalletTxnType.TOPUP && t.status === 'COMPLETED'
      ).length,
      withdrawals: transactions.filter((t) => t.type === PatientWalletTxnType.WITHDRAWAL).length,
    };

    const earned = money(toNumber(wallet.lifetimeEarned));
    const spent = money(toNumber(wallet.lifetimeSpent));
    const balance = money(
      toNumber(wallet.rewardBalance) +
        toNumber(wallet.refundBalance) +
        toNumber(wallet.cashBalance)
    );

    const rewardsIn = byType
      .filter(
        (row) =>
          row.isCredit &&
          (row.type === PatientWalletTxnType.REFERRAL_REWARD ||
            row.type === PatientWalletTxnType.PROMO_REWARD)
      )
      .reduce((sum, row) => sum + toNumber(row._sum.amount), 0);

    // Patterns worth a human look. Deliberately phrased as observations, not
    // accusations — none of these is proof of anything on its own.
    const signals: { level: 'info' | 'warn'; message: string }[] = [];

    if (rewardsIn > 0 && bookingsPaid === 0) {
      signals.push({
        level: 'warn',
        message: `Earned ₹${money(rewardsIn)} in rewards but has never paid for a booking with them.`,
      });
    }
    if (counts.withdrawals >= 3 && counts.bookingsPaid === 0) {
      signals.push({
        level: 'warn',
        message: 'Repeated withdrawals with no bookings paid from the wallet.',
      });
    }
    if (balance > 10_000) {
      signals.push({
        level: 'info',
        message: `Holding ₹${balance} — a large balance for one customer.`,
      });
    }
    if (wallet.user.referredBy && rewardsIn > 0 && counts.debits === 0) {
      signals.push({
        level: 'info',
        message: 'Signed up with a referral code and has not spent anything yet.',
      });
    }
    if (signals.length === 0) {
      signals.push({ level: 'info', message: 'Nothing unusual in this wallet.' });
    }

    return {
      user: wallet.user,
      exists: true,
      balances: {
        reward: money(toNumber(wallet.rewardBalance)),
        refund: money(toNumber(wallet.refundBalance)),
        cash: money(toNumber(wallet.cashBalance)),
        pending: money(toNumber(wallet.pendingBalance)),
      },
      totals: {
        earned,
        spent,
        balance,
        // How much of what they were given they have actually used.
        utilisation: earned > 0 ? Math.round((spent / earned) * 100) : 0,
        averageSpend: counts.debits > 0 ? money(spent / counts.debits) : 0,
      },
      byType: byType
        .map((row) => ({
          type: row.type,
          direction: row.isCredit ? 'CREDIT' : 'DEBIT',
          total: money(toNumber(row._sum.amount)),
          count: row._count,
        }))
        .sort((a, b) => b.total - a.total),
      monthly: [...months.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, value]) => ({
          month,
          credited: money(value.credited),
          debited: money(value.debited),
        })),
      counts,
      firstActivityAt: transactions[0]?.createdAt ?? null,
      lastActivityAt: transactions[transactions.length - 1]?.createdAt ?? null,
      signals,
    };
  }

  /**
   * The filtered ledger as CSV.
   *
   * Capped rather than streamed: an admin pulling a month of transactions is
   * the real case, and an unbounded export would pull the whole table into
   * memory on a bad filter.
   */
  static async exportTransactions(options: {
    userId?: string;
    type?: PatientWalletTxnType;
    status?: PatientWalletTxnStatus;
    direction?: 'CREDIT' | 'DEBIT';
    from?: string;
    to?: string;
    limit?: number;
  } = {}) {
    const limit = Math.min(5000, Math.max(1, options.limit ?? 2000));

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
    };

    const rows = await prisma.patientWalletTransaction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        wallet: { select: { user: { select: { name: true, phone: true, email: true } } } },
      },
    });

    const header = [
      'Date',
      'Customer',
      'Phone',
      'Email',
      'Type',
      'Bucket',
      'Direction',
      'Amount',
      'Status',
      'Title',
      'Description',
      'Service',
      'Booking',
      'Reference',
    ];

    // Quote everything and double inner quotes: names and notes contain commas
    // often enough that an unquoted export silently shifts columns.
    const escape = (value: unknown) =>
      `"${String(value ?? '').replace(/"/g, '""')}"`;

    const lines = rows.map((row) =>
      [
        row.createdAt.toISOString(),
        row.wallet.user.name,
        row.wallet.user.phone,
        row.wallet.user.email ?? '',
        row.type,
        row.bucket,
        row.isCredit ? 'CREDIT' : 'DEBIT',
        toNumber(row.amount).toFixed(2),
        row.status,
        row.title,
        row.description ?? '',
        row.serviceType ?? '',
        row.bookingId ?? '',
        row.reference,
      ]
        .map(escape)
        .join(',')
    );

    return {
      csv: [header.map(escape).join(','), ...lines].join('\n'),
      rowCount: rows.length,
      truncated: rows.length === limit,
    };
  }
}

import crypto from 'crypto';
import { onRefundProcessed, onWalletTopup, onWithdrawalRequested } from '../admin-notifications/admin-notifications.hooks';
import { Prisma, PatientWalletBucket, PatientWalletTxnStatus, PatientWalletTxnType } from '@prisma/client';
import prisma from '../../utils/prisma';
import razorpay from '../../utils/razorpay';
import { BadRequestError, NotFoundError, ForbiddenError } from '../../utils/errors';
import logger from '../../utils/logger';
import { bookingReferencesFor } from '../../utils/booking-reference';
import { NotificationsService } from '../notifications/notifications.service';
import { ReferralsAdminService } from '../referrals/referrals.admin.service';

/**
 * The patient wallet.
 *
 * Three balances rather than one, because they behave differently:
 *  - `rewardBalance` is promotional money. Spendable on services, never
 *    withdrawable — it was never the patient's cash to begin with.
 *  - `refundBalance` is the patient's own money coming back from a cancelled
 *    booking. Spendable *and* withdrawable.
 *  - `cashBalance` is money the patient topped up themselves. Also spendable
 *    and withdrawable, but kept apart from refunds so the business can tell
 *    "money we owe back" from "money paid in and not yet spent".
 *  - `pendingBalance` is a reward that has not cleared verification. Shown for
 *    transparency, excluded from everything spendable.
 *
 * Every movement is written to `PatientWalletTransaction` with a unique
 * `reference`, which doubles as the idempotency key: a retried webhook or a
 * double-tapped button cannot credit the same event twice.
 */

/** Rupee value of a referral, mirroring the loyalty points awarded alongside. */
export const REFERRER_REWARD_AMOUNT = 100;
export const REFEREE_REWARD_AMOUNT = 50;

/** Top-up bounds. Below the floor the gateway fee eats the payment. */
export const MIN_TOPUP_AMOUNT = 100;
export const MAX_TOPUP_AMOUNT = 50_000;
/** A wallet may not be loaded past this. */
export const MAX_WALLET_BALANCE = 100_000;

type Tx = Prisma.TransactionClient;

interface CreditInput {
  userId: string;
  amount: number;
  type: PatientWalletTxnType;
  title: string;
  bucket?: PatientWalletBucket;
  description?: string;
  serviceType?: string;
  bookingId?: string;
  /** Idempotency key. Generated when the caller has no natural one. */
  reference?: string;
  /** Credit as PENDING — counted in `pendingBalance`, not spendable. */
  pending?: boolean;
}

const toNumber = (value: Prisma.Decimal | number | null | undefined): number =>
  value == null ? 0 : Number(value);

/** Rupees, rounded to paise. Guards against float drift creeping into money. */
const money = (value: number): number => Math.round(value * 100) / 100;

export class PatientWalletService {
  /**
   * The user's wallet, created on first touch.
   *
   * Creating lazily means no backfill migration and no wallet rows for
   * accounts that never earn anything.
   */
  static async getOrCreateWallet(userId: string, client: Tx | typeof prisma = prisma) {
    const existing = await client.patientWallet.findUnique({ where: { userId } });
    if (existing) return existing;

    const user = await client.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new NotFoundError('User not found.');

    return client.patientWallet.create({ data: { userId } });
  }

  /** Balance and the flags the app uses to decide what to offer. */
  static async getBalance(userId: string) {
    const wallet = await this.getOrCreateWallet(userId);
    return this.serialiseWallet(wallet);
  }

  private static serialiseWallet(wallet: {
    rewardBalance: Prisma.Decimal;
    refundBalance: Prisma.Decimal;
    cashBalance: Prisma.Decimal;
    pendingBalance: Prisma.Decimal;
    lifetimeEarned: Prisma.Decimal;
    lifetimeSpent: Prisma.Decimal;
    updatedAt: Date;
  }) {
    const rewards = toNumber(wallet.rewardBalance);
    const refunds = toNumber(wallet.refundBalance);
    const cash = toNumber(wallet.cashBalance);
    const withdrawable = money(refunds + cash);

    return {
      currency: 'INR',
      availableBalance: money(rewards + refunds + cash),
      rewardBalance: money(rewards),
      refundBalance: money(refunds),
      cashBalance: money(cash),
      withdrawableBalance: withdrawable,
      pendingBalance: money(toNumber(wallet.pendingBalance)),
      lifetimeEarned: money(toNumber(wallet.lifetimeEarned)),
      lifetimeSavings: money(toNumber(wallet.lifetimeSpent)),
      updatedAt: wallet.updatedAt,
      features: {
        // Redemption is live, so the app may offer "use my balance" at
        // checkout. Withdrawals only make sense once there is money that is
        // actually the patient's — refunds or their own top-ups.
        redeemAtCheckout: true,
        withdrawable: withdrawable > 0,
        topUp: true,
        minTopUp: MIN_TOPUP_AMOUNT,
        maxTopUp: MAX_TOPUP_AMOUNT,
      },
    };
  }

  /**
   * Everything the wallet home screen needs in one round trip: the balance,
   * the newest entries and the referral programme's headline numbers.
   */
  static async getSummary(userId: string) {
    const wallet = await this.getOrCreateWallet(userId);

    const [transactions, user, referralCode, referralSettings] = await Promise.all([
      prisma.patientWalletTransaction.findMany({
        where: { walletId: wallet.id },
        orderBy: { createdAt: 'desc' },
        take: 6,
      }),
      prisma.user.findUnique({
        where: { id: userId },
        select: { referralCode: true, referralPoints: true },
      }),
      prisma.referralCode.findFirst({ where: { userId } }),
      // What the programme pays is an admin setting; the offer shown on the
      // Refer & Earn screen and in the share text must match what is credited.
      ReferralsAdminService.getSettings(),
    ]);

    const referralCredits = await prisma.patientWalletTransaction.aggregate({
      where: { walletId: wallet.id, type: PatientWalletTxnType.REFERRAL_REWARD, isCredit: true },
      _sum: { amount: true },
    });

    return {
      ...this.serialiseWallet(wallet),
      recentTransactions: await this.withBookingReferences(transactions.map(this.serialiseTransaction)),
      referral: {
        referralCode: user?.referralCode ?? referralCode?.code ?? null,
        totalInvited: referralCode?.usageCount ?? 0,
        successfulReferrals: referralCode?.usageCount ?? 0,
        rewardsEarned: money(toNumber(referralCredits._sum.amount)),
        availableRewards: money(toNumber(wallet.rewardBalance)),
        points: user?.referralPoints ?? 0,
        offer: {
          title: 'Refer & Earn',
          referrerReward: referralSettings.referrerAmount,
          refereeReward: referralSettings.refereeAmount,
          isActive: referralSettings.enabled,
        },
      },
    };
  }

  /** Adds the reference people recognise; bookingId stays the internal id. */
  private static async withBookingReferences<T extends { bookingId: string | null }>(rows: T[]) {
    const references = await bookingReferencesFor(rows.map((row) => row.bookingId));
    return rows.map((row) => ({
      ...row,
      bookingReference: row.bookingId ? references.get(row.bookingId) ?? null : null,
    }));
  }

  private static serialiseTransaction(txn: {
    id: string;
    type: PatientWalletTxnType;
    bucket: PatientWalletBucket;
    status: PatientWalletTxnStatus;
    isCredit: boolean;
    amount: Prisma.Decimal;
    title: string;
    description: string | null;
    serviceType: string | null;
    bookingId: string | null;
    reference: string;
    createdAt: Date;
  }) {
    return {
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
    };
  }

  /** The ledger, newest first. */
  static async listTransactions(
    userId: string,
    options: { page?: number; limit?: number; type?: string; from?: string; to?: string } = {}
  ) {
    const wallet = await this.getOrCreateWallet(userId);

    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));

    const where: Prisma.PatientWalletTransactionWhereInput = { walletId: wallet.id };

    // The app's filter chips speak in coarse buckets, not in enum members.
    switch ((options.type ?? '').toUpperCase()) {
      case 'REWARD':
        where.type = { in: [PatientWalletTxnType.REFERRAL_REWARD, PatientWalletTxnType.PROMO_REWARD] };
        break;
      case 'REFUND':
        where.type = PatientWalletTxnType.REFUND;
        break;
      case 'CREDIT':
        where.isCredit = true;
        break;
      case 'DEBIT':
        where.isCredit = false;
        break;
      default:
        break;
    }

    if (options.from || options.to) {
      where.createdAt = {
        ...(options.from ? { gte: new Date(options.from) } : {}),
        ...(options.to ? { lte: new Date(options.to) } : {}),
      };
    }

    const [total, transactions] = await Promise.all([
      prisma.patientWalletTransaction.count({ where }),
      prisma.patientWalletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      transactions: await this.withBookingReferences(transactions.map(this.serialiseTransaction)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasMore: page * limit < total,
      },
    };
  }

  /** Which column a bucket lives in, as a Prisma increment fragment. */
  private static bucketIncrement(bucket: PatientWalletBucket, amount: number) {
    switch (bucket) {
      case PatientWalletBucket.REFUND:
        return { refundBalance: { increment: amount } };
      case PatientWalletBucket.CASH:
        return { cashBalance: { increment: amount } };
      case PatientWalletBucket.REWARD:
      default:
        return { rewardBalance: { increment: amount } };
    }
  }

  /**
   * Splits a spend across the buckets, most-restricted first.
   *
   * Promotional reward money goes before the patient's own, because it is the
   * balance that cannot be withdrawn and may expire with its campaign. Spending
   * their cash while a reward sits unused would be quietly taking the worse
   * deal on their behalf.
   */
  private static splitSpend(
    amount: number,
    balances: { rewards: number; refunds: number; cash: number }
  ) {
    const fromRewards = money(Math.min(balances.rewards, amount));
    const fromRefunds = money(Math.min(balances.refunds, amount - fromRewards));
    const fromCash = money(amount - fromRewards - fromRefunds);
    return { fromRewards, fromRefunds, fromCash };
  }

  /** Which bucket a mixed spend should be filed under: the largest share. */
  private static dominantBucket(split: {
    fromRewards: number;
    fromRefunds: number;
    fromCash: number;
  }): PatientWalletBucket {
    if (split.fromRewards >= split.fromRefunds && split.fromRewards >= split.fromCash) {
      return PatientWalletBucket.REWARD;
    }
    return split.fromRefunds >= split.fromCash
      ? PatientWalletBucket.REFUND
      : PatientWalletBucket.CASH;
  }

  /**
   * Adds money to a wallet.
   *
   * Safe to call from inside another transaction by passing [client] — the
   * referral flow does exactly that so the points and the rupees either both
   * land or neither does.
   */
  static async credit(input: CreditInput, client: Tx | typeof prisma = prisma) {
    const amount = money(input.amount);
    if (!(amount > 0)) throw new BadRequestError('Credit amount must be greater than zero.');

    const wallet = await this.getOrCreateWallet(input.userId, client);
    const reference = input.reference ?? `PWC-${crypto.randomUUID()}`;

    const existing = await client.patientWalletTransaction.findUnique({ where: { reference } });
    if (existing) {
      // Replaying the same event is not an error — it is a retry.
      logger.info(`Patient wallet credit ${reference} already applied; skipping.`);
      return existing;
    }

    const bucket = input.bucket ?? (input.type === PatientWalletTxnType.REFUND
      ? PatientWalletBucket.REFUND
      : PatientWalletBucket.REWARD);

    const transaction = await client.patientWalletTransaction.create({
      data: {
        walletId: wallet.id,
        type: input.type,
        bucket,
        status: input.pending ? PatientWalletTxnStatus.PENDING : PatientWalletTxnStatus.COMPLETED,
        isCredit: true,
        amount,
        title: input.title,
        description: input.description,
        serviceType: input.serviceType,
        bookingId: input.bookingId,
        reference,
      },
    });

    if (input.pending) {
      await client.patientWallet.update({
        where: { id: wallet.id },
        data: { pendingBalance: { increment: amount } },
      });
    } else {
      await client.patientWallet.update({
        where: { id: wallet.id },
        data: {
          ...this.bucketIncrement(bucket, amount),
          lifetimeEarned: { increment: amount },
        },
      });
    }

    logger.info(
      `Patient wallet credit: user=${input.userId} amount=${amount} type=${input.type} ref=${reference}`
    );

    NotificationsService.sendNotificationToUser(
      input.userId,
      `₹${amount} Credited to Wallet`,
      input.description
        ? `Your wallet was credited with ₹${amount}. (${input.description})`
        : `Your wallet was credited with ₹${amount}.`,
      { type: 'WALLET_CREDIT', amount: amount.toString(), reference }
    ).catch((err) =>
      logger.warn(`Wallet credit notification failed: ${(err as Error).message}`)
    );

    return transaction;
  }

  /**
   * Moves a pending reward into the spendable reward balance once whatever it
   * was waiting on has been verified.
   */
  static async clearPending(reference: string) {
    const transaction = await prisma.patientWalletTransaction.findUnique({ where: { reference } });
    if (!transaction) throw new NotFoundError('Wallet transaction not found.');
    if (transaction.status !== PatientWalletTxnStatus.PENDING) return transaction;

    const amount = toNumber(transaction.amount);

    return prisma.$transaction(async (tx) => {
      const updated = await tx.patientWalletTransaction.update({
        where: { id: transaction.id },
        data: { status: PatientWalletTxnStatus.COMPLETED },
      });

      await tx.patientWallet.update({
        where: { id: transaction.walletId },
        data: {
          pendingBalance: { decrement: amount },
          rewardBalance: { increment: amount },
          lifetimeEarned: { increment: amount },
        },
      });

      return updated;
    });
  }

  /**
   * Debits the wallet inside a transaction the caller owns.
   *
   * This is what makes checkout atomic: the booking row and the money leaving
   * the wallet are the same commit, so there is no window where one exists
   * without the other. The old two-call dance — debit, then create, then try to
   * reverse if the create failed — could strand a patient's money whenever the
   * second call failed, timed out, or the app was killed in between.
   *
   * Throws when the balance cannot cover [amount], which rolls the caller's
   * transaction back before any booking exists.
   */
  static async debitWithin(
    tx: Tx,
    input: {
      userId: string;
      amount: number;
      bookingId: string;
      serviceType?: string;
      title?: string;
    }
  ) {
    const amount = money(input.amount);
    if (!(amount > 0)) throw new BadRequestError('Enter an amount to redeem.');

    const wallet = await this.getOrCreateWallet(input.userId, tx);

    const rewards = toNumber(wallet.rewardBalance);
    const refunds = toNumber(wallet.refundBalance);
    const cash = toNumber(wallet.cashBalance);
    const spendable = money(rewards + refunds + cash);

    if (amount > spendable) {
      throw new BadRequestError(
        spendable > 0
          ? `Your wallet has ₹${spendable.toFixed(2)}. Reduce the amount and try again.`
          : 'Your wallet balance is empty.'
      );
    }

    const split = this.splitSpend(amount, { rewards, refunds, cash });

    await tx.patientWallet.update({
      where: { id: wallet.id },
      data: {
        rewardBalance: { decrement: split.fromRewards },
        refundBalance: { decrement: split.fromRefunds },
        cashBalance: { decrement: split.fromCash },
        lifetimeSpent: { increment: amount },
      },
    });

    const transaction = await tx.patientWalletTransaction.create({
      data: {
        walletId: wallet.id,
        type: PatientWalletTxnType.BOOKING_DEBIT,
        bucket: this.dominantBucket(split),
        status: PatientWalletTxnStatus.COMPLETED,
        isCredit: false,
        amount,
        title: input.title ?? 'Used on booking',
        description: input.serviceType ? `Applied to ${input.serviceType}` : undefined,
        serviceType: input.serviceType,
        // Linked at creation, so the ledger never holds an orphan debit.
        bookingId: input.bookingId,
        reference: `PWD-${crypto.randomUUID()}`,
      },
    });

    return { appliedAmount: amount, referenceId: transaction.reference };
  }

  /**
   * Spends wallet money on a booking.
   *
   * Rewards are drawn down before refunds: promotional money is the balance
   * with an expiry and no cash value, so it should be the first to go.
   * Returns the amount actually applied, which is never more than the bill.
   */
  static async redeem(input: {
    userId: string;
    amount: number;
    serviceType?: string;
    bookingId?: string;
    bookingValue?: number;
  }) {
    const requested = money(input.amount);
    if (!(requested > 0)) throw new BadRequestError('Enter an amount to redeem.');

    return prisma.$transaction(async (tx) => {
      const wallet = await this.getOrCreateWallet(input.userId, tx);

      const rewards = toNumber(wallet.rewardBalance);
      const refunds = toNumber(wallet.refundBalance);
      const cash = toNumber(wallet.cashBalance);
      const spendable = money(rewards + refunds + cash);

      if (spendable <= 0) throw new BadRequestError('Your wallet balance is empty.');

      const cap = input.bookingValue != null ? Math.min(requested, money(input.bookingValue)) : requested;
      const applied = money(Math.min(cap, spendable));

      if (applied <= 0) throw new BadRequestError('Nothing to apply to this booking.');

      const split = this.splitSpend(applied, { rewards, refunds, cash });

      await tx.patientWallet.update({
        where: { id: wallet.id },
        data: {
          rewardBalance: { decrement: split.fromRewards },
          refundBalance: { decrement: split.fromRefunds },
          cashBalance: { decrement: split.fromCash },
          lifetimeSpent: { increment: applied },
        },
      });

      const transaction = await tx.patientWalletTransaction.create({
        data: {
          walletId: wallet.id,
          type: PatientWalletTxnType.BOOKING_DEBIT,
          bucket: this.dominantBucket(split),
          status: PatientWalletTxnStatus.COMPLETED,
          isCredit: false,
          amount: applied,
          title: 'Used on booking',
          description: input.serviceType ? `Applied to ${input.serviceType}` : undefined,
          serviceType: input.serviceType,
          bookingId: input.bookingId,
          reference: `PWD-${crypto.randomUUID()}`,
        },
      });

      logger.info(
        `Patient wallet redeem: user=${input.userId} applied=${applied} booking=${input.bookingId ?? 'n/a'}`
      );

      NotificationsService.sendNotificationToUser(
        input.userId,
        `₹${applied} Used from Wallet`,
        input.serviceType
          ? `₹${applied} was deducted from your wallet for ${input.serviceType}.`
          : `₹${applied} was deducted from your wallet for booking payment.`,
        { type: 'WALLET_DEBIT', amount: applied.toString(), reference: transaction.reference }
      ).catch((err) =>
        logger.warn(`Wallet redeem notification failed: ${(err as Error).message}`)
      );

      return {
        appliedAmount: applied,
        transactionId: transaction.id,
        referenceId: transaction.reference,
        remainingBalance: money(spendable - applied),
      };
    });
  }

  // -- Adding money ----------------------------------------------------------

  /**
   * Opens a Razorpay order for a wallet top-up and parks a PENDING ledger row
   * against it.
   *
   * Nothing is credited here. The row exists so the payment has somewhere to
   * land whichever way the result arrives -- the app's callback or Razorpay's
   * webhook, and often both -- and `gatewayOrderId` is unique, so those two
   * racing each other cannot credit twice.
   */
  static async createTopupOrder(input: { userId: string; amount: number }) {
    const amount = money(input.amount);

    if (amount < MIN_TOPUP_AMOUNT) {
      throw new BadRequestError(`The smallest top-up is ₹${MIN_TOPUP_AMOUNT}.`);
    }
    if (amount > MAX_TOPUP_AMOUNT) {
      throw new BadRequestError(`The largest single top-up is ₹${MAX_TOPUP_AMOUNT}.`);
    }

    const wallet = await this.getOrCreateWallet(input.userId);
    const current = money(
      toNumber(wallet.rewardBalance) +
        toNumber(wallet.refundBalance) +
        toNumber(wallet.cashBalance)
    );
    if (current + amount > MAX_WALLET_BALANCE) {
      throw new BadRequestError(
        `A wallet can hold up to ₹${MAX_WALLET_BALANCE}. You can add ₹${money(
          MAX_WALLET_BALANCE - current
        ).toFixed(2)} more.`
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: input.userId },
      select: { name: true, email: true, phone: true },
    });

    const reference = `PWTOP-${crypto.randomUUID()}`;

    let order: any;
    try {
      order = await razorpay.orders.create({
        amount: Math.round(amount * 100),
        currency: 'INR',
        receipt: reference.substring(0, 40),
        notes: {
          // The webhook keys off this: a wallet top-up has no bookingType, and
          // without a marker it would be discarded as an unknown order.
          purpose: 'WALLET_TOPUP',
          userId: input.userId,
          walletReference: reference,
        },
      });
    } catch (error) {
      // Razorpay's SDK rejects with { statusCode, error: { code, description } }
      // and no `message`, so logging `.message` alone prints "undefined" and
      // leaves nobody able to tell a bad key from a bad amount.
      const gatewayError = error as { statusCode?: number; error?: { description?: string } };
      const description =
        gatewayError?.error?.description ?? (error as Error).message ?? 'unknown error';
      logger.error(
        `Failed to create wallet top-up order [${gatewayError?.statusCode ?? '-'}]: ${description}`
      );
      throw new BadRequestError(
        gatewayError?.statusCode === 401
          ? 'Payments are not configured. Please contact support.'
          : 'Could not start the payment. Please try again.'
      );
    }

    await prisma.patientWalletTransaction.create({
      data: {
        walletId: wallet.id,
        type: PatientWalletTxnType.TOPUP,
        bucket: PatientWalletBucket.CASH,
        status: PatientWalletTxnStatus.PENDING,
        isCredit: true,
        amount,
        title: 'Money added',
        description: 'Awaiting payment confirmation',
        reference,
        gatewayOrderId: order.id,
      },
    });

    logger.info(`Wallet top-up order ${order.id} opened for user ${input.userId} (${amount})`);

    return {
      orderId: order.id,
      amount,
      amountInPaise: Math.round(amount * 100),
      currency: 'INR',
      keyId: process.env.RAZORPAY_KEY_ID,
      reference,
      prefill: {
        name: user?.name ?? '',
        email: user?.email ?? '',
        contact: user?.phone ?? '',
      },
    };
  }

  /**
   * Credits a paid top-up.
   *
   * Idempotent by design: the row is only moved out of PENDING once, so the
   * client callback and the webhook can both call this and the money lands
   * exactly once. The signature check is skipped for the webhook, which
   * Razorpay has already authenticated at the transport level.
   */
  static async settleTopup(input: {
    orderId: string;
    paymentId: string;
    signature?: string;
    /** True when the caller has already authenticated the payload. */
    trusted?: boolean;
  }) {
    const transaction = await prisma.patientWalletTransaction.findUnique({
      where: { gatewayOrderId: input.orderId },
      include: { wallet: { select: { id: true, userId: true } } },
    });

    if (!transaction) throw new NotFoundError('That payment does not match a top-up.');
    if (transaction.type !== PatientWalletTxnType.TOPUP) {
      throw new BadRequestError('That order is not a wallet top-up.');
    }

    if (!input.trusted) {
      const expected = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET as string)
        .update(`${input.orderId}|${input.paymentId}`)
        .digest('hex');

      if (expected !== input.signature) {
        logger.warn(`Wallet top-up signature mismatch for order ${input.orderId}`);
        throw new BadRequestError('This payment could not be verified.');
      }
    }

    if (transaction.status === PatientWalletTxnStatus.COMPLETED) {
      // Already credited -- the other half of the race got here first.
      return {
        alreadyCredited: true,
        amount: money(toNumber(transaction.amount)),
        balance: await this.getBalance(transaction.wallet.userId),
      };
    }

    const amount = money(toNumber(transaction.amount));

    let settledNow = false;

    await prisma.$transaction(async (tx) => {
      // Conditional update: whichever caller wins this flips PENDING to
      // COMPLETED, and the loser's updateMany matches zero rows.
      const claimed = await tx.patientWalletTransaction.updateMany({
        where: { id: transaction.id, status: PatientWalletTxnStatus.PENDING },
        data: {
          status: PatientWalletTxnStatus.COMPLETED,
          gatewayPaymentId: input.paymentId,
          description: 'Added to wallet',
        },
      });

      if (claimed.count === 0) return;
      settledNow = true;

      await tx.patientWallet.update({
        where: { id: transaction.walletId },
        data: {
          cashBalance: { increment: amount },
          lifetimeEarned: { increment: amount },
        },
      });
    });

    // Only the caller that actually credited reports it. The verify and the
    // webhook race to settle the same top-up, and only one of them wins.
    if (settledNow) {
      onWalletTopup({ userId: transaction.wallet.userId, amount, reference: input.orderId });
    }

    logger.info(
      `Wallet top-up settled: order=${input.orderId} payment=${input.paymentId} amount=${amount}`
    );

    return {
      alreadyCredited: false,
      amount,
      balance: await this.getBalance(transaction.wallet.userId),
    };
  }

  /**
   * Marks an abandoned top-up as failed, so the ledger does not accumulate
   * PENDING rows for payments the user walked away from.
   */
  static async failTopup(orderId: string, reason = 'Payment not completed') {
    await prisma.patientWalletTransaction.updateMany({
      where: {
        gatewayOrderId: orderId,
        type: PatientWalletTxnType.TOPUP,
        status: PatientWalletTxnStatus.PENDING,
      },
      data: { status: PatientWalletTxnStatus.FAILED, description: reason },
    });
  }

  /**
   * Attaches a redemption to the booking it paid for, and reports how much it
   * covered.
   *
   * The app debits the wallet before the booking exists — a booking created
   * against money that turned out not to be there would be worse than a
   * checkout that fails early. This closes the loop afterwards: the reference
   * is checked against this user's own ledger, so a client cannot mark a
   * booking paid by inventing one.
   *
   * Returns 0 when the reference does not check out, which leaves the booking
   * unpaid rather than trusting the caller.
   */
  static async linkRedemptionToBooking(input: {
    userId: string;
    reference: string;
    bookingId: string;
  }): Promise<number> {
    try {
      const wallet = await prisma.patientWallet.findUnique({
        where: { userId: input.userId },
        select: { id: true },
      });
      if (!wallet) return 0;

      const transaction = await prisma.patientWalletTransaction.findUnique({
        where: { reference: input.reference },
      });

      if (
        !transaction ||
        transaction.walletId !== wallet.id ||
        transaction.isCredit ||
        transaction.type !== PatientWalletTxnType.BOOKING_DEBIT ||
        transaction.status !== PatientWalletTxnStatus.COMPLETED
      ) {
        logger.warn(
          `Wallet reference ${input.reference} did not match a redemption for user ${input.userId}`
        );
        return 0;
      }

      // Already spent on a different booking — never let one debit pay twice.
      if (transaction.bookingId && transaction.bookingId !== input.bookingId) {
        logger.warn(
          `Wallet reference ${input.reference} is already linked to booking ${transaction.bookingId}`
        );
        return 0;
      }

      await prisma.patientWalletTransaction.update({
        where: { id: transaction.id },
        data: { bookingId: input.bookingId },
      });

      return money(toNumber(transaction.amount));
    } catch (error) {
      logger.error(
        `Failed to link wallet reference ${input.reference}: ${(error as Error).message}`
      );
      return 0;
    }
  }

  /**
   * Puts wallet money back after a redemption is undone — the booking failed
   * to create, or was cancelled before it started.
   */
  static async reverseRedemption(reference: string, reason = 'Booking cancelled', userId?: string) {
    const original = await prisma.patientWalletTransaction.findUnique({
      where: { reference },
      include: { wallet: true },
    });
    if (!original) throw new NotFoundError('Wallet transaction not found.');
    if (userId && original.wallet.userId !== userId) {
      throw new ForbiddenError('You are not authorized to reverse this wallet transaction.');
    }
    if (original.isCredit) throw new BadRequestError('Only a debit can be reversed.');
    if (original.status === PatientWalletTxnStatus.REVERSED) return original;

    const amount = toNumber(original.amount);

    return prisma.$transaction(async (tx) => {
      await tx.patientWalletTransaction.update({
        where: { id: original.id },
        data: { status: PatientWalletTxnStatus.REVERSED },
      });

      await tx.patientWallet.update({
        where: { id: original.walletId },
        data: {
          ...this.bucketIncrement(original.bucket, amount),
          lifetimeSpent: { decrement: amount },
        },
      });

      const reversalTx = await tx.patientWalletTransaction.create({
        data: {
          walletId: original.walletId,
          type: PatientWalletTxnType.ADJUSTMENT,
          bucket: original.bucket,
          status: PatientWalletTxnStatus.COMPLETED,
          isCredit: true,
          amount,
          title: 'Wallet amount returned',
          description: reason,
          serviceType: original.serviceType,
          bookingId: original.bookingId,
          reference: `PWR-${original.reference}`,
        },
      });

      NotificationsService.sendNotificationToUser(
        original.wallet.userId,
        `₹${amount} Returned to Wallet`,
        `₹${amount} has been safely returned to your wallet. Reason: ${reason}`,
        { type: 'WALLET_REVERSAL', amount: amount.toString(), reference: `PWR-${original.reference}` }
      ).catch((err) =>
        logger.warn(`Wallet reversal notification failed: ${(err as Error).message}`)
      );

      return reversalTx;
    });
  }

  /**
   * Unwinds a redemption the patient made but never spent.
   *
   * The app debits the wallet before creating the booking, so a booking that
   * fails to create would otherwise leave the money gone with nothing to show
   * for it. This is the client's way to put it back.
   *
   * Two guards make that safe to expose to the patient: the debit must be
   * theirs, and it must not already be attached to a booking. Without the
   * second check somebody could pay for a booking, let it be marked PAID, then
   * reverse the debit and keep both.
   */
  static async reverseOwnRedemption(input: {
    userId: string;
    reference: string;
    reason?: string;
  }) {
    const wallet = await prisma.patientWallet.findUnique({
      where: { userId: input.userId },
      select: { id: true },
    });
    if (!wallet) throw new NotFoundError('No wallet for this account.');

    const transaction = await prisma.patientWalletTransaction.findUnique({
      where: { reference: input.reference },
    });

    if (!transaction || transaction.walletId !== wallet.id) {
      throw new NotFoundError('That redemption does not belong to this wallet.');
    }
    if (
      transaction.isCredit ||
      transaction.type !== PatientWalletTxnType.BOOKING_DEBIT
    ) {
      throw new BadRequestError('Only a booking redemption can be reversed here.');
    }
    if (transaction.bookingId) {
      throw new BadRequestError(
        'This amount already paid for a booking. Cancel the booking to get it back.'
      );
    }
    if (transaction.status === PatientWalletTxnStatus.REVERSED) {
      return { message: 'That amount is already back in your wallet.' };
    }

    await this.reverseRedemption(
      input.reference,
      input.reason ?? 'Booking could not be created'
    );

    logger.info(
      `Patient ${input.userId} reversed unspent redemption ${input.reference}`
    );

    return {
      message: 'The amount is back in your wallet.',
      balance: await this.getBalance(input.userId),
    };
  }

  /**
   * Credits a refund for a cancelled booking.
   *
   * Called from the cancellation paths, and deliberately never throws into
   * them: a wallet write must not be able to fail a cancellation the patient
   * has already been told went through.
   */
  static async creditRefundForBooking(input: {
    userId: string;
    amount: number;
    bookingId: string;
    serviceType: string;
    label?: string;
  }) {
    try {
      if (!(input.amount > 0)) return null;
      const credited = await this.credit({
        userId: input.userId,
        amount: input.amount,
        type: PatientWalletTxnType.REFUND,
        bucket: PatientWalletBucket.REFUND,
        title: 'Refund received',
        description: input.label ?? `Booking ${input.bookingId}`,
        serviceType: input.serviceType,
        bookingId: input.bookingId,
        // One refund per booking, whatever retries the cancellation sees.
        reference: `PWREF-${input.bookingId}`,
      });
      // De-duplicated on the booking inside the notifier, matching the one-
      // refund-per-booking reference above, so a retried cancel reports once.
      onRefundProcessed({ userId: input.userId, bookingId: input.bookingId, amount: input.amount });
      return credited;
    } catch (error) {
      logger.error(
        `Failed to credit refund for booking ${input.bookingId}: ${(error as Error).message}`
      );
      return null;
    }
  }

  /**
   * Records a withdrawal request against the refund balance.
   *
   * The money leaves the wallet immediately and the transaction sits PENDING
   * until finance settles it, so the same rupees cannot also be spent in the
   * app while the payout is in flight.
   */
  static async requestWithdrawal(input: { userId: string; amount: number; note?: string }) {
    const amount = money(input.amount);
    if (!(amount > 0)) throw new BadRequestError('Enter an amount to withdraw.');

    return prisma.$transaction(async (tx) => {
      const wallet = await this.getOrCreateWallet(input.userId, tx);
      const refunds = toNumber(wallet.refundBalance);
      const cash = toNumber(wallet.cashBalance);
      const withdrawable = money(refunds + cash);

      if (amount > withdrawable) {
        throw new BadRequestError(
          withdrawable > 0
            ? `You can withdraw up to ₹${withdrawable.toFixed(2)} right now.`
            : 'Only refunds and money you added yourself can be withdrawn, ' +
              'and you have none yet.'
        );
      }

      // Refunds leave before top-ups: refund money is what the business owes,
      // so clearing that liability first is the tidier of the two.
      const fromRefunds = money(Math.min(refunds, amount));
      const fromCash = money(amount - fromRefunds);

      await tx.patientWallet.update({
        where: { id: wallet.id },
        data: {
          refundBalance: { decrement: fromRefunds },
          cashBalance: { decrement: fromCash },
        },
      });

      const transaction = await tx.patientWalletTransaction.create({
        data: {
          walletId: wallet.id,
          type: PatientWalletTxnType.WITHDRAWAL,
          bucket: fromRefunds >= amount
            ? PatientWalletBucket.REFUND
            : PatientWalletBucket.CASH,
          status: PatientWalletTxnStatus.PENDING,
          isCredit: false,
          amount,
          title: 'Withdrawal requested',
          description: input.note,
          reference: `PWW-${crypto.randomUUID()}`,
        },
      });

      logger.info(`Patient wallet withdrawal requested: user=${input.userId} amount=${amount}`);
      onWithdrawalRequested({ userId: input.userId, amount, requestId: transaction.id });

      return {
        message: 'Withdrawal requested. It usually reaches your account in 3-5 working days.',
        transactionId: transaction.id,
        referenceId: transaction.reference,
      };
    });
  }
}

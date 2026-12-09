import {
  BookingPaymentStatus,
  PatientWalletBucket,
  PatientWalletTxnType,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import logger from '../../utils/logger';
import { BookingRefundService } from '../payments/booking-refund.service';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';

/**
 * How a booking gets paid for.
 *
 * A booking has one price and any number of ways of settling it. Wallet money
 * covering part and cash covering the rest is the ordinary case, and it used to
 * be modelled by subtracting the wallet share from the price — which recorded a
 * ₹450 visit as a ₹330 booking and lost the fact that ₹120 had already been
 * taken. Price and payment are separate things here, and stay separate.
 *
 * Adding a method later — a gateway, a gift card, insurance — means adding a
 * case to [settleSplit]. Nothing else in booking creation needs to know.
 */

type Tx = Prisma.TransactionClient;

/** One share of the price, as the client proposes it. */
export interface PaymentSplitInput {
  method: PaymentMethod;
  amount: number;
}

const money = (value: number): number => Math.round(value * 100) / 100;

/** Money compares to the paisa; floats do not compare exactly. */
const sameAmount = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;

/** Methods whose money is in hand the moment the booking is created. */
const PREPAID: PaymentMethod[] = [PaymentMethod.WALLET];

export class BookingPaymentService {
  /**
   * Reads a payment intent off the request, in either shape.
   *
   * Older builds send `walletAmount` and a single `paymentMethod`; newer ones
   * send an explicit `payments` array. Both describe the same thing, so both
   * are normalised to splits rather than being handled twice downstream.
   */
  static normaliseSplits(data: {
    payments?: PaymentSplitInput[];
    walletAmount?: number;
    paymentMethod?: PaymentMethod | string;
    amount: number;
  }): PaymentSplitInput[] {
    const total = money(Number(data.amount));

    if (Array.isArray(data.payments) && data.payments.length > 0) {
      return data.payments
        .map((split) => ({
          method: split.method,
          amount: money(Number(split.amount)),
        }))
        .filter((split) => split.amount > 0);
    }

    const wallet = money(Math.max(0, Number(data.walletAmount ?? 0)));
    const fallback = (data.paymentMethod as PaymentMethod) || PaymentMethod.COD;

    if (wallet <= 0) {
      return total > 0 ? [{ method: fallback, amount: total }] : [];
    }

    const capped = Math.min(wallet, total);
    const remainder = money(total - capped);

    return [
      { method: PaymentMethod.WALLET, amount: capped },
      ...(remainder > 0
        ? [
            {
              // The wallet cannot also be the fallback for its own remainder.
              method: fallback === PaymentMethod.WALLET ? PaymentMethod.COD : fallback,
              amount: remainder,
            },
          ]
        : []),
    ];
  }

  /**
   * Checks the intent against the price before anything is created.
   *
   * The client proposes; this disposes. Splits that do not add up to the price,
   * or that lean on a wallet balance that is not there, are refused here — at
   * checkout, where the patient can still do something about it — rather than
   * halfway through creating a booking.
   */
  static async validate(input: {
    userId: string;
    total: number;
    splits: PaymentSplitInput[];
  }) {
    const total = money(input.total);

    if (input.splits.length === 0) {
      if (total > 0) throw new BadRequestError('Choose how you would like to pay.');
      return { walletAmount: 0 };
    }

    for (const split of input.splits) {
      if (!(split.amount > 0)) {
        throw new BadRequestError('A payment share must be more than zero.');
      }
      if (!Object.values(PaymentMethod).includes(split.method)) {
        throw new BadRequestError(`${split.method} is not a payment method we accept.`);
      }
    }

    const walletSplits = input.splits.filter((s) => s.method === PaymentMethod.WALLET);
    if (walletSplits.length > 1) {
      throw new BadRequestError('The wallet can only be used once per booking.');
    }
    if (input.splits.filter((s) => s.method !== PaymentMethod.WALLET).length > 1) {
      throw new BadRequestError('Choose one method for the balance after your wallet contribution.');
    }
    if (input.splits.some((s) => s.method === PaymentMethod.ONLINE && s.amount < 1)) {
      throw new BadRequestError('Online payment must be at least ₹1. Use wallet or pay on visit for a smaller balance.');
    }

    const sum = money(input.splits.reduce((acc, split) => acc + split.amount, 0));
    if (!sameAmount(sum, total)) {
      throw new BadRequestError(
        `Those payments add up to ₹${sum.toFixed(2)}, but the booking is ₹${total.toFixed(2)}.`
      );
    }

    const walletAmount = walletSplits[0]?.amount ?? 0;

    if (walletAmount > 0) {
      // Checked before the transaction opens so the patient gets a useful
      // message, and again inside it by the debit itself — the balance can
      // change between the two, and the debit is the one that must be right.
      const balance = await PatientWalletService.getBalance(input.userId);
      if (walletAmount > balance.availableBalance) {
        throw new BadRequestError(
          balance.availableBalance > 0
            ? `Your wallet has ₹${balance.availableBalance.toFixed(2)}. ` +
              `Reduce the wallet part and try again.`
            : 'Your wallet is empty. Choose another way to pay.'
        );
      }
    }

    return { walletAmount };
  }

  /**
   * Records the splits and settles the ones that can be settled now.
   *
   * Runs inside the caller's transaction, alongside the booking's own row: the
   * wallet debit and the booking commit together or not at all.
   */
  static async applySplits(
    tx: Tx,
    input: {
      userId: string;
      bookingId: string;
      serviceType?: string;
      splits: PaymentSplitInput[];
    }
  ) {
    let walletPaid = 0;

    for (const split of input.splits) {
      let status: BookingPaymentStatus = BookingPaymentStatus.PENDING;
      let reference: string | null = null;
      let settledAt: Date | null = null;

      if (split.method === PaymentMethod.WALLET) {
        // Throws if the balance moved since validation, rolling the booking
        // back with it.
        const debit = await PatientWalletService.debitWithin(tx, {
          userId: input.userId,
          amount: split.amount,
          bookingId: input.bookingId,
          serviceType: input.serviceType,
        });
        walletPaid = debit.appliedAmount;
        status = BookingPaymentStatus.PAID;
        reference = debit.referenceId;
        settledAt = new Date();
      }

      await tx.bookingPaymentSplit.create({
        data: {
          bookingId: input.bookingId,
          method: split.method,
          amount: split.amount,
          status,
          reference,
          settledAt,
        },
      });
    }

    return { walletPaid };
  }

  /**
   * What the booking's own payment columns should say, given its splits.
   *
   * `isPaid` means nothing is left to collect — every share settled. A booking
   * part-paid from the wallet is emphatically not paid, and saying otherwise is
   * how a provider ends up not collecting the cash they were owed.
   */
  static summarise(splits: PaymentSplitInput[], walletPaid: number) {
    const outstanding = splits
      .filter((split) => !PREPAID.includes(split.method))
      .reduce((sum, split) => sum + split.amount, 0);

    const settled = outstanding <= 0;

    // The method shown on the booking is the one still owed, because that is
    // the one anybody looking at it needs to act on. Fully prepaid bookings
    // show what actually paid them.
    const primary =
      splits.find((split) => !PREPAID.includes(split.method))?.method ??
      splits[0]?.method ??
      PaymentMethod.COD;

    return {
      walletAmount: money(walletPaid),
      amountDue: money(outstanding),
      isPaid: settled,
      paymentStatus: settled ? PaymentStatus.PAID : PaymentStatus.UNPAID,
      paymentMethod: primary,
    };
  }

  /**
   * Returns what a cancelled booking was already paid.
   *
   * Called from every cancellation path — patient, provider or admin — because
   * who pressed the button makes no difference to whose money it is. Wallet
   * shares go straight back to the wallet as refund balance, which the patient
   * can spend or withdraw.
   *
   * Idempotent on the split id, so a cancellation that runs twice (a retried
   * request, a status set to CANCELLED again) refunds once.
   *
   * Gateway failures stay in the durable queue for retry and operator review.
   */
  static async refundOnCancellation(input: {
    bookingId: string;
    reason?: string;
    /** Who cancelled — recorded on the ledger entry. */
    actor?: 'PATIENT' | 'STAFF' | 'ADMIN' | 'SYSTEM';
  }): Promise<{ refunded: number; walletRefunded: number; failed: string[] }> {
    await prisma.$transaction(tx => BookingRefundService.enqueue(tx, input.bookingId, input.reason));
    await BookingRefundService.drain(input.bookingId);
    const refunds = await BookingRefundService.summary(input.bookingId);
    return {
      refunded: refunds.filter(r => r.status === 'PROCESSED').reduce((n, r) => n + r.amount, 0),
      walletRefunded: refunds.filter(r => r.status === 'PROCESSED' && r.method === 'WALLET').reduce((n, r) => n + r.amount, 0),
      failed: refunds.filter(r => r.status !== 'PROCESSED').map(r => r.id),
    };
  }

  /**
   * Settles a split that was pending — cash collected, or a gateway payment
   * confirmed — and marks the booking paid once nothing is left.
   *
   * This is the seam a new payment method plugs into.
   */
  static async settleSplit(input: {
    splitId: string;
    reference?: string;
    prisma: Tx | typeof import('../../utils/prisma').default;
  }) {
    const split = await input.prisma.bookingPaymentSplit.findUnique({
      where: { id: input.splitId },
    });
    if (!split) throw new BadRequestError('That payment share does not exist.');
    if (split.status === BookingPaymentStatus.PAID) return split;
    if (split.status !== BookingPaymentStatus.PENDING) throw new BadRequestError('This payment share is closed.');

    const updated = await input.prisma.bookingPaymentSplit.update({
      where: { id: split.id },
      data: {
        status: BookingPaymentStatus.PAID,
        reference: input.reference ?? split.reference,
        settledAt: new Date(),
      },
    });

    const remaining = await input.prisma.bookingPaymentSplit.count({
      where: { bookingId: split.bookingId, status: BookingPaymentStatus.PENDING },
    });

    if (remaining === 0) {
      await input.prisma.serviceBooking.update({
        where: { id: split.bookingId },
        data: { isPaid: true, paymentStatus: PaymentStatus.PAID },
      });
      logger.info(`Booking ${split.bookingId} fully settled.`);
    }

    return updated;
  }
}

import { TransactionType } from '@prisma/client';

/**
 * How a wallet entry reads to a person.
 *
 * The ledger only stores a type and which booking an entry belongs to; every
 * screen that shows it — the provider's wallet, the admin's provider page —
 * needs the same three things on top: a title, whether money came in or went
 * out, and why. Decided here once, so the provider and the admin never see the
 * same entry described two different ways.
 */

export interface WalletEntryLike {
  reference?: string;
  type: TransactionType | string;
  note?: string | null;
  createdByUserId?: string | null;
  bookingId?: string | null;
  doctorBookingId?: string | null;
  nursingRequestId?: string | null;
  labBookingId?: string | null;
  pharmacyOrderId?: string | null;
}

export interface WalletEntryText {
  title: string;
  /** 'credit' when money came in, 'debit' when it went out. */
  direction: 'credit' | 'debit';
  /** The reason, for penalties and manual entries. Null for ordinary earnings. */
  description: string | null;
  /** True for a penalty an admin applied. */
  isPenalty: boolean;
}

export function describeWalletEntry(entry: WalletEntryLike): WalletEntryText {
  const note = entry.note?.trim() || null;
  if (entry.type === TransactionType.DEDUCTION && entry.reference?.startsWith('TX-CASH-EXTRAS-')) {
    return { title: 'Extra items collected in cash', direction: 'debit', description: note, isPenalty: false };
  }
  if (entry.type === TransactionType.DEDUCTION && entry.reference?.startsWith('TX-EARN-')) {
    return { title: 'Docnity commission · cash booking', direction: 'debit', description: note, isPenalty: false };
  }

  switch (entry.type) {
    case TransactionType.DEDUCTION:
      return {
        title: entry.createdByUserId || note ? 'Penalty' : 'Deduction',
        direction: 'debit',
        description: note,
        isPenalty: !!(entry.createdByUserId || note),
      };
    case TransactionType.WITHDRAWAL:
      return { title: 'Withdrawal', direction: 'debit', description: note, isPenalty: false };
    case TransactionType.BONUS:
      return {
        title: entry.createdByUserId ? 'Credit from Docnity' : 'Bonus',
        direction: 'credit',
        description: note,
        isPenalty: false,
      };
    default: {
      const title = entry.doctorBookingId
        ? 'Consultation earning'
        : entry.nursingRequestId
          ? 'Home care earning'
          : entry.labBookingId
            ? 'Lab test earning'
            : entry.pharmacyOrderId
              ? 'Pharmacy order earning'
              : entry.bookingId
                ? 'Visit earning'
                : 'Earning';
      return { title, direction: 'credit', description: note, isPenalty: false };
    }
  }
}

/** A ledger row with its human wording attached, for API responses. */
export function withEntryText<T extends WalletEntryLike>(entry: T): T & WalletEntryText {
  return { ...entry, ...describeWalletEntry(entry) };
}

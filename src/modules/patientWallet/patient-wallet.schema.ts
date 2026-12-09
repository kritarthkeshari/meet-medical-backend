import { z } from 'zod';
import {
  PatientWalletBucket,
  PatientWalletTxnStatus,
  PatientWalletTxnType,
} from '@prisma/client';

/** Query params arrive as strings; these coerce them once, at the edge. */
const positiveInt = z.coerce.number().int().positive();
const money = z.coerce.number().positive().max(1_000_000);

export const listTransactionsSchema = z.object({
  query: z.object({
    page: positiveInt.optional(),
    limit: positiveInt.max(100).optional(),
    type: z.enum(['REWARD', 'REFUND', 'CREDIT', 'DEBIT']).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
  }),
});

export const redeemSchema = z.object({
  body: z.object({
    amount: money,
    serviceType: z.string().trim().max(60).optional(),
    bookingId: z.string().trim().max(120).optional(),
    /** The bill being paid — the server never applies more than this. */
    bookingValue: z.coerce.number().nonnegative().optional(),
  }),
});

export const reverseRedemptionSchema = z.object({
  body: z.object({
    reference: z.string().trim().min(4).max(120),
    reason: z.string().trim().max(280).optional(),
  }),
});

export const withdrawSchema = z.object({
  body: z.object({
    amount: money,
    note: z.string().trim().max(280).optional(),
  }),
});

export const createTopupOrderSchema = z.object({
  body: z.object({
    amount: money,
  }),
});

export const verifyTopupSchema = z.object({
  body: z.object({
    orderId: z.string().trim().min(4).max(120),
    paymentId: z.string().trim().min(4).max(120),
    signature: z.string().trim().min(8).max(256),
  }),
});

export const cancelTopupSchema = z.object({
  body: z.object({
    orderId: z.string().trim().min(4).max(120),
    reason: z.string().trim().max(280).optional(),
  }),
});

// ── Admin ────────────────────────────────────────────────────────────────────

const uuid = z.string().uuid();

/// Every manual balance change carries a reason. A wallet that moved for no
/// recorded cause is the thing that makes the ledger unauditable.
const reason = z.string().trim().min(3, 'Give a reason for this adjustment').max(280);

export const adminListWalletsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(100).optional(),
    search: z.string().trim().max(120).optional(),
    hasBalance: z.enum(['true', 'false']).optional(),
    pendingWithdrawal: z.enum(['true', 'false']).optional(),
    minBalance: z.coerce.number().nonnegative().optional(),
    sortBy: z.enum(['balance', 'available', 'earned', 'spent', 'recent']).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  }),
});

export const adminOverviewSchema = z.object({
  query: z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
  }),
});

export const adminExportSchema = z.object({
  query: z.object({
    userId: uuid.optional(),
    type: z.nativeEnum(PatientWalletTxnType).optional(),
    status: z.nativeEnum(PatientWalletTxnStatus).optional(),
    direction: z.enum(['CREDIT', 'DEBIT']).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.coerce.number().int().positive().max(5000).optional(),
  }),
});

export const adminBulkCreditSchema = z.object({
  body: z.object({
    userIds: z.array(uuid).min(1, 'Pick at least one customer').max(500),
    amount: z.coerce.number().positive().max(100_000),
    reason,
    bucket: z.nativeEnum(PatientWalletBucket).optional(),
    /** Reuse to retry the same batch without paying anyone twice. */
    batchId: z.string().trim().max(80).optional(),
  }),
});

export const adminWalletParamSchema = z.object({
  params: z.object({ userId: uuid }),
});

export const adminTransactionParamSchema = z.object({
  params: z.object({ id: uuid }),
});

export const adminListTransactionsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(200).optional(),
    userId: uuid.optional(),
    type: z.nativeEnum(PatientWalletTxnType).optional(),
    status: z.nativeEnum(PatientWalletTxnStatus).optional(),
    direction: z.enum(['CREDIT', 'DEBIT']).optional(),
    search: z.string().trim().max(120).optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
  }),
});

export const adminCreditSchema = z.object({
  params: z.object({ userId: uuid }),
  body: z.object({
    amount: z.coerce.number().positive().max(1_000_000),
    reason,
    bucket: z.nativeEnum(PatientWalletBucket).optional(),
    /// Credit as pending — shown to the user but not spendable until cleared.
    pending: z.boolean().optional(),
  }),
});

export const adminDebitSchema = z.object({
  params: z.object({ userId: uuid }),
  body: z.object({
    amount: z.coerce.number().positive().max(1_000_000),
    reason,
  }),
});

export const adminSettleWithdrawalSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    approve: z.boolean(),
    note: z.string().trim().max(280).optional(),
  }),
});

export const adminReverseSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    reason: z.string().trim().max(280).optional(),
  }),
});

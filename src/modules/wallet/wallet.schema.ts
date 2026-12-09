import { z } from 'zod';
import { TransactionStatus } from '@prisma/client';

export const withdrawRequestSchema = z.object({
  body: z.object({
    amount: z.number().positive('Withdrawal amount must be a positive decimal number'),
  }),
});

export const settleTransactionSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid transaction ID'),
  }),
  body: z.object({
    status: z.enum([TransactionStatus.COMPLETED, TransactionStatus.FAILED]),
  }),
});

export const updateBankDetailsSchema = z.object({
  body: z.object({
    bankName: z.string().optional(),
    accountName: z.string().optional(),
    accountNumber: z.string().optional(),
    ifscCode: z.string().optional(),
    upiId: z.string().optional(),
  }),
});

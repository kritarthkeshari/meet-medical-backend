import { Router } from 'express';
import { WalletController } from './wallet.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { withdrawRequestSchema, settleTransactionSchema, updateBankDetailsSchema } from './wallet.schema';
import { Role } from '@prisma/client';

const router = Router();

// Wallets belong to staff (doctor/nurse/physio/caretaker) and vendors (lab/pharmacy).
// Retrieve wallet balance & transaction feed
router.get(
  '/',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  WalletController.getMyWallet
);

// Submit a withdrawal request (Staff only)
router.post(
  '/withdraw',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  validate(withdrawRequestSchema),
  WalletController.withdraw
);

// Update Bank Details (Staff & Vendors)
router.post(
  '/bank-details',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  validate(updateBankDetailsSchema),
  WalletController.updateBankDetails
);

// Payout approval/rejection (Admin only)
router.post(
  '/payouts/:id/settle',
  authenticate,
  restrictTo(Role.ADMIN),
  validate(settleTransactionSchema),
  WalletController.settlePayout
);

// Summary payload for the provider-app wallet screen
router.get(
  '/summary',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  WalletController.getSummary
);

// Paginated transaction feed
router.get(
  '/transactions',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  WalletController.getTransactions
);

// Per-booking collections: cash, online and extra items, with wallet effect
router.get(
  '/collections',
  authenticate,
  restrictTo(Role.STAFF, Role.VENDOR),
  WalletController.getCollections
);

export default router;

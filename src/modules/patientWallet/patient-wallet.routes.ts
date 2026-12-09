import { Router } from 'express';
import { PatientWalletController } from './patient-wallet.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  cancelTopupSchema,
  createTopupOrderSchema,
  listTransactionsSchema,
  redeemSchema,
  reverseRedemptionSchema,
  verifyTopupSchema,
  withdrawSchema,
} from './patient-wallet.schema';

/**
 * The patient-facing wallet, mounted at /api/v1/patient/wallet.
 *
 * Deliberately separate from /api/v1/wallet, which is the provider and vendor
 * payout ledger: different owner, different money, different rules. Sharing a
 * path would have meant role-branching inside every handler.
 *
 * `authenticate` only — any signed-in account may hold a wallet, so there is no
 * `restrictTo` here.
 */
const router = Router();

// Balance and its breakdown
router.get('/', authenticate, PatientWalletController.getWallet);

// Balance + referral headline + newest entries, for the wallet home screen
router.get('/summary', authenticate, PatientWalletController.getSummary);

// Paginated ledger
router.get(
  '/transactions',
  authenticate,
  validate(listTransactionsSchema),
  PatientWalletController.getTransactions
);

// Put wallet money towards a booking
router.post('/redeem', authenticate, validate(redeemSchema), PatientWalletController.redeem);


// Put back a redemption whose booking never got created, so a failed checkout
// does not swallow the money. Refused once the debit is attached to a booking.
router.post(
  '/reverse',
  authenticate,
  validate(reverseRedemptionSchema),
  PatientWalletController.reverseRedemption
);

// Add money: open a gateway order, then confirm it once paid. Razorpay's
// webhook credits the same order independently, so a user who loses the app
// mid-payment still gets their money.
router.post(
  '/topup/create-order',
  authenticate,
  validate(createTopupOrderSchema),
  PatientWalletController.createTopupOrder
);
router.post(
  '/topup/verify',
  authenticate,
  validate(verifyTopupSchema),
  PatientWalletController.verifyTopup
);
router.post(
  '/topup/cancel',
  authenticate,
  validate(cancelTopupSchema),
  PatientWalletController.cancelTopup
);

// Withdraw refund balance to the original payment method
router.post('/withdraw', authenticate, validate(withdrawSchema), PatientWalletController.withdraw);

export default router;

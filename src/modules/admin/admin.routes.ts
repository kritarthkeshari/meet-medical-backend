import { adminProviderBody, getAdminProviderProfile, saveAdminProviderProfile } from '../providers/provider-profile-admin.service';
import { z } from 'zod';
import { Router } from 'express';
import { AdminController } from './admin.controller';
import { TicketsController } from '../tickets/tickets.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import { listAllTicketsSchema, ticketIdParamSchema, updateTicketSchema } from '../tickets/tickets.schema';
import { PatientWalletAdminController } from '../patientWallet/patient-wallet.admin.controller';
import {
  adminBulkCreditSchema,
  adminCreditSchema,
  adminExportSchema,
  adminOverviewSchema,
  adminDebitSchema,
  adminListTransactionsSchema,
  adminListWalletsSchema,
  adminReverseSchema,
  adminSettleWithdrawalSchema,
  adminTransactionParamSchema,
  adminWalletParamSchema,
} from '../patientWallet/patient-wallet.schema';
import { Role } from '@prisma/client';
import { LocationsController } from '../locations/locations.controller';
import { exportLocationsSchema, importLocationsSchema } from '../locations/locations.schema';
import razorpayAdminRoutes from '../payments/razorpay-admin.routes';

import { publishAvailabilityChange } from '../scheduling/availability-events';
import { checkProviderDeletion, deleteProviderPermanently } from '../providers/provider-account-deletion.service';
import { ForbiddenError } from '../../utils/errors';
import { adminPatientProfileBody, listPatientSubscriptions, updatePatientBasics } from './admin-patient-profile.service';
import { removePatientAvatar, setPatientAvatar } from '../users/patient-avatar.service';
import { upload } from '../../middleware/upload.middleware';

/// A service's days, hours, notice or active flag may have changed: once the
/// response has gone out successfully, open booking screens re-read its slots.
function announceServiceChange(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) {
  res.on('finish', () => {
    if (res.statusCode < 400) publishAvailabilityChange({ kind: 'service', nursingServiceIds: [req.params.id] });
  });
  next();
}

const router = Router(); 

// Public routes
router.get('/metadata', AdminController.getMetadata);

// Every admin route requires an authenticated ADMIN. Any other role → 403.
router.use(authenticate, restrictTo(Role.ADMIN));

router.use('/razorpay-payments', razorpayAdminRoutes);

router.get('/provider-profiles/:userId', async (req, res, next) => {try {res.json({status:'success',data:await getAdminProviderProfile(req.params.userId)});}catch(error){next(error);}});
router.post('/provider-profiles', validate(z.object({body:adminProviderBody})), async (req,res,next)=>{try{res.status(201).json({status:'success',data:await saveAdminProviderProfile(req.user!.id,null,req.body)});}catch(error){next(error);}});
router.put('/provider-profiles/:userId', validate(z.object({params:z.object({userId:z.string().uuid()}),body:adminProviderBody})), async(req,res,next)=>{try{res.json({status:'success',data:await saveAdminProviderProfile(req.user!.id,req.params.userId,req.body)});}catch(error){next(error);}});

router.get('/bookings', AdminController.listBookings);
// Every field of one booking, whichever table it lives in.
router.get('/bookings/:id/detail', AdminController.getBookingDetail);
// Which nurses a nursing booking reached (proximity dispatch visibility)
router.get('/bookings/:id/nurse-reach', AdminController.getBookingNurseReach);
router.patch('/bookings/:id', AdminController.updateBooking);
router.get('/users', AdminController.listUsers);
// A patient account's EMR, consultation summaries, lab/nursing reports and prescriptions.
router.get('/users/:id/health-records', AdminController.getPatientHealthRecords);
router.patch('/users/:id/fcm-token', AdminController.updateFcmToken);
// One patient: all subscriptions (any status), and edits to name, email and picture.
const userIdParam = z.object({ id: z.string().uuid() });
router.get('/users/:id/subscriptions', validate(z.object({ params: userIdParam })), async (req, res, next) => {
  try { res.json({ status: 'success', data: await listPatientSubscriptions(req.params.id) }); } catch (error) { next(error); }
});
router.patch('/users/:id/profile', validate(z.object({ params: userIdParam, body: adminPatientProfileBody })), async (req, res, next) => {
  try { res.json({ status: 'success', message: 'Patient profile updated', data: { user: await updatePatientBasics(req.params.id, req.body) } }); } catch (error) { next(error); }
});
router.post('/users/:id/avatar', validate(z.object({ params: userIdParam })), upload.single('file'), async (req, res, next) => {
  try { res.json({ status: 'success', message: 'Profile picture updated', data: { key: await setPatientAvatar(req.params.id, req.file) } }); } catch (error) { next(error); }
});
router.delete('/users/:id/avatar', validate(z.object({ params: userIdParam })), async (req, res, next) => {
  try { await removePatientAvatar(req.params.id); res.json({ status: 'success', message: 'Profile picture removed' }); } catch (error) { next(error); }
});
router.delete('/users/:id', AdminController.deleteUser);
router.delete('/staff-document/:docId', AdminController.deleteStaffDocument);
// Permanent provider deletion — super admin (Role.ADMIN) only. No API rule
// matches /admin/provider-accounts, so team members are refused by the access
// layer too (see ADMIN_ONLY_PATTERNS); the role check here is belt and braces.
const superAdminOnly = (req: import('express').Request, _res: import('express').Response, next: import('express').NextFunction) =>
  next(req.user?.role === Role.ADMIN ? undefined : new ForbiddenError('Only a super admin can permanently delete a provider.'));
router.get('/provider-accounts/:userId/deletion-check', superAdminOnly,
  validate(z.object({ params: z.object({ userId: z.string().uuid() }) })),
  async (req, res, next) => { try { res.json({ status: 'success', data: await checkProviderDeletion(req.params.userId) }); } catch (error) { next(error); } });
router.delete('/provider-accounts/:userId', superAdminOnly,
  validate(z.object({ params: z.object({ userId: z.string().uuid() }), body: z.object({ confirmPhone: z.string().trim().min(1).max(40) }) })),
  async (req, res, next) => { try { res.json({ status: 'success', message: 'Provider account permanently deleted. The mobile number can register again.', data: await deleteProviderPermanently(req.params.userId, req.user!.id, req.body.confirmPhone) }); } catch (error) { next(error); } });
router.post('/users/:id/verify', AdminController.setUserStatus);
router.post('/staff/:id/verify', AdminController.verifyStaff);
router.post('/vendors/:id/verify', AdminController.verifyVendor);
router.post('/staff', AdminController.addStaff);
router.patch('/staff/:id/metadata', AdminController.updateDoctorMetadata);
router.post('/speciality', AdminController.createSpeciality);
router.post('/symptom', AdminController.createSymptom);
router.patch('/speciality/:id', AdminController.updateSpeciality);
router.delete('/speciality/:id', AdminController.deleteSpeciality);
router.patch('/symptom/:id', AdminController.updateSymptom);
router.delete('/symptom/:id', AdminController.deleteSymptom);
router.post('/config/upi-qr', AdminController.updateUpiQr);

// Long-stay discounts: extra money off once a booking runs long enough.

// Support tickets / complaints raised by users.
router.get('/tickets', validate(listAllTicketsSchema), TicketsController.listAll);
router.get('/tickets/:id', validate(ticketIdParamSchema), TicketsController.getById);
router.patch('/tickets/:id', validate(updateTicketSchema), TicketsController.update);

router.get('/nursing-services', AdminController.listNursingServicesAdmin);
router.get('/nursing-services/:id', AdminController.getNursingServiceAdmin);
router.post('/nursing-services', AdminController.createNursingService);
router.patch('/nursing-services/:id', announceServiceChange, AdminController.updateNursingService);
router.delete('/nursing-services/:id', announceServiceChange, AdminController.deleteNursingService);
router.get('/wallet/stats', AdminController.getWalletStats);
router.get('/wallet/transactions', AdminController.listWalletTransactions);
router.post('/wallet/transactions/:id/process', AdminController.processPayout);

// ── Patient wallets ──────────────────────────────────────────────────────────
// Distinct from /wallet/* above, which is the provider and vendor payout
// ledger. These are customer balances: rewards, refunds and what was spent.
router.get('/patient-wallets/stats', PatientWalletAdminController.getStats);
router.get(
  '/patient-wallets/overview',
  validate(adminOverviewSchema),
  PatientWalletAdminController.overview
);
router.get(
  '/patient-wallets/export',
  validate(adminExportSchema),
  PatientWalletAdminController.exportCsv
);
router.post(
  '/patient-wallets/bulk-credit',
  validate(adminBulkCreditSchema),
  PatientWalletAdminController.bulkCredit
);
router.get(
  '/patient-wallets/transactions',
  validate(adminListTransactionsSchema),
  PatientWalletAdminController.listTransactions
);
router.post(
  '/patient-wallets/transactions/:id/settle',
  validate(adminSettleWithdrawalSchema),
  PatientWalletAdminController.settleWithdrawal
);
router.post(
  '/patient-wallets/transactions/:id/reverse',
  validate(adminReverseSchema),
  PatientWalletAdminController.reverse
);
router.post(
  '/patient-wallets/transactions/:id/approve',
  validate(adminTransactionParamSchema),
  PatientWalletAdminController.approvePending
);
router.get(
  '/patient-wallets',
  validate(adminListWalletsSchema),
  PatientWalletAdminController.listWallets
);
router.get(
  '/patient-wallets/:userId/analytics',
  validate(adminWalletParamSchema),
  PatientWalletAdminController.userAnalytics
);
router.get(
  '/patient-wallets/:userId',
  validate(adminWalletParamSchema),
  PatientWalletAdminController.getWallet
);
router.post(
  '/patient-wallets/:userId/credit',
  validate(adminCreditSchema),
  PatientWalletAdminController.credit
);
router.post(
  '/patient-wallets/:userId/debit',
  validate(adminDebitSchema),
  PatientWalletAdminController.debit
);

router.get('/locations', AdminController.listLocations);
// CSV export (honours ?search=&status=) and import (dryRun preview, then apply).
// Registered before '/locations/:id' so 'export'/'import' are never read as ids.
router.get('/locations/export', validate(exportLocationsSchema), LocationsController.exportLocations);
router.post('/locations/import', validate(importLocationsSchema), LocationsController.importLocations);
router.post('/locations', AdminController.createLocation);
router.patch('/locations/:id', AdminController.updateLocation);
router.delete('/locations/:id', AdminController.deleteLocation);
// Which services are offered in a location. Creating these links is what makes
// a location actually bookable — see AdminController.getLocationServices.
router.get('/locations/:id/services', AdminController.getLocationServices);
router.put('/locations/:id/services', AdminController.setLocationServices);

export default router;

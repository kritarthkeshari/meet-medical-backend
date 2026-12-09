import { Router } from 'express';
import { Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { SubscriptionsController as C } from './subscriptions.controller';
import * as S from './subscriptions.schema';
import { careRouter } from './subscriptions.care.routes';

/**
 * Care subscriptions, mounted at /api/v1/subscriptions.
 *
 *   /admin/*     back office. restrictTo(ADMIN) lets a TEAM_MEMBER through only
 *                as far as their role's "subscriptions" grant allows (see
 *                access-control/modules.ts): GET needs READ, other methods
 *                WRITE, and DELETE also the role's delete grant + daily cap.
 *   /provider/*  the care team (STAFF), limited to subscriptions they are on.
 *   the rest     the patient's own plans; the catalogue is public.
 */
const router = Router();

// ── Admin ────────────────────────────────────────────────────────────────────
const admin = Router();
admin.use(authenticate, restrictTo(Role.ADMIN));
admin.get('/overview', C.adminOverview);

admin.get('/plans', C.adminPlans);
admin.post('/plans', validate(S.planSchema), C.adminCreatePlan);
admin.put('/plans/:id', validate(S.planUpdateSchema), C.adminUpdatePlan);
admin.patch('/plans/:id/status', validate(S.planStatusSchema), C.adminPlanStatus);
admin.post('/plans/:id/duplicate', validate(S.idParamSchema), C.adminDuplicatePlan);
admin.delete('/plans/:id', validate(S.idParamSchema), C.adminDeletePlan);

admin.get('/offers', C.adminOffers);
admin.post('/offers', validate(S.offerSchema), C.adminCreateOffer);
admin.put('/offers/:id', validate(S.offerUpdateSchema), C.adminUpdateOffer);
admin.patch('/offers/:id/status', validate(S.offerStatusSchema), C.adminOfferStatus);
admin.delete('/offers/:id', validate(S.idParamSchema), C.adminDeleteOffer);

admin.post('/quote', validate(S.adminQuoteSchema), C.adminQuote);
admin.get('/lookup/patients', C.adminPatients);
admin.get('/lookup/staff', C.adminStaff);

admin.get('/visits', C.adminVisits);
admin.get('/visits/:visitId/candidates', validate(S.adminVisitCandidatesSchema), C.adminVisitCandidates);
admin.patch('/visits/:visitId/location', validate(S.adminVisitLocationSchema), C.adminVisitLocation);
admin.patch('/visits/:visitId', validate(S.adminVisitUpdateSchema), C.adminUpdateVisit);
admin.post('/visits/:visitId/cancel', validate(S.adminVisitReasonSchema), C.adminCancelVisit);
admin.post('/visits/:visitId/complete-override', validate(S.adminVisitReasonSchema), C.adminOverride);
admin.post('/visits/:visitId/missed', validate(S.adminVisitReasonSchema), C.adminMissed);
admin.post('/visits/:visitId/coordination', validate(S.coordinationSchema), C.adminCoordinate);

admin.get('/subscriptions', C.adminList);
admin.post('/subscriptions', validate(S.assignSchema), C.adminAssign);
admin.get('/subscriptions/:id', validate(S.idParamSchema), C.adminDetail);
admin.patch('/subscriptions/:id', validate(S.adminUpdateSchema), C.adminUpdate);
admin.post('/subscriptions/:id/record-payment', validate(S.recordPaymentSchema), C.adminRecordPayment);
admin.post('/subscriptions/:id/cancel', validate(S.adminCancelSchema), C.adminCancel);
admin.post('/subscriptions/:id/members', validate(S.addMemberSchema), C.adminAddMember);
admin.patch('/subscriptions/:id/members/:memberId', validate(S.updateMemberSchema), C.adminUpdateMember);
admin.post('/subscriptions/:id/contacts', validate(S.addContactSchema), C.adminAddContact);
admin.delete('/subscriptions/:id/contacts/:contactId', validate(S.removeContactSchema), C.adminRemoveContact);
admin.post('/subscriptions/:id/providers', validate(S.assignProviderSchema), C.adminAssignProvider);
admin.delete('/subscriptions/:id/providers/:assignmentId', validate(S.removeProviderSchema), C.adminRemoveProvider);
admin.patch('/subscriptions/:id/entitlements/:entitlementId', validate(S.adjustEntitlementSchema), C.adminAdjust);
admin.post('/subscriptions/:id/visits', validate(S.adminScheduleSchema), C.adminSchedule);
admin.post('/subscriptions/:id/reports', validate(S.adminReportSchema), C.adminAddReport);
admin.delete('/subscriptions/:id/reports/:reportId', validate(S.deleteReportSchema), C.adminDeleteReport);
// Each member's care program: routine, medicines, home vitals.
admin.use('/subscriptions', careRouter('ADMIN'));
router.use('/admin', admin);

// ── Provider ─────────────────────────────────────────────────────────────────
const provider = Router();
provider.use(authenticate, restrictTo(Role.STAFF));
provider.get('/summary', C.providerSummary);
provider.get('/subscriptions', C.providerList);
provider.get('/subscriptions/:id', validate(S.idParamSchema), C.providerDetail);
provider.post('/subscriptions/:id/visits', validate(S.providerScheduleSchema), C.providerSchedule);
provider.post('/subscriptions/:id/log-usage', validate(S.providerLogSchema), C.providerLog);
provider.post('/subscriptions/:id/reports', validate(S.providerReportSchema), C.providerReport);
provider.get('/visits', C.providerVisits);
provider.get('/visits/:visitId', validate(S.visitIdSchema), C.providerVisitDetail);
provider.post('/visits/:visitId/coordination', validate(S.coordinationSchema), C.providerCoordinate);
provider.post('/subscriptions/:id/chat', validate(S.idParamSchema), C.providerChat);
provider.post('/visits/:visitId/on-the-way', validate(S.visitIdSchema), C.providerOnTheWay);
provider.post('/visits/:visitId/arrived', validate(S.visitIdSchema), C.providerArrived);
provider.post('/visits/:visitId/start', validate(S.startVisitSchema), C.providerStart);
provider.post('/visits/:visitId/complete', validate(S.completeVisitSchema), C.providerComplete);
provider.use('/subscriptions', careRouter('PROVIDER'));
router.use('/provider', provider);

// ── Patient ──────────────────────────────────────────────────────────────────
router.get('/plans', C.plans);
router.get('/plans/:id', validate(S.idParamSchema), C.plan);

const patient = Router();
patient.use(authenticate, restrictTo(Role.PATIENT));
patient.post('/quote', validate(S.quoteSchema), C.quote);
patient.post('/checkout', validate(S.checkoutSchema), C.checkout);
patient.get('/my', C.mine);
patient.get('/my/:id', validate(S.subIdSchema), C.detail);
patient.post('/my/:id/pay', validate(S.subIdSchema), C.pay);
patient.post('/my/:id/pay-wallet', validate(S.payWalletSchema), C.payWallet);
patient.post('/my/:id/verify-payment', validate(S.verifySchema), C.verify);
patient.get('/my/:id/reports', validate(S.subIdSchema), C.reports);
patient.post('/my/:id/visits', validate(S.visitRequestSchema), C.requestVisit);
patient.post('/my/:id/visits/:visitId/cancel', validate(S.subVisitSchema), C.cancelVisit);
patient.post('/my/:id/visits/:visitId/regenerate-otp', validate(S.subVisitSchema), C.regenerateOtp);
patient.get('/my/:id/visits/:visitId', validate(S.patientVisitSchema), C.visitDetail);
patient.get('/my/:id/members/:memberId/dashboard', validate(S.memberDashboardSchema), C.memberDashboard);
patient.post('/my/:id/team/:assignmentId/contact', validate(S.careContactSchema), C.careContact);
patient.post('/my/:id/reports/:reportId/share', validate(S.shareReportSchema), C.shareReport);
patient.get('/shared-reports', C.sharedWithMe);
patient.post('/shared-reports/:shareId/viewed', validate(S.shareIdSchema), C.sharedViewed);
patient.post('/my/:id/members', validate(S.addMemberSchema), C.addMember);
patient.patch('/my/:id/members/:memberId', validate(S.updateMemberSchema), C.updateMember);
patient.post('/my/:id/contacts', validate(S.addContactSchema), C.addContact);
patient.patch('/my/:id/contacts/:contactId', validate(S.updateContactSchema), C.updateContact);
patient.delete('/my/:id/contacts/:contactId', validate(S.removeContactSchema), C.removeContact);
patient.patch('/my/:id/auto-renew', validate(S.autoRenewSchema), C.autoRenew);
patient.post('/my/:id/cancel', validate(S.cancelSchema), C.cancel);
patient.post('/my/:id/renew', validate(S.renewSchema), C.renew);
patient.use('/my', careRouter('PATIENT'));
router.use('/', patient);

export default router;

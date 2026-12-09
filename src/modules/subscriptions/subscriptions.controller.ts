import { NextFunction, Request, Response } from 'express';
import { logAudit } from '../../utils/logger';
import { SubscriptionsService } from './subscriptions.service';
import { SubscriptionsAdminService } from './subscriptions.admin.service';
import { SubscriptionsProviderService } from './subscriptions.provider.service';

type Handler = (req: Request) => Promise<unknown>;

/** Wraps a service call in the standard `{ status, data }` envelope. */
const h =
  (fn: Handler, opts: { status?: number; message?: string; audit?: (req: Request) => string } = {}) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await fn(req);
      if (opts.audit) logAudit('SUBSCRIPTION', req.user?.id ?? null, opts.audit(req), req.ip);
      res.status(opts.status ?? 200).json({ status: 'success', ...(opts.message ? { message: opts.message } : {}), data });
    } catch (error) {
      next(error);
    }
  };

const uid = (req: Request) => req.user!.id;
const P = SubscriptionsService;
const A = SubscriptionsAdminService;
const V = SubscriptionsProviderService;

export const SubscriptionsController = {
  // Patient
  plans: h((req) => P.listPlans(req.query.category as string | undefined)),
  plan: h((req) => P.getPlan(req.params.id)),
  quote: h((req) => P.quote(uid(req), req.body)),
  checkout: h((req) => P.checkout(uid(req), req.body), { status: 201 }),
  pay: h((req) => P.startPayment(uid(req), req.params.id)),
  payWallet: h((req) => P.payWithWallet(uid(req), req.params.id)),
  verify: h((req) => P.verifyPayment(uid(req), req.params.id, req.body), { message: 'Payment confirmed. Your plan is active.' }),
  mine: h((req) => P.listMine(uid(req))),
  detail: h((req) => P.detail(uid(req), req.params.id)),
  reports: h((req) => P.reports(uid(req), req.params.id, req.query.memberId as string | undefined)),
  requestVisit: h((req) => P.requestVisit(uid(req), req.params.id, req.body), { status: 201 }),
  cancelVisit: h((req) => P.cancelMyVisit(uid(req), req.params.id, req.params.visitId, req.body?.reason)),
  regenerateOtp: h((req) => P.regenerateOtp(uid(req), req.params.id, req.params.visitId)),
  visitDetail: h((req) => P.visitDetail(uid(req), req.params.id, req.params.visitId)),
  memberDashboard: h((req) => P.memberDashboard(uid(req), req.params.id, req.params.memberId)),
  careContact: h((req) => P.careTeamContact(uid(req), req.params.id, req.params.assignmentId)),
  shareReport: h((req) => P.shareReport(uid(req), req.params.id, req.params.reportId, req.body)),
  sharedWithMe: h((req) => P.sharedWithMe(uid(req))),
  sharedViewed: h((req) => P.markSharedViewed(uid(req), req.params.shareId)),
  addMember: h((req) => P.addMember(uid(req), req.params.id, req.body), { status: 201 }),
  updateMember: h((req) => P.updateMember(uid(req), req.params.id, req.params.memberId, req.body)),
  addContact: h((req) => P.addContact(uid(req), req.params.id, req.body), { status: 201 }),
  updateContact: h((req) => P.updateContact(uid(req), req.params.id, req.params.contactId, req.body)),
  removeContact: h((req) => P.removeContact(uid(req), req.params.id, req.params.contactId)),
  autoRenew: h((req) => P.setAutoRenew(uid(req), req.params.id, req.body.autoRenew)),
  cancel: h((req) => P.cancel(uid(req), req.params.id, req.body?.reason), { audit: (req) => `Patient cancelled subscription ${req.params.id}` }),
  renew: h((req) => P.renew(uid(req), req.params.id, req.body), { status: 201 }),

  // Provider
  providerSummary: h((req) => V.summary(uid(req))),
  providerList: h((req) => V.listAssigned(uid(req), { status: req.query.status as string, q: req.query.q as string })),
  providerDetail: h((req) => V.detail(uid(req), req.params.id)),
  providerVisits: h((req) => V.listVisits(uid(req), { status: req.query.status as string, scope: req.query.scope as string })),
  providerSchedule: h((req) => V.scheduleVisit(uid(req), req.params.id, req.body), { status: 201 }),
  providerLog: h((req) => V.logUsage(uid(req), req.params.id, req.body), { status: 201 }),
  providerStart: h((req) => V.startVisit(uid(req), req.params.visitId), { message: 'Visit started.' }),
  providerOnTheWay: h((req) => V.onTheWay(uid(req), req.params.visitId), { message: 'Marked on the way.' }),
  providerArrived: h((req) => V.arrived(uid(req), req.params.visitId), { message: 'Marked arrived.' }),
  providerVisitDetail: h((req) => V.visitDetail(uid(req), req.params.visitId)),
  providerCoordinate: h((req) => V.coordinate(uid(req), req.params.visitId, req.body), { message: 'Hospital appointment updated.' }),
  providerChat: h((req) => V.chatRoom(uid(req), req.params.id)),
  providerComplete: h((req) => V.completeVisit(uid(req), req.params.visitId, req.body), { message: 'Visit completed.' }),
  providerReport: h((req) => V.shareReport(uid(req), req.params.id, req.body), { status: 201, message: 'Report shared with the family.' }),

  // Admin
  adminOverview: h(() => A.overview()),
  adminPlans: h(() => A.listPlans()),
  adminCreatePlan: h((req) => A.createPlan(req.body), { status: 201, audit: (req) => `Created plan ${req.body.code}` }),
  adminUpdatePlan: h((req) => A.updatePlan(req.params.id, req.body), { audit: (req) => `Updated plan ${req.params.id}` }),
  adminPlanStatus: h((req) => A.setPlanStatus(req.params.id, req.body), { audit: (req) => `Changed plan status ${req.params.id}` }),
  adminDuplicatePlan: h((req) => A.duplicatePlan(req.params.id), { status: 201 }),
  adminDeletePlan: h((req) => A.deletePlan(req.params.id), { audit: (req) => `Deleted plan ${req.params.id}` }),
  adminOffers: h(() => A.listOffers()),
  adminCreateOffer: h((req) => A.createOffer(req.body), { status: 201, audit: (req) => `Created offer ${req.body.title}` }),
  adminUpdateOffer: h((req) => A.updateOffer(req.params.id, req.body), { audit: (req) => `Updated offer ${req.params.id}` }),
  adminOfferStatus: h((req) => A.setOfferStatus(req.params.id, req.body.isActive)),
  adminDeleteOffer: h((req) => A.deleteOffer(req.params.id), { audit: (req) => `Deleted offer ${req.params.id}` }),
  adminQuote: h((req) => A.quote(req.body)),
  adminPatients: h((req) => A.searchPatients(req.query.q as string)),
  adminStaff: h((req) => A.searchStaff({ q: req.query.q as string, role: req.query.role as never })),
  adminList: h((req) => A.list(req.query as never)),
  adminDetail: h((req) => A.detail(req.params.id)),
  adminAssign: h((req) => A.assign(uid(req), req.body), { status: 201, audit: (req) => `Assigned plan ${req.body.planId} to patient ${req.body.patientId}` }),
  adminUpdate: h((req) => A.update(uid(req), req.params.id, req.body), { audit: (req) => `Updated subscription ${req.params.id}` }),
  adminRecordPayment: h((req) => A.recordPayment(uid(req), req.params.id, req.body), { audit: (req) => `Recorded ${req.body.mode} for subscription ${req.params.id}` }),
  adminCancel: h((req) => A.cancel(uid(req), req.params.id, req.body.reason), { audit: (req) => `Cancelled subscription ${req.params.id}` }),
  adminAddMember: h((req) => A.addMember(uid(req), req.params.id, req.body)),
  adminUpdateMember: h((req) => A.updateMember(uid(req), req.params.id, req.params.memberId, req.body)),
  adminAddContact: h((req) => A.addContact(req.params.id, req.body)),
  adminRemoveContact: h((req) => A.removeContact(req.params.id, req.params.contactId)),
  adminAssignProvider: h((req) => A.assignProvider(uid(req), req.params.id, req.body), { audit: (req) => `Assigned staff ${req.body.staffId} to subscription ${req.params.id}` }),
  adminRemoveProvider: h((req) => A.removeProvider(uid(req), req.params.id, req.params.assignmentId)),
  adminAdjust: h((req) => A.adjustEntitlement(uid(req), req.params.id, req.params.entitlementId, req.body), { audit: (req) => `Adjusted benefit ${req.params.entitlementId}` }),
  adminVisits: h((req) => A.listVisits(req.query as never)),
  adminVisitCandidates: h((req) => A.visitCandidates(req.params.visitId, typeof req.query.q === 'string' ? req.query.q : undefined)),
  adminVisitLocation: h((req) => A.setVisitLocation(uid(req), req.params.visitId, req.body), { audit: (req) => `Updated address for visit ${req.params.visitId}` }),
  adminSchedule: h((req) => A.scheduleVisit(uid(req), req.params.id, req.body), { status: 201 }),
  adminUpdateVisit: h((req) => A.updateVisit(uid(req), req.params.visitId, req.body)),
  adminCancelVisit: h((req) => A.cancelVisit(uid(req), req.params.visitId, req.body.reason)),
  adminOverride: h((req) => A.overrideComplete(uid(req), req.params.visitId, req.body), { audit: (req) => `Completed visit ${req.params.visitId} without OTP: ${req.body.reason}` }),
  adminMissed: h((req) => A.markMissed(uid(req), req.params.visitId, req.body.reason)),
  adminCoordinate: h((req) => A.coordinate(uid(req), req.params.visitId, req.body), { audit: (req) => `Hospital coordination ${req.body.stage} on visit ${req.params.visitId}` }),
  adminAddReport: h((req) => A.addReport(uid(req), req.params.id, req.body), { status: 201 }),
  adminDeleteReport: h((req) => A.deleteReport(uid(req), req.params.id, req.params.reportId), { audit: (req) => `Deleted report ${req.params.reportId}` }),
};

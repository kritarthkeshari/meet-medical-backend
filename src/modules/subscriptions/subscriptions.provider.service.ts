import { Prisma, SubscriptionBenefitType, SubscriptionReportType, SubscriptionVisitStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { MAX_OTP_ATTEMPTS, START_WINDOW_MS, otpMatches, snapshotBenefits, visitRef } from './subscriptions.core';
import {
  coordinateVisit,
  isCoordinated,
  visitTimeline,
  bookVisit,
  consumeReservation,
  detailInclude,
  ensureEntitlements,
  logEvent,
  notifyPatient,
  reportInclude,
  serializeEntitlements,
  serializeReport,
  serializeSubscription,
  serializeVisit,
  visitInclude,
} from './subscriptions.engine';

/**
 * The provider's side: the subscriptions an admin assigned them to, what is
 * left on each, their visits, and the two OTP checks that prove a visit took
 * place. A provider only ever sees subscriptions they are actively assigned to.
 */
export class SubscriptionsProviderService {
  static async staffIdFor(userId: string) {
    const s = await prisma.staffProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!s) throw new ForbiddenError('Only providers can open care plans.');
    return s.id;
  }

  private static async assertAssigned(staffId: string, subscriptionId: string) {
    const a = await prisma.subscriptionProviderAssignment.findFirst({ where: { staffId, subscriptionId, isActive: true } });
    if (!a) throw new NotFoundError('Subscription not found.');
    return a;
  }

  private static async myVisit(staffId: string, visitId: string) {
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit || visit.staffId !== staffId) throw new NotFoundError('Visit not found.');
    return visit;
  }

  /**
   * The visits a provider may see on a plan: their own, plus requests nobody
   * has picked up yet for a service their role delivers. Visits assigned to
   * another provider on the same plan stay private to that provider.
   */
  private static visibleVisits(staffId: string, role: string, planSnapshot: unknown): Prisma.SubscriptionVisitWhereInput {
    const types = [...new Set(snapshotBenefits(planSnapshot).filter((b) => b.providerRole === role).map((b) => b.type as SubscriptionBenefitType))];
    return { OR: [{ staffId }, ...(types.length ? [{ staffId: null, type: { in: types } }] : [])] };
  }

  /** Reports a provider may see: ones they wrote, or ones attached to their own visits. */
  private static visibleReports(staffId: string): Prisma.SubscriptionReportWhereInput {
    return { OR: [{ staffId }, { visit: { staffId } }] };
  }

  private static async assertVisitVisible(staffId: string, visit: { subscriptionId: string; staffId: string | null; type: SubscriptionBenefitType }) {
    const assignment = await this.assertAssigned(staffId, visit.subscriptionId);
    if (visit.staffId === staffId) return assignment;
    if (visit.staffId === null) {
      const sub = await prisma.patientSubscription.findUnique({ where: { id: visit.subscriptionId }, select: { planSnapshot: true } });
      if (snapshotBenefits(sub?.planSnapshot).some((b) => b.type === visit.type && b.providerRole === assignment.role)) return assignment;
    }
    throw new NotFoundError('Visit not found.');
  }

  static async summary(userId: string) {
    const staffId = await this.staffIdFor(userId);
    const now = new Date();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(startOfDay.getTime() + 86_400_000);
    const [assigned, today, upcoming, inProgress, completedMonth, reports] = await Promise.all([
      prisma.subscriptionProviderAssignment.count({ where: { staffId, isActive: true, subscription: { status: 'ACTIVE' } } }),
      prisma.subscriptionVisit.count({ where: { staffId, status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] }, scheduledAt: { gte: startOfDay, lt: endOfDay } } }),
      prisma.subscriptionVisit.count({ where: { staffId, status: 'SCHEDULED', scheduledAt: { gte: now } } }),
      prisma.subscriptionVisit.count({ where: { staffId, status: 'IN_PROGRESS' } }),
      prisma.subscriptionVisit.count({ where: { staffId, status: 'COMPLETED', completedAt: { gte: new Date(now.getFullYear(), now.getMonth(), 1) } } }),
      prisma.subscriptionReport.count({ where: { staffId } }),
    ]);
    return { assigned, today, upcoming, inProgress, completedThisMonth: completedMonth, reportsShared: reports };
  }

  static async listAssigned(userId: string, query: { status?: string; q?: string }) {
    const staffId = await this.staffIdFor(userId);
    const statuses = query.status === 'ALL' ? undefined : query.status ? [query.status] : ['ACTIVE', 'PAUSED'];
    const assignments = await prisma.subscriptionProviderAssignment.findMany({
      where: {
        staffId,
        isActive: true,
        subscription: {
          ...(statuses ? { status: { in: statuses as never } } : {}),
          ...(query.q
            ? {
                OR: [
                  { members: { some: { name: { contains: query.q, mode: 'insensitive' } } } },
                  { patient: { user: { name: { contains: query.q, mode: 'insensitive' } } } },
                ],
              }
            : {}),
        },
      },
      include: { subscription: { include: detailInclude } },
      orderBy: { assignedAt: 'desc' },
    });
    const out = [];
    for (const a of assignments) {
      const sub = a.subscription;
      const ent = sub.status === 'ACTIVE' ? await ensureEntitlements(prisma, sub.id) : { rows: [] };
      const usage = serializeEntitlements(ent.rows, sub.planSnapshot);
      const nextVisit = await prisma.subscriptionVisit.findFirst({
        where: { subscriptionId: sub.id, staffId, status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } },
        include: visitInclude,
        orderBy: { scheduledAt: 'asc' },
      });
      const reportsCount = await prisma.subscriptionReport.count({ where: { subscriptionId: sub.id, ...this.visibleReports(staffId) } });
      out.push({
        myRole: a.role,
        assignedAt: a.assignedAt,
        ...serializeSubscription(sub, 'PROVIDER'),
        // The provider's own work: what is left of the benefits their role delivers.
        myUsage: usage.filter((u) => u.providerRole === a.role),
        usage,
        nextVisit: nextVisit ? serializeVisit(nextVisit, 'PROVIDER') : null,
        reportsCount,
      });
    }
    return out;
  }

  static async detail(userId: string, subscriptionId: string) {
    const staffId = await this.staffIdFor(userId);
    const assignment = await this.assertAssigned(staffId, subscriptionId);
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: detailInclude });
    const ent = sub.status === 'ACTIVE' ? await ensureEntitlements(prisma, sub.id) : { period: null, rows: [] };
    const [visits, reports] = await Promise.all([
      prisma.subscriptionVisit.findMany({
        where: { subscriptionId, ...this.visibleVisits(staffId, assignment.role, sub.planSnapshot) },
        include: visitInclude,
        orderBy: { scheduledAt: 'desc' },
        take: 100,
      }),
      prisma.subscriptionReport.findMany({ where: { subscriptionId, ...this.visibleReports(staffId) }, include: reportInclude, orderBy: { createdAt: 'desc' }, take: 100 }),
    ]);
    return {
      myRole: assignment.role,
      subscription: serializeSubscription(sub, 'PROVIDER'),
      period: ent.period,
      usage: serializeEntitlements(ent.rows, sub.planSnapshot),
      visits: visits.map((v) => ({ ...serializeVisit(v, 'PROVIDER'), isMine: v.staffId === staffId })),
      reports: reports.map(serializeReport),
    };
  }

  static async listVisits(userId: string, query: { status?: string; scope?: string }) {
    const staffId = await this.staffIdFor(userId);
    const now = new Date();
    let where: Prisma.SubscriptionVisitWhereInput = { staffId };
    if (query.scope === 'today') {
      const start = new Date(now);
      start.setHours(0, 0, 0, 0);
      where = { ...where, scheduledAt: { gte: start, lt: new Date(start.getTime() + 86_400_000) }, status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED'] } };
    } else if (query.scope === 'upcoming') {
      where = { ...where, status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'] } };
    } else if (query.scope === 'history') {
      where = { ...where, status: { in: ['COMPLETED', 'CANCELLED', 'MISSED'] } };
    } else if (query.status) {
      where = { ...where, status: query.status as SubscriptionVisitStatus };
    }
    const rows = await prisma.subscriptionVisit.findMany({
      where,
      include: { ...visitInclude, subscription: { select: { subscriptionNumber: true, planSnapshot: true } } },
      orderBy: { scheduledAt: query.scope === 'history' ? 'desc' : 'asc' },
      take: 200,
    });
    return rows.map((v) => ({
      ...serializeVisit(v, 'PROVIDER'),
      planName: (v.subscription.planSnapshot as { name?: string })?.name ?? 'Care plan',
      subscriptionNumber: v.subscription.subscriptionNumber,
    }));
  }

  /** A provider on the care team may book a visit for the members (e.g. the care manager's follow-up). */
  static async scheduleVisit(
    userId: string,
    subscriptionId: string,
    input: { memberId: string; type: SubscriptionBenefitType; label?: string; scheduledAt: string; timeSlot?: string; notes?: string },
  ) {
    const staffId = await this.staffIdFor(userId);
    const assignment = await this.assertAssigned(staffId, subscriptionId);
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: subscriptionId }, select: { planSnapshot: true } });
    const benefit = snapshotBenefits(sub.planSnapshot).find((b) => b.type === input.type && (!input.label || b.label === input.label));
    // Their own kind of visit goes to them; anything else (a care manager booking
    // a doctor visit, say) goes to whoever on the team delivers it.
    const assignTo = benefit?.providerRole === assignment.role ? staffId : null;
    const visit = await bookVisit({
      subscriptionId,
      memberId: input.memberId,
      type: input.type,
      label: input.label,
      scheduledAt: new Date(input.scheduledAt),
      timeSlot: input.timeSlot,
      notes: input.notes,
      staffId: assignTo,
      requestedBy: 'PROVIDER',
      actorId: userId,
    });
    return serializeVisit(await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visit.id }, include: visitInclude }), 'PROVIDER');
  }

  /** Records a care-manager call or other non-visit benefit as used. No OTP: nobody is at the door. */
  static async logUsage(userId: string, subscriptionId: string, input: { memberId: string; type: SubscriptionBenefitType; label?: string; notes?: string }) {
    const staffId = await this.staffIdFor(userId);
    await this.assertAssigned(staffId, subscriptionId);
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: subscriptionId }, select: { planSnapshot: true } });
    const benefit = snapshotBenefits(sub.planSnapshot).find((b) => b.type === input.type && (!input.label || b.label === input.label));
    if (!benefit) throw new BadRequestError('This service is not included in the plan.');
    if (benefit.requiresVisit) throw new BadRequestError(`${benefit.label} is an in-person visit and needs the patient's OTP. Schedule it and start it with the OTP.`);
    const visit = await bookVisit({
      subscriptionId,
      memberId: input.memberId,
      type: input.type,
      label: benefit.label,
      scheduledAt: new Date(),
      staffId,
      requestedBy: 'PROVIDER',
      actorId: userId,
      completeNow: { providerNotes: input.notes ?? null },
    });
    return serializeVisit(await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visit.id }, include: visitInclude }), 'PROVIDER');
  }

  /** Checks an OTP, counting wrong tries; locks the visit after too many. */
  private static async checkOtp(visit: { id: string; otpAttempts: number }, expected: string, given: string) {
    if (visit.otpAttempts >= MAX_OTP_ATTEMPTS) {
      throw new BadRequestError('Too many wrong OTPs. Ask the patient to generate a new OTP in their app.');
    }
    if (!otpMatches(expected, given)) {
      const updated = await prisma.subscriptionVisit.update({ where: { id: visit.id }, data: { otpAttempts: { increment: 1 } } });
      const left = MAX_OTP_ATTEMPTS - updated.otpAttempts;
      throw new BadRequestError(left > 0 ? `Wrong OTP. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Too many wrong OTPs. Ask the patient to generate a new OTP in their app.');
    }
  }

  /** Starting needs no OTP: the patient's completion OTP is what proves the visit took place. */
  static async startVisit(userId: string, visitId: string) {
    const staffId = await this.staffIdFor(userId);
    const visit = await this.myVisit(staffId, visitId);
    if (isCoordinated(visit.type)) throw new BadRequestError('Hospital appointments are coordinated, not started. Update the coordination status instead.');
    if (!['SCHEDULED', 'ON_THE_WAY', 'ARRIVED'].includes(visit.status)) throw new BadRequestError(visit.status === 'IN_PROGRESS' ? 'This visit has already started.' : 'This visit cannot be started.');
    if (visit.scheduledAt.getTime() - Date.now() > START_WINDOW_MS) throw new BadRequestError('This visit can be started on its scheduled day.');
    const sub = await prisma.patientSubscription.findUnique({ where: { id: visit.subscriptionId }, select: { status: true, patientId: true } });
    if (sub?.status !== 'ACTIVE') throw new BadRequestError('The plan is not active.');
    const claimed = await prisma.subscriptionVisit.updateMany({
      where: { id: visit.id, status: { in: ['SCHEDULED', 'ON_THE_WAY', 'ARRIVED'] } },
      data: { status: 'IN_PROGRESS', startedAt: new Date(), arrivedAt: visit.arrivedAt ?? new Date(), otpAttempts: 0 },
    });
    if (claimed.count !== 1) throw new BadRequestError('This visit has already started.');
    await logEvent(prisma, visit.subscriptionId, { type: 'VISIT_STARTED', title: `${visit.label} started`, description: 'The provider has arrived and started the visit.', actorRole: 'PROVIDER', actorId: userId, meta: { visitId } });
    void notifyPatient(sub.patientId, `${visit.label} started`, 'Your provider has arrived. Share the completion OTP when the visit is done.', {
      type: 'SUBSCRIPTION_VISIT', subscriptionId: visit.subscriptionId, visitId,
    });
    return serializeVisit(await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visitId }, include: visitInclude }), 'PROVIDER');
  }

  static async completeVisit(
    userId: string,
    visitId: string,
    input: { otp: string; notes?: string; vitals?: Record<string, unknown>; report?: ReportInput },
  ) {
    const staffId = await this.staffIdFor(userId);
    const visit = await this.myVisit(staffId, visitId);
    if (visit.status !== 'IN_PROGRESS') throw new BadRequestError('Start the visit first.');
    await this.checkOtp(visit, visit.completionOtp, input.otp);
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: visit.subscriptionId }, select: { patientId: true } });
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.subscriptionVisit.updateMany({
        where: { id: visit.id, status: 'IN_PROGRESS' },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          otpAttempts: 0,
          providerNotes: input.notes ?? null,
          vitals: (input.vitals ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
      if (claimed.count !== 1) throw new BadRequestError('This visit is already completed.');
      await consumeReservation(tx, visit.entitlementId);
      await logEvent(tx, visit.subscriptionId, {
        type: 'VISIT_COMPLETED',
        title: `${visit.label} completed`,
        description: input.notes ?? 'Completion OTP verified.',
        actorRole: 'PROVIDER',
        actorId: userId,
        meta: { visitId },
      });
    });
    if (input.report?.title) {
      await this.shareReport(userId, visit.subscriptionId, { ...input.report, memberId: visit.memberId, visitId: visit.id, vitals: input.report.vitals ?? input.vitals });
    }
    void notifyPatient(sub.patientId, `${visit.label} completed`, `${visitRef(visit.visitNumber)} is complete. Reports from the visit appear under Care Plans → Reports.`, {
      type: 'SUBSCRIPTION_VISIT', subscriptionId: visit.subscriptionId, visitId,
    });
    return serializeVisit(await prisma.subscriptionVisit.findUniqueOrThrow({ where: { id: visitId }, include: visitInclude }), 'PROVIDER');
  }

  /**
   * The provider sets off: the patient is told and can follow them live (the
   * provider's location updates are routed to this visit — see tracking).
   */
  static async onTheWay(userId: string, visitId: string) {
    return this.travel(userId, visitId, 'ON_THE_WAY');
  }

  static async arrived(userId: string, visitId: string) {
    return this.travel(userId, visitId, 'ARRIVED');
  }

  private static async travel(userId: string, visitId: string, to: 'ON_THE_WAY' | 'ARRIVED') {
    const staffId = await this.staffIdFor(userId);
    const visit = await this.myVisit(staffId, visitId);
    if (isCoordinated(visit.type)) throw new BadRequestError('Hospital appointments do not need a home visit.');
    const from = to === 'ON_THE_WAY' ? ['SCHEDULED'] : ['SCHEDULED', 'ON_THE_WAY'];
    if (!from.includes(visit.status)) throw new BadRequestError(to === 'ON_THE_WAY' ? 'This visit is not waiting to start.' : 'Mark yourself on the way first.');
    if (to === 'ON_THE_WAY' && visit.scheduledAt.getTime() - Date.now() > START_WINDOW_MS) throw new BadRequestError('You can set off on the scheduled day.');
    const sub = await prisma.patientSubscription.findUnique({ where: { id: visit.subscriptionId }, select: { status: true, patientId: true } });
    if (sub?.status !== 'ACTIVE') throw new BadRequestError('The plan is not active.');
    const claimed = await prisma.subscriptionVisit.updateMany({
      where: { id: visit.id, status: { in: from as never } },
      data: to === 'ON_THE_WAY' ? { status: 'ON_THE_WAY', onTheWayAt: new Date() } : { status: 'ARRIVED', arrivedAt: new Date(), onTheWayAt: visit.onTheWayAt ?? new Date() },
    });
    if (claimed.count !== 1) throw new BadRequestError('This visit was updated meanwhile. Refresh and try again.');
    const name = (await prisma.staffProfile.findUnique({ where: { id: staffId }, select: { user: { select: { name: true } } } }))?.user.name ?? 'Your provider';
    await logEvent(prisma, visit.subscriptionId, {
      type: to === 'ON_THE_WAY' ? 'VISIT_ON_THE_WAY' : 'VISIT_ARRIVED',
      title: to === 'ON_THE_WAY' ? `${name} is on the way` : `${name} has arrived`,
      description: visit.label,
      actorRole: 'PROVIDER',
      actorId: userId,
      meta: { visitId },
    });
    void notifyPatient(
      sub.patientId,
      to === 'ON_THE_WAY' ? `${name} is on the way` : `${name} has arrived`,
      to === 'ON_THE_WAY' ? `For your ${visit.label.toLowerCase()}. Track them live in Care Plans.` : 'Please open the door. Share the completion OTP only when the visit is done.',
      { type: 'SUBSCRIPTION_VISIT', subscriptionId: visit.subscriptionId, visitId },
    );
    return this.visitDetail(userId, visitId);
  }

  /** One visit in full, with its timeline, for the visit-detail screen. */
  static async visitDetail(userId: string, visitId: string) {
    const staffId = await this.staffIdFor(userId);
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId }, include: visitInclude });
    if (!visit) throw new NotFoundError('Visit not found.');
    const assignment = await this.assertVisitVisible(staffId, visit);
    const [member, sub] = await Promise.all([
      prisma.subscriptionMember.findUniqueOrThrow({ where: { id: visit.memberId } }),
      prisma.patientSubscription.findUniqueOrThrow({
        where: { id: visit.subscriptionId },
        select: { id: true, subscriptionNumber: true, planSnapshot: true, patient: { select: { user: { select: { id: true, name: true } } } }, contacts: { where: { isEmergency: true }, select: { name: true, relation: true, phone: true } } },
      }),
    ]);
    return {
      ...(await visitTimeline(visit, 'PROVIDER')),
      isMine: visit.staffId === staffId,
      myRole: assignment.role,
      // The full health profile of the person being visited.
      member: {
        id: member.id, name: member.name, relation: member.relation, gender: member.gender, age: member.age, address: member.address,
        lat: member.lat, lng: member.lng, bloodGroup: member.bloodGroup, conditions: member.conditions, medications: member.medications,
        allergies: member.allergies, notes: member.notes,
      },
      subscription: {
        id: sub.id,
        reference: `SUB-${sub.subscriptionNumber}`,
        planName: (sub.planSnapshot as { name?: string } | null)?.name ?? 'Care plan',
        account: { userId: sub.patient.user.id, name: sub.patient.user.name },
        emergencyContacts: sub.contacts,
      },
    };
  }

  /** The care manager moves a hospital appointment through its stages. */
  static async coordinate(userId: string, visitId: string, input: CoordinationInput) {
    const staffId = await this.staffIdFor(userId);
    const visit = await prisma.subscriptionVisit.findUnique({ where: { id: visitId } });
    if (!visit) throw new NotFoundError('Visit not found.');
    await this.assertVisitVisible(staffId, visit);
    await coordinateVisit(visitId, input, { role: 'PROVIDER', id: userId, staffId });
    return this.visitDetail(userId, visitId);
  }

  /** The chat room with this subscription's patient, opened on first use. */
  static async chatRoom(userId: string, subscriptionId: string) {
    const staffId = await this.staffIdFor(userId);
    const a = await this.assertAssigned(staffId, subscriptionId);
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: subscriptionId }, select: { patientId: true } });
    const room = await prisma.chatRoom.upsert({
      where: { patientId_staffProfileId: { patientId: sub.patientId, staffProfileId: staffId } },
      create: { patientId: sub.patientId, staffProfileId: staffId },
      update: {},
    });
    return { roomId: room.id, callRoomId: a.id };
  }

  static async shareReport(userId: string, subscriptionId: string, input: ReportInput & { memberId: string; visitId?: string | null }) {
    const staffId = await this.staffIdFor(userId);
    await this.assertAssigned(staffId, subscriptionId);
    const member = await prisma.subscriptionMember.findFirst({ where: { id: input.memberId, subscriptionId } });
    if (!member) throw new BadRequestError('This person is not covered by the plan.');
    if (input.visitId) {
      const v = await prisma.subscriptionVisit.findFirst({ where: { id: input.visitId, subscriptionId } });
      if (!v || v.staffId !== staffId) throw new BadRequestError('You can attach a report only to your own visit.');
      if (v.status !== 'COMPLETED' && v.status !== 'IN_PROGRESS') throw new BadRequestError('Reports can be shared once the visit has started.');
    }
    if (!input.summary && !input.fileUrl) throw new BadRequestError('Add a summary or attach a file.');
    const report = await prisma.subscriptionReport.create({
      data: {
        subscriptionId,
        memberId: member.id,
        visitId: input.visitId ?? null,
        staffId,
        uploadedByUserId: userId,
        uploadedByRole: 'PROVIDER',
        type: input.type ?? 'VISIT_REPORT',
        title: input.title,
        summary: input.summary ?? null,
        vitals: (input.vitals ?? undefined) as Prisma.InputJsonValue | undefined,
        recommendations: (input.recommendations ?? []) as Prisma.InputJsonValue,
        fileUrl: input.fileUrl ?? null,
        fileName: input.fileName ?? null,
      },
      include: reportInclude,
    });
    await logEvent(prisma, subscriptionId, { type: 'REPORT_SHARED', title: `Report shared: ${input.title}`, description: member.name, actorRole: 'PROVIDER', actorId: userId, meta: { reportId: report.id } });
    const sub = await prisma.patientSubscription.findUniqueOrThrow({ where: { id: subscriptionId }, select: { patientId: true } });
    void notifyPatient(sub.patientId, 'New health report', `${input.title} for ${member.name} is ready to view.`, { type: 'SUBSCRIPTION_REPORT', subscriptionId, reportId: report.id });
    return serializeReport(report);
  }
}

export interface CoordinationInput {
  stage: 'COORDINATING' | 'CONFIRMED' | 'COMPLETED';
  note?: string | null;
  confirmed?: { date: string; time?: string | null; doctor?: string | null; department?: string | null; hospital: string; address?: string | null; instructions?: string | null };
}

export interface ReportInput {
  title: string;
  type?: SubscriptionReportType;
  summary?: string | null;
  vitals?: Record<string, unknown> | null;
  recommendations?: string[];
  fileUrl?: string | null;
  fileName?: string | null;
}

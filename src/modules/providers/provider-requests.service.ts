import { createHash } from 'crypto';
import { Prisma, ProviderRequestKind, StaffType } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { missingProviderProfileFields } from './provider-profile-policy';
import { raiseAdminNotification } from '../admin-notifications/admin-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';

export const REQUEST_ROLES: StaffType[] = ['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'];
const include = {
  user: { select: { id: true, name: true, email: true, phone: true, status: true } },
  educations: { orderBy: { id: 'asc' as const } }, documents: { orderBy: { id: 'asc' as const } },
  doctorProfile: { select: { specialityId: true, medicalCouncilRegNo: true, clinicName: true, experienceYears: true } },
};

function snapshot(staff: any): Prisma.InputJsonObject {
  let registration: any = {};
  try { registration = JSON.parse(staff.registrationData || '{}'); } catch { /* Old incomplete draft. */ }
  // No passwords, tokens, wallet or admin-owned pricing in a submitted snapshot.
  return JSON.parse(JSON.stringify({ name: staff.user.name, email: staff.user.email, phone: staff.user.phone,
    role: staff.staffType, addressText: staff.addressText, bio: staff.bio, gender: staff.gender, dob: staff.dob,
    nursingCouncilRegNo: registration?.nursingCouncilRegNo, physioCouncilRegNo: registration?.physioCouncilRegNo,
    experienceYears: registration?.experienceYears, doctor: staff.doctorProfile,
    educations: staff.educations.map((e: any) => ({ degreeName: e.degreeName, universityName: e.universityName, yearOfCompletion: e.yearOfCompletion, type: e.type })).sort((a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    documents: staff.documents.map((d: any) => ({ documentType: d.documentType, fileUrl: d.fileUrl })).sort((a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  }));
}
const hash = (data: Prisma.InputJsonObject) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

/** Serializes submissions and reviews on the same provider, including across servers. */
export async function lockProvider(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "staff_profiles" WHERE "id" = ${id} FOR UPDATE`;
}

/** Called inside the transaction that stores a completed application. Repeats are idempotent. */
export async function recordProviderRequest(tx: Prisma.TransactionClient, staffId: string, kind: ProviderRequestKind) {
  await lockProvider(tx, staffId);
  const staff = await tx.staffProfile.findUnique({ where: { id: staffId }, include });
  if (!staff || !REQUEST_ROLES.includes(staff.staffType)) return null;
  const data = snapshot(staff), digest = hash(data);
  const pending = await tx.providerRequest.findFirst({ where: { staffProfileId: staffId, status: 'PENDING' } });
  if (pending?.snapshotHash === digest) return pending;
  await tx.providerRequest.updateMany({ where: { staffProfileId: staffId, status: 'PENDING' }, data: { status: 'SUPERSEDED' } });
  return tx.providerRequest.create({ data: { staffProfileId: staffId, kind, snapshot: data, snapshotHash: digest } });
}

export type RequestQuery = { page: number; limit: number; status?: string; role?: StaffType; kind?: ProviderRequestKind; search?: string };
export async function listProviderRequests(q: RequestQuery) {
  const where: Prisma.ProviderRequestWhereInput = {
    ...(q.status && q.status !== 'ALL' ? { status: q.status as Prisma.EnumProviderRequestStatusFilter } : {}),
    ...(q.kind ? { kind: q.kind } : {}),
    staffProfile: { staffType: q.role ?? { in: REQUEST_ROLES }, ...(q.search ? { user: { OR: [
      { name: { contains: q.search, mode: 'insensitive' } }, { email: { contains: q.search, mode: 'insensitive' } }, { phone: { contains: q.search } },
    ] } } : {}) },
  };
  return prisma.$transaction(async tx => {
    const total = await tx.providerRequest.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / q.limit));
    const page = Math.min(q.page, totalPages);
    const items = await tx.providerRequest.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * q.limit, take: q.limit,
      select: { id: true, kind: true, status: true, createdAt: true, reviewedAt: true, reviewNote: true, reviewedById: true, staffProfile: { select: { staffType: true, user: { select: { id: true, name: true, phone: true, email: true } } } } } });
    return { items, pagination: { page, limit: q.limit, total, totalPages } };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function getProviderRequest(id: string) {
  const request = await prisma.providerRequest.findUnique({ where: { id }, include: { staffProfile: { include } } });
  if (!request || !REQUEST_ROLES.includes(request.staffProfile.staffType)) throw new NotFoundError('Provider request not found');
  return { ...request, staffProfile: undefined, provider: request.staffProfile.user, role: request.staffProfile.staffType,
    currentProfile: snapshot(request.staffProfile), profileVersion: request.staffProfile.updatedAt.toISOString(),
    missingFields: missingProviderProfileFields(request.staffProfile) };
}

export async function reviewProviderRequest(id: string, adminId: string, input: { decision: 'APPROVED' | 'REJECTED'; reviewNote?: string; profileVersion: string }) {
  if (input.decision === 'REJECTED' && (!input.reviewNote || input.reviewNote.trim().length < 3)) throw new BadRequestError('Give a reason for rejection (at least 3 characters).');
  const result = await prisma.$transaction(async tx => {
    const ref = await tx.providerRequest.findUnique({ where: { id } });
    if (!ref) throw new NotFoundError('Provider request not found');
    await lockProvider(tx, ref.staffProfileId);
    const request = await tx.providerRequest.findUnique({ where: { id } });
    const staff = await tx.staffProfile.findUnique({ where: { id: ref.staffProfileId }, include });
    if (!request || !staff || !REQUEST_ROLES.includes(staff.staffType)) throw new NotFoundError('Provider request not found');
    if (request.status !== 'PENDING' || staff.verificationStatus !== 'PENDING') throw new ConflictError('This request is no longer pending. Refresh before reviewing.');
    if (staff.updatedAt.toISOString() !== input.profileVersion || (request.snapshotHash && request.snapshotHash !== hash(snapshot(staff)))) {
      throw new ConflictError('The provider profile has changed. Refresh or ask the provider to resubmit before reviewing.');
    }
    if (input.decision === 'APPROVED') {
      const missing = missingProviderProfileFields(staff);
      if (missing.length) throw new BadRequestError(`Required profile details are missing: ${missing.join(', ')}`);
    }
    await tx.staffProfile.update({ where: { id: staff.id }, data: { verificationStatus: input.decision, isOnline: false,
      allowResubmit: input.decision === 'REJECTED', rejectionReason: input.decision === 'REJECTED' ? input.reviewNote!.trim() : null,
      rejectionDate: input.decision === 'REJECTED' ? new Date() : null } });
    if (input.decision === 'APPROVED') await tx.user.updateMany({ where: { id: staff.userId, status: 'PENDING' }, data: { status: 'ACTIVE' } });
    return tx.providerRequest.update({ where: { id }, data: { status: input.decision, reviewNote: input.reviewNote?.trim() || null, reviewedById: adminId, reviewedAt: new Date() } });
  });
  void flushProviderRequestAlerts();
  return result;
}

/** The old staff-directory buttons use the same audited review path. */
export async function reviewLatestProviderRequest(userId: string, adminId: string, decision: 'APPROVED' | 'REJECTED', reviewNote?: string) {
  const staff = await prisma.staffProfile.findUnique({ where: { userId } });
  if (!staff) throw new NotFoundError('Provider not found');
  if (staff.verificationStatus !== 'PENDING') throw new ConflictError('This provider has already been reviewed. Use account availability controls for an approved provider.');
  let request = await prisma.providerRequest.findFirst({ where: { staffProfileId: staff.id, status: 'PENDING' } });
  if (!request) request = await prisma.$transaction(tx => recordProviderRequest(tx, staff.id, 'REGISTRATION'));
  if (!request) throw new BadRequestError('This provider role is not supported.');
  return reviewProviderRequest(request.id, adminId, { decision, reviewNote, profileVersion: staff.updatedAt.toISOString() });
}

let flushing: Promise<void> | null = null;
let outboxSchemaReady = false;
let missingSchemaReported = false;
function reportMissingOutboxSchema() {
  if (missingSchemaReported) return;
  missingSchemaReported = true;
  logger.warn('[provider-requests] Alerts are waiting for database migration 202610160001_provider_requests. The worker will resume automatically when the table is available.');
}
/** Persistent outbox fields survive process restarts. Notification keys deduplicate replicas. */
export function flushProviderRequestAlerts(): Promise<void> {
  if (flushing) return flushing;
  flushing = runProviderRequestAlerts().finally(() => { flushing = null; });
  return flushing;
}
async function runProviderRequestAlerts() {
  try {
    if (!outboxSchemaReady) {
      const [schema] = await prisma.$queryRaw<Array<{ ready: boolean }>>`
        SELECT to_regclass('public.provider_requests') IS NOT NULL AS ready
      `;
      if (!schema?.ready) {
        reportMissingOutboxSchema();
        return;
      }
      outboxSchemaReady = true;
      if (missingSchemaReported) {
        logger.info('[provider-requests] Database migration is available; resuming queued alerts.');
        missingSchemaReported = false;
      }
    }
    const rows = await prisma.providerRequest.findMany({ where: { OR: [{ adminNotifiedAt: null },
      { status: { in: ['APPROVED', 'REJECTED'] }, decisionNotifiedAt: null }] }, orderBy: { createdAt: 'asc' }, take: 50,
      include: { staffProfile: { include: { user: { select: { id: true, name: true } } } } } });
    for (const row of rows) {
      try {
        if (!row.adminNotifiedAt) {
          await raiseAdminNotification({ eventKey: row.kind === 'REGISTRATION' ? 'provider.registration_submitted' : 'provider.profile_submitted',
            title: row.kind === 'REGISTRATION' ? 'New provider registration' : 'Provider profile submitted for review',
            message: `${row.staffProfile.user.name} (${row.staffProfile.staffType.toLowerCase()}) submitted an application.`,
            entityType: 'ProviderRequest', entityId: row.id, reference: row.id.slice(0, 8).toUpperCase(),
            data: { requestId: row.id, userId: row.staffProfile.userId, role: row.staffProfile.staffType, kind: row.kind }, dedupeKey: `provider-request:${row.id}` });
          await prisma.providerRequest.update({ where: { id: row.id }, data: { adminNotifiedAt: new Date() } });
        }
        if (['APPROVED', 'REJECTED'].includes(row.status) && !row.decisionNotifiedAt) {
          const payload = {
            type: row.status === 'APPROVED' ? 'PROVIDER_APPROVED' : 'PROVIDER_REJECTED', role: row.staffProfile.staffType,
            profileId: row.staffProfileId, requestId: row.id, status: row.status,
            title: row.status === 'APPROVED' ? 'Your provider profile is approved' : 'Your provider application needs changes',
            body: row.status === 'APPROVED' ? 'Open the provider app to check your approved account.' : row.reviewNote ?? 'Open the app to review and resubmit your details.',
          };
          const digest = createHash('sha256').update(`provider-decision:${row.id}`).digest('hex');
          const notificationId = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
          await prisma.notification.upsert({ where: { id: notificationId }, create: {
            id: notificationId, userId: row.staffProfile.userId, title: payload.title, body: payload.body, data: JSON.stringify(payload),
          }, update: {} });
          await NotificationsService.sendCustomNotification(row.staffProfile.userId, payload, 'high', '86400s', undefined, { persistInbox: false });
          await prisma.providerRequest.update({ where: { id: row.id }, data: { decisionNotifiedAt: new Date() } });
        }
      } catch (error) { logger.error(`[provider-requests] Alert retry pending for ${row.id}: ${(error as Error).message}`); }
    }
  } catch (error) {
    if ((error as { code?: string }).code === 'P2021') {
      outboxSchemaReady = false;
      reportMissingOutboxSchema();
      return;
    }
    logger.error(`[provider-requests] Outbox unavailable: ${(error as Error).message}`);
  }

}

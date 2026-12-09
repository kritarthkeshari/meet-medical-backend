import { AccountDeletionStatus, Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { raiseAdminNotification } from '../admin-notifications/admin-notifications.service';
import { NotificationsService } from '../notifications/notifications.service';
import logger from '../../utils/logger';

export const deletionTransparency = {
  title: 'Your account and your data',
  process: 'Submit a request for the Docnity team to verify and process. Submission does not immediately delete your account. You can withdraw while the request is pending. Once review starts, contact support to discuss changes.',
  deletedData: 'The team will review removal or anonymisation of your account profile, contact information and uploaded personal documents that are no longer needed.',
  retainedData: 'Some medical, booking, payment, tax, fraud-prevention or dispute records may need retention. The team must record the actual retained data and reason in the final outcome. This page does not promise a fixed retention period.',
  timing: 'Status and outcome are available here. Processing time depends on verification, open bookings, balances and any retention obligations. You can contact support for assistance.',
};
const ownerInclude = { events: { orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }], select: { id: true, status: true, note: true, createdAt: true } } };
const adminInclude = { ...ownerInclude, events: { orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }], select: { id: true, status: true, note: true, createdAt: true, actorId: true } }, user: { select: { id: true, name: true, email: true, phone: true, role: true } } };
export async function myDeletionRequests(userId: string) {
  return { transparency: deletionTransparency, items: await prisma.accountDeletionRequest.findMany({ where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20, include: ownerInclude }) };
}
export async function submitDeletionRequest(userId: string, reason?: string) {
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true } });
    if (!['PATIENT','STAFF','VENDOR'].includes(user.role)) throw new BadRequestError('Use the administrative account management process for this account.');
    const active = await tx.accountDeletionRequest.findFirst({ where: { userId, status: { in: ['PENDING','IN_REVIEW'] } }, include: ownerInclude });
    if (active) return active;
    return tx.accountDeletionRequest.create({ data: { userId, accountRole: user.role, reason: reason?.trim() || null,
      events: { create: { status: 'PENDING', actorId: userId, note: 'Account owner submitted a deletion request.' } } }, include: ownerInclude });
  });
  void flushDeletionAlerts(); return result;
}
export async function cancelDeletionRequest(userId: string, id: string, version: number) {
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM account_deletion_requests WHERE id = ${id} FOR UPDATE`;
    const row = await tx.accountDeletionRequest.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundError('Deletion request not found');
    if (row.status !== 'PENDING' || row.version !== version) throw new ConflictError('This request has changed or review has started. Refresh its status.');
    return tx.accountDeletionRequest.update({ where: { id }, data: { status: 'CANCELLED', version: { increment: 1 },
      events: { create: { status: 'CANCELLED', actorId: userId, note: 'Withdrawn by the account owner.' } } }, include: ownerInclude });
  });
  void flushDeletionAlerts(); return result;
}
export async function listDeletionRequests(q: { page: number; limit: number; status: AccountDeletionStatus | 'ALL'; search?: string }) {
  const where: Prisma.AccountDeletionRequestWhereInput = { ...(q.status !== 'ALL' && { status: q.status }),
    ...(q.search && { OR: [{ user: { name: { contains: q.search, mode: 'insensitive' } } }, { user: { email: { contains: q.search, mode: 'insensitive' } } },
      { user: { phone: { contains: q.search } } }, { id: { contains: q.search, mode: 'insensitive' } }] }) };
  return prisma.$transaction(async tx => {
    const total = await tx.accountDeletionRequest.count({ where }); const totalPages = Math.max(1, Math.ceil(total / q.limit)); const page = Math.min(q.page, totalPages);
    const items = await tx.accountDeletionRequest.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * q.limit, take: q.limit, include: adminInclude });
    return { items, pagination: { page, limit: q.limit, total, totalPages } };
  }, { isolationLevel: 'RepeatableRead' });
}
export async function updateDeletionRequest(id: string, actorId: string, input: { status: 'IN_REVIEW' | 'REJECTED' | 'COMPLETED'; version: number; outcome: string; retainedData?: string; processingConfirmed?: boolean }) {
  if (input.outcome.trim().length < 10) throw new BadRequestError('Explain the review or outcome (at least 10 characters).');
  if (input.status === 'COMPLETED' && (!input.processingConfirmed || !input.retainedData?.trim())) throw new BadRequestError('Confirm actual processing and describe retained data, including the reason, or explicitly state none.');
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM account_deletion_requests WHERE id = ${id} FOR UPDATE`;
    const row = await tx.accountDeletionRequest.findUnique({ where: { id } });
    if (!row) throw new NotFoundError('Deletion request not found');
    if (row.version !== input.version || !['PENDING','IN_REVIEW'].includes(row.status)) throw new ConflictError('This request changed or has already closed. Refresh before processing.');
    if (input.status === row.status) throw new ConflictError('This status is already recorded. Refresh before processing.');
    if (input.status === 'COMPLETED' && row.status !== 'IN_REVIEW') throw new BadRequestError('Start review before recording completed processing.');
    return tx.accountDeletionRequest.update({ where: { id }, data: { status: input.status, outcome: input.outcome.trim(), retainedData: input.retainedData?.trim() || null,
      version: { increment: 1 }, events: { create: { status: input.status, actorId, note: input.outcome.trim() } } }, include: adminInclude });
  });
  void flushDeletionAlerts(); return result;
}
let flushing: Promise<void> | null = null;
let schemaReady = false, schemaWarningShown = false;
export function flushDeletionAlerts(): Promise<void> {
  if (flushing) return flushing;
  flushing = runAlerts().finally(() => { flushing = null; }); return flushing;
}
async function runAlerts() {
  try {
    if (!schemaReady) {
      const [state] = await prisma.$queryRaw<Array<{ ready: boolean }>>`SELECT to_regclass('public.account_deletion_requests') IS NOT NULL AND to_regclass('public.account_deletion_events') IS NOT NULL AS ready`;
      if (!state?.ready) {
        if (!schemaWarningShown) logger.warn('[account-deletion] Apply migration 202610160002_account_deletion_requests to enable queued alerts. The worker will resume automatically.');
        schemaWarningShown = true; return;
      }
      schemaReady = true;
      if (schemaWarningShown) logger.info('[account-deletion] Migration available; resuming queued alerts.');
    }
    const requests = await prisma.accountDeletionRequest.findMany({ where: { adminNotifiedAt: null }, orderBy: { createdAt: 'asc' }, take: 50 });
    for (const row of requests) {
      try {
        await raiseAdminNotification({ eventKey: 'account.deletion_requested', title: 'Account deletion requested',
          message: `A ${row.accountRole.toLowerCase()} account submitted a deletion request.`, entityType: 'AccountDeletionRequest', entityId: row.id,
          reference: row.id.slice(0,8).toUpperCase(), dedupeKey: `account-deletion:${row.id}`, data: { requestId: row.id } });
        await prisma.accountDeletionRequest.update({ where: { id: row.id }, data: { adminNotifiedAt: new Date() } });
      } catch (error) { logger.error(`[account-deletion] Admin alert retry pending: ${(error as Error).message}`); }
    }
    const events = await prisma.accountDeletionEvent.findMany({ where: { notifiedAt: null }, include: { request: true }, orderBy: { createdAt: 'asc' }, take: 100 });
    for (const event of events) {
      try {
        const userId = event.request.userId;
        if (userId) {
          const payload = { type: 'ACCOUNT_DELETION_STATUS', requestId: event.requestId, status: event.status, title: 'Account deletion request update', body: `Request status: ${event.status.replace(/_/g, ' ').toLowerCase()}. Open Account deletion for details.` };
          // Event IDs are UUIDs, making inbox retries idempotent while push remains at least once.
          await prisma.notification.upsert({ where: { id: event.id }, create: { id: event.id, userId, title: payload.title, body: payload.body, data: JSON.stringify(payload) }, update: {} });
          await NotificationsService.sendCustomNotification(userId, payload, 'high', '86400s', undefined, { persistInbox: false });
        }
        await prisma.accountDeletionEvent.update({ where: { id: event.id }, data: { notifiedAt: new Date() } });
      } catch (error) { logger.error(`[account-deletion] Owner alert retry pending: ${(error as Error).message}`); }
    }
  } catch (error) {
    if ((error as { code?: string }).code === 'P2021') schemaReady = false;
    logger.error(`[account-deletion] Outbox retry pending: ${(error as Error).message}`);
  }
}

import { Prisma, UserStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { NotificationsService } from '../notifications/notifications.service';
import { markStaffOffline } from '../tracking/tracking.service';
import { suspendedMessage } from './provider-status';

/**
 * Whether a provider is in service, and the admin actions that change it.
 *
 * Providers are never deleted: their bookings, earnings, reviews and penalties
 * are the platform's records. An admin takes one out of service instead, in
 * one of three ways, each reversible and each with a reason the provider is
 * told:
 *
 *  - Unpublish  — hidden from patients and sent no new bookings, but can still
 *                 sign in and finish the visits already assigned.
 *  - Suspend    — cannot sign in, for a stated reason; with an end date it
 *                 lifts itself when that date passes.
 *  - Deactivate — cannot sign in until an admin activates the account again.
 */

export type AvailabilityAction = 'UNPUBLISH' | 'PUBLISH' | 'SUSPEND' | 'LIFT_SUSPENSION' | 'DEACTIVATE' | 'ACTIVATE';

/**
 * Applies one admin action to a provider.
 *
 * Anything that takes them out of service also takes them offline at once, so
 * no booking can be dispatched to them in the seconds after. Bookings they
 * already hold are left alone and counted in the result, for the admin to
 * reassign where needed.
 */
export async function setProviderAvailability(
  adminUserId: string,
  userId: string,
  input: { action: AvailabilityAction; reason?: string | null; suspendedUntil?: Date | null },
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { staffProfile: { include: { doctorProfile: { select: { id: true } } } } },
  });
  if (!user || !user.staffProfile) throw new NotFoundError('Provider not found');
  const staff = user.staffProfile;

  const reason = input.reason?.trim() || null;
  const needsReason: AvailabilityAction[] = ['UNPUBLISH', 'SUSPEND', 'DEACTIVATE'];
  if (needsReason.includes(input.action) && (!reason || reason.length < 3)) {
    throw new BadRequestError('Give a reason — the provider is told why.');
  }
  if (input.action === 'SUSPEND' && input.suspendedUntil && input.suspendedUntil.getTime() <= Date.now()) {
    throw new BadRequestError('A suspension has to end in the future.');
  }

  const userData: Prisma.UserUpdateInput = {};
  const staffData: Prisma.StaffProfileUpdateInput = {};
  let takesOffline = false;
  let event: string;

  switch (input.action) {
    case 'UNPUBLISH':
      if (!staff.isPublished) throw new BadRequestError('This provider is already unpublished.');
      staffData.isPublished = false;
      staffData.unpublishedReason = reason;
      takesOffline = true;
      event = 'UNPUBLISHED';
      break;
    case 'PUBLISH':
      if (staff.isPublished) throw new BadRequestError('This provider is already published.');
      staffData.isPublished = true;
      staffData.unpublishedReason = null;
      event = 'PUBLISHED';
      break;
    case 'SUSPEND':
      if (user.status === UserStatus.SUSPENDED) throw new BadRequestError('This provider is already suspended.');
      if (user.status === UserStatus.INACTIVE) throw new BadRequestError('This provider is deactivated. Activate them first.');
      userData.status = UserStatus.SUSPENDED;
      staffData.suspensionReason = reason;
      staffData.suspendedUntil = input.suspendedUntil ?? null;
      takesOffline = true;
      event = 'SUSPENDED';
      break;
    case 'LIFT_SUSPENSION':
      if (user.status !== UserStatus.SUSPENDED) throw new BadRequestError('This provider is not suspended.');
      userData.status = UserStatus.ACTIVE;
      staffData.suspensionReason = null;
      staffData.suspendedUntil = null;
      event = 'SUSPENSION_LIFTED';
      break;
    case 'DEACTIVATE':
      if (user.status === UserStatus.INACTIVE) throw new BadRequestError('This provider is already deactivated.');
      userData.status = UserStatus.INACTIVE;
      staffData.suspensionReason = null;
      staffData.suspendedUntil = null;
      takesOffline = true;
      event = 'DEACTIVATED';
      break;
    case 'ACTIVATE':
      if (user.status === UserStatus.ACTIVE) throw new BadRequestError('This provider is already active.');
      userData.status = UserStatus.ACTIVE;
      staffData.suspensionReason = null;
      staffData.suspendedUntil = null;
      event = 'ACTIVATED';
      break;
    default:
      throw new BadRequestError('Unknown action.');
  }

  if (takesOffline) staffData.isOnline = false;

  await prisma.$transaction([
    ...(Object.keys(userData).length ? [prisma.user.update({ where: { id: user.id }, data: userData })] : []),
    prisma.staffProfile.update({ where: { id: staff.id }, data: staffData }),
    prisma.providerStatusEvent.create({
      data: {
        staffProfileId: staff.id,
        action: event,
        reason,
        suspendedUntil: input.action === 'SUSPEND' ? input.suspendedUntil ?? null : null,
        adminUserId,
      },
    }),
  ]);

  if (takesOffline) {
    // Out of the live dispatch pool straight away. Best effort: the database
    // flags above already keep them out of every dispatch query.
    await markStaffOffline(user.id).catch((err) =>
      logger.warn(`Could not clear live presence for ${user.id}: ${(err as Error).message}`),
    );
  }

  const openBookings = await countOpenBookings(staff.id, staff.doctorProfile?.id ?? null);

  await tellProvider(user.id, event, reason, input.suspendedUntil ?? null);
  logger.info(`[AUDIT] Provider ${staff.id} ${event} by admin ${adminUserId}${reason ? `: ${reason}` : ''}`);

  return { action: event, openBookings };
}

/** Upcoming or in-progress bookings still assigned to the provider. */
async function countOpenBookings(staffProfileId: string, doctorId: string | null) {
  const open = { notIn: ['COMPLETED', 'CANCELLED'] as never[] };
  const [service, nursing, doctor] = await Promise.all([
    prisma.serviceBooking.count({
      where: { staffId: staffProfileId, status: open, ...(doctorId ? { serviceType: { not: 'DOCTOR_VISIT' } } : {}) },
    }),
    prisma.nursingRequest.count({ where: { nurseId: staffProfileId, status: open } }),
    doctorId ? prisma.doctorBooking.count({ where: { doctorId, status: open } }) : Promise.resolve(0),
  ]);
  return service + nursing + doctor;
}

async function tellProvider(userId: string, event: string, reason: string | null, until: Date | null) {
  const text: Record<string, [string, string]> = {
    UNPUBLISHED: [
      'Your profile is hidden from patients',
      `You will not receive new bookings for now. You can still complete your current visits.${reason ? ` Reason: ${reason}` : ''}`,
    ],
    PUBLISHED: ['Your profile is visible again', 'Patients can find you and you can receive new bookings.'],
    SUSPENDED: ['Your account has been suspended', suspendedMessage(reason, until)],
    SUSPENSION_LIFTED: ['Your suspension has been lifted', 'You can sign in and receive bookings again.'],
    DEACTIVATED: ['Your account has been deactivated', `${reason ? `Reason: ${reason}. ` : ''}Please contact support.`],
    ACTIVATED: ['Your account is active again', 'You can sign in and receive bookings.'],
  };
  const [title, body] = text[event] ?? ['Account update', 'Your account status changed.'];
  try {
    await NotificationsService.sendNotificationToUser(userId, title, body, {
      type: 'PROVIDER_STATUS',
      action: event,
      ...(reason ? { reason } : {}),
      ...(until ? { suspendedUntil: until.toISOString() } : {}),
    });
  } catch (err) {
    logger.warn(`Status notice to provider ${userId} failed: ${(err as Error).message}`);
  }
}

/** The provider's in/out-of-service history, newest first, with admin names. */
export async function listStatusEvents(staffProfileId: string) {
  const events = await prisma.providerStatusEvent.findMany({
    where: { staffProfileId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  const adminIds = [...new Set(events.map((e) => e.adminUserId).filter((id): id is string => !!id))];
  const admins = adminIds.length
    ? await prisma.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true } })
    : [];
  const names = new Map(admins.map((a) => [a.id, a.name]));
  return events.map((e) => ({
    id: e.id,
    action: e.action,
    reason: e.reason,
    suspendedUntil: e.suspendedUntil,
    by: e.adminUserId ? names.get(e.adminUserId) ?? 'Admin' : 'System',
    createdAt: e.createdAt,
  }));
}

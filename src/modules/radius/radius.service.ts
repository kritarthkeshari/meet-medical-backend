import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { RadiusRequestStatus } from '@prisma/client';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { NotificationsService } from '../notifications/notifications.service';
import { getIO } from '../../config/socket';
import { SOCKET_EVENTS } from '../tracking/tracking.types';

const STAFF_SUMMARY = {
  id: true,
  staffType: true,
  serviceRadiusKm: true,
  radiusLockedByAdmin: true,
  radiusUpdatedAt: true,
  user: { select: { id: true, name: true, phone: true } },
} as const;

/**
 * Dispatch radius governance.
 *
 * Radius used to be a device-local SharedPreferences value in the provider app.
 * It is now server-owned and always locked: staff can never set it directly, they
 * can only request a change for an admin to approve. Approval writes the new
 * value and leaves it locked.
 */
export class RadiusService {
  private static async getStaffByUserId(userId: string) {
    const staff = await prisma.staffProfile.findUnique({
      where: { userId },
      select: { ...STAFF_SUMMARY, userId: true },
    });
    if (!staff) throw new BadRequestError('Service radius applies to staff accounts only.');
    return staff;
  }

  // ── Staff ──────────────────────────────────────────────────────────────────

  static async getMyRadius(userId: string) {
    const staff = await this.getStaffByUserId(userId);

    const pendingRequest = await prisma.staffRadiusRequest.findFirst({
      where: { staffProfileId: staff.id, status: RadiusRequestStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });

    return {
      serviceRadiusKm: staff.serviceRadiusKm,
      locked: staff.radiusLockedByAdmin,
      radiusUpdatedAt: staff.radiusUpdatedAt,
      pendingRequest,
    };
  }

  static async createRequest(
    userId: string,
    data: { requestedRadiusKm: number; reason?: string }
  ) {
    const staff = await this.getStaffByUserId(userId);

    const existing = await prisma.staffRadiusRequest.findFirst({
      where: { staffProfileId: staff.id, status: RadiusRequestStatus.PENDING },
    });
    if (existing) {
      throw new ConflictError(
        'You already have a radius update request awaiting review. ' +
          'Please wait for the admin team to respond.'
      );
    }

    if (data.requestedRadiusKm === staff.serviceRadiusKm) {
      throw new BadRequestError('That is already your current service radius.');
    }

    return prisma.staffRadiusRequest.create({
      data: {
        staffProfileId: staff.id,
        currentRadiusKm: staff.serviceRadiusKm,
        requestedRadiusKm: data.requestedRadiusKm,
        reason: data.reason ?? null,
      },
    });
  }

  static async getMyRequests(userId: string) {
    const staff = await this.getStaffByUserId(userId);
    return prisma.staffRadiusRequest.findMany({
      where: { staffProfileId: staff.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  // ── Admin ──────────────────────────────────────────────────────────────────

  static async listRequests(params: { status?: RadiusRequestStatus; staffId?: string } = {}) {
    return prisma.staffRadiusRequest.findMany({
      where: {
        ...(params.status ? { status: params.status } : {}),
        ...(params.staffId ? { staffProfileId: params.staffId } : {}),
      },
      include: { staffProfile: { select: STAFF_SUMMARY } },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 200,
    });
  }

  static async getRequestStats() {
    const grouped = await prisma.staffRadiusRequest.groupBy({
      by: ['status'],
      _count: { _all: true },
    });

    const stats = { pending: 0, approved: 0, rejected: 0, total: 0 };
    for (const row of grouped) {
      const count = row._count._all;
      stats.total += count;
      if (row.status === RadiusRequestStatus.PENDING) stats.pending = count;
      if (row.status === RadiusRequestStatus.APPROVED) stats.approved = count;
      if (row.status === RadiusRequestStatus.REJECTED) stats.rejected = count;
    }
    return stats;
  }

  /**
   * Approving writes the requested value onto the staff profile and keeps it
   * locked — approval grants the value, not the right to self-serve afterwards.
   */
  static async approveRequest(adminUserId: string, requestId: string, reviewNote?: string) {
    const request = await prisma.staffRadiusRequest.findUnique({
      where: { id: requestId },
      include: { staffProfile: { select: { id: true, userId: true } } },
    });
    if (!request) throw new NotFoundError('Radius update request not found');
    if (request.status !== RadiusRequestStatus.PENDING) {
      throw new BadRequestError(`This request was already ${request.status.toLowerCase()}.`);
    }

    const [updatedRequest] = await prisma.$transaction([
      prisma.staffRadiusRequest.update({
        where: { id: requestId },
        data: {
          status: RadiusRequestStatus.APPROVED,
          reviewedByUserId: adminUserId,
          reviewNote: reviewNote ?? null,
          reviewedAt: new Date(),
        },
      }),
      prisma.staffProfile.update({
        where: { id: request.staffProfileId },
        data: {
          serviceRadiusKm: request.requestedRadiusKm,
          radiusLockedByAdmin: true,
          radiusUpdatedAt: new Date(),
        },
      }),
    ]);

    await this.notifyStaff(request.staffProfile.userId, {
      title: 'Service radius updated',
      body: `Your booking radius is now ${request.requestedRadiusKm} km.`,
      serviceRadiusKm: request.requestedRadiusKm,
      locked: true,
      status: RadiusRequestStatus.APPROVED,
    });

    logger.info(
      `Radius request ${requestId} approved by ${adminUserId}: ` +
        `staff ${request.staffProfileId} -> ${request.requestedRadiusKm} km`
    );

    return updatedRequest;
  }

  static async rejectRequest(adminUserId: string, requestId: string, reviewNote: string) {
    const request = await prisma.staffRadiusRequest.findUnique({
      where: { id: requestId },
      include: { staffProfile: { select: { userId: true, serviceRadiusKm: true } } },
    });
    if (!request) throw new NotFoundError('Radius update request not found');
    if (request.status !== RadiusRequestStatus.PENDING) {
      throw new BadRequestError(`This request was already ${request.status.toLowerCase()}.`);
    }

    const updated = await prisma.staffRadiusRequest.update({
      where: { id: requestId },
      data: {
        status: RadiusRequestStatus.REJECTED,
        reviewedByUserId: adminUserId,
        reviewNote,
        reviewedAt: new Date(),
      },
    });

    await this.notifyStaff(request.staffProfile.userId, {
      title: 'Radius request declined',
      body: reviewNote,
      serviceRadiusKm: request.staffProfile.serviceRadiusKm,
      locked: true,
      status: RadiusRequestStatus.REJECTED,
    });

    return updated;
  }

  /** Admin sets a radius directly. Locks by default. */
  static async setStaffRadius(
    adminUserId: string,
    staffId: string,
    data: { radiusKm: number; lock: boolean }
  ) {
    const staff = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      select: { id: true, userId: true },
    });
    if (!staff) throw new NotFoundError('Staff profile not found');

    const updated = await prisma.staffProfile.update({
      where: { id: staffId },
      data: {
        serviceRadiusKm: data.radiusKm,
        radiusLockedByAdmin: data.lock,
        radiusUpdatedAt: new Date(),
      },
      select: STAFF_SUMMARY,
    });

    await this.notifyStaff(staff.userId, {
      title: 'Service radius updated',
      body: data.lock
        ? `The admin team set your booking radius to ${data.radiusKm} km.`
        : `Your booking radius is now ${data.radiusKm} km and you can adjust it yourself.`,
      serviceRadiusKm: data.radiusKm,
      locked: data.lock,
      status: RadiusRequestStatus.APPROVED,
    });

    logger.info(
      `Admin ${adminUserId} set staff ${staffId} radius to ${data.radiusKm} km (locked=${data.lock})`
    );

    return updated;
  }

  /**
   * Push + persisted notification + socket, so an app in the foreground updates
   * immediately and a backgrounded one still finds out. Never throws: a failed
   * notification must not roll back an approval that already committed.
   */
  private static async notifyStaff(
    userId: string,
    payload: {
      title: string;
      body: string;
      serviceRadiusKm: number;
      locked: boolean;
      status: RadiusRequestStatus;
    }
  ): Promise<void> {
    try {
      await NotificationsService.sendNotificationToUser(userId, payload.title, payload.body, {
        type: 'RADIUS_UPDATED',
        serviceRadiusKm: String(payload.serviceRadiusKm),
        locked: String(payload.locked),
        status: payload.status,
      });
    } catch (e: any) {
      logger.warn(`Radius notification push failed for user ${userId}: ${e?.message || e}`);
    }

    try {
      getIO().to(`staff_room_${userId}`).emit(SOCKET_EVENTS.RADIUS_UPDATED, {
        serviceRadiusKm: payload.serviceRadiusKm,
        locked: payload.locked,
        status: payload.status,
        updatedAt: new Date().toISOString(),
      });
    } catch (e: any) {
      logger.warn(`Radius socket emit failed for user ${userId}: ${e?.message || e}`);
    }
  }
}

export default RadiusService;

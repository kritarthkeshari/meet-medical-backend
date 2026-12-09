import { Request, Response } from 'express';
import { NotificationsService } from './notifications.service';
import logger from '../../utils/logger';
import prisma from '../../utils/prisma';

export class NotificationsController {
  static async deleteSelected(req: Request, res: Response) {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 ||
        ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)) {
      return res.status(400).json({ success: false, message: 'Provide between 1 and 500 notification IDs' });
    }
    try {
      const result = await NotificationsService.deleteSelected(userId, [...new Set<string>(ids)]);
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      logger.error(`Error deleting selected notifications: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Could not delete notifications' });
    }
  }

  static async clearAll(req: Request, res: Response) {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    try {
      const result = await NotificationsService.clearAll(userId);
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      logger.error(`Error clearing notifications: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Could not clear notifications' });
    }
  }

  static async registerToken(req: Request, res: Response) {
    try {
      const { token, deviceType } = req.body;
      const userId = (req as any).user?.id;
      
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized: User authentication required' });
      }

      if (!token) {
        return res.status(400).json({ success: false, message: 'FCM Token is required' });
      }

      const deviceToken = await NotificationsService.registerDeviceToken(userId, token, deviceType);
      return res.status(200).json({ success: true, data: deviceToken });
    } catch (error) {
      logger.error(`Error registering device token: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async removeToken(req: Request, res: Response) {
    try {
      const { token } = req.body;
      
      if (!token) {
        return res.status(400).json({ success: false, message: 'FCM Token is required' });
      }

      const userId = (req as any).user?.id;
      if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
      await NotificationsService.removeDeviceToken(token, userId);
      return res.status(200).json({ success: true, message: 'Token removed successfully' });
    } catch (error) {
      logger.error(`Error removing device token: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async getUserNotifications(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.id;
      
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized: User authentication required' });
      }

      const notifications = await NotificationsService.getUserNotifications(userId);
      return res.status(200).json({ success: true, data: notifications });
    } catch (error) {
      logger.error(`Error fetching notifications: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async markAsRead(req: Request, res: Response) {
    try {
      const { notificationId } = req.params;
      
      const userId = (req as any).user?.id;
      if (!userId) return res.status(401).json({success:false,message:'Unauthorized'});
      await NotificationsService.markAsRead(notificationId, userId);
      return res.status(200).json({ success: true, message: 'Notification marked as read' });
    } catch (error) {
      logger.error(`Error marking notification as read: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async markAllAsRead(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }

      await NotificationsService.markAllAsRead(userId);
      return res.status(200).json({ success: true, message: 'All notifications marked as read' });
    } catch (error) {
      logger.error(`Error marking all notifications as read: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  static async deleteNotification(req: Request, res: Response) {
    try {
      const { notificationId } = req.params;
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }

      await NotificationsService.deleteNotification(notificationId, userId);
      return res.status(200).json({ success: true, message: 'Notification deleted successfully' });
    } catch (error) {
      logger.error(`Error deleting notification: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  /**
   * Send a custom push notification.
   *
   * Targets, in order of precedence:
   *   targetUserIds: string[]  — an explicit set of users
   *   targetUserId:  string    — a single user (legacy shape, still supported)
   *   audience:      'ALL' | 'PATIENT' | 'STAFF' | 'VENDOR' | 'ADMIN'
   */
  static async sendCustom(req: Request, res: Response) {
    try {
      const { targetUserId, targetUserIds, audience, payload } = req.body;

      if (!payload || typeof payload !== 'object') {
        return res.status(400).json({ success: false, message: 'payload is required' });
      }

      const userIds = await NotificationsController.resolveRecipients({
        targetUserId,
        targetUserIds,
        audience,
      });

      if (userIds.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'No recipients matched. Provide targetUserId, targetUserIds, or an audience.',
        });
      }

      const data = payload.data || {};
      const priority = payload.android?.priority || 'high';
      const ttl = payload.android?.ttl || '86400s';
      const notification = payload.notification;

      // Sent one user at a time so a single bad token cannot fail the whole batch,
      // and so the admin gets a per-user tally back.
      const results = await Promise.allSettled(
        userIds.map((id) =>
          NotificationsService.sendCustomNotification(id, data, priority, ttl, notification)
        )
      );

      let sent = 0;
      let failed = 0;
      let skipped = 0;
      // Distinct FCM rejection reasons, so a failing send can be diagnosed from
      // the response instead of requiring shell access to the server logs.
      const errorCodes = new Set<string>();
      for (const r of results) {
        if (r.status === 'rejected') {
          failed++;
          errorCodes.add((r.reason as Error)?.message ?? 'send-threw');
          continue;
        }
        const v: any = r.value;
        if (v?.skipped) { skipped++; continue; }
        sent += v?.successCount ?? 0;
        failed += v?.failureCount ?? 0;
        for (const code of v?.errorCodes ?? []) errorCodes.add(code);
      }

      logger.info(
        `Custom notification fan-out: recipients=${userIds.length} sent=${sent} failed=${failed} noDevice=${skipped}`
      );

      return res.status(200).json({
        success: true,
        data: {
          recipients: userIds.length,
          sent,
          failed,
          noDevice: skipped,
          ...(errorCodes.size > 0 ? { errors: [...errorCodes] } : {}),
        },
      });
    } catch (error) {
      logger.error(`Error sending custom notification: ${(error as Error).message}`);
      return res.status(500).json({ success: false, message: (error as Error).message });
    }
  }

  /** Resolves the requested target into a concrete list of user ids. */
  private static async resolveRecipients(opts: {
    targetUserId?: string;
    targetUserIds?: string[];
    audience?: string;
  }): Promise<string[]> {
    if (Array.isArray(opts.targetUserIds) && opts.targetUserIds.length > 0) {
      return [...new Set(opts.targetUserIds)];
    }
    if (opts.targetUserId) return [opts.targetUserId];

    const audience = (opts.audience || '').toUpperCase();
    if (!audience) return [];

    // Only users with a registered device can receive a push, so the fan-out is
    // scoped to those rather than every row in the users table.
    const where: any = { deviceTokens: { some: {} } };
    if (audience !== 'ALL') {
      if (!['PATIENT', 'STAFF', 'VENDOR', 'ADMIN'].includes(audience)) return [];
      where.role = audience;
    }

    const users = await prisma.user.findMany({ where, select: { id: true } });
    return users.map((u) => u.id);
  }
}

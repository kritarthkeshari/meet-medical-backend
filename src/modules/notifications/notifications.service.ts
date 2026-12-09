import { deliverToDevices } from '../../utils/fcm-delivery';
import { chatNotificationData, persistUnreadChatNotification, purgeSeenChatNotifications } from './chat-notifications';
import prisma from '../../utils/prisma';
import { isFirebaseConfigured } from '../../utils/firebase';
import logger from '../../utils/logger';

export class NotificationsService {
  /**
   * Register a new device token for a user
   */
  static async registerDeviceToken(userId: string, token: string, deviceType?: string) {
    return prisma.deviceToken.upsert({
      where: { token },
      create: { userId, token, deviceType },
      update: { userId, ...(deviceType ? { deviceType } : {}) },
    });
  }

  /**
   * Remove a device token (e.g. on logout)
   */
  static async removeDeviceToken(token: string, userId: string) {
    try {
      return await prisma.deviceToken.deleteMany({
        where: { token, userId },
      });
    } catch (error) {
      logger.warn(`Failed to delete token: ${token}`);
      return null;
    }
  }

  /**
   * Send push notification to a user and save to DB
   */
  static async sendNotificationToUser(userId: string, title: string, body: string, data?: { [key: string]: string }) {
    // Save to DB
    const notification = await prisma.notification.create({
      data: {
        userId,
        title,
        body,
        data: data ? JSON.stringify(data) : null,
      }
    });

    // Get user device tokens
    const tokens = await prisma.deviceToken.findMany({
      where: { userId }
    });

    if (tokens.length > 0) {
      if (!isFirebaseConfigured()) {
        throw new Error('Firebase is not configured. Cannot send push notification.');
      }

      const tokenStrings = tokens.map(t => t.token);
      try {
        const message = {
          notification: { title, body },
          data: data || {},
          tokens: tokenStrings,
        };
        const response = await deliverToDevices(message, userId);
        logger.info(`Notification sent to ${userId}. Success: ${response.successCount}, Failed: ${response.failureCount}`);
        
      } catch (error) {
        logger.error(`Error sending push notification: ${(error as Error).message}`);
      }
    }

    return notification;
  }

  /**
   * Send custom push notification to a user with advanced config
   */
  static async sendCustomNotification(
    userId: string,
    dataPayload: { [key: string]: string },
    priority: 'high' | 'normal' = 'high',
    ttlStr?: string,
    notification?: { title?: string; body?: string; imageUrl?: string },
    options?: { persistInbox?: boolean }
  ) {
    // Keep rich media in the durable inbox as well as the push envelope.
    if (notification?.imageUrl && !dataPayload.imageUrl) {
      dataPayload = { ...dataPayload, imageUrl: notification.imageUrl };
    }
    // Persist visible custom notifications (booking lifecycle, reports, chat
    // and offers). Call-control messages remain data-only and out of the inbox.
    const inboxTitle = notification?.title || dataPayload.title;
    const inboxBody = notification?.body || dataPayload.body;
    if (dataPayload.type === 'CHAT_MESSAGE') {
      const id = await persistUnreadChatNotification(userId, dataPayload, inboxTitle || 'New message', inboxBody || '', options?.persistInbox !== false);
      if (!id) return {successCount:0,failureCount:0,skipped:true};
    } else if (options?.persistInbox !== false && !['INCOMING_CALL','CALL_ENDED'].includes(dataPayload.type) && (inboxTitle || inboxBody)) {
      await prisma.notification.create({
        data: { userId, title: inboxTitle || 'Docnity', body: inboxBody || '', data: JSON.stringify(dataPayload) },
      });
    }
    // Get user device tokens
    const tokens = await prisma.deviceToken.findMany({
      where: { userId }
    });

    if (tokens.length > 0) {
      if (!isFirebaseConfigured()) {
        throw new Error('Firebase is not configured. Cannot send push notification.');
      }

      if (dataPayload.type === 'CHAT_MESSAGE' && !await prisma.chatMessage.findFirst({where:{id:dataPayload.messageId,chatRoomId:dataPayload.roomId,isRead:false,isDeleted:false},select:{id:true}})) {
        await purgeSeenChatNotifications(userId);
        return {successCount:0,failureCount:0,skipped:true};
      }
      const tokenStrings = tokens.map(t => t.token);
      try {
        const ttlMillis = ttlStr ? parseInt(ttlStr.replace('s', '')) * 1000 : (['INCOMING_CALL', 'CALL_ENDED'].includes(dataPayload.type) ? 30000 : 86400000);
        const message: any = {
          data: dataPayload,
          tokens: tokenStrings,
          android: {
            priority: priority,
            ttl: ttlMillis || 30000,
          },
        };
        
        if (['INCOMING_CALL','CALL_ENDED'].includes(dataPayload.type)) {
          message.apns = {headers:{'apns-push-type':'background','apns-priority':'5'},payload:{aps:{contentAvailable:true}}};
        }
        // Call invitations AND teardown must stay data-only: a notification block would let the
        // system tray render it instead of waking the background isolate for CallKit.
        //
        // Everything else takes its title and body from the payload. This used to
        // hardcode "Incoming Video Call" for every non-call notification, so any
        // custom message arrived on the device looking like a video call.
        if (!['INCOMING_CALL','CALL_ENDED'].includes(dataPayload.type)) {
          message.notification = {
            title: notification?.title || dataPayload.title || 'Docnity',
            body: notification?.body || dataPayload.body || dataPayload.message || '',
          };

          // Rich image. FCM needs it declared per-platform: `imageUrl` on the
          // Android notification block, and apns.fcmOptions for iOS. It is also
          // echoed into `data` because a foreground app builds its own local
          // notification and never sees the `notification` block.
          const imageUrl = notification?.imageUrl || dataPayload.imageUrl;
          if (imageUrl) {
            message.notification.imageUrl = imageUrl;
            message.android.notification = {
              ...(message.android.notification || {}),
              imageUrl,
            };
            message.apns = {
              ...(message.apns || {}),
              payload: { aps: { 'mutable-content': 1 } },
              fcmOptions: { imageUrl },
            };
            message.data = { ...message.data, imageUrl };
          }
        }

        if (dataPayload.type === 'BOOKING_REMINDER') {
          message.android.notification = { ...(message.android.notification || {}), tag: dataPayload.notificationId, sound: 'default' };
          message.apns = { ...(message.apns || {}), headers: { 'apns-collapse-id': dataPayload.notificationId }, payload: { aps: { sound: 'default' } } };
        }

        const response = await deliverToDevices(message, userId);
        logger.info(`Custom Notification sent to ${userId}. Success: ${response.successCount}, Failed: ${response.failureCount}`);

        // Surface *why* FCM rejected a token. Without this the only signal was a
        // failure count, which cannot distinguish a dead token from a service
        // account pointing at the wrong Firebase project.
        const errorCodes: string[] = [];
        response.responses.forEach((resp, idx) => {
          if (resp.success) return;
          const code = (resp.error as any)?.code ?? 'unknown';
          errorCodes.push(code);
          logger.error(
            `FCM rejected token ${tokenStrings[idx].slice(0, 12)}… for ${userId}: ` +
              `${code} — ${(resp.error as any)?.message ?? 'no message'}`
          );
        });
        
        return Object.assign(response, { errorCodes });
      } catch (error) {
        logger.error(`Error sending custom push notification: ${(error as Error).message}`);
        throw error;
      }
    }
    return { successCount: 0, failureCount: 0, skipped: true };
  }

  /**
   * Get user notifications
   */
  static async getUserNotifications(userId: string) {
    await purgeSeenChatNotifications(userId);
    return prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  /**
   * Mark notification as read
   */
  static async markAsRead(notificationId: string, userId: string) {
    const notification = await prisma.notification.findFirst({where:{id:notificationId,userId},select:{data:true}});
    if (!notification) return null;
    if (chatNotificationData(notification.data)) {
      return prisma.notification.deleteMany({where:{id:notificationId,userId}});
    }
    return prisma.notification.updateMany({where:{id:notificationId,userId},data:{isRead:true}});
  }

  /** Chat alerts are ephemeral; other notification types retain their read history. */
  static async markAllAsRead(userId: string) {
    const rows = await prisma.notification.findMany({where:{userId},select:{id:true,data:true}});
    const chatIds = rows.filter(row=>chatNotificationData(row.data)).map(row=>row.id);
    const otherIds = rows.filter(row=>!chatNotificationData(row.data)).map(row=>row.id);
    return prisma.$transaction(async tx=> {
      if(chatIds.length) await tx.notification.deleteMany({where:{userId,id:{in:chatIds}}});
      return tx.notification.updateMany({where:{userId,id:{in:otherIds},isRead:false},data:{isRead:true}});
    });
  }

  /**
   * Delete a notification for a user
   */
  static async deleteNotification(notificationId: string, userId: string) {
    return prisma.notification.deleteMany({
      where: { id: notificationId, userId },
    });
  }

  static async deleteSelected(userId: string, ids: string[]) {
    return prisma.notification.deleteMany({ where: { userId, id: { in: ids } } });
  }

  static async clearAll(userId: string) {
    return prisma.notification.deleteMany({ where: { userId } });
  }
}

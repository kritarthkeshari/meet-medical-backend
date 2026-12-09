import webpush from 'web-push';
import { AdminNotificationPriority, NotificationChannel, NotificationDeliveryStatus, Prisma, UserStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import config from '../../config';

/**
 * Web push for admin notifications.
 *
 * The live socket only reaches a panel that is open and awake. A phone suspends
 * a background tab within seconds and kills it soon after, so an admin away
 * from their desk would otherwise hear nothing. Web push goes through the
 * browser vendor's push service to the browser's service worker, which shows the
 * notification even with the tab closed or the screen locked.
 *
 * Standard VAPID web push — no third-party account — using the key pair in the
 * backend environment. Without keys everything else works and this reports
 * itself as not configured.
 */

let configured: boolean | null = null;

export function webPushConfigured(): boolean {
  if (configured !== null) return configured;
  if (!config.VAPID_PUBLIC_KEY || !config.VAPID_PRIVATE_KEY) {
    configured = false;
    return configured;
  }
  try {
    webpush.setVapidDetails(config.VAPID_SUBJECT || config.SITE_URL, config.VAPID_PUBLIC_KEY, config.VAPID_PRIVATE_KEY);
    configured = true;
  } catch (error) {
    logger.error(`[admin-push] VAPID keys are invalid: ${(error as Error).message}`);
    configured = false;
  }
  return configured;
}

export function publicKey() {
  return { configured: webPushConfigured(), publicKey: webPushConfigured() ? config.VAPID_PUBLIC_KEY! : null };
}

export async function subscribe(
  userId: string,
  input: { endpoint: string; keys: { p256dh: string; auth: string }; userAgent?: string },
) {
  // Upsert by endpoint: one browser is one subscription, and it belongs to
  // whoever signed in on it most recently.
  const row = await prisma.adminPushSubscription.upsert({
    where: { endpoint: input.endpoint },
    create: {
      userId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
    },
    update: {
      userId,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: input.userAgent?.slice(0, 300) ?? null,
      failures: 0,
    },
  });
  return { id: row.id };
}

export async function unsubscribe(userId: string, endpoint: string) {
  const { count } = await prisma.adminPushSubscription.deleteMany({ where: { endpoint, userId } });
  return { removed: count };
}

export async function listForUser(userId: string) {
  const rows = await prisma.adminPushSubscription.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, userAgent: true, createdAt: true, lastSuccessAt: true, failures: true },
  });
  return rows;
}

/// How long a push service should keep trying to reach an offline device. An
/// alert about a booking is not worth delivering a day late.
const TTL_SECONDS = 60 * 60;

export async function pushAdminNotification(
  notification: Prisma.AdminNotificationGetPayload<object>,
  roles: string[],
) {
  if (!webPushConfigured()) {
    await logDelivery(notification.id, NotificationDeliveryStatus.SKIPPED, 'Web push is not configured on the server (VAPID keys missing).');
    return;
  }

  // Only people who still hold a role this event goes to, and are still active.
  // A subscription left by a demoted or suspended account receives nothing.
  const subscriptions = await prisma.adminPushSubscription.findMany({
    where: { userId: { in: (await recipients(roles)) } },
  });
  if (!subscriptions.length) return;

  const payload = JSON.stringify({
    id: notification.id,
    title: notification.title,
    body: [notification.message, notification.reference ? `Ref: ${notification.reference}` : ''].filter(Boolean).join('\n'),
    priority: notification.priority,
    eventKey: notification.eventKey,
    url: `/admin?menu=ADMIN_NOTIFICATIONS&notification=${notification.id}`,
  });

  const urgent =
    notification.priority === AdminNotificationPriority.CRITICAL || notification.priority === AdminNotificationPriority.HIGH;

  const results = await Promise.allSettled(
    subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          { TTL: TTL_SECONDS, urgency: urgent ? 'high' : 'normal', topic: notification.id.replace(/-/g, '').slice(0, 32) },
        );
        await prisma.adminPushSubscription.update({ where: { id: sub.id }, data: { lastSuccessAt: new Date(), failures: 0 } });
        return true;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          // The browser unsubscribed, was reset or uninstalled: gone for good.
          await prisma.adminPushSubscription.delete({ where: { id: sub.id } }).catch(() => undefined);
        } else {
          await prisma.adminPushSubscription
            .update({ where: { id: sub.id }, data: { failures: { increment: 1 } } })
            .catch(() => undefined);
          logger.warn(`[admin-push] Push to ${sub.id} failed (${status ?? 'no status'}): ${(error as Error).message}`);
        }
        return false;
      }
    }),
  );

  const sent = results.filter((r) => r.status === 'fulfilled' && r.value).length;
  const failed = subscriptions.length - sent;
  await logDelivery(
    notification.id,
    sent ? NotificationDeliveryStatus.DELIVERED : NotificationDeliveryStatus.FAILED,
    `Web push: sent to ${sent} of ${subscriptions.length} device${subscriptions.length === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}.`,
  );
}

async function recipients(roles: string[]) {
  const users = await prisma.user.findMany({
    where: { role: { in: roles as never[] }, status: UserStatus.ACTIVE },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

async function logDelivery(notificationId: string, status: NotificationDeliveryStatus, detail: string) {
  await prisma.notificationDelivery
    .create({ data: { notificationId, channel: NotificationChannel.IN_APP, recipient: 'Web push', status, detail } })
    .catch(() => undefined);
}

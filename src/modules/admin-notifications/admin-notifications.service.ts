import { bookingReference } from '../../utils/booking-reference';
import {
  AdminNotificationCategory,
  AdminNotificationPriority,
  NotificationChannel,
  NotificationDeliveryStatus,
  Prisma,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { getIO } from '../../config/socket';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { EVENTS, EVENTS_BY_KEY, NOTIFY_ROLES, type EventDefinition } from './events';
import { pushAdminNotification } from './admin-push.service';

/**
 * The back office's notifications.
 *
 * Three rules shape everything here:
 *
 *  - **Raising a notification never breaks the thing that raised it.** A
 *    booking is not rolled back because a notification could not be written,
 *    so `notifyAdmins` swallows its own failures and logs them.
 *  - **A channel that cannot send says so.** Email, WhatsApp and SMS have no
 *    provider connected in this codebase. Their attempts are logged as skipped
 *    with the reason, never as delivered.
 *  - **Read state belongs to each admin.** One admin clearing their inbox does
 *    not clear anyone else's.
 */

/// The socket room for one role's live notifications.
export const adminNotifyRoom = (role: string) => `admin-notify:${role}`;

/// Channels that have a working sender. The others are listed but not faked.
const CONNECTED_CHANNELS = new Set<NotificationChannel>([NotificationChannel.IN_APP]);

const CHANNEL_NOT_CONNECTED: Record<NotificationChannel, string> = {
  IN_APP: '',
  EMAIL: 'No email provider is connected. Add one to send email notifications.',
  WHATSAPP: 'No WhatsApp Business provider is connected.',
  SMS: 'No SMS gateway is connected.',
};

// ─── Settings ────────────────────────────────────────────────────────────────

export interface ResolvedEventSetting extends EventDefinition {
  enabled: boolean;
}

/**
 * How one event is handled right now: the stored choice where there is one,
 * the catalogue default where there is not.
 */
async function settingFor(eventKey: string): Promise<ResolvedEventSetting | null> {
  const def = EVENTS_BY_KEY.get(eventKey);
  if (!def) return null;

  const row = await prisma.notificationEventSetting.findUnique({ where: { eventKey } });
  return {
    ...def,
    enabled: row?.enabled ?? true,
    priority: row?.priority ?? def.priority,
    channels: row?.channels ?? def.channels,
    notifyRoles: row?.notifyRoles?.length ? row.notifyRoles : def.notifyRoles,
  };
}

export async function listEventSettings() {
  const rows = await prisma.notificationEventSetting.findMany();
  const stored = new Map(rows.map((r) => [r.eventKey, r]));

  return {
    events: EVENTS.filter((e) => e.key !== 'system.test').map((def) => {
      const row = stored.get(def.key);
      return {
        ...def,
        enabled: row?.enabled ?? true,
        priority: row?.priority ?? def.priority,
        channels: row?.channels ?? def.channels,
        notifyRoles: row?.notifyRoles?.length ? row.notifyRoles : def.notifyRoles,
        customised: !!row,
      };
    }),
    roles: NOTIFY_ROLES,
  };
}

export async function updateEventSetting(
  eventKey: string,
  patch: {
    enabled?: boolean;
    priority?: AdminNotificationPriority;
    channels?: NotificationChannel[];
    notifyRoles?: string[];
  },
) {
  const current = await settingFor(eventKey);
  if (!current) throw new NotFoundError('Unknown notification event.');

  const allowedRoles = new Set(NOTIFY_ROLES.map((r) => r.value));
  const roles = patch.notifyRoles?.filter((r) => allowedRoles.has(r));
  if (roles && roles.length === 0) {
    throw new BadRequestError('An event has to notify at least one role.');
  }

  const data = {
    enabled: patch.enabled ?? current.enabled,
    priority: patch.priority ?? current.priority,
    // In-app is always kept: it is the channel every other one is logged
    // against, and turning it off would make the event invisible in the panel.
    channels: [
      ...new Set([NotificationChannel.IN_APP, ...(patch.channels ?? current.channels)]),
    ],
    notifyRoles: roles ?? current.notifyRoles,
  };

  await prisma.notificationEventSetting.upsert({
    where: { eventKey },
    create: { eventKey, ...data },
    update: data,
  });

  return (await listEventSettings()).events.find((e) => e.key === eventKey);
}

export async function resetEventSettings() {
  await prisma.notificationEventSetting.deleteMany({});
  return listEventSettings();
}

export async function listChannels() {
  const rows = await prisma.notificationChannelSetting.findMany();
  const stored = new Map(rows.map((r) => [r.channel, r]));

  return Object.values(NotificationChannel).map((channel) => ({
    channel,
    enabled: stored.get(channel)?.enabled ?? true,
    connected: CONNECTED_CHANNELS.has(channel),
    note: CONNECTED_CHANNELS.has(channel) ? null : CHANNEL_NOT_CONNECTED[channel],
  }));
}

export async function updateChannel(channel: NotificationChannel, enabled: boolean) {
  if (channel === NotificationChannel.IN_APP && !enabled) {
    throw new BadRequestError('In-app notifications cannot be switched off; they are the admin inbox itself.');
  }
  await prisma.notificationChannelSetting.upsert({
    where: { channel },
    create: { channel, enabled },
    update: { enabled },
  });
  return listChannels();
}

// ─── Raising ─────────────────────────────────────────────────────────────────

export interface NotifyInput {
  eventKey: string;
  title: string;
  message: string;
  entityType?: string;
  entityId?: string;
  reference?: string;
  data?: Record<string, unknown>;
  /// Collapses repeats of the same fact into one notification.
  dedupeKey?: string;
  /// Overrides the event's configured priority for this one occurrence.
  priority?: AdminNotificationPriority;
}

/**
 * Tells the back office something happened.
 *
 * Resolves the event's routing, writes the notification, then delivers it
 * through each channel the event uses. Returns the notification, or null when
 * the event is switched off, was a duplicate, or anything went wrong — callers
 * never need to handle a failure, and must not be able to be broken by one.
 */
export async function notifyAdmins(input: NotifyInput) {
  try {
    return await raiseAdminNotification(input);
  } catch (error) {
    logger.error(
      `[admin-notify] Could not raise "${input.eventKey}": ${(error as Error).message}`,
    );
    return null;
  }
}

/**
 * `notifyAdmins` for a caller that needs to know the write failed.
 *
 * Returns null for the expected non-events (unknown or switched-off event, a
 * duplicate) and throws when the notification could not be stored — which is
 * how the database-outage alert tells "already reported" apart from "the
 * database is still down, try again".
 */
export async function raiseAdminNotification(input: NotifyInput) {
  const setting = await settingFor(input.eventKey);
  if (!setting) {
    logger.warn(`[admin-notify] Unknown event "${input.eventKey}" was raised and ignored.`);
    return null;
  }
  if (!setting.enabled) return null;

  if (input.dedupeKey) {
    const existing = await prisma.adminNotification.findUnique({
      where: { dedupeKey: input.dedupeKey },
      select: { id: true },
    });
    if (existing) return null;
  }

  let notification;
  try {
    notification = await prisma.adminNotification.create({
      data: {
        eventKey: input.eventKey,
        category: setting.category,
        priority: input.priority ?? setting.priority,
        title: input.title.slice(0, 200),
        message: input.message.slice(0, 2000),
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
        reference: input.reference ?? null,
        data: (input.data ?? {}) as Prisma.InputJsonValue,
        dedupeKey: input.dedupeKey ?? null,
        audience: setting.notifyRoles,
      },
    });
  } catch (error) {
    // A repeat of something already reported. Expected, not a fault.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return null;
    }
    throw error;
  }

  // Stored is what matters to a caller; a delivery hiccup is logged, not thrown.
  await deliver(notification, setting).catch((error) =>
    logger.error(`[admin-notify] Stored "${input.eventKey}" but delivery failed: ${(error as Error).message}`),
  );
  return notification;
}

/**
 * A live alert that is pushed but never stored.
 *
 * For the one situation the inbox cannot record: the database itself being
 * unreachable. The event's configured routing lives in that database too, so
 * this uses the event's built-in roles. The id is prefixed `live:` so the panel
 * knows there is no stored notification behind it to open or mark read.
 */
export function pushLiveAdminAlert(input: {
  id: string;
  eventKey: string;
  title: string;
  message: string;
  priority?: AdminNotificationPriority;
  data?: Record<string, unknown>;
}) {
  const def = EVENTS_BY_KEY.get(input.eventKey);
  if (!def) return false;

  const payload = {
    id: `live:${input.id}`,
    eventKey: input.eventKey,
    category: def.category,
    priority: input.priority ?? def.priority,
    title: input.title,
    message: input.message,
    entityType: null,
    entityId: null,
    reference: null,
    data: { ...(input.data ?? {}), live: true },
    createdAt: new Date().toISOString(),
    read: false,
    readAt: null,
    important: true,
    starred: false,
  };

  try {
    const io = getIO();
    for (const role of def.notifyRoles) io.to(adminNotifyRoom(role)).emit('admin:notification', payload);
    return true;
  } catch (error) {
    logger.error(`[admin-notify] Live alert "${input.eventKey}" could not be pushed: ${(error as Error).message}`);
    return false;
  }
}

async function deliver(
  notification: Prisma.AdminNotificationGetPayload<object>,
  setting: ResolvedEventSetting,
) {
  const channelRows = await prisma.notificationChannelSetting.findMany();
  const channelOn = new Map(channelRows.map((r) => [r.channel, r.enabled]));

  const deliveries: Prisma.NotificationDeliveryCreateManyInput[] = [];

  for (const channel of setting.channels) {
    for (const role of setting.notifyRoles) {
      const base = { notificationId: notification.id, channel, recipient: role };

      if (channelOn.get(channel) === false) {
        deliveries.push({ ...base, status: NotificationDeliveryStatus.SKIPPED, detail: 'Channel is switched off.' });
        continue;
      }

      if (!CONNECTED_CHANNELS.has(channel)) {
        deliveries.push({ ...base, status: NotificationDeliveryStatus.SKIPPED, detail: CHANNEL_NOT_CONNECTED[channel] });
        continue;
      }

      // In-app: the row is already the inbox. The socket push is what makes it
      // appear without a refresh, so a failed push is logged as exactly that.
      try {
        getIO().to(adminNotifyRoom(role)).emit('admin:notification', toClient(notification, null));
        deliveries.push({ ...base, status: NotificationDeliveryStatus.DELIVERED });
      } catch (error) {
        deliveries.push({
          ...base,
          status: NotificationDeliveryStatus.SENT,
          detail: `Saved to the inbox; live push unavailable (${(error as Error).message}).`,
        });
      }
    }
  }

  if (deliveries.length) {
    await prisma.notificationDelivery.createMany({ data: deliveries });
  }

  // In-app also reaches admins who are away from the panel, through web push to
  // the browsers they allowed — their phone, usually. Not awaited: a slow push
  // service must not hold up the socket delivery or the request that raised it.
  if (setting.channels.includes(NotificationChannel.IN_APP) && channelOn.get(NotificationChannel.IN_APP) !== false) {
    void pushAdminNotification(notification, setting.notifyRoles).catch((error) =>
      logger.error(`[admin-push] ${notification.id}: ${(error as Error).message}`),
    );
  }
}

// ─── Reading ─────────────────────────────────────────────────────────────────

type StateRow = { readAt: Date | null; important: boolean } | null;

function toClient(
  n: Prisma.AdminNotificationGetPayload<object>,
  state: StateRow,
) {
  return {
    id: n.id,
    eventKey: n.eventKey,
    category: n.category,
    priority: n.priority,
    title: n.title,
    message: n.message,
    entityType: n.entityType,
    entityId: n.entityId,
    reference: n.reference,
    data: n.data,
    createdAt: n.createdAt.toISOString(),
    read: !!state?.readAt,
    readAt: state?.readAt?.toISOString() ?? null,
    // Critical notifications are important to everyone without being starred.
    important: !!state?.important || n.priority === AdminNotificationPriority.CRITICAL,
    starred: !!state?.important,
  };
}

export interface ListFilters {
  tab?: 'all' | 'unread' | 'important';
  category?: AdminNotificationCategory;
  priority?: AdminNotificationPriority;
  search?: string;
  from?: Date;
  to?: Date;
  page?: number;
  pageSize?: number;
}

/// The part of the filter every count respects: who it was for, and when.
function scopeWhere(role: string, filters: ListFilters): Prisma.AdminNotificationWhereInput {
  const where: Prisma.AdminNotificationWhereInput = { audience: { has: role } };
  if (filters.from || filters.to) {
    where.createdAt = {
      ...(filters.from ? { gte: filters.from } : {}),
      ...(filters.to ? { lte: filters.to } : {}),
    };
  }
  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { title: { contains: q, mode: 'insensitive' } },
      { message: { contains: q, mode: 'insensitive' } },
      { reference: { contains: q, mode: 'insensitive' } },
    ];
  }
  return where;
}

const unreadFor = (userId: string): Prisma.AdminNotificationWhereInput => ({
  states: { none: { userId, readAt: { not: null } } },
});

const importantFor = (userId: string): Prisma.AdminNotificationWhereInput => ({
  OR: [
    { priority: AdminNotificationPriority.CRITICAL },
    { states: { some: { userId, important: true } } },
  ],
});

export async function listNotifications(userId: string, role: string, filters: ListFilters) {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 10));

  const scope = scopeWhere(role, filters);

  const where: Prisma.AdminNotificationWhereInput = { AND: [scope] };
  const and = where.AND as Prisma.AdminNotificationWhereInput[];
  if (filters.tab === 'unread') and.push(unreadFor(userId));
  if (filters.tab === 'important') and.push(importantFor(userId));
  if (filters.category) and.push({ category: filters.category });
  if (filters.priority) and.push({ priority: filters.priority });

  const [rows, total, all, unread, important, byCategory, byPriority] = await Promise.all([
    prisma.adminNotification.findMany({
      where,
      include: { states: { where: { userId }, take: 1 } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.adminNotification.count({ where }),
    prisma.adminNotification.count({ where: scope }),
    prisma.adminNotification.count({ where: { AND: [scope, unreadFor(userId)] } }),
    prisma.adminNotification.count({ where: { AND: [scope, importantFor(userId)] } }),
    prisma.adminNotification.groupBy({ by: ['category'], where: scope, _count: { _all: true } }),
    prisma.adminNotification.groupBy({ by: ['priority'], where: scope, _count: { _all: true } }),
  ]);

  const categoryCounts = Object.fromEntries(
    Object.values(AdminNotificationCategory).map((c) => [
      c,
      byCategory.find((b) => b.category === c)?._count._all ?? 0,
    ]),
  );
  const priorityCounts = Object.fromEntries(
    Object.values(AdminNotificationPriority).map((p) => [
      p,
      byPriority.find((b) => b.priority === p)?._count._all ?? 0,
    ]),
  );

  return {
    items: rows.map((r) => toClient(r, r.states[0] ?? null)),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    counts: { all, unread, important, byCategory: categoryCounts, byPriority: priorityCounts },
  };
}

export async function unreadCount(userId: string, role: string) {
  return prisma.adminNotification.count({
    where: { AND: [{ audience: { has: role } }, unreadFor(userId)] },
  });
}

/**
 * One notification, with what it is about.
 *
 * The related record is loaded live rather than from the snapshot in `data`,
 * because by the time an admin opens it the booking may have been reassigned
 * or cancelled, and acting on stale details is worse than seeing none.
 */
export async function getNotification(userId: string, role: string, id: string) {
  const notification = await prisma.adminNotification.findFirst({
    where: { id, audience: { has: role } },
    include: {
      states: { where: { userId }, take: 1 },
      deliveries: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!notification) throw new NotFoundError('Notification not found.');

  // Opening it is reading it.
  await markRead(userId, [id], true);

  const [related, timeline, neighbours] = await Promise.all([
    relatedFor(notification.entityType, notification.entityId),
    notification.entityId
      ? prisma.adminNotification.findMany({
          where: {
            entityType: notification.entityType,
            entityId: notification.entityId,
            audience: { has: role },
          },
          select: { id: true, title: true, message: true, priority: true, eventKey: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
          take: 50,
        })
      : Promise.resolve([]),
    Promise.all([
      prisma.adminNotification.findFirst({
        where: { audience: { has: role }, createdAt: { gt: notification.createdAt } },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      }),
      prisma.adminNotification.findFirst({
        where: { audience: { has: role }, createdAt: { lt: notification.createdAt } },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      }),
    ]),
  ]);

  const state = notification.states[0] ?? null;
  return {
    notification: { ...toClient(notification, state), read: true, readAt: new Date().toISOString() },
    related,
    timeline: timeline.map((t) => ({ ...t, createdAt: t.createdAt.toISOString() })),
    deliveries: notification.deliveries.map((d) => ({
      id: d.id,
      channel: d.channel,
      recipient: d.recipient,
      status: d.status,
      detail: d.detail,
      createdAt: d.createdAt.toISOString(),
    })),
    // "Newer" is previous in a list sorted newest first.
    previousId: neighbours[0]?.id ?? null,
    nextId: neighbours[1]?.id ?? null,
  };
}

async function relatedFor(entityType: string | null, entityId: string | null) {
  if (!entityType || !entityId) return null;

  try {
    if (entityType === 'ServiceBooking') {
      const b = await prisma.serviceBooking.findUnique({
        where: { id: entityId },
        include: {
          patient: { include: { user: { select: { id: true, name: true, phone: true, email: true, createdAt: true } } } },
          staff: { include: { user: { select: { id: true, name: true, phone: true } } } },
        },
      });
      if (!b) return { missing: true, entityType };

      const totalBookings = await prisma.serviceBooking.count({ where: { patientId: b.patientId } });

      return {
        entityType,
        booking: {
          id: b.id,
          reference: bookingReference(b),
          serviceType: b.serviceType,
          status: b.status,
          scheduledAt: b.scheduledAt.toISOString(),
          amount: Number(b.amount),
          paymentMethod: b.paymentMethod,
          paymentStatus: b.paymentStatus,
          isPaid: b.isPaid,
          createdAt: b.createdAt.toISOString(),
        },
        patient: b.patient?.user
          ? {
              userId: b.patient.user.id,
              profileId: b.patientId,
              name: b.patient.user.name,
              phone: b.patient.user.phone,
              email: b.patient.user.email,
              memberSince: b.patient.user.createdAt.toISOString(),
              totalBookings,
            }
          : null,
        provider: b.staff?.user
          ? { userId: b.staff.user.id, name: b.staff.user.name, phone: b.staff.user.phone, staffType: b.staff.staffType }
          : null,
      };
    }

    if (entityType === 'NursingRequest') {
      const r = await prisma.nursingRequest.findUnique({
        where: { id: entityId },
        include: {
          nursingService: { select: { name: true, type: true, basePrice: true } },
          patient: { include: { user: { select: { id: true, name: true, phone: true, email: true, createdAt: true } } } },
          nurse: { include: { user: { select: { id: true, name: true, phone: true } } } },
        },
      });
      if (!r) return { missing: true, entityType };

      return {
        entityType,
        booking: {
          id: r.id,
          reference: bookingReference(r),
          serviceType: r.nursingService?.name ?? 'Nursing',
          status: r.status,
          scheduledAt: r.scheduledAt.toISOString(),
          amount: r.nursingService?.basePrice ? Number(r.nursingService.basePrice) : null,
          address: r.address,
          createdAt: r.createdAt.toISOString(),
        },
        service: r.nursingService
          ? { name: r.nursingService.name, category: r.nursingService.type, price: r.nursingService.basePrice ? Number(r.nursingService.basePrice) : null }
          : null,
        patient: r.patient?.user
          ? {
              userId: r.patient.user.id,
              profileId: r.patientId,
              name: r.patient.user.name,
              phone: r.patient.user.phone,
              email: r.patient.user.email,
              memberSince: r.patient.user.createdAt.toISOString(),
            }
          : null,
        provider: r.nurse?.user ? { userId: r.nurse.user.id, name: r.nurse.user.name, phone: r.nurse.user.phone } : null,
      };
    }

    if (entityType === 'SupportTicket') {
      const t = await prisma.supportTicket.findUnique({
        where: { id: entityId },
        include: { user: { select: { id: true, name: true, phone: true, email: true, role: true, createdAt: true } } },
      });
      if (!t) return { missing: true, entityType };
      return {
        entityType,
        ticket: {
          id: t.id,
          reference: t.ticketNumber,
          subject: t.subject,
          status: t.status,
          priority: t.priority,
          category: t.category,
          bookingId: t.bookingId,
          createdAt: t.createdAt.toISOString(),
        },
        patient: t.user
          ? { userId: t.user.id, name: t.user.name, phone: t.user.phone, email: t.user.email, role: t.user.role, memberSince: t.user.createdAt.toISOString() }
          : null,
      };
    }

    if (entityType === 'User') {
      const u = await prisma.user.findUnique({
        where: { id: entityId },
        select: { id: true, name: true, phone: true, email: true, role: true, createdAt: true },
      });
      if (!u) return { missing: true, entityType };
      return {
        entityType,
        patient: { userId: u.id, name: u.name, phone: u.phone, email: u.email, role: u.role, memberSince: u.createdAt.toISOString() },
      };
    }

    if (entityType === 'CrmLead') {
      const l = await prisma.crmLead.findUnique({
        where: { id: entityId },
        include: { user: { select: { id: true, name: true, phone: true, email: true, role: true, createdAt: true } } },
      });
      if (!l) return { missing: true, entityType };
      return {
        entityType,
        lead: {
          id: l.id,
          status: l.status,
          trigger: l.trigger,
          temperature: l.temperature,
          serviceLabel: l.serviceLabel,
          lastStep: l.lastStep,
          estimatedValue: l.estimatedValue != null ? Number(l.estimatedValue) : null,
          createdAt: l.createdAt.toISOString(),
        },
        patient: l.user
          ? { userId: l.user.id, name: l.user.name, phone: l.user.phone, email: l.user.email, role: l.user.role, memberSince: l.user.createdAt.toISOString() }
          : { userId: '', name: l.name, phone: l.phone, email: l.email },
      };
    }
  } catch (error) {
    logger.warn(`[admin-notify] Related record for ${entityType}:${entityId} failed: ${(error as Error).message}`);
  }

  return { entityType, entityId };
}

// ─── Read state ──────────────────────────────────────────────────────────────

/// Every device and tab one admin is signed in on.
export const adminUserRoom = (userId: string) => `admin-notify:user:${userId}`;

/**
 * Tells this admin's other devices that their read or starred state changed.
 *
 * Read state is per admin, not per device: reading a booking alert on the
 * laptop should clear it from the phone's badge too, without a reload. The
 * payload only says what changed; each client refetches its own counts.
 */
function broadcastState(userId: string, change: { ids?: string[]; all?: boolean; read?: boolean; important?: boolean }) {
  try {
    getIO().to(adminUserRoom(userId)).emit('admin:notification-state', change);
  } catch {
    // No socket server (scripts, tests): the next load shows the right state.
  }
}

export async function markRead(userId: string, ids: string[], read: boolean) {
  const unique = [...new Set(ids)].filter(Boolean);
  if (!unique.length) return { updated: 0 };

  const readAt = read ? new Date() : null;
  await prisma.$transaction(
    unique.map((notificationId) =>
      prisma.adminNotificationState.upsert({
        where: { notificationId_userId: { notificationId, userId } },
        create: { notificationId, userId, readAt },
        update: { readAt },
      }),
    ),
  );
  broadcastState(userId, { ids: unique, read });
  return { updated: unique.length };
}

/**
 * Marks everything this admin can see as read.
 *
 * Done as one insert of the missing rows plus one update of the existing ones,
 * rather than an upsert per notification: an inbox that has accumulated
 * thousands of notifications would otherwise take one query each.
 */
export async function markAllRead(userId: string, role: string) {
  const now = new Date();

  const unreadIds = await prisma.adminNotification.findMany({
    where: { AND: [{ audience: { has: role } }, unreadFor(userId)] },
    select: { id: true },
  });
  if (!unreadIds.length) return { updated: 0 };

  const ids = unreadIds.map((r) => r.id);
  const existing = await prisma.adminNotificationState.findMany({
    where: { userId, notificationId: { in: ids } },
    select: { notificationId: true },
  });
  const have = new Set(existing.map((e) => e.notificationId));

  await prisma.$transaction([
    prisma.adminNotificationState.createMany({
      data: ids.filter((id) => !have.has(id)).map((notificationId) => ({ notificationId, userId, readAt: now })),
      skipDuplicates: true,
    }),
    prisma.adminNotificationState.updateMany({
      where: { userId, notificationId: { in: [...have] } },
      data: { readAt: now },
    }),
  ]);

  broadcastState(userId, { all: true, read: true });
  return { updated: ids.length };
}

/**
 * Deletes notifications for everyone (they are shared, so this is a super-admin
 * action). Either the given ids, or everything matching a list filter — the
 * same tab / type / priority / search / date the inbox is showing. Read and
 * star states and delivery logs go with them (cascade).
 */
export async function deleteNotifications(
  userId: string,
  role: string,
  target: { ids?: string[]; filters?: ListFilters },
) {
  let where: Prisma.AdminNotificationWhereInput;
  if (target.ids?.length) {
    where = { AND: [{ audience: { has: role } }, { id: { in: [...new Set(target.ids)] } }] };
  } else if (target.filters) {
    const f = target.filters;
    const and: Prisma.AdminNotificationWhereInput[] = [scopeWhere(role, f)];
    if (f.tab === 'unread') and.push(unreadFor(userId));
    if (f.tab === 'important') and.push(importantFor(userId));
    if (f.category) and.push({ category: f.category });
    if (f.priority) and.push({ priority: f.priority });
    where = { AND: and };
  } else {
    return { deleted: 0 };
  }
  const { count } = await prisma.adminNotification.deleteMany({ where });
  broadcastState(userId, { all: true });
  return { deleted: count };
}

export async function setImportant(userId: string, ids: string[], important: boolean) {
  const unique = [...new Set(ids)].filter(Boolean);
  await prisma.$transaction(
    unique.map((notificationId) =>
      prisma.adminNotificationState.upsert({
        where: { notificationId_userId: { notificationId, userId } },
        create: { notificationId, userId, important },
        update: { important },
      }),
    ),
  );
  broadcastState(userId, { ids: unique, important });
  return { updated: unique.length };
}

// ─── Export ──────────────────────────────────────────────────────────────────

/// The current filtered list as CSV, capped so an export cannot take the API down.
export async function exportCsv(userId: string, role: string, filters: ListFilters) {
  const result = await listNotifications(userId, role, { ...filters, page: 1, pageSize: 100 });
  const rows = [...result.items];

  // Page through the rest, up to a hard ceiling.
  for (let page = 2; page <= Math.min(result.totalPages, 50); page++) {
    const next = await listNotifications(userId, role, { ...filters, page, pageSize: 100 });
    rows.push(...next.items);
  }

  const cell = (v: unknown) => {
    const s = v == null ? '' : String(v);
    // Leading formula characters are neutralised so a notification text cannot
    // run as a formula when the file is opened in a spreadsheet.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };

  const header = ['Time', 'Category', 'Priority', 'Title', 'Message', 'Reference', 'Status', 'Important'];
  const lines = rows.map((r) =>
    [r.createdAt, r.category, r.priority, r.title, r.message, r.reference, r.read ? 'Read' : 'Unread', r.important ? 'Yes' : 'No']
      .map(cell)
      .join(','),
  );
  return [header.map(cell).join(','), ...lines].join('\r\n');
}

// ─── Delivery logs ───────────────────────────────────────────────────────────

export async function listDeliveries(filters: {
  channel?: NotificationChannel;
  status?: NotificationDeliveryStatus;
  search?: string;
  from?: Date;
  page?: number;
  pageSize?: number;
}) {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 10));

  const where: Prisma.NotificationDeliveryWhereInput = {};
  if (filters.channel) where.channel = filters.channel;
  if (filters.status) where.status = filters.status;
  if (filters.from) where.createdAt = { gte: filters.from };
  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.notification = {
      OR: [
        { title: { contains: q, mode: 'insensitive' } },
        { reference: { contains: q, mode: 'insensitive' } },
      ],
    };
  }

  const [rows, total, byStatus] = await Promise.all([
    prisma.notificationDelivery.findMany({
      where,
      include: { notification: { select: { id: true, title: true, eventKey: true, reference: true } } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.notificationDelivery.count({ where }),
    prisma.notificationDelivery.groupBy({ by: ['status'], where, _count: { _all: true } }),
  ]);

  return {
    items: rows.map((d) => ({
      id: d.id,
      notificationId: d.notificationId,
      event: EVENTS_BY_KEY.get(d.notification.eventKey)?.label ?? d.notification.eventKey,
      title: d.notification.title,
      reference: d.notification.reference,
      channel: d.channel,
      recipient: NOTIFY_ROLES.find((r) => r.value === d.recipient)?.label ?? d.recipient,
      status: d.status,
      detail: d.detail,
      createdAt: d.createdAt.toISOString(),
    })),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    counts: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
  };
}

// ─── Test ────────────────────────────────────────────────────────────────────

/**
 * Sends a test through one event's current routing.
 *
 * Uses the chosen event's priority, channels and recipients, so what arrives is
 * exactly what a real occurrence would produce, but it is always raised under
 * the test event so it cannot be mistaken for a real booking or payment.
 */
export async function sendTest(eventKey: string) {
  const target = await settingFor(eventKey);
  if (!target) throw new NotFoundError('Unknown notification event.');

  const created = await prisma.adminNotification.create({
    data: {
      eventKey: 'system.test',
      category: AdminNotificationCategory.SYSTEM,
      priority: target.priority,
      title: `Test: ${target.label}`,
      message: `This is a test of the "${target.label}" notification. If you can see it, in-app delivery works.`,
      data: { testedEvent: eventKey } as Prisma.InputJsonValue,
      audience: target.notifyRoles,
    },
  });

  await deliver(created, { ...target, enabled: true });
  return toClient(created, null);
}

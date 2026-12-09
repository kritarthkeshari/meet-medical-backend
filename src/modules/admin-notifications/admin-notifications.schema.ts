import { z } from 'zod';
import {
  AdminNotificationCategory,
  AdminNotificationPriority,
  NotificationChannel,
  NotificationDeliveryStatus,
} from '@prisma/client';

const listQuery = z.object({
  tab: z.enum(['all', 'unread', 'important']).optional(),
  category: z.nativeEnum(AdminNotificationCategory).optional(),
  priority: z.nativeEnum(AdminNotificationPriority).optional(),
  search: z.string().max(200).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export const listSchema = z.object({ query: listQuery });

export const idSchema = z.object({
  params: z.object({ id: z.string().uuid('Valid notification id required') }),
});

export const idsSchema = z.object({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1, 'Choose at least one notification.').max(500),
  }),
});

/// Bulk delete: the ticked ids, or everything matching the inbox filter.
export const deleteSchema = z.object({
  body: z
    .object({
      ids: z.array(z.string().uuid()).min(1).max(1000).optional(),
      filter: listQuery.omit({ page: true, pageSize: true }).optional(),
    })
    .refine((b) => !!b.ids?.length || !!b.filter, { message: 'Choose notifications to delete.' }),
});

export const readSchema = z.object({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1).max(500),
    read: z.boolean(),
  }),
});

export const importantSchema = z.object({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1).max(500),
    important: z.boolean(),
  }),
});

export const eventSettingSchema = z.object({
  params: z.object({ key: z.string().min(1).max(80) }),
  body: z.object({
    enabled: z.boolean().optional(),
    priority: z.nativeEnum(AdminNotificationPriority).optional(),
    channels: z.array(z.nativeEnum(NotificationChannel)).max(4).optional(),
    notifyRoles: z.array(z.string().max(40)).max(10).optional(),
  }),
});

export const channelSchema = z.object({
  params: z.object({ channel: z.nativeEnum(NotificationChannel) }),
  body: z.object({ enabled: z.boolean() }),
});

export const deliveriesSchema = z.object({
  query: z.object({
    channel: z.nativeEnum(NotificationChannel).optional(),
    status: z.nativeEnum(NotificationDeliveryStatus).optional(),
    search: z.string().max(200).optional(),
    from: z.coerce.date().optional(),
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

export const pushSubscribeSchema = z.object({
  body: z.object({
    endpoint: z.string().url().max(2000),
    keys: z.object({ p256dh: z.string().min(10).max(300), auth: z.string().min(8).max(100) }),
    userAgent: z.string().max(500).optional(),
  }),
});

export const pushUnsubscribeSchema = z.object({
  body: z.object({ endpoint: z.string().url().max(2000) }),
});

export const testSchema = z.object({
  body: z.object({ eventKey: z.string().min(1).max(80) }),
});

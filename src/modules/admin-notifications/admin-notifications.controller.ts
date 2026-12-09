import { NextFunction, Request, Response } from 'express';
import {
  AdminNotificationCategory,
  AdminNotificationPriority,
  NotificationChannel,
  NotificationDeliveryStatus,
} from '@prisma/client';
import * as service from './admin-notifications.service';
import * as push from './admin-push.service';
import type { ListFilters } from './admin-notifications.service';

/**
 * Every handler reads the caller from `req.user`, never from the body or the
 * query. Read state is per admin, and a request that could name whose inbox it
 * was changing could change anybody's.
 */

function who(req: Request) {
  return { userId: req.user!.id, role: req.user!.role as string };
}

function filtersFrom(req: Request): ListFilters {
  const q = req.query as Record<string, string | undefined>;
  return {
    tab: q.tab as ListFilters['tab'],
    category: q.category as AdminNotificationCategory | undefined,
    priority: q.priority as AdminNotificationPriority | undefined,
    search: q.search,
    from: q.from ? new Date(q.from) : undefined,
    to: q.to ? new Date(q.to) : undefined,
    page: q.page ? Number(q.page) : undefined,
    pageSize: q.pageSize ? Number(q.pageSize) : undefined,
  };
}

const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

export const list = handle(async (req, res) => {
  const { userId, role } = who(req);
  const data = await service.listNotifications(userId, role, filtersFrom(req));
  res.status(200).json({ status: 'success', data });
});

export const unreadCount = handle(async (req, res) => {
  const { userId, role } = who(req);
  res.status(200).json({ status: 'success', data: { unread: await service.unreadCount(userId, role) } });
});

export const detail = handle(async (req, res) => {
  const { userId, role } = who(req);
  const data = await service.getNotification(userId, role, req.params.id);
  res.status(200).json({ status: 'success', data });
});

export const markRead = handle(async (req, res) => {
  const { userId } = who(req);
  const data = await service.markRead(userId, req.body.ids, req.body.read);
  res.status(200).json({ status: 'success', data });
});

export const markAllRead = handle(async (req, res) => {
  const { userId, role } = who(req);
  const data = await service.markAllRead(userId, role);
  res.status(200).json({ status: 'success', data });
});

export const remove = handle(async (req, res) => {
  const { userId, role } = who(req);
  const f = req.body.filter as Record<string, string | undefined> | undefined;
  const data = await service.deleteNotifications(userId, role, {
    ids: req.body.ids,
    filters: f
      ? {
          tab: f.tab as ListFilters['tab'],
          category: f.category as AdminNotificationCategory | undefined,
          priority: f.priority as AdminNotificationPriority | undefined,
          search: f.search,
          from: f.from ? new Date(f.from) : undefined,
          to: f.to ? new Date(f.to) : undefined,
        }
      : undefined,
  });
  res.status(200).json({ status: 'success', data });
});

export const setImportant = handle(async (req, res) => {
  const { userId } = who(req);
  const data = await service.setImportant(userId, req.body.ids, req.body.important);
  res.status(200).json({ status: 'success', data });
});

export const exportCsv = handle(async (req, res) => {
  const { userId, role } = who(req);
  const csv = await service.exportCsv(userId, role, filtersFrom(req));
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="docnity-notifications-${stamp}.csv"`);
  // A byte-order mark, so Excel opens the rupee sign and names correctly.
  res.status(200).send(`﻿${csv}`);
});

export const listEventSettings = handle(async (_req, res) => {
  res.status(200).json({ status: 'success', data: await service.listEventSettings() });
});

export const updateEventSetting = handle(async (req, res) => {
  const data = await service.updateEventSetting(req.params.key, req.body);
  res.status(200).json({ status: 'success', data });
});

export const resetEventSettings = handle(async (_req, res) => {
  res.status(200).json({ status: 'success', data: await service.resetEventSettings() });
});

export const listChannels = handle(async (_req, res) => {
  res.status(200).json({ status: 'success', data: await service.listChannels() });
});

export const updateChannel = handle(async (req, res) => {
  const data = await service.updateChannel(req.params.channel as NotificationChannel, req.body.enabled);
  res.status(200).json({ status: 'success', data });
});

export const listDeliveries = handle(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const data = await service.listDeliveries({
    channel: q.channel as NotificationChannel | undefined,
    status: q.status as NotificationDeliveryStatus | undefined,
    search: q.search,
    from: q.from ? new Date(q.from) : undefined,
    page: q.page ? Number(q.page) : undefined,
    pageSize: q.pageSize ? Number(q.pageSize) : undefined,
  });
  res.status(200).json({ status: 'success', data });
});

// ── Web push ─────────────────────────────────────────────────────────────────

export const pushPublicKey = handle(async (_req, res) => {
  res.status(200).json({ status: 'success', data: push.publicKey() });
});

export const pushSubscribe = handle(async (req, res) => {
  const data = await push.subscribe(who(req).userId, req.body);
  res.status(201).json({ status: 'success', data });
});

export const pushUnsubscribe = handle(async (req, res) => {
  const data = await push.unsubscribe(who(req).userId, req.body.endpoint);
  res.status(200).json({ status: 'success', data });
});

export const pushDevices = handle(async (req, res) => {
  res.status(200).json({ status: 'success', data: await push.listForUser(who(req).userId) });
});

export const sendTest = handle(async (req, res) => {
  const data = await service.sendTest(req.body.eventKey);
  res.status(201).json({ status: 'success', data });
});

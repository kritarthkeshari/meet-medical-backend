import type { Request, Response } from 'express';
import { Prisma, Role } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { MODULES, findRule } from './modules';

/**
 * Admin-panel audit trail and presence.
 *
 * - LOGIN:  an ADMIN or TEAM_MEMBER signed in.
 * - ACTION: they changed something through an admin endpoint (any non-GET),
 *           with the HTTP status it ended with.
 * - DENIED: a team member tried something their role does not allow.
 * Every authenticated request also refreshes users.lastActiveAt (at most once
 * a minute per person), which is what "last active" shows.
 *
 * Recording never blocks or fails the request it describes.
 */
export const PANEL_ROLES: Role[] = [Role.ADMIN, Role.TEAM_MEMBER];
export type ActivityType = 'LOGIN' | 'ACTION' | 'DENIED';

const clip = (v: string | undefined | null, n: number) => (v ? v.slice(0, n) : null);
const cleanPath = (url: string) => url.split('?')[0].replace(/\/+$/, '') || '/';

function moduleOf(method: string, path: string): string | null {
  const rule = findRule(method, path);
  if (rule) return rule.modules[0];
  if (/^\/api\/v1\/admin\/system(\/|$)/.test(path)) return 'system';
  if (/^\/api\/v1\/admin\/access(\/|$)/.test(path)) return 'access';
  return null;
}

const MODULE_LABEL: Record<string, string> = {
  ...Object.fromEntries(MODULES.map((m) => [m.key, m.label])),
  system: 'System Control',
  access: 'Roles & Access',
};
const VERB: Record<string, string> = { POST: 'Created or ran an action in', PUT: 'Updated', PATCH: 'Updated', DELETE: 'Deleted from' };

export function describe(method: string, module: string | null, type: ActivityType): string {
  const label = module ? MODULE_LABEL[module] ?? module : 'the admin panel';
  if (type === 'DENIED') return `Was refused ${method === 'GET' ? 'access to' : 'a change in'} ${label}`;
  return `${VERB[method] ?? method} ${label}`;
}

function write(data: Prisma.AdminActivityUncheckedCreateInput) {
  prisma.adminActivity.create({ data }).catch((error) => {
    logger.warn(`Could not record admin activity: ${(error as Error).message}`);
  });
}

export function recordLogin(userId: string, role: Role, req: Request): void {
  if (!PANEL_ROLES.includes(role)) return;
  write({
    userId, type: 'LOGIN', summary: 'Signed in',
    ip: clip(req.ip, 64), userAgent: clip(req.headers['user-agent'], 300),
  });
}

/**
 * Called from restrictTo() for ADMIN-reachable routes. Records changes (when the
 * response finishes, so the outcome is known) and refused attempts. Reads and
 * personal actions (marking notifications read, push registration) are skipped.
 */
export function recordAdminRequest(req: Request, res: Response, outcome: 'ALLOWED' | 'DENIED'): void {
  const user = req.user;
  if (!user || !PANEL_ROLES.includes(user.accountRole ?? user.role)) return;
  if (res.locals.adminActivityRecorded) return;
  res.locals.adminActivityRecorded = true;

  const method = req.method.toUpperCase();
  const path = cleanPath(req.originalUrl);
  const personal = /\/admin\/notifications\/(read|read-all|push\/)|\/support\/agents\/me/.test(path);
  if (outcome === 'ALLOWED' && (method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || personal)) return;

  const module = moduleOf(method, path);
  const base = {
    userId: user.id, method, path: clip(path, 300), module,
    ip: clip(req.ip, 64), userAgent: clip(req.headers['user-agent'], 300),
  };
  if (outcome === 'DENIED') {
    write({ ...base, type: 'DENIED', status: 403, summary: describe(method, module, 'DENIED') });
    return;
  }
  res.on('finish', () => {
    write({ ...base, type: 'ACTION', status: res.statusCode, summary: describe(method, module, 'ACTION') });
  });
}

// ------------------------------------------------------------------ presence

const lastTouched = new Map<string, number>();
const TOUCH_EVERY_MS = 60_000;

/** Keeps users.lastActiveAt fresh for admin-panel users, at most once a minute each. */
export function touchLastActive(userId: string, role: Role): void {
  if (!PANEL_ROLES.includes(role)) return;
  const now = Date.now();
  if ((lastTouched.get(userId) ?? 0) > now - TOUCH_EVERY_MS) return;
  lastTouched.set(userId, now);
  if (lastTouched.size > 5000) lastTouched.clear();
  prisma.user.update({ where: { id: userId }, data: { lastActiveAt: new Date(now) } }).catch(() => undefined);
}

// ------------------------------------------------------------------ reads

/** Latest sign-in per user. */
export async function lastLogins(userIds: string[]): Promise<Map<string, Date>> {
  if (!userIds.length) return new Map();
  const rows = await prisma.adminActivity.groupBy({
    by: ['userId'],
    where: { userId: { in: userIds }, type: 'LOGIN' },
    _max: { createdAt: true },
  });
  return new Map(rows.filter((r) => r._max.createdAt).map((r) => [r.userId, r._max.createdAt!]));
}

const activitySelect = {
  id: true, type: true, method: true, path: true, module: true, status: true, summary: true,
  ip: true, userAgent: true, createdAt: true,
  user: { select: { id: true, name: true, role: true, accessRole: { select: { name: true } } } },
} satisfies Prisma.AdminActivitySelect;

export async function listActivity(filter: {
  userId?: string; type?: ActivityType; module?: string; before?: Date; limit?: number;
}) {
  const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
  const rows = await prisma.adminActivity.findMany({
    where: {
      ...(filter.userId && { userId: filter.userId }),
      ...(filter.type && { type: filter.type }),
      ...(filter.module && { module: filter.module }),
      ...(filter.before && { createdAt: { lt: filter.before } }),
    },
    orderBy: { createdAt: 'desc' },
    take: limit + 1,
    select: activitySelect,
  });
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  return { items, nextBefore: hasMore ? items[items.length - 1].createdAt.toISOString() : null };
}

/** Headline numbers for the Roles & Access screen. */
export async function activitySummary() {
  const dayAgo = new Date(Date.now() - 24 * 3600_000);
  const [changes, denied, logins] = await Promise.all([
    prisma.adminActivity.count({ where: { type: 'ACTION', createdAt: { gte: dayAgo } } }),
    prisma.adminActivity.count({ where: { type: 'DENIED', createdAt: { gte: dayAgo } } }),
    prisma.adminActivity.count({ where: { type: 'LOGIN', createdAt: { gte: dayAgo } } }),
  ]);
  return { last24h: { changes, denied, logins } };
}

/**
 * "View & edit" is full write access (create, edit, link, unlink); deleting is
 * a separate per-role grant with an optional per-member daily cap.
 */
type Usage = Map<string, number>;
const usage: Usage = new Map();
const key = (userId: unknown, day: unknown) => `${userId}|${(day as Date).toISOString().slice(0, 10)}`;

// An in-memory stand-in for admin_delete_usage that follows the SQL in
// delete-quota.ts: values are [userId, day, n, n, n, limit] for the reserve
// and [n, userId, day] for the release.
jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    $queryRaw: jest.fn(async (sql: { values: unknown[] }) => {
      const [userId, day, n, , , limit] = sql.values as [string, Date, number, number, number, number];
      const k = key(userId, day);
      const current = usage.get(k);
      if (current === undefined) { usage.set(k, n); return [{ count: n }]; }
      if (current + n > limit) return [];
      usage.set(k, current + n);
      return [{ count: current + n }];
    }),
    $executeRaw: jest.fn(async (sql: { values: unknown[] }) => {
      const [n, userId, day] = sql.values as [number, string, Date];
      const k = key(userId, day);
      usage.set(k, Math.max(0, (usage.get(k) ?? 0) - n));
      return 1;
    }),
    adminDeleteUsage: {
      findUnique: jest.fn(async ({ where }: { where: { userId_day: { userId: string; day: Date } } }) => {
        const count = usage.get(key(where.userId_day.userId, where.userId_day.day));
        return count === undefined ? null : { count };
      }),
    },
  },
}));
jest.mock('../../src/modules/access-control/activity.service', () => ({
  recordAdminRequest: jest.fn(),
  touchLastActive: jest.fn(),
}));
jest.mock('../../src/config/socket', () => ({ disconnectTeamSockets: jest.fn() }));

import { EventEmitter } from 'events';
import type { NextFunction, Request, Response } from 'express';
import { Role } from '@prisma/client';
import { restrictTo } from '../../src/middleware/auth.middleware';
import { decide, deleteCount, normalizeDeleteGrant, normalizePermissions, type DeleteGrant } from '../../src/modules/access-control/modules';
import { DeleteLimitError, quotaDay, reserveDeletes } from '../../src/modules/access-control/delete-quota';
import { recordAdminRequest } from '../../src/modules/access-control/activity.service';

const r = (method: string, path: string, body: unknown = {}) => ({ method, path, body });
const editor = normalizePermissions({ website: 'WRITE', locations: 'WRITE', services: 'READ' });
const NO: DeleteGrant = { canDelete: false, dailyDeleteLimit: null };
const YES: DeleteGrant = { canDelete: true, dailyDeleteLimit: null };

beforeEach(() => usage.clear());

describe('View & edit is full write access', () => {
  it('lets a View & edit member unlink services and areas from a custom page', () => {
    // The page editor unlinks by saving the page without the service / areas.
    expect(decide(r('PATCH', '/api/v1/website/pages/p1', { serviceId: null, locationIds: [] }), editor, NO))
      .toMatchObject({ allowed: true, module: 'website', level: 'WRITE' });
    // Linked pages are replaced the same way.
    expect(decide(r('PATCH', '/api/v1/website/pages/p1', { relatedPageIds: [] }), editor, NO)).toMatchObject({ allowed: true });
    // Which areas a service runs in is a PUT of the new set (Locations module).
    expect(decide(r('PUT', '/api/v1/locations/admin/services/s1', { locations: [] }), editor, NO)).toMatchObject({ allowed: true, module: 'locations' });
  });

  it('lets View & edit create and edit, and run non-delete bulk actions', () => {
    for (const q of [
      r('POST', '/api/v1/website/pages'),
      r('PATCH', '/api/v1/blog/posts/b1'),
      r('POST', '/api/v1/website/pages/p1/unpublish'),
      r('POST', '/api/v1/website/pages/bulk', { action: 'NOINDEX', ids: ['a'] }),
      r('PUT', '/api/v1/website/footer-links'),
    ]) expect(decide(q, editor, NO)).toMatchObject({ allowed: true });
  });
});

describe('the delete grant', () => {
  const deletes = [
    r('DELETE', '/api/v1/website/pages/p1'),
    r('DELETE', '/api/v1/website/pages/p1/permanent'),
    r('POST', '/api/v1/website/pages/bulk', { action: 'DELETE', ids: ['a', 'b'] }),
    r('DELETE', '/api/v1/blog/posts/b1'),
  ];

  it('refuses deletes without the grant', () => {
    for (const q of deletes) {
      const d = decide(q, editor, NO);
      expect(d).toMatchObject({ allowed: false, reason: 'DELETE' });
      expect(d.allowed === false && d.message).toMatch(/cannot delete/);
    }
  });

  it('allows deletes with the grant, in modules the role can edit', () => {
    for (const q of deletes) expect(decide(q, editor, YES)).toMatchObject({ allowed: true, module: 'website', level: 'DELETE' });
  });

  it('still needs View & edit on the module to delete there', () => {
    expect(decide(r('DELETE', '/api/v1/app-services/x'), editor, YES)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
    expect(decide(r('DELETE', '/api/v1/admin/users/x'), editor, YES)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
  });

  it('keeps System Control and Roles & Access super admin only, even with the grant', () => {
    expect(decide(r('DELETE', '/api/v1/admin/access/roles/x'), editor, YES)).toMatchObject({ allowed: false, reason: 'ADMIN_ONLY' });
    expect(decide(r('DELETE', '/api/v1/admin/system/fees/x'), editor, YES)).toMatchObject({ allowed: false, reason: 'ADMIN_ONLY' });
  });

  it('stores a cap only while deleting is allowed, and only a positive whole number', () => {
    expect(normalizeDeleteGrant({ canDelete: true, dailyDeleteLimit: 5 })).toEqual({ canDelete: true, dailyDeleteLimit: 5 });
    expect(normalizeDeleteGrant({ canDelete: true, dailyDeleteLimit: null })).toEqual(YES);
    expect(normalizeDeleteGrant({ canDelete: true, dailyDeleteLimit: 0 })).toEqual(YES);
    expect(normalizeDeleteGrant({ canDelete: false, dailyDeleteLimit: 5 })).toEqual(NO);
    expect(normalizeDeleteGrant(null)).toEqual(NO);
  });

  it('counts each record of a bulk delete', () => {
    expect(deleteCount({ body: { ids: ['a', 'b', 'c'] } })).toBe(3);
    expect(deleteCount({ body: { keys: ['a', 'b'] } })).toBe(2);
    expect(deleteCount({ body: {} })).toBe(1);
  });
});

describe('the daily delete limit', () => {
  const capped: DeleteGrant = { canDelete: true, dailyDeleteLimit: 2 };
  const day1 = new Date('2026-11-17T10:00:00Z');

  it('uses the IST calendar day', () => {
    expect(quotaDay(new Date('2026-11-17T18:29:00Z')).toISOString()).toBe('2026-11-17T00:00:00.000Z');
    expect(quotaDay(new Date('2026-11-17T18:31:00Z')).toISOString()).toBe('2026-11-18T00:00:00.000Z'); // 00:01 IST
  });

  it('refuses deletes past the limit with a clear message, until the next day', async () => {
    await reserveDeletes('u1', capped, 1, day1);
    await reserveDeletes('u1', capped, 1, day1);
    await expect(reserveDeletes('u1', capped, 1, day1)).rejects.toThrow(/reached your limit of 2 deletions for today/);
    await expect(reserveDeletes('u1', capped, 1, day1)).rejects.toBeInstanceOf(DeleteLimitError);
    // Another member has their own count; the next day starts again.
    await expect(reserveDeletes('u2', capped, 2, day1)).resolves.toBeInstanceOf(Function);
    await expect(reserveDeletes('u1', capped, 1, new Date('2026-11-18T10:00:00Z'))).resolves.toBeInstanceOf(Function);
  });

  it('refuses a bulk delete that would cross the limit, and one bigger than it', async () => {
    await reserveDeletes('u1', capped, 1, day1);
    await expect(reserveDeletes('u1', capped, 2, day1)).rejects.toThrow(/1 of your 2 daily deletions remain/);
    await expect(reserveDeletes('u3', capped, 3, day1)).rejects.toThrow(/cannot delete 3 at once/);
  });

  it('gives back the reservation of a delete that failed', async () => {
    const release = await reserveDeletes('u1', capped, 2, day1);
    await release();
    await release(); // only once
    await expect(reserveDeletes('u1', capped, 2, day1)).resolves.toBeInstanceOf(Function);
  });

  it('stores nothing when there is no limit', async () => {
    for (let i = 0; i < 50; i++) await reserveDeletes('u1', YES, 1, day1);
    expect(usage.size).toBe(0);
  });
});

describe('restrictTo for team members (request flow)', () => {
  const guard = restrictTo(Role.ADMIN);

  function call(method: string, url: string, grant: DeleteGrant, body: unknown = {}) {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, locals: {} }) as unknown as Response & EventEmitter;
    const req = {
      method, originalUrl: url, body,
      user: { id: 'member', phone: null, role: Role.TEAM_MEMBER, accountRole: Role.TEAM_MEMBER, access: { roleId: 'r', roleName: 'Editor', permissions: editor, delete: grant } },
    } as unknown as Request;
    return new Promise<{ error?: Error & { code?: string; statusCode?: number }; req: Request; res: typeof res }>((resolve) => {
      guard(req, res, ((error?: Error) => resolve({ error: error as never, req, res })) as NextFunction);
    });
  }

  it('lets the unlink through as ADMIN', async () => {
    const { error, req } = await call('PATCH', '/api/v1/website/pages/p1', NO, { serviceId: null });
    expect(error).toBeUndefined();
    expect(req.user!.role).toBe(Role.ADMIN);
  });

  it('refuses a delete without the grant (403 ADMIN_DELETE_ONLY) and logs it', async () => {
    const { error } = await call('DELETE', '/api/v1/website/pages/p1', NO);
    expect(error).toMatchObject({ statusCode: 403, code: 'ADMIN_DELETE_ONLY' });
    expect(recordAdminRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'DENIED');
  });

  it('allows a granted delete, enforces the cap (403 DELETE_LIMIT_REACHED) and refunds failures', async () => {
    const one: DeleteGrant = { canDelete: true, dailyDeleteLimit: 1 };
    const first = await call('DELETE', '/api/v1/website/pages/p1', one);
    expect(first.error).toBeUndefined();
    const second = await call('DELETE', '/api/v1/website/pages/p2', one);
    expect(second.error).toMatchObject({ statusCode: 403, code: 'DELETE_LIMIT_REACHED' });

    // The first delete fails after all (e.g. 404): its slot comes back.
    first.res.statusCode = 404;
    first.res.emit('finish');
    await new Promise((done) => setImmediate(done));
    expect((await call('DELETE', '/api/v1/website/pages/p2', one)).error).toBeUndefined();
  });
});

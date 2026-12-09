import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import { Role } from '@prisma/client';

jest.mock('../../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'portal_test_secret', JWT_EXPIRES_IN: '1h' } }));
jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: {
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
  accessRole: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  adminPortal: { createMany: jest.fn(), findMany: jest.fn(), count: jest.fn(), upsert: jest.fn() },
} }));
jest.mock('../../src/config/socket', () => ({ disconnectTeamSockets: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }, logAudit: jest.fn() }));
jest.mock('../../src/utils/firebase', () => ({ verifyFirebaseToken: jest.fn() }));
jest.mock('../../src/modules/providers/provider-status', () => ({ signInRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/modules/notifications/notifications.service', () => ({ NotificationsService: { registerDeviceToken: jest.fn() } }));
jest.mock('../../src/modules/auth/phone-otp.service', () => ({ PhoneOtpService: {} }));
jest.mock('../../src/modules/access-control/activity.service', () => ({ touchLastActive: jest.fn(), recordAdminRequest: jest.fn(), lastLogins: jest.fn() }));
jest.mock('bcryptjs', () => ({ __esModule: true, default: { compare: jest.fn().mockResolvedValue(true) } }));

import prisma from '../../src/utils/prisma';
import { assertTeamPortal, newPortalHostname, normalizePortalHostname, requestPortal } from '../../src/modules/access-control/portal-policy';
import { authenticate } from '../../src/middleware/auth.middleware';
import { socketAuthMiddleware } from '../../src/middleware/socket.middleware';
import { AuthService } from '../../src/modules/auth/auth.service';
import { disconnectTeamSockets } from '../../src/config/socket';
import { createRole, updateRole } from '../../src/modules/access-control/access.service';

const host = 'editor.docnity.in';
const accessRole = { loginDomains: [host], permissions: { website: 'WRITE' } };
const user = { id: 'team', phone: '+919999999999', email: 'team@example.test', name: 'Editor', role: Role.TEAM_MEMBER, status: 'ACTIVE', passwordHash: 'hash', accessRole };
const token = (portalHost?: string) => jwt.sign({ userId: 'team', role: Role.TEAM_MEMBER, ...(portalHost && { portalHost }) }, 'portal_test_secret');

beforeEach(() => { jest.clearAllMocks(); });

describe('portal policy', () => {
  it('matches exact domains, allows server verification, and refuses header overrides', () => {
    expect(assertTeamPortal(accessRole, { origin: `https://${host}` }, host)).toBe(host);
    expect(assertTeamPortal(accessRole, { 'x-admin-portal-host': host }, host)).toBe(host);
    expect(requestPortal({ origin: 'https://support.docnity.in', 'x-admin-portal-host': host })).toBeNull();
  });
  it.each(['https://support.docnity.in', 'https://editor.docnity.in.evil.test', 'null', 'https://editor.docnity.in/path', 'http://editor.docnity.in'])('denies origin %s', (origin) => {
    expect(() => assertTeamPortal(accessRole, { origin }, host)).toThrow(/cannot sign in/);
  });
  it('denies unassigned, malformed, revoked and empty-permission roles', () => {
    for (const role of [null, { ...accessRole, loginDomains: [] }, { ...accessRole, permissions: {} }]) {
      expect(() => assertTeamPortal(role, { origin: `https://${host}` }, host)).toThrow();
    }
    expect(() => assertTeamPortal(accessRole, {}, host)).toThrow();
    expect(() => assertTeamPortal(accessRole, { origin: `https://${host}` }, 'support.docnity.in')).toThrow();
  });
  it.each(['*.docnity.in', 'https://editor.docnity.in', 'editor.docnity.in:443', 'editor.docnity.in/'])('rejects hostname %s', (value) => {
    expect(normalizePortalHostname(value)).toBeNull();
  });
  it('registers only subdomains of the managed base and excludes public service names', () => {
    expect(newPortalHostname('Finance')).toBe('finance.docnity.in');
    expect(newPortalHostname('finance.docnity.in')).toBe('finance.docnity.in');
    for (const name of ['care', 'api', 'www', 'evil.test', '*.docnity.in', 'a.b.docnity.in', 'https://editor.docnity.in']) {
      expect(() => newPortalHostname(name)).toThrow();
    }
  });
});

describe('password sign-in', () => {
  it('issues a signed portal-scoped token only on an assigned portal', async () => {
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(user);
    const result = await AuthService.login(user.email, 'password', undefined, undefined, { origin: `https://${host}` });
    expect(jwt.verify(result.token, 'portal_test_secret')).toMatchObject({ userId: 'team', portalHost: host });
  });
  it('refuses valid credentials on another portal or without portal context', async () => {
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(user);
    await expect(AuthService.login(user.email, 'password', undefined, undefined, { origin: 'https://support.docnity.in' })).rejects.toMatchObject({ statusCode: 403, code: 'PORTAL_ACCESS_DENIED' });
    await expect(AuthService.login(user.email, 'password')).rejects.toThrow(/cannot sign in/);
  });
  it('preserves patient and super admin sign-in', async () => {
    for (const role of [Role.PATIENT, Role.ADMIN]) {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ ...user, role });
      const result = await AuthService.login(user.email, 'password');
      expect(jwt.verify(result.token, 'portal_test_secret')).not.toHaveProperty('portalHost');
    }
  });
});

describe('protected API access', () => {
  async function check(headers: Record<string, string>, currentUser = user) {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(currentUser);
    const req = { headers } as unknown as Request;
    const next = jest.fn();
    await authenticate(req, {} as Response, next);
    return { req, next };
  }
  it('accepts the signed portal and rejects a token copied to another portal', async () => {
    const authorization = `Bearer ${token(host)}`;
    expect((await check({ authorization, origin: `https://${host}` })).next).toHaveBeenCalledWith();
    expect((await check({ authorization, origin: 'https://support.docnity.in' })).next).toHaveBeenCalledWith(expect.objectContaining({ code: 'PORTAL_ACCESS_DENIED' }));
  });
  it('rejects old unscoped tokens and rechecks current assignments', async () => {
    expect((await check({ authorization: `Bearer ${token()}`, origin: `https://${host}` })).next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    const revoked = { ...user, accessRole: { ...accessRole, loginDomains: [] } };
    expect((await check({ authorization: `Bearer ${token(host)}`, origin: `https://${host}` }, revoked)).next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });
});

describe('socket access', () => {
  it('refuses cross-portal connections and validates the correct portal', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(user);
    const socket = { id: 's', handshake: { auth: { token: token(host) }, headers: { origin: 'https://support.docnity.in' } }, data: {}, use: jest.fn() } as unknown as Socket;
    const denied = jest.fn(); await socketAuthMiddleware(socket, denied);
    expect(denied).toHaveBeenCalledWith(expect.any(Error));
    socket.handshake.headers.origin = `https://${host}`;
    const allowed = jest.fn(); await socketAuthMiddleware(socket, allowed);
    expect(allowed).toHaveBeenCalledWith();
    expect(socket.use).toHaveBeenCalled();
  });
});

describe('role assignments', () => {
  it('requires at least one registered domain', async () => {
    (prisma.accessRole.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.adminPortal.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.adminPortal.count as jest.Mock).mockResolvedValue(0);
    await expect(createRole('admin', { name: 'Editor', permissions: { website: 'WRITE' }, loginDomains: [] })).rejects.toThrow(/at least one/);
    await expect(createRole('admin', { name: 'Editor', permissions: { website: 'WRITE' }, loginDomains: ['unknown.docnity.in'] })).rejects.toThrow(/Register each/);
    expect(prisma.accessRole.create).not.toHaveBeenCalled();
  });
  it('saves normalized registered domains with the role', async () => {
    (prisma.accessRole.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.adminPortal.findMany as jest.Mock).mockResolvedValue([{ hostname: host }]);
    (prisma.adminPortal.count as jest.Mock).mockResolvedValue(1);
    (prisma.accessRole.create as jest.Mock).mockResolvedValue({ id: 'role', name: 'Editor', permissions: { website: 'WRITE' }, loginDomains: [host], members: [], _count: { members: 0 } });
    const result = await createRole('admin', { name: 'Editor', permissions: { website: 'WRITE' }, loginDomains: ['EDITOR.docnity.in', host] });
    expect(result.loginDomains).toEqual([host]);
    expect(prisma.accessRole.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ loginDomains: [host] }) }));
  });
});


test('role-domain changes disconnect existing live subscriptions', async () => {
  (prisma.accessRole.findUnique as jest.Mock).mockResolvedValue({ id: 'role', name: 'Editor' });
  (prisma.adminPortal.findMany as jest.Mock).mockResolvedValue([{ hostname: 'support.docnity.in' }]);
  (prisma.adminPortal.count as jest.Mock).mockResolvedValue(1);
  (prisma.accessRole.update as jest.Mock).mockResolvedValue({ id: 'role', name: 'Editor', permissions: { website: 'WRITE' }, loginDomains: ['support.docnity.in'], members: [{ id: 'team' }], _count: { members: 1 } });
  await updateRole('admin', 'role', { loginDomains: ['support.docnity.in'] });
  expect(disconnectTeamSockets).toHaveBeenCalledWith(['team']);
});


test('email-only team members can sign in on their assigned portal', async () => {
  (prisma.user.findFirst as jest.Mock).mockResolvedValue({ ...user, phone: null });
  const result = await AuthService.login(user.email, 'password', undefined, undefined, { origin: `https://${host}` });
  expect(result.user.phone).toBeNull();
  expect(jwt.verify(result.token, 'portal_test_secret')).toMatchObject({ userId: user.id, phone: null, portalHost: host });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...user, phone: null });
  const req = { headers: { authorization: `Bearer ${result.token}`, origin: `https://${host}` } } as unknown as Request;
  const next = jest.fn();
  await authenticate(req, {} as Response, next);
  expect(next).toHaveBeenCalledWith();
  expect(req.user?.phone).toBeNull();
});

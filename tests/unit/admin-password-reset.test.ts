import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import jwt from 'jsonwebtoken';

jest.mock('../../src/config', () => ({ __esModule: true, default: {
  JWT_SECRET: 'password_reset_test_secret',
  ADMIN_PASSWORD_RESET_LOCK_HASH: require('../../src/utils/admin-password-lock').hashUnlockPassword('x'),
} }));
jest.mock('../../src/utils/prisma', () => {
  const user = { findUnique: jest.fn(), updateMany: jest.fn() };
  const adminActivity = { create: jest.fn() };
  return { __esModule: true, default: { user, adminActivity, $transaction: jest.fn(async (fn) => fn({ user, adminActivity })) } };
});
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/modules/providers/provider-status', () => ({ signInRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/modules/access-control/activity.service', () => ({ touchLastActive: jest.fn(), recordAdminRequest: jest.fn() }));
jest.mock('bcryptjs', () => ({ __esModule: true, default: { hash: jest.fn().mockResolvedValue('new-password-hash') } }));

jest.mock('../../src/config/socket', () => ({ disconnectAdminSockets: jest.fn() }));
import { disconnectAdminSockets } from '../../src/config/socket';
import { authenticate, optionalAuth } from '../../src/middleware/auth.middleware';
import { socketAuthMiddleware } from '../../src/middleware/socket.middleware';
import { adminSessionBinding } from '../../src/utils/admin-session';
import config from '../../src/config';
import prisma from '../../src/utils/prisma';
import { hashUnlockPassword, verifyUnlockPassword, issueResetProof, readResetProof } from '../../src/utils/admin-password-lock';
import { unlockOwnPasswordReset, resetOwnPassword } from '../../src/modules/access-control/password-reset.service';

const admin = { id: 'admin', role: 'ADMIN', status: 'ACTIVE', passwordHash: 'old-password-hash', phone: null };
beforeEach(() => {
  jest.clearAllMocks();
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(admin);
  (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
});

test.each(['x', ' ', 'any password without numbers', '🔑'.repeat(100)])('unlock password accepts the chosen nonempty value %p', (password) => {
  const hash = hashUnlockPassword(password);
  expect(verifyUnlockPassword(password, hash)).toBe(true);
  expect(verifyUnlockPassword(password + 'wrong', hash)).toBe(false);
});
test('empty unlock passwords and malformed hashes do not unlock', () => {
  expect(() => hashUnlockPassword('')).toThrow();
  expect(verifyUnlockPassword('', config.ADMIN_PASSWORD_RESET_LOCK_HASH)).toBe(false);
  expect(verifyUnlockPassword('x', 'invalid')).toBe(false);
});
test('reset proof is signed, expires and cannot be used as a normal login JWT', () => {
  const token = issueResetProof('admin', 'a'.repeat(64), config.JWT_SECRET, 'lock-hash', 1000);
  expect(readResetProof(token, config.JWT_SECRET, 'lock-hash', 1001)).toMatchObject({ userId: 'admin', credentialBinding: 'a'.repeat(64) });
  expect(readResetProof(token, config.JWT_SECRET, 'lock-hash', 301000)).toBeNull();
  expect(readResetProof(token, config.JWT_SECRET, 'changed-lock', 1001)).toBeNull();
  expect(readResetProof(token + 'x', config.JWT_SECRET, 'lock-hash', 1001)).toBeNull();
  expect(() => jwt.verify(token, config.JWT_SECRET)).toThrow();
});
test('wrong unlock password and team-member accounts cannot unlock reset', async () => {
  await expect(unlockOwnPasswordReset('admin', 'wrong')).rejects.toMatchObject({ statusCode: 403 });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...admin, role: 'TEAM_MEMBER' });
  await expect(unlockOwnPasswordReset('admin', 'x')).rejects.toMatchObject({ statusCode: 403 });
});
test('missing environment lock fails closed', async () => {
  const original = config.ADMIN_PASSWORD_RESET_LOCK_HASH;
  try {
    config.ADMIN_PASSWORD_RESET_LOCK_HASH = undefined;
    await expect(unlockOwnPasswordReset('admin', 'x')).rejects.toMatchObject({ statusCode: 503 });
  } finally { config.ADMIN_PASSWORD_RESET_LOCK_HASH = original; }
});
test('successful self reset changes only the current account password', async () => {
  const { unlockToken } = await unlockOwnPasswordReset('admin', 'x');
  await expect(resetOwnPassword('admin', { unlockToken, password: 'a' })).resolves.toEqual({ ok: true });
  expect(prisma.user.updateMany).toHaveBeenCalledWith({ where: { id: 'admin', role: 'ADMIN', status: 'ACTIVE', passwordHash: 'old-password-hash' }, data: { passwordHash: 'new-password-hash' } });
  expect(prisma.adminActivity.create).toHaveBeenCalled();
  expect(disconnectAdminSockets).toHaveBeenCalledWith('admin');
});
test('reset cannot bypass unlock, target another admin, or reuse an old proof', async () => {
  await expect(resetOwnPassword('admin', { unlockToken: 'invalid', password: 'new' })).rejects.toMatchObject({ statusCode: 403 });
  const { unlockToken } = await unlockOwnPasswordReset('admin', 'x');
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...admin, id: 'other' });
  await expect(resetOwnPassword('other', { unlockToken, password: 'new' })).rejects.toMatchObject({ statusCode: 403 });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...admin, passwordHash: 'changed-password-hash' });
  await expect(resetOwnPassword('admin', { unlockToken, password: 'new' })).rejects.toMatchObject({ statusCode: 403 });
  expect(prisma.user.updateMany).not.toHaveBeenCalled();
});
test('a raced reset cannot reuse the same authorization', async () => {
  const { unlockToken } = await unlockOwnPasswordReset('admin', 'x');
  (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
  await expect(resetOwnPassword('admin', { unlockToken, password: 'new' })).rejects.toMatchObject({ statusCode: 403 });
  expect(prisma.adminActivity.create).not.toHaveBeenCalled();
  expect(disconnectAdminSockets).not.toHaveBeenCalled();
});
test('environment generator preserves other entries and writes a dotenv-readable hash', () => {
  const { updateLockEnv } = require('../../scripts/generate-password-reset-lock.cjs');
  const { parse } = require('dotenv');
  const hash = hashUnlockPassword('x');
  for (const original of ['API_URL=https://api.example.test', 'API_URL=https://api.example.test\nADMIN_PASSWORD_RESET_LOCK_HASH=old\n']) {
    const updated = updateLockEnv(original, hash);
    expect(parse(updated).API_URL).toBe('https://api.example.test');
    expect(parse(updated).ADMIN_PASSWORD_RESET_LOCK_HASH).toBe(hash);
    expect(updated.match(/^ADMIN_PASSWORD_RESET_LOCK_HASH=/gm)).toHaveLength(1);
    expect(verifyUnlockPassword('x', parse(updated).ADMIN_PASSWORD_RESET_LOCK_HASH)).toBe(true);
  }
});

function sessionToken(user = admin, claim: unknown = adminSessionBinding(user)) {
  return jwt.sign({ userId: user.id, role: user.role, ...(claim !== undefined && { adminSession: claim }) }, config.JWT_SECRET);
}
async function restCheck(token: string, optional = false) {
  const req = { headers: { authorization: `Bearer ${token}` } } as Request;
  const next = jest.fn();
  await (optional ? optionalAuth : authenticate)(req, {} as Response, next);
  return { req, next };
}
function socketFor(token: string) {
  return { id: 'test', handshake: { auth: { token }, headers: {} }, data: {}, use: jest.fn(), disconnect: jest.fn() } as unknown as Socket;
}
test('reset invalidates both previous devices while a newly issued session works', async () => {
  const oldTokens = [sessionToken(), sessionToken()];
  expect((await restCheck(oldTokens[0])).req.user?.id).toBe(admin.id);
  const { unlockToken } = await unlockOwnPasswordReset(admin.id, 'x');
  await resetOwnPassword(admin.id, { unlockToken, password: 'new' });
  const changed = { ...admin, passwordHash: 'new-password-hash' };
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(changed);
  for (const token of oldTokens) {
    const result = await restCheck(token);
    expect(result.next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
    expect(result.req.user).toBeUndefined();
    expect((await restCheck(token, true)).req.user).toBeUndefined();
  }
  expect((await restCheck(sessionToken(changed))).req.user?.id).toBe(admin.id);
});
test.each([undefined, 'invalid', '0'.repeat(64)])('legacy or invalid admin binding %p cannot authenticate', async claim => {
  const token = jwt.sign({ userId: admin.id, role: admin.role, ...(claim !== undefined && { adminSession: claim }) }, config.JWT_SECRET);
  expect((await restCheck(token)).next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
});
test('another account password reset does not affect this admin', async () => {
  const other = { ...admin, id: 'other' };
  expect(adminSessionBinding(other)).not.toBe(adminSessionBinding(admin));
  expect((await restCheck(sessionToken())).req.user?.id).toBe(admin.id);
});
test('socket reconnect and packets on an already connected socket reject old credentials', async () => {
  const old = sessionToken();
  const socket = socketFor(old);
  const next = jest.fn();
  await socketAuthMiddleware(socket, next);
  expect(next).toHaveBeenCalledWith();
  const packetGuard = (socket.use as jest.Mock).mock.calls[0][0];
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...admin, passwordHash: 'new-password-hash' });
  const done = jest.fn();
  await packetGuard(['event'], done);
  expect(done).toHaveBeenCalledWith(expect.any(Error));
  expect(socket.disconnect).toHaveBeenCalledWith(true);
  const reconnect = jest.fn();
  await socketAuthMiddleware(socketFor(old), reconnect);
  expect(reconnect).toHaveBeenCalledWith(expect.any(Error));
  const fresh = jest.fn();
  await socketAuthMiddleware(socketFor(sessionToken({ ...admin, passwordHash: 'new-password-hash' })), fresh);
  expect(fresh).toHaveBeenCalledWith();
});

import { createHmac, timingSafeEqual } from 'node:crypto';
import config from '../config';

/** Opaque credential binding: never put the stored password hash in a JWT. */
export function adminSessionBinding(user: { id: string; passwordHash: string | null }): string {
  return createHmac('sha256', config.JWT_SECRET)
    .update(JSON.stringify(['admin-session-v1', user.id, user.passwordHash])).digest('hex');
}
export function isAdminSessionCurrent(user: { id: string; role: string; passwordHash: string | null }, claim: unknown): boolean {
  if (user.role !== 'ADMIN') return true;
  if (typeof claim !== 'string' || !/^[a-f0-9]{64}$/.test(claim)) return false;
  return timingSafeEqual(Buffer.from(claim, 'hex'), Buffer.from(adminSessionBinding(user), 'hex'));
}

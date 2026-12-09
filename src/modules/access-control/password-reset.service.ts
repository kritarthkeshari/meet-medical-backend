import { disconnectAdminSockets } from '../../config/socket';
import bcrypt from 'bcryptjs';
import { createHash } from 'node:crypto';
import config from '../../config';
import prisma from '../../utils/prisma';
import { AppError, BadRequestError, ForbiddenError } from '../../utils/errors';
import { verifyUnlockPassword, issueResetProof, readResetProof } from '../../utils/admin-password-lock';

function credentialBinding(passwordHash: string | null) { return createHash('sha256').update(passwordHash ?? '').digest('hex'); }
function lockHash() {
  const hash = config.ADMIN_PASSWORD_RESET_LOCK_HASH;
  if (!hash) throw new AppError('Password reset is not configured. Generate ADMIN_PASSWORD_RESET_LOCK_HASH on the backend first.', 503);
  return hash;
}
async function selfAdmin(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, status: true, passwordHash: true } });
  if (!user || user.role !== 'ADMIN' || user.status !== 'ACTIVE') throw new ForbiddenError('Only the signed-in active superadmin can reset this password.');
  return user;
}
export async function unlockOwnPasswordReset(userId: string, password: string) {
  const user = await selfAdmin(userId);
  const hash = lockHash();
  if (!verifyUnlockPassword(password, hash)) throw new ForbiddenError('Incorrect unlock password.');
  return { unlockToken: issueResetProof(user.id, credentialBinding(user.passwordHash), config.JWT_SECRET, hash), expiresInSeconds: 300 };
}
export async function resetOwnPassword(userId: string, input: { unlockToken: string; password: string }) {
  const user = await selfAdmin(userId);
  const proof = readResetProof(input.unlockToken, config.JWT_SECRET, lockHash());
  if (!proof || proof.userId !== user.id || proof.credentialBinding !== credentialBinding(user.passwordHash)) throw new ForbiddenError('Password reset is locked or expired. Unlock it again.');
  if (!input.password || Buffer.byteLength(input.password, 'utf8') > 72) throw new BadRequestError('Enter a new login password of up to 72 bytes.');
  const passwordHash = await bcrypt.hash(input.password, 12);
  await prisma.$transaction(async (tx) => {
    const result = await tx.user.updateMany({ where: { id: user.id, role: 'ADMIN', status: 'ACTIVE', passwordHash: user.passwordHash }, data: { passwordHash } });
    if (result.count !== 1) throw new ForbiddenError('Password reset is locked or expired. Unlock it again.');
    await tx.adminActivity.create({ data: { userId: user.id, type: 'ACTION', module: 'access', summary: 'Superadmin reset their own login password.' } });
  });
  await disconnectAdminSockets(user.id);
  return { ok: true };
}

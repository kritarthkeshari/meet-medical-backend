const { randomBytes, scryptSync, createHmac, timingSafeEqual } = require('node:crypto');

function hashUnlockPassword(password) {
  if (typeof password !== 'string' || !password.length) throw new Error('Enter an unlock password.');
  const salt = randomBytes(16).toString('hex');
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString('hex')}`;
}
function verifyUnlockPassword(password, encoded) {
  if (typeof password !== 'string' || !password.length || typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{128}$/.test(parts[2])) return false;
  return timingSafeEqual(scryptSync(password, parts[1], 64), Buffer.from(parts[2], 'hex'));
}
function signature(body, secret, lockHash) {
  return createHmac('sha256', secret).update(`admin-password-reset:${lockHash}:${body}`).digest('hex');
}
function issueResetProof(userId, credentialBinding, secret, lockHash, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ userId, credentialBinding, expiresAt: now + 5 * 60_000 })).toString('base64url');
  return `${body}.${signature(body, secret, lockHash)}`;
}
/** @returns {{userId: string, credentialBinding: string, expiresAt: number} | null} */
function readResetProof(token, secret, lockHash, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[a-zA-Z0-9_-]+$/.test(parts[0]) || !/^[a-f0-9]{64}$/.test(parts[1])) return null;
  if (!timingSafeEqual(Buffer.from(parts[1], 'hex'), Buffer.from(signature(parts[0], secret, lockHash), 'hex'))) return null;
  try {
    const proof = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return typeof proof.userId === 'string' && typeof proof.credentialBinding === 'string' && /^[a-f0-9]{64}$/.test(proof.credentialBinding) &&
      Number.isFinite(proof.expiresAt) && proof.expiresAt > now ? proof : null;
  } catch { return null; }
}
module.exports = { hashUnlockPassword, verifyUnlockPassword, issueResetProof, readResetProof };

import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import config from '../../config';
import { PUBLIC_MEDIA_FOLDERS } from '../../utils/media-reference';

/**
 * Who may open what in the admin media gallery.
 *
 * Folders are listed from S3 at runtime, so a folder nobody has classified can
 * appear at any time. Protection is therefore the default: only the folders
 * named here open without the gallery password, and a new or misspelt folder
 * stays locked until someone adds it deliberately.
 */
export const OPEN_FOLDERS: ReadonlySet<string> = new Set([
  ...PUBLIC_MEDIA_FOLDERS,
  // Push notification banners. Marketing artwork, sent to every device.
  'notifications',
]);

export const isProtectedFolder = (folder: string): boolean => !OPEN_FOLDERS.has(folder);

/** A single top-level folder name, never a path. */
export function isValidFolder(folder: unknown): folder is string {
  return (
    typeof folder === 'string' &&
    folder.length > 0 &&
    folder.length <= 128 &&
    folder !== '.' &&
    folder !== '..' &&
    !/[/\\\u0000-\u001f]/.test(folder)
  );
}

/**
 * The top-level folder of a file key, or null when the key is not a file inside
 * a folder. Keys are checked literally because S3 treats them literally: the
 * first segment decides the protection rule, so `..` or a leading slash must
 * not be able to change which folder a key appears to belong to.
 */
export function folderOfKey(key: unknown): string | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > 1024) return null;
  if (key.endsWith('/') || key.includes('\\')) return null;
  const parts = key.split('/');
  if (parts.length < 2 || parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return isValidFolder(parts[0]) ? parts[0] : null;
}

/** The bcrypt hash set on the server, or null when no password has been set. */
export function passwordHash(): string | null {
  const hash = process.env.MEDIA_GALLERY_PASSWORD_HASH?.trim();
  return hash ? hash : null;
}

export async function verifyGalleryPassword(password: unknown): Promise<boolean> {
  const hash = passwordHash();
  if (!hash || typeof password !== 'string' || !password) return false;
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}

const UNLOCK_TTL_SECONDS = 15 * 60;
const UNLOCK_AUDIENCE = 'docnity-media-gallery';

/**
 * The signing key is derived from the password hash, so changing the password
 * ends every open unlock straight away. It is also never the login signing key,
 * so an unlock token cannot be presented as a session or the other way round.
 */
function unlockSecret(hash: string): string {
  return crypto.createHmac('sha256', config.JWT_SECRET).update(`media-gallery-unlock:${hash}`).digest('hex');
}

export function issueUnlockToken(userId: string): { token: string; expiresAt: string } {
  const hash = passwordHash();
  if (!hash) throw new Error('MEDIA_GALLERY_PASSWORD_HASH is not set.');
  const token = jwt.sign({}, unlockSecret(hash), {
    subject: userId,
    audience: UNLOCK_AUDIENCE,
    expiresIn: UNLOCK_TTL_SECONDS,
  });
  return { token, expiresAt: new Date(Date.now() + UNLOCK_TTL_SECONDS * 1000).toISOString() };
}

/** True only for an unexpired token issued to this admin under the current password. */
export function isUnlockTokenValid(token: unknown, userId: string): boolean {
  const hash = passwordHash();
  if (!hash || typeof token !== 'string' || !token) return false;
  try {
    jwt.verify(token, unlockSecret(hash), { audience: UNLOCK_AUDIENCE, subject: userId, algorithms: ['HS256'] });
    return true;
  } catch {
    return false;
  }
}

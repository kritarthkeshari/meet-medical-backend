/**
 * Patient profile pictures.
 *
 * The file is uploaded and attached in one server-side step, so the stored key
 * is always one the server generated for this patient (a client can never
 * point its profile at somebody else's file, and so can never get that file
 * deleted on its next change). Replacing or removing a picture deletes the
 * previous file from storage once the new one is saved.
 */
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { UploadsService } from '../uploads/uploads.service';

export const PATIENT_AVATAR_FOLDER = 'patient-avatars';
const IMAGE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/** The public URL for a stored key: usable directly as an image source. */
export function avatarViewUrl(key: string | null | undefined, base: string): string | null {
  if (!key) return null;
  if (/^(https?:)?\/\//i.test(key)) return key;
  return `${base}/api/v1/uploads/view?key=${encodeURIComponent(key)}`;
}

async function profileFor(userId: string) {
  const profile = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true, profilePicUrl: true } });
  if (!profile) throw new NotFoundError('Patient profile not found.');
  return profile;
}

/** Stores a new picture for the patient and deletes the previous one. Returns the new key. */
export async function setPatientAvatar(userId: string, file: Express.Multer.File | undefined): Promise<string> {
  if (!file || !file.buffer?.length) throw new BadRequestError('Choose a picture to upload.');
  if (!IMAGE_TYPES.has(file.mimetype)) throw new BadRequestError('Profile picture must be a JPG, PNG, WEBP or HEIC image.');
  if (file.size > MAX_AVATAR_BYTES) throw new BadRequestError('Profile picture must be 5 MB or smaller.');

  const profile = await profileFor(userId);
  const key = await UploadsService.uploadFile(file.buffer, file.mimetype, file.originalname || 'avatar.jpg', `${PATIENT_AVATAR_FOLDER}/${profile.id}`);
  try {
    await prisma.patientProfile.update({ where: { id: profile.id }, data: { profilePicUrl: key } });
  } catch (error) {
    await UploadsService.deleteFiles([key]); // never leave an orphan behind
    throw error;
  }
  await deleteOld(profile.profilePicUrl, key);
  return key;
}

/** Removes the patient's picture (and its file). */
export async function removePatientAvatar(userId: string): Promise<void> {
  const profile = await profileFor(userId);
  if (!profile.profilePicUrl) return;
  await prisma.patientProfile.update({ where: { id: profile.id }, data: { profilePicUrl: null } });
  await deleteOld(profile.profilePicUrl, null);
}

/** Only files in the avatar folder are ever deleted from here. */
async function deleteOld(oldKey: string | null, newKey: string | null) {
  if (!oldKey || oldKey === newKey || !oldKey.startsWith(`${PATIENT_AVATAR_FOLDER}/`)) return;
  await UploadsService.deleteFiles([oldKey]);
}

import type { Prisma } from '@prisma/client';
import { ConflictError } from './errors';

/**
 * A patient's preferred provider gender for a booking, and the one rule every
 * path that hands a booking to a provider follows: the broadcast, the
 * provider's own request list, accepting (HTTP or socket) and manual
 * assignment by an admin.
 *
 *   booking has no preference    any provider
 *   booking wants FEMALE / MALE  only a provider whose profile gender is that;
 *                                a provider with no gender on file is not
 *                                offered it (we cannot promise the patient)
 *
 * Provider gender is free text on the profile ("Female", "FEMALE", "f"), so it
 * is read here, in one place, rather than compared raw.
 */

export const STAFF_GENDER_PREFERENCES = ['MALE', 'FEMALE'] as const;
export type StaffGenderPreference = (typeof STAFF_GENDER_PREFERENCES)[number];

/** "female", "Female", "F", "FEMALE" → FEMALE; anything else → null. */
export function normaliseStaffGender(raw: unknown): StaffGenderPreference | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toUpperCase();
  if (v === 'FEMALE' || v === 'F' || v === 'WOMAN') return 'FEMALE';
  if (v === 'MALE' || v === 'M' || v === 'MAN') return 'MALE';
  return null;
}

/** Whether a provider of `staffGender` may take a booking that prefers `preference`. */
export function staffMatchesPreference(preference: unknown, staffGender: unknown): boolean {
  const wanted = normaliseStaffGender(preference);
  if (!wanted) return true;
  return normaliseStaffGender(staffGender) === wanted;
}

export const genderLabel = (g: StaffGenderPreference) => (g === 'FEMALE' ? 'female' : 'male');

/** StaffProfile filter for the providers a booking may be offered to. */
export function staffGenderWhere(preference: unknown): Prisma.StaffProfileWhereInput {
  const wanted = normaliseStaffGender(preference);
  if (!wanted) return {};
  const spellings = wanted === 'FEMALE' ? ['female', 'f', 'woman'] : ['male', 'm', 'man'];
  return { OR: spellings.map((s) => ({ gender: { equals: s, mode: 'insensitive' as const } })) };
}

/**
 * ServiceBooking filter for the open bookings a provider of `staffGender` may
 * see: those with no preference, and those preferring their gender.
 */
export function bookingsVisibleToGenderWhere(staffGender: unknown): Prisma.ServiceBookingWhereInput {
  const g = normaliseStaffGender(staffGender);
  return g
    ? { OR: [{ staffGenderPreference: null }, { staffGenderPreference: g }] }
    : { staffGenderPreference: null };
}

export class StaffGenderMismatchError extends ConflictError {
  public readonly code = 'STAFF_GENDER_MISMATCH';
  public details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.details = details;
  }
}

/**
 * Refuses a provider whose gender does not match the booking's preference.
 * `who` words the message for the caller: the provider themself or an admin.
 */
export function assertStaffMatchesPreference(
  preference: unknown,
  staffGender: unknown,
  who: 'self' | 'admin' = 'self',
  staffName?: string | null,
): void {
  const wanted = normaliseStaffGender(preference);
  if (!wanted || normaliseStaffGender(staffGender) === wanted) return;
  const message = who === 'self'
    ? `This patient asked for a ${genderLabel(wanted)} provider, so this request is not available to you.`
    : `The patient asked for a ${genderLabel(wanted)} provider; ${staffName?.trim() || 'this provider'} is ` +
      `${normaliseStaffGender(staffGender) ? genderLabel(normaliseStaffGender(staffGender)!) : 'not recorded as ' + genderLabel(wanted)}.`;
  throw new StaffGenderMismatchError(message, { preference: wanted, staffGender: normaliseStaffGender(staffGender) });
}

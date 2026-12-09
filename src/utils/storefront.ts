import { z } from 'zod';
import { BadRequestError } from './errors';

/** Field rules shared by the website storefront modules. */

export const phoneField = z.string().trim().regex(/^\+?[0-9][0-9 -]{8,15}$/, 'Enter a valid phone number');
export const moneyField = z.coerce.number().finite().min(0, 'Amount cannot be negative').max(10_000_000);
export const textList = z.array(z.string().trim().min(1).max(200)).max(50);
/** Trimmed text; empty becomes null. An omitted field stays omitted. */
export const optionalText = (max: number) =>
  z.string().trim().max(max).nullable().transform((v) => v || null).optional();
export const imageField = z.string().trim().max(2048)
  .refine((v) => !v || /^https?:\/\/\S+$/i.test(v) || /^\/[A-Za-z0-9_./-]+$/.test(v), 'Use an http(s) image URL')
  .nullable().transform((v) => v || null).optional();
export const idParams = z.object({ id: z.string().uuid('Invalid id') });

export const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
  }, 'Not a real date');

export const TIME_SLOTS = [
  '06:00 AM - 08:00 AM', '08:00 AM - 10:00 AM', '10:00 AM - 12:00 PM',
  '12:00 PM - 02:00 PM', '02:00 PM - 04:00 PM',
  '04:00 PM - 06:00 PM', '06:00 PM - 08:00 PM',
] as const;
/** Samples are drawn in the morning or the evening. */
export const LAB_SLOTS = [...TIME_SLOTS.slice(0, 3), ...TIME_SLOTS.slice(5)] as unknown as [string, ...string[]];

const MAX_DAYS_AHEAD = 60;

function slotStart(date: string, slot: string): Date {
  const [, hh, mm, half] = slot.match(/^(\d{2}):(\d{2}) (AM|PM)/)!;
  const hour = (Number(hh) % 12) + (half === 'PM' ? 12 : 0);
  return new Date(`${date}T${String(hour).padStart(2, '0')}:${mm}:00+05:30`);
}

/** The slot must still be ahead of us (India time) and within the booking window. */
export function assertBookableSlot(date: string, slot: string): void {
  const start = slotStart(date, slot).getTime();
  if (start <= Date.now()) throw new BadRequestError('That time slot has already passed. Please choose a later one.');
  if (start > Date.now() + (MAX_DAYS_AHEAD + 1) * 86_400_000) {
    throw new BadRequestError(`Bookings open up to ${MAX_DAYS_AHEAD} days ahead.`);
  }
}

export const patientFields = {
  patientName: z.string().trim().min(2, 'Patient name is required').max(120),
  patientAge: z.number().int().min(0).max(120),
  patientGender: z.enum(['MALE', 'FEMALE', 'OTHER']),
  patientPhone: phoneField,
};

/** Decimals leave the API as numbers. */
export function plainMoney(row: any, keys: string[]): any {
  const out: any = { ...row };
  for (const k of keys) if (out[k] !== null && out[k] !== undefined) out[k] = Number(out[k]);
  return out;
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function pageOf(query: any) {
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 50));
  return { page, limit, skip: (page - 1) * limit, take: limit };
}

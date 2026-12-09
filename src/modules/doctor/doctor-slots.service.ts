import { BookingStatus, ConsultationType, Prisma, StaffType, VerificationStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import { ConflictError } from '../../utils/errors';
import { takingNewWork } from '../providers/provider-status';
import { consultationPrice } from './doctor-pricing';
import { formatSlotLabel, minutesOfDay } from '../nursing/service-slots';
import { loadLocks, lockedRangesOn } from '../scheduling/slot-locks.service';

/**
 * Slot-aware doctor matching for scheduled consultations (home visits and
 * video). Instant visits do not go through here.
 *
 * A doctor's day is made of the availability windows they set in the provider
 * app for that date. A date with no windows added has no slots.
 * Windows marked unavailable are always cut out. Inside that,
 * any existing non-cancelled booking takes up `slotDurationMinutes` from its
 * start time.
 *
 * Times are wall-clock IST, like the nursing slots.
 */

const TZ_OFFSET_MINUTES = 330; // Asia/Kolkata, UTC+05:30

type Db = Prisma.TransactionClient | typeof prisma;

type DoctorProfileLite = {
  id: string;
  staffProfileId?: string;
  slotDurationMinutes: number;
  workingHoursStart?: string;
  workingHoursEnd?: string;
};

export interface FreeSlot {
  start: string; // "09:30" IST
  end: string;
  label: string;
  startsAt: string; // ISO instant
}

/** Bookings in these states no longer hold the doctor's time. */
const RELEASED_STATUSES: BookingStatus[] = [BookingStatus.CANCELLED];

/** Symptom words → specialities that usually treat them. Lower weight than a direct match. */
const SYMPTOM_SPECIALITY_HINTS: Array<[RegExp, string[]]> = [
  [/fever|cold|cough|flu|weakness|body ?pain|fatigue|headache|vomit|diarr/i, ['general']],
  [/migraine|seizure|numb|dizz/i, ['neuro']],
  [/chest pain|palpitation|blood pressure|bp\b/i, ['cardi']],
  [/rash|itch|acne|skin/i, ['derma']],
  [/joint|back pain|knee|fracture/i, ['ortho']],
  [/child|infant|baby/i, ['paedi', 'pedia']],
  [/period|pregnan|pcos/i, ['gyn']],
  [/breath|asthma|wheez/i, ['pulmo', 'chest']],
  [/stomach|acidity|gastric|constipation/i, ['gastro', 'general']],
  [/anxiety|depress|stress|sleep/i, ['psych']],
];

/** IST calendar date ("YYYY-MM-DD") and minute-of-day of an instant. */
export function toIst(at: Date): { dateKey: string; minutes: number } {
  const shifted = new Date(at.getTime() + TZ_OFFSET_MINUTES * 60_000);
  return {
    dateKey: shifted.toISOString().slice(0, 10),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/** The instant an IST wall-clock minute on a date starts. */
function fromIst(dateKey: string, minutes: number): Date {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, minutes) - TZ_OFFSET_MINUTES * 60_000);
}

const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

type Range = [number, number];
const overlaps = (a: Range, b: Range) => a[0] < b[1] && b[0] < a[1];

/** 1 = Monday … 7 = Sunday, for a stored @db.Date or a "YYYY-MM-DD" key. */
export function isoWeekday(date: Date | string): number {
  const d = typeof date === 'string' ? new Date(`${date}T00:00:00.000Z`) : date;
  return d.getUTCDay() || 7;
}

/**
 * The availability that applies on an IST date. Availability repeats weekly:
 * a row added for a weekday applies on that weekday every week, from the date
 * it was first set for onwards.
 */
export async function weeklyAvailabilityFor(db: Db, doctorProfileId: string, dateKey: string) {
  const day = new Date(`${dateKey}T00:00:00.000Z`);
  const rows = await db.doctorAvailability.findMany({
    where: { doctorProfileId, date: { lte: day } },
  });
  return rows.filter((r) => isoWeekday(r.date) === isoWeekday(day));
}

/** What the doctor's day looks like: open windows, blocked windows and taken ranges (IST minutes). */
async function dayPlan(db: Db, dp: DoctorProfileLite, dateKey: string, excludeBookingId?: string) {
  const dur = Math.max(5, dp.slotDurationMinutes || 30);
  const rows = await weeklyAvailabilityFor(db, dp.id, dateKey);
  const toRange = (r: { startTime: string; endTime: string }): Range | null => {
    const s = minutesOfDay(r.startTime);
    const e = minutesOfDay(r.endTime);
    return s == null || e == null || e <= s ? null : [s, e];
  };
  // Only time the doctor has added in the provider app is bookable. A date
  // with no availability added has no slots.
  const open = rows.filter((r) => r.isAvailable).map(toRange).filter((r): r is Range => r != null);
  const blocked = rows.filter((r) => !r.isAvailable).map(toRange).filter((r): r is Range => r != null);

  // Dates and windows an admin has closed — for every booking, for doctor
  // visits, or for this doctor — are blocked like the doctor's own breaks, so
  // they are neither offered nor bookable.
  const staffProfileId = dp.staffProfileId
    ?? (db.doctorProfile
      ? (await db.doctorProfile.findUnique({ where: { id: dp.id }, select: { staffProfileId: true } }))?.staffProfileId
      : null)
    ?? null;
  const locks = await loadLocks({ serviceTypes: ['DOCTOR_VISIT'], staffProfileId }, dateKey, dateKey, db);
  for (const l of lockedRangesOn(locks, dateKey)) blocked.push(l.range);

  // A booking just before midnight IST can run into this day, so widen by one slot.
  const dayStart = fromIst(dateKey, 0);
  const bookings = await db.doctorBooking.findMany({
    where: {
      doctorId: dp.id,
      status: { notIn: RELEASED_STATUSES },
      scheduledAt: { gte: new Date(dayStart.getTime() - dur * 60_000), lt: new Date(dayStart.getTime() + 24 * 3_600_000) },
      ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
    },
    select: { scheduledAt: true },
  });
  const taken: Range[] = bookings.map((b) => {
    const start = Math.round((b.scheduledAt.getTime() - dayStart.getTime()) / 60_000);
    return [start, start + dur];
  });
  return { dur, open, blocked, taken };
}

/** True when the doctor can see a patient at `at`. Pass a transaction client to check inside the booking write. */
export async function isSlotFree(db: Db, dp: DoctorProfileLite, at: Date, excludeBookingId?: string): Promise<boolean> {
  const { dateKey, minutes } = toIst(at);
  const { dur, open, blocked, taken } = await dayPlan(db, dp, dateKey, excludeBookingId);
  const want: Range = [minutes, minutes + dur];
  return open.some((w) => w[0] <= want[0] && want[1] <= w[1])
    && !blocked.some((b) => overlaps(b, want))
    && !taken.some((t) => overlaps(t, want));
}

/** Every bookable slot the doctor still has on an IST date, from now on. `excludeBookingId` frees the slot a booking being moved holds. */
export async function freeSlots(db: Db, dp: DoctorProfileLite, dateKey: string, excludeBookingId?: string): Promise<FreeSlot[]> {
  const { dur, open, blocked, taken } = await dayPlan(db, dp, dateKey, excludeBookingId);
  const now = Date.now();
  const out: FreeSlot[] = [];
  for (const [ws, we] of [...open].sort((a, b) => a[0] - b[0])) {
    for (let s = ws; s + dur <= we; s += dur) {
      const want: Range = [s, s + dur];
      if (blocked.some((b) => overlaps(b, want)) || taken.some((t) => overlaps(t, want))) continue;
      const startsAt = fromIst(dateKey, s);
      if (startsAt.getTime() <= now) continue;
      if (out.some((o) => o.start === hhmm(s))) continue;
      out.push({ start: hhmm(s), end: hhmm(s + dur), label: formatSlotLabel(hhmm(s), hhmm(s + dur)), startsAt: startsAt.toISOString() });
    }
  }
  // Windows overlap or are added out of order, so order by time of day.
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/** Thrown when a booking's slot is taken by the time it is written. Carries the alternatives. */
export class SlotTakenError extends ConflictError {
  public readonly code = 'SLOT_TAKEN';
  constructor(message: string, public details: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface MatchInput {
  consultationType: ConsultationType;
  scheduledAt: string;
  speciality?: string;
  symptoms?: string[];
  /** The doctor the patient already picked, if any. */
  doctorId?: string;
  /** Cap on alternative doctors returned. */
  limit?: number;
}

const norm = (s: string) => s.trim().toLowerCase();

const DOCTOR_INCLUDE = {
  user: { select: { name: true } },
  documents: { where: { documentType: 'PROFILE_PHOTO' }, select: { documentType: true, fileUrl: true } },
  doctorProfile: {
    include: {
      speciality: true,
      symptoms: true,
      _count: { select: { doctorBookings: { where: { status: BookingStatus.COMPLETED } } } },
    },
  },
} satisfies Prisma.StaffProfileInclude;

/**
 * Picks the best doctor for a scheduled consultation and checks the slot.
 *
 * status:
 *  - AVAILABLE   `doctor` is free at the requested time; book them.
 *  - SLOT_TAKEN  nobody suitable (or not the chosen doctor) is free then;
 *                `doctor.freeSlots` and `alternativeDoctors` say what is.
 *  - NO_DOCTOR   no suitable doctor has any free time that day.
 */
export async function matchDoctorForSlot(input: MatchInput) {
  const at = new Date(input.scheduledAt);
  const { dateKey } = toIst(at);
  const speciality = input.speciality?.trim() || '';
  const symptoms = (input.symptoms ?? []).map((s) => s.trim()).filter(Boolean);

  const dpWhere: Prisma.DoctorProfileWhereInput =
    input.consultationType === ConsultationType.VIDEO ? { consultationVideo: true } : { consultationHome: true };

  const candidates = await prisma.staffProfile.findMany({
    where: {
      staffType: StaffType.DOCTOR,
      verificationStatus: VerificationStatus.APPROVED,
      isOnline: true,
      ...takingNewWork,
      doctorProfile: dpWhere,
    },
    include: DOCTOR_INCLUDE,
  });

  // Score each doctor on how well they fit the request.
  const specWords = norm(speciality).split(/[\s&,/-]+/).filter((w) => w.length > 3);
  const hintStems = new Set<string>();
  for (const s of symptoms) for (const [re, stems] of SYMPTOM_SPECIALITY_HINTS) if (re.test(s)) stems.forEach((x) => hintStems.add(x));
  const symptomSet = new Set(symptoms.map(norm));

  const scored = candidates
    .filter((c) => c.doctorProfile)
    .map((c) => {
      const dp = c.doctorProfile!;
      const specName = norm(dp.speciality?.name ?? '');
      let score = 0;
      if (speciality && specName) {
        if (specName === norm(speciality)) score += 10;
        else if (specName.includes(norm(speciality)) || norm(speciality).includes(specName)) score += 8;
        else if (specWords.some((w) => specName.includes(w.slice(0, 6)))) score += 5;
      }
      const symptomHits = dp.symptoms.filter((s) => symptomSet.has(norm(s.name))).length;
      score += symptomHits * 3;
      if (specName && [...hintStems].some((stem) => specName.includes(stem))) score += 2;
      return { c, dp, score };
    });

  const anyCriteria = Boolean(speciality) || symptoms.length > 0;
  let suitable = anyCriteria ? scored.filter((s) => s.score > 0) : scored;
  // Nobody fits the speciality/symptoms: fall back to general physicians.
  if (suitable.length === 0) suitable = scored.filter((s) => norm(s.dp.speciality?.name ?? '').includes('general'));
  suitable.sort((a, b) => b.score - a.score || (b.c.rating ?? 0) - (a.c.rating ?? 0));

  const summarise = (c: (typeof candidates)[number], slots: FreeSlot[]) => {
    const dp = c.doctorProfile!;
    return {
      id: c.id,
      name: c.user?.name,
      speciality: dp.speciality?.name ?? null,
      rating: c.rating,
      experienceYears: dp.experienceYears,
      languages: dp.languages,
      qualifications: dp.qualifications,
      photoUrl: c.documents[0]?.fileUrl ?? null,
      documents: c.documents,
      bio: c.bio,
      isOnline: c.isOnline,
      consultationVideo: dp.consultationVideo,
      consultationHome: dp.consultationHome,
      slotDurationMinutes: dp.slotDurationMinutes,
      completedBookingsCount: dp._count?.doctorBookings ?? 0,
      consultationFee: consultationPrice(dp, input.consultationType).total,
      homePatientPrice: consultationPrice(dp, 'HOME_VISIT').total,
      videoPatientPrice: consultationPrice(dp, 'VIDEO').total,
      freeSlots: slots,
    };
  };

  // The chosen doctor, if they asked for one, even when they don't top the ranking.
  let chosen = input.doctorId ? candidates.find((c) => c.id === input.doctorId) : undefined;
  if (input.doctorId && !chosen) {
    const direct = await prisma.staffProfile.findFirst({
      where: { id: input.doctorId, staffType: StaffType.DOCTOR, ...takingNewWork, doctorProfile: dpWhere },
      include: DOCTOR_INCLUDE,
    });
    chosen = direct ?? undefined;
  }

  const limit = Math.min(Math.max(input.limit ?? 10, 1), 30);
  const pool = suitable.map((s) => s.c).filter((c) => c.id !== chosen?.id);
  const withSlots: Array<{ c: (typeof candidates)[number]; slots: FreeSlot[]; freeAtRequested: boolean }> = [];
  for (const c of [...(chosen ? [chosen] : []), ...pool]) {
    if (!c.doctorProfile) continue;
    const slots = await freeSlots(prisma, c.doctorProfile, dateKey);
    const freeAtRequested = at.getTime() > Date.now() && await isSlotFree(prisma, c.doctorProfile, at);
    // Doctors with no free time that day are skipped, so they don't use up
    // the limit and hide doctors further down who are free. The chosen
    // doctor is always kept.
    if (c.id !== chosen?.id && slots.length === 0 && !freeAtRequested) continue;
    withSlots.push({ c, slots, freeAtRequested });
    if (withSlots.length >= limit + 1 + (chosen ? 1 : 0)) break;
  }

  const requested = { scheduledAt: at.toISOString(), date: dateKey, time: toIst(at).minutes };
  let primary = chosen
    ? withSlots.find((w) => w.c.id === chosen!.id)
    : withSlots.find((w) => w.freeAtRequested);
  const status = primary?.freeAtRequested ? 'AVAILABLE' : withSlots.some((w) => w.slots.length > 0 || w.freeAtRequested) ? 'SLOT_TAKEN' : 'NO_DOCTOR';
  // No chosen doctor and nobody free at that time: show the best match's other slots.
  if (!primary) primary = withSlots.find((w) => w.slots.length > 0);

  const alternativeDoctors = withSlots
    .filter((w) => w !== primary && (w.slots.length > 0 || w.freeAtRequested))
    .slice(0, limit)
    .map((w) => ({ ...summarise(w.c, w.slots), freeAtRequestedTime: w.freeAtRequested }));

  return {
    status,
    requested: { scheduledAt: requested.scheduledAt, date: requested.date, time: hhmm(requested.time) },
    doctor: primary ? { ...summarise(primary.c, primary.slots), freeAtRequestedTime: primary.freeAtRequested } : null,
    alternativeSlots: primary && !primary.freeAtRequested ? primary.slots : [],
    alternativeDoctors,
  };
}

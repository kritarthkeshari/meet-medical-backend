import { bookingReference } from '../../utils/booking-reference';
import {
  CheckoutIntentStatus,
  LeadActivityType,
  LeadTemperature,
  LeadTrigger,
  Prisma,
  Role,
  ServiceType,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import eventEmitter from '../../utils/emitter';
import {
  onLeadCaptured,
  onLeadConverted,
  onLeadSlaBreached,
} from '../admin-notifications/admin-notifications.hooks';

/**
 * Lead capture: turning what a patient did in the app into someone to call.
 *
 * Four things raise a lead, and every one of them is something the server can
 * actually see:
 *
 *  - PAYMENT_ABANDONED — reached payment and left without paying: the app
 *    reports the payment step being opened, a method chosen, the step closed
 *    or a wallet top-up failing; the server sees an online payment order that
 *    was created and never paid. Raised sooner than a plain drop-out.
 *  - CHECKOUT_ABANDONED — the app reports each step of a booking flow as a
 *    CheckoutIntent. One that goes quiet past the threshold without a booking
 *    becomes a lead. This is the only source that needs the app's help: a
 *    booking is created only at the final confirm, so without these reports a
 *    patient who stopped at the address step leaves no trace at all.
 *  - BOOKING_FAILED — POST /bookings refused them (outside the service area, a
 *    wallet that could not cover it, a server fault). Recorded server-side, so
 *    it works for every app version. Held for a few minutes first, because a
 *    patient who fixes the problem and books needs no call.
 *  - BOOKING_CANCELLED — the patient cancelled their own booking.
 *  - SIGNUP_NO_BOOKING — a new mobile number signed up or signed in. Raised
 *    the moment it happens (`onPatientSignedIn`); the sweep is only a backstop.
 *  - SERVICE_VIEWED — opened a service's detail page in the app or on the
 *    website. Raised at once (`onServiceViewed`), with no dwell time or wait;
 *    a repeat view of the same service bumps the open lead's view count and
 *    last activity instead of making another.
 *
 * One person has at most one open lead per service (`openKey`); anything else
 * they do for that service is merged into it, so a patient who abandons three
 * times is one lead with three attempts and a higher score, not three calls.
 *
 * Nothing here throws into its caller. Every entry point is reached from a
 * booking, cancellation or app report that has already happened, and a lead
 * problem must never be able to undo or delay that.
 */

export const OPEN_STATUSES = ['NEW', 'CONTACTED', 'INTERESTED', 'QUALIFIED'];
export const CLOSED_STATUSES = ['CONVERTED', 'LOST'];

/// An intent that never got past the flow's first screen is browsing, not a lead.
export const MIN_STEP_TO_CAPTURE = 2;
/// Intents quieter than this are too old to call about and are dismissed.
const INTENT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export const SERVICE_LABEL: Record<ServiceType, string> = {
  DOCTOR_VISIT: 'Doctor Consultation',
  NURSE_VISIT: 'Nursing Care',
  PHYSIOTHERAPY: 'Physiotherapy',
  CARETAKER: 'Caretaker',
  INJECTION: 'Injection at Home',
  AMBULANCE: 'Ambulance',
  MEDICAL_EQUIPMENT: 'Medical Equipment',
  MEDICINE_ORDER: 'Medicine Order',
  LAB_TEST: 'Lab Test',
};

const TRIGGER_RANK: Record<LeadTrigger, number> = {
  MANUAL: 0,
  SIGNUP_NO_BOOKING: 1,
  SERVICE_VIEWED: 2,
  // A described concern is stronger than a page view, weaker than a booking attempt.
  AI_CHAT: 3,
  BOOKING_CANCELLED: 3,
  CHECKOUT_ABANDONED: 4,
  PAYMENT_ABANDONED: 5,
  BOOKING_FAILED: 6,
};

const TRIGGER_TEXT: Record<LeadTrigger, string> = {
  CHECKOUT_ABANDONED: 'left the booking part-way',
  PAYMENT_ABANDONED: 'reached payment and left without paying',
  BOOKING_FAILED: 'tried to book and it did not go through',
  BOOKING_CANCELLED: 'cancelled their booking',
  SIGNUP_NO_BOOKING: 'signed up but never booked',
  SERVICE_VIEWED: 'looked at a service',
  MANUAL: 'was added by hand',
  AI_CHAT: 'asked Docnity AI about a health concern',
};

/**
 * The individual service a lead is about, as a stable slug — "Vital Signs
 * Monitoring" → "vital-signs-monitoring". Null when only the category is
 * known (no name, or just the category's own name such as "Nursing Care").
 */
export function serviceSlug(serviceType: ServiceType | null, label?: string | null): string | null {
  if (!serviceType || !label) return null;
  const slug = label
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (!slug) return null;
  const generic = SERVICE_LABEL[serviceType].toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return slug === generic ? null : slug;
}

/**
 * One open lead per patient per individual service: `user:TYPE:slug` when the
 * service is known, `user:TYPE` when only the category is, `user:ANY` for a
 * sign-up with nothing chosen yet.
 */
export const openKeyFor = (userId: string, serviceType: ServiceType | null, label?: string | null) => {
  const slug = serviceSlug(serviceType, label);
  return `${userId}:${serviceType ?? 'ANY'}${slug ? `:${slug}` : ''}`;
};

const safely = (label: string, fn: () => Promise<unknown>) => {
  // Even the error report is guarded: lead capture runs alongside logins and
  // page views and must never surface as an unhandled rejection.
  const report = (err: unknown) => {
    try {
      logger.error(`[leads] ${label} failed: ${(err as Error)?.message}`);
    } catch {
      /* nothing left to do */
    }
  };
  try {
    void fn().catch(report);
  } catch (err) {
    report(err);
  }
};

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

// ─── Settings ────────────────────────────────────────────────────────────────

export async function getLeadSettings() {
  return prisma.leadSettings.upsert({ where: { id: '1' }, create: { id: '1' }, update: {} });
}

export type LeadSettingsRow = Awaited<ReturnType<typeof getLeadSettings>>;

// ─── Scoring ─────────────────────────────────────────────────────────────────

/**
 * How worth calling a lead is, 0–100. Deliberately simple and explainable: an
 * agent looking at a HOT lead should be able to see why from the card.
 */
export function scoreLead(input: {
  trigger: LeadTrigger;
  stepIndex?: number | null;
  stepCount?: number | null;
  value?: number | null;
  attempts?: number;
  viewCount?: number;
  scheduledFor?: Date | null;
  failureKind?: string | null;
}): { score: number; temperature: LeadTemperature } {
  const base: Record<LeadTrigger, number> = {
    BOOKING_FAILED: 60,
    PAYMENT_ABANDONED: 55,
    CHECKOUT_ABANDONED: 40,
    BOOKING_CANCELLED: 40,
    SIGNUP_NO_BOOKING: 20,
    SERVICE_VIEWED: 30,
    MANUAL: 50,
    // Described a concern and was pointed to a service: real, current need.
    AI_CHAT: 45,
  };
  let score = base[input.trigger];

  // How far they got: someone at payment wanted it more than someone at step 2.
  if (input.stepIndex && input.stepCount && input.stepCount > 0) {
    score += Math.round(25 * Math.min(1, input.stepIndex / input.stepCount));
  }
  const value = Number(input.value ?? 0);
  if (value >= 2000) score += 10;
  else if (value >= 800) score += 5;

  if ((input.attempts ?? 1) > 1) score += Math.min(20, ((input.attempts ?? 1) - 1) * 10);
  // Coming back to the same service again and again is interest.
  if ((input.viewCount ?? 0) > 1) score += Math.min(15, ((input.viewCount ?? 0) - 1) * 5);

  // Wanted soon: a call today is the difference between a booking and nothing.
  if (input.scheduledFor) {
    const hours = (input.scheduledFor.getTime() - Date.now()) / 3_600_000;
    if (hours > -2 && hours <= 48) score += 10;
  }

  // Outside the service area cannot convert until the area is covered.
  if (input.failureKind === 'OUT_OF_AREA') score = Math.min(score, 35);

  score = Math.max(0, Math.min(100, score));
  const temperature = score >= 70 ? LeadTemperature.HOT : score >= 45 ? LeadTemperature.WARM : LeadTemperature.COLD;
  return { score, temperature };
}

function firstContactDue(settings: LeadSettingsRow, temperature: LeadTemperature, from = new Date()) {
  const minutes = temperature === LeadTemperature.HOT ? settings.hotFirstContactMinutes : settings.firstContactMinutes;
  return new Date(from.getTime() + Math.max(1, minutes) * 60_000);
}

// ─── Raising leads ───────────────────────────────────────────────────────────

interface RaiseInput {
  userId: string;
  trigger: LeadTrigger;
  serviceType: ServiceType | null;
  serviceLabel?: string | null;
  estimatedValue?: number | null;
  scheduledFor?: Date | null;
  city?: string | null;
  address?: string | null;
  lat?: number | null;
  lng?: number | null;
  lastStep?: string | null;
  stepIndex?: number | null;
  stepCount?: number | null;
  failureReason?: string | null;
  failureKind?: string | null;
  sourceBookingId?: string | null;
  details?: Record<string, unknown> | null;
  intentId?: string | null;
  /// One line for the activity log, e.g. "Stopped at Payment (4 of 5)".
  summary: string;
}

/**
 * Raises a lead, or folds this event into the person's open one. Returns the
 * lead and whether it is new, or null when there is nobody to call (not a
 * patient, a deleted account).
 */
export async function raiseLead(input: RaiseInput, retry = true): Promise<{ lead: { id: string }; created: boolean } | null> {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, name: true, phone: true, email: true, role: true, status: true },
  });
  if (!user || user.role !== Role.PATIENT || !user.phone) return null;

  const settings = await getLeadSettings();
  const slug = serviceSlug(input.serviceType, input.serviceLabel);
  const key = openKeyFor(user.id, input.serviceType, input.serviceLabel);

  let open = await prisma.crmLead.findUnique({ where: { openKey: key } });
  // A category-level lead (raised before the service was known, or before
  // leads were kept per service) is adopted only if it is about this same
  // service or no particular one — never one about a different service.
  if (!open && slug && input.serviceType) {
    const category = await prisma.crmLead.findUnique({ where: { openKey: openKeyFor(user.id, input.serviceType) } });
    if (category && (!serviceSlug(category.serviceType, category.serviceLabel) || serviceSlug(category.serviceType, category.serviceLabel) === slug)) {
      open = category;
    }
  }
  // A "signed up, never booked" lead is the same person with less detail. When
  // they later drop out of a real booking, that lead becomes this one.
  if (!open && input.serviceType) {
    open = await prisma.crmLead.findUnique({ where: { openKey: openKeyFor(user.id, null) } });
  }

  try {
    if (open) {
      const updated = await mergeInto(open, input, settings, key);
      return { lead: updated, created: false };
    }

    const reopenSince = new Date(Date.now() - settings.reopenWithinDays * 86_400_000);
    const lostCandidates = await prisma.crmLead.findMany({
      where: {
        userId: user.id,
        serviceType: input.serviceType,
        status: 'LOST',
        closedAt: { gte: reopenSince },
      },
      orderBy: { closedAt: 'desc' },
      take: 20,
    });
    const lost = lostCandidates.find((l) => serviceSlug(l.serviceType, l.serviceLabel) === slug) ?? null;
    if (lost) {
      const reopened = await mergeInto(lost, input, settings, key, true);
      return { lead: reopened, created: false };
    }

    const attempts = 1;
    const now = new Date();
    const isView = input.trigger === LeadTrigger.SERVICE_VIEWED;
    const { score, temperature } = scoreLead({
      trigger: input.trigger,
      stepIndex: input.stepIndex,
      stepCount: input.stepCount,
      value: input.estimatedValue,
      attempts,
      scheduledFor: input.scheduledFor,
      failureKind: input.failureKind,
    });

    const lead = await prisma.crmLead.create({
      data: {
        name: user.name || 'Patient',
        phone: user.phone,
        email: user.email,
        source: 'App',
        status: 'NEW',
        userId: user.id,
        trigger: input.trigger,
        serviceType: input.serviceType,
        serviceLabel: input.serviceLabel ?? (input.serviceType ? SERVICE_LABEL[input.serviceType] : null),
        temperature,
        score,
        estimatedValue: input.estimatedValue ?? null,
        scheduledFor: input.scheduledFor ?? null,
        city: input.city ?? null,
        address: input.address ?? null,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        lastStep: input.lastStep ?? null,
        stepIndex: input.stepIndex ?? null,
        stepCount: input.stepCount ?? null,
        failureReason: input.failureReason ?? null,
        failureKind: input.failureKind ?? null,
        sourceBookingId: input.sourceBookingId ?? null,
        details: (input.details ?? undefined) as Prisma.InputJsonValue | undefined,
        attempts,
        viewCount: isView ? 1 : 0,
        lastViewedAt: isView ? now : null,
        lastActivityAt: now,
        firstContactDueAt: firstContactDue(settings, temperature),
        openKey: key,
        activities: {
          create: {
            type: LeadActivityType.CREATED,
            note: `${user.name || 'Patient'} ${TRIGGER_TEXT[input.trigger]}. ${input.summary}`.trim(),
            meta: { trigger: input.trigger } as Prisma.InputJsonValue,
          },
        },
      },
    });

    if (input.intentId) {
      await prisma.checkoutIntent.update({ where: { id: input.intentId }, data: { leadId: lead.id } }).catch(() => undefined);
    }

    if (settings.autoAssign) {
      const agentId = await pickLeadAgent(settings);
      if (agentId) await assignLead(lead.id, agentId, null, 'Auto-assigned');
    }

    logger.info(`[leads] Captured ${input.trigger} lead ${lead.id} for user ${user.id} (${input.serviceType ?? 'any service'})`);
    onLeadCaptured(lead.id);
    return { lead, created: true };
  } catch (err) {
    // Two sweeps, or a sweep and a live hook, raced to create the same open
    // lead. The loser merges into the winner's.
    if (retry && isUniqueViolation(err)) return raiseLead(input, false);
    throw err;
  }
}

async function mergeInto(
  existing: Prisma.CrmLeadGetPayload<Record<string, never>>,
  input: RaiseInput,
  settings: LeadSettingsRow,
  key: string,
  reopen = false,
) {
  const now = new Date();
  const isView = input.trigger === LeadTrigger.SERVICE_VIEWED;
  // A sign-in or a page view is not another drop-out.
  const attempts = existing.attempts + (input.trigger === LeadTrigger.SIGNUP_NO_BOOKING || isView ? 0 : 1);
  const viewCount = (existing.viewCount ?? 0) + (isView ? 1 : 0);
  // Every view counts, but the activity log gets one line per service per day,
  // so a patient flicking back and forth does not bury the agents' notes.
  const viewedToday = isView && !reopen && !!existing.lastViewedAt && sameDay(existing.lastViewedAt, now);
  const trigger = TRIGGER_RANK[input.trigger] >= TRIGGER_RANK[existing.trigger] ? input.trigger : existing.trigger;
  const stepIndex = Math.max(existing.stepIndex ?? 0, input.stepIndex ?? 0) || null;
  const takeStep = (input.stepIndex ?? 0) >= (existing.stepIndex ?? 0);
  const value = input.estimatedValue ?? (existing.estimatedValue != null ? Number(existing.estimatedValue) : null);
  const scheduledFor = input.scheduledFor ?? existing.scheduledFor;
  const failureKind = input.failureKind ?? existing.failureKind;

  const { score, temperature } = scoreLead({
    trigger,
    stepIndex,
    stepCount: takeStep ? input.stepCount ?? existing.stepCount : existing.stepCount,
    value,
    attempts,
    viewCount,
    scheduledFor,
    failureKind,
  });

  const note = reopen
    ? `Came back and ${TRIGGER_TEXT[input.trigger]} again — lead reopened. ${input.summary}`
    : `${TRIGGER_TEXT[input.trigger][0].toUpperCase()}${TRIGGER_TEXT[input.trigger].slice(1)} again. ${input.summary}`;

  const data: Prisma.CrmLeadUpdateInput = {
    trigger,
    attempts,
    score,
    // A temperature an agent set by hand is left alone; only a rise is applied.
    temperature:
      existing.temperature === LeadTemperature.HOT || temperature === LeadTemperature.HOT
        ? LeadTemperature.HOT
        : temperature,
    serviceType: input.serviceType ?? existing.serviceType,
    serviceLabel: input.serviceLabel ?? existing.serviceLabel ?? (input.serviceType ? SERVICE_LABEL[input.serviceType] : null),
    estimatedValue: value,
    scheduledFor,
    city: input.city ?? existing.city,
    address: input.address ?? existing.address,
    lat: input.lat ?? existing.lat,
    lng: input.lng ?? existing.lng,
    ...(takeStep
      ? { lastStep: input.lastStep ?? existing.lastStep, stepIndex: input.stepIndex ?? existing.stepIndex, stepCount: input.stepCount ?? existing.stepCount }
      : {}),
    failureReason: input.failureReason ?? existing.failureReason,
    failureKind,
    sourceBookingId: input.sourceBookingId ?? existing.sourceBookingId,
    ...(input.details
      ? { details: { ...((existing.details as Record<string, unknown>) ?? {}), ...input.details } as Prisma.InputJsonValue }
      : {}),
    openKey: key,
    // Atomic, so two views landing together both count.
    ...(isView ? { viewCount: { increment: 1 }, lastViewedAt: now } : {}),
    lastActivityAt: now,
    ...(viewedToday
      ? {}
      : {
          activities: {
            create: {
              type: reopen ? LeadActivityType.SYSTEM : LeadActivityType.MERGED,
              note,
              meta: { trigger: input.trigger } as Prisma.InputJsonValue,
            },
          },
        }),
  };

  if (reopen) {
    Object.assign(data, {
      status: 'NEW',
      closedAt: null,
      lostReason: null,
      firstContactDueAt: firstContactDue(settings, temperature),
      slaNotifiedAt: null,
      contactAttempts: 0,
    });
  }

  const updated = await prisma.crmLead.update({ where: { id: existing.id }, data });
  if (input.intentId) {
    await prisma.checkoutIntent.update({ where: { id: input.intentId }, data: { leadId: updated.id } }).catch(() => undefined);
  }
  if (reopen) onLeadCaptured(updated.id);
  return updated;
}

// ─── Assignment ──────────────────────────────────────────────────────────────

/**
 * The support agent a new lead should go to, or null to leave it in the
 * unassigned pool. Mirrors ticket auto-assignment: agents accepting new work,
 * under their cap, online first when asked.
 */
export async function pickLeadAgent(settings: LeadSettingsRow): Promise<string | null> {
  const profiles = await prisma.supportAgentProfile.findMany({
    where: { acceptingNew: true, ...(settings.onlyOnlineAgents ? { isOnline: true } : {}) },
    select: { userId: true, isOnline: true, user: { select: { status: true } } },
  });
  const active = profiles.filter((p) => p.user?.status === 'ACTIVE');
  if (active.length === 0) return null;

  const ids = active.map((p) => p.userId);
  const loads = await prisma.crmLead.groupBy({
    by: ['assignedToId'],
    where: { assignedToId: { in: ids }, status: { in: OPEN_STATUSES } },
    _count: { _all: true },
  });
  const loadBy = new Map(loads.map((l) => [l.assignedToId!, l._count._all]));

  let candidates = active.filter((p) => (loadBy.get(p.userId) ?? 0) < settings.maxOpenLeadsPerAgent);
  const online = candidates.filter((p) => p.isOnline);
  if (online.length > 0) candidates = online;
  if (candidates.length === 0) return null;

  if (settings.assignStrategy === 'LEAST_LOADED') {
    candidates.sort((a, b) => (loadBy.get(a.userId) ?? 0) - (loadBy.get(b.userId) ?? 0) || a.userId.localeCompare(b.userId));
    return candidates[0].userId;
  }

  // Round robin without a cursor: whoever was handed a lead least recently.
  const last = await prisma.crmLead.groupBy({
    by: ['assignedToId'],
    where: { assignedToId: { in: candidates.map((c) => c.userId) } },
    _max: { assignedAt: true },
  });
  const lastBy = new Map(last.map((l) => [l.assignedToId!, l._max.assignedAt?.getTime() ?? 0]));
  candidates.sort((a, b) => (lastBy.get(a.userId) ?? 0) - (lastBy.get(b.userId) ?? 0) || a.userId.localeCompare(b.userId));
  return candidates[0].userId;
}

export async function assignLead(leadId: string, userId: string | null, actorId: string | null, note?: string) {
  const assignee = userId
    ? await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true } })
    : null;
  return prisma.crmLead.update({
    where: { id: leadId },
    data: {
      assignedToId: assignee?.id ?? null,
      assignedAt: assignee ? new Date() : null,
      activities: {
        create: {
          type: LeadActivityType.ASSIGNED,
          actorId,
          note: assignee ? `${note ?? 'Assigned'} to ${assignee.name}.` : `${note ?? 'Unassigned'} — returned to the pool.`,
          meta: { assignedToId: assignee?.id ?? null } as Prisma.InputJsonValue,
        },
      },
    },
  });
}

// ─── App checkout reports ────────────────────────────────────────────────────

export interface IntentReport {
  sessionKey: string;
  serviceType: ServiceType;
  serviceLabel?: string;
  flow?: string;
  step?: string;
  stepIndex?: number;
  stepCount?: number;
  amount?: number;
  scheduledFor?: Date;
  city?: string;
  address?: string;
  lat?: number;
  lng?: number;
  details?: Record<string, unknown>;
  payment?: { state: 'OPENED' | 'CHOSEN' | 'DISMISSED' | 'FAILED'; method?: string; reason?: string };
  /** The patient closed the booking screen without booking. */
  left?: boolean;
}

/**
 * One step of an app booking flow. Upserted per (user, session), so reporting
 * the same step twice is harmless. A session that already ended in a booking is
 * left alone — a late report cannot resurrect it.
 */
export async function recordCheckoutProgress(userId: string, report: IntentReport) {
  const existing = await prisma.checkoutIntent.findUnique({
    where: { userId_sessionKey: { userId, sessionKey: report.sessionKey } },
  });
  if (existing?.status === CheckoutIntentStatus.COMPLETED) return existing;

  // Steps only ever move forward in the record; going back to fix the address
  // does not mean they got less far.
  const forward = !existing || (report.stepIndex ?? 0) >= (existing.stepIndex ?? 0);
  const fields = {
    serviceType: report.serviceType,
    serviceLabel: report.serviceLabel ?? existing?.serviceLabel ?? null,
    flow: report.flow ?? existing?.flow ?? null,
    ...(forward
      ? { step: report.step ?? existing?.step ?? null, stepIndex: report.stepIndex ?? existing?.stepIndex ?? null, stepCount: report.stepCount ?? existing?.stepCount ?? null }
      : {}),
    amount: report.amount ?? (existing?.amount != null ? Number(existing.amount) : null),
    scheduledFor: report.scheduledFor ?? existing?.scheduledFor ?? null,
    city: report.city ?? existing?.city ?? null,
    address: report.address ?? existing?.address ?? null,
    lat: report.lat ?? existing?.lat ?? null,
    lng: report.lng ?? existing?.lng ?? null,
    details: (report.details
      ? { ...((existing?.details as Record<string, unknown>) ?? {}), ...report.details }
      : existing?.details ?? undefined) as Prisma.InputJsonValue | undefined,
    // Reaching payment is recorded apart from the step, so a flow whose
    // payment is a sheet over its last screen still counts as "at payment".
    ...(report.payment
      ? {
          paymentState: report.payment.state,
          paymentMethod: report.payment.method ?? existing?.paymentMethod ?? null,
          paymentAt: new Date(),
          ...(report.payment.state === 'FAILED'
            ? { failureReason: report.payment.reason ?? 'Payment did not go through', failureKind: 'PAYMENT' }
            : {}),
        }
      : {}),
    // Leaving is recorded; any other report means they are still, or back,
    // in the flow, so a earlier "left" no longer stands.
    leftAt: report.left ? new Date() : null,
    lastSeenAt: new Date(),
  };

  if (existing) {
    const updated = await prisma.checkoutIntent.update({
      where: { id: existing.id },
      // Coming back to a session that was written off makes it live again.
      data: { ...fields, status: existing.status === CheckoutIntentStatus.DISMISSED ? CheckoutIntentStatus.ACTIVE : existing.status },
    });
    captureIntentIfInstant(updated.id);
    return updated;
  }
  try {
    const created = await prisma.checkoutIntent.create({ data: { ...fields, userId, sessionKey: report.sessionKey } });
    captureIntentIfInstant(created.id);
    return created;
  } catch (err) {
    if (isUniqueViolation(err)) return recordCheckoutProgress(userId, report);
    throw err;
  }
}

// ─── Booking hooks ───────────────────────────────────────────────────────────

function parseNotes(notes: unknown): Record<string, unknown> {
  if (typeof notes !== 'string' || !notes.trim().startsWith('{')) return {};
  try {
    const parsed = JSON.parse(notes);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/// The person-and-place facts worth keeping from a booking's notes JSON.
function patientFacts(notes: Record<string, unknown>) {
  const facts: Record<string, unknown> = {};
  for (const [from, to] of [
    ['patientName', 'patientName'],
    ['patientPhone', 'patientPhone'],
    ['patientAge', 'patientAge'],
    ['patientGender', 'patientGender'],
    ['relation', 'relation'],
    ['concern', 'concern'],
    ['careType', 'careType'],
    ['consultationMode', 'consultationMode'],
  ] as const) {
    const value = notes[from];
    if (value != null && value !== '') facts[to] = value;
  }
  return facts;
}

function failureKindOf(err: unknown): string {
  const message = (err as Error)?.message ?? '';
  const status = Number((err as { statusCode?: number })?.statusCode ?? 500);
  if (/servic(e|ing)\s*area|not\s+serviceable|outside|don.t (yet )?serve|not available in your area/i.test(message)) return 'OUT_OF_AREA';
  return status < 500 ? 'REJECTED' : 'SERVER';
}

/**
 * POST /bookings refused a patient. Stored on their checkout intent (or a new
 * server-side one for app builds that do not report progress); the sweep turns
 * it into a lead if they have not booked by the time the grace period ends.
 */
export function onBookingFailed(userId: string, role: string | undefined, body: Record<string, unknown>, err: unknown) {
  if (role !== Role.PATIENT) return;
  safely('onBookingFailed', async () => {
    const serviceType = body.serviceType as ServiceType | undefined;
    if (!serviceType || !(serviceType in SERVICE_LABEL)) return;

    const notes = parseNotes(body.notes);
    const sessionKey = str(body.checkoutSession);
    const recent = new Date(Date.now() - 2 * 3_600_000);

    let intent = sessionKey
      ? await prisma.checkoutIntent.findUnique({ where: { userId_sessionKey: { userId, sessionKey } } })
      : await prisma.checkoutIntent.findFirst({
          where: { userId, serviceType, status: CheckoutIntentStatus.ACTIVE, lastSeenAt: { gte: recent } },
          orderBy: { lastSeenAt: 'desc' },
        });
    if (intent?.status === CheckoutIntentStatus.COMPLETED) return;

    const scheduledRaw = body.scheduledAt ? new Date(String(body.scheduledAt)) : null;
    const scheduledFor = scheduledRaw && !Number.isNaN(scheduledRaw.getTime()) ? scheduledRaw : null;
    const amount = Number(body.amount);
    const data = {
      serviceType,
      serviceLabel: str(notes.serviceName) ?? intent?.serviceLabel ?? SERVICE_LABEL[serviceType],
      failureReason: String((err as Error)?.message ?? 'Booking failed').slice(0, 1000),
      failureKind: failureKindOf(err),
      failedAt: new Date(),
      amount: Number.isFinite(amount) && amount > 0 ? amount : intent?.amount ?? null,
      scheduledFor: scheduledFor ?? intent?.scheduledFor ?? null,
      lat: typeof body.startLocationLat === 'number' ? body.startLocationLat : intent?.lat ?? null,
      lng: typeof body.startLocationLng === 'number' ? body.startLocationLng : intent?.lng ?? null,
      address: str(notes.address) ?? intent?.address ?? null,
      // Refused at the final confirm: the furthest a flow can get.
      step: 'Confirm booking',
      stepIndex: intent?.stepCount ?? 1,
      stepCount: intent?.stepCount ?? 1,
      details: { ...((intent?.details as Record<string, unknown>) ?? {}), ...patientFacts(notes) } as Prisma.InputJsonValue,
      lastSeenAt: new Date(),
      status: CheckoutIntentStatus.ACTIVE,
    };

    if (intent) {
      await prisma.checkoutIntent.update({ where: { id: intent.id }, data });
      captureIntentIfInstant(intent.id);
    } else {
      const created = await prisma.checkoutIntent.create({
        data: { ...data, userId, sessionKey: sessionKey ?? `server:${str(body.idempotencyKey) ?? Date.now()}`, flow: 'server' },
      });
      captureIntentIfInstant(created.id);
    }
  });
}

async function userIdForPatient(patientProfileId: string) {
  const profile = await prisma.patientProfile.findUnique({ where: { id: patientProfileId }, select: { userId: true } });
  return profile?.userId ?? null;
}

/**
 * A booking was made. Closes the patient's checkout sessions for that service
 * and converts their open lead for it — or their "never booked" lead, which any
 * booking answers. A lead lost in the last few weeks converts too: the team
 * gave up, the patient did not.
 */
export function onBookingCreated(input: {
  userId?: string | null;
  patientProfileId?: string | null;
  bookingId: string;
  serviceType: ServiceType;
  /** The individual service booked, when known: only its lead converts. */
  serviceLabel?: string | null;
  amount?: unknown;
  checkoutSession?: string | null;
}) {
  safely('onBookingCreated', async () => {
    const userId = input.userId ?? (input.patientProfileId ? await userIdForPatient(input.patientProfileId) : null);
    if (!userId) return;
    const now = new Date();
    const settings = await getLeadSettings();

    await prisma.checkoutIntent.updateMany({
      where: {
        userId,
        OR: [
          { serviceType: input.serviceType, status: { in: [CheckoutIntentStatus.ACTIVE, CheckoutIntentStatus.ABANDONED, CheckoutIntentStatus.DISMISSED] }, createdAt: { gte: new Date(now.getTime() - 7 * 86_400_000) } },
          ...(input.checkoutSession ? [{ sessionKey: input.checkoutSession }] : []),
        ],
      },
      data: { status: CheckoutIntentStatus.COMPLETED, bookingId: input.bookingId },
    });

    const value = Number(input.amount);
    const leads = await prisma.crmLead.findMany({
      where: {
        userId,
        createdAt: { lte: now },
        convertedBookingId: null,
        AND: [
          { OR: [{ serviceType: input.serviceType }, { serviceType: null }] },
          {
            OR: [
              { status: { in: OPEN_STATUSES } },
              { status: 'LOST', closedAt: { gte: new Date(now.getTime() - settings.reopenWithinDays * 86_400_000) } },
            ],
          },
        ],
      },
    });

    // With the service known, a lead about a different service of the same
    // kind stays open: booking a vitals check does not answer wound care.
    const bookedSlug = serviceSlug(input.serviceType, input.serviceLabel);
    const answered = bookedSlug
      ? leads.filter((l) => {
          const leadSlug = serviceSlug(l.serviceType, l.serviceLabel);
          return !leadSlug || leadSlug === bookedSlug;
        })
      : leads;

    for (const lead of answered) {
      // Conditional on still being unconverted, so two bookings in quick
      // succession cannot both claim the lead.
      const result = await prisma.crmLead.updateMany({
        where: { id: lead.id, convertedBookingId: null },
        data: {
          status: 'CONVERTED',
          convertedBookingId: input.bookingId,
          convertedAt: now,
          convertedValue: Number.isFinite(value) ? value : null,
          closedAt: now,
          lostReason: null,
          openKey: null,
        },
      });
      if (result.count === 0) continue;
      await prisma.crmLeadActivity.create({
        data: {
          leadId: lead.id,
          type: LeadActivityType.CONVERTED,
          note: `Booked ${SERVICE_LABEL[input.serviceType]}${Number.isFinite(value) && value > 0 ? ` for ₹${value.toLocaleString('en-IN')}` : ''}${lead.status === 'LOST' ? ' after the lead was marked lost' : ''}.`,
          meta: { bookingId: input.bookingId, previousStatus: lead.status } as Prisma.InputJsonValue,
        },
      });
      onLeadConverted(lead.id);
    }
  });
}

/// The patient cancelled their own booking: someone worth asking why.
export function onBookingCancelled(bookingId: string, actorRole: string, reason?: string | null) {
  if (actorRole !== Role.PATIENT) return;
  safely('onBookingCancelled', async () => {
    const settings = await getLeadSettings();
    if (!settings.captureCancelled) return;

    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        serviceType: true,
        amount: true,
        scheduledAt: true,
        notes: true,
        startLocationLat: true,
        startLocationLng: true,
        patient: { select: { userId: true } },
      },
    });
    if (!booking?.patient?.userId) return;
    const notes = parseNotes(booking.notes);

    await raiseLead({
      userId: booking.patient.userId,
      trigger: LeadTrigger.BOOKING_CANCELLED,
      serviceType: booking.serviceType,
      serviceLabel: str(notes.serviceName) ?? null,
      estimatedValue: Number(booking.amount) || null,
      scheduledFor: booking.scheduledAt,
      address: str(notes.address) ?? null,
      lat: booking.startLocationLat,
      lng: booking.startLocationLng,
      failureReason: reason ? `Cancellation reason: ${reason}` : null,
      sourceBookingId: booking.id,
      details: patientFacts(notes),
      summary: `Booking ${bookingReference(booking)}${reason ? ` — “${reason}”` : ''}.`,
    });
  });
}

// ─── Sign-ins and service views ──────────────────────────────────────────────

/// Whether the patient has ever booked anything, of any kind.
async function hasEverBooked(userId: string) {
  const [service, nursing, doctor] = await Promise.all([
    prisma.serviceBooking.findFirst({ where: { patient: { userId } }, select: { id: true } }),
    prisma.nursingRequest.findFirst({ where: { patient: { userId } }, select: { id: true } }),
    prisma.doctorBooking.findFirst({ where: { patient: { userId } }, select: { id: true } }),
  ]);
  return !!(service ?? nursing ?? doctor);
}

/**
 * A patient signed up or signed in (OTP or password). A mobile number the desk
 * has never had as a lead becomes one at once — no waiting window. Someone who
 * already has a lead, or has booked before, is not a new number and is left
 * alone. Fire and forget: never delays or fails the sign-in.
 */
export function onPatientSignedIn(
  user: { id: string; role?: string | null } | null | undefined,
  how: { isNew?: boolean; method?: 'OTP' | 'PASSWORD' | 'FIREBASE' } = {},
) {
  if (!user?.id || (user.role && user.role !== Role.PATIENT)) return;
  safely('onPatientSignedIn', () => captureSignIn(user.id, how));
}

/// The awaited body of `onPatientSignedIn`.
export async function captureSignIn(userId: string, how: { isNew?: boolean; method?: 'OTP' | 'PASSWORD' | 'FIREBASE' } = {}) {
  const settings = await getLeadSettings();
  if (!settings.captureSignups) return null;
  const known = await prisma.crmLead.findFirst({ where: { userId }, select: { id: true } });
  if (known) return null;
  if (!how.isNew && (await hasEverBooked(userId))) return null;
  return raiseLead({
    userId,
    trigger: LeadTrigger.SIGNUP_NO_BOOKING,
    serviceType: null,
    summary: how.isNew ? 'Signed up just now.' : 'Signed in; no bookings yet.',
    details: how.method ? { signInMethod: how.method } : null,
  });
}

export interface ServiceViewReport {
  serviceType: ServiceType;
  serviceLabel?: string | null;
  serviceId?: string | null;
  /** Starting price shown on the page, if any. */
  price?: number | null;
  /** 'app' or 'website'. */
  source?: string | null;
  city?: string | null;
}

/**
 * A patient opened a service detail page. Raised or merged immediately — no
 * debounce, minimum dwell or wait — into the one open lead for that service,
 * whose view count goes up and which moves to the top of the desk.
 */
export function onServiceViewed(userId: string | null | undefined, role: string | undefined, view: ServiceViewReport) {
  if (!userId || role !== Role.PATIENT) return;
  if (!view?.serviceType || !(view.serviceType in SERVICE_LABEL)) return;
  safely('onServiceViewed', () => captureServiceView(userId, view));
}

/// The awaited body of `onServiceViewed`.
export async function captureServiceView(userId: string, view: ServiceViewReport) {
  const settings = await getLeadSettings();
  if (settings.captureServiceViews === false) return null;
  const label = view.serviceLabel?.trim() || SERVICE_LABEL[view.serviceType];
  const price = Number(view.price);
  return raiseLead({
    userId,
    trigger: LeadTrigger.SERVICE_VIEWED,
    serviceType: view.serviceType,
    serviceLabel: label,
    estimatedValue: Number.isFinite(price) && price > 0 ? price : null,
    city: view.city ?? null,
    details: {
      ...(view.serviceId ? { serviceId: view.serviceId } : {}),
      ...(view.source ? { viewSource: view.source } : {}),
    },
    summary: `Viewed ${label}${view.source === 'website' ? ' on the website' : ''}.`,
  });
}

// ─── Sweeps ──────────────────────────────────────────────────────────────────

async function hasBookedSince(userId: string, serviceType: ServiceType, since: Date) {
  const [service, nursing, doctor] = await Promise.all([
    prisma.serviceBooking.findFirst({ where: { patient: { userId }, serviceType, createdAt: { gte: since } }, select: { id: true } }),
    serviceType === ServiceType.NURSE_VISIT
      ? prisma.nursingRequest.findFirst({ where: { patient: { userId }, createdAt: { gte: since } }, select: { id: true } })
      : null,
    serviceType === ServiceType.DOCTOR_VISIT
      ? prisma.doctorBooking.findFirst({ where: { patient: { userId }, createdAt: { gte: since } }, select: { id: true } })
      : null,
  ]);
  return service?.id ?? nursing?.id ?? doctor?.id ?? null;
}

const stepSummary = (i: { step: string | null; stepIndex: number | null; stepCount: number | null }) =>
  i.step ? `Stopped at ${i.step}${i.stepIndex && i.stepCount ? ` (step ${i.stepIndex} of ${i.stepCount})` : ''}.` : '';

const rupeesText = (amount: unknown) => {
  const n = Number(amount);
  return Number.isFinite(n) && n > 0 ? ` ₹${n.toLocaleString('en-IN')}` : '';
};

/// One line saying what happened at payment, for the lead's activity log.
function paymentSummary(i: { paymentState: string | null; paymentMethod: string | null; amount: unknown; failureReason: string | null }) {
  const amount = rupeesText(i.amount);
  switch (i.paymentState) {
    case 'DISMISSED':
      return `Closed the payment step without paying${amount}.`;
    case 'CHOSEN':
      return `Chose ${i.paymentMethod ?? 'a payment method'} for${amount || ' the booking'} but never confirmed.`;
    case 'FAILED':
      return `Payment did not go through${amount ? ` for${amount}` : ''}: ${i.failureReason ?? 'no reason given'}.`;
    case 'PENDING':
      return `Booked, but the online payment${amount} was never completed.`;
    default:
      return `Reached the payment step${amount ? ` for${amount}` : ''} and left.`;
  }
}

/// Whether a booking of any kind has been paid.
async function bookingIsPaid(bookingId: string) {
  const [service, doctor, nursing] = await Promise.all([
    prisma.serviceBooking.findUnique({ where: { id: bookingId }, select: { isPaid: true, status: true } }),
    prisma.doctorBooking.findUnique({ where: { id: bookingId }, select: { isPaid: true } }),
    prisma.nursingRequest.findUnique({ where: { id: bookingId }, select: { isPaid: true, status: true } }),
  ]);
  const row = service ?? doctor ?? nursing;
  if (!row) return { exists: false, paid: false, cancelled: false };
  const status = (row as { status?: string }).status;
  return { exists: true, paid: row.isPaid, cancelled: status === 'CANCELLED' };
}

type IntentRow = Prisma.CheckoutIntentGetPayload<Record<string, never>>;

/**
 * Whether an ACTIVE intent is ready to become a lead under the settings — the
 * same rules as the sweep's query. A wait of 0 makes it ready the moment the
 * event is recorded.
 */
export function isIntentDue(intent: IntentRow, settings: LeadSettingsRow, now = new Date()) {
  if (intent.status !== CheckoutIntentStatus.ACTIVE) return false;
  const waited = (at: Date | null, minutes: number) => !!at && at.getTime() <= now.getTime() - minutes * 60_000;
  if (intent.failedAt) return settings.captureFailed && waited(intent.failedAt, settings.failedAfterMinutes);
  if (intent.paymentState && settings.capturePayment) {
    return waited(intent.lastSeenAt, settings.paymentAbandonAfterMinutes) || waited(intent.leftAt, settings.leftAfterMinutes);
  }
  if (!settings.captureAbandoned) return false;
  return waited(intent.lastSeenAt, settings.abandonAfterMinutes) || waited(intent.leftAt, settings.leftAfterMinutes);
}

/// Turns one due intent into a lead (or closes it). True when a new lead was made.
async function processDueIntent(intent: IntentRow, settings: LeadSettingsRow): Promise<boolean> {
  const failed = !!intent.failedAt;
  const atPayment = !failed && settings.capturePayment && !!intent.paymentState && intent.paymentState !== 'PAID';
  // An online payment for a booking that already exists — still pending, or
  // with a failed attempt reported by the gateway since.
  const onlineWait = !!intent.bookingId && intent.paymentMethod === 'ONLINE' && (intent.paymentState === 'PENDING' || intent.paymentState === 'FAILED');

  if (onlineWait) {
    // An online payment started for a booking that exists: the question is
    // only whether it was paid, not whether they booked.
    const booking = await bookingIsPaid(intent.bookingId!);
    if (!booking.exists || booking.paid || booking.cancelled) {
      await prisma.checkoutIntent.update({
        where: { id: intent.id },
        data: { status: booking.paid ? CheckoutIntentStatus.COMPLETED : CheckoutIntentStatus.DISMISSED, paymentState: booking.paid ? 'PAID' : intent.paymentState },
      });
      return false;
    }
  } else {
    const booked = await hasBookedSince(intent.userId, intent.serviceType, intent.createdAt);
    if (booked) {
      await prisma.checkoutIntent.update({ where: { id: intent.id }, data: { status: CheckoutIntentStatus.COMPLETED, bookingId: booked } });
      return false;
    }
  }
  if (!failed && !atPayment && (intent.stepIndex ?? 0) < MIN_STEP_TO_CAPTURE) {
    await prisma.checkoutIntent.update({ where: { id: intent.id }, data: { status: CheckoutIntentStatus.DISMISSED } });
    return false;
  }

  const result = await raiseLead({
    userId: intent.userId,
    trigger: failed ? LeadTrigger.BOOKING_FAILED : atPayment ? LeadTrigger.PAYMENT_ABANDONED : LeadTrigger.CHECKOUT_ABANDONED,
    serviceType: intent.serviceType,
    serviceLabel: intent.serviceLabel,
    estimatedValue: intent.amount != null ? Number(intent.amount) : null,
    scheduledFor: intent.scheduledFor,
    city: intent.city,
    address: intent.address,
    lat: intent.lat,
    lng: intent.lng,
    lastStep: intent.step,
    stepIndex: intent.stepIndex,
    stepCount: intent.stepCount,
    failureReason: intent.failureReason,
    failureKind: intent.failureKind,
    sourceBookingId: atPayment && onlineWait ? intent.bookingId : null,
    details: {
      ...((intent.details as Record<string, unknown>) ?? {}),
      flow: intent.flow,
      ...(atPayment ? { paymentState: intent.paymentState, paymentMethod: intent.paymentMethod } : {}),
    },
    intentId: intent.id,
    summary: failed ? `Refused: ${intent.failureReason ?? 'unknown reason'}` : atPayment ? paymentSummary(intent) : stepSummary(intent),
  });
  await prisma.checkoutIntent.update({
    where: { id: intent.id },
    data: { status: result ? CheckoutIntentStatus.ABANDONED : CheckoutIntentStatus.DISMISSED, leadId: result?.lead.id ?? null },
  });
  return !!result?.created;
}

/**
 * Raised at once instead of on the next sweep, when the admin set the wait
 * that applies to this intent to 0 minutes. Fire and forget.
 */
export function captureIntentIfInstant(intentId: string | null | undefined) {
  if (!intentId) return;
  safely('captureIntentIfInstant', async () => {
    const settings = await getLeadSettings();
    const anyInstant = [settings.leftAfterMinutes, settings.abandonAfterMinutes, settings.failedAfterMinutes, settings.paymentAbandonAfterMinutes].some((m) => m <= 0);
    if (!anyInstant) return;
    const intent = await prisma.checkoutIntent.findUnique({ where: { id: intentId } });
    if (!intent || !isIntentDue(intent, settings)) return;
    await processDueIntent(intent, settings);
  });
}

/// Intents gone quiet, or refused and not retried, become leads.
export async function sweepIntents(now = new Date()): Promise<number> {
  const settings = await getLeadSettings();
  let raised = 0;
  if (!settings.captureFailed && !settings.captureAbandoned && !settings.capturePayment) return 0;

  // Too old to be worth a call, whatever happened to them.
  await prisma.checkoutIntent.updateMany({
    where: { status: CheckoutIntentStatus.ACTIVE, lastSeenAt: { lt: new Date(now.getTime() - INTENT_MAX_AGE_MS) } },
    data: { status: CheckoutIntentStatus.DISMISSED },
  });

  const abandonBefore = new Date(now.getTime() - settings.abandonAfterMinutes * 60_000);
  const failedBefore = new Date(now.getTime() - settings.failedAfterMinutes * 60_000);
  const paymentBefore = new Date(now.getTime() - settings.paymentAbandonAfterMinutes * 60_000);
  // A patient who closed the booking screen has told us they left; that does
  // not need the long quiet period before it counts.
  const leftBefore = new Date(now.getTime() - settings.leftAfterMinutes * 60_000);

  const due = await prisma.checkoutIntent.findMany({
    where: {
      status: CheckoutIntentStatus.ACTIVE,
      OR: [
        ...(settings.captureFailed ? [{ failedAt: { lt: failedBefore } }] : []),
        ...(settings.capturePayment
          ? [
              { failedAt: null, paymentState: { not: null }, lastSeenAt: { lt: paymentBefore } },
              { failedAt: null, paymentState: { not: null }, leftAt: { lt: leftBefore } },
            ]
          : []),
        ...(settings.captureAbandoned
          ? [
              { failedAt: null, lastSeenAt: { lt: abandonBefore }, ...(settings.capturePayment ? { paymentState: null } : {}) },
              { failedAt: null, leftAt: { lt: leftBefore }, ...(settings.capturePayment ? { paymentState: null } : {}) },
            ]
          : []),
      ],
    },
    orderBy: { lastSeenAt: 'asc' },
    take: 200,
  });

  for (const intent of due) {
    try {
      if (await processDueIntent(intent, settings)) raised++;
    } catch (err) {
      logger.error(`[leads] Intent ${intent.id} sweep failed: ${(err as Error).message}`);
    }
  }
  return raised;
}

/// Patients who signed up in the window and have never booked anything.
export async function sweepSignups(now = new Date()): Promise<number> {
  const settings = await getLeadSettings();
  if (!settings.captureSignups) return 0;

  const users = await prisma.user.findMany({
    where: {
      role: Role.PATIENT,
      status: 'ACTIVE',
      createdAt: {
        gte: new Date(now.getTime() - settings.signupLookbackDays * 86_400_000),
        lt: new Date(now.getTime() - settings.signupNoBookingHours * 3_600_000),
      },
      leads: { none: {} },
      checkoutIntents: { none: { status: { in: [CheckoutIntentStatus.ACTIVE, CheckoutIntentStatus.COMPLETED] } } },
      patientProfile: {
        bookings: { none: {} },
        nursingRequests: { none: {} },
        doctorBookings: { none: {} },
      },
    },
    select: { id: true, createdAt: true },
    take: 100,
  });

  let raised = 0;
  for (const u of users) {
    try {
      const result = await raiseLead({
        userId: u.id,
        trigger: LeadTrigger.SIGNUP_NO_BOOKING,
        serviceType: null,
        summary: `Registered ${u.createdAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}.`,
      });
      if (result?.created) raised++;
    } catch (err) {
      logger.error(`[leads] Signup lead for ${u.id} failed: ${(err as Error).message}`);
    }
  }
  return raised;
}

/// Open leads nobody has reached out to in time: tell the back office once.
export async function sweepSla(now = new Date()): Promise<number> {
  const late = await prisma.crmLead.findMany({
    where: {
      status: { in: OPEN_STATUSES },
      firstContactedAt: null,
      slaNotifiedAt: null,
      firstContactDueAt: { lt: now },
    },
    select: { id: true },
    take: 100,
  });
  for (const lead of late) {
    await prisma.crmLead.update({ where: { id: lead.id }, data: { slaNotifiedAt: now } });
    onLeadSlaBreached(lead.id);
  }
  return late.length;
}

/// Unassigned open leads get another chance when agents come online.
export async function sweepAssignments(): Promise<number> {
  const settings = await getLeadSettings();
  if (!settings.autoAssign) return 0;
  const pool = await prisma.crmLead.findMany({
    where: { status: { in: OPEN_STATUSES }, assignedToId: null, userId: { not: null }, createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) } },
    orderBy: [{ temperature: 'asc' }, { createdAt: 'asc' }],
    select: { id: true },
    take: 50,
  });
  let assigned = 0;
  for (const lead of pool) {
    const agentId = await pickLeadAgent(settings);
    if (!agentId) break;
    await assignLead(lead.id, agentId, null, 'Auto-assigned');
    assigned++;
  }
  return assigned;
}

export async function runLeadSweeps() {
  const results: Record<string, number> = {};
  for (const [name, sweep] of [
    ['intents', () => sweepIntents()],
    ['signups', () => sweepSignups()],
    ['assignments', () => sweepAssignments()],
    ['sla', () => sweepSla()],
  ] as Array<[string, () => Promise<number>]>) {
    try {
      results[name] = await sweep();
    } catch (err) {
      results[name] = -1;
      logger.error(`[leads] ${name} sweep failed: ${(err as Error).message}`);
    }
  }
  return results;
}

let leadTimer: NodeJS.Timeout | null = null;

// ─── Online payments ─────────────────────────────────────────────────────────

type PaidBookingType = 'SERVICE' | 'DOCTOR' | 'NURSING';

/// Who a booking belongs to, what it is for and what it costs.
async function bookingFacts(bookingId: string, bookingType: PaidBookingType) {
  if (bookingType === 'SERVICE') {
    const b = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      select: { id: true, serviceType: true, amount: true, scheduledAt: true, startLocationLat: true, startLocationLng: true, patient: { select: { userId: true } } },
    });
    return b ? { userId: b.patient.userId, serviceType: b.serviceType, amount: Number(b.amount), scheduledFor: b.scheduledAt, lat: b.startLocationLat, lng: b.startLocationLng } : null;
  }
  if (bookingType === 'DOCTOR') {
    const b = await prisma.doctorBooking.findUnique({ where: { id: bookingId }, select: { id: true, amount: true, patient: { select: { userId: true } } } });
    return b ? { userId: b.patient.userId, serviceType: ServiceType.DOCTOR_VISIT, amount: Number(b.amount), scheduledFor: null, lat: null, lng: null } : null;
  }
  const b = await prisma.nursingRequest.findUnique({
    where: { id: bookingId },
    select: { id: true, estimatedPrice: true, scheduledAt: true, startLocationLat: true, startLocationLng: true, address: true, patient: { select: { userId: true } } },
  });
  return b
    ? { userId: b.patient.userId, serviceType: ServiceType.NURSE_VISIT, amount: Number(b.estimatedPrice), scheduledFor: b.scheduledAt, lat: b.startLocationLat, lng: b.startLocationLng }
    : null;
}

/**
 * An online payment order was created for a booking. From here the booking is
 * waiting on money: if it is not paid within the payment wait, the patient is
 * someone who reached payment and left.
 *
 * Keyed to real payment orders rather than to a booking's payment method,
 * because older app builds recorded cash bookings as ONLINE.
 */
export function onPaymentStarted(bookingId: string, bookingType: string) {
  safely('onPaymentStarted', async () => {
    const type = bookingType.toUpperCase() as PaidBookingType;
    if (!['SERVICE', 'DOCTOR', 'NURSING'].includes(type)) return;
    const facts = await bookingFacts(bookingId, type);
    if (!facts) return;
    const now = new Date();

    const existing = await prisma.checkoutIntent.findFirst({ where: { userId: facts.userId, bookingId }, orderBy: { updatedAt: 'desc' } });
    const data = {
      status: CheckoutIntentStatus.ACTIVE,
      paymentState: 'PENDING',
      paymentMethod: 'ONLINE',
      paymentAt: now,
      lastSeenAt: now,
      amount: Number.isFinite(facts.amount) ? facts.amount : null,
    };
    if (existing) {
      await prisma.checkoutIntent.update({ where: { id: existing.id }, data });
      captureIntentIfInstant(existing.id);
      return;
    }
    await prisma.checkoutIntent
      .create({
        data: {
          ...data,
          userId: facts.userId,
          sessionKey: `payment-${bookingId}`,
          serviceType: facts.serviceType,
          flow: 'online_payment',
          step: 'Payment',
          stepIndex: 1,
          stepCount: 1,
          bookingId,
          scheduledFor: facts.scheduledFor,
          lat: facts.lat,
          lng: facts.lng,
        },
      })
      .then((created) => captureIntentIfInstant(created.id))
      .catch((err) => {
        if (!isUniqueViolation(err)) throw err;
      });
  });
}

/// The gateway reported a failed attempt for a booking still waiting on payment.
export function onPaymentAttemptFailed(bookingId: string, reason: string | null) {
  safely('onPaymentAttemptFailed', async () => {
    const where = { bookingId, status: CheckoutIntentStatus.ACTIVE, paymentState: { in: ['PENDING', 'FAILED'] } };
    const waiting = await prisma.checkoutIntent.findMany({ where, select: { id: true } });
    await prisma.checkoutIntent.updateMany({
      where,
      data: { paymentState: 'FAILED', failureReason: reason ?? 'Online payment failed', failureKind: 'PAYMENT' },
    });
    waiting.forEach((w) => captureIntentIfInstant(w.id));
  });
}

/**
 * A booking was paid online. Closes its payment wait, and converts a
 * "left at payment" lead raised for that booking — the patient came back and paid.
 */
export function onBookingPaid(bookingId: string, amount?: unknown) {
  safely('onBookingPaid', async () => {
    const now = new Date();
    // Leads raised from this booking's payment wait, found through the wait
    // itself as well as the booking link.
    const waits = await prisma.checkoutIntent.findMany({ where: { bookingId, leadId: { not: null } }, select: { leadId: true } });
    const waitLeadIds = waits.map((w) => w.leadId as string);
    await prisma.checkoutIntent.updateMany({
      where: { bookingId, status: { in: [CheckoutIntentStatus.ACTIVE, CheckoutIntentStatus.ABANDONED] } },
      data: { status: CheckoutIntentStatus.COMPLETED, paymentState: 'PAID' },
    });

    const leads = await prisma.crmLead.findMany({
      where: {
        OR: [{ sourceBookingId: bookingId }, { id: { in: waitLeadIds } }],
        trigger: LeadTrigger.PAYMENT_ABANDONED,
        convertedBookingId: null,
        status: { in: [...OPEN_STATUSES, 'LOST'] },
      },
    });
    const value = Number(amount);
    for (const lead of leads) {
      const result = await prisma.crmLead.updateMany({
        where: { id: lead.id, convertedBookingId: null },
        data: {
          status: 'CONVERTED',
          convertedBookingId: bookingId,
          convertedAt: now,
          convertedValue: Number.isFinite(value) && value > 0 ? value : lead.estimatedValue,
          closedAt: now,
          lostReason: null,
          openKey: null,
        },
      });
      if (result.count === 0) continue;
      await prisma.crmLeadActivity.create({
        data: {
          leadId: lead.id,
          type: LeadActivityType.CONVERTED,
          note: `Completed the online payment${rupeesText(Number.isFinite(value) && value > 0 ? value : lead.estimatedValue)}.`,
          meta: { bookingId, previousStatus: lead.status } as Prisma.InputJsonValue,
        },
      });
      onLeadConverted(lead.id);
    }
  });
}

let paymentListener = false;

export function startLeadWorker(intervalMinutes = 2) {
  if (!paymentListener) {
    paymentListener = true;
    // Both verified payments and gateway webhooks announce themselves here.
    eventEmitter.on('booking_paid', (booking: { id?: string; amount?: unknown; estimatedPrice?: unknown }) => {
      if (booking?.id) onBookingPaid(booking.id, booking.amount ?? booking.estimatedPrice);
    });
  }
  if (leadTimer) return leadTimer;
  leadTimer = setInterval(() => void runLeadSweeps(), intervalMinutes * 60_000);
  leadTimer.unref?.();
  setTimeout(() => void runLeadSweeps(), 45_000).unref?.();
  logger.info(`Lead capture worker started (every ${intervalMinutes}m)`);
  return leadTimer;
}

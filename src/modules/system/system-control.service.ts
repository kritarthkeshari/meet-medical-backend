import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

/**
 * The emergency controls: what the whole platform is allowed to do right now.
 *
 * Held as one JSON document in `app_configs`, so a change is a single atomic
 * write, it needs no schema to exist, and every instance reads the same thing.
 * The request guard reads it on every API call, so it is cached briefly; the
 * cache also means a database failure keeps enforcing the last known state
 * rather than taking the platform down, or opening it up.
 */

export const SYSTEM_CONTROL_KEY = 'SYSTEM_CONTROL';
const CACHE_MS = 5_000;

export type SystemMode = 'NORMAL' | 'READ_ONLY' | 'SHUTDOWN';
export type PaymentChannel = 'ALL' | 'ONLINE' | 'COD' | 'WALLET';
export type SystemFeature = 'SIGNUPS' | 'COUPONS' | 'WALLET_TOPUP' | 'WALLET_WITHDRAWAL';

/** Service types plus INSTANT_HOME_VISIT, and ALL for "no new bookings at all". */
export const BOOKING_CATEGORIES = [
  'ALL', 'DOCTOR_VISIT', 'INSTANT_HOME_VISIT', 'NURSE_VISIT', 'INJECTION', 'PHYSIOTHERAPY', 'CARETAKER',
  'AMBULANCE', 'LAB_TEST', 'MEDICINE_ORDER', 'MEDICAL_EQUIPMENT',
] as const;
export type BookingCategory = (typeof BOOKING_CATEGORIES)[number];

/** Festivals the patient app has a home-screen design for. */
export const FESTIVE_THEMES = [
  'NEW_YEAR', 'MAKAR_SANKRANTI', 'PONGAL', 'REPUBLIC_DAY', 'HOLI', 'EID', 'BAISAKHI', 'RATH_YATRA', 'RAKSHA_BANDHAN',
  'INDEPENDENCE_DAY', 'JANMASHTAMI', 'GANESH_CHATURTHI', 'ONAM', 'NAVRATRI', 'DURGA_PUJA', 'DUSSEHRA', 'DIWALI', 'CHRISTMAS',
] as const;
export type FestiveTheme = (typeof FESTIVE_THEMES)[number];

export interface Pause {
  paused: boolean;
  /** Shown to patients exactly as written. */
  reason: string | null;
  /** Lifts by itself at this time, if set. */
  until: string | null;
}

export interface PlatformVersion {
  /** Builds below this must update before they can be used. */
  minBuild: number;
  /** Builds below this are invited to update. */
  latestBuild: number;
  storeUrl: string | null;
  message: string | null;
}

export interface FeaturedCoupon {
  enabled: boolean;
  /** Kept when switched off, so the admin's choice is still selected. */
  couponId: string | null;
  /** When this run began. A new run is shown to patients who saw the last one. */
  since: string | null;
}

export interface SystemState {
  version: number;
  mode: {
    value: SystemMode;
    title: string | null;
    reason: string | null;
    /** Planned maintenance: takes effect at this time. Null means now. */
    from: string | null;
    /** Ends by itself at this time. Null means until an admin ends it. */
    until: string | null;
    /** Doctors and patients on a visit can still finish it. */
    keepActiveVisits: boolean;
  };
  payments: Partial<Record<PaymentChannel, Pause>>;
  categories: Partial<Record<BookingCategory, Pause>>;
  features: Partial<Record<SystemFeature, Pause>>;
  appVersion: { android: PlatformVersion; ios: PlatformVersion };
  /** The provider app is a separate app, with its own build numbers and store links. */
  providerAppVersion: { android: PlatformVersion; ios: PlatformVersion };
  featuredCoupon: FeaturedCoupon;
  /** The festival on the patient app's home screen. One at a time. */
  festiveTheme: FestiveTheme | null;
  /** When it was turned on, so the apps can tell this run from an earlier one. */
  festiveThemeSince: string | null;
}

const noVersion = (): PlatformVersion => ({ minBuild: 0, latestBuild: 0, storeUrl: null, message: null });

export const defaultState = (): SystemState => ({
  version: 0,
  mode: { value: 'NORMAL', title: null, reason: null, from: null, until: null, keepActiveVisits: true },
  payments: {},
  categories: {},
  features: {},
  appVersion: { android: noVersion(), ios: noVersion() },
  providerAppVersion: { android: noVersion(), ios: noVersion() },
  featuredCoupon: { enabled: false, couponId: null, since: null },
  festiveTheme: null,
  festiveThemeSince: null,
});

function parseState(raw: string | null | undefined): SystemState {
  if (!raw) return defaultState();
  try {
    const parsed = JSON.parse(raw);
    const base = defaultState();
    return {
      ...base,
      ...parsed,
      mode: { ...base.mode, ...parsed.mode },
      appVersion: {
        android: { ...base.appVersion.android, ...parsed.appVersion?.android },
        ios: { ...base.appVersion.ios, ...parsed.appVersion?.ios },
      },
      providerAppVersion: {
        android: { ...base.providerAppVersion.android, ...parsed.providerAppVersion?.android },
        ios: { ...base.providerAppVersion.ios, ...parsed.providerAppVersion?.ios },
      },
      featuredCoupon: { ...base.featuredCoupon, ...parsed.featuredCoupon },
    };
  } catch (error) {
    logger.error(`System control state is unreadable: ${(error as Error).message}`);
    return defaultState();
  }
}

/** A pause counts only until its end time. */
export function pauseInForce(pause: Pause | undefined, now: Date = new Date()): boolean {
  if (!pause?.paused) return false;
  return !pause.until || new Date(pause.until).getTime() > now.getTime();
}

/** The mode actually in force, allowing for planned start and end times. */
export function effectiveMode(state: SystemState, now: Date = new Date()): SystemMode {
  const { value, from, until } = state.mode;
  if (value === 'NORMAL') return 'NORMAL';
  if (from && new Date(from).getTime() > now.getTime()) return 'NORMAL';
  if (until && new Date(until).getTime() <= now.getTime()) return 'NORMAL';
  return value;
}

/** Why a coupon cannot be offered to everyone, whatever else is going on. */
export function featuredCouponProblem(
  coupon: { assignedUserId: string | null; isActive: boolean; validUntil: Date | null; usageLimit: number | null; usedCount: number },
  now: Date = new Date(),
): string | null {
  if (coupon.assignedUserId) return 'This coupon belongs to one patient, so it cannot be shown to everyone.';
  if (!coupon.isActive) return 'This coupon is switched off.';
  if (coupon.validUntil && coupon.validUntil.getTime() < now.getTime()) return 'This coupon has expired.';
  if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) return 'This coupon has no uses left.';
  return null;
}

let cached: { state: SystemState; at: number } | null = null;

export class SystemControl {
  /** The current state. Never throws: on failure the last known state stands. */
  static async state(): Promise<SystemState> {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.state;
    try {
      const row = await prisma.appConfig.findUnique({ where: { key: SYSTEM_CONTROL_KEY } });
      cached = { state: parseState(row?.value), at: Date.now() };
      return cached.state;
    } catch (error) {
      logger.warn(`Could not read system controls; using the last known: ${(error as Error).message}`);
      if (cached) {
        cached.at = Date.now();
        return cached.state;
      }
      return defaultState();
    }
  }

  static clearCache() {
    cached = null;
  }

  /**
   * Changes the state under a lock, so two admins acting at once cannot
   * overwrite each other, and records who did what.
   */
  static async change(
    actor: { userId: string; name?: string | null },
    action: string,
    target: string | null,
    reason: string | null,
    mutate: (state: SystemState) => void,
  ): Promise<SystemState> {
    const { before, after } = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('docnity:system-control'))`;
      const row = await tx.appConfig.findUnique({ where: { key: SYSTEM_CONTROL_KEY } });
      const current = parseState(row?.value);
      const next: SystemState = JSON.parse(JSON.stringify(current));
      mutate(next);
      next.version = current.version + 1;
      const value = JSON.stringify(next);
      await tx.appConfig.upsert({ where: { key: SYSTEM_CONTROL_KEY }, create: { key: SYSTEM_CONTROL_KEY, value }, update: { value } });
      return { before: current, after: next };
    });
    cached = { state: after, at: Date.now() };
    logger.warn(`System control: ${action}${target ? ` ${target}` : ''} by ${actor.userId}. ${reason ?? ''}`);
    await this.audit(actor, action, target, reason, { before, after });
    return after;
  }

  /** The audit trail must never stand between an admin and the switch. */
  static async audit(
    actor: { userId: string; name?: string | null },
    action: string,
    target: string | null,
    reason: string | null,
    detail: unknown,
  ) {
    try {
      await prisma.systemControlAudit.create({ data: {
        actorId: actor.userId, actorName: actor.name ?? null, action, target, reason,
        detail: detail as Prisma.InputJsonValue,
      } });
    } catch (error) {
      logger.error(`Could not record system control audit for ${action}: ${(error as Error).message}`);
    }
  }

  /** Notices for an audience, live right now. Never throws. */
  static async liveNotices(audience: 'PATIENT' | 'PROVIDER' | 'ALL', now: Date = new Date()) {
    try {
      return await prisma.systemNotice.findMany({
        where: {
          isActive: true,
          ...(audience === 'ALL' ? {} : { audience: { in: ['ALL', audience] } }),
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, title: true, message: true, severity: true, dismissible: true, linkUrl: true, startsAt: true, endsAt: true, updatedAt: true },
      });
    } catch (error) {
      logger.warn(`Could not read system notices: ${(error as Error).message}`);
      return [];
    }
  }

  /**
   * The coupon patients should be offered right now, or why the one an admin
   * switched on is not being offered. Read fresh, so editing or deleting the
   * coupon takes effect without touching this switch. Never throws.
   */
  static async featuredCoupon(state: SystemState, now: Date = new Date()) {
    const { enabled, couponId } = state.featuredCoupon;
    if (!enabled || !couponId) return { coupon: null, issue: null };
    const hidden = (issue: string) => ({ coupon: null, issue });
    try {
      const row = await prisma.coupon.findUnique({ where: { id: couponId } });
      if (!row) return hidden('This coupon was deleted.');
      const problem = featuredCouponProblem(row, now);
      if (problem) return hidden(problem);
      if (row.validFrom && row.validFrom.getTime() > now.getTime()) return hidden('This coupon has not started yet. It will show from its start time.');
      if (effectiveMode(state, now) !== 'NORMAL') return hidden('Hidden while the system is not in normal mode.');
      if (pauseInForce(state.features.COUPONS, now)) return hidden('Hidden while coupons are paused.');
      return {
        issue: null,
        coupon: {
          id: row.id, code: row.code, title: row.title, description: row.description, imageUrl: row.imageUrl,
          discountType: row.discountType, discountValue: row.discountValue, maxDiscount: row.maxDiscount,
          minOrderValue: row.minOrderValue, features: row.features, serviceTypes: row.serviceTypes,
          badgeColor: row.badgeColor, validFrom: row.validFrom, validUntil: row.validUntil,
          featuredSince: state.featuredCoupon.since,
        },
      };
    } catch (error) {
      logger.warn(`Could not read the featured coupon: ${(error as Error).message}`);
      return { coupon: null, issue: null };
    }
  }

  /** What the apps need to know. Lifted pauses and expired windows are gone. */
  static async publicStatus(audience: 'PATIENT' | 'PROVIDER' | 'ALL' = 'PATIENT') {
    const now = new Date();
    const state = await this.state();
    const mode = effectiveMode(state, now);
    const inForce = <K extends string>(items: Partial<Record<K, Pause>>) =>
      Object.fromEntries(Object.entries(items as Record<string, Pause>)
        .filter(([, pause]) => pauseInForce(pause, now))
        .map(([key, pause]) => [key, { reason: pause.reason, until: pause.until }]));
    const planned = state.mode.value !== 'NORMAL' && state.mode.from && new Date(state.mode.from).getTime() > now.getTime();
    return {
      version: state.version,
      serverTime: now.toISOString(),
      mode,
      title: mode === 'NORMAL' ? null : state.mode.title,
      reason: mode === 'NORMAL' ? null : state.mode.reason,
      until: mode === 'NORMAL' ? null : state.mode.until,
      keepActiveVisits: state.mode.keepActiveVisits,
      // Planned maintenance, so the apps can warn ahead of it.
      scheduled: planned
        ? { mode: state.mode.value, title: state.mode.title, reason: state.mode.reason, from: state.mode.from, until: state.mode.until }
        : null,
      payments: inForce(state.payments),
      categories: inForce(state.categories),
      features: inForce(state.features),
      // Each app is told its own rules, under the same field.
      appVersion: audience === 'PROVIDER' ? state.providerAppVersion : state.appVersion,
      notices: await this.liveNotices(audience, now),
      // Coupons are for patients; the provider app has no use for it.
      featuredCoupon: audience === 'PROVIDER' ? null : (await this.featuredCoupon(state, now)).coupon,
      festiveTheme: audience === 'PROVIDER' ? null : state.festiveTheme,
      festiveThemeSince: audience === 'PROVIDER' ? null : state.festiveThemeSince,
    };
  }
}

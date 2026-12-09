import { CareDoseStatus, CareMedicineForm, CareMedicineStatus, CareRoutineLogStatus, CareRoutineType, Prisma, SubscriptionMember } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import redis, { isRedisReady } from '../../utils/redis';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { parseVitals } from './subscriptions.core';
import { logEvent, notifyPatient, notifyStaff } from './subscriptions.engine';
import {
  CareRole,
  HISTORY_DAYS,
  MedicineLike,
  addDays,
  adherenceByDay,
  asDays,
  asTimes,
  daysLeft,
  isLowStock,
  istDay,
  istMinutes,
  logDayProblem,
  medicineDueOn,
  onWeekday,
  slotState,
  summarize,
} from './subscriptions.care.core';

/**
 * The care program of one covered member: their daily routine, medicines and
 * vitals taken at home. One service serves three audiences:
 *
 *   PATIENT   the account holder: sees everything, adds their own tasks and
 *             medicines, sets reminders, ticks off what was done or taken.
 *   PROVIDER  any provider actively assigned to the subscription: full control.
 *   ADMIN     back office: full control, on any subscription.
 *
 * Every read goes through a per-member bundle cached in Redis under a version
 * key; every write bumps the version after it commits, so a reader never sees
 * data older than the last successful write (and the TTL bounds the damage if
 * Redis was down during a write). Time-relative states (due, overdue) are
 * computed per request, never cached.
 */

export interface CareActor {
  role: CareRole;
  userId: string;
}

interface Ctx {
  actor: CareActor;
  sub: { id: string; patientId: string; status: string; planName: string; theme: string };
  member: SubscriptionMember;
}

type RoutineItemRow = Prisma.CareRoutineItemGetPayload<object>;
type MedicineRow = Prisma.CareMedicineGetPayload<object>;

/** Rows as they come back from the cache: dates are ISO strings. */
type Plain<T> = { [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K] };
interface Bundle {
  items: Plain<RoutineItemRow>[];
  medicines: Plain<MedicineRow>[];
  routineLogs: Plain<Prisma.CareRoutineLogGetPayload<object>>[];
  medicineLogs: Plain<Prisma.CareMedicineLogGetPayload<object>>[];
  vitals: Plain<Prisma.CareVitalReadingGetPayload<object>>[];
}

const OPEN_FOR_CARE = ['ACTIVE', 'PAUSED'];
const CACHE_TTL_SECONDS = 120;
const VERSION_TTL_SECONDS = 45 * 86_400;
const verKey = (memberId: string) => `care:v1:ver:${memberId}`;
const bundleKey = (memberId: string, ver: string, day: string) => `care:v1:bundle:${memberId}:${ver}:${day}`;

const ROLE_LABEL: Record<string, string> = { PATIENT: 'Family', PROVIDER: 'Care team', ADMIN: 'Docnity care desk' };
const ROUTINE_LABEL: Record<CareRoutineType, string> = {
  MORNING_CARE: 'Morning care',
  MEDICINE: 'Medicine',
  MEAL: 'Meal',
  ACTIVITY: 'Activity',
  HYDRATION: 'Hydration',
  REST: 'Rest',
  SLEEP: 'Sleep',
  CUSTOM: 'Task',
};

class RetryableWrite extends Error {}

/** Runs a write again when a concurrent writer won a race (unique key or compare-and-set). */
async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (error) {
      const retryable =
        error instanceof RetryableWrite ||
        (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2034'));
      if (!retryable || i >= attempts) {
        if (error instanceof RetryableWrite) throw new ConflictError('Someone else just updated this. Please try again.');
        throw error;
      }
    }
  }
}

const fmtTime = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

export class CareProgramService {
  // ── Access ─────────────────────────────────────────────────────────────────

  static async context(actor: CareActor, subscriptionId: string, memberId: string, opts: { write?: boolean } = {}): Promise<Ctx> {
    let where: Prisma.PatientSubscriptionWhereInput = { id: subscriptionId };
    if (actor.role === 'PATIENT') {
      const p = await prisma.patientProfile.findUnique({ where: { userId: actor.userId }, select: { id: true } });
      if (!p) throw new NotFoundError('Subscription not found.');
      where = { id: subscriptionId, patientId: p.id };
    } else if (actor.role === 'PROVIDER') {
      const s = await prisma.staffProfile.findUnique({ where: { userId: actor.userId }, select: { id: true } });
      if (!s) throw new ForbiddenError('Only providers can open care plans.');
      where = { id: subscriptionId, providers: { some: { staffId: s.id, isActive: true } } };
    }
    const sub = await prisma.patientSubscription.findFirst({
      where,
      select: { id: true, patientId: true, status: true, plan: { select: { name: true, theme: true } } },
    });
    if (!sub) throw new NotFoundError('Subscription not found.');
    const member = await prisma.subscriptionMember.findFirst({ where: { id: memberId, subscriptionId } });
    if (!member) throw new NotFoundError('Member not found.');
    if (opts.write) {
      if (actor.role !== 'ADMIN' && !OPEN_FOR_CARE.includes(sub.status)) throw new BadRequestError('The care plan is not active, so its care program cannot be changed.');
      if (!member.isActive) throw new BadRequestError(`${member.name} is no longer covered by this plan.`);
    }
    return { actor, sub: { id: sub.id, patientId: sub.patientId, status: sub.status, planName: sub.plan.name, theme: sub.plan.theme }, member };
  }

  // ── Cache ──────────────────────────────────────────────────────────────────

  private static async loadBundle(memberId: string, day: string): Promise<Bundle> {
    const from = addDays(day, -(HISTORY_DAYS - 1));
    const [items, medicines, routineLogs, medicineLogs, vitals] = await Promise.all([
      prisma.careRoutineItem.findMany({ where: { memberId }, orderBy: [{ sortOrder: 'asc' }, { time: 'asc' }, { createdAt: 'asc' }] }),
      prisma.careMedicine.findMany({ where: { memberId }, orderBy: [{ createdAt: 'asc' }] }),
      prisma.careRoutineLog.findMany({ where: { memberId, date: { gte: from, lte: day } } }),
      prisma.careMedicineLog.findMany({ where: { memberId, date: { gte: from, lte: day } } }),
      prisma.careVitalReading.findMany({ where: { memberId }, orderBy: { recordedAt: 'desc' }, take: 60 }),
    ]);
    // One shape whether it came from Postgres or Redis.
    return JSON.parse(JSON.stringify({ items, medicines, routineLogs, medicineLogs, vitals })) as Bundle;
  }

  static async bundle(memberId: string, day: string): Promise<Bundle> {
    if (!isRedisReady()) return this.loadBundle(memberId, day);
    let ver = '0';
    try {
      // The version must be read before the database: a write that lands in
      // between bumps it, so whatever we store below is never served again.
      ver = (await redis.get(verKey(memberId))) ?? '0';
      const hit = await redis.get(bundleKey(memberId, ver, day));
      if (hit) return JSON.parse(hit) as Bundle;
    } catch (error) {
      logger.warn(`Care cache read failed: ${(error as Error).message}`);
      return this.loadBundle(memberId, day);
    }
    const fresh = await this.loadBundle(memberId, day);
    try {
      await redis.set(bundleKey(memberId, ver, day), JSON.stringify(fresh), 'EX', CACHE_TTL_SECONDS);
    } catch {
      /* a cache that cannot be written is only slower */
    }
    return fresh;
  }

  /** Called after every committed write to this member's care program. */
  static async invalidate(memberId: string) {
    if (!isRedisReady()) return;
    try {
      await redis.incr(verKey(memberId));
      await redis.expire(verKey(memberId), VERSION_TTL_SECONDS);
    } catch (error) {
      logger.warn(`Care cache invalidation failed for ${memberId}: ${(error as Error).message}`);
    }
  }

  // ── Read ───────────────────────────────────────────────────────────────────

  static async snapshot(actor: CareActor, subscriptionId: string, memberId: string, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId);
    return this.build(ctx, date);
  }

  private static async build(ctx: Ctx, date?: string) {
    const today = istDay();
    const day = date && date <= addDays(today, 30) ? date : today;
    const nowMin = istMinutes();
    const { actor, member, sub } = ctx;
    const [b, visitVitals] = await Promise.all([
      this.bundle(member.id, day),
      // Readings from visits and reports stay live: they are written elsewhere.
      Promise.all([
        prisma.subscriptionVisit.findMany({
          where: { memberId: member.id, vitals: { not: Prisma.AnyNull } },
          select: { completedAt: true, scheduledAt: true, label: true, vitals: true, staff: { select: { user: { select: { name: true } } } } },
          orderBy: { scheduledAt: 'desc' },
          take: 30,
        }),
        prisma.subscriptionReport.findMany({
          where: { memberId: member.id, visitId: null, vitals: { not: Prisma.AnyNull } },
          select: { createdAt: true, title: true, vitals: true },
          orderBy: { createdAt: 'desc' },
          take: 30,
        }),
      ]),
    ]);

    const canManage = actor.role !== 'PATIENT';
    const writable = actor.role === 'ADMIN' || (OPEN_FOR_CARE.includes(sub.status) && member.isActive);
    const mine = (createdByRole: string) => canManage || createdByRole === 'PATIENT';

    // Routine for the day.
    const routineLogs = new Map(b.routineLogs.filter((l) => l.date === day).map((l) => [l.itemId, l]));
    const items = b.items.map((it) => {
      const log = routineLogs.get(it.id) ?? null;
      const scheduled = it.isActive && onWeekday(it.daysOfWeek, day);
      return {
        id: it.id,
        type: it.type,
        typeLabel: ROUTINE_LABEL[it.type],
        title: it.title,
        description: it.description,
        time: it.time,
        endTime: it.endTime,
        durationMinutes: it.durationMinutes,
        daysOfWeek: asDays(it.daysOfWeek),
        targetCount: it.targetCount,
        details: it.details,
        reminderEnabled: it.reminderEnabled,
        remindBeforeMinutes: it.remindBeforeMinutes,
        isActive: it.isActive,
        sortOrder: it.sortOrder,
        createdByRole: it.createdByRole,
        addedBy: ROLE_LABEL[it.createdByRole] ?? it.createdByRole,
        createdAt: it.createdAt,
        updatedAt: it.updatedAt,
        canEdit: writable && mine(it.createdByRole),
        scheduled,
        log: log ? { status: log.status, count: log.count, note: log.note, loggedAt: log.loggedAt, loggedByRole: log.loggedByRole, loggedBy: ROLE_LABEL[log.loggedByRole] } : null,
        state: scheduled ? slotState(log?.status === 'IN_PROGRESS' ? null : log?.status, day, it.time, today, nowMin) : null,
      };
    });
    const scheduledItems = items.filter((i) => i.scheduled);
    const routineDone = scheduledItems.filter((i) => i.log?.status === 'DONE').length;

    // Medicines and the day's doses.
    const doseLogs = new Map(b.medicineLogs.map((l) => [`${l.medicineId}|${l.date}|${l.time}`, l]));
    const medLike = (m: Plain<MedicineRow>): MedicineLike & { id: string } => ({ ...m, times: m.times, daysOfWeek: m.daysOfWeek });
    const medicines = b.medicines.map((m) => {
      const due = medicineDueOn(medLike(m), day);
      return {
        id: m.id,
        name: m.name,
        strength: m.strength,
        form: m.form,
        dose: m.dose,
        doseQuantity: m.doseQuantity,
        times: asTimes(m.times),
        daysOfWeek: asDays(m.daysOfWeek),
        instructions: m.instructions,
        reason: m.reason,
        prescribedBy: m.prescribedBy,
        notes: m.notes,
        startDate: m.startDate,
        endDate: m.endDate,
        status: m.status,
        stockQuantity: m.stockQuantity,
        refillThreshold: m.refillThreshold,
        daysLeft: daysLeft(medLike(m)),
        lowStock: isLowStock(medLike(m)),
        reminderEnabled: m.reminderEnabled,
        remindBeforeMinutes: m.remindBeforeMinutes,
        createdByRole: m.createdByRole,
        addedBy: ROLE_LABEL[m.createdByRole] ?? m.createdByRole,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        canEdit: writable && mine(m.createdByRole),
        dueToday: due,
        doses: due
          ? asTimes(m.times).map((time) => {
              const log = doseLogs.get(`${m.id}|${day}|${time}`);
              return {
                time,
                status: log?.status ?? null,
                takenAt: log?.takenAt ?? null,
                loggedBy: log ? ROLE_LABEL[log.loggedByRole] : null,
                note: log?.note ?? null,
                state: slotState(log?.status, day, time, today, nowMin),
              };
            })
          : [],
      };
    });

    const meds = b.medicines.map(medLike);
    const week = Array.from({ length: 7 }, (_, i) => addDays(day, i - 6));
    const month = Array.from({ length: HISTORY_DAYS }, (_, i) => addDays(day, i - (HISTORY_DAYS - 1)));
    const weekly = adherenceByDay(meds, b.medicineLogs, week, today);
    const monthly = adherenceByDay(meds, b.medicineLogs, month, today);

    // Vitals: home readings plus what visits and reports recorded.
    const readings = [
      ...b.vitals.map((v) => ({
        id: v.id,
        at: v.recordedAt,
        source: v.source === 'PATIENT' ? 'Recorded at home' : `Recorded by ${v.recordedByName ?? ROLE_LABEL[v.source]}`,
        origin: 'HOME' as const,
        canDelete: writable && (canManage || (v.source === 'PATIENT' && v.recordedByUserId === actor.userId)),
        systolic: v.systolic ?? undefined,
        diastolic: v.diastolic ?? undefined,
        pulse: v.pulse ?? undefined,
        spo2: v.spo2 ?? undefined,
        temperature: v.temperature ?? undefined,
        sugar: v.sugar ?? undefined,
        sugarContext: v.sugarContext,
        weight: v.weight ?? undefined,
        respiratoryRate: v.respiratoryRate ?? undefined,
        painScore: v.painScore ?? undefined,
        note: v.note,
      })),
      ...visitVitals[0].map((v) => ({
        id: null,
        at: (v.completedAt ?? v.scheduledAt).toISOString(),
        source: `${v.label}${v.staff?.user?.name ? ` · ${v.staff.user.name}` : ''}`,
        origin: 'VISIT' as const,
        canDelete: false,
        ...parseVitals(v.vitals as Record<string, unknown>),
      })),
      ...visitVitals[1].map((r) => ({
        id: null,
        at: r.createdAt.toISOString(),
        source: r.title,
        origin: 'REPORT' as const,
        canDelete: false,
        ...parseVitals(r.vitals as Record<string, unknown>),
      })),
    ].sort((a, c) => (a.at < c.at ? 1 : -1));
    const latestOf = (k: string) => {
      const r = readings.find((x) => typeof (x as Record<string, unknown>)[k] === 'number');
      return r ? { value: (r as Record<string, unknown>)[k] as number, at: r.at } : null;
    };

    // Recent activity across the last three days.
    const since = addDays(day, -2);
    const itemById = new Map(b.items.map((i) => [i.id, i]));
    const medById = new Map(b.medicines.map((m) => [m.id, m]));
    const activity = [
      ...b.medicineLogs
        .filter((l) => l.date >= since)
        .map((l) => {
          const m = medById.get(l.medicineId);
          return { kind: 'MEDICINE', at: l.updatedAt, title: `${m?.name ?? 'Medicine'}${m?.strength ? ` ${m.strength}` : ''}`, detail: `${fmtTime(l.time)} dose`, status: l.status, by: ROLE_LABEL[l.loggedByRole], date: l.date };
        }),
      ...b.routineLogs
        .filter((l) => l.date >= since)
        .map((l) => {
          const it = itemById.get(l.itemId);
          return { kind: 'ROUTINE', at: l.updatedAt, title: it?.title ?? 'Task', detail: it?.targetCount && l.count != null ? `${l.count} / ${it.targetCount}` : it ? fmtTime(it.time) : '', status: l.status, by: ROLE_LABEL[l.loggedByRole], date: l.date, type: it?.type };
        }),
      ...b.vitals
        .filter((v) => v.recordedAt.slice(0, 10) >= since)
        .map((v) => ({ kind: 'VITALS', at: v.recordedAt, title: 'Vitals recorded', detail: [v.systolic ? `BP ${v.systolic}/${v.diastolic}` : null, v.sugar ? `Sugar ${v.sugar}` : null, v.spo2 ? `SpO₂ ${v.spo2}%` : null].filter(Boolean).join(' · '), status: 'DONE', by: v.recordedByName ?? ROLE_LABEL[v.source], date: istDay(new Date(v.recordedAt)) })),
    ]
      .sort((a, c) => (a.at < c.at ? 1 : -1))
      .slice(0, 30);

    const today_ = weekly[weekly.length - 1];
    return {
      date: day,
      today,
      audience: actor.role,
      permissions: { canManage: writable && canManage, canWrite: writable },
      subscription: { id: sub.id, status: sub.status, planName: sub.planName, theme: sub.theme },
      member: {
        id: member.id,
        name: member.name,
        relation: member.relation,
        age: member.age,
        gender: member.gender,
        photoUrl: member.photoUrl,
        bloodGroup: member.bloodGroup,
        conditions: Array.isArray(member.conditions) ? member.conditions : [],
        allergies: member.allergies,
        isActive: member.isActive,
      },
      routine: {
        items,
        total: scheduledItems.length,
        done: routineDone,
        pending: scheduledItems.filter((i) => !i.log || i.log.status === 'IN_PROGRESS').length,
        percent: scheduledItems.length ? Math.round((routineDone / scheduledItems.length) * 100) : null,
      },
      medicines: {
        list: medicines,
        today: today_,
        weekly,
        last7: summarize(weekly),
        last30: summarize(monthly),
        refillAlerts: medicines.filter((m) => m.lowStock).map((m) => ({ id: m.id, name: m.name, strength: m.strength, stockQuantity: m.stockQuantity, daysLeft: m.daysLeft })),
      },
      vitals: {
        latest: {
          bp: (() => {
            const r = readings.find((x) => typeof x.systolic === 'number');
            return r ? { systolic: r.systolic!, diastolic: r.diastolic ?? null, at: r.at } : null;
          })(),
          pulse: latestOf('pulse'),
          spo2: latestOf('spo2'),
          temperature: latestOf('temperature'),
          sugar: latestOf('sugar'),
          weight: latestOf('weight'),
          respiratoryRate: latestOf('respiratoryRate'),
          painScore: latestOf('painScore'),
        },
        readings: readings.slice(0, 60),
      },
      activity,
    };
  }

  // ── Routine ────────────────────────────────────────────────────────────────

  private static async routineItem(ctx: Ctx, itemId: string) {
    const item = await prisma.careRoutineItem.findFirst({ where: { id: itemId, memberId: ctx.member.id } });
    if (!item) throw new NotFoundError('That routine item no longer exists.');
    return item;
  }

  static async createRoutine(actor: CareActor, subscriptionId: string, memberId: string, body: RoutineInput, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const last = await prisma.careRoutineItem.aggregate({ where: { memberId }, _max: { sortOrder: true } });
    const item = await prisma.careRoutineItem.create({
      data: {
        subscriptionId,
        memberId,
        ...routineData(body),
        type: body.type,
        title: body.title,
        time: body.time,
        sortOrder: (last._max.sortOrder ?? -1) + 1,
        createdByRole: actor.role,
        createdByUserId: actor.userId,
      },
    });
    await this.invalidate(memberId);
    await this.announce(ctx, 'ROUTINE_ADDED', `Routine: ${item.title} added`, `${ROUTINE_LABEL[item.type]} at ${fmtTime(item.time)} for ${ctx.member.name}.`);
    return this.build(ctx, date);
  }

  static async updateRoutine(actor: CareActor, subscriptionId: string, memberId: string, itemId: string, body: Partial<RoutineInput> & { isActive?: boolean; expectedUpdatedAt?: string }, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const item = await this.routineItem(ctx, itemId);
    const { expectedUpdatedAt, ...changes } = body;
    if (actor.role === 'PATIENT' && item.createdByRole !== 'PATIENT') {
      const allowed = ['reminderEnabled', 'remindBeforeMinutes'];
      if (Object.keys(changes).some((k) => !allowed.includes(k))) throw new ForbiddenError('Your care team set this task. You can change its reminder; ask them to change the rest.');
    }
    if (expectedUpdatedAt && new Date(expectedUpdatedAt).getTime() !== item.updatedAt.getTime()) {
      throw new ConflictError('This task was changed by someone else. Reload to see the latest version.');
    }
    const data: Prisma.CareRoutineItemUpdateManyMutationInput = {
      ...routineData(changes),
      ...(changes.type !== undefined ? { type: changes.type } : {}),
      ...(changes.title !== undefined ? { title: changes.title } : {}),
      ...(changes.time !== undefined ? { time: changes.time } : {}),
      ...(changes.isActive !== undefined ? { isActive: changes.isActive } : {}),
      updatedByRole: actor.role,
    };
    // Compare-and-set on updatedAt: two editors saving at once cannot silently overwrite each other.
    const r = await prisma.careRoutineItem.updateMany({ where: { id: item.id, updatedAt: item.updatedAt }, data });
    if (!r.count) throw new ConflictError('This task was changed by someone else. Reload to see the latest version.');
    await this.invalidate(memberId);
    if (actor.role !== 'PATIENT') await this.announce(ctx, 'ROUTINE_UPDATED', `Routine: ${changes.title ?? item.title} updated`, `The care team updated ${ctx.member.name}'s routine.`, { quiet: true });
    return this.build(ctx, date);
  }

  static async deleteRoutine(actor: CareActor, subscriptionId: string, memberId: string, itemId: string, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const item = await this.routineItem(ctx, itemId);
    if (actor.role === 'PATIENT' && item.createdByRole !== 'PATIENT') throw new ForbiddenError('Your care team set this task. Ask them to remove it, or turn off its reminder.');
    await prisma.careRoutineItem.deleteMany({ where: { id: item.id } });
    await this.invalidate(memberId);
    if (actor.role !== 'PATIENT') await this.announce(ctx, 'ROUTINE_REMOVED', `Routine: ${item.title} removed`, `Removed from ${ctx.member.name}'s routine.`, { quiet: true });
    return this.build(ctx, date);
  }

  static async reorderRoutine(actor: CareActor, subscriptionId: string, memberId: string, ids: string[], date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const unique = [...new Set(ids)];
    const found = await prisma.careRoutineItem.count({ where: { memberId, id: { in: unique } } });
    if (found !== unique.length) throw new BadRequestError('The routine changed while you were reordering. Reload and try again.');
    await prisma.$transaction(unique.map((id, i) => prisma.careRoutineItem.update({ where: { id }, data: { sortOrder: i } })));
    await this.invalidate(memberId);
    return this.build(ctx, date);
  }

  static async logRoutine(
    actor: CareActor,
    subscriptionId: string,
    memberId: string,
    itemId: string,
    body: { date: string; status: CareRoutineLogStatus | 'PENDING'; count?: number | null; note?: string | null },
    date?: string,
  ) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const item = await this.routineItem(ctx, itemId);
    const problem = logDayProblem(body.date, istDay(), actor.role);
    if (problem) throw new BadRequestError(problem);
    if (!item.isActive || !onWeekday(item.daysOfWeek, body.date)) throw new BadRequestError(`${item.title} is not on the routine that day.`);

    let status = body.status;
    // A counted task (water) is done once the target is reached.
    if (item.targetCount && body.count != null && (status === 'DONE' || status === 'IN_PROGRESS')) {
      status = body.count >= item.targetCount ? 'DONE' : body.count > 0 ? 'IN_PROGRESS' : 'PENDING';
    }
    const key = { itemId_date: { itemId: item.id, date: body.date } };
    if (status === 'PENDING') {
      await prisma.careRoutineLog.deleteMany({ where: { itemId: item.id, date: body.date } });
    } else {
      const data = { status, count: body.count ?? null, note: body.note ?? null, loggedAt: new Date(), loggedByRole: actor.role, loggedByUserId: actor.userId };
      await withRetry(() => prisma.careRoutineLog.upsert({ where: key, create: { ...data, itemId: item.id, subscriptionId, memberId, date: body.date }, update: data }));
    }
    await this.invalidate(memberId);
    return this.build(ctx, date ?? body.date);
  }

  // ── Medicines ──────────────────────────────────────────────────────────────

  private static async medicine(ctx: Ctx, medicineId: string) {
    const m = await prisma.careMedicine.findFirst({ where: { id: medicineId, memberId: ctx.member.id } });
    if (!m) throw new NotFoundError('That medicine is no longer on the list.');
    return m;
  }

  static async createMedicine(actor: CareActor, subscriptionId: string, memberId: string, body: MedicineInput, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const today = istDay();
    const startDate = body.startDate ?? today;
    if (body.endDate && body.endDate < startDate) throw new BadRequestError('The end date must be on or after the start date.');
    const dup = await prisma.careMedicine.findFirst({
      where: { memberId, status: { in: ['ACTIVE', 'PAUSED'] }, name: { equals: body.name.trim(), mode: 'insensitive' }, strength: body.strength?.trim() || null },
      select: { id: true },
    });
    if (dup) throw new ConflictError(`${body.name}${body.strength ? ` ${body.strength}` : ''} is already on ${ctx.member.name}'s list. Edit it instead.`);
    const m = await prisma.careMedicine.create({
      data: {
        subscriptionId,
        memberId,
        ...medicineData(body),
        name: body.name.trim(),
        dose: body.dose,
        times: asTimes(body.times),
        startDate,
        status: body.endDate && body.endDate < today ? 'COMPLETED' : 'ACTIVE',
        createdByRole: actor.role,
        createdByUserId: actor.userId,
      },
    });
    await this.invalidate(memberId);
    const label = `${m.name}${m.strength ? ` ${m.strength}` : ''}`;
    await this.announce(ctx, 'MEDICINE_ADDED', `Medicine added: ${label}`, `${m.dose} at ${asTimes(m.times).map(fmtTime).join(', ')} for ${ctx.member.name}.`);
    return this.build(ctx, date);
  }

  static async updateMedicine(actor: CareActor, subscriptionId: string, memberId: string, medicineId: string, body: Partial<MedicineInput> & { status?: CareMedicineStatus; expectedUpdatedAt?: string }, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const m = await this.medicine(ctx, medicineId);
    const { expectedUpdatedAt, status, ...changes } = body;
    if (actor.role === 'PATIENT' && m.createdByRole !== 'PATIENT') {
      const allowed = ['reminderEnabled', 'remindBeforeMinutes', 'stockQuantity', 'refillThreshold'];
      if (status !== undefined || Object.keys(changes).some((k) => !allowed.includes(k))) {
        throw new ForbiddenError('This medicine was prescribed by the care team. You can set its reminder and stock; ask them to change the dose or stop it.');
      }
    }
    if (expectedUpdatedAt && new Date(expectedUpdatedAt).getTime() !== m.updatedAt.getTime()) {
      throw new ConflictError('This medicine was changed by someone else. Reload to see the latest version.');
    }
    const today = istDay();
    const startDate = changes.startDate ?? m.startDate;
    let endDate = changes.endDate !== undefined ? changes.endDate : m.endDate;
    if (status === 'STOPPED' || status === 'COMPLETED') {
      // Doses up to today stay in the adherence history; nothing is due after.
      if (!endDate || endDate > today) endDate = startDate > today ? addDays(startDate, -1) : today;
    } else if (status === 'ACTIVE' && endDate && endDate < today) {
      endDate = null;
    }
    if (changes.endDate && changes.endDate < startDate) throw new BadRequestError('The end date must be on or after the start date.');
    const data: Prisma.CareMedicineUpdateManyMutationInput = {
      ...medicineData(changes),
      ...(changes.name !== undefined ? { name: changes.name.trim() } : {}),
      ...(changes.dose !== undefined ? { dose: changes.dose } : {}),
      ...(changes.times !== undefined ? { times: asTimes(changes.times) } : {}),
      ...(changes.startDate !== undefined ? { startDate } : {}),
      endDate,
      ...(status !== undefined ? { status } : {}),
      updatedByRole: actor.role,
    };
    const r = await prisma.careMedicine.updateMany({ where: { id: m.id, updatedAt: m.updatedAt }, data });
    if (!r.count) throw new ConflictError('This medicine was changed by someone else. Reload to see the latest version.');
    await this.invalidate(memberId);
    const label = `${changes.name ?? m.name}${(changes.strength ?? m.strength) ? ` ${changes.strength ?? m.strength}` : ''}`;
    const what = status && status !== m.status ? { ACTIVE: 'restarted', PAUSED: 'paused', COMPLETED: 'course completed', STOPPED: 'stopped' }[status] : 'updated';
    if (actor.role !== 'PATIENT' || m.createdByRole === 'PATIENT') {
      await this.announce(ctx, 'MEDICINE_UPDATED', `Medicine ${what}: ${label}`, `${ctx.member.name}'s medicine was ${what}.`, { quiet: actor.role === 'PATIENT' && !status });
    }
    return this.build(ctx, date);
  }

  /** Removes a medicine with no history; one that has doses logged is stopped instead, so adherence stays true. */
  static async deleteMedicine(actor: CareActor, subscriptionId: string, memberId: string, medicineId: string, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const m = await this.medicine(ctx, medicineId);
    if (actor.role === 'PATIENT' && m.createdByRole !== 'PATIENT') throw new ForbiddenError('This medicine was prescribed by the care team. Ask them to stop it.');
    const logged = await prisma.careMedicineLog.count({ where: { medicineId: m.id } });
    if (logged) {
      const today = istDay();
      await prisma.careMedicine.update({
        where: { id: m.id },
        data: { status: 'STOPPED', endDate: !m.endDate || m.endDate > today ? (m.startDate > today ? addDays(m.startDate, -1) : today) : m.endDate, updatedByRole: actor.role },
      });
    } else {
      await prisma.careMedicine.deleteMany({ where: { id: m.id } });
    }
    await this.invalidate(memberId);
    await this.announce(ctx, 'MEDICINE_REMOVED', `Medicine removed: ${m.name}${m.strength ? ` ${m.strength}` : ''}`, `Removed from ${ctx.member.name}'s medicines.`, { quiet: actor.role === 'PATIENT' });
    return this.build(ctx, date);
  }

  /**
   * Marks one scheduled dose. Taking a dose uses stock; un-taking gives it
   * back. Concurrent taps resolve through the (medicine, day, time) unique key
   * and a compare-and-set on the previous status, so stock moves exactly once.
   */
  static async logDose(
    actor: CareActor,
    subscriptionId: string,
    memberId: string,
    medicineId: string,
    body: { date: string; time: string; status: CareDoseStatus | 'PENDING'; note?: string | null },
    date?: string,
  ) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const m = await this.medicine(ctx, medicineId);
    const problem = logDayProblem(body.date, istDay(), actor.role);
    if (problem) throw new BadRequestError(problem);
    if (!medicineDueOn(m, body.date) || !asTimes(m.times).includes(body.time)) {
      throw new BadRequestError(`No dose of ${m.name} is scheduled at ${fmtTime(body.time)} that day.`);
    }
    const before = { ...m };
    const updated = await withRetry(() =>
      prisma.$transaction(async (tx) => {
        const prev = await tx.careMedicineLog.findUnique({ where: { medicineId_date_time: { medicineId: m.id, date: body.date, time: body.time } } });
        if (body.status === 'PENDING') {
          if (prev) {
            const r = await tx.careMedicineLog.deleteMany({ where: { id: prev.id, status: prev.status } });
            if (!r.count) throw new RetryableWrite();
          }
        } else {
          const data = {
            status: body.status,
            takenAt: body.status === 'TAKEN' ? new Date() : null,
            note: body.note ?? null,
            loggedByRole: actor.role,
            loggedByUserId: actor.userId,
          };
          if (prev) {
            const r = await tx.careMedicineLog.updateMany({ where: { id: prev.id, status: prev.status }, data });
            if (!r.count) throw new RetryableWrite();
          } else {
            await tx.careMedicineLog.create({ data: { ...data, medicineId: m.id, subscriptionId, memberId, date: body.date, time: body.time } });
          }
        }
        const wasTaken = prev?.status === 'TAKEN';
        const isTaken = body.status === 'TAKEN';
        if (wasTaken !== isTaken) {
          const delta = (isTaken ? -1 : 1) * (m.doseQuantity > 0 ? m.doseQuantity : 1);
          await tx.$executeRaw`UPDATE "care_medicines" SET "stockQuantity" = GREATEST(0, "stockQuantity" + ${delta}) WHERE "id" = ${m.id} AND "stockQuantity" IS NOT NULL`;
        }
        return tx.careMedicine.findUniqueOrThrow({ where: { id: m.id } });
      }),
    );
    await this.invalidate(memberId);
    if (!isLowStock(before) && isLowStock(updated)) {
      const left = daysLeft(updated);
      await notifyPatient(ctx.sub.patientId, 'Refill reminder', `${updated.name} for ${ctx.member.name} is running low${left !== null ? ` (about ${left} day${left === 1 ? '' : 's'} left)` : ''}.`, {
        type: 'CARE_REFILL',
        subscriptionId,
        memberId,
        memberName: ctx.member.name,
      });
    }
    return this.build(ctx, date ?? body.date);
  }

  static async refill(actor: CareActor, subscriptionId: string, memberId: string, medicineId: string, body: { quantity: number; mode?: 'ADD' | 'SET' }, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const m = await this.medicine(ctx, medicineId);
    if (body.mode === 'SET' || m.stockQuantity === null) {
      await prisma.careMedicine.update({ where: { id: m.id }, data: { stockQuantity: body.quantity } });
    } else {
      await prisma.careMedicine.update({ where: { id: m.id }, data: { stockQuantity: { increment: body.quantity } } });
    }
    await this.invalidate(memberId);
    await logEvent(prisma, subscriptionId, { type: 'MEDICINE_REFILLED', title: `Refilled: ${m.name}`, description: `${body.mode === 'SET' ? 'Stock set to' : 'Added'} ${body.quantity} for ${ctx.member.name}.`, actorRole: actor.role, actorId: actor.userId });
    return this.build(ctx, date);
  }

  // ── Vitals ─────────────────────────────────────────────────────────────────

  static async recordVitals(actor: CareActor, subscriptionId: string, memberId: string, body: VitalsInput, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const recordedAt = body.recordedAt ? new Date(body.recordedAt) : new Date();
    if (recordedAt.getTime() > Date.now() + 5 * 60_000) throw new BadRequestError('A reading cannot be in the future.');
    if (recordedAt.getTime() < Date.now() - 60 * 86_400_000) throw new BadRequestError('Readings older than 60 days cannot be added.');
    const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    const { recordedAt: _ignored, ...values } = body;
    const reading = await prisma.careVitalReading.create({
      data: { ...values, subscriptionId, memberId, recordedAt, source: actor.role, recordedByUserId: actor.userId, recordedByName: actor.role === 'PATIENT' ? null : user?.name ?? null },
    });
    await this.invalidate(memberId);

    const flags = [
      reading.systolic && reading.diastolic && (reading.systolic >= 140 || reading.diastolic >= 90) ? `BP ${reading.systolic}/${reading.diastolic}` : null,
      reading.spo2 && reading.spo2 < 94 ? `SpO₂ ${reading.spo2}%` : null,
      reading.sugar && (reading.sugar > 200 || reading.sugar < 70) ? `sugar ${reading.sugar} mg/dL` : null,
      reading.temperature && reading.temperature > 100.4 ? `temperature ${reading.temperature}°F` : null,
      reading.pulse && (reading.pulse > 110 || reading.pulse < 50) ? `pulse ${reading.pulse}` : null,
    ].filter(Boolean);
    if (flags.length) {
      const msg = `${ctx.member.name}: ${flags.join(', ')} needs attention.`;
      await logEvent(prisma, subscriptionId, { type: 'VITALS_ALERT', title: 'Vitals out of range', description: msg, actorRole: actor.role, actorId: actor.userId });
      if (actor.role === 'PATIENT') await this.notifyTeam(subscriptionId, 'Vitals need attention', msg, memberId);
      else await notifyPatient(ctx.sub.patientId, 'Vitals need attention', msg, { type: 'CARE_VITALS', subscriptionId, memberId, memberName: ctx.member.name });
    } else if (actor.role !== 'PATIENT') {
      await notifyPatient(ctx.sub.patientId, 'New vitals recorded', `The care team recorded ${ctx.member.name}'s vitals.`, { type: 'CARE_VITALS', subscriptionId, memberId, memberName: ctx.member.name });
    }
    return this.build(ctx, date);
  }

  static async deleteVitals(actor: CareActor, subscriptionId: string, memberId: string, readingId: string, date?: string) {
    const ctx = await this.context(actor, subscriptionId, memberId, { write: true });
    const r = await prisma.careVitalReading.findFirst({ where: { id: readingId, memberId } });
    if (!r) throw new NotFoundError('That reading no longer exists.');
    if (actor.role === 'PATIENT' && (r.source !== 'PATIENT' || r.recordedByUserId !== actor.userId)) throw new ForbiddenError('Only the care team can remove readings they recorded.');
    await prisma.careVitalReading.deleteMany({ where: { id: r.id } });
    await this.invalidate(memberId);
    return this.build(ctx, date);
  }

  // ── Telling the other side ─────────────────────────────────────────────────

  /**
   * Shares a change with the other side: the family when the care team made
   * it, the care team when the family did. Never fails the write.
   */
  private static async announce(ctx: Ctx, type: string, title: string, description: string, opts: { quiet?: boolean } = {}) {
    try {
      await logEvent(prisma, ctx.sub.id, { type, title, description, actorRole: ctx.actor.role, actorId: ctx.actor.userId, meta: { memberId: ctx.member.id } });
      if (opts.quiet) return;
      if (ctx.actor.role === 'PATIENT') await this.notifyTeam(ctx.sub.id, title, description, ctx.member.id);
      else await notifyPatient(ctx.sub.patientId, title, description, { type: 'CARE_PROGRAM', subscriptionId: ctx.sub.id, memberId: ctx.member.id, memberName: ctx.member.name });
    } catch (error) {
      logger.warn(`Care program announcement failed: ${(error as Error).message}`);
    }
  }

  private static async notifyTeam(subscriptionId: string, title: string, body: string, memberId: string) {
    const team = await prisma.subscriptionProviderAssignment.findMany({ where: { subscriptionId, isActive: true }, select: { staffId: true } });
    await Promise.all([...new Set(team.map((t) => t.staffId))].map((staffId) => notifyStaff(staffId, title, body, { type: 'CARE_PROGRAM', subscriptionId, memberId })));
  }
}

// ── Input mapping ────────────────────────────────────────────────────────────

export interface RoutineInput {
  type: CareRoutineType;
  title: string;
  description?: string | null;
  time: string;
  endTime?: string | null;
  durationMinutes?: number | null;
  daysOfWeek?: number[];
  targetCount?: number | null;
  details?: Record<string, unknown> | null;
  reminderEnabled?: boolean;
  remindBeforeMinutes?: number;
}

export interface MedicineInput {
  name: string;
  strength?: string | null;
  form?: CareMedicineForm;
  dose: string;
  doseQuantity?: number;
  times: string[];
  daysOfWeek?: number[];
  instructions?: string | null;
  reason?: string | null;
  prescribedBy?: string | null;
  notes?: string | null;
  startDate?: string;
  endDate?: string | null;
  stockQuantity?: number | null;
  refillThreshold?: number | null;
  reminderEnabled?: boolean;
  remindBeforeMinutes?: number;
}

export interface VitalsInput {
  recordedAt?: string;
  systolic?: number | null;
  diastolic?: number | null;
  pulse?: number | null;
  spo2?: number | null;
  temperature?: number | null;
  sugar?: number | null;
  sugarContext?: string | null;
  weight?: number | null;
  respiratoryRate?: number | null;
  painScore?: number | null;
  note?: string | null;
}

/** The optional routine fields present in `b`; undefined means "leave as is". */
function routineData(b: Partial<RoutineInput>) {
  const out: Record<string, unknown> = {};
  if (b.description !== undefined) out.description = b.description || null;
  if (b.endTime !== undefined) out.endTime = b.endTime || null;
  if (b.durationMinutes !== undefined) out.durationMinutes = b.durationMinutes ?? null;
  if (b.daysOfWeek !== undefined) out.daysOfWeek = asDays(b.daysOfWeek);
  if (b.targetCount !== undefined) out.targetCount = b.targetCount ?? null;
  if (b.details !== undefined) out.details = (b.details ?? Prisma.JsonNull) as Prisma.InputJsonValue;
  if (b.reminderEnabled !== undefined) out.reminderEnabled = b.reminderEnabled;
  if (b.remindBeforeMinutes !== undefined) out.remindBeforeMinutes = b.remindBeforeMinutes;
  return out;
}

function medicineData(b: Partial<MedicineInput>) {
  const out: Record<string, unknown> = {};
  const nullable = ['instructions', 'reason', 'prescribedBy', 'notes'] as const;
  for (const k of nullable) if (b[k] !== undefined) out[k] = b[k] || null;
  if (b.strength !== undefined) out.strength = b.strength?.trim() || null;
  if (b.form !== undefined) out.form = b.form;
  if (b.doseQuantity !== undefined) out.doseQuantity = b.doseQuantity;
  if (b.daysOfWeek !== undefined) out.daysOfWeek = asDays(b.daysOfWeek);
  if (b.endDate !== undefined) out.endDate = b.endDate || null;
  if (b.stockQuantity !== undefined) out.stockQuantity = b.stockQuantity ?? null;
  if (b.refillThreshold !== undefined) out.refillThreshold = b.refillThreshold ?? null;
  if (b.reminderEnabled !== undefined) out.reminderEnabled = b.reminderEnabled;
  if (b.remindBeforeMinutes !== undefined) out.remindBeforeMinutes = b.remindBeforeMinutes;
  return out;
}

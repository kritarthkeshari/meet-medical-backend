import { Router } from 'express';
import { z } from 'zod';
import { Prisma, Role } from '@prisma/client';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import validate from '../../middleware/validate.middleware';
import prisma from '../../utils/prisma';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { LOCK_SCOPES, lockMinutes } from './slot-locks.service';
import { SHIFT_PRICING_MODES, shiftView } from '../nursing/care-pricing';
import { publishAvailabilityChange } from './availability-events';

/** Tells open booking screens a lock changed (both old and new reach, on an edit). */
function announceLock(row: { scope: string; serviceType: string | null; nursingServiceId: string | null; staffProfileId: string | null; fromDate: string; toDate: string }) {
  publishAvailabilityChange({
    kind: 'locks',
    scope: row.scope,
    serviceType: row.serviceType,
    nursingServiceIds: row.nursingServiceId ? [row.nursingServiceId] : [],
    staffProfileId: row.staffProfileId,
    fromDate: row.fromDate,
    toDate: row.toDate,
  });
}

const announceShifts = (ids: string[] = []) => publishAvailabilityChange({ kind: 'shifts', nursingServiceIds: ids });

/**
 * Admin: booking locks (closed dates / windows) and duration-care shifts.
 *
 * Mounted at /api/v1/admin/slot-locks (module: bookings) and
 * /api/v1/admin/service-shifts (module: services) — see API_RULES in
 * access-control/modules.ts. Team members get READ/WRITE per their role;
 * deleting stays with the super admin, as everywhere in the panel.
 */

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const time = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$|^24:00$/, 'Use HH:MM (24-hour)');
const SERVICE_TYPES = ['DOCTOR_VISIT', 'NURSE_VISIT', 'PHYSIOTHERAPY', 'CARETAKER', 'INJECTION', 'AMBULANCE', 'MEDICAL_EQUIPMENT', 'MEDICINE_ORDER', 'LAB_TEST'] as const;

const lockBody = z.object({
  scope: z.enum(LOCK_SCOPES),
  serviceType: z.enum(SERVICE_TYPES).nullish(),
  nursingServiceId: z.string().uuid().nullish(),
  staffProfileId: z.string().uuid().nullish(),
  fromDate: dateKey,
  toDate: dateKey.nullish(),
  startTime: time.nullish(),
  endTime: time.nullish(),
  reason: z.string().trim().max(200).nullish(),
  isActive: z.boolean().optional(),
});

type LockBody = z.infer<typeof lockBody>;

/** Checks a lock is complete and coherent; returns what is stored. */
async function normaliseLock(body: LockBody) {
  const toDate = body.toDate || body.fromDate;
  if (toDate < body.fromDate) throw new BadRequestError('The end date is before the start date.');
  const start = lockMinutes(body.startTime ?? null);
  const end = lockMinutes(body.endTime ?? null);
  if ((body.startTime && !body.endTime) || (!body.startTime && body.endTime)) {
    throw new BadRequestError('Give both a start and an end time, or neither for the whole day.');
  }
  if (start != null && end != null && end <= start) {
    throw new BadRequestError('The end time must be after the start time.');
  }
  const out = {
    scope: body.scope,
    serviceType: null as string | null,
    nursingServiceId: null as string | null,
    staffProfileId: null as string | null,
    fromDate: body.fromDate,
    toDate,
    startTime: body.startTime || null,
    endTime: body.endTime || null,
    reason: body.reason?.trim() || null,
  };
  if (body.scope === 'SERVICE_TYPE') {
    if (!body.serviceType) throw new BadRequestError('Choose the kind of booking to lock.');
    out.serviceType = body.serviceType;
  } else if (body.scope === 'NURSING_SERVICE') {
    if (!body.nursingServiceId) throw new BadRequestError('Choose the service to lock.');
    const exists = await prisma.nursingService.count({ where: { id: body.nursingServiceId } });
    if (!exists) throw new BadRequestError('That service no longer exists.');
    out.nursingServiceId = body.nursingServiceId;
  } else if (body.scope === 'PROVIDER') {
    if (!body.staffProfileId) throw new BadRequestError('Choose the provider to lock.');
    const exists = await prisma.staffProfile.count({ where: { id: body.staffProfileId } });
    if (!exists) throw new BadRequestError('That provider no longer exists.');
    out.staffProfileId = body.staffProfileId;
  }
  return out;
}

/** Adds what the list shows: the service's and provider's names. */
async function withNames<T extends { nursingServiceId: string | null; staffProfileId: string | null }>(rows: T[]) {
  const serviceIds = [...new Set(rows.map((r) => r.nursingServiceId).filter((x): x is string => !!x))];
  const staffIds = [...new Set(rows.map((r) => r.staffProfileId).filter((x): x is string => !!x))];
  const [services, staff] = await Promise.all([
    serviceIds.length ? prisma.nursingService.findMany({ where: { id: { in: serviceIds } }, select: { id: true, name: true } }) : [],
    staffIds.length
      ? prisma.staffProfile.findMany({ where: { id: { in: staffIds } }, select: { id: true, staffType: true, user: { select: { name: true } } } })
      : [],
  ]);
  const serviceName = new Map(services.map((s) => [s.id, s.name]));
  const staffName = new Map(staff.map((s) => [s.id, `${s.user?.name ?? 'Provider'} (${String(s.staffType).toLowerCase()})`]));
  return rows.map((r) => ({
    ...r,
    nursingServiceName: r.nursingServiceId ? serviceName.get(r.nursingServiceId) ?? null : null,
    providerName: r.staffProfileId ? staffName.get(r.staffProfileId) ?? null : null,
  }));
}

export const slotLockAdminRoutes = Router();
slotLockAdminRoutes.use(authenticate, restrictTo(Role.ADMIN));

slotLockAdminRoutes.get(
  '/',
  validate(z.object({
    query: z.object({
      includePast: z.enum(['true', 'false']).optional(),
      scope: z.enum(LOCK_SCOPES).optional(),
      nursingServiceId: z.string().uuid().optional(),
    }),
  })),
  async (req, res, next) => {
    try {
      const where: Prisma.BookingSlotLockWhereInput = {};
      if (req.query.includePast !== 'true') {
        const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
        where.toDate = { gte: today };
      }
      if (typeof req.query.scope === 'string') where.scope = req.query.scope;
      // One service's own closures (what its settings page shows).
      if (typeof req.query.nursingServiceId === 'string') {
        where.scope = 'NURSING_SERVICE';
        where.nursingServiceId = req.query.nursingServiceId;
      }
      const rows = await prisma.bookingSlotLock.findMany({ where, orderBy: [{ fromDate: 'asc' }, { startTime: 'asc' }], take: 500 });
      res.json({ status: 'success', data: await withNames(rows) });
    } catch (error) { next(error); }
  },
);

/// A lock for a date range, or — with `dates` — one lock per specific date
/// (e.g. the 3rd, 7th and 15th), created together or not at all.
const createLockBody = lockBody
  .extend({
    fromDate: dateKey.optional(),
    dates: z.array(dateKey).min(1).max(60).optional(),
  })
  .refine((b) => !!b.fromDate || !!b.dates?.length, { message: 'Choose the date(s) to lock.' });

slotLockAdminRoutes.post('/', validate(z.object({ body: createLockBody })), async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof createLockBody>;
    const days = body.dates?.length
      ? [...new Set(body.dates)].sort()
      : [body.fromDate as string];
    const ranges = body.dates?.length
      ? days.map((d) => ({ fromDate: d, toDate: d }))
      : [{ fromDate: body.fromDate as string, toDate: body.toDate || (body.fromDate as string) }];
    const prepared = await Promise.all(
      ranges.map((r) => normaliseLock({ ...body, fromDate: r.fromDate, toDate: r.toDate })),
    );
    const rows = await prisma.$transaction(
      prepared.map((data) =>
        prisma.bookingSlotLock.create({
          data: { ...data, isActive: body.isActive ?? true, createdById: req.user?.id ?? null },
        }),
      ),
    );
    if (rows.length > 0) {
      announceLock({ ...rows[0], fromDate: rows[0].fromDate, toDate: rows[rows.length - 1].toDate });
    }
    const named = await withNames(rows);
    res.status(201).json({ status: 'success', data: named.length === 1 ? named[0] : named });
  } catch (error) { next(error); }
});

slotLockAdminRoutes.patch(
  '/:id',
  validate(z.object({ params: z.object({ id: z.string().uuid() }), body: lockBody.partial() })),
  async (req, res, next) => {
    try {
      const current = await prisma.bookingSlotLock.findUnique({ where: { id: req.params.id } });
      if (!current) throw new NotFoundError('Lock not found');
      const merged = { ...current, ...req.body } as LockBody;
      const data = await normaliseLock(merged);
      const row = await prisma.bookingSlotLock.update({
        where: { id: current.id },
        data: { ...data, ...(typeof req.body.isActive === 'boolean' ? { isActive: req.body.isActive } : {}) },
      });
      announceLock(current);
      announceLock(row);
      res.json({ status: 'success', data: (await withNames([row]))[0] });
    } catch (error) { next(error); }
  },
);

slotLockAdminRoutes.delete('/:id', validate(z.object({ params: z.object({ id: z.string().uuid() }) })), async (req, res, next) => {
  try {
    const removed = await prisma.bookingSlotLock.delete({ where: { id: req.params.id } }).catch(() => {
      throw new NotFoundError('Lock not found');
    });
    announceLock(removed);
    res.json({ status: 'success', data: { id: req.params.id } });
  } catch (error) { next(error); }
});

// ── Shifts ─────────────────────────────────────────────────────────────────

const shiftBody = z.object({
  name: z.string().trim().min(2, 'Name the shift').max(60),
  description: z.string().trim().max(120).nullish(),
  startTime: time.nullish(),
  hours: z.number().int().min(1).max(24).nullish(),
  pricingMode: z.enum(SHIFT_PRICING_MODES),
  value: z.number().finite(),
  nursingServiceIds: z.array(z.string().uuid()).max(200).optional(),
  displayOrder: z.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
});

function checkShiftValue(mode: string, value: number) {
  if (mode === 'MULTIPLIER' && (value <= 0 || value > 10)) {
    throw new BadRequestError('A multiplier must be above 0 and at most 10 (1 = no change, 1.5 = +50%).');
  }
  if (mode === 'FIXED_PER_DAY' && value <= 0) throw new BadRequestError('A per-day rate must be above 0.');
  if (Math.abs(value) > 1_000_000) throw new BadRequestError('That amount is too large.');
}

export const serviceShiftAdminRoutes = Router();
serviceShiftAdminRoutes.use(authenticate, restrictTo(Role.ADMIN));

serviceShiftAdminRoutes.get('/', async (_req, res, next) => {
  try {
    const rows = await prisma.serviceShift.findMany({ orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }] });
    res.json({ status: 'success', data: rows.map(shiftView) });
  } catch (error) { next(error); }
});

serviceShiftAdminRoutes.post('/', validate(z.object({ body: shiftBody })), async (req, res, next) => {
  try {
    const b = req.body as z.infer<typeof shiftBody>;
    checkShiftValue(b.pricingMode, b.value);
    const row = await prisma.serviceShift.create({
      data: {
        name: b.name,
        description: b.description || null,
        startTime: b.startTime || null,
        hours: b.hours ?? null,
        pricingMode: b.pricingMode,
        value: b.value,
        nursingServiceIds: b.nursingServiceIds ?? [],
        displayOrder: b.displayOrder ?? 0,
        isActive: b.isActive ?? true,
      },
    });
    announceShifts(row.nursingServiceIds);
    res.status(201).json({ status: 'success', data: shiftView(row) });
  } catch (error) { next(error); }
});

serviceShiftAdminRoutes.patch(
  '/:id',
  validate(z.object({ params: z.object({ id: z.string().uuid() }), body: shiftBody.partial() })),
  async (req, res, next) => {
    try {
      const current = await prisma.serviceShift.findUnique({ where: { id: req.params.id } });
      if (!current) throw new NotFoundError('Shift not found');
      const b = req.body as Partial<z.infer<typeof shiftBody>>;
      checkShiftValue(b.pricingMode ?? current.pricingMode, b.value ?? Number(current.value));
      const row = await prisma.serviceShift.update({
        where: { id: current.id },
        data: {
          ...(b.name !== undefined ? { name: b.name } : {}),
          ...(b.description !== undefined ? { description: b.description || null } : {}),
          ...(b.startTime !== undefined ? { startTime: b.startTime || null } : {}),
          ...(b.hours !== undefined ? { hours: b.hours ?? null } : {}),
          ...(b.pricingMode !== undefined ? { pricingMode: b.pricingMode } : {}),
          ...(b.value !== undefined ? { value: b.value } : {}),
          ...(b.nursingServiceIds !== undefined ? { nursingServiceIds: b.nursingServiceIds } : {}),
          ...(b.displayOrder !== undefined ? { displayOrder: b.displayOrder } : {}),
          ...(b.isActive !== undefined ? { isActive: b.isActive } : {}),
        },
      });
      announceShifts([...current.nursingServiceIds, ...row.nursingServiceIds]);
      res.json({ status: 'success', data: shiftView(row) });
    } catch (error) { next(error); }
  },
);

serviceShiftAdminRoutes.delete('/:id', validate(z.object({ params: z.object({ id: z.string().uuid() }) })), async (req, res, next) => {
  try {
    const removed = await prisma.serviceShift.delete({ where: { id: req.params.id } }).catch(() => {
      throw new NotFoundError('Shift not found');
    });
    announceShifts(removed.nursingServiceIds);
    res.json({ status: 'success', data: { id: req.params.id } });
  } catch (error) { next(error); }
});

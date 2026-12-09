import { z } from 'zod';
import { CareDoseStatus, CareMedicineForm, CareMedicineStatus, CareRoutineLogStatus, CareRoutineType } from '@prisma/client';
import { TIME_RE, isValidDay } from './subscriptions.care.core';

/**
 * Request shapes for the care program. The same bodies serve the patient,
 * provider and admin routes; only the path prefix differs.
 */

const id = z.string().uuid('Invalid id');
const day = z.string().refine(isValidDay, 'Use a date like 2026-11-25');
const time = z.string().regex(TIME_RE, 'Use a time like 07:30');
const weekdays = z.array(z.number().int().min(1).max(7)).max(7);
const text = (max: number) => z.string().trim().max(max);
/** Concurrency guard: the updatedAt the editor loaded. A stale one is refused (409). */
const expected = z.string().datetime({ offset: true }).optional();

const memberParams = z.object({ id, memberId: id });
const dateQuery = z.object({ date: day.optional() }).passthrough();

export const careSnapshotSchema = z.object({ params: memberParams, query: dateQuery });

// ── Routine ──────────────────────────────────────────────────────────────────

const routineBody = z.object({
  type: z.nativeEnum(CareRoutineType),
  title: text(120).min(2, 'Give the task a name'),
  description: text(1000).nullish(),
  time,
  endTime: time.nullish(),
  durationMinutes: z.number().int().min(1).max(24 * 60).nullish(),
  daysOfWeek: weekdays.optional(),
  targetCount: z.number().int().min(1).max(50).nullish(),
  details: z.record(z.union([z.string().max(500), z.number(), z.boolean(), z.null()])).nullish(),
  reminderEnabled: z.boolean().optional(),
  remindBeforeMinutes: z.number().int().min(0).max(240).optional(),
});

export const routineCreateSchema = z.object({ params: memberParams, query: dateQuery, body: routineBody });
export const routineUpdateSchema = z.object({
  params: memberParams.extend({ itemId: id }),
  query: dateQuery,
  body: routineBody.partial().extend({ isActive: z.boolean().optional(), expectedUpdatedAt: expected }),
});
export const routineItemSchema = z.object({ params: memberParams.extend({ itemId: id }), query: dateQuery });
export const routineReorderSchema = z.object({ params: memberParams, query: dateQuery, body: z.object({ ids: z.array(id).min(1).max(200) }) });
export const routineLogSchema = z.object({
  params: memberParams.extend({ itemId: id }),
  query: dateQuery,
  body: z.object({
    date: day,
    /** PENDING clears the entry (undo). */
    status: z.union([z.nativeEnum(CareRoutineLogStatus), z.literal('PENDING')]),
    count: z.number().int().min(0).max(100).nullish(),
    note: text(300).nullish(),
  }),
});

// ── Medicines ────────────────────────────────────────────────────────────────

const medicineBody = z.object({
  name: text(120).min(2, 'Enter the medicine name'),
  strength: text(40).nullish(),
  form: z.nativeEnum(CareMedicineForm).optional(),
  dose: text(60).min(1, 'Enter the dose, e.g. 1 tablet'),
  doseQuantity: z.number().positive().max(100).optional(),
  times: z.array(time).min(1, 'Add at least one time').max(8),
  daysOfWeek: weekdays.optional(),
  instructions: text(200).nullish(),
  reason: text(200).nullish(),
  prescribedBy: text(120).nullish(),
  notes: text(2000).nullish(),
  startDate: day.optional(),
  endDate: day.nullish(),
  stockQuantity: z.number().min(0).max(100_000).nullish(),
  refillThreshold: z.number().min(0).max(10_000).nullish(),
  reminderEnabled: z.boolean().optional(),
  remindBeforeMinutes: z.number().int().min(0).max(240).optional(),
});

const withDates = <T extends z.ZodTypeAny>(s: T) =>
  s.refine((b: { startDate?: string; endDate?: string | null }) => !b.startDate || !b.endDate || b.endDate >= b.startDate, {
    message: 'The end date must be on or after the start date',
    path: ['endDate'],
  });

export const medicineCreateSchema = z.object({ params: memberParams, query: dateQuery, body: withDates(medicineBody) });
export const medicineUpdateSchema = z.object({
  params: memberParams.extend({ medicineId: id }),
  query: dateQuery,
  body: withDates(medicineBody.partial().extend({ status: z.nativeEnum(CareMedicineStatus).optional(), expectedUpdatedAt: expected })),
});
export const medicineItemSchema = z.object({ params: memberParams.extend({ medicineId: id }), query: dateQuery });
export const medicineLogSchema = z.object({
  params: memberParams.extend({ medicineId: id }),
  query: dateQuery,
  body: z.object({
    date: day,
    time,
    status: z.union([z.nativeEnum(CareDoseStatus), z.literal('PENDING')]),
    note: text(300).nullish(),
  }),
});
export const medicineRefillSchema = z.object({
  params: memberParams.extend({ medicineId: id }),
  query: dateQuery,
  body: z.object({ quantity: z.number().positive().max(100_000), mode: z.enum(['ADD', 'SET']).optional() }),
});

// ── Vitals ───────────────────────────────────────────────────────────────────

export const vitalsCreateSchema = z.object({
  params: memberParams,
  query: dateQuery,
  body: z
    .object({
      recordedAt: z.string().datetime({ offset: true }).optional(),
      systolic: z.number().int().min(50).max(260).nullish(),
      diastolic: z.number().int().min(30).max(180).nullish(),
      pulse: z.number().int().min(20).max(250).nullish(),
      spo2: z.number().int().min(50).max(100).nullish(),
      temperature: z.number().min(90).max(110).nullish(),
      sugar: z.number().min(20).max(800).nullish(),
      sugarContext: z.enum(['FASTING', 'POST_MEAL', 'RANDOM']).nullish(),
      weight: z.number().min(1).max(400).nullish(),
      respiratoryRate: z.number().int().min(4).max(80).nullish(),
      painScore: z.number().int().min(0).max(10).nullish(),
      note: text(500).nullish(),
    })
    .refine((b) => (b.systolic == null) === (b.diastolic == null), { message: 'Enter both systolic and diastolic', path: ['diastolic'] })
    .refine((b) => b.systolic == null || b.diastolic == null || b.systolic > b.diastolic, { message: 'Systolic must be higher than diastolic', path: ['systolic'] })
    .refine(
      (b) => ['systolic', 'pulse', 'spo2', 'temperature', 'sugar', 'weight', 'respiratoryRate', 'painScore'].some((k) => b[k as keyof typeof b] != null),
      { message: 'Enter at least one reading' },
    ),
});
export const vitalsItemSchema = z.object({ params: memberParams.extend({ readingId: id }), query: dateQuery });

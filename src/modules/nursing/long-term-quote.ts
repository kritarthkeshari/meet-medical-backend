import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import { quoteCare, shiftsForService, type CareQuote } from './care-pricing';
import { isShiftPackage, pickShiftOption } from './shift-package-pricing';
import { hhmmMinutes, planLongTermSchedule, weekdaysLabel, type LongTermScheduleRequest } from './long-term-schedule';
import { isDateKey, loadLocks, serviceTypesForNursingType } from '../scheduling/slot-locks.service';

/**
 * The server's price for long-term care booked as a schedule (start date, end
 * date, days of the week). The quote endpoint and booking create both call
 * this, so what the app shows and what the booking is charged come from the
 * same code.
 */

export interface LongTermQuoteInput {
  nursingServiceId: string;
  carePlanId?: string | null;
  nurseCount?: number | null;
  shiftId?: string | null;
  shiftName?: string | null;
  /** Which of a shift package's own shifts. */
  packageShiftId?: string | null;
  lat?: number | null;
  lng?: number | null;
  schedule: LongTermScheduleRequest;
  /** Minute of day the care starts when the shift has no start time of its own. */
  fallbackStartMinute?: number | null;
  /** Booking create: the booking's own ServiceType, for its locks. */
  serviceType?: string | null;
  now?: Date;
}

export interface LongTermQuote extends CareQuote {
  schedule: {
    startDate: string;
    endDate: string;
    weekdays: number[];
    weekdaysLabel: string;
    spanDays: number;
    careDays: number;
    /** "HH:MM" each care day starts. */
    startTime: string;
    dates: string[];
  };
  /** Each care day's start, as ISO instants (what the booking is filed with). */
  startsAt: string[];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The minute of day the chosen shift starts: its own start time, else the caller's, else 08:00 (20:00 for a night shift). */
async function shiftStartMinute(
  input: LongTermQuoteInput,
  plan?: Parameters<typeof pickShiftOption>[0] | null,
): Promise<number> {
  // A shift package carries its own shifts, each with its start time.
  const option = plan && isShiftPackage(plan) ? pickShiftOption(plan, input.packageShiftId ?? null) : null;
  const own = option ? hhmmMinutes(option.startTime) : null;
  if (own != null) return own;
  if (input.shiftId || input.shiftName) {
    const shifts = await shiftsForService(input.nursingServiceId);
    const wanted = input.shiftId
      ? shifts.find((s) => s.id === input.shiftId)
      : shifts.find((s) => s.name.trim().toLowerCase() === String(input.shiftName).trim().toLowerCase());
    const own = hhmmMinutes(wanted?.startTime);
    if (own != null) return own;
  }
  const fallback = Number(input.fallbackStartMinute);
  if (input.fallbackStartMinute != null && Number.isFinite(fallback) && fallback >= 0 && fallback < 24 * 60) {
    return Math.floor(fallback);
  }
  return /night/i.test(String(input.shiftName ?? '')) ? 20 * 60 : 8 * 60;
}

export async function quoteLongTerm(input: LongTermQuoteInput): Promise<LongTermQuote> {
  const service = await prisma.nursingService.findUnique({
    where: { id: input.nursingServiceId },
    select: {
      id: true, type: true, isActive: true, workingDays: true,
      carePlans: input.carePlanId
        ? {
          where: { id: input.carePlanId },
          select: { id: true, pricingModel: true, shiftStartTime: true, shiftHours: true, shiftsPerDay: true, ratePerShift: true, shiftOptions: true },
        }
        : false,
    },
  });
  if (!service || !service.isActive) throw new BadRequestError('This service is no longer available.');

  const carePlan = input.carePlanId
    ? ((service as any).carePlans as Array<{ id: string } & Parameters<typeof pickShiftOption>[0]> | undefined)
      ?.find((p) => p.id === input.carePlanId) ?? null
    : null;
  const startMinute = await shiftStartMinute(input, carePlan);
  const serviceTypes = [
    ...(input.serviceType ? [input.serviceType] : []),
    ...serviceTypesForNursingType(service.type),
  ];
  const valid = isDateKey(input.schedule?.startDate) && isDateKey(input.schedule?.endDate)
    && input.schedule.endDate >= input.schedule.startDate;
  const locks = valid
    ? await loadLocks({ serviceTypes, nursingServiceId: service.id, staffProfileId: null }, input.schedule.startDate, input.schedule.endDate)
    : [];

  const plan = planLongTermSchedule(input.schedule, {
    workingDays: service.workingDays,
    startMinute,
    locks,
    now: input.now,
  });

  const quote = await quoteCare({
    nursingServiceId: service.id,
    carePlanId: input.carePlanId ?? null,
    careDays: plan.careDays,
    nurseCount: input.nurseCount ?? 1,
    shiftId: input.shiftId ?? null,
    shiftName: input.shiftId ? null : input.shiftName ?? null,
    packageShiftId: input.packageShiftId ?? null,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    startDate: plan.startDate,
    endDate: plan.endDate,
  });

  return {
    ...quote,
    schedule: {
      startDate: plan.startDate,
      endDate: plan.endDate,
      weekdays: plan.weekdays,
      weekdaysLabel: weekdaysLabel(plan.weekdays),
      spanDays: plan.spanDays,
      careDays: plan.careDays,
      startTime: `${pad(Math.floor(startMinute / 60))}:${pad(startMinute % 60)}`,
      dates: plan.dates,
    },
    startsAt: plan.startsAt,
  };
}

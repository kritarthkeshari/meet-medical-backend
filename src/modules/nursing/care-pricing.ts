import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError } from '../../utils/errors';
import { planRatePerShiftForArea, pricePlanForArea, priceServiceForArea, resolveServiceArea } from '../locations/location-pricing.service';
import { discountAmount, isShiftPackage, normaliseDiscountType, pickShiftOption, priceShiftPackage, readShiftOptions, shiftWindowLabel, type DiscountType } from './shift-package-pricing';
import { applyDurationDiscount } from '../../utils/duration-discount.util';
import { addDays, isDateKey } from '../scheduling/slot-locks.service';

/**
 * The price of duration care — long-term nursing and caretaking, booked as a
 * run of days in a shift.
 *
 * The app shows this quote and the booking is charged it: the server works it
 * out from the service, the area the visit is in, the package (or the custom
 * day count), the nurses and the shift, never from a figure the app sent.
 *
 *   daily rate   package: its price, read as a per-day rate up to ₹2000 and as
 *                the whole package above that (price ÷ days) — how packages
 *                have always been shown;
 *                custom days: the service's per-day price for the area, else
 *                its own per-day price; only when neither is set, the
 *                longest package's daily rate.
 *   care charges round(daily rate × days) × nurses
 *   shift        MULTIPLIER    care × (value − 1)
 *                ADD_PER_DAY   value × days × nurses
 *                FIXED_PER_DAY round(value × days) × nurses − care charges
 *   shift package  (a package with its own shift and rate — see
 *                shift-package-pricing.ts) rate per shift × shifts per day ×
 *                days × nurses, less the package's own flat / % discount; the
 *                shared shift list does not apply to it
 *   long stay    the package's own long-stay tiers when it has any, else the
 *                service's duration discount, on care + shift − package discount
 *   total        what the service costs, before platform fees and coupons
 */

export const SHIFT_PRICING_MODES = ['MULTIPLIER', 'ADD_PER_DAY', 'FIXED_PER_DAY'] as const;
export type ShiftPricingMode = (typeof SHIFT_PRICING_MODES)[number];

/** Above this a package price is the whole package, at or below it a daily rate. */
const PACKAGE_TOTAL_THRESHOLD = 2000;

export interface ShiftView {
  id: string;
  name: string;
  description: string | null;
  startTime: string | null;
  hours: number | null;
  pricingMode: ShiftPricingMode;
  value: number;
  displayOrder: number;
  nursingServiceIds: string[];
  isActive: boolean;
}

type ShiftRow = {
  id: string;
  name: string;
  description: string | null;
  startTime: string | null;
  hours: number | null;
  pricingMode: string;
  value: Prisma.Decimal | number;
  displayOrder: number;
  nursingServiceIds: string[];
  isActive: boolean;
};

export function shiftView(row: ShiftRow): ShiftView {
  const mode = (SHIFT_PRICING_MODES as readonly string[]).includes(row.pricingMode)
    ? (row.pricingMode as ShiftPricingMode)
    : 'MULTIPLIER';
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    startTime: row.startTime,
    hours: row.hours,
    pricingMode: mode,
    value: Number(row.value),
    displayOrder: row.displayOrder,
    nursingServiceIds: row.nursingServiceIds ?? [],
    isActive: row.isActive,
  };
}

/** Active shifts offered for a service, in display order. */
export async function shiftsForService(nursingServiceId?: string | null): Promise<ShiftView[]> {
  try {
    const rows = await prisma.serviceShift.findMany({
      where: { isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return rows
      .filter((r) => !nursingServiceId || r.nursingServiceIds.length === 0 || r.nursingServiceIds.includes(nursingServiceId))
      .map(shiftView);
  } catch (err) {
    // Before the migration has run there are simply no managed shifts.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2021') return [];
    throw err;
  }
}

/** One shift's effect on care charges for a booking. */
export function shiftAdjustment(shift: Pick<ShiftView, 'pricingMode' | 'value'>, care: number, dailyRate: number, days: number, nurses: number): number {
  const v = Number(shift.value) || 0;
  switch (shift.pricingMode) {
    case 'ADD_PER_DAY':
      return Math.round(v * days * nurses);
    case 'FIXED_PER_DAY':
      return Math.round(v * days) * nurses - care;
    case 'MULTIPLIER':
    default:
      return Math.round((v - 1) * care);
  }
}

/** The per-day reading of a package price. */
export function packageDailyRate(price: number, durationDays: number): number {
  return price > PACKAGE_TOTAL_THRESHOLD && durationDays > 0 ? price / durationDays : price;
}

export interface CareQuoteInput {
  nursingServiceId: string;
  carePlanId?: string | null;
  /** Custom duration, used when there is no package. */
  days?: number | null;
  nurseCount?: number | null;
  shiftId?: string | null;
  /** Older builds send the shift by name only. */
  shiftName?: string | null;
  /** Which of a shift package's own shifts; its first when not given. */
  packageShiftId?: string | null;
  lat?: number | null;
  lng?: number | null;
  /** "YYYY-MM-DD" IST; when given the quote carries the end date. */
  startDate?: string | null;
  /** When the patient picked individual dates, they are the days of care. */
  visitDates?: string[] | null;
  /**
   * Days of care from a long-term schedule (chosen weekdays over a date
   * range). Overrides the package's own length: the package — or the custom
   * per-day price — sets the daily rate, applied to exactly these days.
   */
  careDays?: number | null;
  /** The schedule's last date, when the care days are not consecutive. */
  endDate?: string | null;
}

export interface CareQuote {
  nursingServiceId: string;
  carePlanId: string | null;
  carePlanName: string | null;
  custom: boolean;
  days: number;
  nurseCount: number;
  dailyRate: number;
  careCharges: number;
  shift: (Pick<ShiftView, 'id' | 'name' | 'pricingMode' | 'value' | 'startTime' | 'hours'> & { adjustment: number }) | null;
  /** A shift package's own discount (flat or percentage), already inside priceBeforeDiscount. */
  packageDiscount: { type: DiscountType; value: number; amount: number } | null;
  /** A shift package's discount for booking more nurses, already inside priceBeforeDiscount. */
  nurseDiscount: { type: DiscountType; value: number; amount: number; minNurses: number; label: string } | null;
  /** The shift a shift package carries. */
  packageShift: {
    id: string;
    label: string;
    hours: number | null;
    startTime: string | null;
    window: string | null;
    shiftsPerDay: number;
    ratePerShift: number;
  } | null;
  priceBeforeDiscount: number;
  durationDiscount: { amount: number; minDays: number; label: string } | null;
  /** The service amount the booking is charged, before platform fees and coupons. */
  total: number;
  startDate: string | null;
  endDate: string | null;
  priceLocationId: string | null;
}

const MAX_DAYS = 366;

export async function quoteCare(input: CareQuoteInput): Promise<CareQuote> {
  const service = await prisma.nursingService.findUnique({
    where: { id: input.nursingServiceId },
    include: { carePlans: { where: { isActive: true } } },
  });
  if (!service || !service.isActive) throw new BadRequestError('This service is no longer available.');

  const area = input.lat != null && input.lng != null
    ? await resolveServiceArea(service.id, input.lat, input.lng)
    : null;
  const priced = priceServiceForArea(service, area);
  const nurses = Math.min(20, Math.max(1, Math.floor(Number(input.nurseCount) || 1)));

  let days: number;
  let dailyRate: number;
  let plan: (typeof service.carePlans)[number] | null = null;
  let packagePrice: ReturnType<typeof priceShiftPackage> | null = null;

  const scheduled = input.careDays != null ? Math.floor(Number(input.careDays)) : null;
  if (scheduled != null && !(scheduled >= 1)) throw new BadRequestError('None of the chosen days fall between these dates.');
  if (scheduled != null && scheduled > MAX_DAYS) throw new BadRequestError(`Care can be booked for up to ${MAX_DAYS} days at a time.`);

  if (input.carePlanId) {
    plan = service.carePlans.find((p) => p.id === input.carePlanId) ?? null;
    if (!plan) throw new BadRequestError('That care package is no longer available. Please pick another.');
    const planDays = Math.max(1, plan.durationDays || 1);
    days = scheduled ?? planDays;
    if (isShiftPackage(plan)) {
      const options = readShiftOptions(plan);
      const option = pickShiftOption(plan, input.packageShiftId ?? null);
      if (!option) throw new BadRequestError('That shift is no longer offered in this package. Please pick another.');
      packagePrice = priceShiftPackage(plan, {
        days,
        nurses,
        option,
        ratePerShift: planRatePerShiftForArea(plan, area, option.id, options[0]?.id === option.id),
      });
      dailyRate = packagePrice.dailyRate;
    } else {
      dailyRate = packageDailyRate(pricePlanForArea(plan, area).price, planDays);
    }
  } else {
    const picked = Array.isArray(input.visitDates) ? input.visitDates.length : 0;
    days = scheduled ?? Math.floor(Number(input.days) || picked || 0);
    if (days < 1) throw new BadRequestError('Please enter how many days of care you need.');
    if (days > MAX_DAYS) throw new BadRequestError(`Custom care can be booked for up to ${MAX_DAYS} days at a time.`);
    const perDay = priced.perDayPrice;
    if (perDay != null && perDay > 0) {
      dailyRate = perDay;
    } else {
      // No per-day price set for this service: the longest package's daily
      // rate, the same fallback the app has always shown.
      const longest = [...service.carePlans]
        .filter((p) => p.durationDays > 0 && !(p.sessionCount && p.sessionCount > 0))
        .sort((a, b) => b.durationDays - a.durationDays)[0];
      if (!longest) throw new BadRequestError('Custom durations are not priced for this service yet. Please pick a package.');
      dailyRate = packageDailyRate(pricePlanForArea(longest, area).price, longest.durationDays);
    }
  }

  const careCharges = packagePrice ? packagePrice.baseAmount : Math.round(dailyRate * days) * nurses;

  let shift: CareQuote['shift'] = null;
  // A shift package already says which shift it is and what it costs.
  if (!packagePrice && (input.shiftId || input.shiftName)) {
    const shifts = await shiftsForService(service.id);
    const wanted = input.shiftId
      ? shifts.find((s) => s.id === input.shiftId)
      : shifts.find((s) => s.name.trim().toLowerCase() === String(input.shiftName).trim().toLowerCase());
    if (!wanted && input.shiftId) {
      throw new BadRequestError('That shift is no longer offered for this service. Please pick another.');
    }
    if (wanted) {
      shift = {
        id: wanted.id,
        name: wanted.name,
        pricingMode: wanted.pricingMode,
        value: wanted.value,
        startTime: wanted.startTime,
        hours: wanted.hours,
        adjustment: shiftAdjustment(wanted, careCharges, dailyRate, days, nurses),
      };
    }
  }

  // A fixed-price package's own discount (a shift package's is inside
  // packagePrice): percentage of the care charges, or a flat amount for the
  // package as sold (its days, one nurse), pro-rated like a shift package's.
  let fixedDiscount: CareQuote['packageDiscount'] = null;
  if (plan && !packagePrice) {
    const type = normaliseDiscountType(plan.discountType);
    const value = Number(plan.discountValue ?? 0);
    if (type && value > 0) {
      const planDays = Math.max(1, plan.durationDays || 1);
      const amount = discountAmount(type, type === 'FLAT' ? Math.round((value * days * nurses) / planDays) : value, careCharges);
      if (amount > 0) fixedDiscount = { type, value, amount };
    }
  }
  const packageDiscount = packagePrice?.discount ?? fixedDiscount;
  const nurseDiscount = packagePrice?.nurseDiscount ?? null;
  const priceBeforeDiscount = Math.max(
    0,
    careCharges + (shift?.adjustment ?? 0) - (packageDiscount?.amount ?? 0) - (nurseDiscount?.amount ?? 0),
  );
  const discounted = await applyDurationDiscount({
    nursingServiceId: service.id,
    carePlanId: plan?.id ?? null,
    days,
    total: priceBeforeDiscount,
  });
  const total = Math.max(0, Math.round(discounted.total));

  const startDate = isDateKey(input.startDate) ? input.startDate : null;
  return {
    nursingServiceId: service.id,
    carePlanId: plan?.id ?? null,
    carePlanName: plan?.name ?? null,
    custom: !plan,
    days,
    nurseCount: nurses,
    dailyRate: Math.round(dailyRate * 100) / 100,
    careCharges,
    shift,
    packageDiscount,
    nurseDiscount,
    packageShift: packagePrice && plan
      ? {
        id: packagePrice.option.id,
        label: packagePrice.option.label,
        hours: packagePrice.option.hours,
        startTime: packagePrice.option.startTime,
        window: shiftWindowLabel(packagePrice.option.startTime, packagePrice.option.hours),
        shiftsPerDay: packagePrice.shiftsPerDay,
        ratePerShift: packagePrice.ratePerShift,
      }
      : null,
    priceBeforeDiscount,
    durationDiscount: discounted.discount,
    total,
    startDate,
    endDate: isDateKey(input.endDate) ? input.endDate : startDate ? addDays(startDate, days - 1) : null,
    priceLocationId: priced.priceLocationId,
  };
}

export class PriceChangedError extends ConflictError {
  public readonly code = 'PRICE_CHANGED';
  constructor(message: string, public details: Record<string, unknown> = {}) {
    super(message);
  }
}

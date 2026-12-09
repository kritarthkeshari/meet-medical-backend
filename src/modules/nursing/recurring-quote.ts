import prisma from '../../utils/prisma';
import { BadRequestError } from '../../utils/errors';
import SettingsService from '../settings/settings.service';
import { priceServiceForArea, resolveServiceArea } from '../locations/location-pricing.service';
import { listDurationDiscounts, resolveDurationDiscount } from '../../utils/duration-discount.util';
import { loadLocks, serviceTypesForNursingType } from '../scheduling/slot-locks.service';
import { priceMedicalKit } from './medical-kit-pricing';
import {
  normaliseRecurringConfig,
  planRecurring,
  recurringVisitCharges,
  type RecurringConfig,
  type RecurringRequest,
  type RecurringVisit,
} from './recurring-schedule';

/**
 * The price of a recurring schedule, worked out the way the booking will be
 * charged: visit charges, the admin's % discount, the service's long-stay
 * discount (by scheduled days), the platform fee and any medical kit — the
 * same lines the app shows, in the same order. Platform *fees* (GST etc.) and
 * coupons are added at checkout as for every booking.
 */
export interface RecurringQuote {
  serviceId: string;
  config: RecurringConfig;
  perVisitPrice: number;
  days: number;
  visitsPerDay: number;
  visitCount: number;
  visitCharges: number;
  percentDiscount: number;
  durationDiscount: number;
  durationDiscountLabel: string | null;
  platformFee: number;
  kitCost: number;
  /** What the booking is charged before checkout fees and coupons. */
  total: number;
  startDate: string;
  endDate: string;
  dates: string[];
  times: { start: string; end: string; label: string }[];
  visits: RecurringVisit[];
  verifiedKitSelection: unknown;
}

const SERVICE_SELECT = {
  id: true,
  type: true,
  isActive: true,
  basePrice: true,
  perDayPrice: true,
  strikeBasePrice: true,
  strikePerDayPrice: true,
  workingDays: true,
  timeSlots: true,
  slotMinutes: true,
  minNoticeMinutes: true,
  recurringConfig: true,
  medicalKit: true,
} as const;

async function loadService(serviceId: string) {
  const service = await prisma.nursingService.findUnique({ where: { id: serviceId }, select: SERVICE_SELECT });
  if (!service || !service.isActive) throw new BadRequestError('This service is no longer available.');
  return service;
}

/** The per-visit price for an area: the admin's recurring price, else the service's visit price there. */
async function perVisitFor(service: Awaited<ReturnType<typeof loadService>>, config: RecurringConfig, lat?: number | null, lng?: number | null) {
  if (config.perVisitPrice != null) return config.perVisitPrice;
  const area = lat != null && lng != null ? await resolveServiceArea(service.id, lat, lng) : null;
  const price = priceServiceForArea(service, area).basePrice;
  if (price == null || price <= 0) throw new BadRequestError('Recurring visits are not priced for this service yet.');
  return price;
}

/** What the booking screen needs before anything is chosen. */
export async function recurringSetup(serviceId: string, lat?: number | null, lng?: number | null) {
  const service = await loadService(serviceId);
  const config = normaliseRecurringConfig(service.recurringConfig);
  const perVisitPrice = config.enabled ? await perVisitFor(service, config, lat, lng).catch(() => null) : null;
  // Every rule the price depends on, sent once, so the app can price each
  // change of days, dates, visits or slots on the device — no request per
  // tap. quoteRecurring applies the same rules; the booking is re-priced on
  // the server regardless.
  const [rates, durationRules] = await Promise.all([
    SettingsService.getPricingConfig(),
    listDurationDiscounts(service.id),
  ]);
  return {
    serviceId: service.id,
    config,
    perVisitPrice,
    workingDays: service.workingDays,
    slotMinutes: service.slotMinutes,
    minNoticeMinutes: service.minNoticeMinutes,
    pricing: {
      discountPercent: rates.discountPercent > 0 ? rates.discountPercent : 0,
      platformFee: rates.platformFee > 0 ? rates.platformFee : 0,
      durationRules: durationRules.map((r) => ({ minDays: r.minDays, amount: r.amount, label: r.label })),
    },
  };
}

export async function quoteRecurring(input: {
  serviceId: string;
  request: RecurringRequest;
  lat?: number | null;
  lng?: number | null;
  kitSelection?: unknown;
  now?: Date;
}): Promise<RecurringQuote> {
  const service = await loadService(input.serviceId);
  const config = normaliseRecurringConfig(service.recurringConfig);
  const locks = await loadLocks(
    { nursingServiceId: service.id, serviceTypes: serviceTypesForNursingType(service.type) },
    input.request.startDate,
    input.request.endDate,
  );
  const plan = planRecurring(service, config, input.request, locks, input.now);
  const perVisitPrice = await perVisitFor(service, config, input.lat, input.lng);
  const visitsPerDay = plan.times.length;
  const days = plan.dates.length;

  const visitCharges = recurringVisitCharges(perVisitPrice, days, visitsPerDay, config.extraVisitPercent);
  const rates = await SettingsService.getPricingConfig();
  const percentDiscount = rates.discountPercent > 0 ? Math.round((visitCharges * rates.discountPercent) / 100) : 0;
  const rule = await resolveDurationDiscount(service.id, days);
  const durationDiscount = rule ? Math.max(0, Math.min(rule.amount, visitCharges - percentDiscount)) : 0;
  const platformFee = rates.platformFee > 0 ? rates.platformFee : 0;
  const { kitCost, verifiedKitSelection } = priceMedicalKit(service.medicalKit, input.kitSelection ?? null);
  const total = Math.max(0, visitCharges - percentDiscount - durationDiscount + platformFee) + kitCost;

  return {
    serviceId: service.id,
    config,
    perVisitPrice,
    days,
    visitsPerDay,
    visitCount: plan.visitCount,
    visitCharges,
    percentDiscount,
    durationDiscount,
    durationDiscountLabel: rule?.label ?? null,
    platformFee,
    kitCost,
    total,
    startDate: input.request.startDate,
    endDate: input.request.endDate,
    dates: plan.dates,
    times: plan.times.map(({ start, end, label }) => ({ start, end, label })),
    visits: plan.visits,
    verifiedKitSelection,
  };
}

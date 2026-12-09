import { BookingRefundService } from '../payments/booking-refund.service';
import prisma from '../../utils/prisma';
import { assertTakingNewWork } from '../providers/provider-status';
import { servicePresentation } from './service-presentation';
import { createReview } from '../reviews/reviews.service';
import { onNursingRequestCreated } from '../admin-notifications/admin-notifications.hooks';
import { onBookingCreated as leadsOnBookingCreated } from '../crm/lead-capture.service';
import { NursingRequestStatus, Prisma, StaffType, VerificationStatus } from '@prisma/client';
import { NotFoundError, BadRequestError } from '../../utils/errors';
import { UploadsService } from '../uploads/uploads.service';
import { calculateHaversineDistance } from '../../utils/pricing';
import { PushNotificationService } from '../../utils/push-notification';
import logger from '../../utils/logger';
import ServiceabilityService from '../locations/serviceability.service';
import {
  priceServiceForArea,
  pricePlanForArea,
  planRatePerShiftForArea,
  resolveServiceArea,
  resolveServiceAreaById,
  type AreaPrices,
} from '../locations/location-pricing.service';
import { assertSlotBookable, assertVisitTimesBookable, localDateKey, parseSlotStartMinutes, slotsForDate, upcomingDays } from './service-slots';
import {
  addDays,
  assertNotLocked,
  checksForInstants,
  dayLock,
  istParts,
  loadLocks,
  lockCalendar,
  serviceTypesForNursingType,
} from '../scheduling/slot-locks.service';
import { packageDailyRate, quoteCare, shiftAdjustment, shiftsForService } from './care-pricing';
import { applyLongStayTiers, discountAmount, isShiftPackage, normaliseDiscountType, priceShiftPackage, readLongStayTiers, readNurseTiers, readShiftOptions, shiftWindowLabel } from './shift-package-pricing';
import { kitSelectionFrom, priceMedicalKit } from './medical-kit-pricing';
import LocationsService from '../locations/locations.service';
import { notifyBookingCancelled, notifyBookingRescheduled } from '../../utils/booking-lifecycle-notify';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import { applyDurationDiscount, listDurationDiscounts } from '../../utils/duration-discount.util';
import { isSessionPlan, planValidityDays, plannedVisitCount } from '../../utils/care-plan';
import SettingsService from '../settings/settings.service';
import { BookingPaymentService } from '../bookings/booking-payment.service';
import { takingNewWork } from '../providers/provider-status';


/// Returns the struck-through price only when it is above the price actually
/// charged. A strike price that is lower (or equal, or unset) is meaningless
/// and would read to the patient as though the price had gone up.
function strikeOrNull(
  strike: Prisma.Decimal | null | undefined,
  actual: Prisma.Decimal | null | undefined
): number | null {
  if (strike == null || actual == null) return null;
  const s = Number(strike);
  const a = Number(actual);
  if (!Number.isFinite(s) || !Number.isFinite(a) || s <= a) return null;
  return s;
}

/**
 * Which provider types can serve a nursing service, keyed by its `type`.
 * Anything unrecognised falls back to nurses, which is the common case.
 */
function staffTypesForNursingService(type?: string | null): StaffType[] {
  switch ((type || '').toUpperCase()) {
    case 'PHYSIOTHERAPY':
      return [StaffType.PHYSIOTHERAPIST];
    case 'CARETAKER':
      return [StaffType.CARETAKER];
    default:
      return [StaffType.NURSE];
  }
}

/**
 * The serviced area a customer's prices come from.
 *
 * A position is the truth when we have one — it is the address the visit will
 * be made to. A chosen city is used only when there is no position, which is
 * the app's "switch location" case before an address has been entered.
 */
async function areaFor(
  serviceId: string,
  where?: { point?: { lat: number; lng: number }; locationId?: string },
): Promise<AreaPrices | null> {
  if (where?.point) {
    const byPoint = await resolveServiceArea(serviceId, where.point.lat, where.point.lng);
    if (byPoint) return byPoint;
  }
  if (where?.locationId) return resolveServiceAreaById(serviceId, where.locationId);
  return null;
}

/**
 * A package as a patient sees it, priced for their area. A shift package also
 * carries its breakdown (rate per shift × shifts × days, its discount and the
 * effective price per day) and its long-stay tiers, so the app shows what the
 * quote will charge without working anything out itself.
 */
/**
 * What a package costs as sold (its own days, one person) after every discount
 * that always applies — the package's own and its extra long-stay discount —
 * so the website and the app show the figure the booking quote charges.
 */
function packageOffer(cp: any, full: number, afterPackage: number) {
  const tiers = readLongStayTiers(cp.longStayDiscounts);
  const days = Math.max(1, cp.durationDays || 1);
  const longStay = applyLongStayTiers(tiers, days, afterPackage).discount;
  const finalPrice = Math.max(0, afterPackage - (longStay?.amount ?? 0));
  const type = normaliseDiscountType(cp.discountType);
  const value = Number(cp.discountValue ?? 0);
  const nurse = readNurseTiers(cp.nurseDiscounts).sort((a, b) => a.minNurses - b.minNurses)[0];
  return {
    fullPrice: Math.round(full),
    finalPrice: Math.round(finalPrice),
    saving: Math.round(full - finalPrice),
    percentOff: full > 0 ? Math.round(((full - finalPrice) * 100) / full) : 0,
    discountLabel: type && value > 0 ? (type === 'PERCENTAGE' ? `${value}% off` : `₹${value} off`) : null,
    longStayLabel: longStay ? longStay.label : null,
    nurseLabel: nurse ? nurse.label : null,
  };
}

function carePlanForPatient(cp: any, area: AreaPrices | null) {
  const priced = pricePlanForArea(cp, area);
  const base = {
    ...cp,
    ...priced,
    ratePerShift: cp.ratePerShift == null ? null : Number(cp.ratePerShift),
    discountValue: cp.discountValue == null ? null : Number(cp.discountValue),
    longStayDiscounts: readLongStayTiers(cp.longStayDiscounts),
    nurseDiscounts: readNurseTiers(cp.nurseDiscounts),
  };
  if (!isShiftPackage(cp)) {
    // A day package: its price, read as the quote reads it, less its own discount.
    const sessionPlan = Number(cp.sessionCount) > 0;
    const days = Math.max(1, cp.durationDays || 1);
    const full = sessionPlan ? priced.price : Math.round(packageDailyRate(priced.price, days) * days);
    const type = normaliseDiscountType(cp.discountType);
    const value = Number(cp.discountValue ?? 0);
    const off = type && value > 0 ? discountAmount(type, value, full) : 0;
    return { ...base, shiftOptions: [], packagePricing: null, offer: packageOffer(cp, full, full - off) };
  }
  // Each shift the package offers, priced for this area (one nurse, the
  // package's own days); the cheapest is the package's "from" price.
  const options = readShiftOptions(cp).map((o, i) => {
    const p = priceShiftPackage(cp, { option: o, ratePerShift: planRatePerShiftForArea(cp, area, o.id, i === 0) });
    return {
      id: o.id,
      label: o.label,
      hours: o.hours,
      startTime: o.startTime,
      window: shiftWindowLabel(o.startTime, o.hours),
      shiftsPerDay: o.shiftsPerDay,
      ratePerShift: p.ratePerShift,
      days: p.days,
      baseAmount: p.baseAmount,
      discount: p.discount,
      finalPrice: p.finalPrice,
      effectivePerDay: p.effectivePerDay,
    };
  });
  const cheapest = [...options].sort((a, b) => a.finalPrice - b.finalPrice)[0];
  const first = options[0];
  return {
    ...base,
    ratePerShift: first.ratePerShift,
    price: cheapest.finalPrice,
    shiftOptions: options,
    offer: packageOffer(cp, cheapest.baseAmount, cheapest.finalPrice),
    packagePricing: {
      ratePerShift: cheapest.ratePerShift,
      shiftsPerDay: cheapest.shiftsPerDay,
      shiftHours: cheapest.hours,
      shiftStartTime: cheapest.startTime,
      shiftWindow: cheapest.window,
      days: cheapest.days,
      baseAmount: cheapest.baseAmount,
      discount: cheapest.discount,
      finalPrice: cheapest.finalPrice,
      effectivePerDay: cheapest.effectivePerDay,
    },
  };
}

export class NursingService {
  // Helpers 
  static async getPatientProfileId(userId: string): Promise<string> {
    const patientProfile = await prisma.patientProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!patientProfile) throw new BadRequestError('Patient profile not found for this user.');
    return patientProfile.id;
  }

  static async getStaffProfileId(userId: string): Promise<string> {
    const staffProfile = await prisma.staffProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!staffProfile) throw new BadRequestError('Staff profile not found for this user.');
    return staffProfile.id;
  }

  // Services 
  /**
   * With a lat/lng, returns only services published in a location covering that
   * point, so a customer is never shown something that cannot be booked. Without
   * one, returns the whole active catalogue (admin previews, legacy clients).
   */
  static async getServices(point?: { lat: number; lng: number }) {
    // Which services are actually offered here. The whole catalogue is
    // returned either way: a patient is better served by "we do not cover your
    // address yet" against a real service than by a list that quietly omits it
    // and looks empty or broken.
    const serviceableIds = point
      ? new Set(await LocationsService.getServiceIdsCovering(point.lat, point.lng))
      : null;

    const services = await prisma.nursingService.findMany({
      where: {
        isActive: true,
      },
      include: {
        carePlans: {
          where: { isActive: true },
        },
        serviceLocations: true,
      },
      // Ordering is finished in JS below, because 0 has to mean "no position
      // set" and sort last — which a plain ascending sort cannot express.
      orderBy: [{ createdAt: 'desc' }],
    });

    const { default: redis, isRedisReady } = require('../../utils/redis');
    const canUseRedis = isRedisReady();

    // Add pending redis increments to ensure real-time accuracy for users
    const servicesWithPending = await Promise.all(services.map(async (s) => {
      let pendingCount = 0;
      if (canUseRedis) {
        try {
          const pendingStr = await redis.get(`nursing:bookedCount:${s.name}`);
          if (pendingStr) pendingCount = parseInt(pendingStr, 10);
        } catch (err) {
          logger.debug(`Redis get failed for bookedCount: ${(err as Error).message}`);
        }
      }
      
      // What this service costs where the customer is. Without a point, the
      // service's own price stands — an admin preview, or an older client that
      // does not send a position.
      const area = point ? await resolveServiceArea(s.id, point.lat, point.lng) : null;
      const priced = priceServiceForArea(s, area);

      return {
        ...s,
        ...servicePresentation(s),
        ...priced,
        perDayPrice: priced.perDayPrice,
        bookedCount: s.bookedCount + pendingCount,
        // Whether this service can be booked to the address the patient is
        // browsing from. True when no address was given, because then there is
        // nothing to be unavailable against.
        isAvailableHere: serviceableIds ? serviceableIds.has(s.id) : true,
        carePlans: s.carePlans?.map((cp: any) => carePlanForPatient(cp, area)) || [],
      };
    }));

    // Admin-set positions first, in order; everything still at 0 keeps its
    // previous (newest-first) order behind them. Sorting ascending in SQL would
    // have put every unpositioned service *ahead* of the ones the admin
    // deliberately placed.
    servicesWithPending.sort((a: any, b: any) => {
      // What can be booked here comes first; the rest keep their order below,
      // shown but marked unavailable.
      if (a.isAvailableHere !== b.isAvailableHere) return a.isAvailableHere ? -1 : 1;
      const ax = a.displayOrder > 0 ? a.displayOrder : Number.MAX_SAFE_INTEGER;
      const bx = b.displayOrder > 0 ? b.displayOrder : Number.MAX_SAFE_INTEGER;
      return ax - bx;
    });

    return servicesWithPending;
  }

  /**
   * One service, priced for where the customer is.
   *
   * `point` is the address or GPS position; `locationId` is a city the customer
   * switched to by hand. Either resolves to the serviced area whose prices are
   * shown, and the same resolution runs again when the booking arrives, so the
   * price on the screen is the price charged.
   */
  static async getServiceDetails(
    serviceId: string,
    where?: { point?: { lat: number; lng: number }; locationId?: string },
  ) {
    const service = await prisma.nursingService.findUnique({
      where: { id: serviceId, isActive: true },
      include: {
        carePlans: {
          where: { isActive: true },
        },
        serviceLocations: {
          where: { isActive: true },
          include: { location: { select: { name: true, city: true } } },
        },
      },
    });
    if (!service) throw new NotFoundError('Nursing service not found');

    const area = await areaFor(serviceId, where);
    const priced = priceServiceForArea(service, area);

    // Only a real position answers "can this be booked to my address"; a city
    // picked by hand is a browsing choice, not somewhere a nurse is sent.
    const isAvailableHere = where?.point
      ? (await LocationsService.getServiceIdsCovering(where.point.lat, where.point.lng)).includes(serviceId)
      : true;

    return {
      ...service,
      ...servicePresentation(service),
      ...priced,
      isAvailableHere,
      carePlans: service.carePlans.map((cp) => carePlanForPatient(cp, area)),
      serviceArea: area
        ? { id: area.locationId, name: area.locationName, city: area.city, distanceKm: area.distanceKm }
        : null,
      durationDiscounts: await listDurationDiscounts(serviceId),
      schedule: {
        workingDays: service.workingDays,
        timeSlots: service.timeSlots ?? [],
        slotMinutes: service.slotMinutes,
        minNoticeMinutes: service.minNoticeMinutes,
        freeCancelHours: service.freeCancelHours,
        rescheduleAllowed: service.rescheduleAllowed,
        refundPolicy: service.refundPolicy,
      },
    };
  }

  /**
   * The slots a patient may pick for this service.
   *
   * Slots already past, and slots inside the service's notice period, come back
   * marked unavailable rather than missing, so the app can grey out this
   * morning instead of showing an empty day.
   */
  static async getServiceSlots(serviceId: string, date?: string, days = 14, serviceType?: string) {
    const service = await prisma.nursingService.findUnique({
      where: { id: serviceId, isActive: true },
      select: {
        id: true,
        type: true,
        workingDays: true,
        timeSlots: true,
        slotMinutes: true,
        minNoticeMinutes: true,
        freeCancelHours: true,
        rescheduleAllowed: true,
        refundPolicy: true,
      },
    });
    if (!service) throw new NotFoundError('Nursing service not found');

    const now = new Date();
    // Dates and windows an admin has closed for this service (or its kind of
    // booking, or everything): those slots come back unavailable, marked
    // 'locked', and fully closed days drop out of the day list.
    const today = localDateKey(now);
    const requested = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
    const lockTarget = {
      nursingServiceId: service.id,
      serviceTypes: [...serviceTypesForNursingType(service.type), ...(serviceType ? [serviceType] : [])],
    };
    const horizon = addDays(today, Math.max(days, 1));
    const lockTo = requested && requested > horizon ? requested : horizon;
    const lockFrom = requested && requested < today ? requested : today;
    const locks = await loadLocks(lockTarget, lockFrom, lockTo);

    const upcoming = upcomingDays(service, days, now, locks);
    const day = requested ?? upcoming[0]?.date ?? null;
    const closed = day ? dayLock(locks, day) : null;

    return {
      serviceId: service.id,
      date: day,
      workingDays: service.workingDays,
      slotMinutes: service.slotMinutes,
      minNoticeMinutes: service.minNoticeMinutes,
      freeCancelHours: service.freeCancelHours,
      rescheduleAllowed: service.rescheduleAllowed,
      refundPolicy: service.refundPolicy,
      days: upcoming,
      slots: day ? slotsForDate(service, day, now, locks) : [],
      /** True when an admin has closed the whole of `date`. */
      dayLocked: !!closed,
      lockReason: closed?.reason ?? null,
      /** Closed dates and windows over the listed range, for date pickers. */
      lockedDates: await lockCalendar(lockTarget, lockFrom, lockTo),
    };
  }

  // Care Plans 
  /**
   * Care packages, priced for where the patient is.
   *
   * A package costs what its area charges, exactly as the service page does.
   * Without a place — an older client, or an admin preview — the service's own
   * price stands. This used to ignore the patient's location entirely, so a
   * package was listed at one price and the booking was charged the area's,
   * which is the difference a patient notices at the last screen.
   */
  static async getCarePlans(filters: {
    serviceId?: string;
    duration?: number;
    maxPrice?: number;
    point?: { lat: number; lng: number };
    locationId?: string;
  }) {
    const whereClause: Prisma.CarePlanWhereInput = { isActive: true };

    if (filters.serviceId) whereClause.nursingServiceId = filters.serviceId;
    if (filters.duration) whereClause.durationDays = filters.duration;
    if (filters.maxPrice) whereClause.price = { lte: filters.maxPrice };

    const plans = await prisma.carePlan.findMany({
      where: whereClause,
      include: {
        nursingService: true,
      },
    });

    // One area lookup per service, not per package.
    const areas = new Map<string, AreaPrices | null>();
    const areaFrom = async (serviceId: string) => {
      if (!areas.has(serviceId)) {
        areas.set(
          serviceId,
          filters.point || filters.locationId
            ? await areaFor(serviceId, { point: filters.point, locationId: filters.locationId })
            : null,
        );
      }
      return areas.get(serviceId) ?? null;
    };

    return Promise.all(
      plans.map(async (p) => {
        const area = await areaFrom(p.nursingServiceId);
        const priced = pricePlanForArea(p, area);
        const service = priceServiceForArea(p.nursingService, area);
        return {
          ...p,
          ...priced,
          serviceArea: area
            ? { id: area.locationId, name: area.locationName, city: area.city, distanceKm: area.distanceKm }
            : null,
          nursingService: {
            ...p.nursingService,
            basePrice: service.basePrice,
            perDayPrice: service.perDayPrice,
          },
        };
      }),
    );
  }

  static async getCarePlanDetails(planId: string) {
    const plan = await prisma.carePlan.findUnique({
      where: { id: planId, isActive: true },
      include: { nursingService: true },
    });
    if (!plan) throw new NotFoundError('Care plan not found');
    return {
      ...plan,
      price: Number(plan.price),
      nursingService: {
        ...plan.nursingService,
        basePrice: plan.nursingService.basePrice ? Number(plan.nursingService.basePrice) : null
      }
    };
  }

  // Requests 
  static async createRequest(patientId: string, data: any) {
    let carePlanId = data.carePlanId;
    let nursingServiceId = data.nursingServiceId;

    if (data.serviceId) {
      nursingServiceId = data.serviceId;
    }

    if (!nursingServiceId) {
      throw new BadRequestError('Nursing service ID is required');
    }

    const service = await prisma.nursingService.findUnique({
      where: { id: nursingServiceId, isActive: true },
    });
    if (!service) {
      throw new BadRequestError('Invalid nursing service');
    }

    // When the service may be carried out. Checked here, against the same rules
    // the app was given, so a time the patient could not have been offered — one
    // already past, on a day the service does not run, or outside its hours — is
    // refused rather than booked.
    const now = new Date();
    assertSlotBookable(service, new Date(data.scheduledAt), now);

    const visitsPerDay = Math.max(1, Number(data.visitsPerDay) || 1);
    const visitTimes: string[] = Array.isArray(data.visitTimes) && data.visitTimes.length > 0
      ? data.visitTimes
      : [];

    const dates: (string | Date)[] =
      Array.isArray(data.visitDates) && data.visitDates.length > 0 ? data.visitDates : [data.scheduledAt];

    if (visitTimes.length > 0 || visitsPerDay > 1) {
      assertVisitTimesBookable(service, dates, visitTimes, visitsPerDay, now);
    }

    // Dates and windows an admin has closed. Every visit is checked: each
    // picked date at each picked time, or every day of a custom run.
    const customDays = !carePlanId && !(Array.isArray(data.visitDates) && data.visitDates.length > 0)
      ? Math.max(1, Number(data.durationDays) || 1)
      : 1;
    const start = new Date(data.scheduledAt);
    const visitInstants: Date[] = [];
    const baseDates = customDays > 1
      ? Array.from({ length: customDays }, (_, i) => new Date(start.getTime() + i * 86_400_000))
      : dates.map((d) => new Date(d));
    for (const day of baseDates) {
      if (visitTimes.length === 0) {
        visitInstants.push(day);
        continue;
      }
      const { dateKey } = istParts(day);
      for (const t of visitTimes) {
        const minutes = parseSlotStartMinutes(t);
        if (minutes == null) continue;
        const [y, m, d] = dateKey.split('-').map(Number);
        visitInstants.push(new Date(Date.UTC(y, m - 1, d, 0, minutes - 330)));
      }
    }
    await assertNotLocked(
      { nursingServiceId, serviceTypes: serviceTypesForNursingType(service.type) },
      checksForInstants(visitInstants, Math.max(1, service.slotMinutes || 60)),
    );

    // The area the visit address falls in decides the price. Resolved from the
    // address itself, never from anything the app sent, so a price edited on the
    // client cannot be booked.
    const area = await resolveServiceArea(nursingServiceId, data.location?.lat, data.location?.lng);
    const priced = priceServiceForArea(service, area);

    let estimatedPrice = 0;
    // How many days the booking actually covers — the basis for the long-stay
    // discount below.
    let bookedDays = 1;
    // Set once the plan is known: a session package is counted differently.
    let sessionPlan = false;
    // Whether the shift is already inside estimatedPrice.
    let shiftApplied = false;

    if (carePlanId) {
      const carePlan = await prisma.carePlan.findUnique({
        where: { id: carePlanId, isActive: true },
      });
      if (!carePlan || carePlan.nursingServiceId !== nursingServiceId) {
        throw new BadRequestError('Invalid care plan for the selected service');
      }
      sessionPlan = isSessionPlan(carePlan);
      if (isShiftPackage(carePlan)) {
        // A shift package carries its own shifts per day, rate and discount:
        // priced by the same quote the app shows.
        const quote = await quoteCare({
          nursingServiceId,
          carePlanId,
          packageShiftId: typeof data.packageShiftId === 'string' ? data.packageShiftId : null,
          nurseCount: data.nurseCount || 1,
          lat: data.location?.lat,
          lng: data.location?.lng,
        });
        estimatedPrice = quote.priceBeforeDiscount;
        shiftApplied = true;
      } else {
        const planMultiplier = sessionPlan ? 1 : Math.max(1, visitsPerDay);
        estimatedPrice = pricePlanForArea(carePlan, area).price * planMultiplier * (data.nurseCount || 1);
        // The package's own discount, as the care quote applies it.
        const offType = normaliseDiscountType(carePlan.discountType);
        const offValue = Number(carePlan.discountValue ?? 0);
        if (offType && offValue > 0) {
          estimatedPrice -= discountAmount(offType, offType === 'FLAT' ? offValue * (data.nurseCount || 1) : offValue, estimatedPrice);
        }
      }
      // A session package is not a run of days: the patient buys N sessions to
      // use inside a validity window, so the window is what the long-stay
      // discount is measured against.
      bookedDays = sessionPlan ? planValidityDays(carePlan) : carePlan.durationDays || 1;

      if (sessionPlan) {
        const picked: string[] = Array.isArray(data.visitDates) ? data.visitDates : [];
        if (picked.length > carePlan.sessionCount!) {
          throw new BadRequestError(
            `This package includes ${carePlan.sessionCount} sessions, but ${picked.length} were picked.`,
          );
        }
        const validity = planValidityDays(carePlan);
        const limit = new Date(data.scheduledAt).getTime() + validity * 86_400_000;
        if (picked.some((d) => new Date(d).getTime() > limit)) {
          throw new BadRequestError(
            `This package is valid for ${validity} days, so every session has to fall inside that.`,
          );
        }
      }
    } else {
      // Explicit dates win over single day
      if (Array.isArray(data.visitDates) && data.visitDates.length > 0) {
        bookedDays = data.visitDates.length;
      }
      if (customDays > 1) {
        // A custom run of days is priced by the day, through the same quote the
        // app shows — not the per-visit (package) price once.
        const quote = await quoteCare({
          nursingServiceId,
          days: customDays,
          nurseCount: data.nurseCount || 1,
          shiftId: data.shiftId,
          shiftName: data.shiftId ? null : data.shiftType,
          lat: data.location?.lat,
          lng: data.location?.lng,
        });
        bookedDays = customDays;
        // The duration discount is applied below, once, like every booking.
        estimatedPrice = quote.priceBeforeDiscount;
        shiftApplied = true;
      } else {
        const totalVisits = bookedDays * visitsPerDay;
        estimatedPrice = (priced.basePrice ?? 0) * totalVisits * (data.nurseCount || 1);
      }
    }

    // The shift's effect on a package booking, priced from the admin's shift.
    if (!shiftApplied && (data.shiftId || data.shiftType) && carePlanId) {
      const shifts = await shiftsForService(nursingServiceId);
      const shift = data.shiftId
        ? shifts.find((x) => x.id === data.shiftId)
        : shifts.find((x) => x.name.trim().toLowerCase() === String(data.shiftType).trim().toLowerCase());
      if (data.shiftId && !shift) throw new BadRequestError('That shift is no longer offered for this service.');
      if (shift) {
        const nurses = data.nurseCount || 1;
        estimatedPrice += shiftAdjustment(shift, estimatedPrice, estimatedPrice / Math.max(1, bookedDays * nurses), bookedDays, nurses);
        if (estimatedPrice < 0) estimatedPrice = 0;
      }
    }

    // Explicit dates win over the plan's nominal length: a patient who picked
    // 20 individual dates has booked 20 days, whatever the plan says. A session
    // package keeps its validity window — ten sessions spread over a fortnight
    // are not a fortnight of care.
    if (!sessionPlan && Array.isArray(data.visitDates) && data.visitDates.length > bookedDays) {
      bookedDays = data.visitDates.length;
    }

    // The admin's percentage discount and platform fee, applied before the
    // long-stay saving. The app shows the same three lines, so the figure the
    // patient agreed to is the figure stored here.
    const rates = await SettingsService.getPricingConfig();
    if (rates.discountPercent > 0) {
      estimatedPrice -= Math.round((estimatedPrice * rates.discountPercent) / 100);
    }

    // Long-stay discount, taken off the total once the booking is long enough.
    const discounted = await applyDurationDiscount({
      nursingServiceId,
      carePlanId: carePlanId || null,
      days: bookedDays,
      total: estimatedPrice,
    });
    estimatedPrice = discounted.total;
    const appliedDiscount = discounted.discount;

    if (rates.platformFee > 0) estimatedPrice += rates.platformFee;
    if (estimatedPrice < 0) estimatedPrice = 0;

    // Medical Kit & Consumables pricing (Secure Server-Side Calculation)
    const { kitCost, verifiedKitSelection } = priceMedicalKit(service.medicalKit, kitSelectionFrom(data));

    if (kitCost > 0) {
      estimatedPrice += kitCost;
    }

    const finalAddress = data.address || data.location?.address;

    // Serviceable-area gate. Runs before the transaction so an out-of-area
    // request never reaches the database.
    await ServiceabilityService.assertServiceable(
      'NURSING_REQUEST',
      data.location?.lat,
      data.location?.lng,
      { nursingServiceId, label: finalAddress }
    );
    const finalPatientDetails = { ...data.patientDetails };
    if (!finalPatientDetails.mainConcern && finalPatientDetails.relation) {
      finalPatientDetails.mainConcern = finalPatientDetails.relation;
    }

    // Create request
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    return prisma.$transaction(async (tx) => {
      const request = await tx.nursingRequest.create({
        data: {
          patientId,
          nursingServiceId: nursingServiceId,
          carePlanId: carePlanId || undefined,
          nurseCount: data.nurseCount || 1,
          shiftType: data.shiftType,
          visitsPerDay: visitsPerDay,
          visitTimes: visitTimes,
          visitDates: data.visitDates ? data.visitDates.map((d: string) => new Date(d)) : [],
          consumables: verifiedKitSelection || (data.consumables ? data.consumables : undefined),
          medicalKit: verifiedKitSelection || (data.medicalKit ? data.medicalKit : undefined),
          scheduledAt: new Date(data.scheduledAt),
          patientDetails: JSON.stringify(finalPatientDetails),
          address: finalAddress,
          prescriptionUrl: data.prescriptionUrl,
          startLocationLat: data.location?.lat,
          startLocationLng: data.location?.lng,
          locationId: area?.locationId ?? null,
          estimatedPrice,
          paymentMethod: data.paymentMethod || 'ONLINE',
          status: NursingRequestStatus.PENDING,
          completionOtp: otp,
          timeline: {
            create: {
              status: NursingRequestStatus.PENDING,
              notes: 'Nursing request submitted',
            },
          },
        },
        include: {
          nursingService: true,
          carePlan: true,
        },
      });

      // Increment bookedCount for the nursing service
      await tx.nursingService.update({
        where: { id: nursingServiceId },
        data: { bookedCount: { increment: 1 } },
      });

      // One attendance session per visit: a day for day-based care, a session
      // for a session package — which is what makes "3 of 10 sessions used"
      // count down correctly.
      const plan = carePlanId ? await tx.carePlan.findUnique({ where: { id: carePlanId } }) : null;
      const picked = Array.isArray(data.visitDates) ? data.visitDates.length : 0;
      const count = plannedVisitCount(plan, picked, plan ? plan.durationDays ?? 1 : customDays);

      if (count >= 1) {
        const sessionsToCreate = [];
        for (let i = 0; i < count; i++) {
          const dateStr = data.visitDates && data.visitDates[i];
          const sessionDate = dateStr ? new Date(dateStr) : new Date(request.scheduledAt.getTime() + i * 24 * 60 * 60 * 1000);
          const sessionOtp = i === 0 ? otp : Math.floor(1000 + Math.random() * 9000).toString();
          
          sessionsToCreate.push({
            nursingRequestId: request.id,
            dayNumber: i + 1,
            date: sessionDate,
            otp: sessionOtp,
          });
        }
        if (sessionsToCreate.length > 0) {
          await tx.attendanceSession.createMany({ data: sessionsToCreate });
          logger.info(`Generated ${sessionsToCreate.length} attendance sessions for nursing request ${request.id}`);
        }
      }

      return request;
    }).then(async (request) => {
      // Best-effort: notify online nurses near the request so it surfaces on
      // their dashboard. Never block or fail the request on notification errors.
      this.notifyNearbyNurses(request).catch((err) =>
        logger.error(`Failed to notify nearby nurses for request ${request.id}: ${err.message}`)
      );
      onNursingRequestCreated(request.id);
      leadsOnBookingCreated({
        patientProfileId: request.patientId,
        bookingId: request.id,
        serviceType: 'NURSE_VISIT',
        serviceLabel: service.name,
        amount: request.estimatedPrice,
      });
      return request;
    });
  }

  /**
   * Find approved, online nurses whose own service radius covers a request's
   * location and send them a push notification about the new request.
   */
  static async notifyNearbyNurses(request: any) {
    if (request.startLocationLat == null || request.startLocationLng == null) return;

    const nurses = await prisma.staffProfile.findMany({
      where: {
        // A nursing request can be for caretaking or physiotherapy too — the
        // service decides. Matching NURSE only meant those requests were
        // broadcast to nobody.
        staffType: { in: staffTypesForNursingService(request.nursingService?.type) },
        verificationStatus: VerificationStatus.APPROVED,
        isOnline: true,
        ...takingNewWork,
        latitude: { not: null },
        longitude: { not: null },
      },
      select: { userId: true, latitude: true, longitude: true, serviceRadiusKm: true },
    });

    const serviceName = request.nursingService?.name ?? 'Nursing service';
    
    let patientDetails: any = {};
    try {
      if (request.patientDetails) {
        patientDetails = typeof request.patientDetails === 'string' ? JSON.parse(request.patientDetails) : request.patientDetails;
      }
    } catch (e) {}

    // Make sure we have access to socket and events
    let io: any;
    let SOCKET_EVENTS: any;
    try {
      io = require('../../config/socket').getIO();
      SOCKET_EVENTS = require('../tracking/tracking.types').SOCKET_EVENTS;
    } catch (err) {
      logger.warn(`Could not load socket dependencies in nursing service: ${err}`);
    }

    await Promise.all(
      nurses
        .map((n) => {
          const distanceKm = calculateHaversineDistance(
            n.latitude as number,
            n.longitude as number,
            request.startLocationLat as number,
            request.startLocationLng as number
          );
          return { ...n, distanceKm };
        })
        // Each nurse is matched against their own admin-governed reach.
        .filter((n) => n.distanceKm <= n.serviceRadiusKm)
        .map(async (n) => {
          const distanceKm = n.distanceKm > 0 ? n.distanceKm.toFixed(2) : '0.0';
          
          if (io && SOCKET_EVENTS) {
            const etaMinutes = Math.max(1, Math.round((n.distanceKm / 30) * 60));
            // Provide a 1-hour expiration since long-term plans don't expire instantly
            const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
            
            const payload = {
              bookingId: request.id,
              serviceType: serviceName,
              amount: request.estimatedPrice || 0,
              scheduledAt: request.createdAt.toISOString(),
              distanceKm: Number(distanceKm),
              etaMinutes,
              patientName: patientDetails.name || 'Patient',
              notes: patientDetails.mainConcern || '',
              expiresAt,
            };
            io.to(`staff_room_${n.userId}`).emit(SOCKET_EVENTS.DISPATCH_NEW_REQUEST, payload);
          }

          return PushNotificationService.sendBookingToUser(n.userId, {
            id: request.id,
            patientName: patientDetails.name || 'Patient',
            patientPhone: patientDetails.phone || '',
            age: patientDetails.age || '0',
            gender: patientDetails.gender || 'MALE',
            concern: patientDetails.mainConcern || 'Nursing Care',
            consultationType: serviceName,
            amount: request.estimatedPrice || 0,
            paymentMode: request.paymentMethod || 'ONLINE',
            staffType: staffTypesForNursingService(request.nursingService?.type)[0],
            address: request.address || 'Location provided in app',
            distanceKm
          });
        })
    );
  }

  static async getPatientRequests(patientId: string, statusFilter?: NursingRequestStatus) {
    const where: Prisma.NursingRequestWhereInput = { patientId };
    if (statusFilter) where.status = statusFilter;

    return prisma.nursingRequest.findMany({
      where,
      include: {
        nursingService: true,
        carePlan: true,
        nurse: {
          select: { id: true, rating: true, doctorProfile: { select: { experienceYears: true } }, educations: true, verificationStatus: true, profilePicUrl: true, user: { select: { name: true, phone: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  static async getStaffRequests(staffId: string, statusFilter?: NursingRequestStatus) {
    const where: Prisma.NursingRequestWhereInput = { nurseId: staffId };
    if (statusFilter) where.status = statusFilter;

    return prisma.nursingRequest.findMany({
      where,
      include: {
        nursingService: true,
        carePlan: true,
        patient: {
          select: { id: true, user: { select: { name: true, phone: true } } },
        },
      },
      orderBy: { scheduledAt: 'asc' },
    });
  }

  static async getRequestDetails(requestId: string, patientId?: string) {
    const request = await prisma.nursingRequest.findUnique({
      where: { id: requestId },
      include: {
        nursingService: true,
        carePlan: true,
        nurse: {
          select: { id: true, rating: true, doctorProfile: { select: { experienceYears: true } }, educations: true, verificationStatus: true, profilePicUrl: true, user: { select: { name: true, phone: true } } },
        },
        reports: true,
      },
    });

    if (!request) throw new NotFoundError('Request not found');
    
    // Simple authorization check
    if (patientId && request.patientId !== patientId) {
      throw new BadRequestError('Unauthorized to view this request');
    }

    return request;
  }

  static async cancelRequest(requestId: string, patientId: string, reason?: string) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.patientId !== patientId) throw new BadRequestError('Unauthorized');
    if (['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(request.status)) {
      throw new BadRequestError('Request cannot be cancelled once the provider is on the way.');
    }

    const cancelled = await prisma.$transaction(async (tx) => {
      const updated = await tx.nursingRequest.update({
        where: { id: requestId, status: request.status },
        data: { status: NursingRequestStatus.CANCELLED },
      });

      await tx.nursingRequestTimeline.create({
        data: {
          nursingRequestId: requestId,
          status: NursingRequestStatus.CANCELLED,
          notes: reason || 'Cancelled by patient',
        },
      });

      await tx.serviceBooking.updateMany({ where: { id: requestId }, data: { status: 'CANCELLED' } });
      await BookingRefundService.enqueue(tx, requestId, reason);

      return updated;
    });
    void notifyBookingCancelled({ bookingId: requestId, actor: 'PATIENT', reason });
    await BookingPaymentService.refundOnCancellation({ bookingId: requestId, reason, actor: 'PATIENT' });
    return cancelled;
  }

  static async rescheduleRequest(requestId: string, patientId: string, newScheduledAt: Date) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.patientId !== patientId) throw new BadRequestError('Unauthorized');
    // ON_THE_WAY/ARRIVED were missing: a nurse already travelling could have
    // the appointment moved out from under them.
    if (['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(request.status)) {
      throw new BadRequestError('Request cannot be rescheduled once the provider is on the way.');
    }

    // A move onto a date or window an admin has closed is refused like a new booking.
    const service = await prisma.nursingService.findUnique({
      where: { id: request.nursingServiceId },
      select: { type: true, slotMinutes: true },
    });
    await assertNotLocked(
      {
        nursingServiceId: request.nursingServiceId,
        serviceTypes: serviceTypesForNursingType(service?.type),
        staffProfileId: request.nurseId,
      },
      checksForInstants([newScheduledAt], Math.max(1, service?.slotMinutes || 60)),
    );

    return prisma.$transaction(async (tx) => {
      const updated = await tx.nursingRequest.update({
        where: { id: requestId },
        data: { scheduledAt: newScheduledAt },
      });

      await tx.nursingRequestTimeline.create({
        data: {
          nursingRequestId: requestId,
          status: request.status,
          notes: `Rescheduled to ${newScheduledAt.toISOString()}`,
        },
      });

      void notifyBookingRescheduled({
        bookingId: requestId,
        actor: 'PATIENT',
        newScheduledAt,
        previousScheduledAt: request.scheduledAt,
      });

      return updated;
    });
  }

  static async updateRequestStatus(requestId: string, staffId: string, status: NursingRequestStatus) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.nurseId !== staffId) throw new BadRequestError('Unauthorized: Not assigned to this request');

    if (status === NursingRequestStatus.NURSE_ASSIGNED || (request.status === NursingRequestStatus.PENDING && status !== NursingRequestStatus.CANCELLED)) {
      await assertTakingNewWork({ staffProfileId: staffId });
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.nursingRequest.update({
        where: { id: requestId },
        data: { status },
      });

      await tx.nursingRequestTimeline.create({
        data: {
          nursingRequestId: requestId,
          status: status,
          notes: `Status updated to ${status} by nurse`,
        },
      });
      return updated;
    });
  }

  // Reports 
  static async uploadReport(requestId: string, patientId: string, fileBuffer: Buffer, mimeType: string, originalName: string, description?: string) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.patientId !== patientId) throw new BadRequestError('Unauthorized');

    const key = await UploadsService.uploadFile(fileBuffer, mimeType, originalName, `nursing/${requestId}`);

    return prisma.nursingReport.create({
      data: {
        nursingRequestId: requestId,
        fileUrl: key, // Storing S3 key/url
        description,
      },
    });
  }

  static async getReports(requestId: string, patientId: string) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.patientId !== patientId) throw new BadRequestError('Unauthorized');

    return prisma.nursingReport.findMany({
      where: { nursingRequestId: requestId },
      orderBy: { uploadedAt: 'desc' },
    });
  }

  static async deleteReport(requestId: string, patientId: string, reportId: string) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.patientId !== patientId) throw new BadRequestError('Unauthorized');
    if (request.status !== 'PENDING') {
      throw new BadRequestError('Cannot delete reports after request is processed');
    }

    const report = await prisma.nursingReport.findUnique({ where: { id: reportId } });
    if (!report || report.nursingRequestId !== requestId) throw new NotFoundError('Report not found');

    // Normally would also delete from S3 via UploadsService
    await prisma.nursingReport.delete({ where: { id: reportId } });
    return true;
  }

  // Tracking & Nurse 
  static async getRequestTimeline(requestId: string, patientId: string) {
    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError('Request not found');
    if (request.patientId !== patientId) throw new BadRequestError('Unauthorized');

    return prisma.nursingRequestTimeline.findMany({
      where: { nursingRequestId: requestId },
      orderBy: { timestamp: 'asc' },
    });
  }

  static async submitReview(requestId: string, patientId: string, rating: number, comment?: string, providerRating?: number) {
    return createReview(patientId, '', requestId, rating, comment, providerRating);
  }
}

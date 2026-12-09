import SettingsService, { commissionRoleForService } from '../settings/settings.service';
import { notifyAttendanceVerified, AttendanceVerifiedInput } from '../../utils/attendance-notify';
import { serializableTransaction } from '../../utils/serializable-transaction';
import { BookingRefundService } from '../payments/booking-refund.service';
import prisma from '../../utils/prisma';
import { ProviderCollectionService } from '../payments/provider-collection.service';
import { notifyPatientServiceUpdate } from '../../utils/patient-service-notify';
import { onBookingCreated } from '../admin-notifications/admin-notifications.hooks';
import { NotFoundError, BadRequestError, ConflictError, ForbiddenError } from '../../utils/errors';
import { Role, BookingStatus, VerificationStatus, TransactionType, TransactionStatus, ConsultationType, BookingMode, ServiceType, LabReportStatus } from '@prisma/client';
import logger from '../../utils/logger';
import { calculateBookingAmount } from '../../utils/pricing';
import { eventEmitter } from '../../utils/emitter';
import { syncBookingStatus, syncBookingSchedule } from '../../utils/booking-sync.util';
import { notifyBookingCancelled, notifyBookingRescheduled } from '../../utils/booking-lifecycle-notify';
import { assertAttendanceComplete, assertCompletionOtpVerified } from '../../utils/attendance.util';
import { broadcastNewBooking, parseBookingNotesForBroadcast } from '../../utils/booking-broadcast.util';
import ServiceabilityService from '../locations/serviceability.service';
import { MAX_DISPATCH_RADIUS_KM } from '../locations/serviceability.config';
import { resolveEffectiveRadiusKm } from '../radius/radius.util';
import { WalletService } from '../wallet/wallet.service';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import { BookingPaymentService } from './booking-payment.service';
import { CouponsService } from '../coupons/coupons.service';
import { Prisma } from '@prisma/client';
import { onBookingCreated as leadsOnBookingCreated, onBookingCancelled as leadsOnBookingCancelled } from '../crm/lead-capture.service';
import { consultationPrice } from '../doctor/doctor-pricing';
import { assertTakingNewWork, assertProviderAvailableForBookingRequest } from '../providers/provider-status';
import { assertProviderMayChangeBooking } from '../../utils/provider-booking-rules';
import { plannedVisitCount } from '../../utils/care-plan';
import { instantTags } from '../instant-visit/instant-visit.service';
import { billingFor, withBilling } from './booking-billing';
import { freeSlots, isSlotFree, matchDoctorForSlot, SlotTakenError, toIst } from '../doctor/doctor-slots.service';
import { FeeQuote, PlatformFees } from '../system/platform-fees.service';
import { assertNotLocked, checksForInstants } from '../scheduling/slot-locks.service';
import { assertSlotBookable, parseSlotStartMinutes } from '../nursing/service-slots';
import { PriceChangedError, quoteCare } from '../nursing/care-pricing';
import { quoteRecurring } from '../nursing/recurring-quote';
import { kitSelectionFrom } from '../nursing/medical-kit-pricing';
import { recurringRequestBody } from '../nursing/nursing.schema';
import { enforceEmergencySafetyOnBooking } from '../settings/emergency-safety-check';
import { quoteLongTerm } from '../nursing/long-term-quote';
import { longTermScheduleBody } from '../nursing/nursing.schema';
import {
  assertStaffMatchesPreference,
  bookingsVisibleToGenderWhere,
  normaliseStaffGender,
  type StaffGenderPreference,
} from '../../utils/staff-gender';

/** notes.pricing value for a recurring schedule the server expands and prices. */
const RECURRING_PRICING = 'RECURRING_V1';

/** notes.pricing value the app sends when it showed the server's care quote. */
const CARE_QUOTE_PRICING = 'CARE_QUOTE_V1';

/**
 * Every visit a booking makes, for the lock check: the picked dates (or a run
 * of consecutive days from the start), each at each picked time — or at the
 * booked time when no times were picked.
 */
function bookingLockChecks(data: any, notes: any) {
  const start = data.isInstant || !data.scheduledAt ? new Date() : new Date(data.scheduledAt);
  if (Number.isNaN(start.getTime())) return [];
  const picked: Date[] = (Array.isArray(notes.visitDates) ? notes.visitDates : [])
    .map((d: unknown) => new Date(String(d)))
    .filter((d: Date) => !Number.isNaN(d.getTime()));
  const isSessionPackage = Number(notes.sessionCount) > 0;
  const runDays = !isSessionPackage && picked.length === 0
    ? Math.min(366, Math.max(1, Math.floor(Number(notes.durationDays) || 1)))
    : 1;
  const days = picked.length > 0
    ? picked
    : Array.from({ length: runDays }, (_, i) => new Date(start.getTime() + i * 86_400_000));

  const times: number[] = (Array.isArray(notes.visitTimes) ? notes.visitTimes : [])
    .map((t: unknown) => parseSlotStartMinutes(t))
    .filter((m: number | null): m is number => m != null);
  if (times.length === 0) return checksForInstants(days, 60);

  const instants: Date[] = [];
  for (const day of days) {
    const { dateKey } = toIst(day);
    const [y, m, d] = dateKey.split('-').map(Number);
    for (const minutes of times) instants.push(new Date(Date.UTC(y, m - 1, d, 0, minutes - 330)));
  }
  return checksForInstants(instants, 60);
}

export class BookingsService {
  /**
   * Create a service booking request (Patient only).
   */
  static async createBooking(userId: string, input: any) {
    let data = input;
    try {
      const patientProfile = await prisma.patientProfile.findUnique({
        where: { userId },
      });

      if (!patientProfile) {
        throw new BadRequestError('Only patients can create service bookings.');
      }

      // Resolve the idempotency key before price/coupon validation: a paid
      // coupon may now be exhausted, but retrying its successful checkout must
      // still return the original booking instead of creating or debiting again.
      if (data.idempotencyKey) {
        const existing = await prisma.serviceBooking.findUnique({
          where: { idempotencyKey: data.idempotencyKey },
          include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
        });
        if (existing) {
          if (existing.patientId !== patientProfile.id) throw new BadRequestError('That booking reference belongs to another account.');
          return existing;
        }
      }

      // Emergency Safety Check (doctor home visits): a patient who reports
      // emergency symptoms is refused here whatever the app shows; the
      // server's own record of the answer replaces what the client sent.
      data = { ...data, notes: await enforceEmergencySafetyOnBooking(data) };

      // Reject bookings scheduled in the past (allow a 5-minute grace window for device-server clock skew)
      if (!data.isInstant && data.scheduledAt) {
        const scheduledTime = new Date(data.scheduledAt);
        const CLOCK_SKEW_GRACE_MS = 5 * 60 * 1000;
        if (!Number.isNaN(scheduledTime.getTime()) && scheduledTime.getTime() < Date.now() - CLOCK_SKEW_GRACE_MS) {
          throw new BadRequestError('The scheduled appointment time has already passed. Please pick a future time slot.');
        }
      }

      // If multi-visit details are in notes, validate slot counts & reject duplicates
      if (typeof data.notes === 'string' && data.notes.startsWith('{')) {
        try {
          const parsedNotes = JSON.parse(data.notes);
          if (parsedNotes.visitsPerDay != null) {
            const vpd = Math.max(1, Number(parsedNotes.visitsPerDay) || 1);
            const vt: string[] = Array.isArray(parsedNotes.visitTimes) ? parsedNotes.visitTimes : [];
            if (vt.length > 0 && vt.length !== vpd) {
              throw new BadRequestError(`Please select exactly ${vpd} time slot${vpd > 1 ? 's' : ''} for ${vpd} visit${vpd > 1 ? 's' : ''}/day.`);
            }
            if (vt.length > 0) {
              const unique = new Set(vt.map((t: string) => String(t).trim().toLowerCase()));
              if (unique.size !== vt.length) {
                throw new BadRequestError('Each visit on the same day must have a distinct time slot. Duplicate slots are not allowed.');
              }
            }
          }
        } catch (e: any) {
          if (e instanceof BadRequestError) throw e;
        }
      }

      // The app's total includes platform fees; everything below prices the
      // service itself, and the fees are added back once that is settled. A
      // quote that no longer holds is refused rather than charged.
      let fees: FeeQuote = { lines: [], total: 0 };
      if (data.feesQuoted !== undefined && data.amount != null) {
        const quoted = Number(data.feesQuoted);
        const serviceAmount = Number(data.amount) - quoted;
        fees = await PlatformFees.quote(data.serviceType, serviceAmount + Number(data.discountAmount ?? 0));
        if (Math.abs(fees.total - quoted) >= 0.01) {
          throw new ConflictError(`Fees on this booking are now ₹${fees.total}. Please review and try again.`);
        }
        data = { ...data, amount: serviceAmount };
      }

      // Dates and windows an admin has closed. Every visit of the booking is
      // checked, not only the first, so a run of days cannot straddle one.
      let lockNotes: any = {};
      try { lockNotes = typeof data.notes === 'string' && data.notes.startsWith('{') ? JSON.parse(data.notes) : {}; } catch { /* legacy notes */ }
      const lockServiceId = typeof lockNotes.serviceId === 'string' ? lockNotes.serviceId : data.nursingServiceId;

      // A recurring schedule (days of the week × visits per day over a date
      // range) is expanded and priced here, by the same code as its quote:
      // the visit count, dates, times and amount come from the server, and a
      // total that no longer matches is refused with the current quote.
      if (lockNotes.pricing === RECURRING_PRICING) {
        if (!lockServiceId) throw new BadRequestError('Choose the service for this schedule.');
        const parsed = recurringRequestBody.safeParse(lockNotes.recurring);
        if (!parsed.success) throw new BadRequestError('This recurring schedule is incomplete. Please review it and try again.');
        const quote = await quoteRecurring({
          serviceId: lockServiceId,
          request: parsed.data,
          lat: data.startLocationLat,
          lng: data.startLocationLng,
          kitSelection: kitSelectionFrom(data),
        });
        const discount = Number(data.discountAmount ?? 0);
        const clientAmount = Number(data.amount ?? 0) + discount;
        if (Math.abs(clientAmount - quote.total) >= 1) {
          const { verifiedKitSelection: _kit, ...publicQuote } = quote;
          void _kit;
          throw new PriceChangedError(
            `The price for this schedule is ₹${quote.total} for ${quote.visitCount} visits (you were shown ₹${Math.round(clientAmount)}). Please review and try again.`,
            { quote: publicQuote },
          );
        }
        const first = quote.visits[0];
        lockNotes = {
          ...lockNotes,
          carePlanId: undefined,
          careType: 'Recurring Schedule',
          // One entry per scheduled day (at its first visit), and the times
          // that repeat every day — what providers and My Bookings read.
          visitDates: quote.dates.map((d) => quote.visits.find((v) => v.date === d)!.startsAt),
          visitTimes: quote.times.map((t) => t.label),
          visitsPerDay: quote.visitsPerDay,
          durationDays: quote.days,
          totalDays: quote.days,
          totalVisits: quote.visitCount,
          startDate: quote.startDate,
          endDate: quote.endDate,
          recurring: {
            ...parsed.data,
            perVisitPrice: quote.perVisitPrice,
            visitCharges: quote.visitCharges,
            total: quote.total,
          },
          ...(quote.verifiedKitSelection ? { medicalKit: quote.verifiedKitSelection, consumables: quote.verifiedKitSelection } : {}),
        };
        data = {
          ...data,
          amount: Math.max(0, quote.total - discount),
          scheduledAt: first.startsAt,
          visitsPerDay: quote.visitsPerDay,
          visitTimes: quote.times.map((t) => t.label),
          notes: JSON.stringify(lockNotes),
        };
      }

      // Long-term care over a date range on chosen weekdays: the server lists
      // the care days, files the booking on them (so every one is lock-checked
      // below) and prices exactly those days with long-term's own package /
      // per-day, shift and long-stay rules. The patient's provider gender
      // preference is required here and stored on the booking.
      let staffGenderPreference: StaffGenderPreference | null = normaliseStaffGender(lockNotes.staffGenderPreference);
      if (lockNotes.staffGenderPreference != null && lockNotes.staffGenderPreference !== '' && !staffGenderPreference) {
        throw new BadRequestError('Choose a male or female provider.');
      }
      let longTermPriced = false;
      if (lockNotes.longTermSchedule != null) {
        if (!lockServiceId) throw new BadRequestError('Choose the service for this care plan.');
        if (!staffGenderPreference) throw new BadRequestError('Please choose whether you would like a male or female provider.');
        const parsed = longTermScheduleBody.safeParse(lockNotes.longTermSchedule);
        if (!parsed.success) throw new BadRequestError('This care schedule is incomplete. Please choose the start date, end date and days.');
        const requested = data.scheduledAt ? new Date(data.scheduledAt) : null;
        const quote = await quoteLongTerm({
          nursingServiceId: lockServiceId,
          carePlanId: lockNotes.carePlanId ?? null,
          nurseCount: Number(lockNotes.nurseCount) || 1,
          shiftId: lockNotes.shiftId ?? null,
          shiftName: lockNotes.shiftId ? null : (lockNotes.shiftName ?? lockNotes.slot ?? null),
          packageShiftId: typeof lockNotes.packageShiftId === 'string' ? lockNotes.packageShiftId : null,
          lat: data.startLocationLat,
          lng: data.startLocationLng,
          schedule: parsed.data,
          fallbackStartMinute: requested && !Number.isNaN(requested.getTime()) ? toIst(requested).minutes : null,
          serviceType: data.serviceType,
        });
        const discount = Number(data.discountAmount ?? 0);
        const clientServiceAmount = Number(data.amount ?? 0) + discount;
        if (Math.abs(clientServiceAmount - quote.total) >= 1) {
          throw new PriceChangedError(
            `The price for ${quote.schedule.careDays} days of care is ₹${quote.total} (you were shown ₹${Math.round(clientServiceAmount)}). Please review and try again.`,
            { quote },
          );
        }
        lockNotes = {
          ...lockNotes,
          pricing: CARE_QUOTE_PRICING,
          carePlanId: quote.carePlanId ?? undefined,
          visitDates: quote.startsAt,
          durationDays: quote.days,
          totalDays: quote.days,
          totalVisits: quote.days,
          nurseCount: quote.nurseCount,
          startDate: quote.schedule.startDate,
          endDate: quote.schedule.endDate,
          ...(quote.shift ? { slot: quote.shift.name, shiftId: quote.shift.id, shiftName: quote.shift.name } : {}),
          ...(quote.packageShift
            ? { packageShiftId: quote.packageShift.id, slot: quote.packageShift.label, shiftName: quote.packageShift.label }
            : {}),
          longTermSchedule: {
            startDate: quote.schedule.startDate,
            endDate: quote.schedule.endDate,
            weekdays: quote.schedule.weekdays,
            weekdaysLabel: quote.schedule.weekdaysLabel,
            careDays: quote.schedule.careDays,
            spanDays: quote.schedule.spanDays,
            startTime: quote.schedule.startTime,
          },
          staffGenderPreference,
          careQuote: {
            dailyRate: quote.dailyRate,
            careCharges: quote.careCharges,
            shiftAdjustment: quote.shift?.adjustment ?? 0,
            packageDiscount: quote.packageDiscount?.amount ?? 0,
            nurseDiscount: quote.nurseDiscount?.amount ?? 0,
            durationDiscount: quote.durationDiscount?.amount ?? 0,
            total: quote.total,
          },
        };
        data = {
          ...data,
          amount: Math.max(0, quote.total - discount),
          scheduledAt: quote.startsAt[0],
          notes: JSON.stringify(lockNotes),
        };
        longTermPriced = true;
      } else if (staffGenderPreference) {
        // Other bookings may carry a preference too; store the clean value.
        lockNotes = { ...lockNotes, staffGenderPreference };
        data = { ...data, notes: JSON.stringify(lockNotes) };
      }

      const lockTarget = {
        serviceTypes: [data.serviceType],
        nursingServiceId: lockServiceId ?? null,
        staffProfileId: data.staffId ?? null,
      };
      const lockChecks = bookingLockChecks(data, lockNotes);
      // Checked now for a fast, clear refusal, and again inside the booking
      // transaction below, so a lock an admin adds mid-checkout still wins.
      await assertNotLocked(lockTarget, lockChecks);

      // Duration care (long-term nursing, caretaking) booked with a shift or a
      // server quote is priced here, from the service, area, package or custom
      // days, nurses and shift — never from the amount the app sent. A total
      // that no longer matches is refused with the current quote, so the
      // patient is never charged a figure they were not shown.
      // The service's own schedule: a home-care booking must start on a day
      // the service runs and inside its hours — the same rule its slot list
      // and the start-date picker use, so a day closed in the service settings
      // cannot be booked by a stale or modified app.
      if (lockServiceId && !data.isInstant && data.scheduledAt) {
        const schedule = await prisma.nursingService.findUnique({
          where: { id: lockServiceId },
          select: { workingDays: true, timeSlots: true, slotMinutes: true, minNoticeMinutes: true, isActive: true },
        });
        if (schedule) {
          if (!schedule.isActive) throw new BadRequestError('This service is not taking bookings right now.');
          // Same 5-minute clock-skew grace as the past-time check above.
          assertSlotBookable(schedule, new Date(data.scheduledAt), new Date(Date.now() - 5 * 60 * 1000));
        }
      }

      if (!longTermPriced && lockServiceId && (lockNotes.pricing === CARE_QUOTE_PRICING || lockNotes.shiftId)) {
        const quote = await quoteCare({
          nursingServiceId: lockServiceId,
          carePlanId: lockNotes.carePlanId ?? null,
          days: Number(lockNotes.durationDays)
            || (Array.isArray(lockNotes.visitDates) ? lockNotes.visitDates.length : 0)
            || 1,
          nurseCount: Number(lockNotes.nurseCount) || 1,
          shiftId: lockNotes.shiftId ?? null,
          shiftName: lockNotes.shiftId ? null : (lockNotes.slot ?? lockNotes.shiftName ?? null),
          packageShiftId: typeof lockNotes.packageShiftId === 'string' ? lockNotes.packageShiftId : null,
          lat: data.startLocationLat,
          lng: data.startLocationLng,
          startDate: data.scheduledAt ? toIst(new Date(data.scheduledAt)).dateKey : null,
        });
        const discount = Number(data.discountAmount ?? 0);
        const clientServiceAmount = Number(data.amount ?? 0) + discount;
        if (Math.abs(clientServiceAmount - quote.total) >= 1) {
          throw new PriceChangedError(
            `The price for this booking is ₹${quote.total} (you were shown ₹${Math.round(clientServiceAmount)}). Please review and try again.`,
            { quote },
          );
        }
        data = {
          ...data,
          amount: Math.max(0, quote.total - discount),
          notes: JSON.stringify({
            ...lockNotes,
            durationDays: quote.days,
            totalDays: quote.days,
            nurseCount: quote.nurseCount,
            ...(quote.shift ? { slot: quote.shift.name, shiftId: quote.shift.id, shiftName: quote.shift.name } : {}),
            ...(quote.endDate ? { startDate: quote.startDate, endDate: quote.endDate } : {}),
            careQuote: {
              dailyRate: quote.dailyRate,
              careCharges: quote.careCharges,
              shiftAdjustment: quote.shift?.adjustment ?? 0,
              packageDiscount: quote.packageDiscount?.amount ?? 0,
              nurseDiscount: quote.nurseDiscount?.amount ?? 0,
              durationDiscount: quote.durationDiscount?.amount ?? 0,
              total: quote.total,
            },
          }),
        };
      }

      let doctorNotes: any = {};
      try { doctorNotes = data.notes ? JSON.parse(data.notes) : {}; } catch { /* legacy notes */ }
      const doctorMode = ['Online Session', 'Online', 'VIDEO'].includes(doctorNotes.consultationMode)
        ? ConsultationType.VIDEO : ConsultationType.HOME_VISIT;
      const pricedDoctor = data.serviceType === 'DOCTOR_VISIT' && data.staffId
        ? await prisma.staffProfile.findUnique({ where: { id: data.staffId }, include: { doctorProfile: true } }) : null;
      if (data.serviceType === 'DOCTOR_VISIT' && data.staffId && (!pricedDoctor?.doctorProfile || pricedDoctor.staffType !== 'DOCTOR')) {
        throw new BadRequestError('Please select a valid doctor.');
      }
      if (pricedDoctor?.doctorProfile && (doctorMode === ConsultationType.VIDEO
          ? !pricedDoctor.doctorProfile.consultationVideo : !pricedDoctor.doctorProfile.consultationHome)) {
        throw new BadRequestError('This doctor does not offer the selected consultation type.');
      }
      const doctorSplit = pricedDoctor?.doctorProfile ? consultationPrice(pricedDoctor.doctorProfile, doctorMode) : null;
      const calculatedAmount = doctorSplit
        ? Math.max(0, doctorSplit.total - Number(data.discountAmount ?? 0))
        : data.amount != null && data.amount > 0 ? data.amount : calculateBookingAmount(data.serviceType);
      if (doctorSplit && data.amount != null && Math.abs(Number(data.amount) - calculatedAmount) >= 0.01) {
        throw new BadRequestError('The consultation price changed. Refresh checkout and try again.');
      }

      // A coupon is a discount on the price, not proof that the client may
      // dictate a lower price. Recheck it on the server before taking wallet funds.
      let couponDiscount = 0;
      let couponId: string | null = null;
      let couponOrderValue = 0;
      if (data.couponCode) {
        couponOrderValue = Number(calculatedAmount) + Number(data.discountAmount ?? 0);
        const verified = await CouponsService.validate({ code: data.couponCode,
          orderValue: couponOrderValue, serviceType: data.serviceType, userId });
        if (!verified.valid) throw new BadRequestError(verified.message);
        couponDiscount = verified.discount;
        couponId = (verified.coupon as { id: string }).id;
        if (Math.abs(Number(calculatedAmount) - verified.finalAmount) >= 0.01) {
          throw new BadRequestError('Coupon total changed. Refresh checkout and try again.');
        }
      } else if (Number(data.discountAmount ?? 0) > 0) {
        throw new BadRequestError('A discount requires a valid coupon.');
      }

      // A named provider has to be in service to be booked.
      if (data.staffId) {
        await assertProviderAvailableForBookingRequest({ staffProfileId: data.staffId });
        if (staffGenderPreference) {
          const named = await prisma.staffProfile.findUnique({ where: { id: data.staffId }, select: { gender: true } });
          if (normaliseStaffGender(named?.gender) !== staffGenderPreference) {
            throw new BadRequestError(`You asked for a ${staffGenderPreference.toLowerCase()} provider, but the provider you chose is not. Please choose another provider or preference.`);
          }
        }
      }

      // Reject anything outside a serviced area before we take the booking.
      await ServiceabilityService.assertServiceable(
        'SERVICE_BOOKING',
        data.startLocationLat,
        data.startLocationLng,
        { nursingServiceId: data.nursingServiceId, label: data.serviceType }
      );

      // A retry after a timeout must not book twice. The client sends the same
      // key for one checkout attempt, so the second request finds the booking
      // the first one made — rather than creating another and debiting the
      // wallet again, which is exactly what a patient sees as "money gone, no
      // booking".
      if (data.idempotencyKey) {
        const existing = await prisma.serviceBooking.findUnique({
          where: { idempotencyKey: data.idempotencyKey },
          include: {
            patient: {
              include: { user: { select: { name: true, phone: true } } },
            },
          },
        });
        if (existing) {
          if (existing.patientId !== patientProfile.id) {
            throw new BadRequestError('That booking reference belongs to another account.');
          }
          logger.info(
            `Returning existing booking ${existing.id} for idempotency key ${data.idempotencyKey}`
          );
          return existing;
        }
      }

      // How this booking is being paid for, in either request shape. Checked
      // against the price and the wallet balance before anything is created,
      // so a patient who cannot cover it is told at checkout.
      const chargedAmount = Number(calculatedAmount) + fees.total;
      const splits = BookingPaymentService.normaliseSplits({
        payments: data.payments,
        walletAmount: data.walletAmount,
        paymentMethod: data.paymentMethod,
        amount: chargedAmount,
      });
      await BookingPaymentService.validate({
        userId,
        total: chargedAmount,
        splits,
      });

      const otp = Math.floor(1000 + Math.random() * 9000).toString();

      // Booking, splits and wallet debit commit together. Either the patient
      // has a booking and the money has moved, or neither happened.
      //
      // Default Prisma timeout is 5 s — bumped to 15 s because multi-patient
      // lab bookings run several writes (wallet debit + N payment splits), and
      // a slow DB connection can push past the default on the first attempt.
      const { booking, walletPaid } = await serializableTransaction(
        async (tx) => {
          if (couponId) {
            await tx.$queryRaw`SELECT "id" FROM "coupons" WHERE "id" = ${couponId} FOR UPDATE`;
            const coupon = await tx.coupon.findUnique({ where: { id: couponId } });
            if (!coupon || !coupon.isActive ||
                (coupon.assignedUserId != null && coupon.assignedUserId !== userId) ||
                (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit)) {
              throw new BadRequestError('Coupon is no longer available.');
            }
            if (coupon.perUserLimit != null) {
              const used = await tx.couponRedemption.count({ where: { couponId, userId } });
              if (used >= coupon.perUserLimit) throw new BadRequestError('Coupon usage limit reached.');
            }
          }
          await assertNotLocked(lockTarget, lockChecks, tx);
          // Scheduled doctor consultations: the slot must still be free for
          // this doctor. Checked inside the serializable transaction, so two
          // patients booking the same slot at the same moment cannot both
          // pass; the loser is retried, sees the winner's booking and is
          // refused. Instant visits are not slot-booked.
          if (pricedDoctor?.doctorProfile && !data.isInstant
              && !(await isSlotFree(tx, pricedDoctor.doctorProfile, new Date(data.scheduledAt)))) {
            throw new SlotTakenError('This doctor is not available at the selected time. Please pick another slot or doctor.');
          }
          const created = await tx.serviceBooking.create({
            data: {
              patientId: patientProfile.id,
              serviceType: data.serviceType,
              scheduledAt: data.isInstant ? new Date() : new Date(data.scheduledAt),
              startLocationLat: data.startLocationLat,
              startLocationLng: data.startLocationLng,
              amount: chargedAmount,
              couponCode: data.couponCode || null,
              discountAmount: couponDiscount,
              notes: data.notes,
              status: BookingStatus.PENDING,
              staffId: data.staffId || null,
              paymentMethod: data.paymentMethod || 'ONLINE',
              completionOtp: otp,
              prescriptionUrl: data.prescriptionUrl,
              idempotencyKey: data.idempotencyKey || null,
              staffGenderPreference,
            },
            include: {
              patient: {
                include: {
                  user: {
                    select: { name: true, phone: true },
                  },
                },
              },
            },
          });

          const applied = await BookingPaymentService.applySplits(tx, {
            userId,
            bookingId: created.id,
            serviceType: data.serviceType,
            splits,
          });

          if (fees.lines.length > 0) {
            await tx.bookingFee.createMany({ data: fees.lines.map((line) => ({
              bookingId: created.id, feeId: line.feeId, label: line.label, amount: line.amount,
            })) });
          }

          if (couponId) {
            await tx.couponRedemption.create({ data: {
              couponId, userId, bookingId: created.id,
              code: data.couponCode.trim().toUpperCase(),
              discount: couponDiscount, orderValue: couponOrderValue,
            } });
            await tx.coupon.update({ where: { id: couponId }, data: { usedCount: { increment: 1 } } });
          }

          const summary = BookingPaymentService.summarise(splits, applied.walletPaid);
          const updated = await tx.serviceBooking.update({ where: { id: created.id },
            data: { walletAmount: summary.walletAmount, isPaid: summary.isPaid,
              paymentStatus: summary.paymentStatus, paymentMethod: summary.paymentMethod },
            include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
          });

          if (pricedDoctor?.doctorProfile && doctorSplit) {
            await tx.doctorBooking.create({ data: {
              id: updated.id, bookingNumber: updated.bookingNumber, patientId: patientProfile.id, doctorId: pricedDoctor.doctorProfile.id,
              consultationType: doctorMode, bookingMode: BookingMode.SPECIFIC,
              symptoms: Array.isArray(doctorNotes.symptoms)
                ? doctorNotes.symptoms.filter((symptom: unknown): symptom is string => typeof symptom === 'string')
                : [],
              severityLevel: doctorNotes.severityLevel || 'MEDIUM',
              patientDetails: JSON.stringify({ name: doctorNotes.patientName || updated.patient?.user?.name || 'Patient',
                phone: doctorNotes.patientPhone || updated.patient?.user?.phone || '', age: Number(doctorNotes.patientAge) || 0,
                gender: doctorNotes.patientGender || 'MALE', mainConcern: doctorNotes.concern || 'General Consultation',
                // The doctor's app reads the patient's attached prescription from here.
                prescriptionUrl: data.prescriptionUrl || null }),
              address: doctorNotes.address || null, addressLat: data.startLocationLat, addressLng: data.startLocationLng,
              scheduledAt: updated.scheduledAt, status: BookingStatus.PENDING,
              // Fees are Docnity's, so they sit with the commission.
              amount: chargedAmount, doctorFee: doctorSplit.doctorFee, platformCommission: doctorSplit.platformCommission + fees.total,
              isPaid: updated.isPaid, paymentStatus: updated.paymentStatus, paymentMethod: updated.paymentMethod,
              completionOtp: otp,
            } });
          }
          return { booking: updated, walletPaid: applied.walletPaid };
        },
        {
          // 15 s is enough for multi-patient + wallet bookings on a warm DB.
          // maxWait limits how long we queue for a connection before giving up.
          timeout: 15_000,
          maxWait: 5_000,
        }
      );

      // Older builds debit first and send the reference afterwards. Still
      // supported, still verified against this user's own ledger.
      let coveredByWallet = walletPaid;
      if (coveredByWallet === 0 && data.walletReference) {
        coveredByWallet = await PatientWalletService.linkRedemptionToBooking({
          userId,
          reference: data.walletReference,
          bookingId: booking.id,
        }).catch((err) => {
          logger.warn(`Failed to link wallet redemption: ${(err as Error).message}`);
          return 0;
        });
      }

      if (coveredByWallet > walletPaid) {
        const summary = BookingPaymentService.summarise(splits, coveredByWallet);

        const updated = await prisma.serviceBooking.update({
          where: { id: booking.id },
          data: {
            walletAmount: summary.walletAmount,
            isPaid: summary.isPaid,
            paymentStatus: summary.paymentStatus,
            paymentMethod: summary.paymentMethod,
          },
        });

        booking.walletAmount = updated.walletAmount;
        booking.isPaid = updated.isPaid;
        booking.paymentStatus = updated.paymentStatus;
        booking.paymentMethod = updated.paymentMethod;

        logger.info(
          `Booking ${booking.id} priced ${chargedAmount}: ` +
          `${summary.walletAmount} from wallet, ${summary.amountDue} due by ` +
          `${summary.paymentMethod}`
        );
      }

    // If it's a nursing visit, increment the booked count for the nursing service using Redis to avoid row locks
    const awaitingOnline = splits.some((s) => s.method === 'ONLINE' && s.amount > 0);
    if (data.serviceType === 'NURSE_VISIT' && data.notes && !awaitingOnline) {
      try {
        const parsedNotes = JSON.parse(data.notes);
        if (parsedNotes.serviceName) {
          const { default: redis, isRedisReady } = require('../../utils/redis');
          if (isRedisReady()) {
            await redis.incr(`nursing:bookedCount:${parsedNotes.serviceName}`);
          }
        }
      } catch (err) {
        logger.debug(`Failed to increment bookedCount for NursingService in Redis: ${(err as Error).message}`);
      }
    }

    if (data.staffId && !awaitingOnline) {
      try {
        const staff = await prisma.staffProfile.findUnique({ where: { id: data.staffId } });
        if (staff?.userId) {
          let pName = booking.patient?.user?.name || 'Patient';
          let pPhone = booking.patient?.user?.phone || '';
          let pAge: number | string = 0;
          let pGender = 'MALE';
          let pConcern = data.notes || 'General Consultation';

          if (data.notes) {
            try {
              const parsedNotes = JSON.parse(data.notes);
              if (parsedNotes.patientName) pName = parsedNotes.patientName;
              if (parsedNotes.patientPhone) pPhone = parsedNotes.patientPhone;
              if (parsedNotes.patientAge) pAge = parsedNotes.patientAge;
              if (parsedNotes.patientGender) pGender = parsedNotes.patientGender.toUpperCase() === 'FEMALE' ? 'FEMALE' : parsedNotes.patientGender.toUpperCase() === 'OTHER' ? 'OTHER' : 'MALE';
              if (parsedNotes.concern) pConcern = parsedNotes.concern;
            } catch (e) {
              // Legacy notes or plain text
            }
          }

          const { PushNotificationService } = require('../../utils/push-notification');
          await PushNotificationService.sendBookingToUser(staff.userId, {
            id: booking.id,
            patientName: pName,
            patientPhone: pPhone,
            age: pAge,
            gender: pGender,
            concern: pConcern,
            consultationType: booking.serviceType,
            amount: booking.amount,
            paymentMode: data.paymentMode || 'COD',
          });
        }
      } catch (err) {
        logger.error(`Failed to send push notification to staff ${data.staffId}: ${(err as Error).message}`);
      }
    } else if (!awaitingOnline) {
      // No staff pre-selected: tell every eligible nearby provider.
      //
      // This branch previously covered CARETAKER and PHYSIOTHERAPY only, so
      // NURSE_VISIT and INJECTION requests — the bulk of home-care bookings —
      // were broadcast to nobody and simply sat unassigned.
      const info = parseBookingNotesForBroadcast(data.notes);
      void broadcastNewBooking({
        id: booking.id,
        bookingNumber: booking.bookingNumber,
        serviceType: booking.serviceType,
        startLocationLat: booking.startLocationLat,
        startLocationLng: booking.startLocationLng,
        amount: booking.amount as any,
        scheduledAt: booking.scheduledAt,
        patientName: info.patientName || booking.patient?.user?.name,
        patientPhone: info.patientPhone || booking.patient?.user?.phone || undefined,
        age: info.age,
        gender: info.gender,
        concern: info.concern,
        address: info.address,
        paymentMode: data.paymentMethod || 'COD',
      });
    }

    // Attendance Session Generation for multi-day bookings
    if (data.notes) {
      try {
        const parsedNotes = JSON.parse(data.notes);
        const durationDays = parsedNotes.durationDays || 1;
        const visitDates = parsedNotes.visitDates || [];

        // A package sold by the session — physiotherapy — is as many visits as
        // it has sessions, whatever span it is valid for. Reading the day count
        // alone would have put twenty visits under a ten-session package.
        const plan = parsedNotes.carePlanId
          ? await prisma.carePlan.findUnique({ where: { id: parsedNotes.carePlanId } })
          : null;
        const count = plannedVisitCount(plan, visitDates.length, durationDays);

        if (count >= 1) {
          const sessionsToCreate = [];

          for (let i = 0; i < count; i++) {
            const dateStr = visitDates[i];
            const sessionDate = dateStr ? new Date(dateStr) : new Date(booking.scheduledAt.getTime() + i * 24 * 60 * 60 * 1000);
            const sessionOtp = i === 0 ? (booking.completionOtp ?? Math.floor(1000 + Math.random() * 9000).toString()) : Math.floor(1000 + Math.random() * 9000).toString();

            sessionsToCreate.push({
              bookingId: booking.id,
              dayNumber: i + 1,
              date: sessionDate,
              otp: sessionOtp,
            });
          }

          if (sessionsToCreate.length > 0) {
            await prisma.attendanceSession.createMany({
              data: sessionsToCreate
            });
            logger.info(`Generated ${sessionsToCreate.length} attendance sessions for booking ${booking.id}`);
          }
        }
      } catch (err) {
        logger.error(`Failed to generate attendance sessions for booking ${booking.id}: ${(err as Error).message}`);
      }
    }

      logger.info(`Booking created: ${booking.id} by patient: ${patientProfile.id}`);
      if (!awaitingOnline) onBookingCreated(booking.id);
      // Closes the patient's checkout session and converts any lead they had
      // for this service. Fire-and-forget, like the notification above.
      if (!awaitingOnline) leadsOnBookingCreated({
        userId,
        bookingId: booking.id,
        serviceType: booking.serviceType,
        serviceLabel: serviceNameFromNotes(booking.notes),
        amount: booking.amount,
        checkoutSession: data.checkoutSession ?? null,
      });
      return booking;
    } catch (error) {
      // Tell the patient what they can book instead: the doctor's other free
      // slots that day, and other suitable doctors with free slots.
      if (error instanceof SlotTakenError && data?.staffId) {
        let notes: any = {};
        try { notes = data.notes ? JSON.parse(data.notes) : {}; } catch { /* legacy notes */ }
        error.details = await matchDoctorForSlot({
          consultationType: ['Online Session', 'Online', 'VIDEO'].includes(notes.consultationMode) ? ConsultationType.VIDEO : ConsultationType.HOME_VISIT,
          scheduledAt: new Date(data.scheduledAt).toISOString(),
          speciality: typeof notes.doctorSpecialty === 'string' ? notes.doctorSpecialty : undefined,
          symptoms: Array.isArray(notes.symptoms) ? notes.symptoms.filter((x: unknown): x is string => typeof x === 'string') : undefined,
          doctorId: data.staffId,
        }).catch((e) => { logger.warn(`Slot alternatives failed: ${(e as Error).message}`); return {}; });
      }
      if (input && input.walletReference) {
        logger.warn(`createBooking failed for user ${userId}, attempting auto-reversal for walletReference ${data.walletReference}: ${(error as Error).message}`);
        await PatientWalletService.reverseRedemption(
          data.walletReference,
          `Booking creation failed: ${(error as Error).message}`,
          userId,
        ).catch((revErr) => {
          logger.error(`Failed to auto-reverse wallet reference ${data.walletReference}: ${(revErr as Error).message}`);
        });
      }
      throw error;
    }
  }

  /**
   * One page of a patient's bookings, with what a list needs to go on: whether
   * there is more, and the count per status so tabs stay right before every
   * page has loaded.
   */
  static async getPatientBookingsPage(userId: string, page: number, limit: number) {
    const patient = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!patient) throw new NotFoundError('Patient profile not found.');
    const [bookings, grouped] = await Promise.all([
      this.getBookings(userId, Role.PATIENT, { page, limit }),
      prisma.serviceBooking.groupBy({ by: ['status'], where: { patientId: patient.id }, _count: { _all: true } }),
    ]);
    const total = grouped.reduce((sum, row) => sum + row._count._all, 0);
    return {
      bookings,
      meta: {
        page, limit, total,
        hasMore: page * limit < total,
        counts: Object.fromEntries(grouped.map((row) => [row.status, row._count._all])),
      },
    };
  }

  static async getBookings(userId: string, role: Role, options?: { page?: number, limit?: number, status?: BookingStatus }) {
    const page = Math.max(1, options?.page || 1);
    const limit = Math.max(1, options?.limit || 50);
    const skip = (page - 1) * limit;

    const buildWhere = (baseWhere: any) => {
      if (options?.status) {
        return { ...baseWhere, status: options.status };
      }
      return baseWhere;
    };

    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient) throw new NotFoundError('Patient profile not found.');

      const rows = await prisma.serviceBooking.findMany({
        where: buildWhere({ patientId: patient.id }),
        include: {
          staff: { include: { educations: true, doctorProfile: { select: { experienceYears: true } }, user: { select: { name: true, phone: true } } } },
          attendanceSessions: true
        },
        // The id settles ties, so a row cannot move between pages.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      });
      // Instant home visits are tagged so the app can set them apart.
      const instant = await instantTags(rows.map((r) => r.id));
      // `billing` is the one figure every screen shows for what the booking costs.
      return (await withBilling(rows)).map((r) => ({ ...r, instant: instant.get(r.id) ?? null }));
    }

    if (role === Role.STAFF) {
      const staff = await prisma.staffProfile.findUnique({ where: { userId } });
      if (!staff) throw new NotFoundError('Staff profile not found.');

      // Return ONLY assigned bookings to prevent leaking details of other patients
      return withBilling(await prisma.serviceBooking.findMany({
        where: buildWhere({ staffId: staff.id,
          paymentSplits: { none: { method: 'ONLINE', status: 'PENDING' } },
          NOT: { status: BookingStatus.CANCELLED,
            paymentSplits: { some: { method: 'ONLINE', status: 'FAILED' } } } }),
        include: {
          patient: { include: { user: { select: { name: true, phone: true } } } },
          attendanceSessions: true
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }));
    }

    return withBilling(await prisma.serviceBooking.findMany({
      where: buildWhere({}),
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        staff: { include: { educations: true, doctorProfile: { select: { experienceYears: true } }, user: { select: { name: true, phone: true } } } },
        attendanceSessions: true
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }));
  }

  /**
   * Get unassigned bookings near a staff member for broadcasting dashboards.
   */
  static async getNearbyBookings(userId: string, requestedRadiusKm?: number) {
    const staff = await prisma.staffProfile.findUnique({
      where: { userId },
    });

    if (!staff || !staff.latitude || !staff.longitude || !staff.isPublished) {
      return { count: 0, requests: [], radiusKm: staff?.serviceRadiusKm ?? 15, radiusLocked: staff?.radiusLockedByAdmin ?? false };
    }

    let serviceType: ServiceType | undefined;
    if (staff.staffType === 'CARETAKER') serviceType = 'CARETAKER';
    if (staff.staffType === 'PHYSIOTHERAPIST') serviceType = 'PHYSIOTHERAPY';

    if (!serviceType) {
      return { count: 0, requests: [], radiusKm: staff?.serviceRadiusKm ?? 15, radiusLocked: staff?.radiusLockedByAdmin ?? false };
    }

    const { calculateHaversineDistance } = require('../../utils/pricing');
    // Reach is governed by the staff member's own radius, not the client request.
    const { radiusKm, radiusLocked } = resolveEffectiveRadiusKm(staff, requestedRadiusKm);

    const pendingBookings = await prisma.serviceBooking.findMany({
      where: {
        serviceType,
        status: BookingStatus.PENDING,
        staffId: null,
        paymentSplits: { none: { method: 'ONLINE', status: 'PENDING' } },
        // A booking asking for a provider of the other gender is not theirs to see.
        ...bookingsVisibleToGenderWhere(staff.gender),
      },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    const nearbyBookings = pendingBookings
      .map((booking) => {
        const distanceKm = calculateHaversineDistance(
          staff.latitude as number,
          staff.longitude as number,
          booking.startLocationLat as number,
          booking.startLocationLng as number
        );

        let patientDetails: any = { concern: booking.notes };
        if (booking.notes) {
          try {
            const parsed = JSON.parse(booking.notes);
            patientDetails = { ...parsed };
          } catch (e) { }
        }

        return {
          id: booking.id,
          bookingNumber: booking.bookingNumber,
          serviceName: booking.serviceType,
          patientName: patientDetails.patientName || booking.patient?.user?.name || 'Patient',
          distanceKm: parseFloat(distanceKm.toFixed(2)),
          scheduledAt: booking.scheduledAt,
          status: booking.status,
          amount: booking.amount,
          staffGenderPreference: booking.staffGenderPreference ?? null,
          patientDetails,
        };
      })
      .filter((req) => req.distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm);

    const nearestKm = pendingBookings.length > 0
      ? Math.min(...pendingBookings.map(b => calculateHaversineDistance(
        staff.latitude as number,
        staff.longitude as number,
        b.startLocationLat as number,
        b.startLocationLng as number
      )))
      : undefined;

    return {
      count: nearbyBookings.length,
      radiusKm,
      radiusLocked,
      requests: nearbyBookings,
      totalOpen: pendingBookings.length,
      nearestKm: nearestKm !== undefined ? parseFloat(nearestKm.toFixed(2)) : undefined,
    };
  }

  /**
   * Get a single booking by ID.
   */
  static async getAssignedProfessional(bookingId: string, userId: string, role: Role) {
    const booking = await this.getBookingById(bookingId, userId, role);
    if (!booking.staff) throw new NotFoundError('A professional has not been assigned yet.');
    const { professionalCredentials } = await import('../providers/professional-credentials');
    return professionalCredentials(booking.staff);
  }

  static async getBookingById(bookingId: string, userId: string, role: Role) {
    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        staff: { include: { educations: true, doctorProfile: { select: { experienceYears: true } }, user: { select: { name: true, phone: true } } } },
      },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found');
    }

    if (role === Role.PATIENT) {
      // booking.patientId is the PatientProfile id, not the User id — resolve
      // the caller's profile before comparing (previously compared a profile id
      // to a user id and always denied access).
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || booking.patientId !== patient.id) {
        throw new ForbiddenError('Access denied');
      }
    }

    if (role === Role.STAFF) {
      const staff = await prisma.staffProfile.findUnique({ where: { userId } });
      if (!staff || booking.staffId !== staff.id) {
        throw new ForbiddenError('Access denied');
      }
    }

    // Lab results travel with the booking they belong to, so a screen showing
    // one booking has them without asking a second endpoint. Only released
    // reports: a draft is the clinic's business until they send it.
    const labReports = await prisma.labReport.findMany({
      where: { bookingId, status: LabReportStatus.RELEASED },
      orderBy: { releasedAt: 'desc' },
      select: { id: true, title: true, releasedAt: true, notes: true },
    });

    // The detail screen sets an instant home visit apart, as the list does.
    const instant = await instantTags([bookingId]);

    return { ...(await billingFor(booking)), labReports, instant: instant.get(bookingId) ?? null };
  }

  /**
   * Allows approved staff to accept a pending booking.
   */
  static async acceptBooking(userId: string, bookingId: string) {
    const staff = await prisma.staffProfile.findUnique({
      where: { userId },
    });

    if (!staff) {
      throw new BadRequestError('Only healthcare staff can accept bookings.');
    }

    if (staff.verificationStatus !== VerificationStatus.APPROVED) {
      throw new ForbiddenError('Your profile must be approved by an Admin to accept bookings.');
    }
    await assertTakingNewWork({ staffProfileId: staff.id });

    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }

    // An instant home visit is taken only through its own offer, which checks
    // the doctor was actually offered it and that nobody else got there first.
    const { InstantVisitService } = await import('../instant-visit/instant-visit.service');
    if (await InstantVisitService.isInstant(bookingId)) {
      throw new ForbiddenError('Instant home visits are accepted from the instant request card.');
    }

    const onlinePending = await prisma.bookingPaymentSplit.count({
      where: { bookingId, method: 'ONLINE', status: 'PENDING' },
    });
    if (onlinePending > 0) throw new BadRequestError('Cannot accept booking: Online payment has not been completed.');

    if (booking.status !== BookingStatus.PENDING || booking.staffId) {
      throw new BadRequestError('This booking is no longer available.');
    }
    // The patient asked for a provider of a given gender: only they may take it.
    assertStaffMatchesPreference(booking.staffGenderPreference, staff.gender, 'self');

    const updatedBooking = await prisma.serviceBooking.update({
      where: { id: bookingId },
      data: {
        staffId: staff.id,
        status: BookingStatus.ACCEPTED,
      },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    await syncBookingStatus(bookingId, BookingStatus.ACCEPTED);
    void notifyPatientServiceUpdate(updatedBooking.patientId, 'Service booking', bookingId, BookingStatus.ACCEPTED);

    logger.info(`Booking ${bookingId} accepted by staff member ${staff.id}`);
    return updatedBooking;
  }

  /**
   * Updates state transition of a booking, and automatically handles payouts on completion.
   */
  static async updateStatus(
    userId: string,
    role: Role,
    bookingId: string,
    status: BookingStatus,
    reason?: string
  ) {
    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      include: { staff: true },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }

    // Role constraints: patients may only CANCEL; staff can transition status of
    // their own booking.
    if (role === Role.PATIENT) {
      const owner = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
      if (booking.patientId !== owner?.id) throw new ForbiddenError('This booking belongs to another account.');
      if (status !== BookingStatus.CANCELLED) {
        throw new ForbiddenError('Patients can only cancel bookings.');
      }
      // Cancelling was previously restricted to PENDING — i.e. only before a
      // provider was assigned. That made the common case (something came up
      // after a provider accepted) impossible, and meant a successful patient
      // cancel could never notify anybody, because there was never anyone
      // assigned. Now it matches the doctor and nursing rules: cancel any time
      // before the provider has actually set off.
      const uncancellable: BookingStatus[] = [
        BookingStatus.CANCELLED,
        BookingStatus.COMPLETED,
        BookingStatus.ON_THE_WAY,
        BookingStatus.IN_PROGRESS,
      ];
      if (uncancellable.includes(booking.status)) {
        throw new BadRequestError(
          `This booking can no longer be cancelled (it is ${booking.status.toLowerCase().replace(/_/g, ' ')}). Please contact support.`
        );
      }
    } else if (role === Role.STAFF) {
      if (!booking.staff || booking.staff.userId !== userId) {
        throw new ForbiddenError('You can only update bookings assigned to you.');
      }
      if (status === BookingStatus.PENDING) {
        throw new BadRequestError('Invalid status transition.');
      }
      // Prevent the generic status endpoint from bypassing acceptance checks.
      if (status === BookingStatus.ACCEPTED || (booking.status === BookingStatus.PENDING && status !== BookingStatus.CANCELLED)) {
        await assertTakingNewWork({ staffProfileId: booking.staff.id });
      }
      if (status === BookingStatus.CANCELLED) {
        assertProviderMayChangeBooking(booking.status, 'cancel');
      }
    }

    // If marking as COMPLETED, process commission earnings inside transaction
    if (status === BookingStatus.COMPLETED) {
      if (!booking.isPaid && booking.paymentStatus !== 'PAID') throw new BadRequestError('Booking is unpaid. Complete collection before closing.');
      await ProviderCollectionService.assertSettled('SERVICE', bookingId);
      if (!booking.staffId) {
        throw new BadRequestError('Cannot complete a booking with no assigned staff.');
      }

      // Multi-day bookings can only be completed once every day's attendance
      // OTP has been verified. (verifySessionOtp completes the last day itself,
      // by which point nothing is pending, so this never blocks that path.)
      await assertAttendanceComplete(bookingId);
      // This path carries no OTP: require the completion OTP already verified.
      await assertCompletionOtpVerified(bookingId);

      // A doctor visit booked with a fee split pays the doctor exactly their fee.
      // It is credited under the doctor booking's own reference, the same one
      // the doctor app's completion uses, so the two routes cannot pay twice.
      const doctorSplit =
        booking.serviceType === 'DOCTOR_VISIT'
          ? await prisma.doctorBooking.findUnique({
              where: { id: booking.id },
              select: { doctorFee: true },
            })
          : null;

      // Otherwise: 80% payout to staff wallet, 20% commission to platform.
      // Platform fees are Docnity's, so they are not part of the provider's share.
      const bookingAmount = Number(booking.amount) - (await PlatformFees.chargedOn(booking.id));
      // Doctors are paid their own fee; every other role by the admin-set commission.
      const payoutAmount =
        doctorSplit?.doctorFee != null
          ? Number(doctorSplit.doctorFee)
          : bookingAmount *
            (await SettingsService.payoutShare(commissionRoleForService(booking.serviceType), {
              staffId: booking.staffId,
            }));

      const result = await prisma.serviceBooking.update({
        where: { id: bookingId },
        data: { status, completedAt: new Date() },
      });

      // Credit through WalletService so the balance column and the ledger move
      // together, and a retried completion cannot pay twice.
      await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: booking.staffId!,
        amount: payoutAmount,
        domain: doctorSplit?.doctorFee != null ? 'DOCTOR_BOOKING' : 'SERVICE_BOOKING',
        refId: booking.id,
      });

      await syncBookingStatus(bookingId, status);
      if (role !== Role.PATIENT && booking.status !== status) void notifyPatientServiceUpdate(booking.patientId, 'Service booking', bookingId, status);

      logger.info(`Booking ${bookingId} completed. Payout of ${payoutAmount} credited to staff profile ${booking.staffId}`);
      return result;
    }

    // Simple status update for other states (ACCEPTED, ON_THE_WAY, etc.)
    const updated = await prisma.$transaction(async tx => {
      const result = await tx.serviceBooking.update({ where: { id: bookingId, status: booking.status }, data: { status } });
      if (status === BookingStatus.CANCELLED) {
        await tx.doctorBooking.updateMany({ where: { id: bookingId }, data: { status: 'CANCELLED' } });
        await tx.nursingRequest.updateMany({ where: { id: bookingId }, data: { status: 'CANCELLED' } });
        await BookingRefundService.enqueue(tx, bookingId, reason);
      }
      return result;
    });

    await syncBookingStatus(bookingId, status);
    if (role !== Role.PATIENT && status !== BookingStatus.CANCELLED && booking.status !== status) void notifyPatientServiceUpdate(booking.patientId, 'Service booking', bookingId, status);

    // Emit event for real-time socket notifications to patient
    if (booking.staff) {
      eventEmitter.emit('booking_status_changed', bookingId, status, booking.staff.userId);
    }

    // Tell the other side the booking is off. Fire-and-forget: the status change
    // is already committed and must not be rolled back by a push failure.
    if (status === BookingStatus.CANCELLED) {
      const actor =
        role === Role.PATIENT ? 'PATIENT' : role === Role.STAFF ? 'STAFF' : 'ADMIN';

      void notifyBookingCancelled({ bookingId, actor, reason });
      leadsOnBookingCancelled(bookingId, actor, reason);

      // Intent is already committed with cancellation; failures remain queued.
      await BookingPaymentService.refundOnCancellation({ bookingId, reason, actor });
    }

    logger.info(`Booking ${bookingId} status transitioned to ${status}`);
    return updated;
  }

  /**
   * Reschedule a booking to a new date/time.
   * Allowed for the patient who owns it or the staff assigned to it, as long as
   * the booking hasn't been completed or cancelled.
   */
  static async rescheduleBooking(
    userId: string,
    role: Role,
    bookingId: string,
    newScheduledAt: Date
  ) {
    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }

    // Ownership check.
    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || booking.patientId !== patient.id) {
        throw new ForbiddenError('You can only reschedule your own bookings.');
      }
    } else if (role === Role.STAFF) {
      const staff = await prisma.staffProfile.findUnique({ where: { userId } });
      if (!staff || booking.staffId !== staff.id) {
        throw new ForbiddenError('You can only reschedule bookings assigned to you.');
      }
      assertProviderMayChangeBooking(booking.status, 'reschedule');
    }

    // Once the provider has set off, the visit is in motion: moving it would
    // strand someone already on their way. Same cut-off as cancellation.
    const unreschedulable: BookingStatus[] = [
      BookingStatus.COMPLETED,
      BookingStatus.CANCELLED,
      BookingStatus.ON_THE_WAY,
      BookingStatus.ARRIVED,
      BookingStatus.IN_PROGRESS,
    ];
    if (unreschedulable.includes(booking.status)) {
      throw new BadRequestError(
        `This booking can no longer be rescheduled (it is ${booking.status.toLowerCase().replace(/_/g, ' ')}).`
      );
    }

    if (isNaN(newScheduledAt.getTime()) || newScheduledAt.getTime() <= Date.now()) {
      throw new BadRequestError('Please choose a future date and time.');
    }

    // A move onto a date or window an admin has closed is refused like a new booking.
    {
      let notes: any = {};
      try { notes = typeof booking.notes === 'string' && booking.notes.startsWith('{') ? JSON.parse(booking.notes) : {}; } catch { /* legacy notes */ }
      await assertNotLocked(
        {
          serviceTypes: [booking.serviceType],
          nursingServiceId: typeof notes.serviceId === 'string' ? notes.serviceId : null,
          staffProfileId: booking.staffId ?? null,
        },
        checksForInstants([newScheduledAt], 60),
      );
    }

    // Rate-limit repeat reschedules. Best effort: Redis being unreachable used
    // to throw here and take the whole reschedule down with it — including the
    // notification to the other side.
    const { default: redis, isRedisReady } = require('../../utils/redis');
    const lockKey = `reschedule_lock:${bookingId}`;
    let isLocked: string | null = null;
    if (isRedisReady()) {
      try {
        isLocked = await redis.get(lockKey);
      } catch (err: any) {
        logger.debug(`Reschedule lock check unavailable for ${bookingId}: ${err.message}`);
      }
    }

    if (isLocked) {
      throw new BadRequestError('You have recently rescheduled this booking. Please wait 5 minutes before rescheduling again.');
    }

    // A doctor booking can only move to a time its doctor is free. Checked and
    // written in one serializable transaction, so a new booking or another
    // reschedule cannot take the same slot at the same moment. The booking's
    // own current slot does not count against it. Instant visits are not
    // slot-booked.
    const slotDoctor = await this.rescheduleSlotDoctor(bookingId);
    const updated = await serializableTransaction(async (tx) => {
      if (slotDoctor && !(await isSlotFree(tx, slotDoctor, newScheduledAt, bookingId))) {
        throw new SlotTakenError('The doctor is not available at that time. Please pick one of the free slots.');
      }
      if (slotDoctor) {
        await tx.doctorBooking.update({ where: { id: bookingId }, data: { scheduledAt: newScheduledAt } });
      }
      return tx.serviceBooking.update({
        where: { id: bookingId },
        data: { scheduledAt: newScheduledAt },
        include: {
          patient: { include: { user: { select: { name: true, phone: true } } } },
          staff: { include: { educations: true, doctorProfile: { select: { experienceYears: true } }, user: { select: { name: true, phone: true } } } },
        },
      });
    }).catch(async (error) => {
      // Send the free slots for that date along, so the app can offer them.
      if (error instanceof SlotTakenError && slotDoctor) {
        const date = toIst(newScheduledAt).dateKey;
        error.details = { date, slots: await freeSlots(prisma, slotDoctor, date, bookingId) };
      }
      throw error;
    });

    // Keep companion records (doctor/nursing sync) in step.
    await syncBookingStatus(bookingId, updated.status);
    await syncBookingSchedule(bookingId, newScheduledAt);

    // Nudge the assigned staff (if any) about the new time.
    if (booking.staffId) {
      const staff = await prisma.staffProfile.findUnique({ where: { id: booking.staffId } });
      if (staff) {
        eventEmitter.emit('booking_status_changed', bookingId, updated.status, staff.userId);
      }
    }

    try {
      await redis.set(lockKey, 'locked', 'EX', 300);
    } catch (err: any) {
      logger.warn(`Could not set reschedule lock for ${bookingId}: ${err.message}`);
    }

    void notifyBookingRescheduled({
      bookingId,
      actor: role === Role.PATIENT ? 'PATIENT' : role === Role.STAFF ? 'STAFF' : 'ADMIN',
      newScheduledAt,
      previousScheduledAt: booking.scheduledAt,
    });

    logger.info(`Booking ${bookingId} rescheduled to ${newScheduledAt.toISOString()}`);
    return updated;
  }

  /** The doctor whose diary a reschedule must fit, or null when there is none to check. */
  private static async rescheduleSlotDoctor(bookingId: string) {
    const docBooking = await prisma.doctorBooking.findUnique({
      where: { id: bookingId },
      select: { doctor: { select: { id: true, slotDurationMinutes: true, workingHoursStart: true, workingHoursEnd: true } } },
    });
    if (!docBooking?.doctor) return null;
    const { InstantVisitService } = await import('../instant-visit/instant-visit.service');
    if (await InstantVisitService.isInstant(bookingId)) return null;
    return docBooking.doctor;
  }

  /**
   * Free slots the booking's doctor has on a date, for the reschedule picker.
   * The booking's own current slot counts as free. `doctorAssigned` is false
   * for bookings with no doctor diary to check (other services, instant
   * visits, or no doctor yet), where any future time may be requested.
   */
  static async getRescheduleSlots(userId: string, role: Role, bookingId: string, date: string) {
    const booking = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
    if (!booking) throw new NotFoundError('Booking not found.');
    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || booking.patientId !== patient.id) throw new ForbiddenError('You can only reschedule your own bookings.');
    } else if (role === Role.STAFF) {
      const staff = await prisma.staffProfile.findUnique({ where: { userId } });
      if (!staff || booking.staffId !== staff.id) throw new ForbiddenError('You can only reschedule bookings assigned to you.');
    }
    const doctor = await this.rescheduleSlotDoctor(bookingId);
    if (!doctor) return { doctorAssigned: false, date, slots: [] };
    return { doctorAssigned: true, date, slots: await freeSlots(prisma, doctor, date, bookingId) };
  }

  /**
   * Patient asks for a different professional: detach the current staff and put
   * the booking back into the PENDING pool so nearby staff can rediscover and
   * accept it (same dispatch as a fresh booking).
   */
  static async reassignBooking(userId: string, bookingId: string, reason?: string) {
    const patient = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!patient) {
      throw new ForbiddenError('Only patients can reassign their bookings.');
    }

    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }
    if (booking.patientId !== patient.id) {
      throw new ForbiddenError('You can only reassign your own bookings.');
    }
    if (
      booking.status === BookingStatus.COMPLETED ||
      booking.status === BookingStatus.CANCELLED
    ) {
      throw new BadRequestError('This booking can no longer be reassigned.');
    }

    const updated = await prisma.serviceBooking.update({
      where: { id: bookingId },
      data: { staffId: null, status: BookingStatus.PENDING },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    await syncBookingStatus(bookingId, BookingStatus.PENDING);

    logger.info(
      `Booking ${bookingId} reassigned by patient ${patient.id}${reason ? ` (reason: ${reason})` : ''}`
    );
    return updated;
  }

  /**
   * Get all attendance sessions for a specific multi-day booking
   */
  static async getBookingSessions(userId: string, role: Role, bookingId: string) {
    // Basic access control check via existing getBookingById
    let isNursingRequest = false;
    try {
      await this.getBookingById(bookingId, userId, role);
    } catch (err) {
      if (err instanceof NotFoundError) {
        // Try nursing request
        const nr = await prisma.nursingRequest.findUnique({ where: { id: bookingId } });
        if (nr) {
          isNursingRequest = true;
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    let sessions = await prisma.attendanceSession.findMany({
      where: isNursingRequest ? { nursingRequestId: bookingId } : { bookingId },
      orderBy: { dayNumber: 'asc' }
    });

    if (sessions.length === 0) {
      const fallbackOtp = isNursingRequest
        ? (await prisma.nursingRequest.findUnique({ where: { id: bookingId } }))?.completionOtp
        : (await prisma.serviceBooking.findUnique({ where: { id: bookingId } }))?.completionOtp;

      if (fallbackOtp) {
        const createdSession = await prisma.attendanceSession.create({
          data: isNursingRequest ? {
            nursingRequestId: bookingId,
            dayNumber: 1,
            date: new Date(),
            otp: fallbackOtp,
          } : {
            bookingId: bookingId,
            dayNumber: 1,
            date: new Date(),
            otp: fallbackOtp,
          }
        });
        sessions = [createdSession];
      }
    }

    // Only the patient may see the day's OTP — the professional must ask them
    // for it in person. Staff/admin get every field except the code itself.
    if (role !== Role.PATIENT) {
      return sessions.map(({ otp, ...rest }) => rest);
    }
    return sessions;
  }

  /**
   * Verify OTP for a specific attendance session (day)
   */
  static async verifySessionOtp(userId: string, bookingId: string, dayNumber: number, otp: string, note?: string) {
    // Set only when this call newly verifies a day; notified after commit.
    let verified: AttendanceVerifiedInput | null = null;
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${bookingId}`}))`;
      const staff = await tx.staffProfile.findUnique({ where: { userId } });
      if (!staff) {
        throw new ForbiddenError('Only assigned staff can verify attendance OTP.');
      }

      let isNursingRequest = false;
      let bookingStatus: string | undefined;
      const booking = await tx.serviceBooking.findUnique({ where: { id: bookingId } });
      if (!booking) {
        const nr = await tx.nursingRequest.findUnique({ where: { id: bookingId } });
        if (nr) {
          isNursingRequest = true;
          bookingStatus = nr.status;
          if (nr.nurseId !== staff.id) {
            throw new ForbiddenError('You are not assigned to this request.');
          }
        } else {
          throw new NotFoundError('Booking not found.');
        }
      } else {
        bookingStatus = booking.status;
        if (booking.staffId !== staff.id) {
          throw new ForbiddenError('You are not assigned to this booking.');
        }
      }

      const targetDay = Number(dayNumber);
      if (!Number.isSafeInteger(targetDay) || targetDay < 1) throw new BadRequestError('Choose a valid attendance day.');
      if (!/^\d{4}$/.test(otp ?? '')) throw new BadRequestError('Enter the 4-digit day OTP.');
      if (['PENDING', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(bookingStatus ?? '')) {
        throw new BadRequestError('Attendance verification is unavailable for this booking status.');
      }
      const relation = isNursingRequest ? { nursingRequestId: bookingId } : { bookingId };
      const earlier = await tx.attendanceSession.findFirst({
        where: { ...relation, dayNumber: { lt: targetDay }, isCompleted: false },
        orderBy: { dayNumber: 'asc' }, select: { dayNumber: true },
    });
    if (earlier) throw new BadRequestError(`Verify day ${earlier.dayNumber} attendance before continuing to day ${targetDay}.`);

    let session = await tx.attendanceSession.findFirst({
      where: isNursingRequest ? { nursingRequestId: bookingId, dayNumber: targetDay } : { bookingId, dayNumber: targetDay }
    });

    if (!session) {
      const count = await tx.attendanceSession.count({ where: relation });
      if (targetDay !== 1 || count > 0 || bookingStatus === 'COMPLETED') {
        throw new NotFoundError('Attendance session for this day not found.');
      }
      const fallbackOtp = isNursingRequest
        ? (await tx.nursingRequest.findUnique({ where: { id: bookingId } }))?.completionOtp
        : (await tx.serviceBooking.findUnique({ where: { id: bookingId } }))?.completionOtp;

      if (fallbackOtp) {
        if (fallbackOtp !== otp) {
          throw new BadRequestError('Invalid OTP.');
        }
        const createdSession = await tx.attendanceSession.create({
          data: isNursingRequest ? {
            nursingRequestId: bookingId,
            dayNumber: targetDay,
            date: new Date(),
            otp: fallbackOtp,
            isCompleted: true,
            verifiedAt: new Date(),
            ...(note && { notes: note })
          } : {
            bookingId: bookingId,
            dayNumber: targetDay,
            date: new Date(),
            otp: fallbackOtp,
            isCompleted: true,
            verifiedAt: new Date(),
            ...(note && { notes: note })
          }
        });
        logger.info(`Staff ${staff.id} verified fallback attendance for booking ${bookingId} day ${targetDay}`);
        verified = { bookingId, isNursingRequest, dayNumber: targetDay, totalDays: null, staffUserId: userId };
        return createdSession;
      }
      throw new NotFoundError(`Attendance session for day ${targetDay} not found.`);
    }

    if (session.isCompleted) {
      if (session.otp !== otp) throw new BadRequestError('Invalid OTP.');
      return session;
    }

    if (bookingStatus === 'COMPLETED') throw new BadRequestError('This booking is already completed.');

    if (session.otp !== otp) {
      throw new BadRequestError('Invalid OTP.');
    }

    const updatedSession = await tx.attendanceSession.update({
      where: { id: session.id },
      data: {
        isCompleted: true,
        verifiedAt: new Date(),
        ...(note && { notes: note })
      }
    });

    logger.info(`Staff ${staff.id} verified attendance for booking ${bookingId} day ${dayNumber}`);

    // We no longer auto-complete the booking here. Providers must mark it as completed manually.
    const allSessions = await tx.attendanceSession.findMany({
      where: isNursingRequest ? { nursingRequestId: bookingId } : { bookingId }
    });

    // Find the next pending session and update the booking's completionOtp
    const nextSession = allSessions
      .filter(s => !s.isCompleted)
      .sort((a, b) => a.dayNumber - b.dayNumber)[0];

    if (nextSession && nextSession.otp) {
      if (isNursingRequest) {
        await tx.nursingRequest.update({
          where: { id: bookingId },
          data: { completionOtp: nextSession.otp }
        });
      } else {
        await tx.serviceBooking.update({
          where: { id: bookingId },
          data: { completionOtp: nextSession.otp }
        });
      }
    }

    verified = {
      bookingId,
      isNursingRequest,
      dayNumber: targetDay,
      totalDays: allSessions.length,
      staffUserId: userId,
    };
    return updatedSession;
    });

    if (verified) notifyAttendanceVerified(verified);
    return result;
  }
}

/// The individual service a booking is for, from its notes JSON, if recorded.
function serviceNameFromNotes(notes: unknown): string | null {
  if (typeof notes !== 'string' || !notes.trim().startsWith('{')) return null;
  try {
    const name = JSON.parse(notes)?.serviceName;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

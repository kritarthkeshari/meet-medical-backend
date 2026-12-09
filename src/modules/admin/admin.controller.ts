import { NotificationsService } from '../notifications/notifications.service';
import { REQUEST_ROLES, reviewLatestProviderRequest } from '../providers/provider-requests.service';
import { InstantVisitService } from '../instant-visit/instant-visit.service';
import { Request, Response, NextFunction } from 'express';
import prisma from '../../utils/prisma';
import { assertStaffMatchesPreference } from '../../utils/staff-gender';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import bcrypt from 'bcryptjs';
import { syncBookingStatus, syncBookingSchedule } from '../../utils/booking-sync.util';
import {
  notifyBookingCancelled,
  notifyBookingRescheduled,
} from '../../utils/booking-lifecycle-notify';
import { Prisma, StaffType, VerificationStatus, ServiceType, TransactionStatus, BookingStatus, NursingRequestStatus } from '@prisma/client';
import { readServicePresentation } from '../nursing/service-presentation';
import { readServiceImages } from '../nursing/service-images';
import { readShiftPackageInput } from '../nursing/shift-package-pricing';
import { readWindows } from '../nursing/service-slots';
import { assertTakingNewWork } from '../providers/provider-status';
import { calculateHaversineDistance } from '../../utils/pricing';
import { WalletService } from '../wallet/wallet.service';
import { LocationsService } from '../locations/locations.service';
import ServiceabilityService from '../locations/serviceability.service';
import { BookingPaymentService } from '../bookings/booking-payment.service';
import { normaliseRecurringConfig } from '../nursing/recurring-schedule';
import { getAdminBookingDetail, getPatientHealthRecords, newestFirst, withBookedBy } from './admin-patient-records.service';

/** The recurring-schedule settings, only when the form sent them; always normalised. */
function readRecurringConfig(body: any): { recurringConfig?: any } {
  if (!body || body.recurringConfig === undefined) return {};
  return { recurringConfig: body.recurringConfig === null ? Prisma.DbNull : normaliseRecurringConfig(body.recurringConfig) };
}
import { notifyProviderApproved } from '../providers/provider-approval-notify';

/** Fallback only. Reach is now per-nurse via StaffProfile.serviceRadiusKm; this
 * is used solely when an admin overrides the radius via ?radiusKm= to model a
 * hypothetical. */
const NURSE_DISPATCH_RADIUS_KM = 15;

/**
 * The "when can this be booked" half of a service form, read defensively.
 *
 * Only fields the admin actually sent are returned, so a screen that does not
 * know about working days cannot wipe them; a malformed time window is dropped
 * rather than saved, which would make the slot list unreadable for patients.
 */
function readSchedule(input: {
  workingDays?: unknown;
  timeSlots?: unknown;
  slotMinutes?: unknown;
  minNoticeMinutes?: unknown;
  freeCancelHours?: unknown;
  rescheduleAllowed?: unknown;
  refundPolicy?: unknown;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  if (input.workingDays !== undefined) {
    const days = Array.isArray(input.workingDays) ? input.workingDays : [];
    out.workingDays = [...new Set(days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  }
  if (input.timeSlots !== undefined) {
    const windows = readWindows(input.timeSlots);
    out.timeSlots = windows.length > 0 ? windows : Prisma.DbNull;
  }
  if (input.slotMinutes !== undefined) {
    const n = Number(input.slotMinutes);
    if (Number.isFinite(n)) out.slotMinutes = Math.min(24 * 60, Math.max(15, Math.round(n)));
  }
  if (input.minNoticeMinutes !== undefined) {
    const n = Number(input.minNoticeMinutes);
    if (Number.isFinite(n)) out.minNoticeMinutes = Math.min(30 * 24 * 60, Math.max(0, Math.round(n)));
  }
  if (input.freeCancelHours !== undefined) {
    const n = Number(input.freeCancelHours);
    out.freeCancelHours = Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  }
  if (input.rescheduleAllowed !== undefined) out.rescheduleAllowed = Boolean(input.rescheduleAllowed);
  if (input.refundPolicy !== undefined) {
    const text = typeof input.refundPolicy === 'string' ? input.refundPolicy.trim() : '';
    out.refundPolicy = text ? text.slice(0, 500) : null;
  }

  return out;
}
const NURSING_SERVICE_TYPES: ServiceType[] = [ServiceType.NURSE_VISIT, ServiceType.INJECTION];

/**
 * Admin-only read APIs. Every route in this module is gated by
 * authenticate + restrictTo(ADMIN), so no other role can reach these.
 */
/**
 * A care package's shape, however it is sold.
 *
 * Day-based plans (nursing, caretaker) carry a number of days. Session packages
 * (physiotherapy) carry a number of sessions, how long one session runs, and a
 * validity window — the days a package may be used across, which is what
 * `durationDays` then holds so day-based readers still see a sensible span.
 */
function readPlanShape(cp: any): {
  durationDays: number;
  sessionCount: number | null;
  sessionMinutes: number | null;
  validityDays: number | null;
} {
  const sessions = Number(cp?.sessionCount);
  if (!Number.isFinite(sessions) || sessions <= 0) {
    return {
      durationDays: Number(cp?.durationDays) || 1,
      sessionCount: null,
      sessionMinutes: null,
      validityDays: null,
    };
  }

  const minutes = Number(cp?.sessionMinutes);
  const validity = Number(cp?.validityDays ?? cp?.durationDays);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new BadRequestError(`"${cp?.name ?? 'This package'}" needs the length of one session, in minutes.`);
  }
  if (!Number.isFinite(validity) || validity <= 0) {
    throw new BadRequestError(`"${cp?.name ?? 'This package'}" needs a validity, in days.`);
  }

  return {
    // Kept in step with the validity: everything that reads a plan's span in
    // days — the long-stay discount among them — reads this.
    durationDays: Math.round(validity),
    sessionCount: Math.round(sessions),
    sessionMinutes: Math.round(minutes),
    validityDays: Math.round(validity),
  };
}

/**
 * A package's own shift, rate per shift, discount and long-stay tiers, as the
 * package editor sends them. A shift package's price is worked out here from
 * its rate, never taken from the form, so the stored price and the quote agree.
 */
function readPackagePricing(cp: any) {
  try {
    const { price, longStayDiscounts, nurseDiscounts, shiftOptions, ...fields } = readShiftPackageInput(cp);
    const json = (v: unknown) => (v ? (v as Prisma.InputJsonValue) : Prisma.DbNull);
    return {
      ...fields,
      longStayDiscounts: json(longStayDiscounts),
      nurseDiscounts: json(nurseDiscounts),
      shiftOptions: json(shiftOptions),
      ...(price !== undefined ? { price } : {}),
    };
  } catch (err: any) {
    throw new BadRequestError(err.message);
  }
}

export class AdminController {
  static async listBookings(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const serviceBookings = await prisma.serviceBooking.findMany({
        include: {
          patient: { include: { user: { select: { id: true, name: true, phone: true, email: true } } } },
          staff: { include: { user: { select: { name: true, phone: true } } } },
          // Lab results hang off the booking, so the Bookings screen can show
          // and send them without sending the admin to another page.
          labReports: {
            orderBy: { createdAt: 'desc' },
            select: { id: true, title: true, status: true, releasedAt: true },
          },
          // The day-by-day OTPs a provider reads out, alongside the booking's
          // own completion OTP.
          attendanceSessions: {
            orderBy: { dayNumber: 'asc' },
            select: { id: true, dayNumber: true, date: true, otp: true, isCompleted: true, verifiedAt: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      const doctorBookingsRaw = await prisma.doctorBooking.findMany({
        include: {
          patient: { include: { user: { select: { id: true, name: true, phone: true, email: true } } } },
          doctor: { include: { staffProfile: { include: { user: { select: { name: true, phone: true } } } } } },
        },
        orderBy: { createdAt: 'desc' },
      });

      const nursingRequestsRaw = await prisma.nursingRequest.findMany({
        include: {
          patient: { include: { user: { select: { id: true, name: true, phone: true, email: true } } } },
          nurse: { include: { user: { select: { name: true, phone: true } } } },
          nursingService: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      const mappedDoctorBookings = doctorBookingsRaw.map((b) => ({
        ...b,
        serviceType: 'DOCTOR_VISIT',
        staff: b.doctor?.staffProfile || null,
        staffId: b.doctor?.staffProfile?.id || null,
        startLocationLat: null,
        startLocationLng: null,
        notes: b.patientDetails, // Map patientDetails JSON string to notes
      }));

      const mappedNursingRequests = nursingRequestsRaw.map((b) => ({
        ...b,
        serviceType: 'NURSE_VISIT',
        staff: b.nurse || null,
        staffId: b.nurseId || null,
        notes: b.patientDetails,
        amount: b.estimatedPrice,
      }));

      // Newest booking first across all three tables. Each row says which
      // account made it, which may differ from the patient typed in.
      const allBookings = newestFirst([...serviceBookings, ...mappedDoctorBookings, ...mappedNursingRequests]).map(withBookedBy);

      res.status(200).json({ status: 'success', data: { bookings: allBookings } });
    } catch (error) {
      next(error);
    }
  }

  /** Every field of one booking (service, doctor or nursing), for the full booking view. */
  static async getBookingDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const booking = await getAdminBookingDetail(req.params.id);
      res.status(200).json({ status: 'success', data: { booking } });
    } catch (error) {
      next(error);
    }
  }

  /** A patient account's health records, newest first. */
  static async getPatientHealthRecords(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const data = await getPatientHealthRecords(req.params.id, req.user?.id);
      res.status(200).json({ status: 'success', data });
    } catch (error) {
      next(error);
    }
  }

  /**
   * For a nursing booking: which nurses it reached, and how far each one is.
   *
   * "Reached" is computed live from each nurse's last known location against the
   * booking's pickup coordinates — nurses inside the dispatch radius are the
   * ones who can see it in their portal. `inRange` marks who is eligible now;
   * `assigned` marks who actually took it.
   */
  static async getBookingNurseReach(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      // Without an explicit override each nurse is judged against her own radius.
      const radiusOverrideKm = req.query.radiusKm ? Number(req.query.radiusKm) : null;

      let booking: any = await prisma.serviceBooking.findUnique({
        where: { id },
        include: { staff: { select: { id: true, staffType: true } } },
      });
      
      let isNursingRequest = false;
      if (!booking) {
        booking = await prisma.nursingRequest.findUnique({
          where: { id },
          include: { nurse: { select: { id: true, staffType: true } } },
        });
        if (booking) isNursingRequest = true;
      }

      if (!booking) throw new NotFoundError('Booking not found');
      
      if (!isNursingRequest && !NURSING_SERVICE_TYPES.includes(booking.serviceType)) {
        throw new BadRequestError('This booking is not a nursing service');
      }

      const nurses = await prisma.staffProfile.findMany({
        where: { staffType: StaffType.NURSE, verificationStatus: VerificationStatus.APPROVED },
        select: {
          id: true,
          isOnline: true,
          latitude: true,
          longitude: true,
          rating: true,
          serviceRadiusKm: true,
          radiusLockedByAdmin: true,
          user: { select: { name: true, email: true, phone: true } },
        },
      });

      const assignedNurseId = isNursingRequest ? booking.nurseId : (booking.staff?.staffType === StaffType.NURSE ? booking.staff.id : null);

      const evaluated = nurses.map((n) => {
        const effectiveRadiusKm = radiusOverrideKm ?? n.serviceRadiusKm;
        const hasLocation = n.latitude != null && n.longitude != null;
        const distanceKm = hasLocation
          ? Math.round(
              calculateHaversineDistance(
                n.latitude as number,
                n.longitude as number,
                booking.startLocationLat,
                booking.startLocationLng
              ) * 10
            ) / 10
          : null;
        return {
          staffProfileId: n.id,
          name: n.user?.name,
          email: n.user?.email,
          phone: n.user?.phone,
          rating: n.rating,
          isOnline: n.isOnline,
          hasLocation,
          distanceKm,
          radiusKm: effectiveRadiusKm,
          radiusLocked: n.radiusLockedByAdmin,
          inRange: distanceKm != null && distanceKm <= effectiveRadiusKm,
          assigned: n.id === assignedNurseId,
        };
      });

      const reached = evaluated
        .filter((n) => n.inRange)
        .sort((a, b) => (a.distanceKm as number) - (b.distanceKm as number));

      res.status(200).json({
        status: 'success',
        data: {
          bookingId: booking.id,
          serviceType: isNursingRequest ? 'NURSE_VISIT' : booking.serviceType,
          status: booking.status,
          scheduledAt: booking.scheduledAt,
          location: { lat: booking.startLocationLat, lng: booking.startLocationLng },
          // null means "each nurse was judged against her own radius".
          radiusOverrideKm,
          // Headline numbers for the admin table.
          reachedCount: reached.length,
          onlineReachedCount: reached.filter((n) => n.isOnline).length,
          totalNurses: evaluated.length,
          nursesWithoutLocation: evaluated.filter((n) => !n.hasLocation).length,
          assignedNurse: evaluated.find((n) => n.assigned) ?? null,
          // Who it reached, nearest first.
          reachedNurses: reached,
          // Everyone else, so admins can see who was out of range and why.
          otherNurses: evaluated.filter((n) => !n.inRange),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Staff types allowed to serve each service type.
   *
   * Assignment is otherwise unchecked, so a doctor could be put on a nursing
   * visit — they would then never see it, because the partner apps filter their
   * work queues by staff type.
   */
  private static readonly SERVICE_STAFF_TYPES: Record<string, StaffType[]> = {
    DOCTOR_VISIT: [StaffType.DOCTOR],
    NURSE_VISIT: [StaffType.NURSE],
    INJECTION: [StaffType.NURSE],
    PHYSIOTHERAPY: [StaffType.PHYSIOTHERAPIST],
    CARETAKER: [StaffType.CARETAKER],
    AMBULANCE: [StaffType.AMBULANCE_DRIVER],
    LAB_TEST: [StaffType.LAB_TECHNICIAN],
    MEDICINE_ORDER: [StaffType.DELIVERY_PARTNER, StaffType.PHARMACY_VENDOR],
    MEDICAL_EQUIPMENT: [StaffType.DELIVERY_PARTNER],
  };

  /** Rejects an assignment whose staff type cannot serve the booked service. */
  private static async assertStaffTypeMatches(
    staffId: string,
    serviceType: string
  ): Promise<void> {
    const allowed = AdminController.SERVICE_STAFF_TYPES[serviceType];
    if (!allowed) return; // Service types with no dedicated staff type.

    const staff = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      select: { staffType: true, user: { select: { name: true } } },
    });
    if (!staff) throw new NotFoundError('Staff member not found');
    await assertTakingNewWork({ staffProfileId: staffId });

    if (!allowed.includes(staff.staffType)) {
      throw new BadRequestError(
        `${staff.user?.name ?? 'That staff member'} is a ${staff.staffType} and cannot be ` +
          `assigned to a ${serviceType.replace(/_/g, ' ').toLowerCase()} booking. ` +
          `Expected: ${allowed.join(' or ')}.`
      );
    }
  }

  static async updateBooking(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status, isPaid, staffId, scheduledAt, reason, allowGenderMismatch } = req.body;

      // Rescheduling from admin was accepted by the route but never read here,
      // so a new date was silently dropped and the booking kept its old slot.
      let newScheduledAt: Date | undefined;
      if (scheduledAt !== undefined) {
        const parsed = new Date(scheduledAt);
        if (isNaN(parsed.getTime())) {
          throw new BadRequestError('Please provide a valid date and time.');
        }
        newScheduledAt = parsed;
      }

      let updatedBooking;
      // The visit time before this edit, for the booking's history.
      let previousScheduledAt: Date | null = null;

      // An instant home visit is assigned through its own dispatch, which keeps
      // its offers and state in step. The rest of this edit still applies.
      let serviceStaffId: string | undefined = staffId;
      if (staffId && await InstantVisitService.isInstant(id)) {
        await InstantVisitService.assign(req.user!.id, id, staffId);
        serviceStaffId = undefined;
      }

      // Try to find as ServiceBooking
      const existingServiceBooking = await prisma.serviceBooking.findUnique({ where: { id } });
      if (existingServiceBooking) {
        previousScheduledAt = existingServiceBooking.scheduledAt;
        const updateData: any = {};
        if (status !== undefined) updateData.status = status;
        if (isPaid !== undefined) updateData.isPaid = isPaid;
        if (newScheduledAt) updateData.scheduledAt = newScheduledAt;
        if (serviceStaffId !== undefined) {
          await AdminController.assertStaffTypeMatches(
            serviceStaffId,
            existingServiceBooking.serviceType
          );
          // The patient asked for a provider of a given gender. An admin is
          // told and must confirm (allowGenderMismatch) to assign anyone else —
          // e.g. after agreeing it with the patient by phone.
          if (existingServiceBooking.staffGenderPreference && allowGenderMismatch !== true) {
            const assignee = await prisma.staffProfile.findUnique({
              where: { id: serviceStaffId },
              select: { gender: true, user: { select: { name: true } } },
            });
            assertStaffMatchesPreference(
              existingServiceBooking.staffGenderPreference,
              assignee?.gender,
              'admin',
              assignee?.user?.name,
            );
          }
          updateData.staffId = serviceStaffId;
          // BookingStatus has no ASSIGNED member (PENDING | ACCEPTED |
          // ON_THE_WAY | ARRIVED | IN_PROGRESS | COMPLETED | CANCELLED), so
          // writing it made every admin assignment fail at the database.
          // A staffed booking is ACCEPTED.
          if (!status) updateData.status = BookingStatus.ACCEPTED;
        }
        updatedBooking = await prisma.serviceBooking.update({
          where: { id },
          data: updateData,
          include: {
            patient: { include: { user: { select: { name: true, phone: true } } } },
            staff: { include: { user: { select: { name: true, phone: true } } } },
          },
        });
      } else {
        // Try as NursingRequest
        const existingNursingRequest = await prisma.nursingRequest.findUnique({ where: { id } });
        if (existingNursingRequest) {
          previousScheduledAt = existingNursingRequest.scheduledAt;
          const updateData: any = {};
          if (status !== undefined) updateData.status = status;
          if (isPaid !== undefined) updateData.isPaid = isPaid;
          if (newScheduledAt) updateData.scheduledAt = newScheduledAt;
          if (staffId !== undefined) {
            // Nursing requests are always nursing work, whatever the caller says.
            await AdminController.assertStaffTypeMatches(staffId, 'NURSE_VISIT');
            updateData.nurseId = staffId;
            // This enum spells it NURSE_ASSIGNED, not ASSIGNED.
            if (!status) updateData.status = NursingRequestStatus.NURSE_ASSIGNED;
          }
          const nr = await prisma.nursingRequest.update({
            where: { id },
            data: updateData,
            include: {
              patient: { include: { user: { select: { name: true, phone: true } } } },
              nurse: { include: { user: { select: { name: true, phone: true } } } },
            },
          });
          // map to standard format
          updatedBooking = {
            ...nr,
            serviceType: 'NURSE_VISIT',
            staff: nr.nurse,
            staffId: nr.nurseId,
          };
        }
      }

      if (!updatedBooking) throw new NotFoundError('Booking not found');

      if (status !== undefined) {
        await syncBookingStatus(id, status);
      }

      // Keep the companion doctor/nursing rows on the new date too, otherwise
      // the two records disagree about when the visit is.
      if (newScheduledAt) {
        await syncBookingSchedule(id, newScheduledAt);
      }

      // Admin acts on behalf of neither side, so both the patient and the
      // assigned provider are told. Fire-and-forget — the booking is already
      // saved and must not be rolled back by a push failure.
      if (newScheduledAt) {
        void notifyBookingRescheduled({
          bookingId: id,
          actor: 'ADMIN',
          newScheduledAt,
          previousScheduledAt,
        });
      }
      if (status === 'CANCELLED') {
        void notifyBookingCancelled({ bookingId: id, actor: 'ADMIN', reason });
        // An admin cancelling is still a cancellation: whatever the patient
        // already paid goes back to them, same as if they had cancelled it.
        void BookingPaymentService.refundOnCancellation({
          bookingId: id,
          reason,
          actor: 'ADMIN',
        });
      }

      res.status(200).json({ status: 'success', data: { booking: updatedBooking } });
    } catch (error) {
      next(error);
    }
  }

  static async listUsers(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const users = await prisma.user.findMany({
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          status: true,
          createdAt: true,
          deviceTokens: {
            select: { id: true, token: true, deviceType: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
          },
          vendorProfile: {select:{id:true,companyName:true,businessType:true,approvalStatus:true,walletBalance:true}},
          // Saved addresses and care-plan history, for the VIP label and the
          // patient detail panel.
          patientProfile: {
            select: {
              id: true,
              profilePicUrl: true,
              addresses: {
                select: { id: true, label: true, street: true, city: true, state: true, zipCode: true, lat: true, lng: true, isDefault: true, createdAt: true },
                orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
              },
              careSubscriptions: {
                // Only plans that were actually bought: unpaid checkouts are not subscribers.
                where: { status: { in: ['ACTIVE', 'PAUSED', 'EXPIRED', 'CANCELLED'] } },
                select: { id: true, subscriptionNumber: true, status: true, startDate: true, endDate: true, paidAt: true, plan: { select: { name: true } } },
                orderBy: { createdAt: 'desc' },
              },
              subscriptions: { select: { id: true, planName: true, isActive: true, startDate: true, endDate: true }, orderBy: { createdAt: 'desc' } },
            },
          },
          staffProfile: {
            select: {
              id: true,
              staffType: true,
              verificationStatus: true,
              isOnline: true,
              walletBalance: true,
              profilePicUrl: true,
              bio: true,
              // Booking assignment matches it to a patient's provider gender preference.
              gender: true,
              // Read by the Set & Lock Radius panel in the staff detail view.
              serviceRadiusKm: true,
              radiusLockedByAdmin: true,
              radiusUpdatedAt: true,
              registrationData: true,
              doctorProfile: { 
                include: { 
                  speciality: true, 
                  symptoms: true,
                  _count: {
                    select: { doctorBookings: { where: { status: 'COMPLETED' } } }
                  }
                } 
              },
              documents: true,
              educations: true,
              _count: {
                select: { bookings: { where: { status: 'COMPLETED' } } }
              }
            }
          }
        },
        orderBy: { createdAt: 'desc' },
      });

      const now = Date.now();
      const formattedUsers = users.map(u => {
        // VIP: anyone who has ever held a paid care subscription. ACTIVE while a
        // plan is running now, INACTIVE when every plan has lapsed.
        const pp = u.patientProfile;
        if (pp) {
          const care = pp.careSubscriptions.filter(s => s.status !== 'CANCELLED' || s.paidAt || s.startDate);
          const legacy = pp.subscriptions;
          const running = care.find(s => s.status === 'ACTIVE' && (!s.endDate || s.endDate.getTime() > now))
            ?? legacy.find(s => s.isActive && s.endDate.getTime() > now);
          const latest = care[0] ?? legacy[0];
          const planName = (s: any): string | null => s?.plan?.name ?? s?.planName ?? null;
          (u as any).vip = running || latest ? {
            status: running ? 'ACTIVE' : 'INACTIVE',
            planName: planName(running ?? latest),
            endDate: (running ?? latest)?.endDate ?? null,
            count: care.length + legacy.length,
          } : null;
          (u as any).addresses = pp.addresses;
          (u as any).profilePicUrl = pp.profilePicUrl ?? null;
        }
        if (u.staffProfile) {
          let regData: any = {};
          if (u.staffProfile.registrationData) {
            try { regData = JSON.parse(u.staffProfile.registrationData); } catch (e) {}
          }
          if (u.staffProfile.documents && u.staffProfile.documents.length > 0) {
            regData.documents = u.staffProfile.documents;
          }
          if (u.staffProfile.educations && u.staffProfile.educations.length > 0) {
            regData.educations = u.staffProfile.educations;
          }
          u.staffProfile.registrationData = Object.keys(regData).length > 0 ? JSON.stringify(regData) : null;
          
          let completedJobs = u.staffProfile._count?.bookings || 0;
          if (u.staffProfile.staffType === 'DOCTOR' && u.staffProfile.doctorProfile) {
            completedJobs += u.staffProfile.doctorProfile._count?.doctorBookings || 0;
          }
          (u.staffProfile as any).completedJobs = completedJobs;
        }
        return u;
      });

      res.status(200).json({ status: 'success', data: { users: formattedUsers } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      
      // Explicitly delete StaffProfile and PatientProfile to avoid strict relation constraints if any
      const user = await prisma.user.findUnique({ where: { id }, include: { staffProfile: true, patientProfile: true, vendorProfile: true } });

      // Providers are never deleted: their bookings, earnings, reviews and
      // penalties are records the platform has to keep. Take them out of
      // service instead — deactivate, suspend or unpublish.
      if (user?.staffProfile || user?.vendorProfile) {
        res.status(403).json({
          status: 'error',
          message: 'Providers cannot be deleted. Deactivate, suspend or unpublish them instead.',
        });
        return;
      }
      if (user?.staffProfile) {
        await prisma.staffProfile.delete({ where: { id: user.staffProfile.id } });
      }
      if (user?.patientProfile) {
        await prisma.patientProfile.delete({ where: { id: user.patientProfile.id } });
      }
      
      await prisma.user.delete({ where: { id } });
      res.status(200).json({ status: 'success', message: 'User deleted successfully' });
    } catch (error) {
      console.error("Delete User Error:", error);
      res.status(500).json({ status: 'error', message: 'Failed to delete user due to database constraints.' });
    }
  }

  static async updateFcmToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { token } = req.body;
      
      if (!token) throw new BadRequestError('Token is required');

      await NotificationsService.registerDeviceToken(id, token, 'ADMIN_MANUAL');
      
      res.status(200).json({ status: 'success', message: 'FCM token updated successfully' });
    } catch (error) {
      next(error);
    }
  }

  static async setUserStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const status = (req.body?.status as string) || 'ACTIVE';

      const existingUser = await prisma.user.findUnique({
        where: { id },
        include: { staffProfile: true }
      });

      if (!existingUser) throw new BadRequestError('User not found');

      // A provider is taken out of service or put back through the provider
      // page's actions, which record the reason, tell the provider and take
      // them offline. Changing the raw status here would skip all of that.
      if (existingUser.staffProfile) {
        throw new BadRequestError(
          'Use Activate, Deactivate, Suspend or Unpublish on the provider page to change a provider\'s status.'
        );
      }

      const user = await prisma.user.update({
        where: { id },
        data: { status: status as any },
        select: { 
          id: true, name: true, phone: true, email: true, role: true, status: true, 
          staffProfile: {
            select: {
              staffType: true,
              verificationStatus: true,
              profilePicUrl: true,
              bio: true,
              isOnline: true,
              walletBalance: true,
              doctorProfile: { include: { speciality: true, symptoms: true } }
            }
          } 
        },
      });

      res.status(200).json({ status: 'success', data: { user } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteStaffDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { docId } = req.params;
      await prisma.staffDocument.delete({ where: { id: docId } });
      res.status(200).json({ status: 'success', message: 'Document deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  static async verifyStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { verificationStatus } = req.body;
      
      const user = await prisma.user.findUnique({
        where: { id },
        include: { staffProfile: true }
      });
      
      if (!user || !user.staffProfile) throw new BadRequestError('Staff not found');
      
      if (!['APPROVED', 'REJECTED'].includes(verificationStatus)) throw new BadRequestError('Choose APPROVED or REJECTED.');
      if (REQUEST_ROLES.includes(user.staffProfile.staffType)) {
        await reviewLatestProviderRequest(user.id, req.user!.id, verificationStatus, req.body.reviewNote ?? req.body.rejectionReason);
      } else {
      await prisma.staffProfile.update({
        where: { id: user.staffProfile.id },
        data: { verificationStatus }
      });

      await notifyProviderApproved({ userId: user.id,
        profileId: user.staffProfile.id, role: user.staffProfile.staffType },
        user.staffProfile.verificationStatus, verificationStatus);
      
      }
      const updatedUser = await prisma.user.findUnique({
         where: { id },
         select: { 
          id: true, name: true, phone: true, email: true, role: true, status: true, 
          staffProfile: {
            select: {
              staffType: true,
              verificationStatus: true,
              profilePicUrl: true,
              bio: true,
              isOnline: true,
              walletBalance: true,
              doctorProfile: { include: { speciality: true, symptoms: true } }
            }
          } 
        },
      });

      res.status(200).json({ status: 'success', data: { user: updatedUser } });
    } catch (error) {
      next(error);
    }
  }

  static async verifyVendor(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { verificationStatus } = req.body;
      if (!['APPROVED', 'REJECTED', 'PENDING'].includes(verificationStatus)) {
        throw new BadRequestError('A valid verificationStatus is required');
      }
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId: req.params.id } });
      if (!vendor) throw new BadRequestError('Vendor not found');
      const updated = await prisma.vendorProfile.update({
        where: { id: vendor.id }, data: { approvalStatus: verificationStatus },
      });
      await notifyProviderApproved({ userId: vendor.userId, profileId: vendor.id,
        role: vendor.businessType || 'VENDOR' }, vendor.approvalStatus, verificationStatus);
      res.status(200).json({ status: 'success', data: { vendor: updated } });
    } catch (error) { next(error); }
  }

  static async updateDoctorMetadata(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { specialityId, symptomIds } = req.body;
      
      const user = await prisma.user.findUnique({
        where: { id },
        include: { staffProfile: { include: { doctorProfile: true } } }
      });
      
      if (!user || !user.staffProfile || !user.staffProfile.doctorProfile) {
        throw new BadRequestError('Doctor not found');
      }
      
      await prisma.doctorProfile.update({
        where: { id: user.staffProfile.doctorProfile.id },
        data: {
          specialityId: specialityId || null,
          symptoms: {
            set: symptomIds && symptomIds.length > 0 ? symptomIds.map((symId: string) => ({ id: symId })) : []
          }
        }
      });
      
      res.status(200).json({ status: 'success', message: 'Metadata updated successfully' });
    } catch (error) {
      next(error);
    }
  }

  static async addStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { 
        name, phone, email, type, specialityId, symptomIds,
        consultationFee, platformCommission, homeConsultationFee, videoConsultationFee, homePlatformCommission, videoPlatformCommission, experienceYears, languages, bio, profilePicUrl, medicalCouncilRegNo, password,
        isOnline, verificationStatus, qualifications, documents
      } = req.body;

      let passwordHash: string | null = null;
      if (password) {
        passwordHash = await bcrypt.hash(password, 10);
      }

      if (type === 'DOCTOR') {
        for (const amount of [homeConsultationFee, videoConsultationFee, homePlatformCommission, videoPlatformCommission]) {
          if (amount !== undefined && amount !== null && (!Number.isInteger(Number(amount)) || Number(amount) < 0 || Number(amount) > 1000000)) {
            throw new BadRequestError('Doctor fees and commissions must be whole amounts from 0 to 1000000.');
          }
        }
        if (specialityId) {
          const exists = await prisma.speciality.findUnique({ where: { id: specialityId } });
          if (!exists) throw new BadRequestError('Provided speciality does not exist');
        }
        
        if (symptomIds && Array.isArray(symptomIds) && symptomIds.length > 0) {
          const validSymptoms = await prisma.symptom.findMany({ where: { id: { in: symptomIds } } });
          if (validSymptoms.length !== symptomIds.length) {
            throw new BadRequestError('One or more provided symptoms do not exist');
          }
        }
      }

      const updatedUser = await prisma.$transaction(async tx => {
      const user = await tx.user.create({
        data: {
          name,
          phone,
          email: email || undefined,
          passwordHash,
          role: 'STAFF',
          status: 'ACTIVE',
          staffProfile: {
            create: {
              staffType: type as StaffType,
              verificationStatus: verificationStatus || 'APPROVED',
              isOnline: isOnline === true,
              bio: bio || undefined,
              profilePicUrl: profilePicUrl || undefined,
              documents: documents?.length ? {
                create: documents.map((doc: any) => ({
                  documentType: doc.documentType,
                  fileUrl: doc.fileUrl,
                }))
              } : undefined,
            }
          }
        },
        include: { staffProfile: true }
      });

      if (type === 'DOCTOR' && user.staffProfile) {
        await tx.doctorProfile.create({
          data: {
            staffProfileId: user.staffProfile.id,
            specialityId: specialityId || undefined,
            symptoms: symptomIds?.length ? { connect: symptomIds.map((id: string) => ({ id })) } : undefined,
            consultationFee: consultationFee != null ? Number(consultationFee) : undefined,
            homeConsultationFee: homeConsultationFee != null ? Number(homeConsultationFee) : consultationFee != null ? Number(consultationFee) : undefined,
            videoConsultationFee: videoConsultationFee != null ? Number(videoConsultationFee) : consultationFee != null ? Number(consultationFee) : undefined,
            homePlatformCommission: homePlatformCommission != null ? Number(homePlatformCommission) : undefined,
            videoPlatformCommission: videoPlatformCommission != null ? Number(videoPlatformCommission) : undefined,
            // Docnity's share, added on top of the doctor's fee. The patient pays
            // both; the doctor's wallet receives only the fee.
            platformCommission:
              platformCommission !== undefined && Number(platformCommission) >= 0
                ? Math.round(Number(platformCommission))
                : undefined,
            experienceYears: experienceYears ? Number(experienceYears) : undefined,
            languages: languages || undefined,
            qualifications: qualifications || undefined,
            medicalCouncilRegNo: medicalCouncilRegNo || undefined,
          }
        });
      }

      return await tx.user.findUnique({
        where: { id: user.id },
        include: { staffProfile: { include: { doctorProfile: { include: { speciality: true, symptoms: true } } } } }
      });

      });

      res.status(201).json({ status: 'success', data: { user: updatedUser } });
    } catch (error: any) {
      if (error.code === 'P2002') {
        const field = error.meta?.target?.[0] || 'field';
        return next(new BadRequestError(`A user with this ${field} already exists.`));
      }
      next(error);
    }
  }

  static async getMetadata(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const [specialities, symptoms] = await Promise.all([
        prisma.speciality.findMany({ orderBy: { name: 'asc' } }),
        prisma.symptom.findMany({ orderBy: { name: 'asc' } })
      ]);
      res.status(200).json({ status: 'success', data: { specialities, symptoms } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Content blocks for the speciality landing page in the app.
   *
   * Every field is optional. `undefined` means "leave as is" on update, which
   * is what lets a partial save from the admin form work; an explicit null
   * clears the block and returns the app to its built-in copy.
   */
  private static specialityContentFields(body: any) {
    const pick = (v: any) => (v === undefined ? undefined : v);
    return {
      heroImageUrl: pick(body.heroImageUrl),
      aboutText: pick(body.aboutText),
      tagline: pick(body.tagline),
      quickActions: pick(body.quickActions),
      treatments: pick(body.treatments),
      benefits: pick(body.benefits),
      whatsIncluded: pick(body.whatsIncluded),
      notIncluded: pick(body.notIncluded),
      whyChooseUs: pick(body.whyChooseUs),
      howItWorks: pick(body.howItWorks),
      faqs: pick(body.faqs),
      testimonials: pick(body.testimonials),
      recommendedServices: pick(body.recommendedServices),
      isActive: pick(body.isActive),
    };
  }
  static async createSpeciality(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { name, description, iconUrl } = req.body;
      const speciality = await prisma.speciality.create({
        data: {
          name,
          description,
          iconUrl,
          ...AdminController.specialityContentFields(req.body),
        },
      });
      res.status(201).json({ status: 'success', data: { speciality } });
    } catch (error: any) {
      if (error.code === 'P2002') {
        return next(new BadRequestError(`A speciality with the name '${req.body.name}' already exists.`));
      }
      next(error);
    }
  }

  static async createSymptom(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { name, description, iconUrl } = req.body;
      const symptom = await prisma.symptom.create({ data: { name, description, iconUrl } });
      res.status(201).json({ status: 'success', data: { symptom } });
    } catch (error: any) {
      if (error.code === 'P2002') {
        return next(new BadRequestError(`A symptom with the name '${req.body.name}' already exists.`));
      }
      next(error);
    }
  }

  static async updateSpeciality(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { name, description, iconUrl } = req.body;
      const speciality = await prisma.speciality.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(iconUrl !== undefined ? { iconUrl } : {}),
          ...AdminController.specialityContentFields(req.body),
        }
      });
      res.status(200).json({ status: 'success', data: { speciality } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteSpeciality(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      await prisma.speciality.delete({ where: { id } });
      res.status(200).json({ status: 'success', message: 'Speciality deleted' });
    } catch (error) {
      next(error);
    }
  }

  static async updateSymptom(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { name, description, iconUrl } = req.body;
      const symptom = await prisma.symptom.update({
        where: { id },
        data: { name, description, iconUrl }
      });
      res.status(200).json({ status: 'success', data: { symptom } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteSymptom(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      await prisma.symptom.delete({ where: { id } });
      res.status(200).json({ status: 'success', message: 'Symptom deleted' });
    } catch (error) {
      next(error);
    }
  }

  static async updateUpiQr(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { qrUrl } = req.body;
      if (!qrUrl) throw new BadRequestError('qrUrl is required');
      
      const config = await prisma.appConfig.upsert({
        where: { key: 'UPI_QR_URL' },
        update: { value: qrUrl },
        create: { key: 'UPI_QR_URL', value: qrUrl }
      });
      
      res.status(200).json({ status: 'success', data: { qrUrl: config.value } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Replaces a service's long-stay discount rules with the ones given.
   *
   * Rules live on the service rather than in one global list, so they are saved
   * with it. Written as a whole list: a threshold the admin removed in the form
   * disappears here too. Bad rows are refused rather than dropped silently —
   * a discount that quietly did not save would be found out at the till.
   */
  private static async setDurationDiscounts(nursingServiceId: string, rows: any[]): Promise<void> {
    const clean = (Array.isArray(rows) ? rows : []).map((row: any) => {
      const days = Number(row?.minDays);
      const value = Number(row?.amount);
      if (!Number.isInteger(days) || days < 1) {
        throw new BadRequestError('Each long-stay discount needs a whole number of days, 1 or more.');
      }
      if (!Number.isFinite(value) || value <= 0) {
        throw new BadRequestError('Each long-stay discount needs an amount greater than zero.');
      }
      return {
        minDays: days,
        amount: value,
        label: typeof row?.label === 'string' && row.label.trim() ? row.label.trim() : null,
        isActive: row?.isActive ?? true,
      };
    });

    // The same threshold twice would mean one rule could never apply.
    const seen = new Set<number>();
    for (const row of clean) {
      if (seen.has(row.minDays)) {
        throw new BadRequestError(`There are two long-stay discounts for ${row.minDays} days. Keep one.`);
      }
      seen.add(row.minDays);
    }

    await prisma.serviceDurationDiscount.deleteMany({ where: { nursingServiceId } });
    if (clean.length > 0) {
      await prisma.serviceDurationDiscount.createMany({
        data: clean.map((row) => ({ ...row, nursingServiceId })),
      });
    }
  }

  /**
   * Every home-care service as stored, for the admin list.
   *
   * The public list hides switched-off services and packages, so the admin
   * could neither see nor switch a paused service back on.
   */
  static async listNursingServicesAdmin(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const services = await prisma.nursingService.findMany({
        include: { carePlans: true, serviceLocations: true },
        orderBy: [{ createdAt: 'desc' }],
      });
      // The app's order: a set position first, 0 ("unset") last.
      const position = (n: number) => (n > 0 ? n : Number.MAX_SAFE_INTEGER);
      services.sort((a, b) => position(a.displayOrder) - position(b.displayOrder));
      res.set('Cache-Control', 'no-store').status(200).json({ status: 'success', data: { services } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * One service exactly as stored, for the admin editor.
   *
   * The public detail answers 404 for a switched-off service, leaves out
   * switched-off packages and overlays area prices. An editor filled from it
   * then saved those packages away, since saving rewrites the package list.
   */
  static async getNursingServiceAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const service = await prisma.nursingService.findUnique({
        where: { id: req.params.id },
        include: {
          carePlans: { orderBy: { createdAt: 'asc' } },
          durationDiscounts: { orderBy: { minDays: 'desc' } },
        },
      });
      if (!service) {
        res.status(404).json({ status: 'error', message: 'Nursing service not found' });
        return;
      }
      res.set('Cache-Control', 'no-store').status(200).json({ status: 'success', data: { service } });
    } catch (error) {
      next(error);
    }
  }

  static async createNursingService(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { name, type, description, basePrice, perDayPrice, strikeBasePrice, strikePerDayPrice, displayOrder, iconUrl, images, isActive, aboutText, bulletPoints, badges, whoIsItFor, serviceDetails, faqs, trustAndGuidelines, benefits, whatsIncluded, notIncluded, recommendedServices, medicalKit, carePlans, serviceLocations, durationDiscounts, workingDays, timeSlots, slotMinutes, minNoticeMinutes, freeCancelHours, rescheduleAllowed, refundPolicy } = req.body;
      const schedule = readSchedule({ workingDays, timeSlots, slotMinutes, minNoticeMinutes, freeCancelHours, rescheduleAllowed, refundPolicy });
      const service = await prisma.nursingService.create({
        data: { 
          name, type, description, basePrice, perDayPrice, strikeBasePrice, strikePerDayPrice, displayOrder, isActive, aboutText, bulletPoints, badges, whoIsItFor, serviceDetails, faqs, trustAndGuidelines, benefits, whatsIncluded, notIncluded, recommendedServices, medicalKit,
          ...readServiceImages(images, iconUrl),
          ...readServicePresentation(req.body),
          ...readRecurringConfig(req.body),
          ...schedule,
          carePlans: carePlans && carePlans.length > 0 ? {
            create: carePlans.map((cp: any) => ({
              name: cp.name,
              description: cp.description,
              ...readPlanShape(cp),
              price: cp.price,
              strikePrice: cp.strikePrice,
              ...readPackagePricing(cp),
              isActive: cp.isActive ?? true
            }))
          } : undefined
        }
      });
      
      if (serviceLocations && Array.isArray(serviceLocations)) {
        await LocationsService.setServiceLocations(service.id, serviceLocations);
      }
      if (carePlans && Array.isArray(carePlans)) {
        await LocationsService.setCarePlanLocationPrices(service.id, carePlans);
      }
      if (durationDiscounts !== undefined) {
        await AdminController.setDurationDiscounts(service.id, durationDiscounts);
      }

      const saved = await prisma.nursingService.findUnique({
        where: { id: service.id },
        include: { carePlans: true, durationDiscounts: { orderBy: { minDays: 'desc' } } },
      });

      res.status(201).json({ status: 'success', data: { service: saved ?? service } });
    } catch (error) {
      next(error);
    }
  }

  static async updateNursingService(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { name, type, description, basePrice, perDayPrice, strikeBasePrice, strikePerDayPrice, displayOrder, iconUrl, images, isActive, aboutText, bulletPoints, badges, whoIsItFor, serviceDetails, faqs, trustAndGuidelines, benefits, whatsIncluded, notIncluded, recommendedServices, medicalKit, carePlans, serviceLocations, durationDiscounts, workingDays, timeSlots, slotMinutes, minNoticeMinutes, freeCancelHours, rescheduleAllowed, refundPolicy } = req.body;

      const updateData: any = { ...readSchedule({ workingDays, timeSlots, slotMinutes, minNoticeMinutes, freeCancelHours, rescheduleAllowed, refundPolicy }) };
      if (name !== undefined) updateData.name = name;
      if (type !== undefined) updateData.type = type;
      if (description !== undefined) updateData.description = description;
      if (basePrice !== undefined) updateData.basePrice = basePrice;
      if (perDayPrice !== undefined) updateData.perDayPrice = perDayPrice;
      // Nullable on purpose: clearing the field removes the strike-through.
      if (strikeBasePrice !== undefined) updateData.strikeBasePrice = strikeBasePrice;
      if (strikePerDayPrice !== undefined) updateData.strikePerDayPrice = strikePerDayPrice;
      if (displayOrder !== undefined) updateData.displayOrder = Number(displayOrder) || 0;
      Object.assign(updateData, readServiceImages(images, iconUrl), readServicePresentation(req.body), readRecurringConfig(req.body));
      if (isActive !== undefined) updateData.isActive = isActive;
      if (aboutText !== undefined) updateData.aboutText = aboutText;
      if (bulletPoints !== undefined) updateData.bulletPoints = bulletPoints;
      if (badges !== undefined) updateData.badges = badges;
      if (whoIsItFor !== undefined) updateData.whoIsItFor = whoIsItFor;
      if (serviceDetails !== undefined) updateData.serviceDetails = serviceDetails;
      if (faqs !== undefined) updateData.faqs = faqs;
      if (trustAndGuidelines !== undefined) updateData.trustAndGuidelines = trustAndGuidelines;
      if (benefits !== undefined) updateData.benefits = benefits;
      if (whatsIncluded !== undefined) updateData.whatsIncluded = whatsIncluded;
      if (notIncluded !== undefined) updateData.notIncluded = notIncluded;
      if (recommendedServices !== undefined) updateData.recommendedServices = recommendedServices;
      if (medicalKit !== undefined) updateData.medicalKit = medicalKit;

      // Each package's area prices before the packages are recreated, for any
      // package the form sends without them (an editor that could not read the
      // areas): those keep what they had instead of losing it.
      const previousPlanPrices = Array.isArray(carePlans)
        ? await prisma.carePlanLocationPrice.findMany({
          where: { carePlan: { nursingServiceId: id } },
          select: { locationId: true, price: true, strikePrice: true, ratePerShift: true, shiftRates: true, carePlan: { select: { name: true } } },
        })
        : [];

      if (carePlans !== undefined) {
        // Delete existing and recreate for simplicity
        await prisma.carePlan.deleteMany({ where: { nursingServiceId: id } });
        if (carePlans.length > 0) {
          updateData.carePlans = {
            create: carePlans.map((cp: any) => ({
              name: cp.name,
              description: cp.description,
              ...readPlanShape(cp),
              price: cp.price,
              strikePrice: cp.strikePrice,
              ...readPackagePricing(cp),
              isActive: cp.isActive ?? true
            }))
          };
        }
      }

      const service = await prisma.nursingService.update({
        where: { id },
        data: updateData,
        include: { carePlans: true, durationDiscounts: { orderBy: { minDays: 'desc' } } }
      });
      
      if (serviceLocations !== undefined && Array.isArray(serviceLocations)) {
        await LocationsService.setServiceLocations(service.id, serviceLocations);
      }
      // The packages were recreated above, which cascades away their per-area
      // prices. Without writing them again every edit lost them.
      if (Array.isArray(carePlans)) {
        const keyOf = (name: unknown) => String(name ?? '').trim().toLowerCase();
        await LocationsService.setCarePlanLocationPrices(service.id, carePlans.map((cp: any) => (
          cp?.locationPrices !== undefined ? cp : {
            ...cp,
            locationPrices: previousPlanPrices
              .filter((row) => keyOf(row.carePlan.name) === keyOf(cp?.name))
              .map((row) => ({
                locationId: row.locationId,
                price: Number(row.price),
                strikePrice: row.strikePrice === null ? null : Number(row.strikePrice),
                ratePerShift: row.ratePerShift === null ? null : Number(row.ratePerShift),
                shiftRates: (row.shiftRates ?? null) as Record<string, unknown> | null,
              })),
          }
        )));
      }
      if (durationDiscounts !== undefined) {
        await AdminController.setDurationDiscounts(service.id, durationDiscounts);
      }

      // Re-read: the rules and area prices are written after the update above,
      // so the row it returned does not carry them yet — and the form fills
      // itself from this response.
      const saved = await prisma.nursingService.findUnique({
        where: { id: service.id },
        include: { carePlans: true, durationDiscounts: { orderBy: { minDays: 'desc' } } },
      });

      res.status(200).json({ status: 'success', data: { service: saved ?? service } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteNursingService(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      await prisma.nursingService.delete({ where: { id } });
      res.status(200).json({ status: 'success', message: 'Nursing service deleted' });
    } catch (error) {
      next(error);
    }
  }
  static async getWalletStats(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const serviceBookings = await prisma.serviceBooking.aggregate({
        _sum: { amount: true },
        where: { paymentStatus: 'PAID' }
      });
      const doctorBookings = await prisma.doctorBooking.aggregate({
        _sum: { amount: true },
        where: { paymentStatus: 'PAID' }
      });
      const nursingRequests = await prisma.nursingRequest.aggregate({
        _sum: { estimatedPrice: true },
        where: { paymentStatus: 'PAID' }
      });
      
      const totalRevenue = (Number(serviceBookings._sum.amount || 0)) + 
                           (Number(doctorBookings._sum.amount || 0)) + 
                           (Number(nursingRequests._sum.estimatedPrice || 0));

      const pendingPayoutsAgg = await prisma.walletTransaction.aggregate({
        _sum: { amount: true },
        where: { type: 'WITHDRAWAL', status: 'PENDING' }
      });

      const completedPayoutsAgg = await prisma.walletTransaction.aggregate({
        _sum: { amount: true },
        where: { type: 'WITHDRAWAL', status: 'COMPLETED' }
      });

      res.status(200).json({
        status: 'success',
        data: {
          totalRevenue,
          pendingPayouts: Number(pendingPayoutsAgg._sum.amount || 0),
          completedPayouts: Number(completedPayoutsAgg._sum.amount || 0)
        }
      });
    } catch (error) {
      next(error);
    }
  }

  // --- Locations ---
  static async listLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const locations = await LocationsService.list({ includeInactive: true });
      res.status(200).json({ status: 'success', data: { locations } });
    } catch (error) {
      next(error);
    }
  }

  static async createLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const location = await LocationsService.create(req.body);
      res.status(201).json({ status: 'success', data: { location } });
    } catch (error) {
      next(error);
    }
  }

  static async updateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const location = await LocationsService.update(req.params.id, req.body);
      res.status(200).json({ status: 'success', data: { location } });
    } catch (error) {
      next(error);
    }
  }

  static async deleteLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await LocationsService.remove(req.params.id);
      res.status(200).json({ status: 'success', data: result });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Services published in one location, plus the full catalogue so the admin UI
   * can render a checklist.
   *
   * Without a way to create these links, every nursing service was published
   * nowhere — and the serviceability gate then rejected every booking with
   * "we do not serve this address", regardless of coordinates or radius.
   */
  static async getLocationServices(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { location, links } = await LocationsService.getLocationServices(req.params.id);
      const allServices = await prisma.nursingService.findMany({
        where: { isActive: true },
        select: { id: true, name: true, type: true },
        orderBy: { name: 'asc' },
      });
      res.status(200).json({
        status: 'success',
        data: {
          location,
          linkedServiceIds: links.map((l: any) => l.nursingServiceId),
          services: allServices,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Replaces the set of services offered in one location.
   *
   * `setServiceLocations` is keyed by service, so applying a location-side
   * change means rewriting each affected service's location set — add this
   * location to the ones now ticked, remove it from the ones unticked.
   */
  static async setLocationServices(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const locationId = req.params.id;
      const raw = req.body?.serviceIds;
      if (!Array.isArray(raw)) {
        throw new BadRequestError('serviceIds must be an array of nursing service ids');
      }
      const selected = new Set(raw.map(String));

      await LocationsService.getById(locationId); // 404s on an unknown location

      const existing = await prisma.serviceLocation.findMany({
        where: { locationId },
        select: { nursingServiceId: true },
      });
      const currentlyLinked = new Set(existing.map((e) => e.nursingServiceId));

      const toAdd = [...selected].filter((id) => !currentlyLinked.has(id));
      const toRemove = [...currentlyLinked].filter((id) => !selected.has(id));

      if (toAdd.length > 0) {
        await prisma.serviceLocation.createMany({
          data: toAdd.map((nursingServiceId) => ({ nursingServiceId, locationId })),
          skipDuplicates: true,
        });
      }
      if (toRemove.length > 0) {
        await prisma.serviceLocation.deleteMany({
          where: { locationId, nursingServiceId: { in: toRemove } },
        });
      }

      await ServiceabilityService.invalidateCache();

      res.status(200).json({
        status: 'success',
        data: { locationId, linkedServiceIds: [...selected], added: toAdd.length, removed: toRemove.length },
      });
    } catch (error) {
      next(error);
    }
  }

  static async listWalletTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { type, status } = req.query;
      const where: any = {};
      if (type) where.type = type as any;
      if (status) where.status = status as any;

      const transactions = await prisma.walletTransaction.findMany({
        where,
        include: {
          staffProfile: {
            select: {
              id: true,
              bankDetails: true,
              user: { select: { name: true, phone: true, email: true } }
            }
          },
          vendorProfile: {
            select: {
              id: true,
              bankDetails: true,
              businessType: true,
              user: { select: { name: true, phone: true, email: true } }
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      });
      res.status(200).json({ status: 'success', data: { transactions } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delegates to WalletService so staff and vendor payouts settle through one
   * code path. This used to re-implement the refund inline and could only ever
   * handle staff wallets.
   */
  static async processPayout(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status } = req.body;

      if (status !== TransactionStatus.COMPLETED && status !== TransactionStatus.FAILED) {
        throw new BadRequestError('status must be COMPLETED or FAILED');
      }

      const transaction = await WalletService.settleTransaction(req.user!.id, id, status);
      res.status(200).json({ status: 'success', data: { transaction } });
    } catch (error) {
      next(error);
    }
  }
}

export default AdminController;

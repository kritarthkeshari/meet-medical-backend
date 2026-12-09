import { assertRegistrationDraftVersion } from '../../providers/provider-registration-draft.service';
import { missingProviderProfileFields } from '../../providers/provider-profile-policy';
import { lockProvider, recordProviderRequest, flushProviderRequestAlerts } from '../../providers/provider-requests.service';
import prisma from '../../../utils/prisma';
import { ProviderCollectionService } from '../../payments/provider-collection.service';
import { professionalCredentials } from '../../providers/professional-credentials';
import { PhoneOtpService } from '../../auth/phone-otp.service';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  BookingStatus,
  NursingRequestStatus,
  PaymentMethod,
  Prisma,
  Role,
  ServiceType,
  StaffType,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import config from '../../../config';
import logger from '../../../utils/logger';
import { calculateHaversineDistance } from '../../../utils/pricing';
import { markStaffOnline, markStaffOffline, cacheStaffLocation } from '../../tracking/tracking.service';
import { PushNotificationService } from '../../../utils/push-notification';
import { AppError, BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from '../../../utils/errors';
import { releaseBooking } from '../../../utils/booking-sync.util';
import { resolveEffectiveRadiusKm } from '../../radius/radius.util';
import { assertTakingNewWork, signInRefusal } from '../../providers/provider-status';
import { assertProviderMayChangeBooking, hidePatientLocationIfCompleted } from '../../../utils/provider-booking-rules';
import { WalletService } from '../../wallet/wallet.service';
import { PlatformFees } from '../../system/platform-fees.service';
import SettingsService, { commissionRoleForService } from '../../settings/settings.service';
import { assertAttendanceComplete, assertCompletionOtpVerified } from '../../../utils/attendance.util';
import { notifyBookingCancelled, notifyBookingRescheduled } from '../../../utils/booking-lifecycle-notify';
import { assertStaffMatchesPreference, bookingsVisibleToGenderWhere } from '../../../utils/staff-gender';

/** Platform keeps 20%, matching the ServiceBooking payout split. */

/** Fallback only; the real value is StaffProfile.serviceRadiusKm. */
const DEFAULT_RADIUS_KM = 15;

/**
 * Nursing work reaches the system through two independent tables:
 *  - NursingRequest  — the dedicated nursing module (/nursing/requests)
 *  - ServiceBooking  — the generic booking flow (POST /bookings + serviceType),
 *                      which is what the live patient app actually uses.
 * The nurse portal has to surface both or real bookings never appear.
 */
const NURSING_SERVICE_TYPES: ServiceType[] = [ServiceType.NURSE_VISIT, ServiceType.INJECTION];

export type RequestSource = 'NURSING_REQUEST' | 'SERVICE_BOOKING';

/** ServiceBooking has no address column — the app packs JSON into `notes`. */
function parseBookingNotes(notes?: string | null): Record<string, any> {
  if (!notes) return {};
  const trimmed = notes.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      delete parsed.__docnity__;
      return parsed;
    } catch {
      /* fall through */
    }
  }
  return { concern: trimmed };
}

function serviceTypeLabel(t: ServiceType): string {
  return t
    .split('_')
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join(' ');
}

function signToken(payload: { userId: string; role: Role; staffId: string }) {
  return jwt.sign(payload, config.JWT_SECRET, { expiresIn: config.JWT_EXPIRES_IN as any });
}

export class PartnerNurseService {
  /**
   * Ensure the staff profile exists and belongs to a NURSE. Returns the profile.
   */
  private static async getNurseProfile(staffId: string, credentials = false) {
    const profile = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      include: { user: { select: { id: true, name: true, phone: true, email: true, status: true } },
        ...(credentials ? { educations: true, documents: true, doctorProfile: { select: { experienceYears: true } } } : {}) },
    });
    const allowedTypes: StaffType[] = [StaffType.NURSE, StaffType.PHYSIOTHERAPIST, StaffType.CARETAKER];
    if (!profile || !allowedTypes.includes(profile.staffType)) {
      throw new AppError('Provider profile not found or invalid type', 404);
    }
    return profile;
  }

  private static getAllowedServiceTypes(staffType: StaffType): ServiceType[] {
    if (staffType === StaffType.PHYSIOTHERAPIST) return [ServiceType.PHYSIOTHERAPY];
    if (staffType === StaffType.CARETAKER) return [ServiceType.CARETAKER];
    return [ServiceType.NURSE_VISIT, ServiceType.INJECTION];
  }

  /**
   * Register a new nurse (User + StaffProfile). Mirrors the doctor partner flow
   * but is approved immediately so the nurse can go online and receive requests.
   */
  static async registerNurse(data: { fullName: string; phone: string; email: string; password: string; registrationToken?: string }) {
    const identity = await PhoneOtpService.registrationIdentity(data.phone, data.email, data.registrationToken, 'NURSE');
    data = { ...data, ...identity };
    const existingUser = await prisma.user.findFirst({
      where: { OR: [{ phone: data.phone }, { email: data.email }] },
    });
    if (existingUser) {
      throw new ConflictError('A user with this phone or email already exists');
    }

    const passwordHash = await bcrypt.hash(data.password, 10);

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const randomStr = Math.floor(100000 + Math.random() * 900000).toString();
    const registrationReferenceNo = `NUR-${dateStr}-${randomStr}`;

    const user = await prisma.user.create({
      data: {
        name: data.fullName,
        phone: data.phone,
        email: data.email,
        passwordHash,
        role: Role.STAFF,
        status: UserStatus.PENDING,
        staffProfile: {
          create: {
            staffType: StaffType.NURSE,
            verificationStatus: VerificationStatus.PENDING,
            registrationReferenceNo,
          },
        },
      },
      include: { staffProfile: true },
    });

    logger.info(`Nurse registered: ${user.id} (staffProfile ${user.staffProfile!.id})`);

    const token = signToken({ userId: user.id, role: user.role, staffId: user.staffProfile!.id });
    const { passwordHash: _ph, ...userWithoutPassword } = user;
    return { token, user: userWithoutPassword, registrationReferenceNo };
  }

  static async loginNurse(data: { email: string; password: string }) {
    const user = await prisma.user.findUnique({
      where: { email: data.email },
      include: { staffProfile: true },
    });

    if (!user || user.role !== Role.STAFF || !user.staffProfile || user.staffProfile.staffType !== StaffType.NURSE) {
      throw new UnauthorizedError('Invalid credentials');
    }
    if (!user.passwordHash) {
      throw new UnauthorizedError('Invalid credentials');
    }
    const isMatch = await bcrypt.compare(data.password, user.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedError('Invalid credentials');
    }
    const refusal = await signInRefusal(user);
    if (refusal) {
      throw new UnauthorizedError(refusal);
    }

    const token = signToken({ userId: user.id, role: user.role, staffId: user.staffProfile.id });
    const { passwordHash: _ph, ...userWithoutPassword } = user;
    return { token, user: userWithoutPassword };
  }

  static async getProfile(staffId: string) {
    const profile = await this.getNurseProfile(staffId, true);
    let registration: any = {};
    try { registration = JSON.parse(profile.registrationData ?? '{}') ?? {}; } catch {}
    return {
      ...professionalCredentials(profile),
      documents: 'documents' in profile ? profile.documents : [],
      nursingCouncilRegNo: registration.nursingCouncilRegNo ?? null,
      registrationReferenceNo: profile.registrationReferenceNo,
      userId: profile.userId,
      addressLabel: profile.addressLabel,
      serviceRadiusKm: profile.serviceRadiusKm,
      isPublished: profile.isPublished,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
      languages: Array.isArray(registration.languages) ? registration.languages.filter((value: unknown) => typeof value === 'string') : [],
      addressText: profile.addressText, gender: profile.gender, dob: profile.dob,
      id: profile.id,
      name: profile.user?.name,
      phone: profile.user?.phone,
      email: profile.user?.email,
      staffType: profile.staffType,
      verificationStatus: profile.verificationStatus,
      allowResubmit: profile.allowResubmit, rejectionReason: profile.rejectionReason, rejectionDate: profile.rejectionDate,
      accountStatus: profile.user?.status,
      isOnline: profile.isOnline,
      rating: profile.rating,
      latitude: profile.latitude,
      longitude: profile.longitude,
      bio: profile.bio,
      profilePicUrl: profile.profilePicUrl,
    };
  }

  static async getToggleStatus(staffId: string) {
    const profile = await this.getNurseProfile(staffId);
    return {
      isOnline: profile.isOnline,
      latitude: profile.latitude,
      longitude: profile.longitude,
    };
  }

  /**
   * Toggle the nurse's online availability and update their current location.
   * Location is persisted on the profile (used for proximity queries) and cached
   * in Redis for real-time tracking, mirroring the doctor partner flow.
   */
  static async toggleStatus(staffId: string, data: { isOnline?: boolean; latitude?: number; longitude?: number }) {
    const profile = await this.getNurseProfile(staffId);
    if (data.isOnline === true) await assertTakingNewWork({ staffProfileId: staffId });

    const updated = await prisma.staffProfile.update({
      where: { id: staffId },
      data: {
        isOnline: data.isOnline !== undefined ? data.isOnline : undefined,
        latitude: data.latitude !== undefined ? data.latitude : undefined,
        longitude: data.longitude !== undefined ? data.longitude : undefined,
      },
    });

    // Redis presence/geo is a cache, not the source of truth — the flag is
    // already committed above. These helpers log and return false on failure
    // rather than throwing, so a Redis outage can never turn a healthy toggle
    // into "Status Update Failed" for the nurse.
    let presenceSynced = true;
    if (data.isOnline === true) {
      presenceSynced = await markStaffOnline(profile.userId);
      if (presenceSynced && data.latitude !== undefined && data.longitude !== undefined) {
        presenceSynced = await cacheStaffLocation(profile.userId, {
          lat: data.latitude,
          lng: data.longitude,
          heading: 0,
          speed: 0,
          accuracy: 0,
          timestamp: Date.now(),
        });
      }
    } else if (data.isOnline === false) {
      presenceSynced = await markStaffOffline(profile.userId);
    }

    return {
      isOnline: updated.isOnline,
      latitude: updated.latitude,
      longitude: updated.longitude,
      // false => saved, but proximity dispatch is degraded until Redis recovers
      presenceSynced,
    };
  }

  /**
   * Register (or re-point) an FCM device token for push notifications.
   *
   * The token column is unique, so the same physical device logging in as a
   * different nurse must transfer ownership rather than fail — otherwise pushes
   * would keep going to whoever registered the handset first.
   */
  static async registerDeviceToken(userId: string, fcmToken: string, deviceType?: string) {
    const normalisedType = deviceType ? deviceType.toLowerCase() : undefined;

    const existing = await prisma.deviceToken.findUnique({ where: { token: fcmToken } });

    if (existing) {
      if (existing.userId !== userId || existing.deviceType !== normalisedType) {
        return prisma.deviceToken.update({
          where: { token: fcmToken },
          data: { userId, deviceType: normalisedType },
        });
      }
      return existing; // already registered to this nurse
    }

    return prisma.deviceToken.create({
      data: { userId, token: fcmToken, deviceType: normalisedType },
    });
  }

  /**
   * Persist the nurse's live location. Updates the profile (used for proximity
   * matching) and caches it in Redis for real-time tracking. Meant to be called
   * repeatedly while the nurse is online so their position stays fresh.
   */
  static async updateLocation(
    staffId: string,
    data: { latitude: number; longitude: number; heading?: number; speed?: number; accuracy?: number }
  ) {
    const profile = await this.getNurseProfile(staffId);

    const updated = await prisma.staffProfile.update({
      where: { id: staffId },
      data: { latitude: data.latitude, longitude: data.longitude },
      select: { latitude: true, longitude: true, isOnline: true },
    });

    await cacheStaffLocation(profile.userId, {
      lat: data.latitude,
      lng: data.longitude,
      heading: data.heading ?? 0,
      speed: data.speed ?? 0,
      accuracy: data.accuracy ?? 0,
      timestamp: Date.now(),
    }).catch((err) => logger.error(`Failed to cache nurse location: ${err.message}`));

    return { latitude: updated.latitude, longitude: updated.longitude, isOnline: updated.isOnline };
  }

  /**
   * Discover unassigned PENDING nursing requests close to the nurse.
   * The nurse's location can be passed explicitly, otherwise the last location
   * saved on their profile (set when they went online) is used. Distances are
   * computed with the Haversine formula and results are sorted nearest-first.
   */
  /**
   * Single source of truth for the shape of a nursing job. Both the nearby feed
   * and the assigned list go through these mappers so every endpoint returns an
   * identical field set regardless of status — clients never have to special-case
   * missing fields.
   */
  private static mapNursingRequest(r: any, distanceKm: number | null) {
    let patientDetails: any = {};
    try {
      patientDetails = JSON.parse(r.patientDetails);
    } catch {
      /* ignore malformed */
    }
    // The care log saved at close lives on the COMPLETED timeline entry.
    const closing = Array.isArray(r.timeline) ? r.timeline[0] : undefined;
    let visitSummary: string | null = null;
    try {
      const parsed = closing?.notes ? JSON.parse(closing.notes) : null;
      if (parsed && typeof parsed.visitSummary === 'string') visitSummary = parsed.visitSummary;
    } catch {
      /* plain-text note, not a care log */
    }
    // No patient address or map once the visit is done.
    return hidePatientLocationIfCompleted({
      id: r.id,
      bookingNumber: r.bookingNumber,
      source: 'NURSING_REQUEST' as RequestSource,
      visitSummary,
      completedAt: closing?.timestamp ?? null,
      status: r.status as string,
      patientId: r.patientId ?? r.patient?.id ?? r.patient?.userId ?? null,
      patientUserId: r.patient?.userId ?? null,
      serviceName: r.nursingService?.name ?? null,
      serviceType: r.nursingService?.type ?? null,
      carePlan: r.carePlan?.name ?? null,
      // A session package is a number of sessions of a set length, not a run of
      // days, so the provider is told how many visits the package actually is.
      sessionCount: r.carePlan?.sessionCount ?? null,
      sessionMinutes: r.carePlan?.sessionMinutes ?? null,
      validityDays: r.carePlan?.validityDays ?? null,
      shiftType: r.shiftType ?? null,
      nurseCount: r.nurseCount ?? 1,
      visitsPerDay: r.visitsPerDay ?? 1,
      durationDays: Array.isArray(r.visitDates) && r.visitDates.length > 0
        ? r.visitDates.length
        : 1,
      totalVisits:
        (Array.isArray(r.visitDates) && r.visitDates.length > 0
          ? r.visitDates.length
          : r.carePlan?.sessionCount || 1) * (r.visitsPerDay ?? 1),
      visitDates: r.visitDates ?? [],
      scheduledAt: r.scheduledAt,
      address: (typeof r.address === 'string' && r.address.trim()) || null,
      estimatedPrice: Number(r.estimatedPrice),
      paymentStatus: r.paymentStatus ?? null,
      paymentMethod: r.paymentMethod ?? null,
      isPaid: r.isPaid ?? null,
      patientName: patientDetails.name ?? r.patient?.user?.name ?? null,
      patientPhone: patientDetails.phone ?? r.patient?.user?.phone ?? null,
      patientGender: patientDetails.gender ?? null,
      patientAge: patientDetails.age ?? null,
      mainConcern: patientDetails.mainConcern ?? null,
      medicalKit: r.medicalKit ?? r.consumables ?? null,
      location: { lat: r.startLocationLat, lng: r.startLocationLng },
      distanceKm,
      createdAt: r.createdAt,
      prescriptionUrl: r.prescriptionUrl ?? null,
    });
  }

  private static mapServiceBooking(b: any, distanceKm: number | null) {
    const notes = parseBookingNotes(b.notes);

    // How many visits this booking actually is. The same numbers the attendance
    // sessions are generated from, so the provider is not told "1 visit" while
    // three sessions sit underneath it.
    const visitDates: string[] = Array.isArray(notes.visitDates) ? notes.visitDates : [];
    const durationDays =
      Number(notes.durationDays ?? notes.totalDays) || (visitDates.length || 1);
    const visitsPerDay = Number(notes.visitsPerDay) || 1;
    // A session package is as many visits as it has sessions — a ten-session
    // physiotherapy plan valid for twenty days is ten visits, not twenty.
    const sessionCount = Number(notes.sessionCount) || 0;
    const totalVisits = sessionCount > 0
      ? (visitDates.length > 0 ? Math.min(visitDates.length, sessionCount) : sessionCount)
      : (visitDates.length || durationDays) * visitsPerDay;

    // An empty string is not an address; treat it as absent so the UI shows its
    // own fallback rather than a blank line.
    const address =
      [notes.address, notes.fullAddress, b.address]
        .map((value: unknown) => (typeof value === 'string' ? value.trim() : ''))
        .find((value: string) => value.length > 0) ?? null;

    // No patient address or map once the visit is done.
    return hidePatientLocationIfCompleted({
      id: b.id,
      bookingNumber: b.bookingNumber,
      source: 'SERVICE_BOOKING' as RequestSource,
      // Care log written by the provider when closing the visit.
      visitSummary: typeof notes.visitSummary === 'string' ? notes.visitSummary : null,
      completedAt: b.completedAt ?? null,
      status: b.status as string,
      patientId: b.patientId ?? b.patient?.id ?? b.patient?.userId ?? null,
      patientUserId: b.patient?.userId ?? null,
      serviceName: notes.serviceName || serviceTypeLabel(b.serviceType),
      serviceType: b.serviceType as string,
      carePlan: (typeof notes.carePlanName === 'string' && notes.carePlanName) || null,
      sessionCount: sessionCount > 0 ? sessionCount : null,
      sessionMinutes: Number(notes.sessionMinutes) || null,
      validityDays: Number(notes.validityDays) || null,
      shiftType: notes.slot ?? null,
      nurseCount: Number(notes.numberOfNurses ?? notes.nurseCount) || 1,
      // Long-term care over a date range on chosen weekdays, and the provider
      // gender the patient asked for.
      startDate: typeof notes.startDate === 'string' ? notes.startDate : null,
      endDate: typeof notes.endDate === 'string' ? notes.endDate : null,
      careSchedule: notes.longTermSchedule && typeof notes.longTermSchedule === 'object'
        ? {
            startDate: notes.longTermSchedule.startDate ?? null,
            endDate: notes.longTermSchedule.endDate ?? null,
            weekdays: Array.isArray(notes.longTermSchedule.weekdays) ? notes.longTermSchedule.weekdays : [],
            weekdaysLabel: notes.longTermSchedule.weekdaysLabel ?? null,
            careDays: Number(notes.longTermSchedule.careDays) || null,
            startTime: notes.longTermSchedule.startTime ?? null,
          }
        : null,
      staffGenderPreference: b.staffGenderPreference ?? notes.staffGenderPreference ?? null,
      visitsPerDay,
      durationDays,
      totalVisits,
      visitDates,
      scheduledAt: b.scheduledAt,
      address,
      estimatedPrice: Number(b.amount),
      paymentStatus: b.paymentStatus ?? null,
      paymentMethod: b.paymentMethod ?? null,
      isPaid: b.isPaid ?? null,
      walletAmount: Number(b.walletAmount ?? 0),
      amountDue: b.isPaid || b.paymentStatus === 'PAID' || b.paymentStatus === 'REFUNDED'
        ? 0
        : Math.max(0, Number(b.amount) - Number(b.walletAmount ?? 0)),
      patientName: notes.patientName ?? b.patient?.user?.name ?? null,
      patientPhone: notes.patientPhone ?? b.patient?.user?.phone ?? null,
      patientGender: notes.patientGender ?? null,
      patientAge: notes.patientAge != null ? Number(notes.patientAge) : null,
      mainConcern: notes.concern ?? null,
      medicalKit: notes.medicalKit ?? notes.consumables ?? null,
      location: { lat: b.startLocationLat, lng: b.startLocationLng },
      distanceKm,
      createdAt: b.createdAt,
      prescriptionUrl: b.prescriptionUrl ?? null,
    });
  }

  static async getNearbyRequests(
    staffId: string,
    opts: { radiusKm?: number; latitude?: number; longitude?: number }
  ) {
    const profile = await this.getNurseProfile(staffId);

    const nurseLat = opts.latitude ?? profile.latitude ?? undefined;
    const nurseLng = opts.longitude ?? profile.longitude ?? undefined;

    if (nurseLat === undefined || nurseLng === undefined || nurseLat === null || nurseLng === null) {
      throw new BadRequestError('Nurse location is unknown. Go online or pass latitude & longitude.');
    }

    // A locked radius ignores the client value outright, so an old app build cannot
    // widen its own reach; an unlocked one may only narrow it.
    const { radiusKm, radiusLocked } = resolveEffectiveRadiusKm(
      {
        serviceRadiusKm: profile.serviceRadiusKm ?? DEFAULT_RADIUS_KM,
        radiusLockedByAdmin: profile.radiusLockedByAdmin ?? false,
      },
      opts.radiusKm
    );

    const now = new Date();

    const allowedServiceTypes = this.getAllowedServiceTypes(profile.staffType);

    // Counted purely so the UI can say "3 hidden because their date has passed"
    // rather than silently showing an empty list.
    const excludedPastCount = await prisma.serviceBooking.count({
      where: {
        serviceType: { in: allowedServiceTypes },
        status: BookingStatus.PENDING,
        scheduledAt: { lt: now },
        OR: [{ staffId: null }, { staff: { staffType: { not: profile.staffType } } }],
        AND: [bookingsVisibleToGenderWhere(profile.gender)],
      },
    });

    const [nursingRequests, serviceBookings] = await Promise.all([
      profile.staffType === StaffType.NURSE ? prisma.nursingRequest.findMany({
        where: {
          // Still open: nobody has claimed it yet.
          status: NursingRequestStatus.PENDING,
          nurseId: null,
          scheduledAt: { gte: now },
          startLocationLat: { not: null },
          startLocationLng: { not: null },
        },
        include: {
          nursingService: { select: { id: true, name: true, type: true } },
          carePlan: { select: { id: true, name: true, durationDays: true, sessionCount: true, sessionMinutes: true, validityDays: true } },
        },
        orderBy: { createdAt: 'desc' },
      }) : Promise.resolve([]),
      prisma.serviceBooking.findMany({
        where: {
          serviceType: { in: allowedServiceTypes },
          status: BookingStatus.PENDING,
          scheduledAt: { gte: now },
          paymentSplits: { none: { method: 'ONLINE', status: 'PENDING' } },
          // The generic flow may pre-assign a doctor to a nursing job, so
          // "unclaimed" means no nurse has taken it yet.
          OR: [{ staffId: null }, { staff: { staffType: { not: profile.staffType } } }],
          // A patient who asked for a provider of the other gender: not shown.
          AND: [bookingsVisibleToGenderWhere(profile.gender)],
        },
        include: {
          patient: { select: { user: { select: { name: true, phone: true } } } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const distanceTo = (lat: number, lng: number) =>
      Math.round(calculateHaversineDistance(nurseLat as number, nurseLng as number, lat, lng) * 10) / 10;

    const fromNursingRequests = nursingRequests.map((r) =>
      this.mapNursingRequest(r, distanceTo(r.startLocationLat as number, r.startLocationLng as number))
    );

    const fromServiceBookings = serviceBookings.map((b) =>
      this.mapServiceBooking(b, distanceTo(b.startLocationLat, b.startLocationLng))
    );

    // distanceKm is always populated here (we throw above when the nurse's
    // location is unknown), but the shared mapper types it as nullable.
    const withDistance = [...fromNursingRequests, ...fromServiceBookings].sort(
      (a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity)
    );

    const nearby = withDistance.filter((r) => (r.distanceKm ?? Infinity) <= radiusKm);

    return {
      radiusKm,
      radiusLocked,
      origin: { lat: nurseLat, lng: nurseLng },
      count: nearby.length,
      requests: nearby,
      // Diagnostics so the UI can explain an empty list instead of just showing
      // "nothing found": how many upcoming open requests exist anywhere, and
      // how far the closest one is.
      totalOpen: withDistance.length,
      nearestKm: withDistance.length > 0 ? withDistance[0].distanceKm : null,
      excludedPastCount,
    };
  }

  /**
   * List work already assigned to this nurse, across both booking tables.
   */
  /**
   * Whether an assigned request has expired, by the same rules the provider
   * app uses for its "Expired" filter, so the server can page that filter.
   *
   * Physiotherapy (PhysioBookingModel.isExpired): a pending request expires at
   * its slot, an accepted one four hours after it. Nursing
   * (NurseBookingModel.isExpired): anything not under way or finished expires
   * once the last attendance day (Indian time) has ended. Caretakers have no
   * expiry.
   */
  private static isAssignedRequestExpired(
    r: { status: string; scheduledAt: Date | string; endDate?: string | null;
      visitDates?: unknown; durationDays?: number | null },
    staffType: StaffType,
    now: Date,
  ): boolean {
    const status = String(r.status).toUpperCase();
    if (['ON_THE_WAY', 'EN_ROUTE', 'ARRIVED', 'IN_PROGRESS', 'ACTIVE', 'COMPLETED',
      'CANCELLED', 'REJECTED'].includes(status)) return false;
    const scheduled = new Date(r.scheduledAt);
    if (staffType === StaffType.PHYSIOTHERAPIST) {
      if (Number.isNaN(scheduled.getTime())) return false;
      if (status === 'PENDING' || status === 'REQUESTED') return scheduled < now;
      return scheduled.getTime() + 4 * 3600_000 < now.getTime();
    }
    if (staffType !== StaffType.NURSE) return false;

    // End of the given day in India (UTC+05:30), as an instant.
    const IST = 330 * 60_000;
    const endOfIstDay = (d: Date) => {
      const local = new Date(d.getTime() + IST);
      return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(),
        23, 59, 59, 999) - IST;
    };
    let last: number | null = null;
    const end = r.endDate ? new Date(r.endDate) : null;
    if (end && !Number.isNaN(end.getTime())) {
      last = endOfIstDay(end);
    } else {
      const booked = (Array.isArray(r.visitDates) ? r.visitDates : [])
        .map((v) => new Date(String(v)))
        .filter((d) => !Number.isNaN(d.getTime()))
        .sort((a, b) => a.getTime() - b.getTime());
      if (booked.length) {
        last = endOfIstDay(booked[booked.length - 1]);
      } else if (!Number.isNaN(scheduled.getTime())) {
        const days = Math.max(1, Number(r.durationDays) || 1);
        last = endOfIstDay(scheduled) + (days - 1) * 86_400_000;
      }
    }
    return last != null && now.getTime() > last;
  }

  static async getAssignedRequests(staffId: string, options?: {
    statusFilter?: string, page?: number, limit?: number,
    sortBy?: 'time' | 'amount' | 'created', order?: 'asc' | 'desc',
    // only: just expired requests; exclude: everything but them.
    expired?: 'only' | 'exclude',
    // Matches patient name, concern or service name.
    search?: string,
  }) {
    const profile = await this.getNurseProfile(staffId);

    const statusFilter = options?.statusFilter;
    const page = options?.page ?? 1;
    const limit = options?.limit ?? 10;
    const sortBy = options?.sortBy ?? 'time';
    const order = options?.order ?? 'asc';

    const allowedServiceTypes = this.getAllowedServiceTypes(profile.staffType);

    // One status or a comma-separated list; EN_ROUTE is the old name of ON_THE_WAY.
    const wanted = (statusFilter ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .map((s) => (s === 'EN_ROUTE' ? 'ON_THE_WAY' : s));
    const nrStatuses = wanted.filter((s): s is NursingRequestStatus => s in NursingRequestStatus);
    const sbStatuses = wanted.filter((s): s is BookingStatus => s in BookingStatus);

    const nrWhere: Prisma.NursingRequestWhereInput = { nurseId: staffId };
    if (wanted.length === 1) {
      // A single unknown status was ignored before; keep that for older builds.
      if (nrStatuses.length) nrWhere.status = nrStatuses[0];
    } else if (wanted.length > 1) {
      nrWhere.status = { in: nrStatuses };
    }

    const sbWhere: Prisma.ServiceBookingWhereInput = {
      staffId,
      serviceType: { in: allowedServiceTypes },
      paymentSplits: { none: { method: 'ONLINE', status: 'PENDING' } },
      NOT: { status: BookingStatus.CANCELLED,
        paymentSplits: { some: { method: 'ONLINE', status: 'FAILED' } } },
    };
    if (wanted.length === 1) {
      if (sbStatuses.length) sbWhere.status = sbStatuses[0];
    } else if (wanted.length > 1) {
      sbWhere.status = { in: sbStatuses };
    }

    const [requests, bookings] = await Promise.all([
      profile.staffType === StaffType.NURSE ? prisma.nursingRequest.findMany({
        where: nrWhere,
        include: {
          nursingService: { select: { id: true, name: true, type: true } },
          carePlan: { select: { id: true, name: true, durationDays: true, sessionCount: true, sessionMinutes: true, validityDays: true } },
          patient: { select: { id: true, userId: true, user: { select: { name: true, phone: true } } } },
          // Closing entry carries the care log and completion time.
          timeline: {
            where: { status: NursingRequestStatus.COMPLETED },
            orderBy: { timestamp: 'desc' },
            take: 1,
            select: { notes: true, timestamp: true },
          },
        },
        orderBy: { scheduledAt: 'asc' },
      }) : Promise.resolve([]),
      prisma.serviceBooking.findMany({
        where: sbWhere,
        include: { patient: { select: { id: true, userId: true, user: { select: { name: true, phone: true } } } } },
        orderBy: { scheduledAt: 'asc' },
      }),
    ]);

    // Distance is still useful after accepting (how far the nurse must travel),
    // so compute it whenever we know where the nurse is; null when unknown.
    const nurseLat = profile.latitude;
    const nurseLng = profile.longitude;
    const distanceTo = (lat: number | null, lng: number | null): number | null => {
      if (nurseLat == null || nurseLng == null || lat == null || lng == null) return null;
      return Math.round(calculateHaversineDistance(nurseLat, nurseLng, lat, lng) * 10) / 10;
    };

    const fromRequests = requests.map((r) =>
      this.mapNursingRequest(r, distanceTo(r.startLocationLat, r.startLocationLng))
    );

    const fromBookings = bookings.map((b) =>
      this.mapServiceBooking(b, distanceTo(b.startLocationLat, b.startLocationLng))
    );

    let allRequests = [...fromRequests, ...fromBookings];

    if (options?.expired) {
      const now = new Date();
      const wantExpired = options.expired === 'only';
      allRequests = allRequests.filter(
        (r) => this.isAssignedRequestExpired(r as any, profile.staffType, now) === wantExpired,
      );
    }

    const query = options?.search?.trim().toLowerCase();
    if (query) {
      allRequests = allRequests.filter((r) =>
        [r.patientName, r.mainConcern, r.serviceName]
          .some((v) => typeof v === 'string' && v.toLowerCase().includes(query)));
    }

    const time = (v: Date | string | null | undefined) => {
      const t = v ? new Date(v).getTime() : NaN;
      return Number.isNaN(t) ? 0 : t;
    };
    allRequests.sort((a, b) => {
      let valA, valB;
      if (sortBy === 'amount') {
        valA = a.estimatedPrice;
        valB = b.estimatedPrice;
      } else if (sortBy === 'created') {
        valA = time(a.createdAt);
        valB = time(b.createdAt);
      } else {
        valA = time(a.scheduledAt);
        valB = time(b.scheduledAt);
      }

      if (valA < valB) return order === 'asc' ? -1 : 1;
      if (valA > valB) return order === 'asc' ? 1 : -1;
      // Stable tie-break so consecutive pages never repeat or skip a row.
      const byCreated = time(b.createdAt) - time(a.createdAt);
      if (byCreated !== 0) return byCreated;
      return String(a.id).localeCompare(String(b.id));
    });

    const totalItems = allRequests.length;
    const totalPages = Math.ceil(totalItems / limit);

    const skip = (page - 1) * limit;
    const paginatedRequests = allRequests.slice(skip, skip + limit);

    return {
      requests: paginatedRequests,
      pagination: {
        page,
        limit,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
        nextPage: page < totalPages ? page + 1 : null,
        previousPage: page > 1 ? page - 1 : null
      }
    };
  }

  /**
   * Get a single assigned request for this nurse by ID.
   */
  static async getAssignedRequestById(staffId: string, requestId: string) {
    const { requests: all } = await this.getAssignedRequests(staffId, { limit: 10000 });
    const found = all.find(r => r.id === requestId);
    if (!found) {
      throw new NotFoundError('Request not found or not assigned to you');
    }
    return found;
  }

  /**
   * Claim a nearby PENDING request. Uses a conditional update so two nurses
   * cannot claim the same request (whoever wins the race gets it).
   */
  static async acceptRequest(staffId: string, requestId: string) {
    const profile = await this.getNurseProfile(staffId);
    await assertTakingNewWork({ staffProfileId: staffId });

    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });

    // The id may belong to the generic ServiceBooking flow instead.
    if (!request) {
      return this.acceptServiceBooking(staffId, requestId, profile);
    }

    if (request.nurseId) {
      throw new ConflictError('This request has already been assigned to a nurse');
    }
    if (request.status !== NursingRequestStatus.PENDING) {
      throw new BadRequestError(`Request cannot be accepted in its current state (${request.status})`);
    }

    return prisma.$transaction(async (tx) => {
      // Conditional claim: only succeeds if still PENDING and unassigned.
      const claim = await tx.nursingRequest.updateMany({
        where: { id: requestId, nurseId: null, status: NursingRequestStatus.PENDING },
        data: { nurseId: staffId, status: NursingRequestStatus.NURSE_ASSIGNED },
      });

      if (claim.count === 0) {
        throw new ConflictError('This request was just taken by another nurse');
      }

      await tx.nursingRequestTimeline.create({
        data: {
          nursingRequestId: requestId,
          status: NursingRequestStatus.NURSE_ASSIGNED,
          notes: `Accepted by nurse ${profile.user?.name ?? staffId}`,
        },
      });

      // Best-effort notification to the patient.
      const full = await tx.nursingRequest.findUnique({
        where: { id: requestId },
        include: { patient: { select: { userId: true } } },
      });
      if (full?.patient?.userId) {
        PushNotificationService.sendToUser(
          full.patient.userId,
          'Nurse Assigned',
          `${profile.user?.name ?? 'A nurse'} has accepted your nursing request.`,
          { type: 'NURSING_REQUEST', requestId }
        ).catch((err) => logger.error(`Failed to notify patient of nurse assignment: ${err.message}`));
      }

      return full;
    });
  }

  /**
   * Claim a nursing job that came through the generic ServiceBooking flow.
   * These may already carry a doctor in `staffId`, so a nurse taking the job
   * reassigns it — but only while it is still PENDING and nurse-less.
   */
  private static async acceptServiceBooking(staffId: string, bookingId: string, profile: any) {
    const booking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      include: { staff: { select: { staffType: true } } },
    });

    if (!booking) throw new NotFoundError('Request not found');
    const allowedServiceTypes = this.getAllowedServiceTypes(profile.staffType);
    if (!allowedServiceTypes.includes(booking.serviceType)) {
      throw new BadRequestError(`This booking is not a ${profile.staffType} service`);
    }
    if (booking.staff?.staffType === profile.staffType) {
      throw new ConflictError(`This request has already been assigned to a ${profile.staffType.toLowerCase()}`);
    }
    if (booking.status !== BookingStatus.PENDING) {
      throw new BadRequestError(`Request cannot be accepted in its current state (${booking.status})`);
    }
    // The patient asked for a provider of a given gender: only they may take it.
    assertStaffMatchesPreference(booking.staffGenderPreference, profile.gender, 'self');

    const claim = await prisma.serviceBooking.updateMany({
      where: {
        id: bookingId,
        status: BookingStatus.PENDING,
        OR: [{ staffId: null }, { staff: { staffType: { not: profile.staffType } } }],
      },
      data: { staffId, status: BookingStatus.ACCEPTED },
    });

    if (claim.count === 0) {
      throw new ConflictError('This request was just taken by another nurse');
    }

    const full = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      include: { patient: { select: { userId: true } } },
    });

    if (full?.patient?.userId) {
      PushNotificationService.sendToUser(
        full.patient.userId,
        'Nurse Assigned',
        `${profile.user?.name ?? 'A nurse'} has accepted your nursing booking.`,
        { type: 'SERVICE_BOOKING', requestId: bookingId }
      ).catch((err) => logger.error(`Failed to notify patient of nurse assignment: ${err.message}`));
    }

    return full;
  }

  /**
   * Advance the status of a job assigned to this nurse (either table).
   */
  static async updateRequestStatus(
    staffId: string,
    requestId: string,
    status: string,
    extraData?: { notes?: string; vitals?: string; checklist?: any }
  ) {
    await this.getNurseProfile(staffId);

    // Format combined caregiver log string if provided
    let logSummary = '';
    if (extraData?.notes || extraData?.vitals || extraData?.checklist) {
      const parts: string[] = [];
      if (extraData.notes) parts.push(`Notes: ${extraData.notes}`);
      if (extraData.vitals) parts.push(`Vitals: ${extraData.vitals}`);
      if (extraData.checklist) {
        const doneKeys = Object.entries(extraData.checklist)
          .filter(([_, v]) => v === true)
          .map(([k]) => k);
        if (doneKeys.length > 0) parts.push(`Checklist: ${doneKeys.join(', ')}`);
      }
      logSummary = parts.join(' | ');
    }

    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId } });

    const normalizedStatus = status === 'EN_ROUTE' ? 'ON_THE_WAY' : status;

    if (!request) {
      // Generic ServiceBooking path.
      const booking = await prisma.serviceBooking.findUnique({ where: { id: requestId } });
      if (!booking) throw new NotFoundError('Request not found');
      if (booking.staffId !== staffId) {
        throw new BadRequestError('Unauthorized: this request is not assigned to you');
      }
      if (!(normalizedStatus in BookingStatus)) {
        throw new BadRequestError(`Invalid status "${status}" for this booking`);
      }
      // Nurse cancelling → release the booking back to the pool so the patient
      // can reassign and wait for another, rather than killing it. Only before
      // they accepted it.
      if (normalizedStatus === BookingStatus.CANCELLED) {
        assertProviderMayChangeBooking(booking.status, 'cancel');
        // Notify before releasing: once the booking is back in the pool its
        // staffId is cleared, and the recipient can no longer be resolved.
        await notifyBookingCancelled({ bookingId: requestId, actor: 'STAFF' });
        await releaseBooking(requestId);
        return prisma.serviceBooking.findUnique({ where: { id: requestId } });
      }
      if (normalizedStatus === BookingStatus.COMPLETED) {
        if (!booking.isPaid && booking.paymentStatus !== 'PAID') throw new BadRequestError('Booking is unpaid. Complete collection before closing.');
        await ProviderCollectionService.assertSettled('SERVICE', requestId);
        await assertAttendanceComplete(requestId);
        // No OTP on this path: completing needs the completion OTP already verified.
        await assertCompletionOtpVerified(requestId);
      }
      const updatedBooking = await prisma.serviceBooking.update({
        where: { id: requestId },
        data: {
          status: normalizedStatus as BookingStatus,
          ...(normalizedStatus === BookingStatus.COMPLETED ? { completedAt: new Date() } : {}),
          ...(logSummary ? { notes: logSummary } : {}),
        },
      });
      if (normalizedStatus === BookingStatus.COMPLETED) {
        await this.creditServiceEarning(staffId, booking.id, booking.amount, booking.serviceType);
      }
      return updatedBooking;
    }

    if (request.nurseId !== staffId) {
      throw new BadRequestError('Unauthorized: this request is not assigned to you');
    }
    if (!(normalizedStatus in NursingRequestStatus)) {
      throw new BadRequestError(`Invalid status "${status}" for this request`);
    }

    // Nurse cancelling → release back to the pool (re-broadcast) instead of ending it.
    // Only before they accepted it.
    if (status === NursingRequestStatus.CANCELLED) {
      assertProviderMayChangeBooking(request.status, 'cancel');
      // Notify first — releaseBooking clears nurseId, after which there is no
      // longer a provider name or a patient link to build the message from.
      await notifyBookingCancelled({ bookingId: requestId, actor: 'STAFF' });
      await releaseBooking(requestId);
      return prisma.nursingRequest.findUnique({ where: { id: requestId } });
    }

    if (status === NursingRequestStatus.COMPLETED) {
      if (!request.isPaid && request.paymentStatus !== 'PAID') throw new BadRequestError('Booking is unpaid. Complete collection before closing.');
      await ProviderCollectionService.assertSettled('NURSING', requestId);
      await assertAttendanceComplete(requestId);
      await assertCompletionOtpVerified(requestId);
    }

    const nursingStatus = status as NursingRequestStatus;
    return prisma.$transaction(async (tx) => {
      const updated = await tx.nursingRequest.update({
        where: { id: requestId },
        data: { status: nursingStatus },
      });
      await tx.nursingRequestTimeline.create({
        data: {
          nursingRequestId: requestId,
          status: nursingStatus,
          notes: logSummary || `Status updated to ${status} by nurse`,
        },
      });
      return updated;
    });
  }

  /**
   * Pays a completed service booking into the provider's wallet: 80% of the
   * booking amount after Docnity's platform fees, the same split the generic
   * booking flow uses. Idempotent (creditEarning keys on the booking), and a
   * wallet failure never undoes the completed visit.
   */
  private static async creditServiceEarning(staffId: string, bookingId: string, amount: unknown, serviceType?: string | null) {
    try {
      const fees = await PlatformFees.chargedOn(bookingId);
      const base = Math.max(0, Number(amount) - fees);
      // Commission per role is set by the admin (Settings → commission).
      const share = await SettingsService.payoutShare(commissionRoleForService(serviceType) ?? 'NURSE', { staffId });
      await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: staffId,
        amount: base * share,
        domain: 'SERVICE_BOOKING',
        refId: bookingId,
      });
    } catch (err: any) {
      logger.error(`Failed to credit service booking payout for ${bookingId}: ${err?.message || err}`);
    }
  }

  static async calculatePayment(staffId: string, requestId: string, data: { extraItems?: { name: string, price: number, quantity?: number }[], items?: { name: string, price: number, quantity?: number }[] }) {
    const staff = await prisma.staffProfile.findUnique({ where: { id: staffId }, select: { userId: true } });
    if (!staff) throw new NotFoundError('Provider not found');
    return ProviderCollectionService.prepare(staff.userId, 'CARE', requestId, data.extraItems ?? data.items);
  }
  /**
   * Maps the collection mode the partner app sends onto the PaymentMethod enum.
   *
   * The app says CASH; the enum has no such member (ONLINE | COD | QR), and the
   * previous `as any` cast hid that from the compiler so every cash collection
   * failed at the database with "Invalid value for argument `paymentMethod`".
   * Cash-in-hand is COD in this schema.
   */
  private static toPaymentMethod(mode: string): PaymentMethod {
    switch ((mode || '').toUpperCase()) {
      case 'CASH':
      case 'COD':
        return PaymentMethod.COD;
      case 'QR':
        return PaymentMethod.QR;
      case 'ONLINE':
        return PaymentMethod.ONLINE;
      default:
        throw new BadRequestError(
          `Unsupported payment mode "${mode}". Expected CASH, QR or ONLINE.`
        );
    }
  }

  static async paymentComplete(staffId: string, requestId: string, paymentMode: 'CASH' | 'ONLINE' | 'COD' | 'QR') {
    const staff = await prisma.staffProfile.findUnique({ where: { id: staffId }, select: { userId: true } });
    if (!staff) throw new NotFoundError('Provider not found');
    const invoice = await ProviderCollectionService.prepare(staff.userId, 'CARE', requestId);
    if (invoice.paymentStatus === 'PAID') return invoice;
    if (paymentMode === 'CASH' || paymentMode === 'COD') {
      if (invoice.extraAmount > 0) throw new BadRequestError('Use the updated payment screen to confirm the wallet deduction for cash extras.');
      return ProviderCollectionService.cash(staff.userId, 'CARE', requestId, invoice.id);
    }
    const verified = await ProviderCollectionService.verify(staff.userId, 'CARE', requestId);
    if (verified.paymentStatus !== 'PAID') throw new BadRequestError('Online payment has not been captured yet.');
    return verified;
  }
  static async requestOtp(staffId: string, requestId: string) {
    await this.getNurseProfile(staffId);
    let patientUserId: string | null = null;

    const request = await prisma.nursingRequest.findUnique({
      where: { id: requestId },
      include: { patient: { select: { userId: true } } }
    });

    if (!request) {
      const booking = await prisma.serviceBooking.findUnique({
        where: { id: requestId },
        include: { patient: { select: { userId: true } } }
      });
      if (!booking) throw new NotFoundError('Request not found');
      if (booking.staffId !== staffId) throw new BadRequestError('Unauthorized');
      patientUserId = booking.patient?.userId || null;
    } else {
      if (request.nurseId !== staffId) throw new BadRequestError('Unauthorized');
      patientUserId = request.patient?.userId || null;
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();

    // Persist to `completionOtp` — the column closeBooking actually checks.
    // This used to be written only to a Redis key that nothing ever read, so
    // the code the patient received could never match and every close attempt
    // came back "Invalid or expired OTP".
    if (request) {
      await prisma.nursingRequest.update({
        where: { id: requestId },
        data: { completionOtp: otp },
      });
    } else {
      await prisma.serviceBooking.update({
        where: { id: requestId },
        data: { completionOtp: otp },
      });
    }

    if (patientUserId) {
      await PushNotificationService.sendToUser(
        patientUserId,
        'Booking Close OTP',
        `Your OTP to close the nursing visit is ${otp}. Please share this with the nurse.`
      ).catch(err => logger.error(`Failed to send OTP notification:`, err));
    }

    return { message: 'OTP sent to patient (mocked)', otp };
  }

  static async closeBooking(staffId: string, requestId: string, otp: string, summary?: string) {
    await this.getNurseProfile(staffId);

    const request = await prisma.nursingRequest.findUnique({ where: { id: requestId }, include: { patient: true } });

    if (!request) {
      const booking = await prisma.serviceBooking.findUnique({ 
        where: { id: requestId }, 
        include: { patient: true, attendanceSessions: true } 
      });
      if (!booking) throw new NotFoundError('Request not found');
      if (booking.staffId !== staffId) throw new BadRequestError('Unauthorized');

      if (!booking.completionOtp || booking.completionOtp !== otp) {
        throw new BadRequestError('Invalid or expired OTP');
      }

      if (!booking.isPaid && booking.paymentStatus !== 'PAID') throw new BadRequestError('Booking is unpaid. Complete collection before closing.');
      await ProviderCollectionService.assertSettled('SERVICE', requestId);

      // Daily attendance is verified through its own flow, using each day's own
      // long-lived code. This OTP is the fresh one requestOtp just issued for
      // closing, so it will never equal a day's code — comparing them made
      // closing impossible. Closing only requires every day to be signed off
      // already.
      await assertAttendanceComplete(requestId);

      let completionNotes: string | undefined;
      if (summary?.trim()) {
        let previous: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(booking.notes ?? '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) previous = parsed;
          else if (booking.notes) previous = { originalNotes: booking.notes };
        } catch { if (booking.notes) previous = { originalNotes: booking.notes }; }
        completionNotes = JSON.stringify({ ...previous, visitSummary: summary.trim() });
      }

      const updated = await prisma.serviceBooking.update({
        where: { id: requestId },
        data: { status: BookingStatus.COMPLETED, completedAt: new Date(), ...(completionNotes ? { notes: completionNotes } : {}) }
      });

      // The provider's share for the visit (cash or online — creditEarning
      // nets out cash the provider already holds). This path used to complete
      // service bookings (physio, caretaker, nurse service visits) without
      // paying anything into the wallet.
      await this.creditServiceEarning(staffId, booking.id, booking.amount, booking.serviceType);

      if (booking.patient?.userId) {
        await PushNotificationService.sendToUser(
          booking.patient.userId,
          'Nursing Visit Completed',
          'Your nursing visit has been closed successfully. Thank you for choosing Docnity.'
        ).catch(err => logger.error(`Failed to send close notification:`, err));
      }
      return updated;
    }

    if (request.nurseId !== staffId) throw new BadRequestError('Unauthorized');

    if (!request.completionOtp || request.completionOtp !== otp) {
      throw new BadRequestError('Invalid or expired OTP');
    }

    if (!request.isPaid && request.paymentStatus !== 'PAID') throw new BadRequestError('Booking is unpaid. Complete collection before closing.');
    await ProviderCollectionService.assertSettled('NURSING', requestId);

    // Daily attendance and the closing OTP are separate things and must not be
    // conflated: each day has its own long-lived code verified through the
    // attendance flow, while this one is generated fresh by requestOtp at
    // closing time. An earlier version tried to consume this OTP as the day's
    // code, which could never match and made closing impossible.
    //
    // Closing therefore only requires that every day is *already* signed off.
    await assertAttendanceComplete(requestId);

    return prisma.$transaction(async (tx) => {
      const updated = await tx.nursingRequest.update({
        where: { id: requestId },
        data: { status: NursingRequestStatus.COMPLETED }
      });

      await tx.nursingRequestTimeline.create({
        data: {
          nursingRequestId: requestId,
          status: NursingRequestStatus.COMPLETED,
          notes: summary?.trim() ? JSON.stringify({ visitSummary: summary.trim() }) : 'Visit closed via OTP verification'
        }
      });

      if (request.patient?.userId) {
        await PushNotificationService.sendToUser(
          request.patient.userId,
          'Nursing Visit Completed',
          'Your nursing visit has been closed successfully. Thank you for choosing Docnity.'
        ).catch(err => logger.error(`Failed to send close notification:`, err));
      }
      return updated;
    }).then(async (updated) => {
      // Credited outside the transaction: a wallet failure must not roll back a
      // visit the nurse already completed. creditEarning is idempotent, so a
      // retry is safe.
      await WalletService.creditEarning({
        ownerType: 'STAFF',
        ownerId: staffId,
        amount: Number(request.estimatedPrice) * (await SettingsService.payoutShare('NURSE', { staffId })),
        domain: 'NURSING_REQUEST',
        refId: requestId,
      }).catch((err) =>
        logger.error(`Failed to credit nursing payout for ${requestId}: ${err?.message || err}`)
      );
      return updated;
    });
  }

  static async getAnalytics(staffId: string) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [totalRequests, completedRequests, todayRequests, totalEarnings] = await Promise.all([
      prisma.nursingRequest.count({ where: { nurseId: staffId } }),
      prisma.nursingRequest.count({ where: { nurseId: staffId, status: NursingRequestStatus.COMPLETED } }),
      prisma.nursingRequest.count({
        where: {
          nurseId: staffId,
          scheduledAt: { gte: today }
        }
      }),
      prisma.nursingRequest.aggregate({
        where: { nurseId: staffId, status: NursingRequestStatus.COMPLETED, paymentStatus: 'PAID' },
        _sum: { estimatedPrice: true }
      })
    ]);

    const completionRate = totalRequests > 0 ? (completedRequests / totalRequests) * 100 : 0;

    return {
      totalEarnings: totalEarnings._sum.estimatedPrice || 0,
      totalVisits: totalRequests,
      todayVisits: todayRequests,
      completionRate: Math.round(completionRate)
    };
  }

  static async getTransactions(staffId: string) {
    return prisma.walletTransaction.findMany({
      where: { staffProfileId: staffId },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async rescheduleBooking(staffId: string, requestId: string, newScheduledAt: string) {
    const request = await this.getAssignedRequestById(staffId, requestId);
    assertProviderMayChangeBooking(request.status, 'reschedule');
    const scheduledTime = new Date(newScheduledAt);
    const updated = await prisma.nursingRequest.update({
      where: { id: requestId },
      data: { scheduledAt: scheduledTime }
    });

    void notifyBookingRescheduled({
      bookingId: requestId,
      actor: 'STAFF',
      newScheduledAt: scheduledTime,
      previousScheduledAt: request.scheduledAt,
    });

    return updated;
  }

  static async updateProfile(staffId: string, data: any) {
    if (data.experienceYears !== undefined &&
        (data.experienceYears === null || String(data.experienceYears).trim() === '' || typeof data.experienceYears === 'boolean' ||
         !Number.isInteger(Number(data.experienceYears)) || Number(data.experienceYears) < 0 || Number(data.experienceYears) > 80)) {
      throw new BadRequestError('Enter whole years of experience from 0 to 80.');
    }
    await prisma.$transaction(async tx => {
    if (data.registrationDraftVersion !== undefined) {
      await tx.$queryRaw`SELECT id FROM users WHERE id = (SELECT "userId" FROM staff_profiles WHERE id = ${staffId}) FOR UPDATE`;
    }
    await lockProvider(tx, staffId);
    const previous = await tx.staffProfile.findUnique({ where: { id: staffId } });
    // For multi-step registration or profile updates
    const { name, phone, email, bio, gender, address, profilePicUrl, documents, educations } = data;
    
    // Update User if needed
    if (name || phone || email) {
      const staff = await tx.staffProfile.findUnique({ where: { id: staffId } });
      if (staff && staff.userId) {
        const updateData: any = {};
        if (name) updateData.name = name;
        if (phone) updateData.phone = phone;
        if (email) updateData.email = email;
        await tx.user.update({
          where: { id: staff.userId },
          data: updateData
        });
      }
    }

    // Update Staff Profile
    const profileData: any = {};
    if (bio !== undefined) profileData.bio = bio;
    if (gender !== undefined) profileData.gender = gender;
    if (data.dob !== undefined) {
      // Registration sends dd/MM/yyyy; Prisma requires a valid Date.
      const raw = String(data.dob).trim();
      const parts = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      const dob = new Date(parts ? `${parts[3]}-${parts[2]}-${parts[1]}` : raw);
      if (!Number.isFinite(dob.getTime())) throw new BadRequestError('Enter a valid date of birth.');
      profileData.dob = dob;
    }
    if (data.nursingCouncilRegNo !== undefined || data.physioCouncilRegNo !== undefined || data.experienceYears !== undefined) {
      const staff = await tx.staffProfile.findUnique({ where: { id: staffId } });
      let draft: Record<string, unknown> = {};
      try { draft = JSON.parse(staff?.registrationData || '{}'); } catch { /* Replace a corrupt draft. */ }
      profileData.registrationData = JSON.stringify({
        ...draft,
        ...(data.experienceYears !== undefined ? { experienceYears: Number(data.experienceYears) } : {}),
        ...(data.nursingCouncilRegNo !== undefined ? { nursingCouncilRegNo: data.nursingCouncilRegNo } : {}),
        ...(data.physioCouncilRegNo !== undefined ? { physioCouncilRegNo: data.physioCouncilRegNo } : {}),
      });
    }
    // StaffProfile has no `address` column — it's `addressText`. Writing to
    // the wrong key isn't silently dropped like an unknown field normally
    // would be here; Prisma's update() validates its `data` object strictly
    // and throws on any key it doesn't recognise, which is what turned every
    // caretaker registration's first "Next" into an unconditional 500 the
    // moment they filled in an address.
    if (address !== undefined) profileData.addressText = address;
    if (profilePicUrl !== undefined) profileData.profilePicUrl = profilePicUrl;

    if (Object.keys(profileData).length > 0) {
      await tx.staffProfile.update({
        where: { id: staffId },
        data: profileData
      });
    }

    // Replace qualifications if provided.
    //
    // This key was never read here at all — the nurse/physio/caretaker apps
    // all sent `educations` on their qualifications step, and every one of
    // those requests dropped it on the floor without complaint (an unknown
    // key in `data` is simply never destructured, unlike the `address`/
    // `addressText` mismatch above, which throws). Doctors get their
    // education recorded through a different registration path, which is why
    // this only ever showed up missing for the other three staff types.
    if (educations && Array.isArray(educations) && educations.length > 0) {
      await tx.staffEducation.deleteMany({ where: { staffProfileId: staffId } });
      await tx.staffEducation.createMany({
        data: educations.map((edu: any) => ({
          staffProfileId: staffId,
          degreeName: edu.degreeName || '',
          universityName: edu.universityName || '',
          yearOfCompletion: (edu.yearOfCompletion ?? '').toString(),
          type: edu.type || 'OTHER',
        })),
      });
    }

    // Replace documents if provided
    if (documents && Array.isArray(documents)) {
      await tx.staffDocument.deleteMany({ where: { staffProfileId: staffId } });
      await tx.staffDocument.createMany({
        data: documents.map((doc: any) => ({
          staffProfileId: staffId,
          documentType: doc.documentType,
          fileUrl: doc.fileUrl,
        }))
      });
    }

    if (Array.isArray(documents) && documents.length > 0) {
      if (!previous) throw new BadRequestError('Provider profile not found.');
      await assertRegistrationDraftVersion(tx, previous.userId, data.registrationDraftVersion);
      const candidate = await tx.staffProfile.findUnique({ where: { id: staffId }, include: { user: true, documents: true, educations: true, doctorProfile: true } });
      const missing = missingProviderProfileFields(candidate!);
      if (missing.length) throw new BadRequestError(`Complete all required registration fields: ${missing.join(', ')}`);

      await tx.staffProfile.update({ where: { id: staffId }, data: { verificationStatus: 'PENDING', isOnline: false, allowResubmit: false } });
      const priorApproval = await tx.providerRequest.findFirst({ where: { staffProfileId: staffId, status: 'APPROVED' } });
      await recordProviderRequest(tx, staffId, previous?.verificationStatus === 'APPROVED' || priorApproval ? 'PROFILE_COMPLETION' : 'REGISTRATION');
    }
    });
    void flushProviderRequestAlerts();
    return this.getProfile(staffId);
  }
}

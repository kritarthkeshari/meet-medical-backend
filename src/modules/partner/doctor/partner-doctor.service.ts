import { isoWeekday } from '../../doctor/doctor-slots.service';
import { hasActiveProviderChatRelationship, activeChatPatientIds, CHAT_LOCKED_REASON, assertProviderBookingContact } from '../../../utils/home-care-contact-policy';
import { instantTags } from '../../instant-visit/instant-visit.service';
import { getRoomParticipants, persistAndBroadcastMessage, markMessagesRead } from '../../chat/chat.service';
import { assertRegistrationDraftVersion } from '../../providers/provider-registration-draft.service';
import { missingProviderProfileFields } from '../../providers/provider-profile-policy';
import { lockProvider, recordProviderRequest, flushProviderRequestAlerts } from '../../providers/provider-requests.service';
import config from '../../../config';
import prisma from '../../../utils/prisma';
import { ProviderCollectionService } from '../../payments/provider-collection.service';
import { PhoneOtpService } from '../../auth/phone-otp.service';
import { BookingStatus, ConsultationType, NursingRequestStatus, PaymentStatus, Prisma, Role, UserStatus, VerificationStatus, TransactionStatus, TransactionType, ReviewStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PushNotificationService } from '../../../utils/push-notification';
import { markStaffOnline, markStaffOffline, cacheStaffLocation } from '../../tracking/tracking.service';
import { syncBookingStatus, releaseBooking } from '../../../utils/booking-sync.util';
import { assertAttendanceComplete, assertCompletionOtpVerified } from '../../../utils/attendance.util';
import logger from '../../../utils/logger';
import { WalletService } from '../../wallet/wallet.service';
import { assertTakingNewWork, signInRefusal } from '../../providers/provider-status';
import { assertProviderMayChangeBooking, hidePatientLocationIfCompleted } from '../../../utils/provider-booking-rules';
import { withEntryText } from '../../wallet/wallet-entry';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../../utils/errors';
import { billingFor } from '../../bookings/booking-billing';
import { assertDoctorBookingAcceptable } from './doctor-booking-policy';

/** The S3 key behind a stored prescription link (`.../uploads/view?key=...` or a bare key). */
export function prescriptionKey(ref?: string | null): string | null {
  const value = (ref ?? '').trim();
  if (!value) return null;
  const own = (key: string) => !/^(https?:)?\/\//i.test(key) && !/^(data|blob):/i.test(key);
  if (!/^(https?:)?\/\//i.test(value)) return own(value) ? value : null;
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value);
    if (!url.pathname.endsWith('/uploads/view')) return null;
    const key = url.searchParams.get('key');
    return key && own(key.trim()) ? key.trim() : null;
  } catch {
    return null;
  }
}

export class PartnerDoctorService {

  static async registerDoctor(data: any) {
    const { fullName, password } = data;
    const { phone, email } = await PhoneOtpService.registrationIdentity(data.phone, data.email || '', data.registrationToken, 'DOCTOR');

    const existingUser = await prisma.user.findFirst({
      where: { OR: [{ phone }, { email: email || undefined }] }
    });

    if (existingUser) {
      throw new Error('User with this phone or email already exists');
    }

    const hashedPassword = password ? await bcrypt.hash(password, 10) : null;

    // Generate Registration Reference No: REG-YYYYMMDD-RANDOM
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const randomStr = Math.floor(100000 + Math.random() * 900000).toString();
    const registrationReferenceNo = `REG-${dateStr}-${randomStr}`;

    const user = await prisma.user.create({
      data: {
        name: fullName,
        phone,
        email,
        passwordHash: hashedPassword,
        role: Role.STAFF,
        status: UserStatus.PENDING,
        staffProfile: {
          create: {
            staffType: 'DOCTOR',
            verificationStatus: VerificationStatus.PENDING,
            registrationReferenceNo,
            allowResubmit: false,
            doctorProfile: {
              create: {}
            }
          }
        }
      },
      include: { staffProfile: { include: { doctorProfile: true } } }
    });

    const token = jwt.sign(
      { userId: user.id, role: user.role, staffId: user.staffProfile!.id },
      config.JWT_SECRET,
      { expiresIn: '7d' }
    );

    const { passwordHash: _, ...userWithoutPassword } = user;
    return { token, user: userWithoutPassword, registrationReferenceNo };
  }

  static async loginDoctor(data: any) {
    const { email, password } = data;
    const user = await prisma.user.findUnique({
      where: { email },
      include: { staffProfile: { include: { doctorProfile: true } } }
    });

    if (!user || user.role !== Role.STAFF || !user.staffProfile) {
      throw new Error('Invalid credentials');
    }

    if (user.passwordHash && password) {
      const isMatch = await bcrypt.compare(password, user.passwordHash);
      if (!isMatch) throw new Error('Invalid credentials');
    } else {
      throw new Error('Invalid credentials');
    }

    // A deactivated or suspended doctor is told why, rather than handed a token
    // every request would then refuse.
    const refusal = await signInRefusal(user);
    if (refusal) throw new Error(refusal);

    const token = jwt.sign(
      { userId: user.id, role: user.role, staffId: user.staffProfile.id },
      config.JWT_SECRET,
      { expiresIn: '7d' }
    );

    const { passwordHash: _, ...userWithoutPassword } = user;
    return { token, user: userWithoutPassword };
  }

  static async firebaseLogin(data: any) {
    const { idToken } = data;

    // Import verifyFirebaseToken from our utility
    const { verifyFirebaseToken } = await import('../../../utils/firebase');
    const { phoneNumber, email } = await verifyFirebaseToken(idToken);

    // Look for a doctor that matches this phone number
    const user = await prisma.user.findFirst({
      where: { phone: phoneNumber, role: Role.STAFF },
      include: { staffProfile: { include: { doctorProfile: true } } }
    });

    if (!user || !user.staffProfile) {
      throw new Error('User not found or is not a verified staff member.');
    }

    const token = jwt.sign(
      { userId: user.id, role: user.role, staffId: user.staffProfile.id },
      config.JWT_SECRET,
      { expiresIn: '7d' }
    );

    const { passwordHash: _, ...userWithoutPassword } = user;
    return { token, user: userWithoutPassword };
  }

  static async updateRegistrationDraft(userId: string, data: any, isSubmit: boolean = false) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { staffProfile: { include: { doctorProfile: true } } }
    });

    if (!user || !user.staffProfile) {
      throw new Error('User or staff profile not found');
    }

    let { registrationData } = user.staffProfile;
    let parsedData = registrationData ? JSON.parse(registrationData) : {};

    // Merge new data
    parsedData = { ...parsedData, ...data };

    if (!isSubmit) {
      return await prisma.staffProfile.update({
        where: { id: user.staffProfile.id },
        data: { registrationData: JSON.stringify(parsedData) }
      });
    } else {
      const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      await lockProvider(tx, user.staffProfile!.id);
      await assertRegistrationDraftVersion(tx, userId, data.registrationDraftVersion);
      const reviewedDraft = await tx.providerRegistrationDraft.findUnique({ where: { userId } });
      const reviewedName = (reviewedDraft?.payload as any)?.fields?.name;
      if (typeof reviewedName === 'string' && reviewedName.trim().length >= 2 && reviewedName.trim().length <= 120) {
        await tx.user.update({ where: { id: userId }, data: { name: reviewedName.trim() } });
      }

      parsedData.registrationSubmitted = true;
      if (parsedData.educations && parsedData.educations.length > 0) {
        await tx.staffEducation.deleteMany({ where: { staffProfileId: user.staffProfile!.id } });
        await tx.staffEducation.createMany({
          data: parsedData.educations.map((edu: any) => ({
            staffProfileId: user.staffProfile!.id,
            degreeName: edu.degreeName,
            universityName: edu.universityName,
            yearOfCompletion: edu.yearOfCompletion,
            type: edu.type
          }))
        });
      }

      if (parsedData.documents && parsedData.documents.length > 0) {
        await tx.staffDocument.deleteMany({ where: { staffProfileId: user.staffProfile!.id } });
        await tx.staffDocument.createMany({
          data: parsedData.documents.map((doc: any) => ({
            staffProfileId: user.staffProfile!.id,
            documentType: doc.documentType,
            fileUrl: doc.fileUrl
          }))
        });
      }

      const updated = await tx.staffProfile.update({
        where: { id: user.staffProfile!.id },
        data: {
          registrationData: JSON.stringify(parsedData),
          verificationStatus: VerificationStatus.PENDING,
          addressLabel: parsedData.address?.label || user.staffProfile!.addressLabel,
          addressText: parsedData.address?.text || user.staffProfile!.addressText,
          allowResubmit: false,
          profilePicUrl: parsedData.documents?.find((doc: any) => doc.documentType === 'PROFILE_PHOTO')?.fileUrl,
          bio: parsedData.bio,
          dob: (parsedData.dob || parsedData.basicDetails?.dob) ? new Date(parsedData.dob || parsedData.basicDetails.dob) : undefined,
          gender: parsedData.gender || parsedData.basicDetails?.gender,
          doctorProfile: {
            update: {
              medicalCouncilRegNo: parsedData.medicalCouncilRegNo || user.staffProfile!.doctorProfile?.medicalCouncilRegNo,
              clinicName: parsedData.clinicName || user.staffProfile!.doctorProfile?.clinicName,
              experienceYears: parsedData.experienceYears ? parseInt(parsedData.experienceYears) : undefined,
              specialityId: parsedData.specialityId,
            }
          }
        },
        include: { doctorProfile: true }
      });
      const candidate = await tx.staffProfile.findUnique({ where: { id: user.staffProfile!.id }, include: { user: true, documents: true, educations: true, doctorProfile: true } });
      const missing = missingProviderProfileFields(candidate!);
      if (missing.length) throw new BadRequestError(`Complete all required registration fields: ${missing.join(', ')}`);
      const priorApproval = await tx.providerRequest.findFirst({ where: { staffProfileId: user.staffProfile!.id, status: 'APPROVED' } });
      await recordProviderRequest(tx, user.staffProfile!.id, user.staffProfile!.verificationStatus === 'APPROVED' || priorApproval ? 'PROFILE_COMPLETION' : 'REGISTRATION');
      return updated;
      });
      void flushProviderRequestAlerts();
      return result;
    }
  }

  static async getRegistrationStatus(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { staffProfile: { include: { doctorProfile: true } } }
    });

    if (!user || !user.staffProfile) {
      throw new Error('User or staff profile not found');
    }

    const { staffProfile } = user;
    let registrationData = {};
    if (staffProfile.registrationData) {
      try {
        registrationData = JSON.parse(staffProfile.registrationData);
      } catch (e) { }
    }

    return {
      registrationReferenceNo: staffProfile.registrationReferenceNo,
      status: staffProfile.verificationStatus,
      registrationDate: staffProfile.createdAt,
      rejectionDate: staffProfile.rejectionDate,
      rejectionReason: staffProfile.rejectionReason,
      allowResubmit: staffProfile.allowResubmit,
      registrationData
    };
  }

  static async getUserAccess(staffId: string) {
    const profile = await prisma.staffProfile.findUnique({ where: { id: staffId } });
    if (!profile) throw new Error('Staff profile not found');

    let allowed: string[] = [];
    if (profile.verificationStatus === VerificationStatus.APPROVED) {
      allowed = ["CHAT", "CALLS", "PUBLIC_PROFILE_EDIT", "PRIVATE_PROFILE_EDIT"];
    } else if (profile.verificationStatus === VerificationStatus.PENDING) {
      allowed = ["CHAT", "CALLS", "PUBLIC_PROFILE_EDIT"];
    }
    let bookingRestriction: string | null = null;
    try {
      await assertTakingNewWork({ staffProfileId: staffId });
      allowed.push('ONLINE_BOOKING', 'OFFLINE_BOOKING');
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      bookingRestriction = error.message;
    }
    return { allowed, canAcceptBookings: bookingRestriction === null, bookingRestriction };
  }

  static async resetPassword(data: any) {
    const { idToken, password, confirmPassword } = data;

    if (password !== confirmPassword) {
      throw new Error('Password and confirm password do not match');
    }

    // Import verifyFirebaseToken from our utility
    const { verifyFirebaseToken } = await import('../../../utils/firebase');
    const { phoneNumber } = await verifyFirebaseToken(idToken);

    const user = await prisma.user.findFirst({
      where: { phone: phoneNumber, role: Role.STAFF }
    });

    if (!user) {
      throw new Error('User not found.');
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: hashedPassword }
    });

    return { message: 'Password updated successfully' };
  }



  /**
   * Visit coordinates for a set of doctor bookings.
   *
   * DoctorBooking stores only a printable address; the coordinates live on the
   * twin ServiceBooking row under the same id (see booking-sync.util.ts), with
   * older bookings carrying them inside the address JSON instead. The partner
   * list shipped neither, so the app had nothing to navigate to and silently
   * fell back to a hardcoded city centre — the source of the wildly wrong
   * distances and ETAs on the provider's map.
   */
  private static async resolveBookingLocations(
    bookings: Array<{ id: string; address: string | null }>
  ): Promise<Map<string, { lat: number; lng: number } | null>> {
    const rows = await prisma.serviceBooking.findMany({
      where: { id: { in: bookings.map(b => b.id) } },
      select: { id: true, startLocationLat: true, startLocationLng: true },
    });
    const twin = new Map(rows.map(r => [r.id, r]));

    const result = new Map<string, { lat: number; lng: number } | null>();
    for (const booking of bookings) {
      const row = twin.get(booking.id);
      let lat = row?.startLocationLat ?? null;
      let lng = row?.startLocationLng ?? null;

      if (lat == null || lng == null) {
        try {
          const parsed = booking.address ? JSON.parse(booking.address) : null;
          if (parsed && typeof parsed === 'object') {
            const fromAddress = parsed as any;
            if (lat == null && fromAddress.lat != null) lat = Number(fromAddress.lat);
            if (lng == null && fromAddress.lng != null) lng = Number(fromAddress.lng);
          }
        } catch {
          // The address is a plain string — nothing to recover from it.
        }
      }

      const usable =
        lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng);
      result.set(booking.id, usable ? { lat: lat as number, lng: lng as number } : null);
    }
    return result;
  }

  /**
   * Status filter from the query: one status or a comma-separated list. Values
   * that are not booking statuses are dropped; null when none are left.
   */
  private static parseStatusList(raw: unknown): BookingStatus[] | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const list = raw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s): s is BookingStatus => s in BookingStatus);
    return list.length ? list : null;
  }

  /**
   * The ordering a partner list asked for. Ties fall back to creation time and
   * then id, so pages never overlap or skip rows that share a value.
   */
  private static listOrderBy(sortBy: unknown, sortOrder: unknown, fallback: 'asc' | 'desc') {
    const dir: 'asc' | 'desc' =
      sortOrder === 'DESC' ? 'desc' : sortOrder === 'ASC' ? 'asc' : fallback;
    const primary =
      sortBy === 'AMOUNT' ? { amount: dir }
        : sortBy === 'SCHEDULED_TIME' ? { scheduledAt: dir }
          : { createdAt: dir };
    return [primary, { createdAt: 'desc' as const }, { id: 'asc' as const }];
  }

  static async getDoctorBookings(staffId: string, filters: any) {
    const { status, consultationType, search, view, page = 1, limit = 10, sortBy = 'TIME', sortOrder = 'ASC' } = filters;
    const skip = (Number(page) - 1) * Number(limit);

    const whereClause: Prisma.DoctorBookingWhereInput = {
      doctor: { staffProfileId: staffId },
    };
    const and: Prisma.DoctorBookingWhereInput[] = [];
    // A preselected doctor's companion row is created before checkout. Do not
    // show it as work until the online share is paid, or after that share failed.
    const unpaidTwins = await prisma.serviceBooking.findMany({
      where: { staffId, OR: [
        { paymentSplits: { some: { method: 'ONLINE', status: 'PENDING' } } },
        { status: BookingStatus.CANCELLED,
          paymentSplits: { some: { method: 'ONLINE', status: 'FAILED' } } },
      ] }, select: { id: true },
    });
    if (unpaidTwins.length) whereClause.id = { notIn: unpaidTwins.map((row) => row.id) };

    const statuses = PartnerDoctorService.parseStatusList(status);
    if (statuses) {
      whereClause.status = { in: statuses };
    } else if (view === 'ONGOING') {
      whereClause.status = {
        in: [BookingStatus.ON_THE_WAY, BookingStatus.ARRIVED, BookingStatus.IN_PROGRESS],
      };
    } else if (view === 'EXPIRED') {
      whereClause.status = BookingStatus.PENDING;
    } else {
      // ON_THE_WAY and ARRIVED are the statuses a home visit sits in between
      // setting off and starting the consultation. Leaving them out dropped a
      // visit out of the active list the moment the doctor began navigating —
      // and history only covers COMPLETED/CANCELLED, so the booking became
      // invisible in both tabs and could not be reopened.
      whereClause.status = {
        in: [
          BookingStatus.PENDING,
          BookingStatus.ACCEPTED,
          BookingStatus.ON_THE_WAY,
          BookingStatus.ARRIVED,
          BookingStatus.IN_PROGRESS,
        ],
      };
    }

    // A request expires when its slot passes before anyone accepts it — the
    // same rule the app applies (BookingModel.isExpiredAt).
    const now = new Date();
    if (view === 'EXPIRED') {
      and.push({ status: BookingStatus.PENDING, scheduledAt: { lte: now } });
    } else if (view === 'ACTIVE') {
      and.push({ NOT: { status: BookingStatus.PENDING, scheduledAt: { lte: now } } });
    }

    if (consultationType === 'ONLINE' || consultationType === 'VIDEO') {
      whereClause.consultationType = ConsultationType.VIDEO;
    }
    if (consultationType === 'OFFLINE' || consultationType === 'HOME_VISIT') {
      whereClause.consultationType = ConsultationType.HOME_VISIT;
    }

    // Simplistic search in patientDetails JSON string
    if (search) {
      whereClause.patientDetails = {
        contains: search,
        mode: 'insensitive'
      };
    }
    if (and.length) whereClause.AND = and;

    // TIME and CREATED both mean creation time; a list with no explicit order
    // keeps the old ascending default for older builds.
    const orderBy = PartnerDoctorService.listOrderBy(sortBy, sortOrder, 'asc');

    const bookings = await prisma.doctorBooking.findMany({
      where: whereClause,
      include: {
        patient: {
          select: {
            id: true,
            user: { select: { name: true, phone: true } },
            doctorBookings: { select: { id: true } } // to check if repeated
          }
        }
      },
      orderBy,
      skip,
      take: Number(limit)
    });

    const total = await prisma.doctorBooking.count({ where: whereClause });
    const locationById = await PartnerDoctorService.resolveBookingLocations(bookings);
    const instantById = await instantTags(bookings.map((b) => b.id));
    const twinPrescriptions = await PartnerDoctorService.twinPrescriptionUrls(bookings.map((b) => b.id));

    const formattedBookings = bookings.map(b => {
      const isRepeated = b.patient?.doctorBookings && b.patient.doctorBookings.length > 1;
      let pDetails: any = {};
      try { pDetails = JSON.parse(b.patientDetails); } catch (e) { }

      let addressStr = undefined;
      if (b.consultationType === ConsultationType.HOME_VISIT && b.address) {
        try {
          const parsedAddress = JSON.parse(b.address);
          addressStr = parsedAddress;
        } catch (e) {
          addressStr = b.address;
        }
      }

      const location = locationById.get(b.id) ?? null;

      return {
        id: b.id,
        bookingNumber: b.bookingNumber,
        scheduledAt: b.scheduledAt,
        // `location` mirrors the shape the nursing endpoints already return, so
        // both partner modules read a visit's coordinates the same way.
        location,
        startLocationLat: location?.lat ?? null,
        startLocationLng: location?.lng ?? null,
        patientName: pDetails.name || b.patient?.user?.name,
        patientPhone: pDetails.phone || b.patient?.user?.phone,
        age: pDetails.age,
        gender: pDetails.gender,
        concern: pDetails.mainConcern,
        symptoms: b.symptoms?.length ? b.symptoms : (pDetails.symptoms ?? []),
        severityLevel: b.severityLevel,
        bookingMode: b.bookingMode,
        // Rides inside patientDetails — DoctorBooking has no column of its own.
        prescriptionUrl: pDetails.prescriptionUrl || twinPrescriptions.get(b.id) || null,
        consultationType: b.consultationType,
        address: addressStr,
        isRepeated,
        // Instant home visit: the doctor must be at the door within 60–90 min.
        instant: instantById.get(b.id) ?? null,
        // What the patient pays — the figure to collect on a cash visit.
        amount: b.amount,
        // What the doctor earns: their own fee. Docnity's commission is the rest.
        doctorEarning: b.doctorFee ?? b.amount,
        paymentMode: b.paymentMethod,
        paymentMethod: b.paymentMethod,
        paymentStatus: b.paymentStatus,
        isPaid: b.isPaid,
        status: b.status
      };
    }).map(hidePatientLocationIfCompleted);

    return {
      data: formattedBookings,
      meta: { total, page: Number(page), limit: Number(limit) }
    };
  }

  static async getBookingHistory(staffId: string, filters: any) {
    const { status, consultationType, search, sortBy, sortOrder, page = 1, limit = 10 } = filters;
    const skip = (Number(page) - 1) * Number(limit);

    const whereClause: Prisma.DoctorBookingWhereInput = {
      doctor: { staffProfileId: staffId },
    };
    const failedTwins = await prisma.serviceBooking.findMany({ where: { staffId,
      status: BookingStatus.CANCELLED,
      paymentSplits: { some: { method: 'ONLINE', status: 'FAILED' } },
    }, select: { id: true } });
    if (failedTwins.length) whereClause.id = { notIn: failedTwins.map((row) => row.id) };

    const historyStatuses: BookingStatus[] = [BookingStatus.COMPLETED, BookingStatus.CANCELLED];
    const statuses = PartnerDoctorService.parseStatusList(status)
      ?.filter((s) => historyStatuses.includes(s));
    whereClause.status = { in: statuses?.length ? statuses : historyStatuses };

    if (consultationType === 'ONLINE' || consultationType === 'VIDEO') {
      whereClause.consultationType = ConsultationType.VIDEO;
    }
    if (consultationType === 'OFFLINE' || consultationType === 'HOME_VISIT') {
      whereClause.consultationType = ConsultationType.HOME_VISIT;
    }

    if (search) {
      whereClause.patientDetails = { contains: search, mode: 'insensitive' };
    }

    const bookings = await prisma.doctorBooking.findMany({
      where: whereClause,
      include: {
        patient: {
          select: {
            id: true,
            user: { select: { name: true, phone: true } },
            doctorBookings: { select: { id: true } } // to check if repeated
          }
        }
      },
      // Newest first unless the list asked otherwise.
      orderBy: PartnerDoctorService.listOrderBy(sortBy, sortOrder, 'desc'),
      skip,
      take: Number(limit)
    });

    const total = await prisma.doctorBooking.count({ where: whereClause });
    const locationById = await PartnerDoctorService.resolveBookingLocations(bookings);
    const instantById = await instantTags(bookings.map((b) => b.id));
    const twinPrescriptions = await PartnerDoctorService.twinPrescriptionUrls(bookings.map((b) => b.id));

    const formattedBookings = bookings.map(b => {
      const isRepeated = b.patient?.doctorBookings && b.patient.doctorBookings.length > 1;
      let pDetails: any = {};
      try { pDetails = JSON.parse(b.patientDetails); } catch (e) { }

      let addressStr = undefined;
      if (b.consultationType === ConsultationType.HOME_VISIT && b.address) {
        try {
          const parsedAddress = JSON.parse(b.address);
          addressStr = parsedAddress;
        } catch (e) {
          addressStr = b.address;
        }
      }

      const location = locationById.get(b.id) ?? null;

      return {
        id: b.id,
        bookingNumber: b.bookingNumber,
        scheduledAt: b.scheduledAt,
        // `location` mirrors the shape the nursing endpoints already return, so
        // both partner modules read a visit's coordinates the same way.
        location,
        startLocationLat: location?.lat ?? null,
        startLocationLng: location?.lng ?? null,
        patientName: pDetails.name || b.patient?.user?.name,
        patientPhone: pDetails.phone || b.patient?.user?.phone,
        age: pDetails.age,
        gender: pDetails.gender,
        concern: pDetails.mainConcern,
        symptoms: b.symptoms?.length ? b.symptoms : (pDetails.symptoms ?? []),
        severityLevel: b.severityLevel,
        bookingMode: b.bookingMode,
        // Rides inside patientDetails — DoctorBooking has no column of its own.
        prescriptionUrl: pDetails.prescriptionUrl || twinPrescriptions.get(b.id) || null,
        consultationType: b.consultationType,
        address: addressStr,
        isRepeated,
        // Instant home visit: the doctor must be at the door within 60–90 min.
        instant: instantById.get(b.id) ?? null,
        // What the patient pays — the figure to collect on a cash visit.
        amount: b.amount,
        // What the doctor earns: their own fee. Docnity's commission is the rest.
        doctorEarning: b.doctorFee ?? b.amount,
        paymentMode: b.paymentMethod,
        paymentMethod: b.paymentMethod,
        paymentStatus: b.paymentStatus,
        isPaid: b.isPaid,
        status: b.status
      };
    }).map(hidePatientLocationIfCompleted);

    return {
      data: formattedBookings,
      meta: { total, page: Number(page), limit: Number(limit) }
    };
  }

  /**
   * Prescriptions patients attached, from the ServiceBooking twins of these
   * doctor bookings. Older doctor bookings never got the link copied into
   * their patientDetails, so it is read from the twin instead.
   */
  private static async twinPrescriptionUrls(ids: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (ids.length === 0) return map;
    const rows = await prisma.serviceBooking.findMany({
      where: { id: { in: ids }, prescriptionUrl: { not: null } },
      select: { id: true, prescriptionUrl: true },
    });
    for (const r of rows) if (r.prescriptionUrl) map.set(r.id, r.prescriptionUrl);
    return map;
  }
  static async getBookingDetails(staffId: string, bookingId: string) {
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      include: {
        patient: {
          include: {
            doctorBookings: {
              where: { id: { not: bookingId } },
              orderBy: { createdAt: 'desc' },
              take: 5
            }
          }
        },
        consultationSummary: true
      }
    });

    if (!booking) throw new Error('Booking not found');

    const serviceBooking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      select: { id: true, amount: true, discountAmount: true, couponCode: true, isPaid: true, paymentStatus: true,
        startLocationLat: true, startLocationLng: true, walletAmount: true, prescriptionUrl: true }
    });
    // The same bill the patient sees: fees, discount, what is paid and what is left.
    const billing = serviceBooking ? (await billingFor(serviceBooking)).billing : null;
    let detailsJson: any = {};
    try { detailsJson = JSON.parse(booking.patientDetails); } catch { /* not JSON */ }
    // The patient's attached prescription: on the doctor booking, or (for
    // bookings made before it was copied there) on its ServiceBooking twin.
    const prescriptionUrl = detailsJson?.prescriptionUrl || serviceBooking?.prescriptionUrl || null;

    const isRepeated = booking.patient?.doctorBookings && booking.patient.doctorBookings.length > 0;

    let lat = serviceBooking?.startLocationLat ?? null;
    let lng = serviceBooking?.startLocationLng ?? null;
    if (lat == null || lng == null) {
      const resolved = await PartnerDoctorService.resolveBookingLocations([
        { id: booking.id, address: booking.address },
      ]);
      const fallback = resolved.get(booking.id);
      lat = lat ?? fallback?.lat ?? null;
      lng = lng ?? fallback?.lng ?? null;
    }

    // After the visit the doctor no longer sees where the patient lives, here
    // or in the patient's earlier completed visits. Those are returned twice
    // (under the patient and as previousBookings), so both copies are covered.
    const previousBookings = booking.patient?.doctorBookings?.map(hidePatientLocationIfCompleted);
    const instant = (await instantTags([booking.id])).get(booking.id) ?? null;
    return hidePatientLocationIfCompleted({
      ...booking,
      instant,
      prescriptionUrl,
      walletAmount: Number(serviceBooking?.walletAmount ?? 0),
      billing,
      amountDue: billing?.amountDue ?? (booking.isPaid || booking.paymentStatus === PaymentStatus.PAID || booking.paymentStatus === PaymentStatus.REFUNDED
        ? 0
        : Math.max(0, Number(booking.amount) - Number(serviceBooking?.walletAmount ?? 0))),
      patient: booking.patient ? { ...booking.patient, doctorBookings: previousBookings ?? [] } : booking.patient,
      location: lat != null && lng != null ? { lat, lng } : null,
      startLocationLat: lat,
      startLocationLng: lng,
      isRepeated,
      previousBookings
    });
  }

  static async updateBookingStatus(staffId: string, bookingId: string, status: BookingStatus, reason?: string) {
    // Check ownership
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      include: { patient: true }
    });
    if (!booking) throw new Error('Booking not found');
    if (status === BookingStatus.ACCEPTED) {
      assertDoctorBookingAcceptable(booking.status, booking.scheduledAt);
      await assertTakingNewWork({ staffProfileId: staffId });
    }
    if (status === BookingStatus.CANCELLED) assertProviderMayChangeBooking(booking.status, 'cancel');

    // When a doctor cancels/rejects, don't kill the booking — release it back to
    // the pool (PENDING, unassigned) so the patient can reassign and wait for
    // another professional.
    if (status === BookingStatus.CANCELLED) {
      await releaseBooking(bookingId);
      if (booking.patient?.userId) {
        await PushNotificationService.sendToUser(
          booking.patient.userId,
          'Finding you another professional',
          'Your professional could not take this booking. We are looking for another one for you.'
        ).catch(err => logger.error(`Failed to send release notification to user:`, err));
      }
      return prisma.doctorBooking.findUnique({ where: { id: bookingId } });
    }

    let updated;
    if (status === BookingStatus.COMPLETED) {
      await this.assertPaidForCompletion(booking);
      await assertAttendanceComplete(bookingId);
      // No OTP on this path: completing needs the completion OTP already verified.
      await assertCompletionOtpVerified(bookingId);
    }
    if (status === BookingStatus.ACCEPTED) {
      // Recheck in the write so an expiring or changed request cannot be accepted.
      const result = await prisma.doctorBooking.updateMany({
        where: { id: bookingId, doctor: { staffProfileId: staffId }, status: BookingStatus.PENDING, scheduledAt: { gt: new Date() } },
        data: { status },
      });
      if (result.count !== 1) throw new Error('This request has expired or is no longer available.');
      updated = await prisma.doctorBooking.findUniqueOrThrow({ where: { id: bookingId } });
    } else {
      updated = await prisma.doctorBooking.update({ where: { id: bookingId }, data: { status } });
    }

    await syncBookingStatus(bookingId, status);

    // Dispatch real push notification to the patient
    if (booking.patient && booking.patient.userId) {
      const isApproved = status === BookingStatus.ACCEPTED;
      const title = isApproved ? 'Booking Approved' : 'Booking Update';
      const body = isApproved
        ? 'Your booking request has been approved by the professional.'
        : 'Your booking status has been updated.';

      await PushNotificationService.sendToUser(booking.patient.userId, title, body).catch(err =>
        logger.error(`Failed to send status update notification to user:`, err)
      );
    }

    return updated;
  }

  static async startBooking(staffId: string, bookingId: string) {
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      include: { patient: true }
    });
    if (!booking) throw new Error('Booking not found');

    if (booking.status !== BookingStatus.ACCEPTED) {
      throw new Error(`Cannot start booking in status: ${booking.status}`);
    }

    // DISABLED ON PURPOSE: providers (all roles) may accept or start any booking
    // even while another one is still ongoing. This was the only place the
    // "one ongoing visit at a time" rule was enforced. To turn it back on,
    // uncomment the block below.
    //
    // // Ensure the doctor doesn't already have an active booking
    // const activeBooking = await prisma.doctorBooking.findFirst({
    //   where: {
    //     doctor: { staffProfileId: staffId },
    //     status: { in: [BookingStatus.IN_PROGRESS, BookingStatus.ON_THE_WAY, BookingStatus.ARRIVED] }
    //   }
    // });
    //
    // if (activeBooking && activeBooking.id !== bookingId) {
    //   throw new Error('Finish your current visit before starting this one.');
    // }

    const newStatus = booking.consultationType === ConsultationType.VIDEO ? BookingStatus.IN_PROGRESS : BookingStatus.ON_THE_WAY;
    await prisma.doctorBooking.update({
      where: { id: bookingId },
      data: { status: newStatus }
    });

    await syncBookingStatus(bookingId, newStatus);

    // Dispatch push notification to patient
    if (booking.patient && booking.patient.userId) {
      await PushNotificationService.sendToUser(
        booking.patient.userId,
        'Professional is On the Way',
        'The healthcare professional has started your booking and is on the way.'
      ).catch(err => logger.error(`Failed to send startBooking notification:`, err));
    }

    return this.logBookingTimeline(staffId, bookingId, 'STARTED');
  }

  static async reachedBooking(staffId: string, bookingId: string, metadata?: any) {
    await this.assertAcceptedVisit(staffId, bookingId);
    await prisma.doctorBooking.update({
      where: { id: bookingId },
      data: { status: BookingStatus.ARRIVED }
    });
    await syncBookingStatus(bookingId, BookingStatus.ARRIVED);
    return this.logBookingTimeline(staffId, bookingId, 'LOCATION_REACHED_MARKED', metadata);
  }

  static async checkupComplete(staffId: string, bookingId: string, metadata?: any) {
    await this.assertAcceptedVisit(staffId, bookingId);
    await prisma.doctorBooking.update({
      where: { id: bookingId },
      data: { status: BookingStatus.IN_PROGRESS }
    });
    await syncBookingStatus(bookingId, BookingStatus.IN_PROGRESS);
    return this.logBookingTimeline(staffId, bookingId, 'CHECKUP_COMPLETED_MARKED', metadata);
  }

  private static async assertAcceptedVisit(staffId: string, bookingId: string) {
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      select: { status: true },
    });
    if (!booking) throw new NotFoundError('Booking not found');
    if (![BookingStatus.ACCEPTED, BookingStatus.ON_THE_WAY, BookingStatus.ARRIVED, BookingStatus.IN_PROGRESS].includes(booking.status as any)) {
      throw new ForbiddenError('Accept this booking before updating the visit.');
    }
  }

  static async logBookingTimeline(staffId: string, bookingId: string, status: string, metadata?: any) {
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      include: { patient: true }
    });
    if (!booking) throw new Error('Booking not found');

    if (status === 'CALL_ONGOING') await this.assertAcceptedVisit(staffId, bookingId);

    const timeline = await prisma.doctorBookingTimeline.create({
      data: {
        bookingId,
        status,
        metadata: metadata ? JSON.stringify(metadata) : null,
      }
    });

    // Send notifications to patient for reached/completed events
    if (booking.patient && booking.patient.userId) {
      if (status === 'LOCATION_REACHED_MARKED') {
        await PushNotificationService.sendToUser(
          booking.patient.userId,
          'Professional Arrived',
          'The healthcare professional has reached your location.'
        ).catch(err => logger.error(`Failed to send reached notification:`, err));
      } else if (status === 'CHECKUP_COMPLETED_MARKED') {
        await PushNotificationService.sendToUser(
          booking.patient.userId,
          'Checkup Completed',
          'Your health checkup has been completed successfully.'
        ).catch(err => logger.error(`Failed to send checkup complete notification:`, err));
      }
    }

    return timeline;
  }

  static async requestBookingCloseOtp(staffId: string, bookingId: string) {
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      include: { patient: true }
    });
    if (!booking) throw new Error('Booking not found');

    await this.assertPaidForCompletion(booking);
    if ([BookingStatus.PENDING, BookingStatus.CANCELLED].includes(booking.status as any)) {
      throw new Error('Accept and complete this visit before requesting a closing OTP');
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString(); // 4 digit OTP
    await prisma.doctorBooking.update({
      where: { id: bookingId },
      data: { completionOtp: otp }
    });

    if (booking.patient && booking.patient.userId) {
      await PushNotificationService.sendToUser(
        booking.patient.userId,
        'Booking Close OTP',
        `Your OTP to close the booking is ${otp}. Please share this with the professional.`
      ).catch(err => logger.error(`Failed to send OTP notification:`, err));
    }

    return { message: 'OTP sent to patient (mocked)', otp };
  }

  private static async assertVideoConsultationBegan(booking: { id: string; status: BookingStatus }) {
    if (booking.status !== BookingStatus.ACCEPTED) return;
    const called = await prisma.doctorBookingTimeline.count({
      where: { bookingId: booking.id, status: 'CALL_ONGOING' },
    });
    if (called === 0) throw new Error('Start the video consultation before closing this booking.');
  }

  static async closeBooking(staffId: string, bookingId: string, otp?: string) {
    // Only the doctor on the booking may close it — closing pays them.
    const booking = await prisma.doctorBooking.findFirst({
      where: { id: bookingId, doctor: { staffProfileId: staffId } },
      include: { patient: true }
    });

    if (!booking) throw new Error('Booking not found');

    await this.assertPaidForCompletion(booking);
    if ([BookingStatus.PENDING, BookingStatus.CANCELLED].includes(booking.status as any)) {
      throw new Error('This booking cannot be closed');
    }

    if (booking.consultationType === ConsultationType.VIDEO) {
      // No patient at a door to read out an OTP. Closing still pays the doctor,
      // so the consultation must really have begun.
      await this.assertVideoConsultationBegan(booking);
    } else if (!booking.completionOtp || booking.completionOtp !== otp) {
      throw new Error('Invalid or expired OTP');
    }

    // A multi-day plan cannot be closed with a single OTP — every day's
    // attendance must be verified first (the per-day flow auto-completes it).
    await assertAttendanceComplete(bookingId);

    const updated = await prisma.doctorBooking.update({
      where: { id: bookingId },
      data: { status: BookingStatus.COMPLETED }
    });

    await syncBookingStatus(bookingId, BookingStatus.COMPLETED);

    // Only closing the booking credits the doctor's fee. The patient's
    // full booking total stays separate from this idempotent wallet earning.
    await WalletService.creditEarning({
      ownerType: 'STAFF',
      ownerId: staffId,
      amount: booking.doctorFee ?? booking.amount,
      domain: 'DOCTOR_BOOKING',
      refId: bookingId,
    });

    await this.logBookingTimeline(staffId, bookingId, 'CLOSED');

    if (booking?.patient && booking.patient.userId) {
      await PushNotificationService.sendToUser(
        booking.patient.userId,
        'Booking Closed',
        'Your booking has been closed successfully. Thank you for choosing Docnity.'
      ).catch(err => logger.error(`Failed to send close booking notification:`, err));
    }

    return updated;
  }

  static async getBookingStatus(staffId: string, bookingId: string) {
    const booking = await prisma.doctorBooking.findFirst({ where: { id: bookingId, doctor: { staffProfileId: staffId } } });
    if (!booking) throw new Error('Booking not found');

    const timelines = await prisma.doctorBookingTimeline.findMany({
      where: { bookingId },
      orderBy: { createdAt: 'desc' }
    });

    return { bookingStatus: booking.status, timelines };
  }

  static async getBookingSummary(staffId: string, bookingId: string) {
    return await this.getBookingDetails(staffId, bookingId);
  }

  static async getOngoingBooking(staffId: string) {
    return await prisma.doctorBooking.findFirst({
      where: { doctor: { staffProfileId: staffId }, status: BookingStatus.IN_PROGRESS },
      include: {
        consultationSummary: true,
        timelines: { orderBy: { createdAt: 'desc' }, take: 1 }
      }
    });
  }

  static async getUserBookings(staffId: string, userId: string) {
    return await prisma.doctorBooking.findMany({
      where: { doctor: { staffProfileId: staffId }, patient: { userId } },
      orderBy: { createdAt: 'desc' }
    });
  }

  private static formatConsultationResponse(consultation: any) {
    if (!consultation) return null;
    let parsedAttachments = null;
    if (consultation.attachments) {
      try { parsedAttachments = JSON.parse(consultation.attachments); } catch (e) { }
    }

    return {
      id: consultation.id,
      bookingId: consultation.bookingId,
      isCompleted: consultation.isCompleted,
      incompleteReason: consultation.incompleteReason,
      vitals: {
        bloodPressure: consultation.vitalsBloodPressure,
        bloodSugar: consultation.vitalsBloodSugar,
        heartRate: consultation.vitalsHeartRate,
        oxygenLevel: consultation.vitalsOxygenLevel,
        temperature: consultation.vitalsTemperature,
        weight: consultation.vitalsWeight,
        other: consultation.vitalsOther,
      },
      summary: consultation.summary,
      doctorNote: consultation.doctorNote,
      diagnosis: consultation.diagnosis,
      followUpRequired: consultation.followUpRequired,
      nextVisitDate: consultation.nextVisitDate,
      followUpNotes: consultation.followUpNotes,
      prescriptionUrl: consultation.prescriptionUrl,
      attachments: parsedAttachments,
      medications: consultation.medications || [],
      createdAt: consultation.createdAt,
      updatedAt: consultation.updatedAt,
    };
  }

  private static async assertPaidForCompletion(booking: { id: string; isPaid: boolean }) {
    await ProviderCollectionService.assertSettled('DOCTOR', booking.id);
    if (booking.isPaid) return;
    // Doctor visits also have a ServiceBooking payment record. Repair a
    // payment sync interrupted after collection before rejecting completion.
    const payment = await prisma.serviceBooking.findUnique({
      where: { id: booking.id }, select: { isPaid: true, paymentStatus: true },
    });
    if (!payment?.isPaid || payment.paymentStatus !== PaymentStatus.PAID) {
      throw new Error('Cannot complete an unpaid booking');
    }
    await prisma.doctorBooking.update({
      where: { id: booking.id }, data: { isPaid: true, paymentStatus: PaymentStatus.PAID },
    });
    booking.isPaid = true;
  }

  /**
   * Submit or draft-save a consultation summary.
   * - isSubmit=false (default): Saves as a draft. Does NOT change booking status.
   * - isSubmit=true + isCompleted=true: Saves the final summary; closing OTP finalizes and pays the visit.
   * - isSubmit=true + isCompleted=false: Marks booking CANCELLED (incomplete consultation).
   *
   * Supports: vitals, medications, measures/attachments, follow-up scheduling, doctor notes.
   */
  static async submitConsultation(staffId: string, bookingId: string, data: any, isSubmit: boolean = false) {
    const booking = await prisma.doctorBooking.findFirst({ where: { id: bookingId, doctor: { staffProfileId: staffId } } });
    if (!booking) throw new Error('Booking not found');

    // Prevent re-submission on already finalized bookings
    const finalStatuses: BookingStatus[] = [BookingStatus.CANCELLED, BookingStatus.PENDING];
    if (isSubmit && finalStatuses.includes(booking.status)) {
      throw new Error(`Booking is ${booking.status}. Cannot submit consultation.`);
    }

    if (isSubmit && data.isCompleted) await this.assertPaidForCompletion(booking);

    // A lost response can leave the booking completed while the app still
    // shows the final button. Return the saved result and repair an interrupted
    // payout using the same idempotent earning reference.
    if (booking.status === BookingStatus.COMPLETED) {
      if (!isSubmit || !data.isCompleted) throw new Error('Booking is COMPLETED. Cannot edit consultation.');
      await syncBookingStatus(bookingId, BookingStatus.COMPLETED);
      await WalletService.creditEarning({
        ownerType: 'STAFF', ownerId: staffId, amount: booking.doctorFee ?? booking.amount,
        domain: 'DOCTOR_BOOKING', refId: bookingId,
      });
      const saved = await prisma.consultationSummary.findUnique({ where: { bookingId }, include: { medications: true } });
      return { draft: false, consultation: this.formatConsultationResponse(saved) };
    }

    // Submitting a visit as not completed cancels it, which a doctor may no
    // longer do once they accepted it.
    if (isSubmit && !data.isCompleted) {
      assertProviderMayChangeBooking(booking.status, 'cancel');
    }

    const previous = await prisma.consultationSummary.findUnique({
      where: { bookingId }, select: { prescriptionUrl: true },
    });

    const upsertData: any = {
      isCompleted: data.isCompleted ?? true,
      incompleteReason: data.incompleteReason || null,
      vitalsBloodPressure: data.vitals?.bloodPressure || null,
      vitalsBloodSugar: data.vitals?.bloodSugar || null,
      vitalsHeartRate: data.vitals?.heartRate || null,
      vitalsOxygenLevel: data.vitals?.oxygenLevel || null,
      vitalsOther: data.vitals?.other || null,
      vitalsTemperature: data.vitals?.temperature || null,
      vitalsWeight: data.vitals?.weight || null,
      summary: data.summary || null,
      doctorNote: data.doctorNote || null,
      diagnosis: data.diagnosis || null,
      followUpRequired: data.followUpRequired ?? false,
      nextVisitDate: data.nextVisitDate ? new Date(data.nextVisitDate) : null,
      followUpNotes: data.followUpNotes || null,
      // The summary and medication steps save drafts with an empty link. Keep
      // the stored PDF then, so stepping back and forth does not orphan it;
      // a final submit (or a new link) replaces it.
      prescriptionUrl: data.prescriptionUrl || (isSubmit ? null : previous?.prescriptionUrl ?? null),
      attachments: data.attachments ? JSON.stringify(data.attachments) : null,
    };

    const summary = await prisma.consultationSummary.upsert({
      where: { bookingId },
      update: upsertData,
      create: { ...upsertData, bookingId }
    });

    // Each regenerated prescription is a new S3 object. Once the stored one is
    // replaced or cleared it is unreferenced, so remove it instead of letting
    // edits pile up copies in the bucket. Best-effort; never fails the save.
    const oldKey = prescriptionKey(previous?.prescriptionUrl);
    if (oldKey && oldKey !== prescriptionKey(upsertData.prescriptionUrl)) {
      // Loaded lazily: the storage client is only needed on this path.
      const { UploadsService } = await import('../../uploads/uploads.service');
      await UploadsService.deleteFiles([oldKey]);
    }

    // Upsert medications: delete old then recreate
    if (data.medications && Array.isArray(data.medications)) {
      await prisma.medication.deleteMany({ where: { consultationSummaryId: summary.id } });
      if (data.medications.length > 0) {
        await prisma.medication.createMany({
          data: data.medications.map((med: any) => ({
            consultationSummaryId: summary.id,
            medicineName: med.medicineName,
            dose: med.dose || '',
            duration: med.duration || '',
            frequency: med.frequency || '',
            instructions: med.instructions || null,
            beforeAfterFood: med.beforeAfterFood || null,
          }))
        });
      }
    }

    // === DRAFT SAVE: Just persist the data without changing booking status ===
    if (!isSubmit) {
      await this.logBookingTimeline(staffId, bookingId, 'CONSULTATION_DRAFT_SAVED');
      const savedSummary = await prisma.consultationSummary.findUnique({
        where: { id: summary.id },
        include: { medications: true }
      });
      return { draft: true, consultation: this.formatConsultationResponse(savedSummary) };
    }

    // === FINAL SUBMIT ===
    if (data.isCompleted) {
      // Block completion while any daily attendance OTP is still unverified.
      await assertAttendanceComplete(bookingId);

      // Clinical submission is ready, but the visit and its payout remain
      // pending until the patient verifies the closing OTP in closeBooking.
      await this.logBookingTimeline(staffId, bookingId, 'CONSULTATION_SUBMITTED_COMPLETED');
    } else {
      // Incomplete consultation: doctor marked it as not completed
      await prisma.doctorBooking.update({
        where: { id: bookingId },
        data: { status: BookingStatus.CANCELLED }
      });
      await syncBookingStatus(bookingId, BookingStatus.CANCELLED);
      await this.logBookingTimeline(staffId, bookingId, 'CONSULTATION_SUBMITTED_INCOMPLETE', data.incompleteReason);
    }

    // Return the final saved consultation with medications
    const finalSummary = await prisma.consultationSummary.findUnique({
      where: { id: summary.id },
      include: { medications: true }
    });

    return { draft: false, consultation: this.formatConsultationResponse(finalSummary) };
  }

  /**
   * Get the consultation draft/summary for a booking.
   * Returns the saved consultation data with medications so the app can resume editing.
   */
  static async getConsultationDraft(staffId: string, bookingId: string) {
    const booking = await prisma.doctorBooking.findFirst({ where: { id: bookingId, doctor: { staffProfileId: staffId } } });
    if (!booking) throw new Error('Booking not found');

    const consultation = await prisma.consultationSummary.findUnique({
      where: { bookingId },
      include: { medications: true }
    });

    return {
      exists: !!consultation,
      bookingStatus: booking.status,
      consultation: this.formatConsultationResponse(consultation) || null,
    };
  }

  static async getWalletDetails(userId: string) {
    const staff = await prisma.staffProfile.findUnique({
      where: { userId }
    });
    if (!staff) throw new Error('Staff profile not found');
    const staffId = staff.id;

    // Aggregate weekly earnings (simplified for now)
    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);

    const weeklyTransactions = await prisma.walletTransaction.findMany({
      where: {
        staffProfileId: staffId,
        type: TransactionType.EARNING,
        status: TransactionStatus.COMPLETED,
        createdAt: { gte: oneWeekAgo }
      },
      select: { amount: true, createdAt: true }
    });

    // Group by day 0-6
    const graphData = [0, 0, 0, 0, 0, 0, 0];
    weeklyTransactions.forEach(t => {
      const dayIndex = t.createdAt.getDay(); // 0 is Sunday
      graphData[dayIndex] += Number(t.amount);
    });

    const recentTransactions = await prisma.walletTransaction.findMany({
      where: { staffProfileId: staffId },
      orderBy: { createdAt: 'desc' },
      take: 10
    });

    const allTransactions = await prisma.walletTransaction.findMany({
      where: { staffProfileId: staffId }
    });

    let totalBalance = 0;
    let availableToWithdraw = 0;

    allTransactions.forEach(t => {
      const amt = Number(t.amount);
      if (t.type === TransactionType.EARNING || t.type === TransactionType.BONUS) {
        totalBalance += amt;
        if (t.status === TransactionStatus.COMPLETED) {
          availableToWithdraw += amt;
        }
      } else if (t.type === TransactionType.DEDUCTION || t.type === TransactionType.WITHDRAWAL) {
        totalBalance -= amt;
        if (t.status === TransactionStatus.COMPLETED) {
          availableToWithdraw -= amt;
        }
      }
    });

    return {
      totalBalance,
      availableToWithdraw,
      weeklyGraph: graphData,
      recentTransactions
    };
  }

  static async getWalletTransactions(userId: string, page: number = 1, limit: number = 20) {
    const staff = await prisma.staffProfile.findUnique({
      where: { userId }
    });
    if (!staff) throw new Error('Staff profile not found');
    const staffId = staff.id;
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      prisma.walletTransaction.findMany({
        where: { staffProfileId: staffId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          booking: {
            select: { id: true, serviceType: true, amount: true }
          },
          doctorBooking: {
            select: { id: true, consultationType: true, amount: true }
          }
        }
      }),
      prisma.walletTransaction.count({
        where: { staffProfileId: staffId }
      })
    ]);

    return {
      data: transactions.map(withEntryText),
      meta: { total, page, limit }
    };
  }

  /** Delegates to WalletService so all withdrawals share one hold-and-settle path. */
  static async withdrawWallet(staffId: string, amount: number) {
    const staff = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      select: { userId: true },
    });
    if (!staff) throw new NotFoundError('Staff not found');
    return WalletService.requestWithdrawal(staff.userId, amount);
  }

  static async getAvailability(staffId: string) {
    // Availability repeats weekly, so a row whose first date has passed still
    // applies; listing only future dates hid weekly availability after a week.
    const rows = await prisma.doctorAvailability.findMany({
      where: { doctorProfile: { staffProfileId: staffId } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
    return rows.map((r) => ({ ...r, dayOfWeek: isoWeekday(r.date) }));
  }

  static async addAvailability(staffId: string, data: any) {
    const profile = await prisma.staffProfile.findUnique({ where: { id: staffId }, include: { doctorProfile: true } });
    if (!profile?.doctorProfile) throw new Error('Doctor profile not found');
    const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!timePattern.test(data.startTime) || !timePattern.test(data.endTime) || data.startTime >= data.endTime) {
      throw new BadRequestError('Provide valid start and end times with end after start.');
    }
    const date = new Date(new Date().toISOString().slice(0, 10));
    if (data.dayOfWeek !== undefined) {
      if (!Number.isInteger(data.dayOfWeek) || data.dayOfWeek < 1 || data.dayOfWeek > 7) {
        throw new BadRequestError('dayOfWeek must be between 1 and 7.');
      }
      date.setUTCDate(date.getUTCDate() + (data.dayOfWeek % 7 - date.getUTCDay() + 7) % 7);
    } else if (data.date) {
      date.setTime(new Date(data.date).getTime());
    }
    if (Number.isNaN(date.getTime())) throw new BadRequestError('Invalid availability date.');
    // Availability repeats weekly, so overlap is checked against every row on
    // the same weekday, not only the same date.
    const overlap = (await prisma.doctorAvailability.findMany({
      where: { doctorProfileId: profile.doctorProfile.id,
        startTime: { lt: data.endTime }, endTime: { gt: data.startTime } }
    })).find((r) => isoWeekday(r.date) === isoWeekday(date));
    if (overlap) throw new BadRequestError('This slot overlaps existing availability.');
    return prisma.doctorAvailability.create({
      data: {
        doctorProfileId: profile.doctorProfile.id,
        date,
        startTime: data.startTime,
        endTime: data.endTime,
        isAvailable: data.isAvailable !== undefined ? data.isAvailable : true
      }
    });
  }

  static async deleteAvailability(staffId: string, availabilityId: string) {
    const profile = await prisma.staffProfile.findUnique({ where: { id: staffId }, include: { doctorProfile: true } });
    if (!profile?.doctorProfile) throw new Error('Doctor profile not found');
    return prisma.doctorAvailability.deleteMany({
      where: { id: availabilityId, doctorProfileId: profile.doctorProfile.id }
    });
  }

  static async getProfile(staffId: string) {
    const staff = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      include: {
        user: { select: { name: true, email: true, phone: true } },
        doctorProfile: {
          include: { speciality: true, symptoms: true }
        },
        educations: true,
        documents: true,
        profileEditRequests: { where: { status: ReviewStatus.PENDING } }
      }
    });
    return staff;
  }

  static async editPublicProfile(staffId: string, data: any) {
    if (['consultationFee', 'homeConsultationFee', 'videoConsultationFee', 'platformCommission', 'homePlatformCommission', 'videoPlatformCommission'].some(key => data[key] !== undefined)) {
      throw new BadRequestError('Use Consultation fees to request a fee update for admin approval.');
    }
    if (data.specialityId) {
      const exists = await prisma.speciality.findUnique({ where: { id: data.specialityId } });
      if (!exists) throw new Error('Provided speciality does not exist');
    }

    if (data.symptomIds && Array.isArray(data.symptomIds) && data.symptomIds.length > 0) {
      const validSymptoms = await prisma.symptom.findMany({ where: { id: { in: data.symptomIds } } });
      if (validSymptoms.length !== data.symptomIds.length) {
        throw new Error('One or more provided symptoms do not exist');
      }
    }

    const dobValue = data.dob ? new Date(data.dob) : undefined;
    return prisma.staffProfile.update({
      where: { id: staffId },
      data: {
        bio: data.bio !== undefined ? data.bio : undefined,
        profilePicUrl: data.profilePicUrl !== undefined ? data.profilePicUrl : undefined,
        dob: dobValue !== undefined ? dobValue : undefined,
        gender: data.gender !== undefined ? data.gender : undefined,
        addressLabel: data.addressLabel !== undefined ? data.addressLabel : undefined,
        addressText: data.addressText !== undefined ? data.addressText : undefined,
        doctorProfile: {
          update: {
            experienceYears: data.experienceYears !== undefined ? data.experienceYears : undefined,
            specialityId: data.specialityId !== undefined ? data.specialityId : undefined,
            languages: data.languages !== undefined ? data.languages : undefined,
            medicalCouncilRegNo: data.medicalCouncilRegNo !== undefined ? data.medicalCouncilRegNo : undefined,
            clinicName: data.clinicName !== undefined ? data.clinicName : undefined,
            symptoms: data.symptomIds !== undefined ? { set: data.symptomIds.map((id: string) => ({ id })) } : undefined,
          }
        }
      },
      include: { doctorProfile: true }
    });
  }

  static async editProfileSettings(staffId: string, data: any) {
    const updateData: any = {};
    if (data.isOnline !== undefined) updateData.isOnline = data.isOnline;

    const doctorProfileUpdate: any = {};
    if (data.consultationVideo !== undefined) doctorProfileUpdate.consultationVideo = data.consultationVideo;
    if (data.consultationHome !== undefined) doctorProfileUpdate.consultationHome = data.consultationHome;
    if (data.workingHoursStart !== undefined) doctorProfileUpdate.workingHoursStart = data.workingHoursStart;
    if (data.workingHoursEnd !== undefined) doctorProfileUpdate.workingHoursEnd = data.workingHoursEnd;
    if (data.slotDurationMinutes !== undefined) doctorProfileUpdate.slotDurationMinutes = data.slotDurationMinutes;
    if (data.symptomIds !== undefined) {
      doctorProfileUpdate.symptoms = { set: data.symptomIds.map((id: string) => ({ id })) };
    }

    if (Object.keys(doctorProfileUpdate).length > 0) {
      updateData.doctorProfile = { update: doctorProfileUpdate };
    }

    return prisma.staffProfile.update({
      where: { id: staffId },
      data: updateData,
      include: { doctorProfile: true }
    });
  }

  static async getToggleStatus(staffId: string) {
    const staff = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      include: { doctorProfile: true }
    });

    if (!staff) {
      throw new NotFoundError('Staff profile not found');
    }

    // Doctors created before the DoctorProfile row existed (seeds, partial
    // registrations) must still be able to read their availability instead of
    // getting a hard error on every dashboard load.
    return {
      isOnline: staff.isOnline,
      consultationVideo: staff.doctorProfile?.consultationVideo ?? false,
      consultationHome: staff.doctorProfile?.consultationHome ?? false,
      latitude: staff.latitude,
      longitude: staff.longitude
    };
  }

  static async toggleStatus(staffId: string, data: any) {
    const profile = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      select: {
        id: true,
        userId: true,
        verificationStatus: true,
        doctorProfile: { select: { id: true } }
      }
    });

    if (!profile) throw new NotFoundError('Staff profile not found');

    // An unpublished doctor cannot make themselves available again.
    if (data.isOnline === true) await assertTakingNewWork({ staffProfileId: staffId });

    // only approved doctors can go online
    if (data.isOnline === true && profile.verificationStatus !== VerificationStatus.APPROVED) {
      throw new Error(
        `Your profile is ${profile.verificationStatus.toLowerCase()}. You can go online once it is approved.`
      );
    }

    const consultationUpdate: { consultationVideo?: boolean; consultationHome?: boolean } = {};
    if (data.consultationVideo !== undefined) consultationUpdate.consultationVideo = data.consultationVideo;
    if (data.consultationHome !== undefined) consultationUpdate.consultationHome = data.consultationHome;

    const updateData: Prisma.StaffProfileUpdateInput = {
      isOnline: data.isOnline !== undefined ? data.isOnline : undefined,
      latitude: data.latitude !== undefined ? data.latitude : undefined,
      longitude: data.longitude !== undefined ? data.longitude : undefined,
    };

    // A nested `update` on a missing DoctorProfile row throws — upsert instead so
    // the toggle never fails for a doctor whose profile row was never created.
    if (Object.keys(consultationUpdate).length > 0) {
      updateData.doctorProfile = profile.doctorProfile
        ? { update: consultationUpdate }
        : { create: { ...consultationUpdate } };
    }

    const updatedProfile = await prisma.staffProfile.update({
      where: { id: staffId },
      data: updateData,
      include: { doctorProfile: true }
    });

    // Redis presence/geo is a cache, not the source of truth — the availability
    // flag is already committed above. These helpers log and return false on
    // failure rather than throwing, so a Redis outage can never turn a healthy
    // toggle into "Status Update Failed" for the doctor.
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
          timestamp: Date.now()
        });
      }
    } else if (data.isOnline === false) {
      presenceSynced = await markStaffOffline(profile.userId);
    }

    return {
      isOnline: updatedProfile.isOnline,
      consultationVideo: updatedProfile.doctorProfile?.consultationVideo ?? false,
      consultationHome: updatedProfile.doctorProfile?.consultationHome ?? false,
      latitude: updatedProfile.latitude,
      longitude: updatedProfile.longitude,
      // false => saved, but proximity dispatch is degraded until Redis recovers
      presenceSynced
    };
  }

  static async editPrivateProfile(staffId: string, data: any) {
    return prisma.profileEditRequest.create({
      data: {
        staffProfileId: staffId,
        requestedChanges: JSON.stringify(data)
      }
    });
  }

  /**
   * Approved reviews for the signed-in partner, plus the aggregate the profile
   * screen renders (average, total, per-star breakdown).
   *
   * Reviews are keyed on `staffProfileId`, so this serves every STAFF partner —
   * doctor, nurse and physiotherapist alike. The average is computed from the
   * approved rows rather than read off the denormalised `StaffProfile.rating`
   * column, which is only refreshed when a review is created; the column is the
   * fallback for the case where nothing has been approved yet.
   */
  static async getReviews(staffId: string, query: any = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const where = { staffProfileId: staffId, status: ReviewStatus.APPROVED } as const;

    const [reviews, agg, byStar, staff] = await Promise.all([
      prisma.review.findMany({
        where,
        include: { patient: { select: { user: { select: { name: true } } } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
      prisma.review.groupBy({ by: ['rating'], where, _count: { _all: true } }),
      prisma.staffProfile.findUnique({ where: { id: staffId }, select: { rating: true } }),
    ]);

    const total = agg._count._all;
    const distribution: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    for (const row of byStar) {
      if (row.rating >= 1 && row.rating <= 5) distribution[row.rating] = row._count._all;
    }

    const average = total > 0 ? Number(agg._avg.rating ?? 0) : Number(staff?.rating ?? 0);

    return {
      summary: {
        averageRating: Math.round(average * 10) / 10,
        totalReviews: total,
        distribution,
      },
      reviews: reviews.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.createdAt,
        patientName: r.patient?.user?.name ?? 'Patient',
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  static async initiateChat(staffId: string, patientId: string, referenceBookingId?: string) {
    // 1. Resolve staffProfileId (caller might pass StaffProfile.id or User.id)
    let resolvedStaffProfileId = staffId;
    const staff = await prisma.staffProfile.findFirst({
      where: { OR: [{ id: staffId }, { userId: staffId }] },
      select: { id: true }
    });
    if (staff) {
      resolvedStaffProfileId = staff.id;
    }

    // 2. Resolve patientProfileId (caller might pass PatientProfile.id, User.id, or a booking ID)
    let profile = await prisma.patientProfile.findUnique({
      where: { id: patientId },
      select: { id: true }
    });

    if (!profile) {
      profile = await prisma.patientProfile.findUnique({
        where: { userId: patientId },
        select: { id: true }
      });
    }

    const candidateBookingIds = [referenceBookingId, patientId].filter(Boolean) as string[];
    let contactBookingId = referenceBookingId;
    for (const bId of candidateBookingIds) {
      if (profile) break;
      const [nursingReq, serviceBooking, doctorBooking] = await Promise.all([
        prisma.nursingRequest.findUnique({ where: { id: bId }, select: { patientId: true } }),
        prisma.serviceBooking.findUnique({ where: { id: bId }, select: { patientId: true } }),
        prisma.doctorBooking.findUnique({ where: { id: bId }, select: { patientId: true } }),
      ]);
      const foundPid = nursingReq?.patientId ?? serviceBooking?.patientId ?? doctorBooking?.patientId;
      if (foundPid) {
        contactBookingId = bId;
        profile = await prisma.patientProfile.findUnique({
          where: { id: foundPid },
          select: { id: true }
        });
      }
    }

    if (!profile) {
      const user = await prisma.user.findUnique({
        where: { id: patientId },
        select: { id: true }
      });
      if (user) {
        profile = await prisma.patientProfile.create({
          data: { userId: user.id },
          select: { id: true }
        });
      }
    }

    if (!profile) {
      throw new NotFoundError('Patient profile not found');
    }

    const resolvedPatientProfileId = profile.id;
    if (contactBookingId) await assertProviderBookingContact(contactBookingId, resolvedPatientProfileId, resolvedStaffProfileId);
    if (!await hasActiveProviderChatRelationship(resolvedPatientProfileId, resolvedStaffProfileId)) throw new ForbiddenError(CHAT_LOCKED_REASON);

    let room = await prisma.chatRoom.findFirst({
      where: { staffProfileId: resolvedStaffProfileId, patientId: resolvedPatientProfileId }
    });
    if (!room) {
      room = await prisma.chatRoom.create({
        data: { staffProfileId: resolvedStaffProfileId, patientId: resolvedPatientProfileId }
      });
    }
    return room;
  }

  /**
   * Get chat inbox with production-grade filtering, search, and booking metadata.
   * 
   * Filters:
   *   ALL       – all chat threads
   *   UNREAD    – threads with unread messages
   *   BOOKED    – patients with an active/upcoming booking with this doctor
   *   HISTORY   – patients who only have past (completed/cancelled) bookings
   *   NO_BOOKINGS – patients with no bookings at all with this doctor
   *
   * Each thread includes:
   *   - Patient name, phone, avatar
   *   - Last message preview + timestamp
   *   - Unread count
   *   - Nearest FUTURE booking (if any) — so the doctor sees the next appointment at a glance
   *   - Most recent PAST booking (if no future booking exists) — for context
   *   - Online status of the patient (derived from last activity)
   */
  static async getInbox(staffId: string, filters: any) {
    const { filter = 'ALL', search, page = 1, limit = 20 } = filters;
    const skip = (Number(page) - 1) * Number(limit);
    const now = new Date();

    // These chat endpoints are shared by every STAFF partner (doctor, nurse,
    // physiotherapist). Doctors book through DoctorBooking; the home-visit
    // partners book through ServiceBooking, so the booking context attached to
    // each thread has to follow the staff type.
    const staff = await prisma.staffProfile.findUnique({
      where: { id: staffId },
      select: { id: true, staffType: true }
    });
    if (!staff) throw new NotFoundError('Staff profile not found');
    const isDoctor = staff.staffType === 'DOCTOR';
    const isNurse = staff.staffType === 'NURSE';

    const whereClause: Prisma.ChatRoomWhereInput = { staffProfileId: staffId };
    if (filter === 'UNREAD') {
      whereClause.unreadCountStaff = { gt: 0 };
    }

    const patientWhere: Prisma.PatientProfileWhereInput = {};
    if (search) {
      patientWhere.user = {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search, mode: 'insensitive' } }
        ]
      };
    }

    const doctorScope = { doctor: { staffProfileId: staffId } };
    const serviceScope = { staffId };
    const activeStatuses = { status: { notIn: [BookingStatus.COMPLETED, BookingStatus.CANCELLED] } };
    const closedStatuses = { status: { in: [BookingStatus.COMPLETED, BookingStatus.CANCELLED] } };

    if (filter === 'BOOKED') {
      if (isDoctor) {
        patientWhere.doctorBookings = { some: { ...doctorScope, ...activeStatuses } };
      } else if (isNurse) {
        patientWhere.OR = [
          { bookings: { some: { ...serviceScope, ...activeStatuses } } },
          { nursingRequests: { some: { nurseId: staffId, status: { notIn: [NursingRequestStatus.COMPLETED, NursingRequestStatus.CANCELLED] } } } }
        ];
      } else {
        patientWhere.bookings = { some: { ...serviceScope, ...activeStatuses } };
      }
    } else if (filter === 'HISTORY') {
      const scope = isDoctor ? doctorScope : serviceScope;
      const clause = {
        some: { ...scope, status: BookingStatus.COMPLETED },
        every: { ...scope, ...closedStatuses }
      };
      if (isDoctor) patientWhere.doctorBookings = clause;
      else patientWhere.bookings = clause;
    } else if (filter === 'NO_BOOKINGS') {
      if (isDoctor) patientWhere.doctorBookings = { none: doctorScope };
      else if (isNurse) {
        patientWhere.AND = [
          { bookings: { none: serviceScope } },
          { nursingRequests: { none: { nurseId: staffId } } }
        ];
      } else patientWhere.bookings = { none: serviceScope };
    }

    if (Object.keys(patientWhere).length > 0) {
      whereClause.patient = patientWhere;
    }

    // Nearest FUTURE booking (ascending by scheduledAt, take 1)
    const futureBookingInclude: any = isDoctor
      ? {
          doctorBookings: {
            where: { ...doctorScope, scheduledAt: { gte: now }, ...activeStatuses },
            orderBy: { scheduledAt: 'asc' as const },
            take: 1,
            select: {
              id: true,
              consultationType: true,
              scheduledAt: true,
              status: true,
              speciality: true,
            }
          }
        }
      : isNurse
      ? {
          bookings: {
            where: { ...serviceScope, scheduledAt: { gte: now }, ...activeStatuses },
            orderBy: { scheduledAt: 'asc' as const },
            take: 1,
            select: {
              id: true,
              serviceType: true,
              scheduledAt: true,
              status: true,
            }
          },
          nursingRequests: {
            where: { nurseId: staffId, scheduledAt: { gte: now }, status: { notIn: [NursingRequestStatus.COMPLETED, NursingRequestStatus.CANCELLED] } },
            orderBy: { scheduledAt: 'asc' as const },
            take: 1,
            select: {
              id: true,
              scheduledAt: true,
              status: true,
              nursingService: { select: { name: true, type: true } },
            }
          }
        }
      : {
          bookings: {
            where: { ...serviceScope, scheduledAt: { gte: now }, ...activeStatuses },
            orderBy: { scheduledAt: 'asc' as const },
            take: 1,
            select: {
              id: true,
              serviceType: true,
              scheduledAt: true,
              status: true,
            }
          }
        };

    const rooms: any[] = await prisma.chatRoom.findMany({
      where: whereClause,
      include: {
        patient: {
          select: {
            id: true,
            dob: true,
            gender: true,
            user: { select: { id: true, name: true, phone: true, lastActiveAt: true } },
            ...futureBookingInclude,
          }
        }
      },
      orderBy: { lastMessageTime: { sort: 'desc', nulls: 'last' } },
      skip,
      take: Number(limit)
    });

    const futureBookingsOf = (room: any): any[] => {
      if (isDoctor) return room.patient.doctorBookings ?? [];
      const sb = room.patient.bookings ?? [];
      const nr = (room.patient.nursingRequests ?? []).map((r: any) => ({
        id: r.id,
        serviceType: r.nursingService?.type || 'NURSE_VISIT',
        serviceName: r.nursingService?.name,
        scheduledAt: r.scheduledAt,
        status: r.status,
      }));
      return [...sb, ...nr].sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
    };

    // For rooms where there's no future booking, fetch the most recent past booking
    const roomsWithNoFutureBooking = rooms.filter(r => futureBookingsOf(r).length === 0);
    const pastBookingMap = new Map<string, any>();

    if (roomsWithNoFutureBooking.length > 0) {
      const patientIds = roomsWithNoFutureBooking.map(r => r.patient.id);
      let pastBookings: any[] = [];
      if (isDoctor) {
        pastBookings = await prisma.doctorBooking.findMany({
          where: { ...doctorScope, patientId: { in: patientIds } },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            patientId: true,
            consultationType: true,
            scheduledAt: true,
            status: true,
            speciality: true,
          }
        });
      } else if (isNurse) {
        const [sbList, nrList] = await Promise.all([
          prisma.serviceBooking.findMany({
            where: { ...serviceScope, patientId: { in: patientIds } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              patientId: true,
              serviceType: true,
              scheduledAt: true,
              status: true,
            }
          }),
          prisma.nursingRequest.findMany({
            where: { nurseId: staffId, patientId: { in: patientIds } },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              patientId: true,
              scheduledAt: true,
              status: true,
              nursingService: { select: { name: true, type: true } },
            }
          })
        ]);
        const mappedNr = nrList.map((r: any) => ({
          id: r.id,
          patientId: r.patientId,
          serviceType: r.nursingService?.type || 'NURSE_VISIT',
          serviceName: r.nursingService?.name,
          scheduledAt: r.scheduledAt,
          status: r.status,
        }));
        pastBookings = [...sbList, ...mappedNr].sort(
          (a, b) => new Date(b.scheduledAt).getTime() - new Date(a.scheduledAt).getTime()
        );
      } else {
        pastBookings = await prisma.serviceBooking.findMany({
          where: { ...serviceScope, patientId: { in: patientIds } },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            patientId: true,
            serviceType: true,
            scheduledAt: true,
            status: true,
          }
        });
      }
      for (const b of pastBookings) {
        if (!pastBookingMap.has(b.patientId)) {
          pastBookingMap.set(b.patientId, b);
        }
      }
    }

    const activePatients = await activeChatPatientIds(staffId, rooms.map(r=>r.patientId ?? r.patient.id));
    const processedRooms = rooms.map(r => {
      const doctorBookings = futureBookingsOf(r);
      const { doctorBookings: _d, bookings: _b, dob, ...patientData } = r.patient;

      // Calculate patient age from DOB
      let age: number | null = null;
      if (dob) {
        const diff = Date.now() - new Date(dob).getTime();
        age = Math.abs(new Date(diff).getUTCFullYear() - 1970);
      }

      // Determine if patient is "online" (active within last 5 minutes)
      const isPatientOnline = patientData.user.lastActiveAt
        ? (now.getTime() - new Date(patientData.user.lastActiveAt).getTime()) < 5 * 60 * 1000
        : false;

      // Pick nearest future booking, or fall back to most recent past booking
      const futureBooking = doctorBookings.length > 0 ? doctorBookings[0] : null;
      const pastBooking = pastBookingMap.get(r.patient.id) || null;

      return {
        roomId: r.id,
        canChat: activePatients.has(r.patientId ?? r.patient.id),
        chatLockReason: activePatients.has(r.patientId ?? r.patient.id) ? null : CHAT_LOCKED_REASON,
        lastMessage: r.lastMessage,
        lastMessageTime: r.lastMessageTime,
        unreadCount: r.unreadCountStaff,
        createdAt: r.createdAt,
        patient: {
          id: patientData.id,
          userId: patientData.user.id,
          name: patientData.user.name,
          phone: patientData.user.phone,
          avatar: null,
          gender: patientData.gender || null,
          age,
          isOnline: isPatientOnline,
        },
        nearestBooking: futureBooking || pastBooking,
        isFutureBooking: !!futureBooking,
      };
    });

    const total = await prisma.chatRoom.count({ where: whereClause });

    return {
      data: processedRooms,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      }
    };
  }

  /**
   * Get paginated chat messages for a room.
   * Automatically marks unread messages as read for the staff side.
   */
  static async getChatAccess(staffId: string, roomId: string) {
    const room = await prisma.chatRoom.findFirst({where:{id:roomId,staffProfileId:staffId}});
    if (!room) throw new NotFoundError('Chat room not found');
    const canChat = await hasActiveProviderChatRelationship(room.patientId, staffId);
    return {roomId,canChat,chatLockReason:canChat?null:CHAT_LOCKED_REASON};
  }

  static async getChatMessages(staffId: string, roomId: string, query: any = {}) {
    const room = await prisma.chatRoom.findFirst({ where: { id: roomId, staffProfileId: staffId } });
    if (!room) throw new Error('Chat room not found');

    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 50;
    const skip = (page - 1) * limit;

    // Reset unread count for staff
    await prisma.chatRoom.update({
      where: { id: roomId },
      data: { unreadCountStaff: 0 }
    });

    const [messages, total] = await Promise.all([
      prisma.chatMessage.findMany({
        where: { chatRoomId: roomId },
        orderBy: { createdAt: 'desc' }, // newest first for pagination
        skip,
        take: limit,
      }),
      prisma.chatMessage.count({ where: { chatRoomId: roomId } })
    ]);

    return {
      ...await this.getChatAccess(staffId, roomId),
      data: messages.reverse(), // Return in chronological order
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      }
    };
  }

  static async sendMessage(staffId: string, roomId: string, data: any) {
    const staff = await prisma.staffProfile.findUnique({where:{id:staffId}});
    const room = await prisma.chatRoom.findFirst({where:{id:roomId,staffProfileId:staffId}});
    if (!staff || !room) throw new NotFoundError('Chat room not found');
    const participants = await getRoomParticipants(roomId);
    if (!participants) throw new ForbiddenError(CHAT_LOCKED_REASON);
    return persistAndBroadcastMessage({roomId,senderId:staff.userId,senderRole:Role.STAFF,
      message:data.message??'',mediaUrl:data.mediaUrl,locationLat:data.locationLat,locationLng:data.locationLng,localId:data.localId,participants});
  }

  static async markMessageAsSeen(staffId: string, roomId: string, messageId: string) {
    const room = await prisma.chatRoom.findFirst({where:{id:roomId,staffProfileId:staffId},include:{patient:{select:{userId:true}},staffProfile:{select:{userId:true}}}});
    if (!room) throw new NotFoundError('Chat room not found');
    await markMessagesRead({roomId,userId:room.staffProfile.userId,role:Role.STAFF,messageIds:[messageId],
      participants:{staffUserId:room.staffProfile.userId,patientUserId:room.patient.userId}});
    return {success:true};
  }

  static async getChatUserDetails(staffId: string, patientId: string) {
    let patient = await prisma.patientProfile.findUnique({
      where: { id: patientId },
      include: {
        user: { select: { name: true, phone: true } },
        doctorBookings: {
          where: { doctor: { staffProfileId: staffId } },
          orderBy: { createdAt: 'desc' },
          take: 1
        }
      }
    });

    if (!patient) {
      patient = await prisma.patientProfile.findUnique({
        where: { userId: patientId },
        include: {
          user: { select: { name: true, phone: true } },
          doctorBookings: {
            where: { doctor: { staffProfileId: staffId } },
            orderBy: { createdAt: 'desc' },
            take: 1
          }
        }
      });
    }

    if (!patient) throw new Error('Patient not found');

    const { doctorBookings, ...patientData } = patient;

    let age = null;
    if (patient.dob) {
      const diff = Date.now() - new Date(patient.dob).getTime();
      age = Math.abs(new Date(diff).getUTCFullYear() - 1970);
    }

    return {
      ...patientData,
      age,
      recentBooking: doctorBookings && doctorBookings.length > 0 ? doctorBookings[0] : null
    };
  }

  static async deleteMessage(staffId: string, messageId: string) {
    const message = await prisma.chatMessage.findUnique({ where: { id: messageId }, include: { chatRoom: true } });
    if (!message || message.chatRoom.staffProfileId !== staffId) throw new Error('Message not found or unauthorized');

    return prisma.chatMessage.update({
      where: { id: messageId },
      data: { isDeleted: true, message: 'This message was deleted', mediaUrl: null }
    });
  }

  // Device Token Registration
  static async registerDeviceToken(userId: string, fcmToken: string, deviceType?: string) {
    // Upsert the token for this user so we don't create duplicates
    const existing = await prisma.deviceToken.findUnique({
      where: { token: fcmToken }
    });

    if (existing) {
      if (existing.userId !== userId) {
        // Transfer token ownership if it was bound to another user (e.g. login on same device)
        return prisma.deviceToken.update({
          where: { token: fcmToken },
          data: { userId, deviceType }
        });
      }
      return existing; // Already registered
    }

    return prisma.deviceToken.create({
      data: {
        userId,
        token: fcmToken,
        deviceType,
      }
    });
  }
}

import { Role, ConsultationType, BookingMode, BookingStatus, StaffType, VerificationStatus, PaymentStatus, PaymentMethod } from '@prisma/client';
import { BookingRefundService } from '../payments/booking-refund.service';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { AppError } from '../../utils/errors';
import { PushNotificationService } from '../../utils/push-notification';
import { syncBookingStatus } from '../../utils/booking-sync.util';
import ServiceabilityService from '../locations/serviceability.service';
import { notifyBookingCancelled, notifyBookingRescheduled } from '../../utils/booking-lifecycle-notify';
import { PatientWalletService } from '../patientWallet/patient-wallet.service';
import { BookingPaymentService } from '../bookings/booking-payment.service';
import { onBookingCreated as leadsOnBookingCreated } from '../crm/lead-capture.service';
import { consultationPrice, doctorPrice, withPatientPrice } from './doctor-pricing';
import { assertProviderAvailableForBookingRequest, takingNewWork } from '../providers/provider-status';
import { assertProviderMayChangeBooking } from '../../utils/provider-booking-rules';
import { serializableTransaction } from '../../utils/serializable-transaction';
import { freeSlots, isoWeekday, isSlotFree, SlotTakenError, toIst, weeklyAvailabilityFor } from './doctor-slots.service';

export class DoctorService {
  /**
   * Fetch all specialities from the database
   */
  static async getSpecialities() {
    return await prisma.speciality.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * One speciality with its full landing-page content.
   *
   * Accepts an id or a name so the app can navigate from a tile (which carries
   * the name) without a second lookup.
   */
  static async getSpecialityDetail(idOrName: string) {
    const byId = await prisma.speciality.findUnique({ where: { id: idOrName } }).catch(() => null);
    if (byId) return byId;

    const byName = await prisma.speciality.findFirst({
      where: { name: { equals: idOrName, mode: 'insensitive' } },
    });
    if (!byName) throw new AppError('Speciality not found', 404);
    return byName;
  }

  /**
   * Fetch all symptoms from the database
   */
  static async getSymptoms() {
    return await prisma.symptom.findMany({
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Update doctor specific app settings and toggles
   */
  static async updateSettings(userId: string, data: {
    isOnline?: boolean;
    consultationVideo?: boolean;
    consultationHome?: boolean;
    specialityId?: string;
    symptomIds?: string[];
    workingHoursStart?: string;
    workingHoursEnd?: string;
    slotDurationMinutes?: number;
  }) {
    const staffProfile = await prisma.staffProfile.findUnique({
      where: { userId },
    });

    if (!staffProfile || staffProfile.staffType !== StaffType.DOCTOR) {
      throw new AppError('Only doctors can update these settings', 403);
    }

    const updateData: any = {};
    if (data.isOnline !== undefined) updateData.isOnline = data.isOnline;

    const dpUpdate: any = {};
    if (data.consultationVideo !== undefined) dpUpdate.consultationVideo = data.consultationVideo;
    if (data.consultationHome !== undefined) dpUpdate.consultationHome = data.consultationHome;
    if (data.workingHoursStart !== undefined) dpUpdate.workingHoursStart = data.workingHoursStart;
    if (data.workingHoursEnd !== undefined) dpUpdate.workingHoursEnd = data.workingHoursEnd;
    if (data.slotDurationMinutes !== undefined) dpUpdate.slotDurationMinutes = data.slotDurationMinutes;
    if (data.specialityId !== undefined) {
      if (data.specialityId) {
        const exists = await prisma.speciality.findUnique({ where: { id: data.specialityId } });
        if (!exists) throw new Error('Provided speciality does not exist');
      }
      dpUpdate.specialityId = data.specialityId;
    }

    if (data.symptomIds) {
      if (Array.isArray(data.symptomIds) && data.symptomIds.length > 0) {
        const validSymptoms = await prisma.symptom.findMany({ where: { id: { in: data.symptomIds } } });
        if (validSymptoms.length !== data.symptomIds.length) {
          throw new Error('One or more provided symptoms do not exist');
        }
      }
      dpUpdate.symptoms = { set: data.symptomIds.map((id: string) => ({ id })) };
    }

    if (Object.keys(dpUpdate).length > 0) {
      updateData.doctorProfile = { update: dpUpdate };
    }

    const updatedProfile = await prisma.staffProfile.update({
      where: { id: staffProfile.id },
      data: updateData,
      include: {
        doctorProfile: {
          include: { speciality: true, symptoms: true }
        }
      }
    });

    return updatedProfile;
  }

  /**
   * Find available doctors based on matching criteria and time availability
   */
  static async findMatches(data: {
    bookingMode: BookingMode;
    consultationType: ConsultationType;
    scheduledAt: string;
    speciality?: string;
    symptoms?: string[];
  }) {
    const requestedTime = new Date(data.scheduledAt);
    if (requestedTime < new Date()) {
      throw new AppError('Cannot book in the past', 400);
    }

    // Extract HH:mm for working hours check
    const reqHours = requestedTime.getHours().toString().padStart(2, '0');
    const reqMinutes = requestedTime.getMinutes().toString().padStart(2, '0');
    const reqTimeString = `${reqHours}:${reqMinutes}`;

    const dpQuery: any = {
      workingHoursStart: { lte: reqTimeString },
      workingHoursEnd: { gte: reqTimeString },
    };

    if (data.consultationType === ConsultationType.VIDEO) {
      dpQuery.consultationVideo = true;
    } else if (data.consultationType === ConsultationType.HOME_VISIT) {
      dpQuery.consultationHome = true;
    }

    if (data.bookingMode === BookingMode.SPECIALITY && data.speciality) {
      const words = data.speciality.trim().split(/[\s-]+/).filter((w: string) => w.length > 3);
      if (words.length > 0) {
        dpQuery.OR = words.map((w: string) => ({
          speciality: { name: { contains: w.substring(0, 5), mode: 'insensitive' } }
        }));
      } else {
        dpQuery.speciality = { name: { contains: data.speciality.trim(), mode: 'insensitive' } };
      }
    } else if (data.bookingMode === BookingMode.SYMPTOMS && data.symptoms && data.symptoms.length > 0) {
      dpQuery.symptoms = { some: { name: { in: data.symptoms } } };
    }

    const query: any = {
      staffType: StaffType.DOCTOR,
      verificationStatus: VerificationStatus.APPROVED,
      isOnline: true,
      ...takingNewWork,
      doctorProfile: dpQuery
    };

    // 2. Fetch potential matches from DB
    const potentialDoctors = await prisma.staffProfile.findMany({
      where: query,
      include: {
        user: { select: { name: true, phone: true } },
        educations: true,
        doctorProfile: { include: { speciality: true, symptoms: true } }
      },
    });

    // Filter by availability (no conflicting bookings around the requested time)
    const availableDoctors = [];
    for (const doc of potentialDoctors) {
      const dp = doc.doctorProfile;
      if (!dp) continue;
      const slotMs = dp.slotDurationMinutes * 60 * 1000;
      const slotStart = new Date(requestedTime.getTime() - slotMs + 60000); // i'm adding 1 min. buffer
      const slotEnd = new Date(requestedTime.getTime() + slotMs - 60000);

      const conflictingBooking = await prisma.doctorBooking.findFirst({
        where: {
          doctorId: dp.id,
          status: { in: [BookingStatus.PENDING, BookingStatus.ACCEPTED, BookingStatus.IN_PROGRESS, BookingStatus.ON_THE_WAY] },
          scheduledAt: { gte: slotStart, lte: slotEnd },
        },
      });

      if (!conflictingBooking) {
        // How many visits this doctor has actually finished — shown to the
        // patient as "X+ patients". This was never computed here, so the app
        // always fell back to its own client-side default of 0, regardless of
        // how many bookings the doctor had genuinely completed.
        const completedBookingsCount = await prisma.doctorBooking.count({
          where: { doctorId: dp.id, status: BookingStatus.COMPLETED },
        });

        availableDoctors.push({
          id: doc.id,
          name: doc.user?.name,
          speciality: dp.speciality?.name,
          rating: doc.rating,
          experienceYears: dp.experienceYears,
          slotDurationMinutes: dp.slotDurationMinutes,
          consultationVideo: dp.consultationVideo,
          consultationHome: dp.consultationHome,
          bio: doc.bio,
          educations: doc.educations,
          languages: dp.languages,
          completedBookingsCount,
          // What the patient pays: the doctor's fee plus Docnity's commission.
          consultationFee: consultationPrice(dp, data.consultationType).total,
          homePatientPrice: consultationPrice(dp, 'HOME_VISIT').total,
          videoPatientPrice: consultationPrice(dp, 'VIDEO').total,
        });
      }
    }

    return availableDoctors;
  }

  /**
   * Creates the final booking once the patient selects a matched doctor
   */
  static async createBooking(userId: string, data: {
    doctorId?: string;
    bookingMode: BookingMode;
    consultationType: ConsultationType;
    scheduledAt: string;
    speciality?: string;
    symptoms?: string[];
    severityLevel?: string;
    patientDetails: any;
    address?: string;
    addressLat?: number;
    addressLng?: number;
    prescriptionUrl?: string;
    paymentMethod?: string;
    walletReference?: string;
  }) {
    try {
      const patientProfile = await prisma.patientProfile.findUnique({
        where: { userId },
      });

      if (!patientProfile) {
        throw new AppError('Only patients can create bookings', 403);
      }

      let targetDoctorId = data.doctorId;

      if (!targetDoctorId) {
        const matches = await this.findMatches({
          bookingMode: data.bookingMode,
          consultationType: data.consultationType,
          scheduledAt: data.scheduledAt,
          speciality: data.speciality,
          symptoms: data.symptoms,
        });

        if (matches.length === 0) {
          throw new AppError('No available doctors found for the requested time and criteria', 404);
        }

        targetDoctorId = matches[0].id;
      }

      // Double check availability to prevent race conditions
      const requestedTime = new Date(data.scheduledAt);
      const doctor = await prisma.staffProfile.findUnique({
        where: { id: targetDoctorId },
        include: { user: true, doctorProfile: true }
      });

      if (!doctor || doctor.staffType !== StaffType.DOCTOR || !doctor.doctorProfile) {
        throw new AppError('Invalid doctor selected', 400);
      }
      await assertProviderAvailableForBookingRequest({ staffProfileId: doctor.id });

      if (!doctor.isOnline) {
        throw new AppError('This doctor is currently offline and not accepting new bookings', 400);
      }

      if (data.consultationType === ConsultationType.VIDEO && !doctor.doctorProfile.consultationVideo) {
        throw new AppError('This doctor is not accepting video consultations', 400);
      }

      if (data.consultationType === ConsultationType.HOME_VISIT && !doctor.doctorProfile.consultationHome) {
        throw new AppError('This doctor is not accepting home visits', 400);
      }

      // The patient pays the doctor's fee plus Docnity's commission. The split
      // is kept on the booking, so the doctor is paid their fee at the rate it
      // was booked at even if the admin changes pricing before the visit.
      const price = consultationPrice(doctor.doctorProfile, data.consultationType);
      const amount = price.total;

      // 4-digit verification code
      const completionOtp = Math.floor(1000 + Math.random() * 9000).toString();

      // Only home visits have a delivery location to validate; teleconsults do not.
      if (data.consultationType === ConsultationType.HOME_VISIT) {
        await ServiceabilityService.assertServiceable(
          'DOCTOR_BOOKING',
          data.addressLat,
          data.addressLng,
          { label: data.address }
        );
      }

      // Slot check and insert in one serializable transaction, so two
      // concurrent requests for the same slot cannot both be written.
      const doctorProfileForSlot = doctor.doctorProfile;
      const booking = await serializableTransaction(async (tx) => {
        if (!(await isSlotFree(tx, doctorProfileForSlot, requestedTime))) {
          throw new SlotTakenError('This time slot is no longer available for this doctor');
        }
        return tx.doctorBooking.create({
          data: {
            patientId: patientProfile.id,
            doctorId: doctorProfileForSlot.id,
            consultationType: data.consultationType,
            bookingMode: data.bookingMode,
            speciality: data.speciality,
            symptoms: data.symptoms || [],
            severityLevel: data.severityLevel as any,
            // DoctorBooking has no dedicated prescriptionUrl column, so it rides
            // along inside patientDetails — the same JSON blob the doctor's app
            // already parses back out.
            patientDetails: JSON.stringify({
              ...data.patientDetails,
              prescriptionUrl: data.prescriptionUrl || null,
            }),
            address: data.address,
            addressLat: data.addressLat ?? null,
            addressLng: data.addressLng ?? null,
            scheduledAt: requestedTime,
            status: BookingStatus.PENDING,
            amount,
            doctorFee: price.doctorFee,
            platformCommission: price.platformCommission,
            completionOtp,
          },
        });
      });

      const isWalletPaymentDoc =
        (data.paymentMethod && data.paymentMethod.toString().toUpperCase().includes('WALLET')) ||
        (data.walletReference != null);

      if (isWalletPaymentDoc) {
        let covered = 0;
        if (data.walletReference) {
          covered = await PatientWalletService.linkRedemptionToBooking({
            userId,
            reference: data.walletReference,
            bookingId: booking.id,
          }).catch((err) => {
            logger.warn(`Failed to link wallet redemption: ${(err as Error).message}`);
            return 0;
          });
        }

        const totalVal = Number(amount);
        const isFullyPaid = (covered >= totalVal) || (data.paymentMethod && data.paymentMethod.toString().toUpperCase() === 'WALLET');

        if (isFullyPaid) {
          await prisma.doctorBooking.update({
            where: { id: booking.id },
            data: {
              isPaid: true,
              paymentStatus: PaymentStatus.PAID,
              paymentMethod: PaymentMethod.WALLET,
            },
          });
          booking.isPaid = true;
          booking.paymentStatus = PaymentStatus.PAID;
        } else {
          const fallbackMethod = (data.paymentMethod && Object.values(PaymentMethod).includes(data.paymentMethod as PaymentMethod))
            ? (data.paymentMethod as PaymentMethod)
            : PaymentMethod.COD;

          await prisma.doctorBooking.update({
            where: { id: booking.id },
            data: {
              isPaid: false,
              paymentStatus: PaymentStatus.UNPAID,
              paymentMethod: fallbackMethod,
            },
          });
          booking.isPaid = false;
          booking.paymentStatus = PaymentStatus.UNPAID;
        }
      }

      logger.info(`Created doctor booking ${booking.id} for patient ${patientProfile.id} with doctor ${doctor.id}`);
      leadsOnBookingCreated({ userId, bookingId: booking.id, serviceType: 'DOCTOR_VISIT', amount: booking.amount });

      // Notify the doctor about the new assigned booking
      if (doctor.userId) {
        const patientDetails = data.patientDetails || {};

        await PushNotificationService.sendBookingToUser(doctor.userId, {
          id: booking.id,
          patientName: patientDetails.name || 'Patient',
          patientPhone: patientDetails.phone || '',
          age: patientDetails.age || 0,
          gender: patientDetails.gender || 'MALE',
          concern: patientDetails.mainConcern || 'General Consultation',
          consultationType: booking.consultationType,
          amount: Number(booking.amount),
          paymentMode: (data as any).paymentMode || 'COD',
        }).catch(err => logger.error(`Failed to send push notification to doctor ${doctor.id}:`, err));
      }

      return booking;
    } catch (error) {
      if (data && data.walletReference) {
        logger.warn(`bookDoctor failed for user ${userId}, attempting auto-reversal for walletReference ${data.walletReference}: ${(error as Error).message}`);
        await PatientWalletService.reverseRedemption(
          data.walletReference,
          `Doctor booking creation failed: ${(error as Error).message}`,
          userId,
        ).catch((revErr) => {
          logger.error(`Failed to auto-reverse wallet reference ${data.walletReference}: ${(revErr as Error).message}`);
        });
      }
      throw error;
    }
  }

  static async getDoctors(query: any) {
    const {
      page = 1,
      limit = 100,
      speciality,
      specialityId,
      includeOffline,
      consultationMode,
      date,
      minExperience,
    } = query;
    const skip = (Number(page) - 1) * Number(limit);
    const take = Number(limit);

    const dpWhere: any = {};

    // Match on the id when the client has one — that is exact. Falling back to
    // the name, match the whole string rather than a 5-character prefix: the
    // prefix approach conflated distinct specialities (both "Cardiology" and
    // "Cardiologist" truncate to "Cardi", so each returned the other's doctors).
    if (specialityId) {
      dpWhere.specialityId = specialityId;
    } else if (speciality) {
      dpWhere.speciality = {
        name: { contains: speciality.trim(), mode: 'insensitive' },
      };
    }
    if (consultationMode === 'ONLINE' || consultationMode === 'VIDEO') dpWhere.consultationVideo = true;
    if (consultationMode === 'HOME') dpWhere.consultationHome = true;
    if (minExperience) dpWhere.experienceYears = { gte: Number(minExperience) };

    const where: any = {
      staffType: StaffType.DOCTOR,
      verificationStatus: VerificationStatus.APPROVED,
      // Patients never see a doctor who is unpublished, suspended or
      // deactivated — not even with includeOffline.
      ...takingNewWork,
    };

    // Patients must only ever see doctors who can take a booking now, so this is
    // the default and is enforced here rather than trusted to each client.
    // Admin/back-office tooling can opt out explicitly with includeOffline=true.
    if (includeOffline !== 'true' && includeOffline !== true) {
      where.isOnline = true;
    }
    if (Object.keys(dpWhere).length > 0) {
      where.doctorProfile = dpWhere;
    }

    if (date) {
      // Availability repeats weekly: a doctor is available on `date` when they
      // have a row on that weekday that started on or before it.
      const day = new Date(`${date}T00:00:00.000Z`);
      const weekly = await prisma.$queryRaw<Array<{ doctorProfileId: string }>>`
        SELECT DISTINCT "doctorProfileId" FROM "doctor_availabilities"
        WHERE "isAvailable" = true AND "date" <= ${day}::date
          AND EXTRACT(ISODOW FROM "date") = ${isoWeekday(day)}`;
      where.doctorProfile = {
        ...where.doctorProfile,
        id: { in: weekly.map((r) => r.doctorProfileId) },
      };
    }

    const [doctors, total] = await Promise.all([
      prisma.staffProfile.findMany({
        where,
        skip,
        take,
        include: {
          user: { select: { name: true, phone: true } },
          educations: true,
          documents: true,
          doctorProfile: {
            include: {
              speciality: true,
              symptoms: true,
              // How many visits this doctor has actually finished. Was never
              // requested here, so the app's "X+ patients" stat always fell
              // back to its own client-side default of 0.
              _count: { select: { doctorBookings: { where: { status: BookingStatus.COMPLETED } } } },
            },
          }
        },
      }),
      prisma.staffProfile.count({ where })
    ]);

    // Sort online doctors first so presence still surfaces in the UI without
    // excluding anyone from the list.
    doctors.sort((a: any, b: any) => Number(b.isOnline) - Number(a.isOnline));

    const formattedDoctors = doctors.map((d: any) => {
      const doc = { ...d };
      if (doc.documents && doc.documents.length === 0 && doc.registrationData) {
        try {
          const regData = JSON.parse(doc.registrationData);
          if (regData.documents && regData.documents.length > 0) {
            doc.documents = regData.documents;
          }
        } catch (e) {}
      }
      doc.completedBookingsCount = doc.doctorProfile?._count?.doctorBookings ?? 0;
      // Patients see, and pay, the doctor's fee plus Docnity's commission.
      if (doc.doctorProfile) {
        doc.doctorProfile = withPatientPrice(doc.doctorProfile);
        doc.consultationFee = doc.doctorProfile.consultationFee;
      }
      return doc;
    });

    return { doctors: formattedDoctors, total, page: Number(page), limit: take };
  }

  static async getDoctorDetails(doctorId: string) {
    const doctor = await prisma.staffProfile.findUnique({
      where: { id: doctorId },
      include: {
        user: { select: { name: true, phone: true, email: true } },
        reviews: true,
        educations: true,
        documents: true,
        doctorProfile: {
          include: {
            speciality: true,
            symptoms: true,
            _count: { select: { doctorBookings: { where: { status: BookingStatus.COMPLETED } } } },
          }
        }
      }
    });

    if (!doctor || doctor.staffType !== StaffType.DOCTOR) {
      throw new AppError('Doctor not found', 404);
    }

    const doc: any = { ...doctor };
    if (doc.documents && doc.documents.length === 0 && doc.registrationData) {
      try {
        const regData = JSON.parse(doc.registrationData);
        if (regData.documents && regData.documents.length > 0) {
          doc.documents = regData.documents;
        }
      } catch (e) {}
    }
    doc.completedBookingsCount = doc.doctorProfile?._count?.doctorBookings ?? 0;
    if (doc.doctorProfile) {
      doc.doctorProfile = withPatientPrice(doc.doctorProfile);
      doc.consultationFee = doc.doctorProfile.consultationFee;
    }

    return doc;
  }

  static async getDoctorSlots(doctorId: string, dateStr?: string) {
    const profile = await prisma.staffProfile.findUnique({ where: { id: doctorId }, include: { doctorProfile: true } });
    if (!profile?.doctorProfile) throw new AppError('Doctor not found', 404);

    const date = dateStr ? new Date(dateStr) : new Date();
    // Availability repeats weekly on the weekday it was set for.
    const availabilities = (await weeklyAvailabilityFor(prisma, profile.doctorProfile.id, date.toISOString().slice(0, 10)))
      .filter((a) => a.isAvailable);

    // Check booked slots
    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);

    const bookings = await prisma.doctorBooking.findMany({
      where: {
        doctorId: profile.doctorProfile.id,
        status: { notIn: [BookingStatus.CANCELLED] },
        scheduledAt: { gte: startOfDay, lte: endOfDay }
      },
      select: { scheduledAt: true }
    });

    // The bookable slots themselves — the same list the booking is checked
    // against, with the doctor's breaks, other bookings and admin locks
    // already taken out.
    const free = await freeSlots(prisma, profile.doctorProfile, date.toISOString().slice(0, 10));
    return { availabilities, bookedSlots: bookings.map(b => b.scheduledAt), freeSlots: free };
  }

  static async getPatientBookings(userId: string, query: any) {
    const patientProfile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!patientProfile) throw new AppError('Patient profile not found', 404);

    return await prisma.doctorBooking.findMany({
      where: { patientId: patientProfile.id },
      include: {
        doctor: {
          include: {
            staffProfile: { include: { user: { select: { name: true } } } },
            speciality: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async getBookingDetails(bookingId: string, userId: string, role: string) {
    const booking = await prisma.doctorBooking.findUnique({
      where: { id: bookingId },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        doctor: {
          include: {
            staffProfile: { include: { user: { select: { name: true, phone: true } } } },
            speciality: true
          }
        }
      }
    });

    if (!booking) throw new AppError('Booking not found', 404);

    // Validate access
    if (role === 'PATIENT' && booking.patient.userId !== userId) throw new AppError('Access denied', 403);
    if (role === 'STAFF' && booking.doctor?.staffProfile?.userId !== userId) throw new AppError('Access denied', 403);

    return booking;
  }

  static async cancelBooking(bookingId: string, userId: string, role: string, reason?: string) {
    const booking = await this.getBookingDetails(bookingId, userId, role); // validates access
    if (role === 'STAFF') assertProviderMayChangeBooking(booking.status, 'cancel');

    if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.COMPLETED || booking.status === BookingStatus.ON_THE_WAY) {
      throw new AppError(`Cannot cancel a booking that is ${booking.status}`, 400);
    }

    const updatedBooking = await prisma.$transaction(async tx => {
      const result = await tx.doctorBooking.update({ where: { id: bookingId, status: booking.status }, data: { status: BookingStatus.CANCELLED } });
      await tx.serviceBooking.updateMany({ where: { id: bookingId }, data: { status: BookingStatus.CANCELLED } });
      await BookingRefundService.enqueue(tx, bookingId, reason);
      return result;
    });

    await syncBookingStatus(bookingId, BookingStatus.CANCELLED);

    // Whatever was already paid goes back, whoever cancelled. The wallet
    // share returns as refund balance; anything collected in cash is flagged
    // for a manual refund rather than quietly written off.
    await BookingPaymentService.refundOnCancellation({
      bookingId,
      reason,
      actor: role === 'STAFF' ? 'STAFF' : role === 'PATIENT' ? 'PATIENT' : 'ADMIN',
    });

    void notifyBookingCancelled({
      bookingId,
      actor: role === 'STAFF' ? 'STAFF' : role === 'PATIENT' ? 'PATIENT' : 'ADMIN',
      reason,
    });

    return updatedBooking;
  }

  static async rescheduleBooking(bookingId: string, userId: string, newScheduledAt: string) {
    const booking = await this.getBookingDetails(bookingId, userId, 'PATIENT');

    if (booking.status !== BookingStatus.PENDING && booking.status !== BookingStatus.ACCEPTED) {
      throw new AppError(`Cannot reschedule a booking that is ${booking.status}`, 400);
    }

    const scheduledTime = new Date(newScheduledAt);
    if (scheduledTime < new Date()) {
      throw new AppError('Cannot reschedule in the past', 400);
    }

    // The doctor must be free at the new time (this booking's own slot does
    // not count). Checked and written in one serializable transaction so a
    // concurrent booking cannot take the same slot.
    const doctor = booking.doctor;
    const rescheduled = await serializableTransaction(async (tx) => {
      if (doctor && !(await isSlotFree(tx, doctor, scheduledTime, bookingId))) {
        throw new SlotTakenError('This time slot is no longer available for this doctor');
      }
      const result = await tx.doctorBooking.update({ where: { id: bookingId }, data: { scheduledAt: scheduledTime } });
      await tx.serviceBooking.updateMany({ where: { id: bookingId }, data: { scheduledAt: scheduledTime } });
      return result;
    }).catch(async (error) => {
      if (error instanceof SlotTakenError && doctor) {
        const date = toIst(scheduledTime).dateKey;
        error.details = { date, slots: await freeSlots(prisma, doctor, date, bookingId) };
      }
      throw error;
    });

    // This endpoint is patient-authenticated (getBookingDetails is called with
    // 'PATIENT'), so the doctor is the side that needs telling.
    void notifyBookingRescheduled({
      bookingId,
      actor: 'PATIENT',
      newScheduledAt: scheduledTime,
      previousScheduledAt: booking.scheduledAt,
    });

    return rescheduled;
  }
}

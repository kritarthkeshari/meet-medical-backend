import { serializableTransaction } from '../../utils/serializable-transaction';
import { assertNotLocked, checksForInstants } from '../scheduling/slot-locks.service';
import { bookingNumberFrom, bookingReference } from '../../utils/booking-reference';
import {
  BookingMode,
  BookingStatus,
  ConsultationType,
  InstantVisitStatus,
  PaymentMethod,
  Prisma,
  Role,
  StaffType,
  VerificationStatus,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { calculateHaversineDistance } from '../../utils/pricing';
import { PushNotificationService } from '../../utils/push-notification';
import { notifyPatientServiceUpdate } from '../../utils/patient-service-notify';
import { syncBookingStatus } from '../../utils/booking-sync.util';
import { onBookingCreated } from '../admin-notifications/admin-notifications.hooks';
import { onBookingCreated as leadsOnBookingCreated } from '../crm/lead-capture.service';
import { BookingPaymentService } from '../bookings/booking-payment.service';
import { BookingRefundService } from '../payments/booking-refund.service';
import { CouponsService } from '../coupons/coupons.service';
import { assertTakingNewWork, takingNewWork } from '../providers/provider-status';
import { quoteInstantVisit } from './instant-visit.pricing';
import { EmergencySafetyCheckService, evaluateEmergencySafety } from '../settings/emergency-safety-check';

/**
 * Instant Home Visit dispatch.
 *
 *   patient books ─► AWAITING_PAYMENT ─(paid)─► ADMIN_QUEUE
 *   (pay on visit / wallet) ─────────────────► ADMIN_QUEUE
 *   ADMIN_QUEUE ─(admin assigns)──────────────► ASSIGNED
 *   ADMIN_QUEUE ─(admin broadcasts radius)────► BROADCASTING ─(first doctor accepts)─► ASSIGNED
 *   any open state ─(cancel)──────────────────► CANCELLED
 *
 * Every transition is a conditional write on the current status, so two
 * doctors accepting at once, or an admin assigning while a doctor accepts,
 * can only ever produce one winner: the database decides, not the clients.
 */

export const OPEN_STATUSES: InstantVisitStatus[] = [
  InstantVisitStatus.AWAITING_PAYMENT,
  InstantVisitStatus.ADMIN_QUEUE,
  InstantVisitStatus.BROADCASTING,
];
const DISPATCHABLE: InstantVisitStatus[] = [InstantVisitStatus.ADMIN_QUEUE, InstantVisitStatus.BROADCASTING];

/**
 * Booking states in which admin may still take an assigned visit back —
 * revoke, reassign, cancel or rebroadcast it — right up to completion.
 */
const ADMIN_REVOCABLE: BookingStatus[] = [
  BookingStatus.ACCEPTED, BookingStatus.ON_THE_WAY, BookingStatus.ARRIVED, BookingStatus.IN_PROGRESS,
];

/** How soon an instant visit promises a doctor at the door, in minutes. */
export const INSTANT_ARRIVAL_MINUTES = { from: 60, to: 90 } as const;

export interface InstantTag {
  isInstant: true;
  status: InstantVisitStatus;
  /** When the arrival window started counting: the doctor's assignment, or the request. */
  since: Date;
  arriveFrom: Date;
  arriveBy: Date;
  windowMinutes: { from: number; to: number };
}

/** The tag a booking list shows on an instant visit. */
export function instantTag(visit: { status: InstantVisitStatus; createdAt: Date; assignedAt: Date | null }): InstantTag {
  const since = visit.assignedAt ?? visit.createdAt;
  return {
    isInstant: true,
    status: visit.status,
    since,
    arriveFrom: new Date(since.getTime() + INSTANT_ARRIVAL_MINUTES.from * 60_000),
    arriveBy: new Date(since.getTime() + INSTANT_ARRIVAL_MINUTES.to * 60_000),
    windowMinutes: { ...INSTANT_ARRIVAL_MINUTES },
  };
}

/** Tags for many bookings at once; bookings that are not instant are absent. */
export async function instantTags(bookingIds: string[]): Promise<Map<string, InstantTag>> {
  if (bookingIds.length === 0) return new Map();
  try {
    const visits = await prisma.instantVisit.findMany({
      where: { id: { in: bookingIds } },
      select: { id: true, status: true, createdAt: true, assignedAt: true },
    });
    return new Map(visits.map((v) => [v.id, instantTag(v)]));
  } catch {
    // A list must still load if the instant tables are unavailable.
    return new Map();
  }
}

/** An instant visit a doctor is already on, as the admin warning shows it. */
export interface ActiveInstant {
  visitId: string;
  reference: string;
  bookingStatus: BookingStatus;
  patientName: string;
  assignedAt: Date | null;
}

/**
 * Admin tried to give a doctor a second instant visit while one is under way.
 * Carries the visit in progress so the panel can say which one.
 */
export class DoctorBusyError extends ConflictError {
  constructor(public readonly doctorName: string, public readonly activeVisit: ActiveInstant) {
    super(`${doctorName} already has an instant visit in progress (#${activeVisit.reference}). ` +
      'Confirm to assign anyway — they must finish that visit before starting this one.');
  }
}

export const INSTANT_SOCKET_EVENTS = {
  /** To a doctor: a new instant visit is offered to you. */
  OFFER: 'instant_visit:offer',
  /** To a doctor: an offer you hold is gone — taken, assigned or cancelled. */
  CLOSED: 'instant_visit:closed',
} as const;

/** A patient may have only a few instant visits open at once. */
const MAX_OPEN_PER_PATIENT = 3;
const ALLOWED_METHODS: PaymentMethod[] = [PaymentMethod.ONLINE, PaymentMethod.COD, PaymentMethod.WALLET];
const money = (value: number): number => Math.round(value * 100) / 100;

export interface CreateInstantVisitInput {
  lat: number;
  lng: number;
  address: string;
  speciality?: string;
  symptoms: string[];
  patientName: string;
  patientPhone: string;
  patientAge: number;
  patientGender: 'MALE' | 'FEMALE' | 'OTHER';
  concern?: string;
  prescriptionUrl?: string;
  /** The total the patient was shown, before any coupon. */
  expectedAmount: number;
  couponCode?: string;
  payments?: { method: PaymentMethod; amount: number }[];
  paymentMethod?: PaymentMethod;
  walletAmount?: number;
  idempotencyKey: string;
  /** Emergency Safety Check answer: { answer: NO | YES | NOT_SURE, acknowledged }. */
  emergencySafety?: { answer?: string; acknowledged?: boolean };
}

function emitToStaff(userId: string, event: string, payload: unknown) {
  try {
    const io = require('../../config/socket').getIO();
    io.to(`staff_room_${userId}`).emit(event, payload);
  } catch (error) {
    // No socket server (tests, workers). FCM still carries the news.
    logger.debug(`Instant visit socket emit skipped for ${userId}: ${(error as Error).message}`);
  }
}

function parseNotes(notes: string | null): Record<string, any> {
  if (!notes) return {};
  try { return JSON.parse(notes); } catch { return {}; }
}

export class InstantVisitService {
  // ─── Patient ──────────────────────────────────────────────────────────────

  static quote(lat: number, lng: number) {
    return quoteInstantVisit(lat, lng);
  }

  static async create(userId: string, input: CreateInstantVisitInput) {
    const patient = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!patient) throw new BadRequestError('Only patients can book an instant home visit.');

    // A retried request after a lost response returns the visit already made
    // instead of creating — and charging for — a second one.
    const existing = await prisma.serviceBooking.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { instantVisit: true },
    });
    if (existing) {
      if (existing.patientId !== patient.id || !existing.instantVisit) {
        throw new BadRequestError('That booking reference is already in use.');
      }
      return this.patientView(existing.id);
    }

    const open = await prisma.instantVisit.count({
      where: { status: { in: OPEN_STATUSES }, booking: { patientId: patient.id } },
    });
    if (open >= MAX_OPEN_PER_PATIENT) {
      throw new BadRequestError('You already have instant visits waiting for a doctor. Please wait for them or cancel one first.');
    }

    // Emergency Safety Check: "Yes" (emergency symptoms now) is refused here,
    // whatever the app shows. The server's record goes on the booking notes.
    const safety = evaluateEmergencySafety(await EmergencySafetyCheckService.get(), input.emergencySafety);

    // A day (or window) an admin has closed for doctor visits takes no
    // instant visits either.
    await assertNotLocked({ serviceTypes: ['DOCTOR_VISIT'] }, checksForInstants([new Date()], 1));

    // The price comes from the server's zones, never from the client.
    const quote = await quoteInstantVisit(input.lat, input.lng);
    if (Math.abs(quote.total - Number(input.expectedAmount)) >= 0.01) {
      throw new ConflictError(`The instant visit price here is now ₹${quote.total}. Please review and try again.`);
    }

    let payable = quote.total;
    let discount = 0;
    let couponId: string | null = null;
    if (input.couponCode) {
      const verified = await CouponsService.validate({
        code: input.couponCode, orderValue: quote.total, serviceType: 'DOCTOR_VISIT', userId,
      });
      if (!verified.valid) throw new BadRequestError(verified.message);
      discount = money(verified.discount);
      payable = money(verified.finalAmount);
      couponId = (verified.coupon as { id: string }).id;
    }

    const splits = BookingPaymentService.normaliseSplits({
      payments: input.payments,
      walletAmount: input.walletAmount,
      paymentMethod: input.paymentMethod,
      amount: payable,
    });
    if (splits.some((s) => !ALLOWED_METHODS.includes(s.method))) {
      throw new BadRequestError('Instant visits can be paid online, from your wallet, or in cash at the visit.');
    }
    await BookingPaymentService.validate({ userId, total: payable, splits });

    const notes = JSON.stringify({
      instantVisit: true,
      consultationMode: 'Home Visit',
      speciality: input.speciality || 'General Physician',
      symptoms: input.symptoms,
      patientName: input.patientName,
      patientPhone: input.patientPhone,
      patientAge: input.patientAge,
      patientGender: input.patientGender,
      concern: input.concern || input.symptoms.join(', '),
      address: input.address,
      ...(safety && { emergencySafety: safety }),
    });
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const now = new Date();

    const created = await serializableTransaction(async (tx) => {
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

      const booking = await tx.serviceBooking.create({
        data: {
          patientId: patient.id,
          serviceType: 'DOCTOR_VISIT',
          scheduledAt: now,
          startLocationLat: input.lat,
          startLocationLng: input.lng,
          amount: payable,
          couponCode: input.couponCode || null,
          discountAmount: discount,
          notes,
          status: BookingStatus.PENDING,
          paymentMethod: splits.find((s) => s.method !== PaymentMethod.WALLET)?.method ?? PaymentMethod.WALLET,
          completionOtp: otp,
          prescriptionUrl: input.prescriptionUrl,
          idempotencyKey: input.idempotencyKey,
        },
      });

      const applied = await BookingPaymentService.applySplits(tx, {
        userId, bookingId: booking.id, serviceType: 'DOCTOR_VISIT', splits,
      });
      if (couponId) {
        await tx.couponRedemption.create({ data: {
          couponId, userId, bookingId: booking.id, code: input.couponCode!.trim().toUpperCase(),
          discount, orderValue: quote.total,
        } });
        await tx.coupon.update({ where: { id: couponId }, data: { usedCount: { increment: 1 } } });
      }
      const summary = BookingPaymentService.summarise(splits, applied.walletPaid);
      await tx.serviceBooking.update({ where: { id: booking.id }, data: {
        walletAmount: summary.walletAmount, isPaid: summary.isPaid,
        paymentStatus: summary.paymentStatus, paymentMethod: summary.paymentMethod,
      } });

      await tx.doctorBooking.create({ data: {
        id: booking.id,
        bookingNumber: booking.bookingNumber,
        patientId: patient.id,
        doctorId: null,
        consultationType: ConsultationType.HOME_VISIT,
        bookingMode: BookingMode.SYMPTOMS,
        speciality: input.speciality || 'General Physician',
        symptoms: input.symptoms,
        patientDetails: JSON.stringify({
          name: input.patientName, phone: input.patientPhone, age: input.patientAge,
          gender: input.patientGender, mainConcern: input.concern || input.symptoms.join(', '),
          // The doctor's app reads the patient's attached prescription from here.
          prescriptionUrl: input.prescriptionUrl || null,
        }),
        address: input.address,
        addressLat: input.lat,
        addressLng: input.lng,
        scheduledAt: now,
        status: BookingStatus.PENDING,
        amount: payable,
        // The doctor is paid their share of the list price; a coupon is
        // Docnity's discount, so it comes out of the commission.
        doctorFee: quote.doctorFee,
        platformCommission: money(payable - quote.doctorFee),
        isPaid: summary.isPaid,
        paymentStatus: summary.paymentStatus,
        paymentMethod: summary.paymentMethod,
        completionOtp: otp,
      } });

      const awaitingOnline = splits.some((s) => s.method === PaymentMethod.ONLINE);
      await tx.instantVisit.create({ data: {
        id: booking.id,
        zoneId: quote.zone.id,
        status: awaitingOnline ? InstantVisitStatus.AWAITING_PAYMENT : InstantVisitStatus.ADMIN_QUEUE,
        speciality: input.speciality || 'General Physician',
        baseFee: quote.baseFee,
        extraCharges: quote.charges as unknown as Prisma.InputJsonValue,
        listPrice: quote.total,
      } });
      return { id: booking.id, awaitingOnline };
    }, { timeout: 15_000, maxWait: 5_000 });

    if (!created.awaitingOnline) this.announceToAdmin(created.id, userId);
    logger.info(`Instant visit ${created.id} created (${created.awaitingOnline ? 'awaiting payment' : 'in admin queue'}).`);
    return this.patientView(created.id);
  }

  /** What the patient sees: status, price, and the doctor once one is assigned. */
  static async patientView(bookingId: string, userId?: string) {
    const visit = await prisma.instantVisit.findUnique({
      where: { id: bookingId },
      include: {
        zone: { select: { name: true, city: true } },
        booking: {
          include: {
            patient: { select: { userId: true } },
            paymentSplits: { select: { method: true, amount: true, status: true } },
            staff: { include: { user: { select: { name: true, phone: true } },
              doctorProfile: { select: { experienceYears: true, speciality: { select: { name: true } } } } } },
          },
        },
      },
    });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    if (userId && visit.booking.patient.userId !== userId) throw new ForbiddenError('This visit belongs to another account.');

    const onlineDue = visit.booking.paymentSplits
      .filter((s) => s.method === PaymentMethod.ONLINE && s.status === 'PENDING')
      .reduce((sum, s) => sum + Number(s.amount), 0);
    const staff = visit.booking.staff;
    return {
      id: visit.id,
      status: visit.status,
      bookingStatus: visit.booking.status,
      zone: visit.zone,
      speciality: visit.speciality,
      price: {
        baseFee: Number(visit.baseFee),
        charges: visit.extraCharges,
        listPrice: Number(visit.listPrice),
        discount: Number(visit.booking.discountAmount),
        amount: Number(visit.booking.amount),
        walletPaid: Number(visit.booking.walletAmount),
        onlineDue: money(onlineDue),
      },
      isPaid: visit.booking.isPaid,
      paymentMethod: visit.booking.paymentMethod,
      bookingNumber: visit.booking.bookingNumber,
      reference: bookingReference({ id: visit.id, bookingNumber: visit.booking.bookingNumber }),
      createdAt: visit.createdAt,
      assignedAt: visit.assignedAt,
      completionOtp: visit.status === InstantVisitStatus.ASSIGNED ? visit.booking.completionOtp : null,
      doctor: staff ? {
        name: staff.user?.name ?? 'Doctor',
        phone: staff.user?.phone ?? null,
        photo: staff.profilePicUrl ?? null,
        experienceYears: staff.doctorProfile?.experienceYears ?? null,
        speciality: staff.doctorProfile?.speciality?.name ?? null,
      } : null,
    };
  }

  static async getForPatient(userId: string, bookingId: string) {
    return this.patientView(bookingId, userId);
  }

  static async listForPatient(userId: string) {
    const patient = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!patient) return [];
    const visits = await prisma.instantVisit.findMany({
      where: { booking: { patientId: patient.id } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { id: true },
    });
    return Promise.all(visits.map((v) => this.patientView(v.id)));
  }

  /**
   * Cancels a visit no doctor has taken yet, refunding whatever was paid.
   * Once a doctor is assigned the ordinary booking cancellation applies, with
   * its own rules about late cancellation.
   */
  static async cancel(actor: { userId: string; role: Role }, bookingId: string, reason?: string) {
    const visit = await prisma.instantVisit.findUnique({
      where: { id: bookingId }, include: { booking: { include: { patient: { select: { userId: true } } } } },
    });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    if (actor.role === Role.PATIENT && visit.booking.patient.userId !== actor.userId) {
      throw new ForbiddenError('This visit belongs to another account.');
    }
    if (actor.role !== Role.PATIENT && actor.role !== Role.ADMIN) throw new ForbiddenError('Not allowed.');
    const why = reason?.trim() || (actor.role === Role.ADMIN ? 'Cancelled by Docnity' : 'Cancelled by patient');

    // Patients cancel an assigned visit through the ordinary booking cancel and
    // its rules; admin may cancel at any point before the visit is completed.
    const cancellable = actor.role === Role.ADMIN
      ? [...OPEN_STATUSES, InstantVisitStatus.ASSIGNED]
      : OPEN_STATUSES;
    const assignedStaffId = visit.assignedStaffId;
    const cancelled = await prisma.$transaction(async (tx) => {
      const claimed = await tx.instantVisit.updateMany({
        where: { id: bookingId, status: { in: cancellable } },
        data: { status: InstantVisitStatus.CANCELLED, cancelReason: why },
      });
      if (claimed.count !== 1) return false;
      const booking = await tx.serviceBooking.updateMany({
        where: { id: bookingId, status: { notIn: [BookingStatus.COMPLETED, BookingStatus.CANCELLED] } },
        data: { status: BookingStatus.CANCELLED },
      });
      if (booking.count !== 1) throw new ConflictError('This visit is already completed.');
      await tx.doctorBooking.updateMany({ where: { id: bookingId }, data: { status: BookingStatus.CANCELLED } });
      await tx.bookingPaymentSplit.updateMany({
        where: { bookingId, status: 'PENDING' }, data: { status: 'FAILED' },
      });
      await BookingRefundService.enqueue(tx, bookingId, why);
      return true;
    });
    if (!cancelled) {
      throw new ConflictError(visit.status === InstantVisitStatus.ASSIGNED
        ? 'A doctor has already been assigned. Cancel it from your booking instead.'
        : 'This visit is already closed.');
    }

    await BookingRefundService.drain(bookingId).catch((error) =>
      logger.warn(`Instant visit ${bookingId} refund drain deferred: ${(error as Error).message}`));
    await this.closeOffers(bookingId, 'CANCELLED');
    await syncBookingStatus(bookingId, BookingStatus.CANCELLED);
    if (actor.role === Role.ADMIN) {
      void notifyPatientServiceUpdate(visit.booking.patientId, 'Instant home visit', bookingId, BookingStatus.CANCELLED);
      if (assignedStaffId) await this.tellDoctorItIsOff(assignedStaffId, bookingId, 'CANCELLED', why);
    }
    return this.patientView(bookingId);
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  static async adminList(filter: {
    status?: InstantVisitStatus;
    q?: string;
    zoneId?: string;
    payment?: 'PAID' | 'UNPAID' | 'COD' | 'ONLINE' | 'WALLET';
    from?: Date;
    to?: Date;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, filter.page ?? 1);
    const limit = Math.min(50, Math.max(1, filter.limit ?? 20));
    const payment = filter.payment;
    const booking: Prisma.ServiceBookingWhereInput = {
      ...(payment === 'PAID' ? { isPaid: true } : {}),
      ...(payment === 'UNPAID' ? { isPaid: false } : {}),
      ...(payment === 'COD' || payment === 'ONLINE' || payment === 'WALLET' ? { paymentMethod: payment } : {}),
    };
    // Everything but the status, so the status counts describe this same search.
    const narrowed: Prisma.InstantVisitWhereInput = {
      ...(filter.zoneId ? { zoneId: filter.zoneId } : {}),
      ...(filter.from || filter.to ? { createdAt: { gte: filter.from, lte: filter.to } } : {}),
      ...(Object.keys(booking).length ? { booking } : {}),
      ...(filter.q ? { OR: [
        { id: { startsWith: filter.q.toLowerCase() } },
        ...(bookingNumberFrom(filter.q) != null ? [{ booking: { bookingNumber: bookingNumberFrom(filter.q) } }] : []),
        // The booking's notes hold the patient's name, phone, address and symptoms.
        { booking: { notes: { contains: filter.q, mode: 'insensitive' as const } } },
        { booking: { patient: { user: { name: { contains: filter.q, mode: 'insensitive' as const } } } } },
        { booking: { patient: { user: { phone: { contains: filter.q } } } } },
        { booking: { staff: { user: { name: { contains: filter.q, mode: 'insensitive' as const } } } } },
      ] } : {}),
    };
    const where: Prisma.InstantVisitWhereInput = {
      ...narrowed,
      // The default view is the work queue: everything still open, but not
      // checkouts that never got paid.
      status: filter.status ?? { in: DISPATCHABLE },
    };
    const [total, rows, counts] = await Promise.all([
      prisma.instantVisit.count({ where }),
      prisma.instantVisit.findMany({
        where,
        orderBy: [{ createdAt: filter.status ? 'desc' : 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          zone: { select: { id: true, name: true, city: true, defaultBroadcastRadiusKm: true } },
          booking: {
            select: {
              id: true, bookingNumber: true, status: true, amount: true, isPaid: true, paymentMethod: true, notes: true,
              startLocationLat: true, startLocationLng: true, createdAt: true,
              patient: { select: { user: { select: { name: true, phone: true } } } },
              staff: { select: { id: true, user: { select: { name: true, phone: true } } } },
            },
          },
          _count: { select: { offers: true } },
        },
      }),
      prisma.instantVisit.groupBy({ by: ['status'], where: narrowed, _count: { _all: true } }),
    ]);
    return {
      total, page, limit,
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      visits: rows.map((v) => {
        const notes = parseNotes(v.booking.notes);
        return {
          id: v.id,
          bookingNumber: v.booking.bookingNumber,
          reference: bookingReference({ id: v.id, bookingNumber: v.booking.bookingNumber }),
          status: v.status,
          bookingStatus: v.booking.status,
          createdAt: v.createdAt,
          zone: v.zone,
          speciality: v.speciality,
          symptoms: notes.symptoms ?? [],
          concern: notes.concern ?? null,
          address: notes.address ?? null,
          lat: v.booking.startLocationLat,
          lng: v.booking.startLocationLng,
          patient: {
            name: notes.patientName || v.booking.patient.user.name,
            phone: notes.patientPhone || v.booking.patient.user.phone,
            age: notes.patientAge ?? null,
            gender: notes.patientGender ?? null,
          },
          price: { listPrice: Number(v.listPrice), amount: Number(v.booking.amount), baseFee: Number(v.baseFee), charges: v.extraCharges },
          isPaid: v.booking.isPaid,
          paymentMethod: v.booking.paymentMethod,
          broadcastRadiusKm: v.broadcastRadiusKm,
          broadcastAt: v.broadcastAt,
          doctorsNotified: v._count.offers,
          assignedVia: v.assignedVia,
          assignedAt: v.assignedAt,
          doctor: v.booking.staff ? { staffId: v.booking.staff.id, name: v.booking.staff.user.name, phone: v.booking.staff.user.phone } : null,
          cancelReason: v.cancelReason,
        };
      }),
    };
  }

  /** Instant visits each of these doctors is on and has not finished. */
  static async activeInstantFor(staffIds: string[], exceptVisitId?: string): Promise<Map<string, ActiveInstant>> {
    if (staffIds.length === 0) return new Map();
    const visits = await prisma.instantVisit.findMany({
      where: {
        status: InstantVisitStatus.ASSIGNED,
        assignedStaffId: { in: staffIds },
        ...(exceptVisitId ? { id: { not: exceptVisitId } } : {}),
        booking: { status: { in: ADMIN_REVOCABLE } },
      },
      orderBy: { assignedAt: 'asc' },
      select: { id: true, assignedStaffId: true, assignedAt: true, booking: { select: { bookingNumber: true, status: true, notes: true } } },
    });
    const byStaff = new Map<string, ActiveInstant>();
    for (const v of visits) {
      if (!v.assignedStaffId || byStaff.has(v.assignedStaffId)) continue;
      byStaff.set(v.assignedStaffId, {
        visitId: v.id,
        reference: bookingReference({ id: v.id, bookingNumber: v.booking.bookingNumber }),
        bookingStatus: v.booking.status,
        patientName: String(parseNotes(v.booking.notes).patientName ?? 'Patient'),
        assignedAt: v.assignedAt,
      });
    }
    return byStaff;
  }

  /** Refuses a busy doctor unless admin has seen the warning and confirmed. */
  private static async assertNotBusy(staffId: string, doctorName: string, bookingId: string, confirmed: boolean) {
    if (confirmed) return;
    const active = (await this.activeInstantFor([staffId], bookingId)).get(staffId);
    if (active) throw new DoctorBusyError(doctorName, active);
  }

  /**
   * Every listed doctor admin may hand this visit to — not limited by radius.
   * Distance from the patient is shown when the doctor has a location, so the
   * nearest are easy to spot, but nobody is hidden for being far away.
   */
  static async listDoctors(bookingId: string, query?: string) {
    const visit = await prisma.instantVisit.findUnique({
      where: { id: bookingId }, include: { booking: { select: { startLocationLat: true, startLocationLng: true } } },
    });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    const q = query?.trim();
    const doctors = await prisma.staffProfile.findMany({
      where: {
        ...takingNewWork,
        staffType: StaffType.DOCTOR,
        doctorProfile: { isNot: null },
        ...(q ? { OR: [
          { user: { name: { contains: q, mode: 'insensitive' as const } } },
          { user: { phone: { contains: q } } },
          { doctorProfile: { speciality: { name: { contains: q, mode: 'insensitive' as const } } } },
        ] } : {}),
      },
      select: {
        id: true, isOnline: true, latitude: true, longitude: true, profilePicUrl: true,
        user: { select: { name: true, phone: true } },
        doctorProfile: { select: { experienceYears: true, consultationHome: true, speciality: { select: { name: true } } } },
      },
      take: 300,
    });
    const activeInstant = await this.activeInstantFor(doctors.map((d) => d.id), bookingId);
    const busy = new Set((await prisma.serviceBooking.findMany({
      where: {
        staffId: { in: doctors.map((d) => d.id) },
        status: { in: [BookingStatus.ACCEPTED, BookingStatus.ON_THE_WAY, BookingStatus.ARRIVED, BookingStatus.IN_PROGRESS] },
      },
      select: { staffId: true },
    })).map((row) => row.staffId));
    return doctors
      .map((d) => ({
        staffId: d.id,
        name: d.user.name,
        phone: d.user.phone,
        photo: d.profilePicUrl,
        isOnline: d.isOnline,
        takesHomeVisits: d.doctorProfile?.consultationHome ?? false,
        onActiveVisit: busy.has(d.id),
        // An instant visit this doctor is already on: admin is warned first.
        activeInstant: activeInstant.get(d.id) ?? null,
        speciality: d.doctorProfile?.speciality?.name ?? null,
        experienceYears: d.doctorProfile?.experienceYears ?? null,
        distanceKm: d.latitude != null && d.longitude != null
          ? Math.round(calculateHaversineDistance(d.latitude, d.longitude,
            visit.booking.startLocationLat, visit.booking.startLocationLng) * 100) / 100
          : null,
      }))
      .sort((x, y) => (x.distanceKm ?? Infinity) - (y.distanceKm ?? Infinity) || x.name.localeCompare(y.name));
  }

  /**
   * Who a broadcast reaches: every approved home-visit doctor whose saved
   * location is within the radius, online or not. Offline doctors hear about
   * it by push notification.
   */
  static async broadcastTargets(bookingId: string, radiusKm: number) {
    const visit = await prisma.instantVisit.findUnique({
      where: { id: bookingId }, include: { booking: { select: { startLocationLat: true, startLocationLng: true } } },
    });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    const doctors = await prisma.staffProfile.findMany({
      where: {
        ...takingNewWork,
        staffType: StaffType.DOCTOR,
        latitude: { not: null },
        longitude: { not: null },
        doctorProfile: { consultationHome: true },
      },
      select: { id: true, userId: true, isOnline: true, latitude: true, longitude: true },
    });
    return doctors
      .map((d) => ({
        staffId: d.id,
        userId: d.userId,
        isOnline: d.isOnline,
        distanceKm: Math.round(calculateHaversineDistance(
          d.latitude as number, d.longitude as number,
          visit.booking.startLocationLat, visit.booking.startLocationLng) * 100) / 100,
      }))
      .filter((d) => d.distanceKm <= radiusKm)
      .sort((x, y) => x.distanceKm - y.distanceKm);
  }

  /** Admin hands the visit to one doctor directly. */
  static async assign(adminUserId: string, bookingId: string, staffId: string, confirmBusy = false) {
    const doctor = await prisma.staffProfile.findUnique({
      where: { id: staffId }, include: { doctorProfile: true, user: { select: { name: true } } },
    });
    if (!doctor || doctor.staffType !== StaffType.DOCTOR || !doctor.doctorProfile) {
      throw new BadRequestError('Choose a doctor to assign.');
    }
    // Admin's call: any listed doctor, even one with home visits switched off.
    // They still have to be approved and taking work.
    await assertTakingNewWork({ staffProfileId: staffId });
    await this.assertNotBusy(staffId, doctor.user.name, bookingId, confirmBusy);
    await this.claim(bookingId, doctor, 'ADMIN', adminUserId);
    return this.patientView(bookingId);
  }

  /**
   * Admin moves an assigned visit to a different doctor — the first one cannot
   * make it. Only before the visit has started, and kept apart from [assign]
   * so assigning can never silently override a doctor who just accepted.
   */
  static async reassign(adminUserId: string, bookingId: string, staffId: string, confirmBusy = false) {
    const visit = await prisma.instantVisit.findUnique({ where: { id: bookingId } });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    if (visit.status !== InstantVisitStatus.ASSIGNED || !visit.assignedStaffId) {
      throw new ConflictError('Only an assigned visit can be reassigned. Use assign instead.');
    }
    if (visit.assignedStaffId === staffId) throw new BadRequestError('This doctor is already assigned.');
    const doctor = await prisma.staffProfile.findUnique({
      where: { id: staffId }, include: { doctorProfile: true, user: { select: { name: true } } },
    });
    if (!doctor || doctor.staffType !== StaffType.DOCTOR || !doctor.doctorProfile) throw new BadRequestError('Choose a doctor to assign.');
    await assertTakingNewWork({ staffProfileId: staffId });
    await this.assertNotBusy(staffId, doctor.user.name, bookingId, confirmBusy);

    const previous = visit.assignedStaffId;
    await prisma.$transaction(async (tx) => {
      const moved = await tx.instantVisit.updateMany({
        where: { id: bookingId, status: InstantVisitStatus.ASSIGNED, assignedStaffId: previous },
        data: { assignedStaffId: staffId, assignedVia: 'ADMIN', assignedAt: new Date(), assignedByUserId: adminUserId },
      });
      // Admin may move it at any point before completion. The new doctor
      // starts from "accepted", whatever stage the previous one had reached.
      const booking = await tx.serviceBooking.updateMany({
        where: { id: bookingId, status: { in: ADMIN_REVOCABLE }, staffId: previous },
        data: { staffId, status: BookingStatus.ACCEPTED },
      });
      if (moved.count !== 1 || booking.count !== 1) {
        throw new ConflictError('The visit is already completed or has changed. Refresh and try again.');
      }
      await tx.doctorBooking.updateMany({ where: { id: bookingId }, data: { doctorId: doctor.doctorProfile!.id, status: BookingStatus.ACCEPTED } });
    });

    await this.tellDoctorItIsOff(previous, bookingId, 'REASSIGNED');
    const booking = await prisma.serviceBooking.findUniqueOrThrow({ where: { id: bookingId } });
    const notes = parseNotes(booking.notes);
    void PushNotificationService.sendBookingToUser(doctor.userId, {
      id: bookingId, patientName: notes.patientName ?? 'Patient', patientPhone: notes.patientPhone ?? '',
      age: notes.patientAge ?? 0, gender: notes.patientGender ?? 'MALE', concern: notes.concern ?? '',
      consultationType: 'HOME_VISIT', amount: booking.amount.toString(), paymentMode: booking.paymentMethod, address: notes.address,
    }).catch(() => {});
    void notifyPatientServiceUpdate(booking.patientId, 'Instant home visit', bookingId, 'DOCTOR_CHANGED');
    logger.info(`Instant visit ${bookingId} reassigned from ${previous} to ${staffId} by ${adminUserId}.`);
    return this.patientView(bookingId);
  }

  /**
   * Offers the visit to every eligible doctor within `radiusKm` of the
   * patient. Repeating it with a wider radius reaches the doctors the first
   * one missed; doctors already offered are not notified twice.
   */
  static async broadcast(adminUserId: string, bookingId: string, radiusKm: number, excludeStaffIds: string[] = []) {
    const visit = await prisma.instantVisit.findUnique({
      where: { id: bookingId },
      include: { booking: true, _count: { select: { offers: true } } },
    });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    if (!DISPATCHABLE.includes(visit.status)) {
      throw new ConflictError(visit.status === InstantVisitStatus.AWAITING_PAYMENT
        ? 'This visit is still waiting for the patient\'s payment.'
        : 'This visit is no longer open.');
    }

    const reachable = (await this.broadcastTargets(bookingId, radiusKm)).filter((d) => !excludeStaffIds.includes(d.staffId));
    if (reachable.length === 0 && visit._count.offers === 0) {
      return { notified: 0, online: 0, totalOffered: 0, status: visit.status, message: `No home-visit doctors within ${radiusKm} km. Try a wider radius or assign manually.` };
    }

    const moved = await prisma.instantVisit.updateMany({
      where: { id: bookingId, status: { in: DISPATCHABLE } },
      data: { status: InstantVisitStatus.BROADCASTING, broadcastRadiusKm: radiusKm, broadcastAt: new Date() },
    });
    if (moved.count !== 1) throw new ConflictError('This visit was taken while you were broadcasting it.');

    const already = new Set((await prisma.instantVisitOffer.findMany({
      where: { visitId: bookingId }, select: { staffId: true },
    })).map((o) => o.staffId));
    const fresh = reachable.filter((d) => !already.has(d.staffId));
    if (fresh.length > 0) {
      await prisma.instantVisitOffer.createMany({
        data: fresh.map((d) => ({ visitId: bookingId, staffId: d.staffId, distanceKm: d.distanceKm })),
        skipDuplicates: true,
      });
    }

    const notes = parseNotes(visit.booking.notes);
    const fee = await prisma.doctorBooking.findUnique({ where: { id: bookingId }, select: { doctorFee: true } });
    for (const d of fresh) {
      const payload = this.offerCard(visit, notes, d.distanceKm, fee?.doctorFee != null ? Number(fee.doctorFee) : undefined);
      emitToStaff(d.userId, INSTANT_SOCKET_EVENTS.OFFER, payload);
      void PushNotificationService.sendToUser(
        d.userId,
        'Instant home visit nearby',
        `${payload.symptoms.slice(0, 2).join(', ') || 'A patient'} · ${d.distanceKm} km away · ₹${payload.doctorFee}. First to accept gets it.`,
        { type: 'INSTANT_VISIT_OFFER', bookingId, visitId: bookingId },
      ).catch((error) => logger.warn(`Instant offer push failed for ${d.userId}: ${(error as Error).message}`));
    }
    logger.info(`Instant visit ${bookingId} broadcast by ${adminUserId} within ${radiusKm} km to ${fresh.length} new doctor(s).`);
    return {
      notified: fresh.length,
      online: fresh.filter((d) => d.isOnline).length,
      totalOffered: already.size + fresh.length,
      status: InstantVisitStatus.BROADCASTING,
    };
  }

  /** Tells a doctor a visit they held is no longer theirs, in the app and by push. */
  private static async tellDoctorItIsOff(
    staffId: string, bookingId: string, why: 'UNASSIGNED' | 'REASSIGNED' | 'CANCELLED', note?: string,
  ) {
    const staff = await prisma.staffProfile.findUnique({ where: { id: staffId }, select: { userId: true } });
    if (!staff) return;
    emitToStaff(staff.userId, INSTANT_SOCKET_EVENTS.CLOSED, { visitId: bookingId, bookingId, reason: why });
    const title = why === 'CANCELLED' ? 'Visit cancelled' : why === 'REASSIGNED' ? 'Visit reassigned' : 'Visit revoked';
    const body = note?.trim() || (why === 'CANCELLED'
      ? 'Docnity has cancelled this instant home visit. You do not need to go.'
      : why === 'REASSIGNED'
        ? 'Docnity has moved this instant home visit to another doctor. You do not need to go.'
        : 'Docnity has taken this instant home visit off your schedule. You do not need to go.');
    void PushNotificationService.sendToUser(staff.userId, title, body, { type: `INSTANT_VISIT_${why}`, bookingId })
      .catch(() => {});
  }

  /**
   * Takes the visit off its doctor and offers it straight to doctors nearby —
   * one step, so the visit is never left with nobody looking at it. The doctor
   * it was taken from is not offered it again.
   */
  static async revokeAndBroadcast(adminUserId: string, bookingId: string, radiusKm: number, reason?: string) {
    const visit = await prisma.instantVisit.findUnique({ where: { id: bookingId } });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    const previous = visit.assignedStaffId;
    await this.unassign(adminUserId, bookingId, reason);
    return this.broadcast(adminUserId, bookingId, radiusKm, previous ? [previous] : []);
  }

  /** Takes a broadcast back: offers vanish and the visit returns to the queue. */
  static async withdrawBroadcast(adminUserId: string, bookingId: string) {
    const moved = await prisma.instantVisit.updateMany({
      where: { id: bookingId, status: InstantVisitStatus.BROADCASTING },
      data: { status: InstantVisitStatus.ADMIN_QUEUE, broadcastRadiusKm: null, broadcastAt: null },
    });
    if (moved.count !== 1) throw new ConflictError('This visit is not being broadcast any more.');
    await this.closeOffers(bookingId, 'REQUEUED');
    await prisma.instantVisitOffer.deleteMany({ where: { visitId: bookingId } });
    logger.info(`Instant visit ${bookingId} broadcast withdrawn by ${adminUserId}.`);
    return this.adminDetail(bookingId);
  }

  /** Takes the visit off its doctor before they set off; it returns to the queue. */
  static async unassign(adminUserId: string, bookingId: string, reason?: string) {
    const visit = await prisma.instantVisit.findUnique({ where: { id: bookingId } });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    const previous = visit.assignedStaffId;
    await prisma.$transaction(async (tx) => {
      const moved = await tx.instantVisit.updateMany({
        where: { id: bookingId, status: InstantVisitStatus.ASSIGNED, assignedStaffId: previous },
        data: { status: InstantVisitStatus.ADMIN_QUEUE, assignedStaffId: null, assignedVia: null, assignedAt: null, assignedByUserId: null },
      });
      const booking = await tx.serviceBooking.updateMany({
        where: { id: bookingId, status: { in: ADMIN_REVOCABLE }, staffId: previous },
        data: { status: BookingStatus.PENDING, staffId: null },
      });
      if (moved.count !== 1 || booking.count !== 1) {
        throw new ConflictError('Only an assigned visit that is not yet completed can be revoked.');
      }
      await tx.doctorBooking.updateMany({ where: { id: bookingId }, data: { status: BookingStatus.PENDING, doctorId: null } });
      await tx.instantVisitOffer.deleteMany({ where: { visitId: bookingId } });
    });
    if (previous) await this.tellDoctorItIsOff(previous, bookingId, 'UNASSIGNED', reason);
    const booking = await prisma.serviceBooking.findUnique({ where: { id: bookingId }, select: { patientId: true } });
    if (booking) void notifyPatientServiceUpdate(booking.patientId, 'Instant home visit', bookingId, 'FINDING_ANOTHER_DOCTOR');
    logger.info(`Instant visit ${bookingId} unassigned from ${previous} by ${adminUserId}.`);
    return this.adminDetail(bookingId);
  }

  /** Everything about one visit, for the admin detail panel. */
  static async adminDetail(bookingId: string) {
    const visit = await prisma.instantVisit.findUnique({
      where: { id: bookingId },
      include: {
        zone: { select: { id: true, name: true, city: true, defaultBroadcastRadiusKm: true } },
        offers: { orderBy: { distanceKm: 'asc' } },
        booking: {
          include: {
            patient: { select: { user: { select: { id: true, name: true, phone: true, email: true } } } },
            paymentSplits: { orderBy: { createdAt: 'asc' } },
            staff: { select: { id: true, profilePicUrl: true, isOnline: true, user: { select: { name: true, phone: true } },
              doctorProfile: { select: { experienceYears: true, speciality: { select: { name: true } } } } } },
          },
        },
      },
    });
    if (!visit) throw new NotFoundError('Instant visit not found.');
    const b = visit.booking;
    const notes = parseNotes(b.notes);
    const [doctorBooking, offerStaff, refunds, assignedBy] = await Promise.all([
      prisma.doctorBooking.findUnique({ where: { id: bookingId }, select: { doctorFee: true, platformCommission: true } }),
      prisma.staffProfile.findMany({
        where: { id: { in: visit.offers.map((o) => o.staffId) } },
        select: { id: true, isOnline: true, user: { select: { name: true, phone: true } } },
      }),
      prisma.bookingRefund.findMany({ where: { bookingId }, select: { method: true, amountPaise: true, status: true, createdAt: true } }),
      visit.assignedByUserId ? prisma.user.findUnique({ where: { id: visit.assignedByUserId }, select: { name: true } }) : null,
    ]);
    const staffById = new Map(offerStaff.map((s) => [s.id, s]));
    const paidAt = b.paymentSplits.filter((p) => p.settledAt).map((p) => p.settledAt!.getTime());
    const timeline = [
      { label: 'Request placed', at: visit.createdAt },
      ...(paidAt.length ? [{ label: b.isPaid ? 'Payment received' : 'Wallet share paid', at: new Date(Math.max(...paidAt)) }] : []),
      ...(visit.broadcastAt ? [{ label: `Broadcast within ${visit.broadcastRadiusKm} km`, at: visit.broadcastAt }] : []),
      ...(visit.assignedAt ? [{ label: visit.assignedVia === 'BROADCAST' ? 'Doctor accepted' : 'Doctor assigned by admin', at: visit.assignedAt }] : []),
      ...(visit.status === InstantVisitStatus.CANCELLED ? [{ label: 'Cancelled', at: visit.updatedAt }] : []),
    ].sort((x, y) => x.at.getTime() - y.at.getTime());

    return {
      id: visit.id,
      reference: bookingReference({ id: visit.id, bookingNumber: b.bookingNumber }),
      status: visit.status,
      bookingStatus: b.status,
      createdAt: visit.createdAt,
      zone: visit.zone,
      speciality: visit.speciality,
      patient: {
        userId: b.patient.user.id,
        accountName: b.patient.user.name,
        accountPhone: b.patient.user.phone,
        email: b.patient.user.email,
        name: notes.patientName ?? b.patient.user.name,
        phone: notes.patientPhone ?? b.patient.user.phone,
        age: notes.patientAge ?? null,
        gender: notes.patientGender ?? null,
      },
      symptoms: Array.isArray(notes.symptoms) ? notes.symptoms : [],
      concern: notes.concern ?? null,
      address: notes.address ?? null,
      location: { lat: b.startLocationLat, lng: b.startLocationLng },
      prescriptionUrl: b.prescriptionUrl,
      price: {
        baseFee: Number(visit.baseFee),
        charges: visit.extraCharges,
        listPrice: Number(visit.listPrice),
        couponCode: b.couponCode,
        discount: Number(b.discountAmount),
        amount: Number(b.amount),
        walletPaid: Number(b.walletAmount),
        doctorFee: doctorBooking?.doctorFee != null ? Number(doctorBooking.doctorFee) : null,
        platformCommission: doctorBooking?.platformCommission != null ? Number(doctorBooking.platformCommission) : null,
      },
      payment: {
        isPaid: b.isPaid,
        method: b.paymentMethod,
        status: b.paymentStatus,
        razorpayOrderId: b.razorpayOrderId,
        razorpayPaymentId: b.razorpayPaymentId,
        splits: b.paymentSplits.map((p) => ({ method: p.method, amount: Number(p.amount), status: p.status, reference: p.reference, settledAt: p.settledAt })),
        refunds: refunds.map((r) => ({ method: r.method, amount: r.amountPaise / 100, status: r.status, createdAt: r.createdAt })),
      },
      dispatch: {
        broadcastRadiusKm: visit.broadcastRadiusKm,
        broadcastAt: visit.broadcastAt,
        offers: visit.offers.map((o) => {
          const s = staffById.get(o.staffId);
          return { staffId: o.staffId, name: s?.user.name ?? 'Doctor', phone: s?.user.phone ?? null, isOnline: s?.isOnline ?? false, distanceKm: o.distanceKm, offeredAt: o.createdAt };
        }),
        assignedVia: visit.assignedVia,
        assignedAt: visit.assignedAt,
        assignedBy: assignedBy?.name ?? null,
        cancelReason: visit.cancelReason,
      },
      doctor: b.staff ? {
        staffId: b.staff.id,
        name: b.staff.user.name,
        phone: b.staff.user.phone,
        photo: b.staff.profilePicUrl,
        isOnline: b.staff.isOnline,
        speciality: b.staff.doctorProfile?.speciality?.name ?? null,
        experienceYears: b.staff.doctorProfile?.experienceYears ?? null,
      } : null,
      timeline,
      // What admin may do right now, so the panel never offers a dead button.
      actions: (() => {
        const revocable = visit.status === InstantVisitStatus.ASSIGNED && ADMIN_REVOCABLE.includes(b.status);
        return {
          assign: DISPATCHABLE.includes(visit.status),
          broadcast: DISPATCHABLE.includes(visit.status),
          withdrawBroadcast: visit.status === InstantVisitStatus.BROADCASTING,
          reassign: revocable,
          unassign: revocable,
          revokeAndBroadcast: revocable,
          cancel: OPEN_STATUSES.includes(visit.status) || revocable,
        };
      })(),
    };
  }

  // ─── Doctor ───────────────────────────────────────────────────────────────

  private static offerCard(
    visit: { id: string; speciality: string | null; createdAt: Date; booking: { amount: Prisma.Decimal } },
    notes: Record<string, any>,
    distanceKm: number,
    doctorFee?: number,
  ) {
    const address = typeof notes.address === 'string' ? notes.address : '';
    return {
      visitId: visit.id,
      bookingId: visit.id,
      speciality: visit.speciality,
      symptoms: Array.isArray(notes.symptoms) ? notes.symptoms as string[] : [],
      concern: notes.concern ?? null,
      // The same details an ordinary pending request shows. The phone number
      // is not here: as with every booking, contact opens once accepted.
      patientName: String(notes.patientName ?? 'Patient'),
      patientFirstName: String(notes.patientName ?? 'Patient').split(' ')[0],
      patientAge: notes.patientAge ?? null,
      patientGender: notes.patientGender ?? null,
      address,
      area: address.split(',').slice(-3).join(',').trim(),
      distanceKm,
      // The booking's full fare, shown on the card like any other request.
      amount: Number(visit.booking.amount),
      doctorFee: doctorFee ?? Number(visit.booking.amount),
      requestedAt: visit.createdAt,
    };
  }

  private static async doctorFor(userId: string) {
    const staff = await prisma.staffProfile.findUnique({ where: { userId }, include: { doctorProfile: true } });
    if (!staff || staff.staffType !== StaffType.DOCTOR || !staff.doctorProfile) {
      throw new ForbiddenError('Only doctors can take instant home visits.');
    }
    if (staff.verificationStatus !== VerificationStatus.APPROVED) {
      throw new ForbiddenError('Your profile must be approved before you can accept visits.');
    }
    return staff;
  }

  /** Requests offered to this doctor that nobody has taken yet. */
  static async openForDoctor(userId: string) {
    const staff = await this.doctorFor(userId);
    const offers = await prisma.instantVisitOffer.findMany({
      where: { staffId: staff.id, visit: { status: InstantVisitStatus.BROADCASTING } },
      orderBy: { createdAt: 'desc' },
      include: { visit: { include: { booking: { select: { amount: true, notes: true } } } } },
    });
    const fees = await prisma.doctorBooking.findMany({
      where: { id: { in: offers.map((o) => o.visitId) } }, select: { id: true, doctorFee: true },
    });
    const feeById = new Map(fees.map((f) => [f.id, f.doctorFee != null ? Number(f.doctorFee) : undefined]));
    return offers.map((o) => this.offerCard(o.visit, parseNotes(o.visit.booking.notes), o.distanceKm, feeById.get(o.visitId)));
  }

  /**
   * The full request, for a doctor it was offered to — what an ordinary
   * pending booking shows: patient, symptoms, address and map, prescription,
   * fare. Only while it is still open, and only to doctors who were offered it.
   */
  static async offerDetail(userId: string, bookingId: string) {
    const staff = await this.doctorFor(userId);
    const offer = await prisma.instantVisitOffer.findUnique({
      where: { visitId_staffId: { visitId: bookingId, staffId: staff.id } },
      include: { visit: { include: { booking: true } } },
    });
    if (!offer) throw new ForbiddenError('This request was not offered to you.');
    if (offer.visit.status !== InstantVisitStatus.BROADCASTING) {
      throw new ConflictError(offer.visit.status === InstantVisitStatus.ASSIGNED
        ? 'Another doctor has already accepted this visit.'
        : 'This request is no longer open.');
    }
    const b = offer.visit.booking;
    const notes = parseNotes(b.notes);
    const fee = await prisma.doctorBooking.findUnique({ where: { id: bookingId }, select: { doctorFee: true } });
    return {
      ...this.offerCard(offer.visit, notes, offer.distanceKm, fee?.doctorFee != null ? Number(fee.doctorFee) : undefined),
      location: { lat: b.startLocationLat, lng: b.startLocationLng },
      prescriptionUrl: b.prescriptionUrl,
      paymentMethod: b.paymentMethod,
      isPaid: b.isPaid,
      arrivalWindowMinutes: { ...INSTANT_ARRIVAL_MINUTES },
      offeredAt: offer.createdAt,
    };
  }

  /** First doctor to accept a broadcast takes it; everyone else gets a 409. */
  static async accept(userId: string, bookingId: string) {
    const staff = await this.doctorFor(userId);
    await assertTakingNewWork({ staffProfileId: staff.id });
    const offer = await prisma.instantVisitOffer.findUnique({
      where: { visitId_staffId: { visitId: bookingId, staffId: staff.id } },
    });
    if (!offer) throw new ForbiddenError('This request was not offered to you.');
    await this.claim(bookingId, staff, 'BROADCAST', null);
    const { BookingsService } = await import('../bookings/bookings.service');
    return BookingsService.getBookingById(bookingId, userId, Role.STAFF);
  }

  /** A doctor passes on an offer; it disappears from their list. */
  static async decline(userId: string, bookingId: string) {
    const staff = await this.doctorFor(userId);
    await prisma.instantVisitOffer.deleteMany({ where: { visitId: bookingId, staffId: staff.id } });
    return { declined: true };
  }

  /**
   * The single place a visit gets its doctor. The status check and the write
   * are one statement, so of any number of concurrent claims exactly one
   * matches the row; the rest see zero rows updated and are told it is gone.
   */
  private static async claim(
    bookingId: string,
    doctor: { id: string; userId: string; doctorProfile: { id: string } | null },
    via: 'ADMIN' | 'BROADCAST',
    adminUserId: string | null,
  ) {
    const from = via === 'BROADCAST' ? [InstantVisitStatus.BROADCASTING] : DISPATCHABLE;
    const won = await prisma.$transaction(async (tx) => {
      const claimed = await tx.instantVisit.updateMany({
        where: { id: bookingId, status: { in: from } },
        data: {
          status: InstantVisitStatus.ASSIGNED, assignedStaffId: doctor.id, assignedVia: via,
          assignedAt: new Date(), assignedByUserId: adminUserId,
        },
      });
      if (claimed.count !== 1) return false;
      const booking = await tx.serviceBooking.updateMany({
        where: { id: bookingId, status: BookingStatus.PENDING, staffId: null },
        data: { staffId: doctor.id, status: BookingStatus.ACCEPTED },
      });
      // The booking moved under us (cancelled through another path): undo.
      if (booking.count !== 1) throw new ConflictError('This visit is no longer open.');
      await tx.doctorBooking.updateMany({
        where: { id: bookingId },
        data: { doctorId: doctor.doctorProfile!.id, status: BookingStatus.ACCEPTED },
      });
      return true;
    });
    if (!won) {
      const latest = await prisma.instantVisit.findUnique({ where: { id: bookingId }, select: { status: true } });
      if (!latest) throw new NotFoundError('Instant visit not found.');
      if (latest.status === InstantVisitStatus.ASSIGNED) throw new ConflictError('Another doctor has already accepted this visit.');
      if (latest.status === InstantVisitStatus.AWAITING_PAYMENT) throw new ConflictError('This visit is still waiting for the patient\'s payment.');
      throw new ConflictError('This visit is no longer open.');
    }

    logger.info(`Instant visit ${bookingId} assigned to doctor ${doctor.id} via ${via}.`);
    await this.closeOffers(bookingId, 'TAKEN', doctor.id);
    await syncBookingStatus(bookingId, BookingStatus.ACCEPTED);
    const booking = await prisma.serviceBooking.findUnique({ where: { id: bookingId } });
    if (booking) {
      void notifyPatientServiceUpdate(booking.patientId, 'Instant home visit', bookingId, BookingStatus.ACCEPTED);
      if (via === 'ADMIN') {
        const notes = parseNotes(booking.notes);
        void PushNotificationService.sendBookingToUser(doctor.userId, {
          id: bookingId,
          patientName: notes.patientName ?? 'Patient',
          patientPhone: notes.patientPhone ?? '',
          age: notes.patientAge ?? 0,
          gender: notes.patientGender ?? 'MALE',
          concern: notes.concern ?? '',
          consultationType: 'HOME_VISIT',
          amount: booking.amount.toString(),
          paymentMode: booking.paymentMethod,
          address: notes.address,
        }).catch((error) => logger.warn(`Instant assign push failed: ${(error as Error).message}`));
      }
    }
  }

  /** Makes the request vanish from every doctor it was offered to, bar the winner. */
  private static async closeOffers(bookingId: string, reason: 'TAKEN' | 'CANCELLED' | 'REQUEUED', winnerStaffId?: string) {
    const offers = await prisma.instantVisitOffer.findMany({
      where: { visitId: bookingId, ...(winnerStaffId ? { staffId: { not: winnerStaffId } } : {}) },
      select: { staffId: true },
    });
    if (offers.length === 0) return;
    const staff = await prisma.staffProfile.findMany({
      where: { id: { in: offers.map((o) => o.staffId) } }, select: { userId: true },
    });
    for (const s of staff) emitToStaff(s.userId, INSTANT_SOCKET_EVENTS.CLOSED, { visitId: bookingId, bookingId, reason });
  }

  // ─── Hooks from the rest of the booking system ────────────────────────────

  private static announceToAdmin(bookingId: string, patientUserId: string) {
    onBookingCreated(bookingId);
    void prisma.serviceBooking.findUnique({ where: { id: bookingId }, select: { amount: true } }).then((b) => {
      if (b) leadsOnBookingCreated({ userId: patientUserId, bookingId, serviceType: 'DOCTOR_VISIT', amount: b.amount });
    }).catch(() => {});
  }

  /**
   * True when this booking is an instant visit, whose dispatch belongs to
   * admin rather than to the automatic broadcast. Never throws: a database
   * without the instant tables simply has no instant visits.
   */
  static async isInstant(bookingId: string): Promise<boolean> {
    try {
      return (await prisma.instantVisit.count({ where: { id: bookingId } })) > 0;
    } catch {
      return false;
    }
  }

  /** Online share captured: the visit joins the admin queue. */
  static async onPaymentSettled(bookingId: string): Promise<boolean> {
    try {
      const visit = await prisma.instantVisit.findUnique({
        where: { id: bookingId }, include: { booking: { include: { patient: { select: { userId: true } } } } },
      });
      if (!visit) return false;
      const moved = await prisma.instantVisit.updateMany({
        where: { id: bookingId, status: InstantVisitStatus.AWAITING_PAYMENT },
        data: { status: InstantVisitStatus.ADMIN_QUEUE },
      });
      if (moved.count === 1) logger.info(`Instant visit ${bookingId} paid; now in the admin queue.`);
      return true;
    } catch (error) {
      logger.warn(`Instant visit payment hook failed for ${bookingId}: ${(error as Error).message}`);
      return false;
    }
  }

  /** The booking was cancelled through another path; close its dispatch too. */
  static async onBookingCancelled(bookingId: string): Promise<void> {
    try {
      const moved = await prisma.instantVisit.updateMany({
        where: { id: bookingId, status: { not: InstantVisitStatus.CANCELLED } },
        data: { status: InstantVisitStatus.CANCELLED },
      });
      if (moved.count === 1) await this.closeOffers(bookingId, 'CANCELLED');
    } catch (error) {
      logger.warn(`Instant visit cancel hook failed for ${bookingId}: ${(error as Error).message}`);
    }
  }

  /**
   * The assigned doctor dropped the visit. It goes back to admin with a clean
   * slate: earlier offers are withdrawn so the doctor who dropped it cannot
   * re-take it from a stale card.
   */
  static async onBookingReleased(bookingId: string): Promise<void> {
    try {
      const moved = await prisma.instantVisit.updateMany({
        where: { id: bookingId, status: InstantVisitStatus.ASSIGNED },
        data: { status: InstantVisitStatus.ADMIN_QUEUE, assignedStaffId: null, assignedVia: null, assignedAt: null, assignedByUserId: null },
      });
      if (moved.count === 1) {
        await this.closeOffers(bookingId, 'REQUEUED');
        await prisma.instantVisitOffer.deleteMany({ where: { visitId: bookingId } });
        onBookingCreated(bookingId);
      }
    } catch (error) {
      logger.warn(`Instant visit release hook failed for ${bookingId}: ${(error as Error).message}`);
    }
  }
}

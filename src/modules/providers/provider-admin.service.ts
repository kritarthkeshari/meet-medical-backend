import { bookingReferencesFor } from '../../utils/booking-reference';
import { doctorAdminPricingSchema } from '../doctor/doctor-fee.service';
import { Prisma, StaffType, TransactionStatus, TransactionType } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { WalletService } from '../wallet/wallet.service';
import { withEntryText } from '../wallet/wallet-entry';
import { NotificationsService } from '../notifications/notifications.service';
import { doctorPrice, doctorPricing } from '../doctor/doctor-pricing';
import { isoWeekday } from '../doctor/doctor-slots.service';
import { listStatusEvents } from './provider-availability';

/**
 * Everything the admin's provider page shows and does, for one provider.
 *
 * A provider's work is spread over three booking tables — service bookings,
 * nursing requests and doctor bookings — and a doctor visit exists in two of
 * them under the same id. This module is where they are read as one history,
 * with what happened to each visit, what it paid, and any penalty against it.
 */

export type BookingKind = 'SERVICE' | 'NURSING' | 'DOCTOR';
export type HistoryFilter = 'ALL' | 'UPCOMING' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED' | 'RESCHEDULED';

const ACTIVE_STATUSES = ['ACCEPTED', 'NURSE_ASSIGNED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'];

const money = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

const humanise = (value: string) =>
  value
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

function patientFrom(details: string | null | undefined, fallbackName?: string | null, fallbackPhone?: string | null) {
  if (details) {
    try {
      const parsed = JSON.parse(details);
      return {
        name: parsed.name || parsed.patientName || fallbackName || 'Patient',
        phone: parsed.phone || parsed.patientPhone || fallbackPhone || null,
      };
    } catch {
      /* plain text notes */
    }
  }
  return { name: fallbackName || 'Patient', phone: fallbackPhone || null };
}

/** The provider behind a user id, or a clear 404. */
async function findProvider(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      staffProfile: {
        include: {
          educations: { orderBy: { createdAt: 'desc' } },
          documents: { orderBy: { createdAt: 'desc' } },
          doctorProfile: { include: { speciality: true, symptoms: true, feeRequests: { orderBy: { createdAt: 'desc' }, take: 20 } } },
          radiusRequests: { orderBy: { createdAt: 'desc' }, take: 20 },
        },
      },
    },
  });
  if (!user || !user.staffProfile) throw new NotFoundError('Provider not found');
  return { user, staff: user.staffProfile };
}

/** The provider page header and every tab except history and wallet. */
export async function getProviderOverview(userId: string) {
  const { user, staff } = await findProvider(userId);
  const doctorId = staff.doctorProfile?.id ?? null;

  const [
    serviceCounts,
    nursingCounts,
    doctorCounts,
    earningAgg,
    penaltyAgg,
    creditAgg,
    pendingWithdrawalAgg,
    reviewAgg,
    cashCollected,
    nursingCashCollected,
  ] = await Promise.all([
    prisma.serviceBooking.groupBy({
      by: ['status'],
      // A doctor visit is also a service booking under the same id; the doctor
      // table is counted instead, so it is not counted twice.
      where: { staffId: staff.id, ...(doctorId ? { serviceType: { not: 'DOCTOR_VISIT' } } : {}) },
      _count: { _all: true },
    }),
    prisma.nursingRequest.groupBy({ by: ['status'], where: { nurseId: staff.id }, _count: { _all: true } }),
    doctorId
      ? prisma.doctorBooking.groupBy({ by: ['status'], where: { doctorId }, _count: { _all: true } })
      : Promise.resolve([] as { status: string; _count: { _all: number } }[]),
    prisma.walletTransaction.aggregate({
      where: { staffProfileId: staff.id, type: TransactionType.EARNING, status: TransactionStatus.COMPLETED },
      _sum: { amount: true },
    }),
    prisma.walletTransaction.aggregate({
      where: { staffProfileId: staff.id, type: TransactionType.DEDUCTION, status: TransactionStatus.COMPLETED },
      _sum: { amount: true },
      _count: { _all: true },
    }),
    prisma.walletTransaction.aggregate({
      where: { staffProfileId: staff.id, type: TransactionType.BONUS, status: TransactionStatus.COMPLETED },
      _sum: { amount: true },
    }),
    prisma.walletTransaction.aggregate({
      where: { staffProfileId: staff.id, type: TransactionType.WITHDRAWAL, status: TransactionStatus.PENDING },
      _sum: { amount: true },
    }),
    prisma.review.aggregate({ where: { staffProfileId: staff.id, status: 'APPROVED' }, _count: { _all: true } }),
    // Cash the provider took at the door for completed visits: what they are
    // holding on Docnity's behalf.
    prisma.serviceBooking.aggregate({
      where: { staffId: staff.id, status: 'COMPLETED', paymentMethod: 'COD' },
      _sum: { amount: true },
      _count: { _all: true },
    }),
    // Home-care requests live in their own table and are paid in cash too.
    prisma.nursingRequest.aggregate({
      where: { nurseId: staff.id, status: 'COMPLETED', paymentMethod: 'COD' },
      _sum: { estimatedPrice: true },
      _count: { _all: true },
    }),
  ]);

  const counts: Record<string, number> = {};
  for (const row of [...serviceCounts, ...nursingCounts, ...doctorCounts]) {
    counts[row.status] = (counts[row.status] ?? 0) + row._count._all;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  const [rescheduledCount, statusEvents] = await Promise.all([
    countRescheduled(staff.id, doctorId),
    listStatusEvents(staff.id),
  ]);

  const price = staff.doctorProfile ? doctorPrice(staff.doctorProfile) : null;

  return {
    user: {
      id: user.id,
      name: user.name,
      phone: user.phone,
      email: user.email,
      status: user.status,
      createdAt: user.createdAt,
      lastActiveAt: user.lastActiveAt,
    },
    profile: {
      id: staff.id,
      staffType: staff.staffType,
      verificationStatus: staff.verificationStatus,
      rating: staff.rating,
      isOnline: staff.isOnline,
      gender: staff.gender,
      dob: staff.dob,
      bio: staff.bio,
      profilePicUrl: staff.profilePicUrl,
      addressLabel: staff.addressLabel,
      addressText: staff.addressText,
      latitude: staff.latitude,
      longitude: staff.longitude,
      lastLocationAt: staff.lastLocationAt,
      serviceRadiusKm: staff.serviceRadiusKm,
      radiusLockedByAdmin: staff.radiusLockedByAdmin,
      registrationReferenceNo: staff.registrationReferenceNo,
      // Documents uploaded by older app builds live only in this JSON blob.
      registrationData: staff.registrationData,
      allowResubmit: staff.allowResubmit,
      rejectionReason: staff.rejectionReason,
      rejectionDate: staff.rejectionDate,
      bankDetails: staff.bankDetails,
      educations: staff.educations,
      documents: staff.documents,
      radiusRequests: staff.radiusRequests,
      createdAt: staff.createdAt,
    },
    // Whether the provider is in service, and every change to that.
    availability: {
      accountStatus: user.status,
      isPublished: staff.isPublished,
      unpublishedReason: staff.unpublishedReason,
      suspensionReason: staff.suspensionReason,
      suspendedUntil: staff.suspendedUntil,
      takingNewWork: staff.isPublished && (user.status === 'ACTIVE' || user.status === 'PENDING'),
      history: statusEvents,
    },
    doctor: staff.doctorProfile
      ? {
          id: staff.doctorProfile.id,
          speciality: staff.doctorProfile.speciality,
          symptoms: staff.doctorProfile.symptoms,
          experienceYears: staff.doctorProfile.experienceYears,
          languages: staff.doctorProfile.languages,
          qualifications: staff.doctorProfile.qualifications,
          medicalCouncilRegNo: staff.doctorProfile.medicalCouncilRegNo,
          clinicName: staff.doctorProfile.clinicName,
          consultationVideo: staff.doctorProfile.consultationVideo,
          consultationHome: staff.doctorProfile.consultationHome,
          workingHoursStart: staff.doctorProfile.workingHoursStart,
          workingHoursEnd: staff.doctorProfile.workingHoursEnd,
          slotDurationMinutes: staff.doctorProfile.slotDurationMinutes,
          feeRequests: staff.doctorProfile.feeRequests,
          pricing: {
            ...doctorPricing(staff.doctorProfile),
            doctorFee: price?.doctorFee ?? null,
            platformCommission: price?.platformCommission ?? 0,
            patientPrice: price?.total ?? null,
          },
        }
      : null,
    stats: {
      totalBookings: total,
      completed: counts.COMPLETED ?? 0,
      cancelled: counts.CANCELLED ?? 0,
      upcoming: counts.PENDING ?? 0,
      active: ACTIVE_STATUSES.reduce((sum, s) => sum + (counts[s] ?? 0), 0),
      rescheduled: rescheduledCount,
      reviews: reviewAgg._count._all,
    },
    wallet: {
      balance: Number(staff.walletBalance),
      pendingWithdrawals: money(pendingWithdrawalAgg._sum.amount) ?? 0,
      lifetimeEarnings: money(earningAgg._sum.amount) ?? 0,
      penaltiesTotal: money(penaltyAgg._sum.amount) ?? 0,
      penaltiesCount: penaltyAgg._count._all,
      creditsTotal: money(creditAgg._sum.amount) ?? 0,
      cashCollected:
        (money(cashCollected._sum.amount) ?? 0) + (money(nursingCashCollected._sum.estimatedPrice) ?? 0),
      cashCollectedVisits: cashCollected._count._all + nursingCashCollected._count._all,
    },
  };
}

/** How many of this provider's bookings have been moved at least once. */
async function countRescheduled(staffProfileId: string, doctorId: string | null) {
  const ids = await providerBookingIds(staffProfileId, doctorId);
  if (ids.length === 0) return 0;
  const moved = await prisma.bookingEvent.findMany({
    where: { bookingId: { in: ids }, kind: 'RESCHEDULED' },
    distinct: ['bookingId'],
    select: { bookingId: true },
  });
  return moved.length;
}

async function providerBookingIds(staffProfileId: string, doctorId: string | null) {
  const [service, nursing, doctor] = await Promise.all([
    prisma.serviceBooking.findMany({ where: { staffId: staffProfileId }, select: { id: true } }),
    prisma.nursingRequest.findMany({ where: { nurseId: staffProfileId }, select: { id: true } }),
    doctorId ? prisma.doctorBooking.findMany({ where: { doctorId }, select: { id: true } }) : Promise.resolve([]),
  ]);
  return [...new Set([...service, ...nursing, ...doctor].map((r) => r.id))];
}

export interface HistoryItem {
  id: string;
  kind: BookingKind;
  bookingNumber: number | null;
  serviceLabel: string;
  patientName: string;
  patientPhone: string | null;
  address: string | null;
  scheduledAt: string;
  createdAt: string;
  status: string;
  amount: number | null;
  doctorFee: number | null;
  platformCommission: number | null;
  paymentMethod: string | null;
  isPaid: boolean;
  events: { kind: string; actor: string; reason: string | null; fromAt: string | null; toAt: string | null; createdAt: string }[];
  penalties: { id: string; amount: number; reason: string | null; createdAt: string }[];
  rescheduleCount: number;
  cancelReason: string | null;
}

/**
 * Every visit this provider was given, newest first, with what happened to it.
 *
 * Read in full and merged here rather than paged per table: a provider's own
 * history is hundreds of rows, not millions, and merging three sorted pages
 * correctly is more code than it saves.
 */
export async function listProviderBookings(
  userId: string,
  options: { filter?: HistoryFilter; page?: number; limit?: number; search?: string },
) {
  const { staff } = await findProvider(userId);
  const doctorId = staff.doctorProfile?.id ?? null;
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const page = Math.max(options.page ?? 1, 1);

  const [serviceRows, nursingRows, doctorRows] = await Promise.all([
    prisma.serviceBooking.findMany({
      where: { staffId: staff.id },
      include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
      orderBy: { scheduledAt: 'desc' },
      take: 2000,
    }),
    prisma.nursingRequest.findMany({
      where: { nurseId: staff.id },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        nursingService: { select: { name: true } },
      },
      orderBy: { scheduledAt: 'desc' },
      take: 2000,
    }),
    doctorId
      ? prisma.doctorBooking.findMany({
          where: { doctorId },
          include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
          orderBy: { scheduledAt: 'desc' },
          take: 2000,
        })
      : Promise.resolve([]),
  ]);

  const byId = new Map<string, HistoryItem>();

  for (const b of serviceRows) {
    const patient = patientFrom(null, b.patient?.user?.name, b.patient?.user?.phone);
    byId.set(b.id, {
      id: b.id,
      bookingNumber: b.bookingNumber,
      kind: 'SERVICE',
      serviceLabel: humanise(String(b.serviceType)),
      patientName: patient.name,
      patientPhone: patient.phone,
      address: null,
      scheduledAt: b.scheduledAt.toISOString(),
      createdAt: b.createdAt.toISOString(),
      status: b.status,
      amount: money(b.amount),
      doctorFee: null,
      platformCommission: null,
      paymentMethod: b.paymentMethod,
      isPaid: b.isPaid,
      events: [],
      penalties: [],
      rescheduleCount: 0,
      cancelReason: null,
    });
  }

  for (const r of nursingRows) {
    const patient = patientFrom(r.patientDetails, r.patient?.user?.name, r.patient?.user?.phone);
    byId.set(r.id, {
      id: r.id,
      bookingNumber: r.bookingNumber,
      kind: 'NURSING',
      serviceLabel: r.nursingService?.name?.trim() || 'Home care',
      patientName: patient.name,
      patientPhone: patient.phone,
      address: r.address,
      scheduledAt: r.scheduledAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      status: r.status,
      amount: money(r.estimatedPrice),
      doctorFee: null,
      platformCommission: null,
      paymentMethod: r.paymentMethod,
      isPaid: r.isPaid,
      events: [],
      penalties: [],
      rescheduleCount: 0,
      cancelReason: null,
    });
  }

  // The doctor table wins over its service-booking twin: it knows the
  // consultation type, the patient's details and the fee split.
  for (const d of doctorRows) {
    const patient = patientFrom(d.patientDetails, d.patient?.user?.name, d.patient?.user?.phone);
    byId.set(d.id, {
      id: d.id,
      bookingNumber: d.bookingNumber,
      kind: 'DOCTOR',
      serviceLabel: d.consultationType === 'VIDEO' ? 'Video consultation' : 'Home visit consultation',
      patientName: patient.name,
      patientPhone: patient.phone,
      address: d.address,
      scheduledAt: d.scheduledAt.toISOString(),
      createdAt: d.createdAt.toISOString(),
      status: d.status,
      amount: money(d.amount),
      doctorFee: money(d.doctorFee),
      platformCommission: money(d.platformCommission),
      paymentMethod: d.paymentMethod,
      isPaid: d.isPaid,
      events: [],
      penalties: [],
      rescheduleCount: 0,
      cancelReason: null,
    });
  }

  const ids = [...byId.keys()];
  const [events, penalties] = ids.length
    ? await Promise.all([
        prisma.bookingEvent.findMany({ where: { bookingId: { in: ids } }, orderBy: { createdAt: 'asc' } }),
        prisma.walletTransaction.findMany({
          where: {
            staffProfileId: staff.id,
            type: TransactionType.DEDUCTION,
            OR: [
              { bookingId: { in: ids } },
              { nursingRequestId: { in: ids } },
              { doctorBookingId: { in: ids } },
            ],
          },
          orderBy: { createdAt: 'desc' },
        }),
      ])
    : [[], []];

  for (const e of events) {
    const item = byId.get(e.bookingId);
    if (!item) continue;
    item.events.push({
      kind: e.kind,
      actor: e.actor,
      reason: e.reason,
      fromAt: e.fromAt?.toISOString() ?? null,
      toAt: e.toAt?.toISOString() ?? null,
      createdAt: e.createdAt.toISOString(),
    });
    if (e.kind === 'RESCHEDULED') item.rescheduleCount++;
    if (e.kind === 'CANCELLED' && e.reason) item.cancelReason = e.reason;
  }

  for (const p of penalties) {
    const bookingRef = p.bookingId ?? p.nursingRequestId ?? p.doctorBookingId;
    const item = bookingRef ? byId.get(bookingRef) : undefined;
    if (!item) continue;
    item.penalties.push({
      id: p.id,
      amount: money(p.amount) ?? 0,
      reason: p.note,
      createdAt: p.createdAt.toISOString(),
    });
  }

  const now = Date.now();
  const filter = options.filter ?? 'ALL';
  const search = options.search?.trim().toLowerCase();

  const all = [...byId.values()].sort((a, b) => b.scheduledAt.localeCompare(a.scheduledAt));
  const counts = {
    ALL: all.length,
    UPCOMING: all.filter((i) => i.status === 'PENDING' || (ACTIVE_STATUSES.includes(i.status) && Date.parse(i.scheduledAt) > now)).length,
    ACTIVE: all.filter((i) => ACTIVE_STATUSES.includes(i.status)).length,
    COMPLETED: all.filter((i) => i.status === 'COMPLETED').length,
    CANCELLED: all.filter((i) => i.status === 'CANCELLED').length,
    RESCHEDULED: all.filter((i) => i.rescheduleCount > 0).length,
  };

  const filtered = all.filter((item) => {
    if (filter === 'UPCOMING' && !(item.status === 'PENDING' || (ACTIVE_STATUSES.includes(item.status) && Date.parse(item.scheduledAt) > now))) return false;
    if (filter === 'ACTIVE' && !ACTIVE_STATUSES.includes(item.status)) return false;
    if (filter === 'COMPLETED' && item.status !== 'COMPLETED') return false;
    if (filter === 'CANCELLED' && item.status !== 'CANCELLED') return false;
    if (filter === 'RESCHEDULED' && item.rescheduleCount === 0) return false;
    if (search) {
      const haystack = `${item.id} ${item.bookingNumber ?? ''} ${item.patientName} ${item.patientPhone ?? ''} ${item.serviceLabel}`.toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });

  return {
    items: filtered.slice((page - 1) * limit, page * limit),
    total: filtered.length,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
    counts,
  };
}

/** The provider's wallet ledger, each entry with its title and reason. */
export async function listProviderWallet(userId: string, options: { page?: number; limit?: number; type?: string }) {
  const { staff } = await findProvider(userId);
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
  const page = Math.max(options.page ?? 1, 1);

  const typeFilter =
    options.type && (Object.values(TransactionType) as string[]).includes(options.type)
      ? { type: options.type as TransactionType }
      : {};
  const where: Prisma.WalletTransactionWhereInput = { staffProfileId: staff.id, ...typeFilter };

  const [rows, total] = await Promise.all([
    prisma.walletTransaction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.walletTransaction.count({ where }),
  ]);

  // Who made each manual entry, by name.
  const adminIds = [...new Set(rows.map((r) => r.createdByUserId).filter((id): id is string => !!id))];
  const admins = adminIds.length
    ? await prisma.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true } })
    : [];
  const adminName = new Map(admins.map((a) => [a.id, a.name]));
  const linkedId = (row: (typeof rows)[number]) => row.bookingId ?? row.nursingRequestId ?? row.doctorBookingId ?? null;
  const references = await bookingReferencesFor(rows.map(linkedId));

  return {
    items: rows.map((row) => ({
      ...withEntryText(row),
      amount: money(row.amount) ?? 0,
      createdByName: row.createdByUserId ? adminName.get(row.createdByUserId) ?? 'Admin' : null,
      linkedBookingId: linkedId(row),
      linkedBookingReference: references.get(linkedId(row) ?? '') ?? null,
    })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    balance: Number(staff.walletBalance),
  };
}

/** Which of the three tables a booking of this provider lives in. */
async function linkForBooking(staffProfileId: string, doctorId: string | null, bookingId: string) {
  const [doctor, nursing, service] = await Promise.all([
    doctorId ? prisma.doctorBooking.findFirst({ where: { id: bookingId, doctorId }, select: { id: true } }) : null,
    prisma.nursingRequest.findFirst({ where: { id: bookingId, nurseId: staffProfileId }, select: { id: true } }),
    prisma.serviceBooking.findFirst({ where: { id: bookingId, staffId: staffProfileId }, select: { id: true } }),
  ]);
  if (doctor) return { doctorBookingId: doctor.id };
  if (nursing) return { nursingRequestId: nursing.id };
  if (service) return { bookingId: service.id };
  throw new BadRequestError('That booking was not carried out by this provider.');
}

/**
 * A penalty or credit on the provider's wallet, with its reason.
 *
 * The provider is told straight away, with the amount and the reason, and the
 * entry appears in their wallet with the same wording.
 */
export async function adjustProviderWallet(
  adminUserId: string,
  userId: string,
  input: { kind: 'PENALTY' | 'CREDIT'; amount: number; reason: string; bookingId?: string | null },
) {
  const { user, staff } = await findProvider(userId);
  const link = input.bookingId
    ? await linkForBooking(staff.id, staff.doctorProfile?.id ?? null, input.bookingId)
    : undefined;

  const result = await WalletService.applyAdminAdjustment({
    staffProfileId: staff.id,
    kind: input.kind,
    amount: input.amount,
    reason: input.reason,
    adminUserId,
    link,
  });

  const amountText = `₹${Number(input.amount).toLocaleString('en-IN')}`;
  const reason = input.reason.trim();
  try {
    await NotificationsService.sendNotificationToUser(
      user.id,
      input.kind === 'PENALTY' ? 'Penalty applied to your wallet' : 'Credit added to your wallet',
      input.kind === 'PENALTY'
        ? `${amountText} was deducted from your wallet. Reason: ${reason}`
        : `${amountText} was added to your wallet. Reason: ${reason}`,
      {
        type: input.kind === 'PENALTY' ? 'WALLET_PENALTY' : 'WALLET_CREDIT',
        transactionId: result.entry.id,
        amount: String(input.amount),
        reason,
        ...(input.bookingId ? { bookingId: input.bookingId } : {}),
      },
    );
  } catch (err) {
    // The money has moved; a failed push must not undo or hide that.
    logger.warn(`Wallet ${input.kind.toLowerCase()} notice to ${user.id} failed: ${(err as Error).message}`);
  }

  logger.info(
    `[AUDIT] ${input.kind} ${amountText} on provider ${staff.id} by admin ${adminUserId}` +
      `${input.bookingId ? ` for booking ${input.bookingId}` : ''}: ${reason}`,
  );

  return result;
}

/**
 * A doctor's fee and Docnity's commission, set by an admin at any time.
 * Existing bookings keep the split they were booked at.
 */
export async function setDoctorPricing(
  adminUserId: string,
  userId: string,
  input: unknown,
) {
  const { staff } = await findProvider(userId);
  if (staff.staffType !== StaffType.DOCTOR || !staff.doctorProfile) {
    throw new BadRequestError('Only doctors have consultation pricing.');
  }

  const parsed = doctorAdminPricingSchema.parse(input);
  const data: Prisma.DoctorProfileUpdateInput = {};
  if (parsed.consultationFee !== undefined) {
    if (parsed.consultationFee !== null && (!Number.isFinite(parsed.consultationFee) || parsed.consultationFee < 0)) {
      throw new BadRequestError('The doctor fee cannot be negative.');
    }
    data.consultationFee = parsed.consultationFee === null ? null : Math.round(parsed.consultationFee);
  }
  if (parsed.platformCommission !== undefined) {
    const commission = parsed.platformCommission ?? 0;
    if (!Number.isFinite(commission) || commission < 0) {
      throw new BadRequestError('The commission cannot be negative.');
    }
    data.platformCommission = Math.round(commission);
  }

  for (const key of ['homeConsultationFee', 'videoConsultationFee', 'homePlatformCommission', 'videoPlatformCommission'] as const) {
    if (parsed[key] !== undefined) data[key] = parsed[key];
  }
  if (parsed.consultationFee !== undefined) {
    data.homeConsultationFee = parsed.homeConsultationFee ?? parsed.consultationFee;
    data.videoConsultationFee = parsed.videoConsultationFee ?? parsed.consultationFee;
  }
  if (parsed.platformCommission !== undefined) {
    data.homePlatformCommission = parsed.homePlatformCommission ?? parsed.platformCommission;
    data.videoPlatformCommission = parsed.videoPlatformCommission ?? parsed.platformCommission;
  }
  const before = doctorPrice(staff.doctorProfile);
  const updated = await prisma.$transaction(async tx => {
    await tx.doctorFeeRequest.updateMany({ where: { doctorProfileId: staff.doctorProfile!.id, status: 'PENDING' },
      data: { status: 'REJECTED', reviewNote: 'Superseded by pricing set directly by an administrator.', reviewedBy: adminUserId, reviewedAt: new Date() } });
    return tx.doctorProfile.update({ where: { id: staff.doctorProfile!.id }, data });
  });
  const after = doctorPrice(updated);

  logger.info(
    `[AUDIT] Doctor pricing for ${staff.id} changed by admin ${adminUserId}: ` +
      `fee ${before.doctorFee}→${after.doctorFee}, commission ${before.platformCommission}→${after.platformCommission}`,
  );

  return {
    doctorFee: after.doctorFee,
    platformCommission: after.platformCommission,
    patientPrice: after.total,
    ...doctorPricing(updated),
  };
}

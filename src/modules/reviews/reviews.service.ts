import prisma from '../../utils/prisma';
import { servicePresentation } from '../nursing/service-presentation';
import { Prisma, ReviewStatus } from '@prisma/client';
import { NotFoundError, BadRequestError } from '../../utils/errors';
import logger from '../../utils/logger';

/**
 * Which table a reviewed job came from. The client only knows "a booking id" —
 * the same id could be a ServiceBooking, a NursingRequest or a DoctorBooking, so
 * the server resolves it rather than making every caller say which.
 */
type ResolvedBooking = {
  link: Pick<Prisma.ReviewUncheckedCreateInput, 'bookingId' | 'nursingRequestId' | 'doctorBookingId'>;
  /** Null when the job was completed without a provider ever being assigned. */
  staffProfileId: string | null;
  /** The home-care service carried out, for jobs that are for one. */
  nursingServiceId: string | null;
};

/**
 * Finds a completed job belonging to this patient, whichever table it lives in.
 * Returns null when nothing matches, so the caller can raise one clear error.
 */
async function resolveBooking(patientId: string, bookingId: string): Promise<ResolvedBooking | null> {
  const serviceBooking = await prisma.serviceBooking.findFirst({
    where: { id: bookingId, patientId, status: 'COMPLETED' },
    select: { id: true, staffId: true, notes: true },
  });
  if (serviceBooking) {
    return {
      link: { bookingId: serviceBooking.id },
      staffProfileId: serviceBooking.staffId,
      nursingServiceId: nursingServiceIdFromNotes(serviceBooking.notes),
    };
  }

  const nursingRequest = await prisma.nursingRequest.findFirst({
    where: { id: bookingId, patientId, status: 'COMPLETED' },
    select: { id: true, nurseId: true, nursingServiceId: true },
  });
  if (nursingRequest) {
    return {
      link: { nursingRequestId: nursingRequest.id },
      staffProfileId: nursingRequest.nurseId,
      nursingServiceId: nursingRequest.nursingServiceId,
    };
  }

  const doctorBooking = await prisma.doctorBooking.findFirst({
    where: { id: bookingId, patientId, status: 'COMPLETED' },
    select: { id: true, doctor: { select: { staffProfileId: true } } },
  });
  if (doctorBooking?.doctor?.staffProfileId) {
    return {
      link: { doctorBookingId: doctorBooking.id },
      staffProfileId: doctorBooking.doctor.staffProfileId,
      nursingServiceId: null,
    };
  }

  return null;
}

/**
 * ServiceBooking has no service FK — the app packs a JSON blob into `notes`.
 * Best-effort only; a miss just means the service average is not updated.
 */
function nursingServiceIdFromNotes(notes: string | null): string | null {
  if (!notes) return null;
  try {
    const parsed = JSON.parse(notes);
    return parsed.nursingServiceId || parsed.serviceId || null;
  } catch {
    return null;
  }
}

export const createReview = async (
  patientId: string,
  staffProfileId: string,
  bookingId: string,
  rating: number,
  comment?: string,
  providerRating?: number
) => {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 ||
      (providerRating !== undefined && (!Number.isInteger(providerRating) || providerRating < 1 || providerRating > 5))) {
    throw new BadRequestError('Ratings must be whole numbers between 1 and 5.');
  }
  const resolved = await resolveBooking(patientId, bookingId);
  if (!resolved) {
    throw new BadRequestError(
      'You can only review a service after it has been completed.'
    );
  }

  // The client sends the staff id it displayed; trust the booking over the
  // client, but reject an outright mismatch rather than silently rating someone
  // the patient did not mean to rate.
  if (staffProfileId && staffProfileId !== resolved.staffProfileId) {
    throw new BadRequestError('This provider did not carry out that booking.');
  }

  // A rating is about the service as much as the person. A completed job with
  // nobody recorded against it is still rateable — the service happened — so
  // the provider half is simply left out.
  if (resolved.staffProfileId) {
    const staff = await prisma.staffProfile.findUnique({
      where: { id: resolved.staffProfileId },
      select: { id: true },
    });
    if (!staff) throw new NotFoundError('Staff profile not found');
  } else if (!resolved.nursingServiceId) {
    throw new BadRequestError('There is nothing to rate on that booking yet.');
  }

  if (providerRating !== undefined && !resolved.staffProfileId) {
    throw new BadRequestError('No provider is assigned to this booking.');
  }

  return prisma.$transaction(async (tx) => {
    await lockRatings(tx, resolved.staffProfileId, resolved.nursingServiceId, bookingId);
    const existing = await tx.review.findFirst({
      where: {
        OR: [
          ...(resolved.link.bookingId ? [{ bookingId: resolved.link.bookingId }] : []),
          ...(resolved.link.nursingRequestId ? [{ nursingRequestId: resolved.link.nursingRequestId }] : []),
          ...(resolved.link.doctorBookingId ? [{ doctorBookingId: resolved.link.doctorBookingId }] : []),
        ],
      },
    });
    if (existing) {
      throw new BadRequestError('You have already submitted a review for this booking.');
    }

    const review = await tx.review.create({
      data: {
        patientId,
        staffProfileId: resolved.staffProfileId,
        // Held on the review itself: a home-care service is booked through two
        // different tables, and reaching the service through only one of them is
        // what used to leave half the ratings uncounted.
        nursingServiceId: resolved.nursingServiceId,
        rating,
        providerRating: resolved.staffProfileId ? (providerRating ?? rating) : null,
        comment,
        // Counts towards the average straight away. Ratings that sit unapproved
        // are invisible to everyone, which made rating look broken. An admin can
        // still reject a review later, which recalculates the averages.
        status: ReviewStatus.APPROVED,
        ...resolved.link,
      },
    });

    await applyRatings(resolved.staffProfileId, resolved.nursingServiceId, tx);

    return review;
  });
};

export const getStaffReviews = async (staffId: string) => {
  const reviews = await prisma.review.findMany({
    where: {
      staffProfileId: staffId,
      status: 'APPROVED',
    },
    include: {
      patient: {
        include: {
          user: {
            select: { name: true },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  return reviews.map(r => ({ ...r, serviceRating: r.rating, rating: r.providerRating ?? r.rating }));
};

/**
 * Approved reviews for one home-care service, with the aggregate the detail
 * screen shows. Reviews reach a service through the nursing request that was
 * carried out, so this joins rather than reading a denormalised column.
 */
export const getServiceReviews = async (nursingServiceId: string) => {
  const where = reviewsOfService(nursingServiceId);

  const [reviews, agg, service] = await Promise.all([
    prisma.review.findMany({
      where,
      include: { patient: { include: { user: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
    prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
    prisma.nursingService.findUnique({
      where: { id: nursingServiceId },
      select: { id: true, name: true, rating: true, reviewCount: true, ratingConfig: true, eta: true, bookedCount: true },
    }),
  ]);

  if (!service) throw new NotFoundError('Service not found');
  const display = servicePresentation({ ...service, rating: Number(agg._avg.rating ?? 0), reviewCount: agg._count._all });
  return {
    service: { ...service, ...display },
    ...display,
    averageRating: display.rating,
    reviews: reviews.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      createdAt: r.createdAt,
      author: r.patient?.user?.name ?? 'Patient',
    })),
  };
};

/**
 * This patient's completed jobs that still need a rating, newest first.
 *
 * The app used to guess: it took any completed booking it could see and, when
 * no provider was recorded, sent a placeholder id the server refused — which is
 * why rating from a service page did nothing. Asking the server which bookings
 * are actually rateable removes the guesswork, and narrowing by `serviceId`
 * keeps a rating for one service from landing on another.
 */
export const getReviewableBookings = async (patientId: string, nursingServiceId?: string) => {
  const [nursingRequests, serviceBookings] = await Promise.all([
    prisma.nursingRequest.findMany({
      where: {
        patientId,
        status: 'COMPLETED',
        review: null,
        ...(nursingServiceId ? { nursingServiceId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 20,
      select: {
        id: true,
        updatedAt: true,
        nursingServiceId: true,
        nursingService: { select: { name: true } },
        nurse: { select: { id: true, user: { select: { name: true } } } },
      },
    }),
    prisma.serviceBooking.findMany({
      where: { patientId, status: 'COMPLETED', review: null },
      orderBy: { updatedAt: 'desc' },
      take: 40,
      select: {
        id: true,
        updatedAt: true,
        notes: true,
        serviceType: true,
        staff: { select: { id: true, user: { select: { name: true } } } },
      },
    }),
  ]);

  const items = [
    ...nursingRequests.map((r) => ({
      bookingId: r.id,
      completedAt: r.updatedAt,
      serviceId: r.nursingServiceId,
      serviceName: r.nursingService?.name ?? 'Home care visit',
      staffProfileId: r.nurse?.id ?? null,
      staffName: r.nurse?.user?.name ?? null,
    })),
    ...serviceBookings
      .map((b) => ({
        bookingId: b.id,
        completedAt: b.updatedAt,
        serviceId: nursingServiceIdFromNotes(b.notes),
        serviceName: String(b.serviceType).replace(/_/g, ' ').toLowerCase(),
        staffProfileId: b.staff?.id ?? null,
        staffName: b.staff?.user?.name ?? null,
      }))
      // A service booking only says which home-care service it was in its notes
      // blob, so one that does not name the service cannot be offered for it.
      .filter((b) => (nursingServiceId ? b.serviceId === nursingServiceId : true)),
  ].sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());

  return items.map((i) => ({ ...i, completedAt: i.completedAt.toISOString() }));
};

/**
 * Ids of everything this patient has already reviewed, across all three booking
 * tables. The app uses it to hide the Rate button, which previously relied on
 * in-session state and so reappeared on every relaunch.
 */
export const getMyReviewedBookingIds = async (patientId: string) => {
  const reviews = await prisma.review.findMany({
    where: { patientId },
    select: { bookingId: true, nursingRequestId: true, doctorBookingId: true },
  });

  return reviews
    .flatMap((r) => [r.bookingId, r.nursingRequestId, r.doctorBookingId])
    .filter((id): id is string => Boolean(id));
};

export const getAdminReviews = async (status?: ReviewStatus) => {
  const whereClause = status ? { status } : {};
  const reviews = await prisma.review.findMany({
    where: whereClause,
    include: {
      patient: {
        include: { user: { select: { name: true } } },
      },
      staff: {
        include: { user: { select: { name: true } } },
      },
      booking: true,
      nursingRequest: { select: { id: true, nursingServiceId: true } },
      doctorBooking: { select: { id: true, consultationType: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  return reviews;
};

export const updateReviewStatus = async (reviewId: string, status: ReviewStatus) => {
  const review = await prisma.review.findUnique({
    where: { id: reviewId },
    include: { nursingRequest: { select: { nursingServiceId: true } } },
  });

  if (!review) {
    throw new NotFoundError('Review not found');
  }

  return prisma.$transaction(async (tx) => {
    await lockRatings(tx, review.staffProfileId, review.nursingServiceId ?? review.nursingRequest?.nursingServiceId ?? null, reviewId);
    const updatedReview = await tx.review.update({
      where: { id: reviewId },
      data: { status },
    });

    // Recalculate on every transition: approving adds the score, rejecting or
    // un-approving has to take it back out again.
    await applyRatings(
      review.staffProfileId,
      review.nursingServiceId ?? review.nursingRequest?.nursingServiceId ?? null,
      tx,
    );

    return updatedReview;
  });
};

/**
 * Every approved review of one service, whichever table its job was booked in.
 *
 * Reviews written since the service link was added carry it directly; older
 * ones are still reached through the nursing request they belong to.
 */
function reviewsOfService(nursingServiceId: string): Prisma.ReviewWhereInput {
  return {
    status: ReviewStatus.APPROVED,
    OR: [{ nursingServiceId }, { nursingRequest: { nursingServiceId } }],
  };
}

/** Recomputes the provider average, and the service average when we know it. */
async function applyRatings(staffProfileId: string | null, nursingServiceId: string | null, tx: Prisma.TransactionClient) {
  if (staffProfileId) await recalculateStaffRating(staffProfileId, tx);
  if (nursingServiceId) {
    await recalculateServiceRating(nursingServiceId, tx);
  }
}

const recalculateStaffRating = async (staffProfileId: string, tx: Prisma.TransactionClient) => {
  const agg = await tx.review.aggregate({
    where: { staffProfileId, status: ReviewStatus.APPROVED },
    _avg: { providerRating: true },
    _count: { _all: true },
  });

  const average = agg._count._all > 0 ? Number(agg._avg.providerRating ?? 0) : 0;

  await tx.staffProfile.update({
    where: { id: staffProfileId },
    data: { rating: Math.round(average * 100) / 100 },
  });

  logger.info(
    `Staff ${staffProfileId} rating recalculated: ${average.toFixed(2)} from ${agg._count._all} review(s)`
  );
};

/**
 * A service's rating is the average across every approved review of a job for
 * that service, regardless of which provider carried it out.
 */
const recalculateServiceRating = async (nursingServiceId: string, tx: Prisma.TransactionClient) => {
  const agg = await tx.review.aggregate({
    where: reviewsOfService(nursingServiceId),
    _avg: { rating: true },
    _count: { _all: true },
  });

  const average = agg._count._all > 0 ? Number(agg._avg.rating ?? 0) : 0;

  await tx.nursingService.update({
    where: { id: nursingServiceId },
    data: { rating: Math.round(average * 100) / 100, reviewCount: agg._count._all },
  });

  logger.info(
    `Service ${nursingServiceId} rating recalculated: ${average.toFixed(2)} from ${agg._count._all} review(s)`
  );
};

/** Serialize aggregate updates so concurrent reviews cannot leave stale averages. */
async function lockRatings(tx: Prisma.TransactionClient, staffId: string | null, serviceId: string | null, bookingId: string) {
  const keys = [`review:booking:${bookingId}`, ...(staffId ? [`review:staff:${staffId}`] : []),
    ...(serviceId ? [`review:service:${serviceId}`] : [])].sort();
  for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

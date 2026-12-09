import { Request, Response, NextFunction } from 'express';
import * as reviewService from './reviews.service';
import { ReviewStatus } from '@prisma/client';
import { BadRequestError } from '../../utils/errors';
import prisma from '../../utils/prisma';

export const createReview = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { staffProfileId, bookingId, rating, comment, providerRating } = req.body;
    const userId = req.user!.id;

    const patientProfile = await prisma.patientProfile.findUnique({
      where: { userId },
    });

    if (!patientProfile) {
      throw new BadRequestError('Only patients can leave reviews.');
    }

    const review = await reviewService.createReview(
      patientProfile.id,
      staffProfileId,
      bookingId,
      rating,
      comment,
      providerRating
    );

    res.status(201).json({
      status: 'success',
      data: review,
    });
  } catch (error) {
    next(error);
  }
};

/** Public: approved reviews and the rating aggregate for a home-care service. */
export const getServiceReviews = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await reviewService.getServiceReviews(req.params.serviceId);
    res.status(200).json({ status: 'success', data });
  } catch (error) {
    next(error);
  }
};

/**
 * Which of my completed bookings can still be rated, optionally for one service.
 * The app calls this before offering "write a review" on a service page.
 */
export const getReviewableBookings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const patientProfile = await prisma.patientProfile.findUnique({
      where: { userId: req.user!.id },
      select: { id: true },
    });
    if (!patientProfile) {
      res.status(200).json({ status: 'success', data: { bookings: [] } });
      return;
    }
    const serviceId = typeof req.query.serviceId === 'string' ? req.query.serviceId : undefined;
    const bookings = await reviewService.getReviewableBookings(patientProfile.id, serviceId);
    res.status(200).json({ status: 'success', data: { bookings } });
  } catch (error) {
    next(error);
  }
};

/** Which of my bookings I have already reviewed. */
export const getMyReviewedBookings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const patientProfile = await prisma.patientProfile.findUnique({
      where: { userId: req.user!.id },
      select: { id: true },
    });
    if (!patientProfile) {
      res.status(200).json({ status: 'success', data: { bookingIds: [] } });
      return;
    }
    const bookingIds = await reviewService.getMyReviewedBookingIds(patientProfile.id);
    res.status(200).json({ status: 'success', data: { bookingIds } });
  } catch (error) {
    next(error);
  }
};

export const getStaffReviews = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { staffId } = req.params;
    const reviews = await reviewService.getStaffReviews(staffId);

    res.status(200).json({
      status: 'success',
      results: reviews.length,
      data: reviews,
    });
  } catch (error) {
    next(error);
  }
};

export const getAdminReviews = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = req.query.status as ReviewStatus | undefined;
    const reviews = await reviewService.getAdminReviews(status);

    res.status(200).json({
      status: 'success',
      results: reviews.length,
      data: reviews,
    });
  } catch (error) {
    next(error);
  }
};

export const updateReviewStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const review = await reviewService.updateReviewStatus(id, status);

    res.status(200).json({
      status: 'success',
      data: review,
    });
  } catch (error) {
    next(error);
  }
};

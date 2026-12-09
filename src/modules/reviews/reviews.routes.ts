import { Router } from 'express';
import * as reviewsController from './reviews.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createReviewSchema, updateReviewStatusSchema } from './reviews.schema';

const router = Router();

// Public / Patient endpoints
router.get('/staff/:staffId', reviewsController.getStaffReviews);
router.get('/service/:serviceId', reviewsController.getServiceReviews);
router.get('/mine', authenticate, restrictTo('PATIENT'), reviewsController.getMyReviewedBookings);
router.get('/reviewable', authenticate, restrictTo('PATIENT'), reviewsController.getReviewableBookings);

router.post(
  '/',
  authenticate,
  restrictTo('PATIENT'),
  validate(createReviewSchema),
  reviewsController.createReview
);

// Admin endpoints
router.get(
  '/admin',
  authenticate,
  restrictTo('ADMIN'),
  reviewsController.getAdminReviews
);

router.patch(
  '/admin/:id/status',
  authenticate,
  restrictTo('ADMIN'),
  validate(updateReviewStatusSchema),
  reviewsController.updateReviewStatus
);

export default router;

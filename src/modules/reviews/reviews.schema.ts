import { z } from 'zod';
import { ReviewStatus } from '@prisma/client';

export const createReviewSchema = z.object({
  body: z.object({
    // Optional: the server resolves the provider from the booking itself. When
    // supplied it is cross-checked, so a mismatch is rejected rather than
    // rating the wrong provider.
    staffProfileId: z.string().uuid({ message: 'Valid Staff Profile ID is required' }).optional(),
    bookingId: z.string().uuid({ message: 'Valid Booking ID is required' }),
    providerRating: z.number().int().min(1).max(5).optional(),
    rating: z.number().int().min(1).max(5, { message: 'Rating must be between 1 and 5' }),
    comment: z.string().max(500, { message: 'Comment cannot exceed 500 characters' }).optional(),
  }),
});

export const updateReviewStatusSchema = z.object({
  body: z.object({
    status: z.nativeEnum(ReviewStatus, {
      errorMap: () => ({ message: 'Status must be PENDING, APPROVED, or REJECTED' }),
    }),
  }),
  params: z.object({
    id: z.string().uuid({ message: 'Valid Review ID is required' }),
  }),
});

import { z } from 'zod';
import { RadiusRequestStatus } from '@prisma/client';
import { MAX_RADIUS_KM, MIN_RADIUS_KM } from '../locations/serviceability.config';

const radiusKm = z
  .number()
  .min(MIN_RADIUS_KM, `Radius must be at least ${MIN_RADIUS_KM} km`)
  .max(MAX_RADIUS_KM, `Radius cannot exceed ${MAX_RADIUS_KM} km`);

export const createRadiusRequestSchema = z.object({
  body: z.object({
    requestedRadiusKm: radiusKm,
    reason: z.string().trim().max(500).optional(),
  }),
});

export const listRadiusRequestsSchema = z.object({
  query: z.object({
    status: z.nativeEnum(RadiusRequestStatus).optional(),
    staffId: z.string().uuid('Invalid staff ID').optional(),
  }),
});

export const reviewRadiusRequestSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid request ID') }),
  body: z.object({
    reviewNote: z.string().trim().max(500).optional(),
  }),
});

export const rejectRadiusRequestSchema = z.object({
  params: z.object({ id: z.string().uuid('Invalid request ID') }),
  body: z.object({
    reviewNote: z.string().trim().min(1, 'A reason is required when rejecting').max(500),
  }),
});

export const setStaffRadiusSchema = z.object({
  params: z.object({ staffId: z.string().uuid('Invalid staff ID') }),
  body: z.object({
    radiusKm,
    // Admin-set radii lock by default: the whole point is that staff cannot
    // change them afterwards. Pass false only to deliberately hand control back.
    lock: z.boolean().default(true),
  }),
});

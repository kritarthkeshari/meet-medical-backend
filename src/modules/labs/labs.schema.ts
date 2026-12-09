import { z } from 'zod';
import { BookingStatus } from '@prisma/client';

export const createLabBookingSchema = z.object({
  body: z.object({
    testPackage: z.string().min(1, 'Test package name is required'),
    scheduledAt: z.preprocess((arg) => {
      if (typeof arg === 'string' || arg instanceof Date) return new Date(arg);
      return arg;
    }, z.date()),
    sampleCollectionAddress: z.string().min(5, 'Sample collection address is required'),
    // Optional until the customer apps ship coordinates; the gate for this domain
    // is dry-run until then (see locations/serviceability.config.ts).
    addressLat: z.number().min(-90).max(90).optional(),
    addressLng: z.number().min(-180).max(180).optional(),
    amount: z.number().positive('Amount must be positive'),
    vendorId: z.string().uuid('Invalid vendor ID').optional(),
  }),
});

export const updateLabBookingStatusSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid lab booking ID'),
  }),
  body: z.object({
    status: z.nativeEnum(BookingStatus),
  }),
});

export const uploadReportSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid lab booking ID'),
  }),
  body: z.object({
    reportUrl: z.string().url('Invalid report URL'),
  }),
});

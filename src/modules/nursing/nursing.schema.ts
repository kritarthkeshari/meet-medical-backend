import { z } from 'zod';
import { PaymentMethod } from '@prisma/client';

export const createNursingRequestSchema = z.object({
  body: z.object({
    nursingServiceId: z.string().uuid('Invalid service ID').optional(),
    carePlanId: z.string().uuid('Invalid care plan ID').optional(),
    serviceId: z.string().uuid('Invalid service ID').optional(),
    serviceType: z.string().optional(),
    shiftType: z.string().optional(),
    // A managed shift (admin → shifts). Priced on the server.
    shiftId: z.string().uuid('Invalid shift').optional(),
    packageShiftId: z.string().max(40).optional(),
    // Custom duration, for a booking without a package.
    durationDays: z.number().int().min(1).max(366).optional(),
    nurseCount: z.number().int().min(1).optional().default(1),
    visitsPerDay: z.number().int().min(1).optional().default(1),
    visitTimes: z.array(z.string()).optional(),
    visitDates: z.array(z.string().datetime()).optional(),
    consumables: z.any().optional(),
    medicalKit: z.any().optional(),
    medicalKitSelection: z.any().optional(),
    scheduledAt: z.string().datetime('Must be a valid ISO datetime string'),
    paymentMethod: z.nativeEnum(PaymentMethod).optional(),
    patientDetails: z.object({
      name: z.string().min(2, 'Name is required'),
      phone: z.string().regex(/^\+?[\d\s-]{10,}$/, 'Invalid phone number format'),
      age: z.number().min(0, 'Invalid age'),
      gender: z.enum(['MALE', 'FEMALE', 'OTHER']),
      mainConcern: z.string().min(1, 'Main concern is required').optional(),
      relation: z.string().optional(),
      symptoms: z.array(z.string()).optional(),
    }),
    address: z.string().min(10, 'Complete address is required').optional(),
    // Coordinates are mandatory: without them the serviceability gate cannot run,
    // and a coordinate-less request is invisible to every nurse's nearby feed anyway.
    location: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      address: z.string().min(10, 'Complete address is required')
    }),
    // An existing prescription/report the patient attaches at booking time. Was
    // missing here, so the validate middleware silently stripped it from every
    // request before the request was ever created — the file uploaded fine, but
    // the link never reached the nurse.
    prescriptionUrl: z.string().optional(),
  }).refine(data => data.nursingServiceId || data.serviceId, {
    message: "Either nursingServiceId or serviceId must be provided"
  }).refine(data => data.patientDetails.mainConcern || data.patientDetails.relation, {
    message: "Either mainConcern or relation must be provided in patientDetails",
    path: ['patientDetails', 'mainConcern']
  }),
});

export const rescheduleRequestSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    newScheduledAt: z.string().datetime('Must be a valid ISO datetime string'),
  }),
});

export const cancelRequestSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    reason: z.string().min(5, 'Reason for cancellation is required'),
  }).optional(),
});

export const uploadReportSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    description: z.string().optional(),
  }),
});

export const submitReviewSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    providerRating: z.number().int().min(1).max(5).optional(),
    rating: z.number().int().min(1, 'Rating must be at least 1').max(5, 'Rating cannot exceed 5'),
    comment: z.string().max(500).optional(),
  }),
});

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const careQuoteSchema = z.object({
  body: z.object({
    serviceId: z.string().uuid('Invalid service ID'),
    carePlanId: z.string().uuid().nullish(),
    days: z.number().int().min(1).max(366).nullish(),
    nurseCount: z.number().int().min(1).max(20).nullish(),
    shiftId: z.string().uuid().nullish(),
    shiftName: z.string().max(80).nullish(),
    packageShiftId: z.string().max(40).nullish(),
    lat: z.number().min(-90).max(90).nullish(),
    lng: z.number().min(-180).max(180).nullish(),
    startDate: dateKey.nullish(),
  }).refine((b) => b.carePlanId || b.days, { message: 'Pick a package or enter the number of days.' }),
});

/// Long-term care over a date range on chosen days of the week (no visit times).
export const longTermScheduleBody = z.object({
  startDate: dateKey,
  endDate: dateKey,
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
});

/// The patient's preferred provider gender for a long-term booking.
export const staffGenderPreferenceValue = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
  z.enum(['MALE', 'FEMALE'], { message: 'Choose a male or female provider.' }),
);

export const longTermQuoteSchema = z.object({
  body: z.object({
    serviceId: z.string().uuid('Invalid service ID'),
    carePlanId: z.string().uuid().nullish(),
    nurseCount: z.number().int().min(1).max(20).nullish(),
    shiftId: z.string().uuid().nullish(),
    shiftName: z.string().max(80).nullish(),
    packageShiftId: z.string().max(40).nullish(),
    lat: z.number().min(-90).max(90).nullish(),
    lng: z.number().min(-180).max(180).nullish(),
    /** Minute of day (IST) the shift starts, for shifts without a start time. */
    startMinute: z.number().int().min(0).max(1439).nullish(),
    schedule: longTermScheduleBody,
  }),
});

export const lockedDatesSchema = z.object({
  query: z.object({
    from: dateKey.optional(),
    to: dateKey.optional(),
    serviceId: z.string().uuid().optional(),
    serviceType: z.string().max(40).optional(),
    staffId: z.string().uuid().optional(),
  }),
});

/// A recurring schedule: days of the week × visits per day over a date range.
export const recurringRequestBody = z.object({
  startDate: dateKey,
  endDate: dateKey,
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  visitsPerDay: z.number().int().min(1).max(4),
  times: z.array(z.string().trim().min(1).max(40)).max(4),
});

export const recurringQuoteSchema = z.object({
  body: z.object({
    serviceId: z.string().uuid('Invalid service ID'),
    schedule: recurringRequestBody,
    lat: z.number().min(-90).max(90).nullish(),
    lng: z.number().min(-180).max(180).nullish(),
    medicalKitSelection: z.any().optional(),
  }),
});

export const recurringSetupSchema = z.object({
  params: z.object({ serviceId: z.string().uuid('Invalid service ID') }),
  query: z.object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  }),
});

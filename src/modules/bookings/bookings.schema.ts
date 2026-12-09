import { z } from 'zod';
import { ServiceType, BookingStatus, PaymentMethod } from '@prisma/client';

export const createBookingSchema = z.object({
  body: z.object({
    serviceType: z.nativeEnum(ServiceType),
    scheduledAt: z.preprocess((arg) => {
      if (typeof arg === 'string' || arg instanceof Date) return new Date(arg);
      return arg;
    }, z.date()),
    startLocationLat: z.number().min(-90).max(90),
    startLocationLng: z.number().min(-180).max(180),
    notes: z.string().optional(),
    amount: z.number().min(0).optional(),
    staffId: z.string().uuid().optional(),
    paymentMethod: z.nativeEnum(PaymentMethod).optional(),
    /// Reference of a wallet debit taken before the booking was created.
    /// Older app builds send this; verified against the user's own ledger
    /// before it can mark anything paid.
    walletReference: z.string().trim().max(120).optional(),
    /// How much to take from the wallet as part of creating this booking. The
    /// debit and the booking commit together, so a failure leaves neither.
    walletAmount: z.coerce.number().nonnegative().max(1_000_000).optional(),
    /// One key per checkout attempt. Sending it again after a lost response
    /// returns the booking already made instead of creating a second one.
    idempotencyKey: z.string().trim().min(8).max(80).optional(),
    /// The app's booking-flow session, so the lead desk can close exactly the
    /// checkout this booking finished rather than guessing by service.
    checkoutSession: z.string().trim().min(8).max(80).optional(),
    /// How the price is being settled, one entry per method. Must add up to
    /// `amount`. Supersedes `walletAmount` + `paymentMethod`, which older app
    /// builds still send and which are normalised to the same thing.
    payments: z
      .array(
        z.object({
          method: z.nativeEnum(PaymentMethod),
          amount: z.coerce.number().positive().max(1_000_000),
        })
      )
      .max(5)
      .optional(),
    /// The platform fees included in `amount`, as the app quoted them. Rechecked
    /// here; older builds do not send it and are not charged fees.
    feesQuoted: z.coerce.number().nonnegative().max(1_000_000).optional(),
    /// The coupon this price was arrived at with, for the record.
    couponCode: z.string().trim().max(40).optional(),
    discountAmount: z.coerce.number().nonnegative().max(1_000_000).optional(),
    // An existing prescription/report the patient attaches at booking time. Was
    // missing here, so the validate middleware silently stripped it from every
    // request before the booking was ever created — the file uploaded fine, but
    // the link never reached the assigned provider. Covers lab, pharmacy,
    // physiotherapy, caretaker and equipment bookings, all of which go through
    // this endpoint.
    prescriptionUrl: z.string().optional(),
  }),
});

export const updateBookingStatusSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid booking ID'),
  }),
  body: z.object({
    status: z.nativeEnum(BookingStatus),
    // Both apps already send this when cancelling; zod was stripping it, so the
    // reason never reached the other side's notification.
    reason: z.string().trim().max(500).optional(),
  }),
});

const dateField = z.preprocess((arg) => {
  if (typeof arg === 'string' || arg instanceof Date) return new Date(arg);
  return arg;
}, z.date());

export const rescheduleBookingSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid booking ID'),
  }),
  // The client sends `newScheduledAt`; accept `scheduledAt` too for flexibility.
  body: z
    .object({
      scheduledAt: dateField.optional(),
      newScheduledAt: dateField.optional(),
    })
    .refine((d) => d.scheduledAt != null || d.newScheduledAt != null, {
      message: 'A new date and time is required.',
    }),
});

export const rescheduleSlotsSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid booking ID'),
  }),
  query: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD format'),
  }),
});

export const reassignBookingSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid booking ID'),
  }),
  body: z.object({
    reason: z.string().optional(),
  }),
});

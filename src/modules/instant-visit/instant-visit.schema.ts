import { z } from 'zod';
import { InstantChargeType, InstantVisitStatus, PaymentMethod } from '@prisma/client';

const lat = z.coerce.number().min(-90).max(90);
const lng = z.coerce.number().min(-180).max(180);
const id = z.object({ id: z.string().uuid('Invalid visit id') });

export const quoteSchema = z.object({ query: z.object({ lat, lng }) });
export const zoneQuoteSchema = z.object({
  params: id,
  query: z.object({ at: z.string().datetime({ offset: true }).optional() }),
});

export const createInstantVisitSchema = z.object({
  body: z.object({
    lat,
    lng,
    address: z.string().trim().min(5).max(500),
    speciality: z.string().trim().max(80).optional(),
    symptoms: z.array(z.string().trim().min(1).max(80)).min(1).max(12),
    patientName: z.string().trim().min(1).max(100),
    patientPhone: z.string().trim().regex(/^\+?[1-9]\d{9,14}$/, 'Enter a valid phone number'),
    patientAge: z.coerce.number().int().min(0).max(130),
    patientGender: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
      z.enum(['MALE', 'FEMALE', 'OTHER']),
    ),
    concern: z.string().trim().max(1000).optional(),
    prescriptionUrl: z.string().trim().url().max(2000).optional(),
    expectedAmount: z.coerce.number().positive().max(1_000_000),
    couponCode: z.string().trim().max(40).optional(),
    payments: z.array(z.object({
      method: z.nativeEnum(PaymentMethod),
      amount: z.coerce.number().positive().max(1_000_000),
    })).max(3).optional(),
    paymentMethod: z.nativeEnum(PaymentMethod).optional(),
    walletAmount: z.coerce.number().nonnegative().max(1_000_000).optional(),
    idempotencyKey: z.string().trim().min(8).max(80),
    emergencySafety: z.object({
      answer: z.string().trim().max(20).optional(),
      acknowledged: z.boolean().optional(),
    }).optional(),
  }),
});

export const visitIdSchema = z.object({ params: id });

export const cancelSchema = z.object({
  params: id,
  body: z.object({ reason: z.string().trim().max(500).optional() }).default({}),
});

export const adminListSchema = z.object({
  query: z.object({
    status: z.nativeEnum(InstantVisitStatus).optional(),
    q: z.string().trim().min(2).max(80).optional(),
    zoneId: z.string().uuid().optional(),
    payment: z.enum(['PAID', 'UNPAID', 'COD', 'ONLINE', 'WALLET']).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    page: z.coerce.number().int().min(1).optional(),
    // Capped: this endpoint is polled, and every row carries a booking.
    limit: z.coerce.number().int().min(1).max(50).optional(),
  }),
});

const radiusKm = z.coerce.number().min(0.5).max(50);

export const doctorsSchema = z.object({ params: id, query: z.object({ q: z.string().trim().max(80).optional() }) });
export const assignSchema = z.object({
  params: id,
  body: z.object({
    staffId: z.string().uuid('Choose a doctor'),
    /** Admin has seen that this doctor is already on an instant visit, and assigns anyway. */
    confirmBusy: z.boolean().default(false),
  }),
});
export const broadcastSchema = z.object({ params: id, body: z.object({ radiusKm }) });
export const revokeBroadcastSchema = z.object({
  params: id,
  body: z.object({ radiusKm, reason: z.string().trim().max(500).optional() }),
});

const minuteOfDay = z.coerce.number().int().min(0).max(1439);

const rupee = z.coerce.number().min(0).max(100_000);
const priceFields = {
  /** What the patient pays for the visit, before extra charges. */
  baseFee: z.coerce.number().min(1).max(100_000),
  /** Optional "was" price, shown struck through. Null clears it. */
  strikePrice: rupee.positive().nullable(),
  /** Docnity's flat cut per visit, in rupees. */
  platformCommission: rupee,
  defaultBroadcastRadiusKm: radiusKm,
  isActive: z.boolean(),
};
const areaFields = {
  name: z.string().trim().min(2).max(100),
  city: z.string().trim().min(2).max(100),
  centerLat: lat,
  centerLng: lng,
  radiusKm: z.coerce.number().min(0.5).max(100),
};
const createPrices = {
  baseFee: priceFields.baseFee,
  strikePrice: priceFields.strikePrice.optional(),
  platformCommission: priceFields.platformCommission,
  defaultBroadcastRadiusKm: priceFields.defaultBroadcastRadiusKm.default(5),
  isActive: priceFields.isActive.default(true),
};

export const createZoneSchema = z.object({
  body: z.discriminatedUnion('source', [
    z.object({ source: z.literal('LOCATION'), locationId: z.string().uuid('Choose a location'), ...createPrices }),
    z.object({ source: z.literal('CUSTOM'), ...areaFields, saveToLocations: z.boolean().default(false), ...createPrices }),
  ]),
});
export const updateZoneSchema = z.object({
  params: id,
  body: z.object({ ...priceFields, ...areaFields }).partial().strict(),
});

const chargeBody = z.object({
  zoneId: z.string().uuid().nullable(),
  label: z.string().trim().min(2).max(80),
  chargeType: z.nativeEnum(InstantChargeType),
  value: z.coerce.number().positive().max(100_000),
  startMinute: minuteOfDay.nullable(),
  endMinute: minuteOfDay.nullable(),
  isActive: z.boolean(),
});

const windowPaired = (c: { startMinute?: number | null; endMinute?: number | null }) =>
  (c.startMinute == null) === (c.endMinute == null);
const percentCapped = (c: { chargeType?: string; value?: number }) => c.chargeType !== 'PERCENT' || (c.value ?? 0) <= 200;

export const createChargeSchema = z.object({
  body: chargeBody.extend({
    zoneId: chargeBody.shape.zoneId.default(null),
    chargeType: chargeBody.shape.chargeType.default('FLAT'),
    startMinute: chargeBody.shape.startMinute.default(null),
    endMinute: chargeBody.shape.endMinute.default(null),
    isActive: chargeBody.shape.isActive.default(true),
  })
    .refine(windowPaired, { message: 'Set both a start and an end time, or neither.' })
    .refine(percentCapped, { message: 'A percentage charge cannot exceed 200%.' }),
});
export const updateChargeSchema = z.object({
  params: id,
  body: chargeBody.partial()
    .refine(windowPaired, { message: 'Set both a start and an end time, or neither.' })
    .refine(percentCapped, { message: 'A percentage charge cannot exceed 200%.' }),
});

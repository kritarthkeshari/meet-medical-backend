import { z } from 'zod';
import { LeadCallOutcome, LeadTemperature, LeadTrigger, ServiceType } from '@prisma/client';

const optionalDate = z.preprocess((v) => (v === '' || v == null ? undefined : new Date(String(v))), z.date().optional());
const nullableDate = z.preprocess(
  (v) => (v === null ? null : v === '' || v === undefined ? undefined : new Date(String(v))),
  z.date().nullable().optional(),
);

const filters = z.object({
  scope: z.enum(['all', 'mine', 'unassigned']).optional(),
  tab: z.enum(['open', 'new', 'contacted', 'interested', 'due', 'overdue', 'converted', 'lost', 'all']).optional(),
  trigger: z.nativeEnum(LeadTrigger).optional(),
  serviceType: z.nativeEnum(ServiceType).optional(),
  temperature: z.nativeEnum(LeadTemperature).optional(),
  assignedToId: z.string().max(60).optional(),
  search: z.string().max(100).optional(),
  from: optionalDate,
  to: optionalDate,
  sort: z.enum(['recent', 'priority', 'newest', 'follow_up', 'value']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export const listLeadsSchema = z.object({ query: filters });

const idParams = z.object({ id: z.string().uuid('Invalid lead ID') });

export const leadIdSchema = z.object({ params: idParams });

export const updateLeadDeskSchema = z.object({
  params: idParams,
  body: z
    .object({
      status: z.enum(['NEW', 'CONTACTED', 'INTERESTED', 'CONVERTED', 'LOST']).optional(),
      lostReason: z.string().trim().max(120).optional(),
      note: z.string().trim().max(2000).optional(),
      nextFollowUpAt: nullableDate,
      temperature: z.nativeEnum(LeadTemperature).optional(),
      convertedBookingId: z.string().uuid().optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update.'),
});

export const logActivitySchema = z.object({
  params: idParams,
  body: z
    .object({
      type: z.enum(['CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'NOTE']),
      outcome: z.nativeEnum(LeadCallOutcome).optional(),
      note: z.string().trim().max(2000).optional(),
      nextFollowUpAt: nullableDate,
    })
    .refine((b) => b.type !== 'NOTE' || !!b.note, { message: 'A note needs some text.', path: ['note'] }),
});

export const assignLeadsSchema = z.object({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1).max(200),
    userId: z.string().uuid().nullable(),
  }),
});

export const leadSettingsSchema = z.object({
  body: z
    .object({
      captureAbandoned: z.boolean(),
      abandonAfterMinutes: z.number().int().min(0).max(1440),
      /// Waits before raising a checkout lead; 0 = raise the moment it happens.
      leftAfterMinutes: z.number().int().min(0).max(1440),
      captureFailed: z.boolean(),
      failedAfterMinutes: z.number().int().min(0).max(1440),
      capturePayment: z.boolean(),
      paymentAbandonAfterMinutes: z.number().int().min(0).max(1440),
      captureCancelled: z.boolean(),
      captureSignups: z.boolean(),
      signupNoBookingHours: z.number().int().min(0).max(720),
      captureServiceViews: z.boolean(),
      signupLookbackDays: z.number().int().min(1).max(90),
      reopenWithinDays: z.number().int().min(0).max(180),
      autoAssign: z.boolean(),
      assignStrategy: z.enum(['ROUND_ROBIN', 'LEAST_LOADED']),
      onlyOnlineAgents: z.boolean(),
      maxOpenLeadsPerAgent: z.number().int().min(1).max(1000),
      firstContactMinutes: z.number().int().min(1).max(1440),
      hotFirstContactMinutes: z.number().int().min(1).max(1440),
      maxContactAttempts: z.number().int().min(0).max(20),
    })
    .partial(),
});

export const dashboardSchema = z.object({
  query: z.object({ days: z.coerce.number().int().min(1).max(365).optional() }),
});

/// One step of an app booking flow. Kept small: this is sent on every step.
export const checkoutIntentSchema = z.object({
  body: z.object({
    sessionKey: z.string().trim().min(8).max(80),
    serviceType: z.nativeEnum(ServiceType),
    serviceLabel: z.string().trim().max(120).optional(),
    flow: z.string().trim().max(40).optional(),
    step: z.string().trim().max(60).optional(),
    stepIndex: z.number().int().min(1).max(20).optional(),
    stepCount: z.number().int().min(1).max(20).optional(),
    amount: z.number().min(0).max(10_000_000).optional(),
    scheduledFor: optionalDate,
    city: z.string().trim().max(80).optional(),
    address: z.string().trim().max(500).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    details: z
      .record(z.union([z.string().max(300), z.number(), z.boolean(), z.null()]))
      .refine((d) => Object.keys(d).length <= 20, 'Too many details.')
      .optional(),
    /// The patient closed the booking screen without booking.
    left: z.boolean().optional(),
    /// What happened at the payment step, when the report is about paying.
    payment: z
      .object({
        state: z.enum(['OPENED', 'CHOSEN', 'DISMISSED', 'FAILED']),
        method: z.string().trim().max(40).optional(),
        reason: z.string().trim().max(300).optional(),
      })
      .optional(),
  }),
});

/// A service detail page was opened (app or website). Sent on every view.
export const serviceViewSchema = z.object({
  body: z.object({
    serviceType: z.nativeEnum(ServiceType),
    serviceLabel: z.string().trim().max(120).optional(),
    serviceId: z.string().trim().max(80).optional(),
    price: z.number().min(0).max(10_000_000).optional(),
    source: z.enum(['app', 'website']).optional(),
    city: z.string().trim().max(80).optional(),
  }),
});

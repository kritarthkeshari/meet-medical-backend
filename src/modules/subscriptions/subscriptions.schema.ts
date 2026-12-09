import { z } from 'zod';
import {
  SubscriptionBenefitType,
  SubscriptionBillingCycle,
  SubscriptionOfferType,
  SubscriptionProviderRole,
  SubscriptionReportType,
} from '@prisma/client';

const id = z.string().uuid('Invalid id');
const cycle = z.nativeEnum(SubscriptionBillingCycle);
const benefitType = z.nativeEnum(SubscriptionBenefitType);
const role = z.nativeEnum(SubscriptionProviderRole);
const dateStr = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date');
const phone = z.string().trim().regex(/^\+?[0-9 ]{8,15}$/, 'Enter a valid phone number');
const money = z.number().nonnegative().max(10_000_000);

export const memberSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(100),
  relation: z.string().trim().max(40).optional(),
  gender: z.string().max(20).nullish(),
  dob: dateStr.nullish(),
  age: z.number().int().min(0).max(120).nullish(),
  phone: phone.nullish().or(z.literal('')),
  photoUrl: z.string().max(2000).nullish(),
  address: z.string().max(500).nullish(),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  bloodGroup: z.string().max(5).nullish(),
  conditions: z.array(z.string().max(80)).max(30).optional(),
  medications: z.array(z.object({ name: z.string().max(120), dose: z.string().max(80).optional(), timing: z.string().max(80).optional(), purpose: z.string().max(120).optional() })).max(40).optional(),
  allergies: z.string().max(500).nullish(),
  notes: z.string().max(2000).nullish(),
  isPrimary: z.boolean().optional(),
});

export const contactSchema = z.object({
  name: z.string().trim().min(2).max(100),
  relation: z.string().max(40).nullish(),
  phone,
  isEmergency: z.boolean().optional(),
  isPrimary: z.boolean().optional(),
  notifyCareUpdates: z.boolean().optional(),
  notifyReports: z.boolean().optional(),
  notifyPayments: z.boolean().optional(),
});

const reportBody = z.object({
  title: z.string().trim().min(2).max(150),
  type: z.nativeEnum(SubscriptionReportType).optional(),
  summary: z.string().max(5000).nullish(),
  vitals: z.record(z.unknown()).nullish(),
  recommendations: z.array(z.string().max(300)).max(20).optional(),
  fileUrl: z.string().max(2000).nullish(),
  fileName: z.string().max(200).nullish(),
});

// ── Patient ─────────────────────────────────────────────────────────────────

export const quoteSchema = z.object({ body: z.object({ planId: id, billingCycle: cycle, offerCode: z.string().max(40).nullish() }) });

export const checkoutSchema = z.object({
  body: z.object({
    planId: id,
    billingCycle: cycle,
    offerCode: z.string().max(40).nullish(),
    members: z.array(memberSchema).min(1, 'Add at least one person').max(20),
    contacts: z.array(contactSchema).max(10).optional(),
    autoRenew: z.boolean().optional(),
    // Care plans are prepaid: online (Razorpay) or the Docnity wallet. There
    // is no cash-on-visit for a subscription.
    paymentMethod: z.enum(['ONLINE', 'WALLET']).optional(),
  }),
});

export const payWalletSchema = z.object({ params: z.object({ id }) });

export const verifySchema = z.object({
  params: z.object({ id }),
  body: z.object({ razorpayOrderId: z.string().min(5), razorpayPaymentId: z.string().min(5), razorpaySignature: z.string().min(10) }),
});

export const visitRequestSchema = z.object({
  params: z.object({ id }),
  body: z.object({
    memberId: id,
    type: benefitType,
    label: z.string().max(120).optional(),
    scheduledAt: dateStr,
    timeSlot: z.string().max(60).optional(),
    notes: z.string().max(1000).optional(),
    details: z.record(z.unknown()).optional(),
  }),
});

export const subIdSchema = z.object({ params: z.object({ id }) });
export const subVisitSchema = z.object({ params: z.object({ id, visitId: id }), body: z.object({ reason: z.string().max(500).optional() }).optional() });
export const addMemberSchema = z.object({ params: z.object({ id }), body: memberSchema });
export const updateMemberSchema = z.object({ params: z.object({ id, memberId: id }), body: memberSchema.partial().extend({ isActive: z.boolean().optional() }) });
export const addContactSchema = z.object({ params: z.object({ id }), body: contactSchema });
export const updateContactSchema = z.object({ params: z.object({ id, contactId: id }), body: contactSchema.partial() });
export const autoRenewSchema = z.object({ params: z.object({ id }), body: z.object({ autoRenew: z.boolean() }) });
export const cancelSchema = z.object({ params: z.object({ id }), body: z.object({ reason: z.string().max(500).optional() }) });
export const renewSchema = z.object({
  params: z.object({ id }),
  body: z.object({ planId: id.optional(), billingCycle: cycle.optional(), offerCode: z.string().max(40).nullish(), autoRenew: z.boolean().optional() }),
});

// ── Provider ────────────────────────────────────────────────────────────────

export const providerScheduleSchema = z.object({
  params: z.object({ id }),
  body: z.object({ memberId: id, type: benefitType, label: z.string().max(120).optional(), scheduledAt: dateStr, timeSlot: z.string().max(60).optional(), notes: z.string().max(1000).optional() }),
});
export const providerLogSchema = z.object({
  params: z.object({ id }),
  body: z.object({ memberId: id, type: benefitType, label: z.string().max(120).optional(), notes: z.string().max(2000).optional() }),
});
export const startVisitSchema = z.object({ params: z.object({ visitId: id }) });
export const visitIdSchema = z.object({ params: z.object({ visitId: id }) });
export const coordinationSchema = z.object({
  params: z.object({ visitId: id }),
  body: z.object({
    stage: z.enum(['COORDINATING', 'CONFIRMED', 'COMPLETED']),
    note: z.string().max(500).nullish(),
    confirmed: z.object({
      date: dateStr,
      time: z.string().max(40).nullish(),
      doctor: z.string().max(120).nullish(),
      department: z.string().max(120).nullish(),
      hospital: z.string().trim().min(2).max(200),
      address: z.string().max(300).nullish(),
      instructions: z.string().max(500).nullish(),
    }).optional(),
  }),
});
export const patientVisitSchema = z.object({ params: z.object({ id, visitId: id }) });
export const memberDashboardSchema = z.object({ params: z.object({ id, memberId: id }) });
export const careContactSchema = z.object({ params: z.object({ id, assignmentId: id }) });
export const shareReportSchema = z.object({ params: z.object({ id, reportId: id }), body: z.object({ phone: z.string().trim().min(10).max(16), note: z.string().max(300).nullish() }) });
export const shareIdSchema = z.object({ params: z.object({ shareId: id }) });
export const completeVisitSchema = z.object({
  params: z.object({ visitId: id }),
  body: z.object({ otp: z.string().regex(/^\d{4}$/, 'Enter the 4-digit OTP'), notes: z.string().max(5000).optional(), vitals: z.record(z.unknown()).optional(), report: reportBody.optional() }),
});
export const providerReportSchema = z.object({ params: z.object({ id }), body: reportBody.extend({ memberId: id, visitId: id.nullish() }) });

// ── Admin ───────────────────────────────────────────────────────────────────

export const planSchema = z.object({
  body: z.object({
    code: z.string().trim().min(2).max(60).regex(/^[a-zA-Z0-9-_]+$/, 'Use letters, numbers and dashes only'),
    name: z.string().trim().min(2).max(100),
    category: z.string().max(40).optional(),
    tagline: z.string().max(200).nullish(),
    description: z.string().max(5000).nullish(),
    badge: z.string().max(40).nullish(),
    theme: z.enum(['teal', 'blue', 'amber', 'purple', 'rose', 'green']).optional(),
    iconKey: z.string().max(40).nullish(),
    imageUrl: z.string().max(2000).nullish(),
    maxMembers: z.number().int().min(1).max(20),
    gstPercent: z.number().min(0).max(28).optional(),
    highlights: z.array(z.string().max(200)).max(20).optional(),
    exclusions: z.array(z.string().max(200)).max(20).optional(),
    terms: z.string().max(10000).nullish(),
    isActive: z.boolean().optional(),
    isPublic: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
    prices: z.array(z.object({ billingCycle: cycle, price: money.min(0), strikePrice: money.nullish(), isActive: z.boolean().optional() })).min(1).max(4),
    benefits: z.array(z.object({
      billingCycle: cycle,
      type: benefitType,
      label: z.string().trim().min(2).max(120),
      description: z.string().max(300).nullish(),
      quantity: z.number().int().min(0).max(10000).nullish(),
      resetEvery: z.enum(['CYCLE', 'MONTH']).optional(),
      frequencyLabel: z.string().max(40).nullish(),
      perMember: z.boolean().optional(),
      requiresVisit: z.boolean().optional(),
      providerRole: role.nullish(),
    })).min(1).max(120),
  }),
});
export const planUpdateSchema = planSchema.extend({ params: z.object({ id }) });
export const planStatusSchema = z.object({ params: z.object({ id }), body: z.object({ isActive: z.boolean().optional(), isPublic: z.boolean().optional(), isFeatured: z.boolean().optional() }) });
export const idParamSchema = z.object({ params: z.object({ id }) });

const offerBody = z.object({
  code: z.string().trim().max(30).regex(/^[A-Za-z0-9-_]*$/, 'Use letters and numbers only').nullish(),
  title: z.string().trim().min(2).max(100),
  description: z.string().max(500).nullish(),
  discountType: z.nativeEnum(SubscriptionOfferType),
  value: z.number().positive().max(1_000_000),
  maxDiscount: money.nullish(),
  planIds: z.array(id).optional(),
  billingCycles: z.array(cycle).optional(),
  validFrom: dateStr.nullish(),
  validTo: dateStr.nullish(),
  usageLimit: z.number().int().positive().nullish(),
  perUserLimit: z.number().int().positive().nullish(),
  firstTimeOnly: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
export const offerSchema = z.object({ body: offerBody });
export const offerUpdateSchema = z.object({ params: z.object({ id }), body: offerBody });
export const offerStatusSchema = z.object({ params: z.object({ id }), body: z.object({ isActive: z.boolean() }) });

export const adminQuoteSchema = z.object({ body: z.object({ planId: id, billingCycle: cycle, offerCode: z.string().max(40).nullish(), patientId: id.nullish(), extraDiscount: money.optional() }) });

export const assignSchema = z.object({
  body: z.object({
    patientId: id,
    planId: id,
    billingCycle: cycle,
    paymentMode: z.enum(['OFFLINE_PAID', 'WAIVED', 'PAY_IN_APP']),
    paymentMethod: z.string().max(40).nullish(),
    paymentReference: z.string().max(120).nullish(),
    offerCode: z.string().max(40).nullish(),
    extraDiscount: money.optional(),
    startDate: dateStr.nullish(),
    autoRenew: z.boolean().optional(),
    members: z.array(memberSchema).min(1).max(20),
    contacts: z.array(contactSchema).max(10).optional(),
    providers: z.array(z.object({ staffId: id, role })).max(10).optional(),
    notes: z.string().max(2000).nullish(),
  }),
});

export const adminUpdateSchema = z.object({
  params: z.object({ id }),
  body: z.object({ autoRenew: z.boolean().optional(), adminNotes: z.string().max(5000).nullish(), endDate: dateStr.nullish(), status: z.enum(['ACTIVE', 'PAUSED']).optional() }),
});
export const recordPaymentSchema = z.object({
  params: z.object({ id }),
  body: z.object({ mode: z.enum(['OFFLINE_PAID', 'WAIVED']), method: z.string().max(40).nullish(), reference: z.string().max(120).nullish(), startDate: dateStr.nullish() }),
});
export const adminCancelSchema = z.object({ params: z.object({ id }), body: z.object({ reason: z.string().trim().min(3, 'Give a reason').max(500) }) });
export const assignProviderSchema = z.object({ params: z.object({ id }), body: z.object({ staffId: id, role, reassignOpenVisits: z.boolean().optional() }) });
export const removeProviderSchema = z.object({ params: z.object({ id, assignmentId: id }) });
export const removeContactSchema = z.object({ params: z.object({ id, contactId: id }) });
export const adminScheduleSchema = z.object({
  params: z.object({ id }),
  body: z.object({
    memberId: id, type: benefitType, label: z.string().max(120).optional(), scheduledAt: dateStr, timeSlot: z.string().max(60).optional(),
    notes: z.string().max(1000).optional(), staffId: id.nullish(), details: z.record(z.unknown()).optional(),
  }),
});
export const adminVisitUpdateSchema = z.object({
  params: z.object({ visitId: id }),
  body: z.object({ staffId: id.nullish(), scheduledAt: dateStr.optional(), timeSlot: z.string().max(60).nullish(), details: z.record(z.unknown()).nullish() }),
});
export const adminVisitCandidatesSchema = z.object({ params: z.object({ visitId: id }), query: z.object({ q: z.string().max(80).optional() }).passthrough() });
export const adminVisitLocationSchema = z.object({
  params: z.object({ visitId: id }),
  body: z.object({ address: z.string().trim().min(5, 'Enter the full address').max(500), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
});
export const adminVisitReasonSchema = z.object({ params: z.object({ visitId: id }), body: z.object({ reason: z.string().trim().min(3, 'Give a reason').max(500), notes: z.string().max(2000).nullish() }) });
export const adjustEntitlementSchema = z.object({
  params: z.object({ id, entitlementId: id }),
  body: z.object({ total: z.number().int().min(0).max(1000).nullable(), reason: z.string().trim().min(3).max(300) }),
});
export const adminReportSchema = z.object({ params: z.object({ id }), body: reportBody.extend({ memberId: id, visitId: id.nullish() }) });
export const deleteReportSchema = z.object({ params: z.object({ id, reportId: id }) });

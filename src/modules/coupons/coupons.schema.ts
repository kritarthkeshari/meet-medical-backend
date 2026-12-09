import { z } from 'zod';

const positiveLimit = z.number().int().positive('Usage limits must be positive whole numbers').nullable().optional();
const date = z.string().datetime({ offset: true }).nullable().optional();
export const couponInputSchema = z.object({
  assignedUserId: z.string().uuid('Select a valid user').nullable().optional(),
  code: z.string().trim().min(1, 'Coupon code is required').max(40).regex(/^[A-Za-z0-9_-]+$/, 'Use letters, numbers, underscores or hyphens for the code'),
  title: z.string().trim().min(1, 'Title is required').max(160),
  description: z.string().trim().min(1, 'Description is required').max(500),
  imageUrl: z.string().trim().max(2048).refine(value => !value || /^https?:\/\/[^\s]+$/i.test(value) || /^(?:\/?uploads\/|coupons\/)[A-Za-z0-9_./-]+$/.test(value), 'Use an HTTP(S) image URL or an uploaded coupon image').nullable().optional(),
  discountType: z.enum(['PERCENTAGE', 'FLAT']).optional(),
  discountValue: z.number().finite().positive('Discount must be greater than zero'),
  maxDiscount: z.number().finite().positive('Maximum discount must be greater than zero').nullable().optional(),
  minOrderValue: z.number().finite().nonnegative('Minimum order cannot be negative').optional(),
  features: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  serviceTypes: z.array(z.enum(['DOCTOR_VISIT', 'NURSE_VISIT', 'PHYSIOTHERAPY', 'CARETAKER', 'INJECTION', 'AMBULANCE', 'MEDICAL_EQUIPMENT', 'MEDICINE_ORDER', 'LAB_TEST'])).optional(),
  badgeColor: z.string().regex(/^#[0-9a-f]{6}$/i, 'Choose a valid hex colour').nullable().optional(),
  validFrom: date,
  validUntil: date,
  usageLimit: positiveLimit,
  perUserLimit: positiveLimit,
  isActive: z.boolean().optional(),
}).superRefine((value, ctx) => {
  if ((value.discountType ?? 'PERCENTAGE') === 'PERCENTAGE' && value.discountValue > 100)
    ctx.addIssue({ code: 'custom', path: ['discountValue'], message: 'Percentage discount cannot exceed 100' });
  if (value.validFrom && value.validUntil && new Date(value.validUntil) < new Date(value.validFrom))
    ctx.addIssue({ code: 'custom', path: ['validUntil'], message: 'End date must be on or after the start date' });
  if (value.usageLimit && value.perUserLimit && value.perUserLimit > value.usageLimit)
    ctx.addIssue({ code: 'custom', path: ['perUserLimit'], message: 'Per-user limit cannot exceed the total limit' });
});

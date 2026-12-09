import { z } from 'zod';
import { Role, StaffType } from '@prisma/client';

export const registerSchema = z.object({
  body: z.object({
    name: z.string().min(2, 'Name must be at least 2 characters'),
    phone: z.string().regex(/^\+[1-9]\d{9,14}$/, 'Phone number must start with + and include country code'),
    email: z.string().email('Invalid email address'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    confirmPassword: z.string(),
    role: z.enum(['PATIENT', 'STAFF', 'VENDOR']).default('PATIENT'),
    // If staff role is selected, provide staffType
    staffType: z.nativeEnum(StaffType).optional(),
    specialityId: z.string().uuid().optional(),
    experienceYears: z.number().int().min(0).optional(),
    licenseNumber: z.string().optional(),
    fcmToken: z.string().optional(),
    deviceType: z.string().optional(),
    registrationToken: z.string().optional(),
    companyName: z.string().trim().min(2).optional(),
    businessType: z.enum(['LAB', 'PHARMACY']).optional(),
  }).refine(data => data.password === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  }).refine(data => {
    if (data.role === Role.STAFF && !data.staffType) {
      return false;
    }
    return true;
  }, {
    message: "staffType is required when role is STAFF",
    path: ["staffType"],
  }),
});

export const loginSchema = z.object({
  body: z.object({
    phone: z.string().optional(),
    email: z.string().email('Invalid email address').optional(),
    password: z.string(),
    fcmToken: z.string().optional(),
    deviceType: z.string().optional(),
  }).refine(data => data.phone || data.email, {
    message: "Either phone or email must be provided",
    path: ["phone"],
  }),
});

const indianMobile = z.string().trim().regex(/^(?:\+91)?[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number');
const providerRegistrationIdentity = {
  phone: indianMobile, email: z.string().trim().toLowerCase().email('Enter a valid email address before requesting the WhatsApp OTP'),
  staffType: z.enum(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER', 'LAB', 'PHARMACY', 'VENDOR', 'AMBULANCE_DRIVER', 'LAB_TECHNICIAN', 'DELIVERY_PARTNER', 'PHARMACY_VENDOR']),
};
export const providerRegistrationOtpRequestSchema = z.object({ body: z.object(providerRegistrationIdentity) });
export const providerRegistrationOtpVerifySchema = z.object({ body: z.object({ ...providerRegistrationIdentity,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'), challengeId: z.string().uuid(),
}) });
export const providerPhoneOtpRequestSchema = z.object({ body: z.object({ phone: indianMobile }) });
export const providerPhoneOtpVerifySchema = z.object({ body: z.object({
  phone: indianMobile, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  challengeId: z.string().uuid(),
}) });
export const phoneOtpLoginRequestSchema = z.object({ body: z.object({
  phone: indianMobile, role: z.enum(['PATIENT', 'STAFF']).default('PATIENT'),
}) });
export const phoneOtpSignupRequestSchema = z.object({ body: z.object({
  name: z.string().trim().min(2), phone: indianMobile,
  email: z.string().trim().toLowerCase().email().optional(),
  password: z.string().min(6).optional(),
  role: z.literal('PATIENT').default('PATIENT'),
}) });
export const phoneOtpVerifySchema = z.object({ body: z.object({
  phone: indianMobile, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  challengeId: z.string().uuid(),
  role: z.enum(['PATIENT', 'STAFF']).default('PATIENT'),
}) });

export const requestOtpSchema = z.object({
  body: z.object({
    phone: z.string().regex(/^\+?[1-9]\d{1,14}$/, 'Invalid phone number format'),
  }),
});

export const verifyOtpSchema = z.object({
  body: z.object({
    idToken: z.string().min(1, 'Firebase idToken is required'),
  }),
});

export const resetPasswordSchema = z.object({
  body: z.object({
    idToken: z.string().min(1, 'Firebase idToken is required'),
    newPassword: z.string().min(6, 'Password must be at least 6 characters'),
    confirmPassword: z.string(),
  }).refine(data => data.newPassword === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  }),
});

export const tempToggleStatusSchema = z.object({
  body: z.object({
    userId: z.string().uuid('Invalid user ID format').optional(),
    phone: z.string().optional(),
    email: z.string().email('Invalid email format').optional(),
    status: z.enum(['PENDING', 'ACTIVE', 'INACTIVE']),
  }).refine(data => data.userId || data.phone || data.email, {
    message: "Either userId, phone, or email must be provided to identify the user",
    path: ["userId"],
  }),
});


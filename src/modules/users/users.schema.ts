import { z } from 'zod';
import { VerificationStatus } from '@prisma/client';

export const updatePatientSchema = z.object({
  body: z.object({
    dob: z.preprocess((arg) => {
      if (typeof arg === 'string' || arg instanceof Date) return new Date(arg);
      return arg;
    }, z.date()).optional(),
    gender: z.enum(['MALE', 'FEMALE', 'OTHER']).optional(),
    bloodGroup: z.string().optional(),
    emergencyContactName: z.string().optional(),
    emergencyContactPhone: z.string().regex(/^\+?[1-9]\d{1,14}$/, 'Invalid emergency contact phone').optional(),
  }),
});

export const updateStaffSchema = z.object({
  body: z.object({
    specialization: z.string().optional(),
    experienceYears: z.number().int().min(0).optional(),
    licenseNumber: z.string().optional(),
    documentUrl: z.string().optional(),
    isOnline: z.boolean().optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
  }),
});

export const updateLocationSchema = z.object({
  body: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }),
});

export const verifyStaffSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid staff profile ID'),
  }),
  body: z.object({
    status: z.nativeEnum(VerificationStatus),
  }),
});

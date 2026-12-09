import { z } from 'zod';

export const addFamilyMemberSchema = z.object({
  body: z.object({
    memberPhone: z.string().min(10, 'Valid phone number is required'),
    relationship: z.string().min(1, 'Relationship is required'),
    canViewEMR: z.boolean().optional().default(false),
  }),
});

export const updateFamilyMemberSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid family member ID'),
  }),
  body: z.object({
    relationship: z.string().min(1).optional(),
    canViewEMR: z.boolean().optional(),
  }),
});

export const removeFamilyMemberSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid family member ID'),
  }),
});

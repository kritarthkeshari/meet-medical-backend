import { z } from 'zod';

const mobile = z.string().trim().regex(/^\+91[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number with +91.');

export const createMemberBody = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email(),
  phone: z.preprocess((value) => typeof value === 'string' && !value.trim() ? undefined : value, mobile.nullish()),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
  accessRoleId: z.string().uuid(),
});

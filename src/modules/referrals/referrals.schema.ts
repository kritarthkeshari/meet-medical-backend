import { z } from 'zod';

export const applyReferralCodeSchema = z.object({
  body: z.object({
    code: z.string().min(4, 'Referral code is required'),
  }),
});

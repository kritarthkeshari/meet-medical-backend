import { z } from 'zod';

export const createEMRSchema = z.object({
  body: z.object({
    patientId: z.string().uuid('Invalid patient profile ID'),
    vitals: z.record(z.any()).optional(), // Map of vitals like bp, temp, hr
    prescriptions: z.array(z.any()).optional(), // List of prescription details
    notes: z.string().min(5, 'Clinical notes must be at least 5 characters long'),
    carePlan: z.string().optional(),
  }),
});

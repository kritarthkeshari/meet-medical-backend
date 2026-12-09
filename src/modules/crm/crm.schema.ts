import { z } from 'zod';

const CRM_LEAD_SOURCES = ['Website', 'App', 'Referral', 'WhatsApp', 'Call Center', 'Social Media', 'Walk-in'] as const;
const CRM_LEAD_STATUSES = ['NEW', 'CONTACTED', 'INTERESTED', 'QUALIFIED', 'CONVERTED', 'LOST'] as const;

export const createLeadSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'Lead name is required'),
    phone: z.string().min(10, 'Valid phone number is required'),
    source: z.enum(CRM_LEAD_SOURCES, {
      errorMap: () => ({ message: `Source must be one of: ${CRM_LEAD_SOURCES.join(', ')}` }),
    }),
    notes: z.string().optional(),
  }),
});

export const updateLeadSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid lead ID'),
  }),
  body: z.object({
    name: z.string().min(1).optional(),
    phone: z.string().min(10).optional(),
    source: z.enum(CRM_LEAD_SOURCES).optional(),
    status: z.enum(CRM_LEAD_STATUSES).optional(),
    notes: z.string().optional(),
  }),
});

export const getLeadsQuerySchema = z.object({
  query: z.object({
    status: z.enum(CRM_LEAD_STATUSES).optional(),
    source: z.enum(CRM_LEAD_SOURCES).optional(),
    page: z.string().optional().default('1').transform(Number),
    limit: z.string().optional().default('20').transform(Number),
  }),
});

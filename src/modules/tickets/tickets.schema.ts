import { z } from 'zod';
import {
  TicketCategory,
  TicketStatus,
  TicketPriority,
  TicketType,
  TicketAssignStrategy,
  TicketEscalationTrigger,
  TicketEscalationTarget,
  TicketEscalationAction,
  TicketNotificationEvent,
  SupportSeniority,
  UserStatus,
} from '@prisma/client';

/** Query params arrive as strings; these coerce them once, at the edge. */
const numericString = z.string().regex(/^\d+$/);
const isoDate = z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/));
const uuid = z.string().uuid();
/** "HH:mm", 24-hour. */
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour HH:mm time');

const idParam = (name = 'id') => z.object({ [name]: uuid }) as z.ZodObject<any>;

// ── Customer-facing ──────────────────────────────────────────────────────────

export const createTicketSchema = z.object({
  body: z.object({
    subject: z.string().trim().min(3, 'Subject must be at least 3 characters').max(150),
    description: z
      .string()
      .trim()
      .min(10, 'Please describe the issue in at least 10 characters')
      .max(3000),
    // Legacy enum, still accepted so older app builds keep working.
    category: z.nativeEnum(TicketCategory).optional(),
    categoryId: uuid.optional(),
    subCategoryId: uuid.optional(),
    type: z.nativeEnum(TicketType).optional(),
    priority: z.nativeEnum(TicketPriority).optional(),
    bookingId: z.string().optional(),
    bookingType: z.enum(['SERVICE', 'DOCTOR', 'NURSING', 'LAB', 'PHARMACY']).optional(),
    serviceType: z.string().max(60).optional(),
    locationText: z.string().max(300).optional(),
    // Up to 5 screenshots/files — enough to document an issue without one
    // ticket becoming an image dump.
    attachmentUrls: z.array(z.string()).max(5, 'You can attach up to 5 files').optional(),
  }),
});

export const listMyTicketsSchema = z.object({
  query: z.object({
    status: z.nativeEnum(TicketStatus).optional(),
    search: z.string().max(120).optional(),
    page: numericString.optional(),
    limit: numericString.optional(),
  }),
});

export const ticketIdParamSchema = z.object({
  params: z.object({ id: uuid }),
});

export const postMessageSchema = z.object({
  params: z.object({ id: uuid }),
  body: z
    .object({
      body: z.string().trim().max(3000),
      attachmentUrls: z.array(z.string()).max(5).optional(),
    })
    .refine((data) => (data.body && data.body.length > 0) || (data.attachmentUrls && data.attachmentUrls.length > 0), {
      message: 'Message cannot be empty',
    }),
});

export const reopenTicketSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    reason: z.string().trim().min(5, 'Tell us what is still wrong').max(1000),
  }),
});

export const rateTicketSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().max(1000).optional(),
  }),
});

export const addAttachmentSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    fileKey: z.string().min(1),
    fileName: z.string().min(1).max(255),
    mimeType: z.string().max(120).optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
  }),
});

// ── Desk-facing ──────────────────────────────────────────────────────────────

export const listAllTicketsSchema = z.object({
  query: z.object({
    status: z.nativeEnum(TicketStatus).optional(),
    /** Comma-separated, for the "Open + In Progress" style tabs. */
    statuses: z.string().optional(),
    category: z.nativeEnum(TicketCategory).optional(),
    categoryId: uuid.optional(),
    subCategoryId: uuid.optional(),
    priority: z.nativeEnum(TicketPriority).optional(),
    type: z.nativeEnum(TicketType).optional(),
    assignedToUserId: uuid.optional(),
    unassigned: z.enum(['true', 'false']).optional(),
    slaBreached: z.enum(['true', 'false']).optional(),
    userId: uuid.optional(),
    search: z.string().max(120).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    sortBy: z.enum(['createdAt', 'updatedAt', 'priority', 'slaDueAt']).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    page: numericString.optional(),
    limit: numericString.optional(),
  }),
});

/** Legacy admin update — status and/or a single reply. */
export const updateTicketSchema = z.object({
  params: z.object({ id: uuid }),
  body: z
    .object({
      status: z.nativeEnum(TicketStatus).optional(),
      adminResponse: z.string().trim().max(3000).optional(),
    })
    .refine((data) => data.status !== undefined || data.adminResponse !== undefined, {
      message: 'Provide a status update, a response, or both.',
    }),
});

export const adminCreateTicketSchema = z.object({
  body: createTicketSchema.shape.body.extend({
    /** Whose ticket this is. Defaults to the acting admin when omitted. */
    userId: uuid.optional(),
    assignToUserId: uuid.optional(),
    internalNote: z.string().trim().max(1000).optional(),
  }),
});

export const agentReplySchema = z.object({
  params: z.object({ id: uuid }),
  body: z
    .object({
      body: z.string().trim().max(5000),
      internal: z.boolean().optional(),
      label: z.string().max(40).optional(),
      attachmentUrls: z.array(z.string()).max(5).optional(),
      status: z.nativeEnum(TicketStatus).optional(),
    })
    .refine((data) => (data.body && data.body.length > 0) || (data.attachmentUrls && data.attachmentUrls.length > 0), {
      message: 'Message cannot be empty',
    }),
});

export const changeStatusSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    status: z.nativeEnum(TicketStatus),
    note: z.string().trim().max(1000).optional(),
  }),
});

export const assignTicketSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    // null puts it back in the unassigned queue.
    assigneeUserId: uuid.nullable(),
    note: z.string().trim().max(500).optional(),
  }),
});

export const updateTicketFieldsSchema = z.object({
  params: z.object({ id: uuid }),
  body: z
    .object({
      subject: z.string().trim().min(3).max(150).optional(),
      priority: z.nativeEnum(TicketPriority).optional(),
      categoryId: uuid.nullable().optional(),
      subCategoryId: uuid.nullable().optional(),
      type: z.nativeEnum(TicketType).optional(),
      locationText: z.string().max(300).optional(),
      bookingId: z.string().nullable().optional(),
      bookingType: z.enum(['SERVICE', 'DOCTOR', 'NURSING', 'LAB', 'PHARMACY']).nullable().optional(),
    })
    .refine((d) => Object.keys(d).length > 0, { message: 'Nothing to update.' }),
});

export const escalateTicketSchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    target: z.nativeEnum(TicketEscalationTarget),
    note: z.string().trim().max(1000).optional(),
  }),
});

export const overviewSchema = z.object({
  query: z.object({
    from: isoDate.optional(),
    to: isoDate.optional(),
  }),
});

export const exportSchema = z.object({
  query: z.object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    status: z.nativeEnum(TicketStatus).optional(),
    priority: z.nativeEnum(TicketPriority).optional(),
    categoryId: uuid.optional(),
  }),
});

// ── Configuration ────────────────────────────────────────────────────────────

export const createCategorySchema = z.object({
  body: z.object({
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(500).optional(),
    icon: z.string().max(60).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #2563EB').optional(),
    defaultPriority: z.nativeEnum(TicketPriority).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  }),
});

export const updateCategorySchema = z.object({
  params: z.object({ id: uuid }),
  body: createCategorySchema.shape.body.partial(),
});

export const deleteCategorySchema = z.object({
  params: z.object({ id: uuid }),
  query: z.object({ force: z.enum(['true', 'false']).optional() }),
});

export const createSubCategorySchema = z.object({
  body: z.object({
    categoryId: uuid,
    name: z.string().trim().min(2).max(80),
    slaHours: z.number().int().min(1).max(720).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  }),
});

export const updateSubCategorySchema = z.object({
  params: z.object({ id: uuid }),
  body: z.object({
    name: z.string().trim().min(2).max(80).optional(),
    slaHours: z.number().int().min(1).max(720).nullable().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  }),
});

export const upsertSlaPolicySchema = z.object({
  params: z.object({ priority: z.nativeEnum(TicketPriority) }),
  body: z.object({
    resolutionHours: z.number().int().min(1).max(720),
    firstResponseMinutes: z.number().int().min(1).max(10080).optional(),
    isActive: z.boolean().optional(),
  }),
});

export const autoAssignRuleSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2).max(80),
    priority: z.nativeEnum(TicketPriority).nullable().optional(),
    categoryId: uuid.nullable().optional(),
    ticketType: z.nativeEnum(TicketType).nullable().optional(),
    strategy: z.nativeEnum(TicketAssignStrategy),
    targetUserId: uuid.nullable().optional(),
    minSeniority: z.nativeEnum(SupportSeniority).nullable().optional(),
    workingHoursStart: timeOfDay.optional(),
    workingHoursEnd: timeOfDay.optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  }),
});

export const updateAutoAssignRuleSchema = z.object({
  params: z.object({ id: uuid }),
  body: autoAssignRuleSchema.shape.body.partial(),
});

export const escalationRuleSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2).max(80),
    trigger: z.nativeEnum(TicketEscalationTrigger),
    thresholdHours: z.number().int().min(1).max(720),
    escalateTo: z.nativeEnum(TicketEscalationTarget),
    action: z.nativeEnum(TicketEscalationAction).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  }),
});

export const updateEscalationRuleSchema = z.object({
  params: z.object({ id: uuid }),
  body: escalationRuleSchema.shape.body.partial(),
});

export const updateNotificationSettingSchema = z.object({
  params: z.object({ event: z.nativeEnum(TicketNotificationEvent) }),
  body: z.object({
    notifyUser: z.boolean().optional(),
    notifyAgent: z.boolean().optional(),
    notifyTeamLead: z.boolean().optional(),
    notifyAdmin: z.boolean().optional(),
    channels: z.array(z.enum(['PUSH', 'EMAIL', 'SMS', 'IN_APP'])).optional(),
  }),
});

export const updateDeskSettingsSchema = z.object({
  body: z.object({
    slaAlertLeadHours: z.number().int().min(0).max(72).optional(),
    alertAgent: z.boolean().optional(),
    alertTeamLead: z.boolean().optional(),
    alertAdmin: z.boolean().optional(),
    autoAssignEnabled: z.boolean().optional(),
    autoCloseAfterDays: z.number().int().min(0).max(365).optional(),
    askForRating: z.boolean().optional(),
    reopenWindowDays: z.number().int().min(0).max(365).optional(),
    supportPhone: z.string().max(20).optional(),
    supportEmail: z.string().email().optional(),
  }),
});

export const cannedResponseSchema = z.object({
  body: z.object({
    title: z.string().trim().min(2).max(80),
    body: z.string().trim().min(2).max(3000),
    categoryId: uuid.nullable().optional(),
    isActive: z.boolean().optional(),
  }),
});

export const updateCannedResponseSchema = z.object({
  params: z.object({ id: uuid }),
  body: cannedResponseSchema.shape.body.partial(),
});

// ── Support agents ───────────────────────────────────────────────────────────

export const createAgentSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2).max(80),
    phone: z.string().trim().min(8).max(20),
    email: z.string().email().optional(),
    password: z.string().min(6).max(72).optional(),
    seniority: z.nativeEnum(SupportSeniority).optional(),
    shiftStart: timeOfDay.optional(),
    shiftEnd: timeOfDay.optional(),
    maxOpenTickets: z.number().int().min(1).max(500).optional(),
    categoryIds: z.array(uuid).optional(),
  }),
});

export const updateAgentSchema = z.object({
  params: z.object({ userId: uuid }),
  body: z.object({
    name: z.string().trim().min(2).max(80).optional(),
    email: z.string().email().optional(),
    status: z.nativeEnum(UserStatus).optional(),
    seniority: z.nativeEnum(SupportSeniority).optional(),
    shiftStart: timeOfDay.optional(),
    shiftEnd: timeOfDay.optional(),
    acceptingNew: z.boolean().optional(),
    maxOpenTickets: z.number().int().min(1).max(500).optional(),
    categoryIds: z.array(uuid).optional(),
  }),
});

export const agentUserIdParamSchema = z.object({
  params: z.object({ userId: uuid }),
});

export const setPresenceSchema = z.object({
  body: z.object({ isOnline: z.boolean() }),
});

export { idParam };

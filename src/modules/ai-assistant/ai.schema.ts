import { z } from 'zod';
import { settingsSchema } from './ai.settings';

const id = z.string().uuid('Invalid id');

export const chatSchema = z.object({
  body: z.object({
    message: z.string().trim().min(1, 'Type a message').max(1000, 'Keep the message under 1000 characters'),
    conversationId: id.optional().nullable(),
    /** The app's id for this message, so a retried send is answered once. */
    clientMessageId: z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  }),
});

export const adminConversationsSchema = z.object({
  query: z.object({
    search: z.string().trim().max(100).optional(),
    stage: z.enum(['CLARIFYING', 'SUGGESTING', 'INFO', 'EMERGENCY', 'OUT_OF_SCOPE']).optional(),
    withLead: z.enum(['true', 'false']).optional(),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  }),
});

export const idParamSchema = z.object({ params: z.object({ id }) });

export const listDocumentsSchema = z.object({
  query: z.object({
    search: z.string().trim().max(100).optional(),
    status: z.enum(['PROCESSING', 'READY', 'FAILED']).optional(),
  }),
});

export const updateDocumentSchema = z.object({
  params: z.object({ id }),
  body: z.object({
    title: z.string().trim().min(1).max(200).optional(),
    category: z.string().trim().max(80).nullable().optional(),
    isActive: z.boolean().optional(),
  }).refine((b) => Object.keys(b).length > 0, 'Nothing to update'),
});

/**
 * Past turns sent by a client. A long chat is not an error: only the newest
 * turns are kept (the service uses the last 12) and over-long turns are cut.
 */
const MAX_HISTORY_TURNS = 20;
const historySchema = z
  .array(z.object({
    role: z.enum(['USER', 'ASSISTANT']),
    content: z.string().transform((s) => s.slice(0, 4000)),
  }))
  .max(500)
  .transform((turns) => turns.slice(-MAX_HISTORY_TURNS))
  .default([]);

export const searchSchema = z.object({
  body: z.object({ query: z.string().trim().min(2).max(500) }),
});

export const playgroundSchema = z.object({
  body: z.object({
    message: z.string().trim().min(1).max(1000),
    history: historySchema,
  }),
});

// Partial: fields an older admin build does not send keep their saved value.
export const saveSettingsSchema = z.object({ body: settingsSchema.partial() });

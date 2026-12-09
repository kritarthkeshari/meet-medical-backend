-- Docnity AI: chat history, retry-safe sends, caution per answer, and leads.
--
-- Additive and idempotent: new nullable columns, one enum value and indexes on
-- the small ai_* tables only. Nothing existing is changed or rewritten.

ALTER TYPE "LeadTrigger" ADD VALUE IF NOT EXISTS 'AI_CHAT';

ALTER TABLE "ai_conversations" ADD COLUMN IF NOT EXISTS "insights" JSONB;
ALTER TABLE "ai_conversations" ADD COLUMN IF NOT EXISTS "leadId" TEXT;

ALTER TABLE "ai_messages" ADD COLUMN IF NOT EXISTS "clientMessageId" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN IF NOT EXISTS "replyToId" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN IF NOT EXISTS "caution" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN IF NOT EXISTS "grounded" BOOLEAN;

CREATE UNIQUE INDEX IF NOT EXISTS "ai_messages_clientMessageId_key" ON "ai_messages"("clientMessageId");
CREATE INDEX IF NOT EXISTS "ai_messages_replyToId_idx" ON "ai_messages"("replyToId");

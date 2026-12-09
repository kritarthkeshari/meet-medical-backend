-- Full-fledged support desk: assignment, threaded conversation, SLA,
-- escalation, configurable categories and support-agent accounts.

-- gen_random_uuid() is built in from PG13; the extension covers older servers.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ── Enum additions to existing types ────────────────────────────────────────
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'SUPPORT_AGENT';
ALTER TYPE "TicketStatus" ADD VALUE IF NOT EXISTS 'WAITING_FOR_USER';

-- ── New enums ───────────────────────────────────────────────────────────────
CREATE TYPE "TicketPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');
CREATE TYPE "TicketType" AS ENUM ('COMPLAINT', 'SUPPORT_REQUEST', 'REFUND_REQUEST', 'SERVICE_ISSUE', 'FEEDBACK');
CREATE TYPE "TicketSenderType" AS ENUM ('USER', 'AGENT', 'SYSTEM');
CREATE TYPE "TicketMessageKind" AS ENUM ('REPLY', 'INTERNAL_NOTE', 'SYSTEM_EVENT');
CREATE TYPE "TicketEventType" AS ENUM ('CREATED', 'STATUS_CHANGED', 'ASSIGNED', 'REASSIGNED', 'UNASSIGNED', 'PRIORITY_CHANGED', 'CATEGORY_CHANGED', 'ESCALATED', 'REPLIED', 'NOTE_ADDED', 'ATTACHMENT_ADDED', 'REOPENED', 'RESOLVED', 'CLOSED', 'SLA_BREACHED', 'RATED');
CREATE TYPE "TicketAssignStrategy" AS ENUM ('ROUND_ROBIN', 'LEAST_LOADED', 'SPECIFIC_AGENT', 'UNASSIGNED');
CREATE TYPE "TicketEscalationTrigger" AS ENUM ('NO_RESPONSE', 'NO_RESOLUTION', 'SLA_BREACH');
CREATE TYPE "TicketEscalationTarget" AS ENUM ('TEAM_LEAD', 'MANAGER', 'ADMIN');
CREATE TYPE "TicketEscalationAction" AS ENUM ('NOTIFY', 'ESCALATE');
CREATE TYPE "TicketNotificationEvent" AS ENUM ('TICKET_CREATED', 'TICKET_ASSIGNED', 'STATUS_CHANGED', 'NEW_REPLY', 'ATTACHMENT_ADDED', 'SLA_BREACH', 'TICKET_ESCALATED', 'TICKET_RESOLVED', 'TICKET_CLOSED');
CREATE TYPE "SupportSeniority" AS ENUM ('JUNIOR', 'AGENT', 'SENIOR', 'TEAM_LEAD', 'MANAGER');

-- ── Configurable taxonomy ───────────────────────────────────────────────────
CREATE TABLE "ticket_categories" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "icon" TEXT,
    "color" TEXT,
    "defaultPriority" "TicketPriority" NOT NULL DEFAULT 'MEDIUM',
    "legacyCategory" "TicketCategory" NOT NULL DEFAULT 'OTHER',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_categories_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ticket_categories_name_key" ON "ticket_categories"("name");
CREATE INDEX "ticket_categories_isActive_sortOrder_idx" ON "ticket_categories"("isActive", "sortOrder");

CREATE TABLE "ticket_sub_categories" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slaHours" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_sub_categories_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ticket_sub_categories_categoryId_name_key" ON "ticket_sub_categories"("categoryId", "name");
CREATE INDEX "ticket_sub_categories_categoryId_sortOrder_idx" ON "ticket_sub_categories"("categoryId", "sortOrder");
ALTER TABLE "ticket_sub_categories" ADD CONSTRAINT "ticket_sub_categories_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ticket_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Ticket columns ──────────────────────────────────────────────────────────
ALTER TABLE "support_tickets"
    ADD COLUMN "ticketNumber" TEXT,
    ADD COLUMN "type" "TicketType" NOT NULL DEFAULT 'COMPLAINT',
    ADD COLUMN "priority" "TicketPriority" NOT NULL DEFAULT 'MEDIUM',
    ADD COLUMN "categoryId" TEXT,
    ADD COLUMN "subCategoryId" TEXT,
    ADD COLUMN "bookingType" TEXT,
    ADD COLUMN "serviceType" TEXT,
    ADD COLUMN "locationText" TEXT,
    ADD COLUMN "assignedToUserId" TEXT,
    ADD COLUMN "assignedAt" TIMESTAMP(3),
    ADD COLUMN "assignedByUserId" TEXT,
    ADD COLUMN "createdByUserId" TEXT,
    ADD COLUMN "firstResponseAt" TIMESTAMP(3),
    ADD COLUMN "slaDueAt" TIMESTAMP(3),
    ADD COLUMN "slaBreached" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "escalationLevel" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "escalatedAt" TIMESTAMP(3),
    ADD COLUMN "resolvedAt" TIMESTAMP(3),
    ADD COLUMN "resolvedByUserId" TEXT,
    ADD COLUMN "closedAt" TIMESTAMP(3),
    ADD COLUMN "reopenCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "lastMessageAt" TIMESTAMP(3),
    ADD COLUMN "lastMessagePreview" TEXT,
    ADD COLUMN "unreadForUser" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "unreadForAgent" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "rating" INTEGER,
    ADD COLUMN "ratingComment" TEXT;

-- Backfill a reference number for every pre-existing ticket, oldest first, so
-- the sequence reads chronologically rather than by uuid.
WITH numbered AS (
    SELECT "id", ROW_NUMBER() OVER (ORDER BY "createdAt") AS rn,
           TO_CHAR("createdAt", 'YYYY') AS yr
    FROM "support_tickets"
)
UPDATE "support_tickets" t
SET "ticketNumber" = 'TKT-' || n.yr || '-' || LPAD(n.rn::TEXT, 6, '0')
FROM numbered n
WHERE t."id" = n."id";

ALTER TABLE "support_tickets" ALTER COLUMN "ticketNumber" SET NOT NULL;
CREATE UNIQUE INDEX "support_tickets_ticketNumber_key" ON "support_tickets"("ticketNumber");
CREATE INDEX "support_tickets_assignedToUserId_status_idx" ON "support_tickets"("assignedToUserId", "status");
CREATE INDEX "support_tickets_priority_status_idx" ON "support_tickets"("priority", "status");
CREATE INDEX "support_tickets_categoryId_idx" ON "support_tickets"("categoryId");
CREATE INDEX "support_tickets_slaDueAt_slaBreached_idx" ON "support_tickets"("slaDueAt", "slaBreached");

ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ticket_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_subCategoryId_fkey" FOREIGN KEY ("subCategoryId") REFERENCES "ticket_sub_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_assignedToUserId_fkey" FOREIGN KEY ("assignedToUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Conversation, audit trail, attachments ──────────────────────────────────
CREATE TABLE "ticket_messages" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "senderUserId" TEXT,
    "senderType" "TicketSenderType" NOT NULL,
    "kind" "TicketMessageKind" NOT NULL DEFAULT 'REPLY',
    "body" TEXT NOT NULL,
    "attachmentUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "label" TEXT,
    "readAt" TIMESTAMP(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_messages_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ticket_messages_ticketId_createdAt_idx" ON "ticket_messages"("ticketId", "createdAt");
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "ticket_events" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "type" "TicketEventType" NOT NULL,
    "actorUserId" TEXT,
    "fromValue" TEXT,
    "toValue" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ticket_events_ticketId_createdAt_idx" ON "ticket_events"("ticketId", "createdAt");
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "ticket_attachments" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_attachments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ticket_attachments_ticketId_createdAt_idx" ON "ticket_attachments"("ticketId", "createdAt");
ALTER TABLE "ticket_attachments" ADD CONSTRAINT "ticket_attachments_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ticket_attachments" ADD CONSTRAINT "ticket_attachments_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Fold every legacy one-shot admin reply into the new thread so no existing
-- ticket loses its answer when the app switches to reading `messages`.
INSERT INTO "ticket_messages" ("id", "ticketId", "senderUserId", "senderType", "kind", "body", "label", "createdAt", "updatedAt")
SELECT gen_random_uuid()::TEXT, "id", NULL, 'AGENT', 'REPLY', "adminResponse", 'Resolution Update',
       COALESCE("respondedAt", "updatedAt"), COALESCE("respondedAt", "updatedAt")
FROM "support_tickets"
WHERE "adminResponse" IS NOT NULL AND "adminResponse" <> '';

UPDATE "support_tickets"
SET "lastMessageAt" = COALESCE("respondedAt", "createdAt"),
    "lastMessagePreview" = LEFT(COALESCE(NULLIF("adminResponse", ''), "description"), 140),
    "firstResponseAt" = "respondedAt";

-- ── Policy / rules / settings ───────────────────────────────────────────────
CREATE TABLE "ticket_sla_policies" (
    "id" TEXT NOT NULL,
    "priority" "TicketPriority" NOT NULL,
    "resolutionHours" INTEGER NOT NULL,
    "firstResponseMinutes" INTEGER NOT NULL DEFAULT 60,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_sla_policies_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ticket_sla_policies_priority_key" ON "ticket_sla_policies"("priority");

CREATE TABLE "ticket_auto_assign_rules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "priority" "TicketPriority",
    "categoryId" TEXT,
    "ticketType" "TicketType",
    "strategy" "TicketAssignStrategy" NOT NULL DEFAULT 'LEAST_LOADED',
    "targetUserId" TEXT,
    "minSeniority" "SupportSeniority",
    "workingHoursStart" TEXT NOT NULL DEFAULT '00:00',
    "workingHoursEnd" TEXT NOT NULL DEFAULT '23:59',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_auto_assign_rules_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ticket_auto_assign_rules_isActive_sortOrder_idx" ON "ticket_auto_assign_rules"("isActive", "sortOrder");
ALTER TABLE "ticket_auto_assign_rules" ADD CONSTRAINT "ticket_auto_assign_rules_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ticket_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ticket_escalation_rules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "trigger" "TicketEscalationTrigger" NOT NULL,
    "thresholdHours" INTEGER NOT NULL,
    "escalateTo" "TicketEscalationTarget" NOT NULL,
    "action" "TicketEscalationAction" NOT NULL DEFAULT 'NOTIFY',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_escalation_rules_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ticket_escalation_rules_isActive_sortOrder_idx" ON "ticket_escalation_rules"("isActive", "sortOrder");

CREATE TABLE "ticket_notification_settings" (
    "id" TEXT NOT NULL,
    "event" "TicketNotificationEvent" NOT NULL,
    "notifyUser" BOOLEAN NOT NULL DEFAULT true,
    "notifyAgent" BOOLEAN NOT NULL DEFAULT true,
    "notifyTeamLead" BOOLEAN NOT NULL DEFAULT true,
    "notifyAdmin" BOOLEAN NOT NULL DEFAULT true,
    "channels" TEXT[] DEFAULT ARRAY['PUSH', 'IN_APP']::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_notification_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ticket_notification_settings_event_key" ON "ticket_notification_settings"("event");

CREATE TABLE "ticket_desk_settings" (
    "id" TEXT NOT NULL DEFAULT '1',
    "slaAlertLeadHours" INTEGER NOT NULL DEFAULT 2,
    "alertAgent" BOOLEAN NOT NULL DEFAULT true,
    "alertTeamLead" BOOLEAN NOT NULL DEFAULT true,
    "alertAdmin" BOOLEAN NOT NULL DEFAULT true,
    "autoAssignEnabled" BOOLEAN NOT NULL DEFAULT true,
    "autoCloseAfterDays" INTEGER NOT NULL DEFAULT 7,
    "askForRating" BOOLEAN NOT NULL DEFAULT true,
    "reopenWindowDays" INTEGER NOT NULL DEFAULT 14,
    "supportPhone" TEXT,
    "supportEmail" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_desk_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "support_agent_profiles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "seniority" "SupportSeniority" NOT NULL DEFAULT 'AGENT',
    "shiftStart" TEXT NOT NULL DEFAULT '09:00',
    "shiftEnd" TEXT NOT NULL DEFAULT '18:00',
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "acceptingNew" BOOLEAN NOT NULL DEFAULT true,
    "maxOpenTickets" INTEGER NOT NULL DEFAULT 25,
    "categoryIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "support_agent_profiles_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "support_agent_profiles_userId_key" ON "support_agent_profiles"("userId");
CREATE INDEX "support_agent_profiles_isOnline_acceptingNew_idx" ON "support_agent_profiles"("isOnline", "acceptingNew");
ALTER TABLE "support_agent_profiles" ADD CONSTRAINT "support_agent_profiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ticket_canned_responses" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "categoryId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "useCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_canned_responses_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ticket_canned_responses_isActive_idx" ON "ticket_canned_responses"("isActive");
ALTER TABLE "ticket_canned_responses" ADD CONSTRAINT "ticket_canned_responses_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ticket_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

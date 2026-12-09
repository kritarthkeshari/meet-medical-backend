-- Admin notifications: what the back office is told about, each admin's read
-- state, how every event is routed, which channels are on, and a log of every
-- delivery attempt. Additive only.

DO $$ BEGIN CREATE TYPE "AdminNotificationCategory" AS ENUM ('BOOKING','PATIENT','PROVIDER','PAYMENT','WALLET','COMPLAINT','SERVICE','LOCATION','SYSTEM');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AdminNotificationPriority" AS ENUM ('CRITICAL','HIGH','MEDIUM','NORMAL','LOW');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "NotificationChannel" AS ENUM ('IN_APP','EMAIL','WHATSAPP','SMS');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('SENT','DELIVERED','READ','FAILED','SKIPPED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "admin_notifications" (
    "id"         TEXT NOT NULL,
    "eventKey"   TEXT NOT NULL,
    "category"   "AdminNotificationCategory" NOT NULL,
    "priority"   "AdminNotificationPriority" NOT NULL,
    "title"      TEXT NOT NULL,
    "message"    TEXT NOT NULL,
    "entityType" TEXT,
    "entityId"   TEXT,
    "reference"  TEXT,
    "data"       JSONB NOT NULL DEFAULT '{}',
    "dedupeKey"  TEXT,
    "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "admin_notifications_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "admin_notifications_dedupeKey_key" ON "admin_notifications" ("dedupeKey");
CREATE INDEX IF NOT EXISTS "admin_notifications_createdAt_idx" ON "admin_notifications" ("createdAt");
CREATE INDEX IF NOT EXISTS "admin_notifications_category_createdAt_idx" ON "admin_notifications" ("category", "createdAt");
CREATE INDEX IF NOT EXISTS "admin_notifications_priority_idx" ON "admin_notifications" ("priority");
CREATE INDEX IF NOT EXISTS "admin_notifications_entityType_entityId_idx" ON "admin_notifications" ("entityType", "entityId");

CREATE TABLE IF NOT EXISTS "admin_notification_states" (
    "notificationId" TEXT NOT NULL,
    "userId"         TEXT NOT NULL,
    "readAt"         TIMESTAMP(3),
    "important"      BOOLEAN NOT NULL DEFAULT false,
    "updatedAt"      TIMESTAMP(3) NOT NULL,
    CONSTRAINT "admin_notification_states_pkey" PRIMARY KEY ("notificationId", "userId")
);
CREATE INDEX IF NOT EXISTS "admin_notification_states_userId_readAt_idx" ON "admin_notification_states" ("userId", "readAt");
DO $$ BEGIN
  ALTER TABLE "admin_notification_states" ADD CONSTRAINT "admin_notification_states_notificationId_fkey"
    FOREIGN KEY ("notificationId") REFERENCES "admin_notifications" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "notification_event_settings" (
    "eventKey"    TEXT NOT NULL,
    "enabled"     BOOLEAN NOT NULL DEFAULT true,
    "priority"    "AdminNotificationPriority" NOT NULL,
    "channels"    "NotificationChannel"[],
    "notifyRoles" TEXT[],
    "updatedAt"   TIMESTAMP(3) NOT NULL,
    CONSTRAINT "notification_event_settings_pkey" PRIMARY KEY ("eventKey")
);

CREATE TABLE IF NOT EXISTS "notification_channel_settings" (
    "channel"   "NotificationChannel" NOT NULL,
    "enabled"   BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "notification_channel_settings_pkey" PRIMARY KEY ("channel")
);

CREATE TABLE IF NOT EXISTS "notification_deliveries" (
    "id"             TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "channel"        "NotificationChannel" NOT NULL,
    "recipient"      TEXT NOT NULL,
    "status"         "NotificationDeliveryStatus" NOT NULL,
    "detail"         TEXT,
    "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "notification_deliveries_createdAt_idx" ON "notification_deliveries" ("createdAt");
CREATE INDEX IF NOT EXISTS "notification_deliveries_channel_status_idx" ON "notification_deliveries" ("channel", "status");
DO $$ BEGIN
  ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notificationId_fkey"
    FOREIGN KEY ("notificationId") REFERENCES "admin_notifications" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE "admin_notifications" ADD COLUMN IF NOT EXISTS "audience" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE INDEX IF NOT EXISTS "admin_notifications_audience_idx" ON "admin_notifications" USING GIN ("audience");

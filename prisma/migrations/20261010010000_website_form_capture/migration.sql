CREATE TYPE "WebsiteSubmissionKind" AS ENUM ('CLINICIAN', 'CORPORATE', 'PARTNER', 'CALLBACK', 'MEMBERSHIP');
CREATE TYPE "WebsiteSubmissionStatus" AS ENUM ('NEW', 'IN_REVIEW', 'CONTACTED', 'CLOSED', 'SPAM');
CREATE TABLE "website_submissions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "requestId" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "kind" "WebsiteSubmissionKind" NOT NULL,
  "status" "WebsiteSubmissionStatus" NOT NULL DEFAULT 'NEW',
  "name" TEXT, "email" TEXT, "phone" TEXT, "organization" TEXT,
  "data" JSONB NOT NULL, "sourcePage" TEXT NOT NULL, "source" TEXT NOT NULL,
  "adminNotes" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "website_submissions_requestId_key" ON "website_submissions"("requestId");
CREATE INDEX "website_submissions_kind_status_createdAt_idx" ON "website_submissions"("kind", "status", "createdAt");
CREATE INDEX "website_submissions_createdAt_idx" ON "website_submissions"("createdAt");
CREATE TABLE "newsletter_subscribers" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "consentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "unsubscribeToken" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "newsletter_subscribers_email_key" ON "newsletter_subscribers"("email");
CREATE UNIQUE INDEX "newsletter_subscribers_unsubscribeToken_key" ON "newsletter_subscribers"("unsubscribeToken");
CREATE INDEX "newsletter_subscribers_active_createdAt_idx" ON "newsletter_subscribers"("active", "createdAt");
CREATE TABLE "newsletter_signup_sources" (
  "id" TEXT NOT NULL PRIMARY KEY, "subscriberId" TEXT NOT NULL,
  "source" TEXT NOT NULL, "sourcePage" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "newsletter_signup_sources_subscriberId_fkey" FOREIGN KEY ("subscriberId") REFERENCES "newsletter_subscribers"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "newsletter_signup_sources_subscriberId_source_sourcePage_key" ON "newsletter_signup_sources"("subscriberId", "source", "sourcePage");

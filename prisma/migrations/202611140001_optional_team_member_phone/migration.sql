-- Email/password admin-panel accounts may omit mobile numbers. Other account
-- types still require a phone; email-only accounts must have an email address.
ALTER TABLE "users" ALTER COLUMN "phone" DROP NOT NULL;
ALTER TABLE "users" ADD CONSTRAINT "users_phone_or_admin_email_required"
  CHECK ("phone" IS NOT NULL OR ("role" IN ('TEAM_MEMBER', 'ADMIN') AND "email" IS NOT NULL AND length(trim("email")) > 0));

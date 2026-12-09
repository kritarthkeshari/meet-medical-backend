-- Roles without an explicit portal assignment cannot sign in. Super admins
-- remain available to assign domains; existing team tokens must sign in again.
ALTER TABLE "access_roles" ADD COLUMN "loginDomains" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE TABLE "admin_portals" (
  "hostname" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admin_portals_pkey" PRIMARY KEY ("hostname")
);

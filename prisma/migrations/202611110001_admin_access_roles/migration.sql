-- Admin-panel role-based access control. Additive only: a new enum value, a
-- new table and a nullable column. No existing row is read or changed.
-- The predefined roles are created by the API on start-up (ensureSystemRoles).
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'TEAM_MEMBER';

CREATE TABLE "access_roles" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "systemKey" TEXT,
    "permissions" JSONB NOT NULL DEFAULT '{}',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "access_roles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "access_roles_name_key" ON "access_roles"("name");
CREATE UNIQUE INDEX "access_roles_systemKey_key" ON "access_roles"("systemKey");

ALTER TABLE "users" ADD COLUMN "accessRoleId" TEXT;
CREATE INDEX "users_accessRoleId_idx" ON "users"("accessRoleId");
ALTER TABLE "users" ADD CONSTRAINT "users_accessRoleId_fkey"
    FOREIGN KEY ("accessRoleId") REFERENCES "access_roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

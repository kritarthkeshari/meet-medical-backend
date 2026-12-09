CREATE TABLE "provider_registration_drafts" (
 "userId" TEXT PRIMARY KEY, "role" TEXT NOT NULL, "step" INTEGER NOT NULL DEFAULT 0 CHECK ("step" BETWEEN 0 AND 2),
 "payload" JSONB NOT NULL, "version" INTEGER NOT NULL DEFAULT 1,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
 CONSTRAINT "provider_registration_drafts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

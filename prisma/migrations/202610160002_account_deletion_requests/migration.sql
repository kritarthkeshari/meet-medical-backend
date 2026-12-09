CREATE TYPE "AccountDeletionStatus" AS ENUM ('PENDING','IN_REVIEW','COMPLETED','REJECTED','CANCELLED');
CREATE TABLE "account_deletion_requests" (
 "id" TEXT PRIMARY KEY, "userId" TEXT, "accountRole" "Role" NOT NULL,
 "status" "AccountDeletionStatus" NOT NULL DEFAULT 'PENDING', "reason" TEXT, "outcome" TEXT, "retainedData" TEXT,
 "version" INTEGER NOT NULL DEFAULT 1, "adminNotifiedAt" TIMESTAMP(3),
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
 CONSTRAINT "account_deletion_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "account_deletion_requests_status_createdAt_id_idx" ON "account_deletion_requests"("status","createdAt","id");
CREATE INDEX "account_deletion_requests_userId_createdAt_idx" ON "account_deletion_requests"("userId","createdAt");
CREATE UNIQUE INDEX "account_deletion_one_active_per_user" ON "account_deletion_requests"("userId") WHERE "status" IN ('PENDING','IN_REVIEW');
CREATE TABLE "account_deletion_events" (
 "id" TEXT PRIMARY KEY, "requestId" TEXT NOT NULL, "status" "AccountDeletionStatus" NOT NULL,
 "actorId" TEXT, "note" TEXT, "notifiedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "account_deletion_events_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "account_deletion_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "account_deletion_events_requestId_createdAt_idx" ON "account_deletion_events"("requestId","createdAt");

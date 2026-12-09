CREATE TABLE "public"."saved_services" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "referenceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "saved_services_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "saved_services_userId_kind_referenceId_key"
    ON "public"."saved_services"("userId", "kind", "referenceId");
CREATE INDEX "saved_services_userId_createdAt_idx"
    ON "public"."saved_services"("userId", "createdAt");
ALTER TABLE "public"."saved_services" ADD CONSTRAINT "saved_services_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "auth_otp_challenges" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "codeHash" TEXT NOT NULL,
    "signupData" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "resendAfter" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "auth_otp_challenges_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "auth_otp_challenges_phone_purpose_key" ON "auth_otp_challenges"("phone", "purpose");
CREATE INDEX "auth_otp_challenges_expiresAt_idx" ON "auth_otp_challenges"("expiresAt");

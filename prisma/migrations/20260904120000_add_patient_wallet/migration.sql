-- CreateEnum
CREATE TYPE "PatientWalletBucket" AS ENUM ('REWARD', 'REFUND');

-- CreateEnum
CREATE TYPE "PatientWalletTxnType" AS ENUM ('REFERRAL_REWARD', 'PROMO_REWARD', 'REFUND', 'TOPUP', 'BOOKING_DEBIT', 'WITHDRAWAL', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "PatientWalletTxnStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED', 'REVERSED');

-- CreateTable
CREATE TABLE "patient_wallets" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rewardBalance" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "refundBalance" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "pendingBalance" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "lifetimeEarned" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "lifetimeSpent" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "patient_wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "patient_wallet_transactions" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "type" "PatientWalletTxnType" NOT NULL,
    "bucket" "PatientWalletBucket" NOT NULL DEFAULT 'REWARD',
    "status" "PatientWalletTxnStatus" NOT NULL DEFAULT 'COMPLETED',
    "isCredit" BOOLEAN NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "serviceType" TEXT,
    "bookingId" TEXT,
    "reference" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_wallet_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "patient_wallets_userId_key" ON "patient_wallets"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "patient_wallet_transactions_reference_key" ON "patient_wallet_transactions"("reference");

-- CreateIndex
CREATE INDEX "patient_wallet_transactions_walletId_createdAt_idx" ON "patient_wallet_transactions"("walletId", "createdAt");

-- CreateIndex
CREATE INDEX "patient_wallet_transactions_walletId_type_idx" ON "patient_wallet_transactions"("walletId", "type");

-- AddForeignKey
ALTER TABLE "patient_wallets" ADD CONSTRAINT "patient_wallets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "patient_wallet_transactions" ADD CONSTRAINT "patient_wallet_transactions_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "patient_wallets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterEnum
-- Money the patient added themselves: spendable and withdrawable, but kept
-- apart from refund balance so the two liabilities stay separable.
ALTER TYPE "PatientWalletBucket" ADD VALUE IF NOT EXISTS 'CASH';

-- AlterTable
ALTER TABLE "patient_wallets" ADD COLUMN IF NOT EXISTS "cashBalance" DECIMAL(10,2) NOT NULL DEFAULT 0.00;

-- AlterTable
ALTER TABLE "patient_wallet_transactions" ADD COLUMN IF NOT EXISTS "gatewayOrderId" TEXT;
ALTER TABLE "patient_wallet_transactions" ADD COLUMN IF NOT EXISTS "gatewayPaymentId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "patient_wallet_transactions_gatewayOrderId_key" ON "patient_wallet_transactions"("gatewayOrderId");

-- AlterEnum
-- Bookings paid entirely from the patient's Docnity wallet record this method.
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'WALLET';

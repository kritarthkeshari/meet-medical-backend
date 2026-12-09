import prisma from '../../src/utils/prisma';
import { WalletService } from '../../src/modules/wallet/wallet.service';
(async () => {
  const t = await prisma.walletTransaction.findFirst({ where: { reference: { startsWith: 'TX-EARN-DOCTOR_BOOKING-1ab8a0f0' } }, select: { staffProfileId: true } });
  const s = await prisma.staffProfile.findUnique({ where: { id: t!.staffProfileId! }, select: { userId: true, walletBalance: true } });
  const r = await WalletService.getCollections(s!.userId, { limit: 50 });
  for (const c of r.collections) console.log(`${c.bookingReference} ${c.method} booking=₹${c.baseAmount} collected=₹${c.collectedAmount} wallet=${c.walletEffect?.amount}`);
  console.log('balance', s!.walletBalance);
  await prisma.$disconnect();
})();

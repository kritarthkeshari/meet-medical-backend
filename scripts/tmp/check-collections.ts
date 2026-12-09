import prisma from '../../src/utils/prisma';
import { WalletService } from '../../src/modules/wallet/wallet.service';
(async () => {
  const s = await prisma.staffProfile.findFirst({ where: { id: { startsWith: 'aa25cf89' } }, select: { userId: true, walletBalance: true } });
  const r = await WalletService.getCollections(s!.userId, { limit: 50 });
  let net = 0;
  for (const c of r.collections) {
    const eff = c.walletEffect ? (c.walletEffect.direction === 'credit' ? 1 : -1) * c.walletEffect.amount : 0;
    net += eff - c.extrasDeducted;
    console.log(`${c.bookingReference} ${c.service} ${c.method} base=${c.baseAmount} extra=${c.extraAmount} wallet=${eff} extrasDeducted=${c.extrasDeducted}`);
  }
  const w = await WalletService.getTransactions(s!.userId, { kind: 'wallet', limit: 50 });
  console.log(`bookings=${r.total} bookings net=${net} | wallet-tab entries=${w.total} | balance=${s!.walletBalance}`);
  await prisma.$disconnect();
})();

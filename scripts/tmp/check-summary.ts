import prisma from '../../src/utils/prisma';
import { WalletService } from '../../src/modules/wallet/wallet.service';
(async () => {
  const s = await prisma.staffProfile.findFirst({ where: { id: { startsWith: 'aa25cf89' } }, select: { userId: true } });
  const r: any = await WalletService.getSummary(s!.userId);
  console.log(`balance=${r.balance} weekly=${JSON.stringify(r.weeklyGraph)} weekSum=${r.weeklyGraph.reduce((a: number, b: number) => a + b, 0)}`);
  await prisma.$disconnect();
})();

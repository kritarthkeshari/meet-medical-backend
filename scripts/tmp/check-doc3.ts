import prisma from '../../src/utils/prisma';
(async () => {
  const t = await prisma.walletTransaction.findFirst({ where: { reference: { startsWith: 'TX-EARN-DOCTOR_BOOKING-1ab8a0f0' } }, select: { staffProfileId: true } });
  const rows = await prisma.walletTransaction.findMany({ where: { staffProfileId: t!.staffProfileId!, NOT: { reference: { startsWith: 'TX-EARN-' } } }, select: { type: true, status: true, amount: true, note: true, createdAt: true } });
  for (const r of rows) console.log(r.createdAt.toISOString().slice(0, 10), r.type, r.status, r.amount, r.note ?? '');
  await prisma.$disconnect();
})();

import prisma from '../../src/utils/prisma';
(async () => {
  const staff = await prisma.staffProfile.findMany({ where: { id: { startsWith: 'aa25cf89' } }, select: { id: true, walletBalance: true, user: { select: { name: true } } } });
  for (const s of staff) {
    const tx = await prisma.walletTransaction.findMany({ where: { staffProfileId: s.id }, orderBy: { createdAt: 'asc' } });
    let sum = 0;
    for (const t of tx) {
      const sign = ['WITHDRAWAL', 'DEDUCTION'].includes(t.type) ? -1 : 1;
      if (!(t.type === 'WITHDRAWAL' && t.status === 'FAILED')) sum += sign * Number(t.amount);
      console.log(`${t.createdAt.toISOString()} ${t.type} ${t.status} ${t.amount} ${t.reference} b=${t.bookingId?.slice(0,8) ?? t.doctorBookingId?.slice(0,8) ?? t.nursingRequestId?.slice(0,8) ?? '-'}`);
    }
    console.log(`${s.user?.name} stored balance=${s.walletBalance} ledger sum=${sum}`);
  }
  await prisma.$disconnect();
})();

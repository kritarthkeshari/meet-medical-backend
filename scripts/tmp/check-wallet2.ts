import prisma from '../../src/utils/prisma';
(async () => {
  const sb = await prisma.serviceBooking.findMany({
    where: { serviceType: { in: ['PHYSIOTHERAPY', 'CARETAKER', 'NURSE_VISIT', 'INJECTION'] as any }, staffId: { not: null } },
    orderBy: { updatedAt: 'desc' }, take: 10,
    select: { id: true, serviceType: true, status: true, amount: true, paymentMethod: true, paymentStatus: true, completedAt: true, updatedAt: true, staffId: true },
  });
  const ids = sb.map(b => b.id);
  const tx = await prisma.walletTransaction.findMany({ where: { bookingId: { in: ids } }, select: { bookingId: true, type: true, amount: true, reference: true } });
  const col = await prisma.providerCollection.findMany({ where: { bookingId: { in: ids } }, select: { bookingId: true, method: true, status: true, baseDue: true, extraAmount: true, settledAt: true } });
  for (const b of sb) {
    const t = tx.filter(x => x.bookingId === b.id).map(x => `${x.type} ${x.amount} ${x.reference.slice(0, 26)}`);
    const c = col.find(x => x.bookingId === b.id);
    console.log(`${b.id.slice(0,8)} ${b.serviceType} ${b.status} amt=${b.amount} pay=${b.paymentMethod}/${b.paymentStatus} completed=${b.completedAt?.toISOString() ?? '-'} upd=${b.updatedAt.toISOString()} staff=${b.staffId?.slice(0,8)} coll=${c ? `${c.method}/${c.status} base=${c.baseDue} extra=${c.extraAmount}` : '-'} wallet=[${t.join('; ')}]`);
  }
  await prisma.$disconnect();
})();

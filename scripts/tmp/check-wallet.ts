import prisma from '../../src/utils/prisma';
(async () => {
  const sb = await prisma.serviceBooking.findMany({
    where: { status: 'COMPLETED', staffId: { not: null } },
    orderBy: { completedAt: 'desc' }, take: 8,
    select: { id: true, serviceType: true, amount: true, paymentMethod: true, completedAt: true, staffId: true },
  });
  const nr = await prisma.nursingRequest.findMany({
    where: { status: 'COMPLETED', nurseId: { not: null } },
    orderBy: { updatedAt: 'desc' }, take: 5,
    select: { id: true, estimatedPrice: true, paymentMethod: true, updatedAt: true, nurseId: true },
  });
  const ids = [...sb.map(b => b.id), ...nr.map(n => n.id)];
  const tx = await prisma.walletTransaction.findMany({
    where: { OR: [{ bookingId: { in: ids } }, { nursingRequestId: { in: ids } }, { doctorBookingId: { in: ids } }] },
    select: { bookingId: true, nursingRequestId: true, doctorBookingId: true, type: true, amount: true, reference: true, createdAt: true },
  });
  const col = await prisma.providerCollection.findMany({ where: { bookingId: { in: ids } }, select: { bookingId: true, method: true, status: true, baseDue: true, extraAmount: true } });
  for (const b of sb) {
    const t = tx.filter(x => x.bookingId === b.id || x.doctorBookingId === b.id).map(x => `${x.type} ${x.amount} ${x.reference.slice(0, 22)}`);
    const c = col.find(x => x.bookingId === b.id);
    console.log(`SB ${b.id.slice(0,8)} ${b.serviceType} amt=${b.amount} pay=${b.paymentMethod} done=${b.completedAt?.toISOString()} coll=${c ? c.method + '/' + c.status : '-'} wallet=[${t.join('; ')}]`);
  }
  for (const n of nr) {
    const t = tx.filter(x => x.nursingRequestId === n.id).map(x => `${x.type} ${x.amount}`);
    console.log(`NR ${n.id.slice(0,8)} price=${n.estimatedPrice} pay=${n.paymentMethod} at=${n.updatedAt.toISOString()} wallet=[${t.join('; ')}]`);
  }
  await prisma.$disconnect();
})();

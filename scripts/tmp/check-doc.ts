import prisma from '../../src/utils/prisma';
(async () => {
  const tx = await prisma.walletTransaction.findMany({ where: { reference: { startsWith: 'TX-EARN-DOCTOR_BOOKING' } }, orderBy: { createdAt: 'desc' }, take: 3, select: { doctorBookingId: true, bookingId: true, amount: true } });
  for (const t of tx) {
    const id = t.doctorBookingId ?? t.bookingId!;
    const sb = await prisma.serviceBooking.findUnique({ where: { id }, select: { amount: true, paymentMethod: true, paymentStatus: true, walletAmount: true } as any });
    const col = await prisma.providerCollection.findUnique({ where: { bookingId: id }, select: { method: true, baseDue: true, extraAmount: true, amount: true } });
    console.log(id.slice(0, 8), 'earn', t.amount, 'sb', JSON.stringify(sb), 'col', JSON.stringify(col));
  }
  await prisma.$disconnect();
})();

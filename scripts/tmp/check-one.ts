import prisma from '../../src/utils/prisma';
(async () => {
  const b = await prisma.serviceBooking.findFirst({ where: { id: { startsWith: 'a9a80ac6' } }, select: { id: true, serviceType: true, status: true, amount: true, walletAmount: true, paymentMethod: true, paymentStatus: true, isPaid: true, completedAt: true, bookingNumber: true } as any });
  console.log(b);
  console.log(await prisma.providerCollection.findMany({ where: { bookingId: (b as any).id } }));
  await prisma.$disconnect();
})();

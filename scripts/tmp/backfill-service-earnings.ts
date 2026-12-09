/**
 * Credits completed service bookings (physio, caretaker, nurse service visits)
 * that were closed before the partner close path credited the wallet.
 * DRY RUN unless run with --apply. creditEarning is idempotent per booking.
 */
import prisma from '../../src/utils/prisma';
import { PlatformFees } from '../../src/modules/system/platform-fees.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const APPLY = process.argv.includes('--apply');
(async () => {
  const rows = await prisma.serviceBooking.findMany({
    where: { status: 'COMPLETED', staffId: { not: null }, serviceType: { not: 'DOCTOR_VISIT' } },
    select: { id: true, serviceType: true, amount: true, staffId: true, paymentMethod: true, completedAt: true,
      staff: { select: { user: { select: { name: true } } } } },
  });
  let total = 0;
  for (const b of rows) {
    const ref = `TX-EARN-SERVICE_BOOKING-${b.id}`;
    if (await prisma.walletTransaction.findUnique({ where: { reference: ref } })) continue;
    const fees = await PlatformFees.chargedOn(b.id);
    const share = Math.round(Math.max(0, Number(b.amount) - fees) * 0.8 * 100) / 100;
    total += share;
    console.log(`${b.id.slice(0, 8)} ${b.serviceType} ${b.staff?.user?.name ?? b.staffId} amount=${b.amount} fees=${fees} pay=${b.paymentMethod} -> credit ₹${share}`);
    if (APPLY) await WalletService.creditEarning({ ownerType: 'STAFF', ownerId: b.staffId!, amount: share, domain: 'SERVICE_BOOKING', refId: b.id });
  }
  console.log(`${APPLY ? 'CREDITED' : 'DRY RUN — would credit'} total ₹${total.toFixed(2)}`);
  await prisma.$disconnect();
})();

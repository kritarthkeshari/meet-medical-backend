import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { closeSubscription } from './subscriptions.service';
import { coordinateVisit, logEvent, notifyPatient } from './subscriptions.engine';
import { subscriptionRef } from './subscriptions.core';

/**
 * Housekeeping for care subscriptions, run every few minutes from server.ts:
 *  - an active plan past its end date expires (open visits released);
 *  - a checkout nobody paid for in 24 hours is marked abandoned;
 *  - a visit 48 hours past its slot that never started is marked missed and
 *    its unit of quota released;
 *  - renewal reminders go out 7 and 1 day(s) before the end, once each.
 */
let running = false;

export async function runSubscriptionJobs(now = new Date()) {
  if (running) return;
  running = true;
  try {
    const expired = await prisma.patientSubscription.findMany({ where: { status: { in: ['ACTIVE', 'PAUSED'] }, endDate: { lte: now } }, select: { id: true, patientId: true, subscriptionNumber: true } });
    for (const s of expired) {
      await closeSubscription(s.id, { status: 'EXPIRED', actorRole: 'SYSTEM' });
      void notifyPatient(s.patientId, 'Care plan expired', `${subscriptionRef(s.subscriptionNumber)} has ended. Renew to keep care going.`, { type: 'SUBSCRIPTION_EXPIRED', subscriptionId: s.id });
    }

    await prisma.patientSubscription.updateMany({
      where: { status: 'PENDING_PAYMENT', source: { not: 'ADMIN_ASSIGNED' }, createdAt: { lt: new Date(now.getTime() - 24 * 3_600_000) } },
      data: { status: 'ABANDONED' },
    });

    // A confirmed hospital appointment is done once its day has passed.
    const hospitalDone = await prisma.subscriptionVisit.findMany({ where: { type: 'HOSPITAL_APPOINTMENT', status: 'SCHEDULED', scheduledAt: { lt: new Date(now.getTime() - 12 * 3_600_000) } }, select: { id: true } });
    for (const h of hospitalDone) {
      await coordinateVisit(h.id, { stage: 'COMPLETED', note: 'Appointment date has passed.' }, { role: 'SYSTEM', id: 'system' }).catch(() => undefined);
    }

    const stale = await prisma.subscriptionVisit.findMany({ where: { status: { in: ['REQUESTED', 'SCHEDULED'] }, type: { not: 'HOSPITAL_APPOINTMENT' }, scheduledAt: { lt: new Date(now.getTime() - 48 * 3_600_000) } } });
    for (const v of stale) {
      await prisma.$transaction(async (tx) => {
        const moved = await tx.subscriptionVisit.updateMany({ where: { id: v.id, status: { in: ['REQUESTED', 'SCHEDULED'] } }, data: { status: 'MISSED', cancelledBy: 'SYSTEM' } });
        if (!moved.count) return;
        if (v.entitlementId) await tx.subscriptionEntitlement.updateMany({ where: { id: v.entitlementId, reserved: { gt: 0 } }, data: { reserved: { decrement: 1 } } });
        await logEvent(tx, v.subscriptionId, { type: 'VISIT_MISSED', title: `${v.label} marked missed`, description: 'The visit was not started within 48 hours of its slot.', actorRole: 'SYSTEM' });
      });
    }

    for (const days of [7, 1]) {
      const from = new Date(now.getTime() + (days - 1) * 86_400_000);
      const to = new Date(now.getTime() + days * 86_400_000);
      const due = await prisma.patientSubscription.findMany({
        where: { status: 'ACTIVE', endDate: { gt: from, lte: to }, events: { none: { type: `RENEWAL_REMINDER_${days}` } } },
        select: { id: true, patientId: true, autoRenew: true, planSnapshot: true },
      });
      for (const s of due) {
        await logEvent(prisma, s.id, { type: `RENEWAL_REMINDER_${days}`, title: `Renewal reminder sent (${days} day${days === 1 ? '' : 's'} left)`, actorRole: 'SYSTEM' });
        const name = (s.planSnapshot as { name?: string })?.name ?? 'Care plan';
        void notifyPatient(s.patientId, `${name} ends in ${days} day${days === 1 ? '' : 's'}`, 'Renew now so visits and calls carry on without a break.', { type: 'SUBSCRIPTION_RENEWAL', subscriptionId: s.id });
      }
    }
  } catch (error) {
    logger.error(`Subscription jobs failed: ${(error as Error).message}`);
  } finally {
    running = false;
  }
}

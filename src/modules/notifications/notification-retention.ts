import prisma from '../../utils/prisma';
import logger from '../../utils/logger';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;
let activeSweep: Promise<void> | null = null;

/** Only app inbox rows expire. Admin alerts and delivery history are separate records. */
export async function purgeExpiredNotifications(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  const result = await prisma.notification.deleteMany({
    where: { createdAt: { lt: cutoff } },
  });
  return result.count;
}

function runSweep(): void {
  if (activeSweep) return;
  activeSweep = purgeExpiredNotifications()
    .then((count) => {
      if (count > 0) logger.info(`[notifications] Removed ${count} inbox notification(s) older than 7 days.`);
    })
    .catch((error: unknown) => {
      logger.error(`[notifications] Retention sweep failed: ${(error as Error).message}`);
    })
    .finally(() => { activeSweep = null; });
}

/** Sweep at startup and daily so records expire within a day of turning seven days old. */
export function startNotificationRetention(): void {
  if (timer) return;
  runSweep();
  timer = setInterval(runSweep, SWEEP_INTERVAL_MS);
  timer.unref?.();
}

export async function stopNotificationRetention(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await activeSweep;
}

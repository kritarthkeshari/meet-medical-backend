import prisma from './prisma';
import redis, { isRedisReady } from './redis';
import logger from './logger';

/**
 * Periodically flushes high-frequency counters (like bookedCount) from Redis to PostgreSQL.
 * This solves write contention and row-level locking issues under heavy load.
 */
export async function flushCounters() {
  if (!isRedisReady()) {
    return;
  }

  try {
    const keys = await redis.keys('nursing:bookedCount:*');
    
    for (const key of keys) {
      const serviceName = key.replace('nursing:bookedCount:', '');
      
      // Atomically read the current increments and reset to 0
      const countStr = await redis.getset(key, '0');
      
      if (countStr) {
        const incrementValue = parseInt(countStr, 10);
        
        if (incrementValue > 0) {
          await prisma.nursingService.updateMany({
            where: { name: serviceName },
            data: { bookedCount: { increment: incrementValue } },
          });
          logger.info(`Flushed ${incrementValue} bookings for NursingService '${serviceName}' to DB`);
        }
      }
    }
  } catch (error) {
    logger.debug(`Error flushing counters to DB: ${(error as Error).message}`);
  }
}

let counterIntervalHandle: ReturnType<typeof setInterval> | null = null;

export function startCounterWorker() {
  if (counterIntervalHandle) return;
  // Flush every 1 minute in production, 30 seconds in development
  const FLUSH_INTERVAL_MS = process.env.NODE_ENV === 'production' ? 60000 : 30000;
  
  counterIntervalHandle = setInterval(flushCounters, FLUSH_INTERVAL_MS);
  logger.info(`Redis Counter flush worker started (Interval: ${FLUSH_INTERVAL_MS}ms)`);
}

export function stopCounterWorker() {
  if (counterIntervalHandle) {
    clearInterval(counterIntervalHandle);
    counterIntervalHandle = null;
    logger.info('Redis Counter flush worker stopped.');
  }
}

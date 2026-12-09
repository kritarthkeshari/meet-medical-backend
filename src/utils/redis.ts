import Redis from 'ioredis';
import logger from './logger';

const REDIS_URL = (process.env.REDIS_URL || 'redis://127.0.0.1:6379').replace('://localhost', '://127.0.0.1');

export const redis = new Redis(REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
  offlineQueue: false,
  // 1s was too tight for a Redis that is not on loopback: a single slow round
  // trip surfaced as "Command timed out" and failed the caller's whole request.
  connectTimeout: 5000,
  commandTimeout: 5000,
  retryStrategy(times) {
    // Retry indefinitely, increasing delay up to 3 seconds
    return Math.min(times * 500, 3000);
  }
});

let redisErrorLogged = false;

redis.on('ready', () => {
  redisErrorLogged = false;
  logger.info(`Redis connection established successfully (${REDIS_URL.replace(/:[^:@/]*@/, ':****@')}).`);
});

/**
 * True when the client can accept commands right now.
 *
 * Callers on a request path use this to skip Redis entirely while it is down,
 * rather than paying `commandTimeout` on every request before failing.
 */
export const isRedisReady = (): boolean => redis.status === 'ready';

redis.on('error', (err: any) => {
  // Only log once when connection drops to avoid terminal log spamming
  if (!redisErrorLogged) {
    logger.warn(`Redis connection error: ${err.message || err}. Real-time features and cache will be bypassed until reconnected.`);
    redisErrorLogged = true;
  }
});

export default redis;

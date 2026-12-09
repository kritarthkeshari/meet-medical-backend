import crypto from 'crypto';
import { isRedisReady, redis } from './redis';

/**
 * Whether this visitor has already been counted on this page today, so a page
 * view counts once per visitor per day however often they refresh.
 *
 * A visitor is their IP address, which is never stored: only a hash salted with
 * a server secret and the date, so yesterday's hashes cannot be linked to
 * today's. Visitors behind one shared address (an office, a mobile carrier)
 * count as one.
 */

const TTL_SECONDS = 26 * 60 * 60; // the rest of the day, with room for clock drift
const MEMORY_LIMIT = 50_000;

/** Used while Redis is down, so counts stay deduplicated on a single instance. */
const memory = new Map<string, number>();

function salt(): string {
  return process.env.VIEW_HASH_SALT || process.env.JWT_SECRET || 'docnity-page-views';
}

export function visitorKey(scope: string, ip: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  const hash = crypto.createHash('sha256').update(`${salt()}:${day}:${ip}`).digest('hex').slice(0, 32);
  return `pv:${scope}:${day}:${hash}`;
}

function rememberInMemory(key: string, now: number): boolean {
  const expires = memory.get(key);
  if (expires && expires > now) return false;
  if (memory.size >= MEMORY_LIMIT) {
    for (const [k, until] of memory) if (until <= now) memory.delete(k);
    if (memory.size >= MEMORY_LIMIT) memory.clear();
  }
  memory.set(key, now + TTL_SECONDS * 1000);
  return true;
}

/**
 * True the first time this IP views `scope` today, false after that. With no IP
 * there is nothing to deduplicate on, so the view counts.
 */
export async function isFirstViewToday(scope: string, ip: string | undefined): Promise<boolean> {
  if (!ip) return true;
  const key = visitorKey(scope, ip);
  if (isRedisReady()) {
    try {
      return (await redis.set(key, '1', 'EX', TTL_SECONDS, 'NX')) === 'OK';
    } catch {
      // Falls through to the in-memory record.
    }
  }
  return rememberInMemory(key, Date.now());
}

/** For tests. */
export function resetViewMemory(): void {
  memory.clear();
}

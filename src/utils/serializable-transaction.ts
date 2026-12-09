import { Prisma } from '@prisma/client';
import prisma from './prisma';

const MAX_ATTEMPTS = 8;

const isSerializationConflict = (error: unknown) =>
  (error as { code?: string })?.code === 'P2034' ||
  /could not serialize access|write conflict|deadlock/i.test((error as Error)?.message ?? '');

/**
 * Runs a serializable transaction, trying again when the database cancels it.
 *
 * Serializable mode keeps concurrent writers correct by cancelling all but one
 * of those that conflict, and leaves retrying to the caller; without a retry, a
 * patient booking at a busy moment sees an error. A cancelled attempt wrote
 * nothing, so running it again is safe. A retry does use up the serial booking
 * number the cancelled attempt drew, which leaves a gap but never a duplicate.
 */
export async function serializableTransaction<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  options: { timeout?: number; maxWait?: number } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(work, {
        ...options,
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isSerializationConflict(error)) throw error;
      // Back off with jitter, so the same writers do not collide again in step.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 40 * 2 ** attempt));
    }
  }
}

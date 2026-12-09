import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { ForbiddenError } from '../../utils/errors';
import type { DeleteGrant } from './modules';

/**
 * The daily delete cap for team members (AccessRole.dailyDeleteLimit).
 *
 * Store: one row per member per calendar day in admin_delete_usage. A delete
 * request reserves its records *before* it runs, with a single conditional
 * upsert, so two requests racing each other cannot both slip past the cap.
 * If the request then fails (any 4xx/5xx), the reservation is given back.
 *
 * The day is the Asia/Kolkata calendar day: the team works in IST, so the
 * count resets at local midnight rather than at 05:30.
 */
export const QUOTA_TIME_ZONE = 'Asia/Kolkata';

export class DeleteLimitError extends ForbiddenError {
  code = 'DELETE_LIMIT_REACHED';
}

/** Today's date (YYYY-MM-DD) in IST, as a UTC-midnight Date for a DATE column. */
export function quotaDay(now: Date = new Date()): Date {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: QUOTA_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return new Date(`${ymd}T00:00:00.000Z`);
}

export function limitMessage(limit: number, used: number): string {
  const left = Math.max(0, limit - used);
  return left === 0
    ? `You have reached your limit of ${limit} deletion${limit === 1 ? '' : 's'} for today. You can delete again tomorrow (after midnight IST), or ask a super admin.`
    : `This would delete more than you have left today: ${left} of your ${limit} daily deletion${limit === 1 ? '' : 's'} remain. Select fewer, or try again tomorrow.`;
}

/**
 * Reserves `count` deletes for this member today. Throws DeleteLimitError
 * (403, code DELETE_LIMIT_REACHED) if that would go over the role's cap.
 * Returns a function that gives the reservation back. No cap → nothing stored.
 */
export async function reserveDeletes(userId: string, grant: DeleteGrant, count: number, now: Date = new Date()): Promise<() => Promise<void>> {
  const limit = grant.dailyDeleteLimit;
  if (limit == null) return async () => {};
  const day = quotaDay(now);
  const n = Math.max(1, Math.floor(count));
  if (n > limit) {
    throw new DeleteLimitError(`Your role allows ${limit} deletion${limit === 1 ? '' : 's'} a day, so you cannot delete ${n} at once. Select fewer.`);
  }

  // Insert the day's row, or add to it only while it stays within the cap.
  // RETURNING is empty when the WHERE refuses the update.
  const rows = await prisma.$queryRaw<{ count: number }[]>(Prisma.sql`
    INSERT INTO "admin_delete_usage" ("userId", "day", "count", "updatedAt")
    VALUES (${userId}, ${day}::date, ${n}, NOW())
    ON CONFLICT ("userId", "day") DO UPDATE
      SET "count" = "admin_delete_usage"."count" + ${n}, "updatedAt" = NOW()
      WHERE "admin_delete_usage"."count" + ${n} <= ${limit}
    RETURNING "count"`);
  if (!rows.length) {
    const used = await deletesUsedToday(userId, now);
    throw new DeleteLimitError(limitMessage(limit, used));
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await prisma.$executeRaw(Prisma.sql`
      UPDATE "admin_delete_usage" SET "count" = GREATEST(0, "count" - ${n}), "updatedAt" = NOW()
      WHERE "userId" = ${userId} AND "day" = ${day}::date`);
  };
}

export async function deletesUsedToday(userId: string, now: Date = new Date()): Promise<number> {
  const row = await prisma.adminDeleteUsage.findUnique({ where: { userId_day: { userId, day: quotaDay(now) } }, select: { count: true } });
  return row?.count ?? 0;
}

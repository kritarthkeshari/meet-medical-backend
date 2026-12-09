import prisma from './prisma';
import logger from './logger';
import { applyLongStayTiers, readLongStayTiers } from '../modules/nursing/shift-package-pricing';

/**
 * The long-stay discount: a flat amount off the total once a booking runs for
 * at least a set number of days.
 *
 * The thresholds belong to the service, set where the service itself is
 * created, because a 15-day nursing package and a 15-day physiotherapy plan
 * rarely discount alike. Where a booking clears several of a service's
 * thresholds the highest one wins rather than the rules stacking — otherwise a
 * 30-day booking would silently collect the 7-, 15- and 30-day discounts at
 * once.
 */
export interface AppliedDurationDiscount {
  amount: number;
  minDays: number;
  label: string;
}

/** A service's own rules, as the app is shown them. */
export interface DurationDiscountRule {
  minDays: number;
  amount: number;
  label: string;
}

/** The wording shown when an admin left the label blank. */
export function defaultDiscountLabel(minDays: number): string {
  return `${minDays}+ day booking discount`;
}

/**
 * Every active rule for a service, longest stay first — the order they take
 * effect in. Used to show the ladder on the service page and to let the app
 * work out the saving for itself.
 */
export async function listDurationDiscounts(nursingServiceId: string): Promise<DurationDiscountRule[]> {
  try {
    const rules = await prisma.serviceDurationDiscount.findMany({
      where: { nursingServiceId, isActive: true },
      orderBy: [{ minDays: 'desc' }],
    });
    return rules
      .map((rule) => ({
        minDays: rule.minDays,
        amount: Number(rule.amount),
        label: rule.label?.trim() || defaultDiscountLabel(rule.minDays),
      }))
      .filter((rule) => Number.isFinite(rule.amount) && rule.amount > 0);
  } catch (err: any) {
    logger.error(`Duration discount lookup failed: ${err.message}`);
    return [];
  }
}

/**
 * The best of this service's discounts for a booking of [days] days.
 *
 * Returns null when the service has no rules or the booking is too short.
 * Never throws: pricing must not fail because a discount lookup did.
 */
export async function resolveDurationDiscount(
  nursingServiceId: string | null | undefined,
  days: number
): Promise<AppliedDurationDiscount | null> {
  if (!nursingServiceId || !days || days < 1) return null;

  const rules = await listDurationDiscounts(nursingServiceId);
  // Already sorted by threshold, highest first.
  const best = rules.find((rule) => rule.minDays <= days);
  return best ? { amount: best.amount, minDays: best.minDays, label: best.label } : null;
}

/**
 * Applies the discount to a total, never taking it below zero.
 *
 * Returns the discount actually granted alongside the new total, so the caller
 * can show the patient what came off rather than an unexplained smaller number.
 */
/**
 * A package's own long-stay tiers, or null when it has none (and the
 * service-wide rules apply). Never throws.
 */
export async function planLongStayTiers(carePlanId: string | null | undefined) {
  if (!carePlanId) return null;
  try {
    const plan = await prisma.carePlan.findUnique({ where: { id: carePlanId }, select: { longStayDiscounts: true } });
    const tiers = readLongStayTiers(plan?.longStayDiscounts);
    return tiers.length > 0 ? tiers : null;
  } catch (err: any) {
    logger.error(`Package long-stay lookup failed: ${err.message}`);
    return null;
  }
}

export async function applyDurationDiscount(params: {
  nursingServiceId: string | null | undefined;
  days: number;
  total: number;
  /** When the package has long-stay tiers of its own, they replace the service's. */
  carePlanId?: string | null;
}): Promise<{ total: number; discount: AppliedDurationDiscount | null }> {
  const { nursingServiceId, days, total } = params;
  const own = await planLongStayTiers(params.carePlanId);
  if (own) {
    const applied = applyLongStayTiers(own, days, total);
    return {
      total: applied.total,
      discount: applied.discount
        ? { amount: applied.discount.amount, minDays: applied.discount.minDays, label: applied.discount.label }
        : null,
    };
  }
  const rule = await resolveDurationDiscount(nursingServiceId, days);
  if (!rule) return { total, discount: null };

  // A discount larger than the bill must not produce a negative charge.
  const granted = Math.min(rule.amount, total);
  if (granted <= 0) return { total, discount: null };

  return {
    total: Number((total - granted).toFixed(2)),
    discount: { ...rule, amount: granted },
  };
}

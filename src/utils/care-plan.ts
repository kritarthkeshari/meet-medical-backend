/**
 * How a care package is sold.
 *
 * Most home care is sold by the day: a 7-day nursing plan is seven days of
 * care. Physiotherapy is sold by the session: a "10 session" plan is ten visits
 * of a set length, used inside a validity window — ten sessions spread over a
 * fortnight are not a fortnight of care. The two are counted differently
 * wherever a booking is priced or its visits are generated, so both readings
 * live here rather than being re-derived at each call site.
 */

export interface CarePlanShape {
  durationDays?: number | null;
  sessionCount?: number | null;
  sessionMinutes?: number | null;
  validityDays?: number | null;
}

/** Whether this package is a course of sessions rather than a run of days. */
export function isSessionPlan(plan: CarePlanShape | null | undefined): boolean {
  return !!plan && typeof plan.sessionCount === 'number' && plan.sessionCount > 0;
}

/** How long the package stays usable, in days. */
export function planValidityDays(plan: CarePlanShape): number {
  return Number(plan.validityDays ?? plan.durationDays) || 1;
}

/**
 * How many visits a booking of this package is — the number of attendance
 * sessions to create, and what the provider is shown as the total.
 *
 * Dates the patient picked win, but a session package can never be more visits
 * than it includes.
 */
export function plannedVisitCount(plan: CarePlanShape | null | undefined, pickedDates: number, fallbackDays: number): number {
  if (isSessionPlan(plan)) {
    const sessions = plan!.sessionCount!;
    return pickedDates > 0 ? Math.min(pickedDates, sessions) : sessions;
  }
  if (pickedDates > 0) return pickedDates;
  return Math.max(1, Number(plan?.durationDays) || fallbackDays || 1);
}

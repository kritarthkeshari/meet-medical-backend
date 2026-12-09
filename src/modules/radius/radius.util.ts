/**
 * Resolves the radius a staff member actually searches with.
 *
 * A locked radius is absolute: the client's `?radiusKm=` is ignored entirely, so
 * an old app build (or a tampered request) cannot widen its own reach. When
 * unlocked, the client may narrow the search but never exceed the stored value.
 */
export function resolveEffectiveRadiusKm(
  staff: { serviceRadiusKm: number; radiusLockedByAdmin: boolean },
  requestedRadiusKm?: number | null
): { radiusKm: number; radiusLocked: boolean; requestedRadiusKm: number | null } {
  const requested =
    requestedRadiusKm != null && Number.isFinite(requestedRadiusKm) ? requestedRadiusKm : null;

  const radiusKm =
    staff.radiusLockedByAdmin || requested === null
      ? staff.serviceRadiusKm
      : Math.min(requested, staff.serviceRadiusKm);

  return {
    radiusKm,
    radiusLocked: staff.radiusLockedByAdmin,
    requestedRadiusKm: requested,
  };
}

import { ForbiddenError } from './errors';

/**
 * What a provider may do to a booking from their own app.
 *
 * Once a provider accepts a visit, the patient plans around it. From that point
 * the provider cannot call it off or move it themselves — a provider who can
 * no longer make it contacts Docnity support, who can reassign or reschedule.
 * Before accepting, turning a booking down is still allowed.
 *
 * Admin and patient actions are not governed here.
 */

/**
 * Statuses in which the provider has not yet accepted the visit. A nursing
 * request moves to NURSE_ASSIGNED the moment a nurse accepts it (or an admin
 * assigns one), so that already counts as accepted.
 */
const NOT_YET_ACCEPTED = new Set(['PENDING']);

export function assertProviderMayChangeBooking(currentStatus: string, change: 'cancel' | 'reschedule'): void {
  if (NOT_YET_ACCEPTED.has(currentStatus)) return;

  if (currentStatus === 'COMPLETED' || currentStatus === 'CANCELLED') {
    throw new ForbiddenError(`This booking is already ${currentStatus.toLowerCase()}.`);
  }

  // A provider may release an accepted booking so it can be reassigned. This
  // is different from rescheduling, which remains unavailable after accept.
    if (change === 'cancel') {
      throw new ForbiddenError(
        'You cannot cancel a booking after accepting it. Please contact Docnity support.'
      );
    }

  throw new ForbiddenError(
    'You cannot reschedule a booking after accepting it. If the time no longer works, please contact Docnity support.',
  );
}

/**
 * The statuses a provider's live-tracking connection may set. Completing and
 * cancelling go through their own endpoints, which pay the provider, check the
 * visit's OTP and apply the rules above; the socket must not skip them.
 */
export const LIVE_TRACKING_STATUSES = new Set(['ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS']);

/** Shown in place of a patient's address once their visit is complete. */
export const HIDDEN_ADDRESS = 'Address hidden after the visit';

const ADDRESS_KEYS = ['address', 'fullAddress', 'shortAddress'] as const;
const COORDINATE_KEYS = ['addressLat', 'addressLng', 'startLocationLat', 'startLocationLng', 'latitude', 'longitude'] as const;

/**
 * A booking as a provider sees it after the visit: no address, no map.
 *
 * The provider no longer needs to know where the patient lives. The address is
 * replaced with a notice rather than blanked — older app builds decide between
 * a home visit and an online one from whether an address is present — and the
 * coordinates are removed so no map can be drawn. Bookings that are not yet
 * complete are returned unchanged.
 */
export function hidePatientLocationIfCompleted<T>(booking: T): T {
  if (!booking || typeof booking !== 'object') return booking;
  const record = booking as Record<string, unknown>;
  if (String(record.status ?? '').toUpperCase() !== 'COMPLETED') return booking;

  const copy: Record<string, unknown> = { ...record, patientLocationHidden: true };
  for (const key of ADDRESS_KEYS) {
    if (key in copy && copy[key] != null && copy[key] !== '') copy[key] = HIDDEN_ADDRESS;
  }
  for (const key of COORDINATE_KEYS) {
    if (key in copy) copy[key] = null;
  }
  if ('location' in copy) {
    copy.location = copy.location && typeof copy.location === 'object' ? { lat: null, lng: null } : null;
  }
  if (Array.isArray(copy.previousBookings)) {
    copy.previousBookings = copy.previousBookings.map((b) => hidePatientLocationIfCompleted(b));
  }
  return copy as T;
}

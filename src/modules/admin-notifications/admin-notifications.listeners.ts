import eventEmitter from '../../utils/emitter';
import logger from '../../utils/logger';
import { onPaymentReceived } from './admin-notifications.hooks';

/**
 * Admin notifications raised from events the codebase already emits.
 *
 * Payments are the reason this file exists. `booking_paid` is emitted from six
 * places across two payment modules — the client verify, the webhook, the
 * wallet settle — and subscribing once here covers every one of them, where a
 * call at each site would be six chances to miss one.
 *
 * Registered once at startup. Calling this twice would double every
 * notification, so it guards against that itself.
 */

let registered = false;

export function registerAdminNotificationListeners(): void {
  if (registered) return;
  registered = true;

  eventEmitter.on('booking_paid', (booking) => {
    if (!booking?.id) return;
    onPaymentReceived({
      id: booking.id,
      amount: booking.amount,
      bookingType: booking.bookingType,
    });
  });

  logger.info('[admin-notify] Event listeners registered.');
}

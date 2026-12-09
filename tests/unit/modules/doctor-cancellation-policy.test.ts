import { assertProviderMayChangeBooking } from '../../../src/utils/provider-booking-rules';

describe('doctor cancellation policy', () => {
  it('allows declining an unaccepted pending booking', () => {
    expect(() => assertProviderMayChangeBooking('PENDING', 'cancel')).not.toThrow();
  });

  it.each(['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'])(
    'blocks provider cancellation in %s', (status) => {
      expect(() => assertProviderMayChangeBooking(status, 'cancel')).toThrow();
    },
  );
});

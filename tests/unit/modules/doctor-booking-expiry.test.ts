import { assertDoctorBookingAcceptable } from '../../../src/modules/partner/doctor/doctor-booking-policy';

describe('doctor request expiry', () => {
  const now = new Date('2026-10-12T10:00:00Z');
  it('allows future pending requests', () => {
    expect(() => assertDoctorBookingAcceptable('PENDING', new Date('2026-10-12T10:00:01Z'), now)).not.toThrow();
  });
  it.each(['2026-10-12T09:59:59Z', '2026-10-12T10:00:00Z'])(
    'blocks acceptance when the schedule has passed or equals now: %s', (date) => {
      expect(() => assertDoctorBookingAcceptable('PENDING', date, now)).toThrow('expired');
    },
  );
  it.each(['ACCEPTED', 'CANCELLED', 'COMPLETED', 'IN_PROGRESS'])(
    'blocks accepting a request already in %s', (status) => {
      expect(() => assertDoctorBookingAcceptable(status, new Date('2026-10-12T11:00:00Z'), now)).toThrow('pending');
    },
  );
});

import { doctorCallIsVoiceOnly, doctorCallAllowed } from '../../src/utils/doctor-call-policy';

describe('doctor call medium', () => {
  test.each([true, false])('home visit stays audio-only even with voice flag %s', (requested) => {
    expect(doctorCallIsVoiceOnly('HOME_VISIT', requested)).toBe(true);
  });
  test('video consultation remains video when requested', () => {
    expect(doctorCallIsVoiceOnly('VIDEO', false)).toBe(false);
  });
  test('normal contact call on a video booking remains audio', () => {
    expect(doctorCallIsVoiceOnly('VIDEO', true)).toBe(true);
  });
});

describe('doctor call booking access', () => {
  test.each(['EXPIRED', 'PENDING', 'COMPLETED', 'CANCELLED', 'REJECTED', '', undefined])('blocks %s bookings', status => {
    expect(doctorCallAllowed(status, 'doctor-user')).toBe(false);
  });
  test.each(['ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'])('requires an assigned provider for %s', status => {
    expect(doctorCallAllowed(status, 'doctor-user')).toBe(true);
    expect(doctorCallAllowed(status, null)).toBe(false);
  });
});

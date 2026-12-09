import { CallReconnectGrace } from '../../src/utils/call-reconnect-grace';

describe('call signaling reconnect grace', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('reconnect with a different socket preserves the user session', async () => {
    const grace = new CallReconnectGrace();
    const ended = jest.fn(async () => {});
    grace.defer('booking', 'patient', ended);
    jest.advanceTimersByTime(29_000);
    expect(grace.resume('booking', 'patient')).toBe(true);
    jest.advanceTimersByTime(60_000);
    expect(ended).not.toHaveBeenCalled();
  });

  test('a sustained loss ends the call exactly once after the recovery window', async () => {
    const grace = new CallReconnectGrace();
    const ended = jest.fn(async () => {});
    grace.defer('booking', 'doctor', ended);
    jest.advanceTimersByTime(29_999);
    expect(ended).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(ended).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  test('explicit hangup cancels both pending participants and leaves other calls alone', () => {
    const grace = new CallReconnectGrace();
    const ended = jest.fn(async () => {});
    const other = jest.fn(async () => {});
    grace.defer('booking', 'doctor', ended);
    grace.defer('booking', 'patient', ended);
    grace.defer('other-booking', 'patient', other);
    grace.end('booking');
    jest.advanceTimersByTime(30_000);
    expect(ended).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });

  test('repeated transport loss replaces its timer rather than ending twice', () => {
    const grace = new CallReconnectGrace();
    const ended = jest.fn(async () => {});
    grace.defer('booking', 'doctor', ended);
    jest.advanceTimersByTime(10_000);
    grace.defer('booking', 'doctor', ended);
    jest.advanceTimersByTime(20_000);
    expect(ended).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(ended).toHaveBeenCalledTimes(1);
  });
});

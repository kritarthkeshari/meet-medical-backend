jest.mock('../../src/utils/redis', () => ({
  __esModule: true,
  redis: { set: jest.fn() },
  isRedisReady: jest.fn(() => false),
}));

import { isRedisReady, redis } from '../../src/utils/redis';
import { isFirstViewToday, resetViewMemory, visitorKey } from '../../src/utils/view-dedupe';

const ready = isRedisReady as jest.Mock;
const set = redis.set as unknown as jest.Mock;

beforeEach(() => {
  resetViewMemory();
  ready.mockReturnValue(false);
  set.mockReset();
});

describe('isFirstViewToday', () => {
  it('counts a visitor once per page however often they refresh', async () => {
    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(true);
    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(false);
    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(false);
  });

  it('counts different visitors and different pages separately', async () => {
    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(true);
    expect(await isFirstViewToday('page:a', '198.51.100.2')).toBe(true);
    expect(await isFirstViewToday('page:b', '203.0.113.7')).toBe(true);
  });

  it('counts a view with no IP, since there is nothing to match on', async () => {
    expect(await isFirstViewToday('page:a', undefined)).toBe(true);
    expect(await isFirstViewToday('page:a', undefined)).toBe(true);
  });

  it('uses Redis when it is up', async () => {
    ready.mockReturnValue(true);
    set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(true);
    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(false);
    expect(set).toHaveBeenCalledWith(expect.stringMatching(/^pv:page:a:/), '1', 'EX', expect.any(Number), 'NX');
  });

  it('falls back to memory if Redis fails mid-request', async () => {
    ready.mockReturnValue(true);
    set.mockRejectedValue(new Error('timeout'));

    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(true);
    expect(await isFirstViewToday('page:a', '203.0.113.7')).toBe(false);
  });
});

describe('visitorKey', () => {
  it('never contains the IP, and changes from one day to the next', () => {
    const today = visitorKey('page:a', '203.0.113.7', new Date('2026-11-06T10:00:00Z'));
    const tomorrow = visitorKey('page:a', '203.0.113.7', new Date('2026-11-07T10:00:00Z'));

    expect(today).not.toContain('203.0.113.7');
    expect(today).not.toEqual(tomorrow.replace('2026-11-07', '2026-11-06'));
  });
});

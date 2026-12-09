const service = {
  id: 'svc-1',
  type: 'QUICK',
  isActive: true,
  basePrice: 259,
  perDayPrice: null,
  strikeBasePrice: null,
  strikePerDayPrice: null,
  workingDays: [],
  timeSlots: [{ start: '06:00', end: '22:00' }],
  slotMinutes: 60,
  minNoticeMinutes: 0,
  recurringConfig: null as unknown,
  medicalKit: { enabled: true, price: 300, items: [] },
};

jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    nursingService: { findUnique: jest.fn(async () => service) },
    bookingSlotLock: { findMany: jest.fn(async () => []) },
  },
}));
jest.mock('../../src/modules/locations/location-pricing.service', () => {
  const actual = jest.requireActual('../../src/modules/locations/location-pricing.service');
  return { ...actual, resolveServiceArea: jest.fn(async () => null) };
});
jest.mock('../../src/modules/settings/settings.service', () => ({
  __esModule: true,
  default: { getPricingConfig: jest.fn(async () => ({ discountPercent: 10, platformFee: 49 })) },
}));
jest.mock('../../src/utils/duration-discount.util', () => ({
  resolveDurationDiscount: jest.fn(async (_id: string, days: number) =>
    days >= 5 ? { amount: 200, minDays: 5, label: '5+ days' } : null),
}));

import { quoteRecurring } from '../../src/modules/nursing/recurring-quote';

const NOW = new Date('2026-11-14T04:30:00.000Z');

describe('recurring quote', () => {
  beforeEach(() => { service.recurringConfig = null; });

  test('the screenshot schedule: Mondays 17 Nov–16 Dec, 1 a day at ₹259', async () => {
    const q = await quoteRecurring({
      serviceId: 'svc-1', now: NOW,
      request: { startDate: '2026-11-17', endDate: '2026-12-16', weekdays: [1], visitsPerDay: 1, times: ['08:00'] },
    });
    expect(q.visitCount).toBe(4);
    expect(q.visitCharges).toBe(1036);
    // 10% admin discount (104), no long-stay rule under 5 days, +₹49 platform fee.
    expect(q.percentDiscount).toBe(104);
    expect(q.durationDiscount).toBe(0);
    expect(q.total).toBe(1036 - 104 + 49);
  });

  test('every day 16–20 Nov, 2 a day, with a kit and the long-stay rule', async () => {
    const q = await quoteRecurring({
      serviceId: 'svc-1', now: NOW, kitSelection: { includeEntireKit: true },
      request: { startDate: '2026-11-16', endDate: '2026-11-20', weekdays: [0, 1, 2, 3, 4, 5, 6], visitsPerDay: 2, times: ['09:00', '14:00'] },
    });
    expect(q.visitCount).toBe(10);
    expect(q.days).toBe(5);
    expect(q.visitCharges).toBe(2590);
    expect(q.durationDiscount).toBe(200);
    expect(q.kitCost).toBe(300);
    expect(q.total).toBe(2590 - 259 - 200 + 49 + 300);
    expect(q.visits).toHaveLength(10);
  });

  test('the admin per-visit price and extra-visit rule win over the service price', async () => {
    service.recurringConfig = { perVisitPrice: 400, extraVisitPercent: 50 };
    const q = await quoteRecurring({
      serviceId: 'svc-1', now: NOW,
      request: { startDate: '2026-11-16', endDate: '2026-11-16', weekdays: [1], visitsPerDay: 2, times: ['09:00', '14:00'] },
    });
    expect(q.perVisitPrice).toBe(400);
    expect(q.visitCharges).toBe(600);
  });

  test('a disabled service is refused', async () => {
    service.recurringConfig = { enabled: false };
    await expect(quoteRecurring({
      serviceId: 'svc-1', now: NOW,
      request: { startDate: '2026-11-16', endDate: '2026-11-16', weekdays: [1], visitsPerDay: 1, times: ['09:00'] },
    })).rejects.toThrow(/not available/);
  });
});

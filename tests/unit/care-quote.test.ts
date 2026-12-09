const service = {
  id: 'svc-1',
  isActive: true,
  basePrice: 30000, // per-visit / package-like figure: must NOT be used for custom days
  perDayPrice: 1200,
  strikeBasePrice: null,
  strikePerDayPrice: null,
  carePlans: [
    { id: 'plan-30', durationDays: 30, price: 30000, strikePrice: null, sessionCount: null, isActive: true },
    { id: 'plan-7', durationDays: 7, price: 1500, strikePrice: null, sessionCount: null, isActive: true },
  ],
};

const shifts = [
  { id: 'sh-24', name: '24 Hours', description: null, startTime: '08:00', hours: 24, pricingMode: 'MULTIPLIER', value: 1.5, displayOrder: 1, nursingServiceIds: [], isActive: true },
  { id: 'sh-night', name: 'Night Shift', description: null, startTime: '20:00', hours: 12, pricingMode: 'ADD_PER_DAY', value: 100, displayOrder: 2, nursingServiceIds: ['svc-1'], isActive: true },
  { id: 'sh-other', name: 'Other', description: null, startTime: null, hours: null, pricingMode: 'MULTIPLIER', value: 2, displayOrder: 3, nursingServiceIds: ['svc-2'], isActive: true },
];

jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    nursingService: { findUnique: jest.fn(async () => service) },
    serviceShift: { findMany: jest.fn(async () => shifts) },
  },
}));
jest.mock('../../src/modules/locations/location-pricing.service', () => {
  const actual = jest.requireActual('../../src/modules/locations/location-pricing.service');
  return { ...actual, resolveServiceArea: jest.fn(async () => null) };
});
jest.mock('../../src/utils/duration-discount.util', () => ({
  applyDurationDiscount: jest.fn(async ({ days, total }: { days: number; total: number }) =>
    days >= 30 ? { total: total - 1000, discount: { amount: 1000, minDays: 30, label: '30+' } } : { total, discount: null }),
}));

import { quoteCare } from '../../src/modules/nursing/care-pricing';

describe('care quote', () => {
  test('custom days use the per-day price, not the package/base price', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', days: 10, nurseCount: 1 });
    expect(q.custom).toBe(true);
    expect(q.dailyRate).toBe(1200);
    expect(q.careCharges).toBe(12_000);
    expect(q.total).toBe(12_000);
  });

  test('a package above ₹2000 is the whole package; nurses multiply', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'plan-30', nurseCount: 2 });
    expect(q.days).toBe(30);
    expect(q.careCharges).toBe(60_000);
    expect(q.durationDiscount?.amount).toBe(1000);
    expect(q.total).toBe(59_000);
  });

  test('shift by id and by name (older builds) price the same', async () => {
    const byId = await quoteCare({ nursingServiceId: 'svc-1', days: 10, shiftId: 'sh-24' });
    const byName = await quoteCare({ nursingServiceId: 'svc-1', days: 10, shiftName: '24 hours' });
    expect(byId.shift?.adjustment).toBe(6000);
    expect(byId.total).toBe(18_000);
    expect(byName.total).toBe(byId.total);
  });

  test('a per-day shift adds per day per nurse', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', days: 10, nurseCount: 2, shiftId: 'sh-night' });
    expect(q.shift?.adjustment).toBe(2000);
    expect(q.total).toBe(26_000);
  });

  test("a shift not offered for this service is refused", async () => {
    await expect(quoteCare({ nursingServiceId: 'svc-1', days: 10, shiftId: 'sh-other' })).rejects.toThrow(/no longer offered/);
  });

  test('end date is start + days − 1', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', days: 10, startDate: '2026-11-25' });
    expect(q.endDate).toBe('2026-12-04');
  });

  test('custom duration needs a day count', async () => {
    await expect(quoteCare({ nursingServiceId: 'svc-1', days: 0 })).rejects.toThrow(/how many days/);
  });
});

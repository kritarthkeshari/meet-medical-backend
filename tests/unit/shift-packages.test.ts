/**
 * Shift packages end to end on the server: the admin's package input → the
 * stored price → the patient listing → the quote → the booking amount, with
 * the package's own flat / percentage discount and long-stay tiers.
 */
const tiers30 = [
  { minDays: 30, type: 'PERCENTAGE', value: 10, label: '30+ days 10% off' },
  { minDays: 15, type: 'FLAT', value: 1000, label: '15+ days ₹1000 off' },
];

const plans: any[] = [
  // The editor's example: 12 h, 1 shift/day, 7 days, ₹1500/shift, 5% off.
  {
    id: 'pkg-7', nursingServiceId: 'svc-1', name: '7 Days', durationDays: 7, price: 9975, strikePrice: null,
    sessionCount: null, isActive: true, pricingModel: 'SHIFT', shiftHours: 12, shiftStartTime: '08:00',
    shiftsPerDay: 1, ratePerShift: 1500, discountType: 'PERCENTAGE', discountValue: 5, longStayDiscounts: tiers30,
  },
  // Two 12-hour shifts a day, flat ₹700 off the 5-day package.
  {
    id: 'pkg-5', nursingServiceId: 'svc-1', name: '5 Days', durationDays: 5, price: 0, strikePrice: null,
    sessionCount: null, isActive: true, pricingModel: 'SHIFT', shiftHours: 12, shiftStartTime: '20:00',
    shiftsPerDay: 2, ratePerShift: 800, discountType: 'FLAT', discountValue: 700, longStayDiscounts: null,
  },
  // An older package with no shift pricing: service-wide long stay applies.
  {
    id: 'legacy-30', nursingServiceId: 'svc-1', name: '30 Days', durationDays: 30, price: 30000, strikePrice: null,
    sessionCount: null, isActive: true, pricingModel: null, longStayDiscounts: null,
  },
];

const service = {
  id: 'svc-1', type: 'Long-Term Care', isActive: true, workingDays: [], basePrice: null, perDayPrice: 1200,
  strikeBasePrice: null, strikePerDayPrice: null, carePlans: plans,
};

jest.mock('../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    nursingService: { findUnique: jest.fn(async () => service) },
    carePlan: { findUnique: jest.fn(async ({ where }: any) => plans.find((p) => p.id === where.id) ?? null) },
    serviceDurationDiscount: {
      findMany: jest.fn(async () => [{ minDays: 30, amount: 2000, label: 'Service 30+', isActive: true }]),
    },
    serviceShift: {
      findMany: jest.fn(async () => [
        { id: 'sh-24', name: '24 Hours', description: null, startTime: '08:00', hours: 24, pricingMode: 'MULTIPLIER', value: 1.5, displayOrder: 1, nursingServiceIds: [], isActive: true },
      ]),
    },
  },
}));
jest.mock('../../src/modules/locations/location-pricing.service', () => {
  const actual = jest.requireActual('../../src/modules/locations/location-pricing.service');
  return {
    ...actual,
    // lat 19 is "Mumbai", which prices the 7-day package at ₹1800/shift.
    resolveServiceArea: jest.fn(async (_id: string, lat?: number | null) => (lat === 19
      ? {
        locationId: 'loc-mum', locationName: 'Mumbai', city: 'Mumbai', distanceKm: 1, radiusKm: 20,
        basePrice: null, perDayPrice: null, strikeBasePrice: null, strikePerDayPrice: null,
        planPrices: { 'pkg-7': { price: 11970, strikePrice: null, ratePerShift: 1800 } },
      }
      : null)),
  };
});

jest.mock('../../src/modules/scheduling/slot-locks.service', () => {
  const actual = jest.requireActual('../../src/modules/scheduling/slot-locks.service');
  return { ...actual, loadLocks: jest.fn(async () => []) };
});

import { quoteCare } from '../../src/modules/nursing/care-pricing';
import { planRatePerShiftForArea } from '../../src/modules/locations/location-pricing.service';
import { quoteLongTerm } from '../../src/modules/nursing/long-term-quote';
import {
  applyLongStayTiers,
  priceShiftPackage,
  readLongStayTiers,
  readShiftPackageInput,
  shiftWindowLabel,
} from '../../src/modules/nursing/shift-package-pricing';
import { applyDurationDiscount } from '../../src/utils/duration-discount.util';

describe('shift package pricing (pure)', () => {
  test('the editor example: ₹1500 × 1 × 7 − 5% = ₹9975, ₹1425 a day', () => {
    const p = priceShiftPackage(plans[0]);
    expect(p.baseAmount).toBe(10_500);
    expect(p.discount).toEqual({ type: 'PERCENTAGE', value: 5, amount: 525 });
    expect(p.finalPrice).toBe(9975);
    expect(p.effectivePerDay).toBe(1425);
  });

  test('a flat discount is per package; nurses and longer schedules get it pro rata', () => {
    expect(priceShiftPackage(plans[1]).finalPrice).toBe(800 * 2 * 5 - 700);
    expect(priceShiftPackage(plans[1], { nurses: 2 }).discount?.amount).toBe(1400);
    expect(priceShiftPackage(plans[1], { days: 10 }).discount?.amount).toBe(1400);
  });

  test('a discount never takes the price below zero', () => {
    const p = priceShiftPackage({ ...plans[1], discountValue: 999_999 });
    expect(p.finalPrice).toBe(0);
  });

  test('long-stay tiers: the highest threshold cleared wins, flat or percentage', () => {
    const t = readLongStayTiers(tiers30);
    expect(applyLongStayTiers(t, 10, 10_000).discount).toBeNull();
    expect(applyLongStayTiers(t, 20, 10_000).discount?.amount).toBe(1000);
    expect(applyLongStayTiers(t, 30, 10_000)).toMatchObject({ total: 9000, discount: { amount: 1000, minDays: 30 } });
  });

  test('shift window label', () => {
    expect(shiftWindowLabel('08:00', 12)).toBe('8:00 AM – 8:00 PM');
    expect(shiftWindowLabel('20:00', 12)).toBe('8:00 PM – 8:00 AM');
  });
});

describe('admin package input', () => {
  const input = {
    name: '7 Days', durationDays: 7, pricingModel: 'SHIFT', shiftHours: 12, shiftStartTime: '8:00 AM',
    shiftsPerDay: 1, ratePerShift: '1500', discountType: 'percentage', discountValue: 5, price: 1,
  };

  test('the stored price is computed, never the one the form sent', () => {
    const r = readShiftPackageInput(input);
    expect(r).toMatchObject({ pricingModel: 'SHIFT', shiftStartTime: '08:00', discountType: 'PERCENTAGE', price: 9975 });
  });

  test('refuses impossible packages', () => {
    expect(() => readShiftPackageInput({ ...input, ratePerShift: 0 })).toThrow(/rate per shift/);
    expect(() => readShiftPackageInput({ ...input, shiftHours: 16, shiftsPerDay: 2 })).toThrow(/do not fit/);
    expect(() => readShiftPackageInput({ ...input, discountValue: 120 })).toThrow(/above 100/);
    expect(() => readShiftPackageInput({ ...input, longStayDiscounts: [{ minDays: 15, value: 5 }, { minDays: 15, value: 9 }] })).toThrow(/two long-stay/);
  });

  test('a package without a rate per shift keeps its own price and may still carry long-stay tiers', () => {
    const r = readShiftPackageInput({ name: 'Old', durationDays: 30, price: 30000, longStayDiscounts: [{ minDays: 30, type: 'FLAT', value: 500 }] });
    expect(r.pricingModel).toBeNull();
    expect(r.price).toBeUndefined();
    expect(r.longStayDiscounts).toHaveLength(1);
  });
});

describe('quote and booking amount', () => {
  test('package quote matches the listing price', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7' });
    expect(q.careCharges).toBe(10_500);
    expect(q.packageDiscount?.amount).toBe(525);
    expect(q.durationDiscount).toBeNull();
    expect(q.total).toBe(9975);
    expect(q.packageShift).toMatchObject({ hours: 12, startTime: '08:00', shiftsPerDay: 1, ratePerShift: 1500 });
  });

  test("the area's rate per shift is the one charged", async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7', lat: 19, lng: 72 });
    expect(q.dailyRate).toBe(1800);
    expect(q.total).toBe(Math.round(1800 * 7) - Math.round(1800 * 7 * 0.05));
  });

  test('the shared shift list does not change a shift package', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7', shiftId: 'sh-24' });
    expect(q.shift).toBeNull();
    expect(q.total).toBe(9975);
  });

  test("long stay: a 30-day schedule on the package gets the package's own 10%, not the service's ₹2000", async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7', careDays: 30 });
    const afterPackage = 1500 * 30 - Math.round(1500 * 30 * 0.05);
    expect(q.priceBeforeDiscount).toBe(afterPackage);
    expect(q.durationDiscount).toMatchObject({ minDays: 30, amount: Math.round(afterPackage * 0.1) });
    expect(q.total).toBe(afterPackage - Math.round(afterPackage * 0.1));
  });

  test('long stay: 15–29 days gets the flat tier, two nurses double the base', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7', careDays: 20, nurseCount: 2 });
    const afterPackage = 1500 * 20 * 2 - Math.round(1500 * 20 * 2 * 0.05);
    expect(q.total).toBe(afterPackage - 1000);
  });

  test('a package without tiers falls back to the service-wide long-stay rule', async () => {
    const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'legacy-30' });
    expect(q.packageDiscount).toBeNull();
    expect(q.durationDiscount?.amount).toBe(2000);
    expect(q.total).toBe(28_000);
  });

  test('applyDurationDiscount (the /nursing/requests path) reads the package tiers', async () => {
    const own = await applyDurationDiscount({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7', days: 30, total: 10_000 });
    expect(own.discount?.amount).toBe(1000);
    const svc = await applyDurationDiscount({ nursingServiceId: 'svc-1', carePlanId: 'pkg-5', days: 30, total: 10_000 });
    expect(svc.discount?.amount).toBe(2000);
  });
});

describe('end to end: admin package → stored price → long-term schedule quote', () => {
  test('the admin form, the listing, the app estimate and the 30-day booking all agree', async () => {
    // 1. Admin saves the package from the editor.
    const saved = readShiftPackageInput({
      name: '7 Days', durationDays: 7, pricingModel: 'SHIFT', shiftHours: 12, shiftStartTime: '08:00',
      shiftsPerDay: 1, ratePerShift: 1500, discountType: 'PERCENTAGE', discountValue: 5, longStayDiscounts: tiers30,
    });
    expect(saved.price).toBe(9975);
    // 2. Stored price is what a 7-day quote charges.
    const week = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'pkg-7' });
    expect(week.total).toBe(saved.price);

    // 3. A 30-day long-term schedule at the package rate, every day, starting at
    // the package's own shift start.
    const q = await quoteLongTerm({
      nursingServiceId: 'svc-1',
      carePlanId: 'pkg-7',
      schedule: { startDate: '2027-01-04', endDate: '2027-02-02', weekdays: [0, 1, 2, 3, 4, 5, 6] },
      now: new Date('2026-12-01T00:00:00Z'),
    });
    expect(q.schedule.careDays).toBe(30);
    expect(q.schedule.startTime).toBe('08:00');
    expect(q.careCharges).toBe(45_000);
    expect(q.packageDiscount?.amount).toBe(2250);
    expect(q.durationDiscount).toMatchObject({ minDays: 30, amount: 4275 });
    // Same figure the app's test asserts for this schedule.
    expect(q.total).toBe(38_475);
  });
});

describe('several shifts in one package, and nurse discounts', () => {
  const multi = {
    durationDays: 7, pricingModel: 'SHIFT',
    shiftOptions: [
      { id: 'day', hours: 12, startTime: '08:00', shiftsPerDay: 1, ratePerShift: 1500 },
      { id: 'live', label: 'Live-in', hours: 24, startTime: '08:00', shiftsPerDay: 1, ratePerShift: 2800 },
    ],
    discountType: 'FLAT', discountValue: 700,
    nurseDiscounts: [{ minNurses: 2, type: 'FLAT', value: 1000 }, { minNurses: 3, type: 'PERCENTAGE', value: 15 }],
  };

  test('each shift is priced at its own rate; the stored price is the cheapest', () => {
    const saved = readShiftPackageInput({ name: 'Week', ...multi });
    expect(saved.shiftOptions?.map((o) => o.id)).toEqual(['day', 'live']);
    expect(saved.shiftOptions?.[0].label).toBe('12 H Day');
    expect(saved.ratePerShift).toBe(1500); // first shift mirrored for older readers
    expect(saved.price).toBe(1500 * 7 - 700);
    expect(priceShiftPackage(multi, { option: saved.shiftOptions![1] }).finalPrice).toBe(2800 * 7 - 700);
  });

  test('nurse tiers: highest reached wins, on what is left after the package discount', () => {
    const one = priceShiftPackage(multi, { nurses: 1 });
    expect(one.nurseDiscount).toBeNull();
    const two = priceShiftPackage(multi, { nurses: 2 });
    expect(two.discount?.amount).toBe(1400); // flat ₹700 per nurse
    expect(two.nurseDiscount).toMatchObject({ minNurses: 2, amount: 1000 });
    expect(two.finalPrice).toBe(1500 * 7 * 2 - 1400 - 1000);
    const three = priceShiftPackage(multi, { nurses: 3 });
    const afterPkg = 1500 * 7 * 3 - 2100;
    expect(three.nurseDiscount).toMatchObject({ minNurses: 3, amount: Math.round(afterPkg * 0.15) });
  });

  test('a flat nurse discount is pro-rated for a longer schedule', () => {
    expect(priceShiftPackage(multi, { nurses: 2, days: 14 }).nurseDiscount?.amount).toBe(2000);
  });

  test('refuses bad nurse tiers and too many shifts', () => {
    expect(() => readShiftPackageInput({ name: 'W', ...multi, nurseDiscounts: [{ minNurses: 1, type: 'FLAT', value: 100 }] })).toThrow(/2 or more nurses/);
    expect(() => readShiftPackageInput({ name: 'W', ...multi, shiftOptions: Array(9).fill(multi.shiftOptions[0]) })).toThrow(/up to 8 shifts/);
    expect(() => readShiftPackageInput({ name: 'W', ...multi, shiftOptions: [{ hours: 12, ratePerShift: 0 }] })).toThrow(/rate per shift/);
  });

  test("an area's rate for one shift does not leak into another", () => {
    const area: any = { planPrices: { p: { price: 1, strikePrice: null, ratePerShift: 1600, shiftRates: { live: 3000 } } } };
    expect(planRatePerShiftForArea({ id: 'p' }, area, 'day', true)).toBe(1600);
    expect(planRatePerShiftForArea({ id: 'p' }, area, 'live', false)).toBe(3000);
    expect(planRatePerShiftForArea({ id: 'p' }, area, 'other', false)).toBeNull();
  });
});

describe('fixed-price package with its own discount', () => {
  test('the discount set in the editor is charged', async () => {
    plans.push({
      id: 'fixed-10', nursingServiceId: 'svc-1', name: '10 Days', durationDays: 10, price: 15000, strikePrice: null,
      sessionCount: null, isActive: true, pricingModel: null, discountType: 'PERCENTAGE', discountValue: 10, longStayDiscounts: null,
    });
    try {
      const q = await quoteCare({ nursingServiceId: 'svc-1', carePlanId: 'fixed-10', nurseCount: 2 });
      expect(q.careCharges).toBe(30_000);
      expect(q.packageDiscount).toEqual({ type: 'PERCENTAGE', value: 10, amount: 3000 });
      expect(q.total).toBe(27_000);
    } finally {
      plans.pop();
    }
  });
});

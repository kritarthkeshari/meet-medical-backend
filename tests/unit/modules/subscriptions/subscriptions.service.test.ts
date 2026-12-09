import { parseVitals, addMonths, benefitWindow, snapshotBenefits, buildQuote, offerDiscount, offerProblem, otpMatches, periodFor, newOtp } from '../../../../src/modules/subscriptions/subscriptions.core';

const offer = (over: Partial<Parameters<typeof offerProblem>[0]> = {}) => ({
  id: 'o1',
  code: 'CARE10',
  title: '10% off',
  discountType: 'PERCENTAGE' as const,
  value: 10,
  maxDiscount: null,
  planIds: [],
  billingCycles: [],
  validFrom: null,
  validTo: null,
  usageLimit: null,
  usedCount: 0,
  isActive: true,
  ...over,
});

describe('care subscription core rules', () => {
  it('adds months and clamps to the end of short months', () => {
    expect(addMonths(new Date('2026-01-31T00:00:00Z'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(addMonths(new Date('2026-11-22T10:00:00Z'), 12).toISOString()).toBe('2027-11-22T10:00:00.000Z');
  });

  it('splits a yearly plan into monthly benefit windows', () => {
    const start = new Date('2026-01-15T00:00:00Z');
    const end = addMonths(start, 12);
    expect(periodFor(start, end, new Date('2026-01-20T00:00:00Z'))?.index).toBe(0);
    const p = periodFor(start, end, new Date('2026-03-14T23:59:00Z'));
    expect(p?.index).toBe(1);
    expect(p?.start.toISOString()).toBe('2026-02-15T00:00:00.000Z');
    expect(p?.end.toISOString()).toBe('2026-03-15T00:00:00.000Z');
    expect(periodFor(start, end, end)).toBeNull();
    expect(periodFor(start, end, new Date('2025-12-31T00:00:00Z'))).toBeNull();
  });

  it('prices a cycle with offer, GST and savings against monthly', () => {
    const q = buildQuote({ cycle: 'YEARLY', price: 81_590, monthlyPrice: 7_999, gstPercent: 18, offer: offer() });
    expect(q.discount).toBe(8159);
    expect(q.taxable).toBe(73_431);
    expect(q.gstAmount).toBe(13_217.58);
    expect(q.totalAmount).toBe(86_648.58);
    expect(q.cycleSavings).toBe(14_398);
    expect(q.months).toBe(12);
  });

  it('caps percentage offers and never discounts below zero', () => {
    expect(offerDiscount(offer({ maxDiscount: 500 }), 7999)).toBe(500);
    expect(offerDiscount(offer({ discountType: 'FLAT', value: 10_000 }), 999)).toBe(999);
  });

  it('refuses offers outside their plans, cycles, dates or usage', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    expect(offerProblem(offer({ planIds: ['p2'] }), 'p1', 'MONTHLY', now)).toMatch(/plan/);
    expect(offerProblem(offer({ billingCycles: ['YEARLY'] }), 'p1', 'MONTHLY', now)).toMatch(/monthly/);
    expect(offerProblem(offer({ validTo: new Date('2026-05-01') }), 'p1', 'MONTHLY', now)).toMatch(/expired/);
    expect(offerProblem(offer({ usageLimit: 5, usedCount: 5 }), 'p1', 'MONTHLY', now)).toMatch(/fully used/);
    expect(offerProblem(offer(), 'p1', 'MONTHLY', now)).toBeNull();
  });

  it('makes 4-digit OTPs and compares them exactly', () => {
    for (let i = 0; i < 50; i += 1) expect(newOtp()).toMatch(/^\d{4}$/);
    expect(otpMatches('0427', '0427')).toBe(true);
    expect(otpMatches('0427', ' 0427 ')).toBe(true);
    expect(otpMatches('0427', '427')).toBe(false);
    expect(otpMatches('0427', undefined)).toBe(false);
  });

  it('counts a CYCLE service over the whole term and a MONTH service per month', () => {
    const start = new Date('2026-01-15T00:00:00Z');
    const end = addMonths(start, 12);
    const at = new Date('2026-05-02T00:00:00Z');
    expect(benefitWindow(start, end, at, 'CYCLE')).toEqual({ start, end });
    expect(benefitWindow(start, end, at, 'MONTH')?.start.toISOString()).toBe('2026-04-15T00:00:00.000Z');
  });

  it('reads old snapshots with monthly quantities as monthly-renewing', () => {
    const [b] = snapshotBenefits({ benefits: [{ id: 'b', type: 'DOCTOR_VISIT', label: 'Doctor', quantityPerMonth: 2 }] });
    expect(b).toMatchObject({ quantity: 2, resetEvery: 'MONTH', billingCycle: 'MONTHLY' });
  });

  it('reads typed vitals into numbers for the member dashboard', () => {
    expect(parseVitals({ bp: '128 / 82', sugar: '118 mg/dL', spo2: '98%', pulse: 76, temperature: '98.4', weight: '68.5 kg' }))
      .toEqual({ systolic: 128, diastolic: 82, sugar: 118, spo2: 98, pulse: 76, temperature: 98.4, weight: 68.5 });
    expect(parseVitals({ bp: 'not taken', note: 'x' })).toEqual({});
  });
});

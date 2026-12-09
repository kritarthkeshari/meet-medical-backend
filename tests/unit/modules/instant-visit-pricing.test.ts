import { istMinuteOfDay, priceFor, windowCovers } from '../../../src/modules/instant-visit/instant-visit.pricing';

describe('instant visit pricing', () => {
  it('reads the minute of day in IST regardless of server zone', () => {
    expect(istMinuteOfDay(new Date('2026-11-01T00:00:00Z'))).toBe(5 * 60 + 30);
    expect(istMinuteOfDay(new Date('2026-11-01T18:30:00Z'))).toBe(0);
    expect(istMinuteOfDay(new Date('2026-11-01T18:29:00Z'))).toBe(1439);
  });

  it('treats a window that ends before it starts as wrapping midnight', () => {
    const night = [22 * 60, 6 * 60] as const;
    expect(windowCovers(...night, 23 * 60)).toBe(true);
    expect(windowCovers(...night, 0)).toBe(true);
    expect(windowCovers(...night, 6 * 60 - 1)).toBe(true);
    expect(windowCovers(...night, 6 * 60)).toBe(false);
    expect(windowCovers(...night, 12 * 60)).toBe(false);
    expect(windowCovers(9 * 60, 17 * 60, 9 * 60)).toBe(true);
    expect(windowCovers(9 * 60, 17 * 60, 17 * 60)).toBe(false);
    expect(windowCovers(null, null, 700)).toBe(true);
  });

  const zone = { baseFee: 500, platformCommission: 100 };
  const rules = [
    { id: 'conv', label: 'Convenience', chargeType: 'FLAT' as const, value: 49, startMinute: null, endMinute: null },
    { id: 'night', label: 'Night', chargeType: 'PERCENT' as const, value: 30, startMinute: 22 * 60, endMinute: 6 * 60 },
  ];

  it('adds only the charges in force at that moment', () => {
    // 14:00 IST
    const day = priceFor(zone, rules, new Date('2026-11-01T08:30:00Z'));
    expect(day.charges.map((c) => c.id)).toEqual(['conv']);
    expect(day.total).toBe(549);
    // 23:30 IST
    const night = priceFor(zone, rules, new Date('2026-11-01T18:00:00Z'));
    expect(night.charges).toEqual([
      { id: 'conv', label: 'Convenience', amount: 49 },
      { id: 'night', label: 'Night', amount: 150 },
    ]);
    expect(night.total).toBe(699);
  });

  it("pays the doctor the base fee less the commission; extra charges are Docnity's", () => {
    const p = priceFor({ baseFee: 500, platformCommission: 120 },
      [{ id: 'c', label: 'Convenience', chargeType: 'FLAT', value: 49, startMinute: null, endMinute: null }], new Date());
    expect(p.total).toBe(549);
    expect(p.doctorFee).toBe(380); // 500 − 120, the ₹49 extra is not the doctor's
    expect(p.platformCommission).toBe(169); // 120 commission + 49 extra
    expect(p.doctorFee + p.platformCommission).toBe(p.total);
  });

  it('quotes whole rupees so app checkouts always add up', () => {
    const p = priceFor({ baseFee: 499, platformCommission: 0 },
      [{ id: 'p', label: 'Priority', chargeType: 'PERCENT', value: 10, startMinute: null, endMinute: null }], new Date());
    expect(p.charges[0].amount).toBe(50); // 49.9
    expect(p.total).toBe(549);
    expect(Number.isInteger(p.total)).toBe(true);
  });

  it('never pays the doctor less than nothing', () => {
    expect(priceFor({ baseFee: 100, platformCommission: 500 }, [], new Date())).toMatchObject({ doctorFee: 0, platformCommission: 100 });
    expect(priceFor({ baseFee: 100, platformCommission: -5 }, [], new Date())).toMatchObject({ doctorFee: 100, platformCommission: 0 });
  });

  it('shows a strike-through price only when it is higher than the real price', () => {
    expect(priceFor({ baseFee: 499, platformCommission: 0, strikePrice: 799 }, [], new Date()).strikeBaseFee).toBe(799);
    expect(priceFor({ baseFee: 499, platformCommission: 0, strikePrice: 499 }, [], new Date()).strikeBaseFee).toBeNull();
    expect(priceFor({ baseFee: 499, platformCommission: 0, strikePrice: null }, [], new Date()).strikeBaseFee).toBeNull();
  });
});

import { couponInputSchema } from '../../../src/modules/coupons/coupons.schema';

const valid = { code: 'WKND20', title: 'Weekend care', description: 'Selected healthcare services', discountValue: 20 };
describe('coupon admin validation', () => {
  it('accepts URL, uploaded key, removed image and optional settings', () => {
    for (const imageUrl of ['https://example.com/care.png', 'coupons/uuid.png', null, '']) {
      expect(couponInputSchema.safeParse({ ...valid, imageUrl }).success).toBe(true);
    }
  });
  it.each([
    { code: '' }, { title: '  ' }, { description: '' }, { discountValue: 0 },
    { discountValue: 101 }, { discountType: 'INVALID' }, { minOrderValue: -1 },
    { maxDiscount: -10 }, { usageLimit: 0 }, { perUserLimit: 1.5 },
    { badgeColor: 'invalid' }, { imageUrl: 'javascript:alert(1)' },
    { validFrom: 'invalid' }, { validFrom: '2026-10-10T00:00:00Z', validUntil: '2026-10-09T00:00:00Z' },
    { usageLimit: 10, perUserLimit: 20 }, { serviceTypes: ['INVALID'] },
  ])('rejects malformed input %j', patch => {
    expect(couponInputSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  });
  it('supports flat discounts above 100 and same-day validity', () => {
    expect(couponInputSchema.safeParse({ ...valid, discountType: 'FLAT', discountValue: 500,
      validFrom: '2026-10-10T00:00:00Z', validUntil: '2026-10-10T23:59:59Z' }).success).toBe(true);
  });
});

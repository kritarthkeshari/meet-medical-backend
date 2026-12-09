jest.mock('../../../src/modules/coupons/exclusive-coupon-notifications',()=>({notifyExclusiveCouponAssigned:jest.fn()}));
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: {
  coupon: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
  user: { findUnique: jest.fn() },
  couponRedemption: { count: jest.fn(), create: jest.fn() },
  $transaction: jest.fn(), $queryRaw: jest.fn(),
} }));

import prisma from '../../../src/utils/prisma';
import { CouponsService } from '../../../src/modules/coupons/coupons.service';

const db = prisma as any;
const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const coupon = { id: 'coupon', code: 'PERSONAL20', assignedUserId: owner,
  title: 'Personal care', description: 'Your offer', discountType: 'PERCENTAGE', discountValue: 20,
  maxDiscount: null, minOrderValue: 0, features: [], serviceTypes: [], badgeColor: null,
  validFrom: null, validUntil: null, usageLimit: null, perUserLimit: 1,
  usedCount: 0, isActive: true, redemptions: [] };

beforeEach(() => {
  jest.resetAllMocks();
  db.coupon.findUnique.mockResolvedValue({ ...coupon });
  db.coupon.findMany.mockResolvedValue([{ ...coupon }]);
  db.couponRedemption.count.mockResolvedValue(0);
  db.$transaction.mockImplementation((callback: any) => callback(db));
});

describe('exclusive coupon ownership', () => {
  it.each([undefined, other])('rejects validation for an unassigned account %s', async userId => {
    const result = await CouponsService.validate({ code: ' personal20 ', orderValue: 500, userId });
    expect(result.valid).toBe(false);
    expect(result.discount).toBe(0);
    expect(result.coupon).toBeUndefined();
  });
  it('allows the assigned user and computes the discount on the server', async () => {
    const result = await CouponsService.validate({ code: 'personal20', orderValue: 500, userId: owner });
    expect(result).toMatchObject({ valid: true, discount: 100, finalAmount: 400 });
  });
  it('preserves public coupons for other users and guests', async () => {
    db.coupon.findUnique.mockResolvedValue({ ...coupon, assignedUserId: null, perUserLimit: null });
    expect((await CouponsService.validate({ code: 'PERSONAL20', orderValue: 500 })).valid).toBe(true);
  });
  it('filters anonymous listing to public coupons at the database', async () => {
    await CouponsService.listActive({});
    expect(db.coupon.findMany.mock.calls[0][0].where.AND[0]).toEqual({ OR: [{ assignedUserId: null }] });
  });
  it('lists only the authenticated owner on the exclusive endpoint', async () => {
    await CouponsService.listActive({ userId: owner, exclusiveOnly: true });
    expect(db.coupon.findMany.mock.calls[0][0].where.AND[0]).toEqual({ assignedUserId: owner });
    expect(await CouponsService.listActive({ exclusiveOnly: true })).toEqual([]);
  });
  it('hides exhausted personal offers and rejects their use', async () => {
    db.coupon.findMany.mockResolvedValue([{ ...coupon, redemptions: [{ id: 'used' }] }]);
    expect(await CouponsService.listActive({ userId: owner, exclusiveOnly: true })).toEqual([]);
    db.couponRedemption.count.mockResolvedValue(1);
    expect((await CouponsService.validate({ code: coupon.code, orderValue: 500, userId: owner })).valid).toBe(false);
  });
  it('rejects expired offers for the owner', async () => {
    db.coupon.findUnique.mockResolvedValue({ ...coupon, validUntil: new Date('2000-01-01') });
    expect((await CouponsService.validate({ code: coupon.code, orderValue: 500, userId: owner })).valid).toBe(false);
  });
  it('rejects nonexistent or non-patient assignees before creating', async () => {
    db.user.findUnique.mockResolvedValue({ role: 'ADMIN', status: 'ACTIVE' });
    await expect(CouponsService.create({ ...coupon, assignedUserId: owner } as any)).rejects.toThrow('active patient');
    expect(db.coupon.create).not.toHaveBeenCalled();
  });
  it('retains the owner when editing offer details', async () => {
    db.user.findUnique.mockResolvedValue({ role: 'PATIENT', status: 'ACTIVE' });
    await CouponsService.update('coupon', { title: 'Updated personal offer' });
    expect(db.coupon.update.mock.calls[0][0].data.assignedUserId).toBe(owner);
  });
  it('rejects direct redemption by another user without writing', async () => {
    expect((await CouponsService.redeem({ code: coupon.code, orderValue: 500, userId: other })).valid).toBe(false);
    expect(db.couponRedemption.create).not.toHaveBeenCalled();
    expect(db.coupon.update).not.toHaveBeenCalled();
  });
  it('records a successful redemption for the assigned user', async () => {
    expect((await CouponsService.redeem({ code: coupon.code, orderValue: 500, userId: owner })).valid).toBe(true);
    expect(db.couponRedemption.create.mock.calls[0][0].data).toMatchObject({ userId: owner, couponId: coupon.id, discount: 100 });
  });
});

it('upcoming personal offers are visible privately while checkout still filters start dates',async()=>{
  await CouponsService.listActive({userId:owner,exclusiveOnly:true});
  expect(JSON.stringify(db.coupon.findMany.mock.calls[0][0].where)).not.toContain('validFrom');
  await CouponsService.listActive({userId:owner});
  expect(JSON.stringify(db.coupon.findMany.mock.calls[1][0].where)).toContain('validFrom');
});
it('an assigned future offer cannot be redeemed before its start',async()=>{
  db.coupon.findUnique.mockResolvedValue({...coupon,validFrom:new Date(Date.now()+86400000)});
  expect(await CouponsService.validate({code:coupon.code,userId:owner,orderValue:500})).toMatchObject({valid:false,message:'This coupon is not active yet'});
});

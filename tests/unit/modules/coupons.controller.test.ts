jest.mock('../../../src/modules/coupons/coupons.service', () => ({ CouponsService: {
  listActive: jest.fn().mockResolvedValue([]),
  validate: jest.fn().mockResolvedValue({ valid: false }),
  redeem: jest.fn().mockResolvedValue({ valid: false }),
} }));
import { CouponsController } from '../../../src/modules/coupons/coupons.controller';
import { CouponsService } from '../../../src/modules/coupons/coupons.service';

describe('coupon authenticated account boundaries', () => {
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() }) as any;
  const request = { user: { id: 'signed-in-user' },
    body: { userId: 'spoofed-user', code: 'PERSONAL20', orderValue: 500 },
    query: { userId: 'spoofed-user' } } as any;

  it('ignores query user IDs in exclusive listing', async () => {
    await CouponsController.listExclusive(request, response(), jest.fn());
    expect(CouponsService.listActive).toHaveBeenCalledWith({ userId: 'signed-in-user', exclusiveOnly: true });
  });
  it('uses the session in checkout listing', async () => {
    await CouponsController.listActive(request, response(), jest.fn());
    expect(CouponsService.listActive).toHaveBeenCalledWith(expect.objectContaining({ userId: 'signed-in-user' }));
  });
  it('ignores body user IDs when validating', async () => {
    await CouponsController.validate(request, response(), jest.fn());
    expect(CouponsService.validate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'signed-in-user' }));
  });
  it('ignores body user IDs when redeeming', async () => {
    await CouponsController.redeem(request, response(), jest.fn());
    expect(CouponsService.redeem).toHaveBeenCalledWith(expect.objectContaining({ userId: 'signed-in-user' }));
  });
});

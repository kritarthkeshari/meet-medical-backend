import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
const tx = { user: { create: jest.fn() }, staffProfile: { create: jest.fn() }, vendorProfile: { create: jest.fn() } };
const mockPrisma = { user: { findFirst: jest.fn() }, $transaction: jest.fn() };
jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'proof-test-secret', JWT_EXPIRES_IN: '1h' } }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn() } }));
jest.mock('../../../../src/utils/firebase', () => ({ verifyFirebaseToken: jest.fn() }));
jest.mock('../../../../src/modules/notifications/notifications.service', () => ({ NotificationsService: {} }));
import { AuthService } from '../../../../src/modules/auth/auth.service';

describe('provider account creation enforces OTP ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.$transaction.mockImplementation(async fn => fn(tx));
    tx.user.create.mockImplementation(async ({data}) => ({id: 'provider-1', ...data}));
  });
  const input = { name: 'Provider', email: 'provider@example.com', phone: '+919876543210', password: 'secret-password' };
  it('cannot enable the testing status endpoint by calling its service directly', async () => {
    await expect(AuthService.tempToggleStatus({email: 'someone@example.com', status: 'ACTIVE'})).rejects.toThrow(/disabled/);
    expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
  });
  it('also blocks public administrator creation at the service boundary', async () => {
    await expect(AuthService.register({...input, role: Role.ADMIN})).rejects.toThrow(/Administrator accounts/);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it.each(['NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'])('blocks unverified %s registration before account creation', async staffType => {
    await expect(AuthService.register({ ...input, role: Role.STAFF, staffType, isMobileVerified: true })).rejects.toThrow(/Verify your mobile/);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it.each(['LAB', 'PHARMACY'])('atomically creates a verified %s vendor account and pending profile', async businessType => {
    const registrationToken = jwt.sign({ purpose: 'PROVIDER_REGISTRATION', phone: input.phone,
      email: input.email, staffType: 'VENDOR' }, 'proof-test-secret', {expiresIn: '10m'});
    await AuthService.register({ ...input, role: Role.VENDOR, businessType, companyName: 'Care Centre', registrationToken });
    expect(tx.vendorProfile.create).toHaveBeenCalledWith({data: {userId: 'provider-1', companyName: 'Care Centre', businessType}});
    expect(tx.user.create).toHaveBeenCalledTimes(1);
  });
});

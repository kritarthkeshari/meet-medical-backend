import jwt from 'jsonwebtoken';
import { adminSessionBinding } from '../../../../src/utils/admin-session';
import { Role } from '@prisma/client';

// Mock dependencies before importing
jest.mock('../../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    patientProfile: { create: jest.fn() },
    staffProfile: { create: jest.fn() },
    $transaction: jest.fn((fn: any) => fn({
      user: { create: jest.fn().mockResolvedValue({ id: 'new-user', name: 'New', phone: '+1', role: Role.PATIENT, status: 'PENDING' }) },
      patientProfile: { create: jest.fn() },
      staffProfile: { create: jest.fn() },
    })),
  },
}));
jest.mock('../../../../src/config', () => ({
  __esModule: true,
  default: { JWT_SECRET: 'test_secret', JWT_EXPIRES_IN: '1h', NODE_ENV: 'test' },
}));
jest.mock('../../../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../../src/utils/firebase', () => ({
  verifyFirebaseToken: jest.fn(),
}));

import { AuthService } from '../../../../src/modules/auth/auth.service';
import prisma from '../../../../src/utils/prisma';
import bcrypt from 'bcryptjs';

describe('AuthService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('register', () => {
    it('should throw ConflictError if phone already exists', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ phone: '+1234567890' });
      await expect(
        AuthService.register({ phone: '+1234567890', email: 'new@test.com', name: 'Test', role: Role.PATIENT })
      ).rejects.toThrow(/phone number already exists/);
    });

    it('should throw ConflictError if email already exists', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ phone: '+999', email: 'existing@test.com' });
      await expect(
        AuthService.register({ phone: '+1111111111', email: 'existing@test.com', name: 'Test', role: Role.PATIENT })
      ).rejects.toThrow(/email address already exists/);
    });

    it('should create user with PENDING status', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
      const result = await AuthService.register({
        name: 'New Patient',
        phone: '+9876543210',
        email: 'new@test.com',
        password: 'password123',
        role: Role.PATIENT,
      });
      expect(result.user).toBeDefined();
      expect(result.user.phone).toBeDefined();
    });

    it('should hash the password', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
      const hashSpy = jest.spyOn(bcrypt, 'hash');
      await AuthService.register({
        name: 'Test',
        phone: '+1234',
        email: 'test@test.com',
        password: 'mypassword',
        role: Role.PATIENT,
      });
      expect(hashSpy).toHaveBeenCalledWith('mypassword', 10);
    });
  });

  describe('login', () => {
    it('should throw UnauthorizedError if user not found', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(AuthService.login('+0000000000', 'password')).rejects.toThrow(/Invalid credentials/);
    });

    it('should throw UnauthorizedError if user has no passwordHash', async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ id: '1', passwordHash: null });
      await expect(AuthService.login('+1234567890', 'password')).rejects.toThrow(/Invalid credentials/);
    });

    it('should throw UnauthorizedError if password does not match', async () => {
      const hash = await bcrypt.hash('correct', 10);
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ id: '1', passwordHash: hash, status: 'ACTIVE' });
      await expect(AuthService.login('+1234567890', 'wrong')).rejects.toThrow(/Invalid credentials/);
    });

    it('allows pending providers to sign in while booking eligibility still requires approval', async () => {
      const hash = await bcrypt.hash('password', 10);
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ id: '1', passwordHash: hash, role: Role.STAFF, status: 'PENDING', staffProfile: { staffType: 'NURSE', verificationStatus: 'PENDING' } });
      const session = await AuthService.login('+1234567890', 'password');
      expect(session.token).toEqual(expect.any(String));
    });

    it('should throw UnauthorizedError for INACTIVE users', async () => {
      const hash = await bcrypt.hash('password', 10);
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({ id: '1', passwordHash: hash, status: 'INACTIVE' });
      await expect(AuthService.login('+1234567890', 'password')).rejects.toThrow(/inactive/);
    });

    it('should return token and user data on successful login', async () => {
      const hash = await bcrypt.hash('password123', 10);
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({
        id: 'user-1',
        name: 'Test',
        phone: '+1234567890',
        passwordHash: hash,
        role: Role.PATIENT,
        status: 'ACTIVE',
      });

      const result = await AuthService.login('+1234567890', 'password123');
      expect(result.token).toBeDefined();
      expect(result.user.id).toBe('user-1');
      expect(result.user.role).toBe(Role.PATIENT);
    });
  });

  describe('requestOtp', () => {
    it('should throw NotFoundError if user not found', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
      await expect(AuthService.requestOtp('+0000000000')).rejects.toThrow(/No user registered/);
    });

    it('should return guidance message for existing user', async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: '1', phone: '+1234567890' });
      const result = await AuthService.requestOtp('+1234567890');
      expect(result.message).toBeDefined();
      expect(result.message).toContain('Firebase');
    });
  });
});

test('superadmin sign-in binds new tokens to the current password without exposing its hash', async () => {
  const hash = await bcrypt.hash('new-password', 10);
  const admin = { id: 'admin', name: 'Admin', phone: null, email: 'admin@example.test', role: Role.ADMIN, status: 'ACTIVE', passwordHash: hash };
  (prisma.user.findFirst as jest.Mock).mockResolvedValue(admin);
  const result = await AuthService.login(admin.email, 'new-password');
  expect(jwt.verify(result.token, 'test_secret')).toMatchObject({ adminSession: adminSessionBinding(admin) });
  expect(JSON.stringify(jwt.decode(result.token))).not.toContain(hash);
  await expect(AuthService.login(admin.email, 'old-password')).rejects.toThrow(/Invalid credentials/);
});

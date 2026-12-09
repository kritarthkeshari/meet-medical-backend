import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';

// Mock prisma before importing middleware
jest.mock('../../../src/utils/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: jest.fn(),
    },
  },
}));

// Mock config
jest.mock('../../../src/config', () => ({
  __esModule: true,
  default: {
    JWT_SECRET: 'test_jwt_secret',
    JWT_EXPIRES_IN: '1h',
    NODE_ENV: 'test',
  },
}));

import { authenticate, restrictTo } from '../../../src/middleware/auth.middleware';
import prisma from '../../../src/utils/prisma';

function createMocks(headers: Record<string, string> = {}) {
  const req = {
    headers,
    user: undefined,
  } as unknown as Request;
  const res = {} as Response;
  const next = jest.fn() as NextFunction;
  return { req, res, next };
}

describe('Auth Middleware', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('authenticate', () => {
    it('should reject requests with no Authorization header', async () => {
      const { req, res, next } = createMocks();
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401, message: expect.stringContaining('not logged in') })
      );
    });

    it('should reject requests with malformed Authorization header', async () => {
      const { req, res, next } = createMocks({ authorization: 'InvalidHeader' });
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
    });

    it('should reject requests with invalid JWT', async () => {
      const { req, res, next } = createMocks({ authorization: 'Bearer invalid_token_here' });
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401, message: expect.stringContaining('Invalid token') })
      );
    });

    it('should reject if user no longer exists', async () => {
      const token = jwt.sign({ userId: 'deleted-user', phone: '+1234567890', role: Role.PATIENT }, 'test_jwt_secret');
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);

      const { req, res, next } = createMocks({ authorization: `Bearer ${token}` });
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 401, message: expect.stringContaining('no longer exists') })
      );
    });

    it('should reject inactive users with 403', async () => {
      const token = jwt.sign({ userId: 'inactive-user', phone: '+1234567890', role: Role.PATIENT }, 'test_jwt_secret');
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        id: 'inactive-user',
        phone: '+1234567890',
        role: Role.PATIENT,
        status: 'INACTIVE',
      });

      const { req, res, next } = createMocks({ authorization: `Bearer ${token}` });
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 403, message: expect.stringContaining('inactive') })
      );
    });

    it('should populate req.user and call next() for valid token and active user', async () => {
      const token = jwt.sign({ userId: 'user-123', phone: '+1234567890', role: Role.PATIENT }, 'test_jwt_secret');
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        id: 'user-123',
        phone: '+1234567890',
        role: Role.PATIENT,
        status: 'ACTIVE',
      });

      const { req, res, next } = createMocks({ authorization: `Bearer ${token}` });
      await authenticate(req, res, next);

      expect(next).toHaveBeenCalledWith();
      expect(req.user).toEqual({
        id: 'user-123',
        phone: '+1234567890',
        role: Role.PATIENT,
      });
    });

    it.each(['P2024', 'P1001'])('forwards %s database failures without invalidating credentials', async code => {
      const token = jwt.sign({ userId: 'user-123', role: Role.PATIENT }, 'test_jwt_secret');
      const failure = Object.assign(new Error('Database unavailable'), { code });
      (prisma.user.findUnique as jest.Mock).mockRejectedValueOnce(failure);
      const { req, res, next } = createMocks({ authorization: `Bearer ${token}` });
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(failure);
      expect(req.user).toBeUndefined();
    });

    it('should reject expired tokens', async () => {
      const token = jwt.sign(
        { userId: 'user-123', phone: '+1234567890', role: Role.PATIENT },
        'test_jwt_secret',
        { expiresIn: '0s' }
      );

      // Small delay to ensure expiry
      await new Promise((r) => setTimeout(r, 50));

      const { req, res, next } = createMocks({ authorization: `Bearer ${token}` });
      await authenticate(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
    });
  });

  describe('restrictTo', () => {
    it('should allow access for permitted roles', () => {
      const middleware = restrictTo(Role.ADMIN, Role.STAFF);
      const req = { user: { id: '1', phone: '+1', role: Role.ADMIN } } as Request;
      const res = {} as Response;
      const next = jest.fn();

      middleware(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('should deny access for non-permitted roles', () => {
      const middleware = restrictTo(Role.ADMIN);
      const req = { user: { id: '1', phone: '+1', role: Role.PATIENT } } as Request;
      const res = {} as Response;
      const next = jest.fn();

      middleware(req, res, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 403, message: expect.stringContaining('permission') })
      );
    });

    it('should reject if req.user is not set', () => {
      const middleware = restrictTo(Role.ADMIN);
      const req = {} as Request;
      const res = {} as Response;
      const next = jest.fn();

      middleware(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
    });
  });
});

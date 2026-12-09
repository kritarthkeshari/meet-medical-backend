jest.mock('../../../src/modules/admin-notifications/admin-notifications.hooks', () => ({ onSystemError: jest.fn() }));
import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../../src/utils/errors';

// Mock logger and config
jest.mock('../../../src/utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
jest.mock('../../../src/config', () => ({
  __esModule: true,
  default: { NODE_ENV: 'test' },
}));

import errorHandler from '../../../src/middleware/error.middleware';

function createMocks() {
  const req = { method: 'GET', originalUrl: '/test' } as Request;
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    headersSent: false,
  } as unknown as Response;
  const next = jest.fn() as NextFunction;
  return { req, res, next };
}

describe('Error Handler Middleware', () => {
  it('should handle AppError with correct status code', () => {
    const { req, res, next } = createMocks();
    const error = new AppError('Not found', 404);
    errorHandler(error, req, res, next);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', message: 'Not found' })
    );
  });

  it('should default to 500 for generic errors', () => {
    const { req, res, next } = createMocks();
    const error = new Error('Something broke');
    errorHandler(error, req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', message: 'Something went wrong' })
    );
  });

  it.each(['P2024', 'P1001', 'P1002', 'P1008', 'P1017'])('returns 503 for %s without exposing database details', code => {
    const { req, res, next } = createMocks();
    const error = Object.assign(new Error('internal connection pool details'), { code });
    errorHandler(error, req, res, next);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'The service is temporarily busy. Please try again shortly.' });
  });

  it('should delegate to next() if headers already sent', () => {
    const { req, res, next } = createMocks();
    (res as any).headersSent = true;
    const error = new Error('test');
    errorHandler(error, req, res, next);

    expect(next).toHaveBeenCalledWith(error);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('should map different AppError subclass status codes correctly', () => {
    const { req, res, next } = createMocks();
    const error = new AppError('Forbidden', 403);
    errorHandler(error, req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

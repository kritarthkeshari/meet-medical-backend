import { Request, Response, NextFunction } from 'express';
import { validate } from '../../../src/middleware/validate.middleware';
import { z } from 'zod';

// Helper to create mock Express objects
function createMocks(body: any = {}, query: any = {}, params: any = {}) {
  const req = { body, query, params } as Request;
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  } as unknown as Response;
  const next = jest.fn() as NextFunction;
  return { req, res, next };
}

describe('Validate Middleware', () => {
  const testSchema = z.object({
    body: z.object({
      name: z.string().min(2),
      email: z.string().email(),
      age: z.number().int().min(0).optional(),
    }),
  });

  it('should call next() on valid data', async () => {
    const { req, res, next } = createMocks({ name: 'John', email: 'john@test.com' });
    await validate(testSchema)(req, res, next);
    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('should populate req.body with parsed data', async () => {
    const { req, res, next } = createMocks({ name: 'Jane', email: 'jane@test.com', age: 25 });
    await validate(testSchema)(req, res, next);
    expect(req.body.name).toBe('Jane');
    expect(req.body.age).toBe(25);
  });

  it('should return 400 for missing required fields', async () => {
    const { req, res, next } = createMocks({ name: 'X' }); // name too short, email missing
    await validate(testSchema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        message: 'Validation failed',
        errors: expect.arrayContaining([
          expect.objectContaining({ path: expect.any(String), message: expect.any(String) }),
        ]),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 400 for invalid email format', async () => {
    const { req, res, next } = createMocks({ name: 'John', email: 'not-an-email' });
    await validate(testSchema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    const jsonCall = (res.json as jest.Mock).mock.calls[0][0];
    const emailError = jsonCall.errors.find((e: any) => e.path.includes('email'));
    expect(emailError).toBeDefined();
  });

  it('should validate params when schema includes params', async () => {
    const paramSchema = z.object({
      params: z.object({
        id: z.string().uuid(),
      }),
    });

    const { req, res, next } = createMocks({}, {}, { id: 'not-a-uuid' });
    await validate(paramSchema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should pass through non-ZodError exceptions', async () => {
    const throwingSchema = {
      parseAsync: jest.fn().mockRejectedValue(new Error('unexpected error')),
    } as any;
    const { req, res, next } = createMocks();
    await validate(throwingSchema)(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

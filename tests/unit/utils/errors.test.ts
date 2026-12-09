import { AppError, BadRequestError, UnauthorizedError, ForbiddenError, NotFoundError, ConflictError, InternalServerError } from '../../../src/utils/errors';

describe('Error Utilities', () => {
  describe('AppError', () => {
    it('should set statusCode and message', () => {
      const err = new AppError('test error', 422);
      expect(err.message).toBe('test error');
      expect(err.statusCode).toBe(422);
      expect(err.isOperational).toBe(true);
    });

    it('should default isOperational to true', () => {
      const err = new AppError('test', 400);
      expect(err.isOperational).toBe(true);
    });

    it('should allow isOperational to be set to false', () => {
      const err = new AppError('critical', 500, false);
      expect(err.isOperational).toBe(false);
    });

    it('should be an instance of Error', () => {
      const err = new AppError('test', 400);
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(AppError);
    });
  });

  describe('BadRequestError', () => {
    it('should have status 400', () => {
      const err = new BadRequestError('bad input');
      expect(err.statusCode).toBe(400);
      expect(err.message).toBe('bad input');
    });

    it('should use default message', () => {
      const err = new BadRequestError();
      expect(err.message).toBe('Bad Request');
    });
  });

  describe('UnauthorizedError', () => {
    it('should have status 401', () => {
      const err = new UnauthorizedError('not logged in');
      expect(err.statusCode).toBe(401);
      expect(err.message).toBe('not logged in');
    });

    it('should use default message', () => {
      const err = new UnauthorizedError();
      expect(err.message).toBe('Unauthorized');
    });
  });

  describe('ForbiddenError', () => {
    it('should have status 403', () => {
      const err = new ForbiddenError('no permission');
      expect(err.statusCode).toBe(403);
    });
  });

  describe('NotFoundError', () => {
    it('should have status 404', () => {
      const err = new NotFoundError('not found');
      expect(err.statusCode).toBe(404);
    });
  });

  describe('ConflictError', () => {
    it('should have status 409', () => {
      const err = new ConflictError('duplicate');
      expect(err.statusCode).toBe(409);
    });
  });

  describe('InternalServerError', () => {
    it('should have status 500 and isOperational false', () => {
      const err = new InternalServerError('oops');
      expect(err.statusCode).toBe(500);
      expect(err.isOperational).toBe(false);
    });
  });
});

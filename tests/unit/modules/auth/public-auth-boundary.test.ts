import express from 'express';
import request from 'supertest';
const register = jest.fn((_req, res) => res.json({status: 'success'}));
jest.mock('../../../../src/modules/auth/auth.controller', () => ({ AuthController: {
  register: (...args: any[]) => (register as any)(...args),
  login: jest.fn(), requestOtp: jest.fn(), verifyOtp: jest.fn(), resetPassword: jest.fn(),
} }));
jest.mock('../../../../src/modules/auth/phone-otp.service', () => ({ PhoneOtpService: {} }));
import authRoutes from '../../../../src/modules/auth/auth.routes';

describe('public authentication boundaries', () => {
  const app = express();
  app.use(express.json()); app.use('/auth', authRoutes);
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode || 400).json({message: err.message}));
  beforeEach(() => jest.clearAllMocks());
  it('an unauthenticated email lookup cannot change account state or obtain a token', async () => {
    const response = await request(app).post('/auth/temp-toggle-status').send({email: 'someone@example.com', status: 'ACTIVE'});
    expect(response.status).toBe(410);
    expect(response.body.token).toBeUndefined(); expect(response.body.user).toBeUndefined();
    expect(response.body.data).toBeUndefined();
  });
  it('public registration cannot create an administrator account', async () => {
    const response = await request(app).post('/auth/register').send({name: 'Applicant', email: 'applicant@example.com',
      phone: '+919876543210', password: 'password', confirmPassword: 'password', role: 'ADMIN'});
    expect(response.status).toBe(400);
    expect(register).not.toHaveBeenCalled();
  });
});

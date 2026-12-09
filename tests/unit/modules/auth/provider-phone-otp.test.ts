import { Role } from '@prisma/client';
import jwt from 'jsonwebtoken';

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: {
  user: { findFirst: jest.fn(), findUnique: jest.fn() },
  authOtpChallenge: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() },
  $transaction: jest.fn(),
} }));
jest.mock('../../../../src/config', () => ({ __esModule: true, default: {
  JWT_SECRET: 'provider-test-secret', JWT_EXPIRES_IN: '1h',
  BSMS_USER: 'test-user', BSMS_PASSWORD: 'test-password', BSMS_URL: 'https://gateway.test/otp',
} }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), info: jest.fn() } }));
jest.mock('../../../../src/modules/providers/provider-status', () => ({ signInRefusal: jest.fn() }));

import prisma from '../../../../src/utils/prisma';
import config from '../../../../src/config';
import logger from '../../../../src/utils/logger';
import { PhoneOtpService } from '../../../../src/modules/auth/phone-otp.service';
import { signInRefusal } from '../../../../src/modules/providers/provider-status';
import { providerPhoneOtpVerifySchema } from '../../../../src/modules/auth/auth.schema';

describe('Provider WhatsApp login', () => {
  let challenge: any;
  let sentCode: string;
  let user: any;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    config.LOG_PROVIDER_REGISTRATION_OTP = false;
    config.LOG_USER_LOGIN_OTP = false;
    config.USER_LOGIN_OTP_LOG_FALLBACK = false;
    config.LOG_WHATSAPP_GATEWAY_RESPONSE = false;
    challenge = null;
    user = { id: 'provider-1', name: 'Provider', email: 'doctor@test.com',
      phone: '+919876543210', role: Role.STAFF, status: 'ACTIVE',
      staffProfile: { id: 'staff-1', staffType: 'DOCTOR', verificationStatus: 'APPROVED' } };
    (signInRefusal as jest.Mock).mockResolvedValue(null);
    (prisma.user.findFirst as jest.Mock).mockImplementation(async () => user);
    (prisma.user.findUnique as jest.Mock).mockImplementation(async () => user);
    (prisma.authOtpChallenge.findUnique as jest.Mock).mockImplementation(async () => challenge);
    (prisma.authOtpChallenge.create as jest.Mock).mockImplementation(async ({ data }) => { challenge = { ...data }; return challenge; });
    (prisma.authOtpChallenge.updateMany as jest.Mock).mockImplementation(async ({ data }) => {
      if (data.attempts) challenge.attempts++;
      else challenge = { ...challenge, ...data };
      return { count: 1 };
    });
    (prisma.authOtpChallenge.deleteMany as jest.Mock).mockImplementation(async () => {
      const count = challenge ? 1 : 0; challenge = null; return { count };
    });
    (prisma.$transaction as jest.Mock).mockImplementation(async fn => fn(prisma));
    global.fetch = jest.fn(async (_url, init) => {
      const form = init!.body as URLSearchParams;
      sentCode = form.get('Params')!;
      expect(form.get('priority')).toBe('wa');
      expect(form.get('phone')).toBe('9876543210');
      return { status: 200, text: async () => 'S.123456' } as Response;
    });
  });
  afterAll(() => { global.fetch = originalFetch; });

  it('requests and verifies phone-only signup without email or password', async () => {
    user = null;
    const requested = await PhoneOtpService.requestSignup({
      name: ' Hema ', phone: '9876543210', role: Role.PATIENT,
    });
    expect(challenge.signupData).toEqual({ name: 'Hema', email: null, passwordHash: null });
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    const createUser = jest.fn().mockResolvedValue({ id: 'patient-1',
      name: 'Hema', phone: '+919876543210', email: null, role: Role.PATIENT });
    const createProfile = jest.fn().mockResolvedValue({});
    (prisma.$transaction as jest.Mock).mockImplementation(async fn => fn({
      authOtpChallenge: prisma.authOtpChallenge,
      user: { findFirst: prisma.user.findFirst, create: createUser },
      patientProfile: { create: createProfile },
    }));
    const result = await PhoneOtpService.verify('9876543210', sentCode, requested.challengeId, 'SIGNUP');
    expect(result.user.id).toBe('patient-1');
    expect(createUser).toHaveBeenCalledWith({ data: expect.objectContaining({
      email: null, passwordHash: null, role: Role.PATIENT,
    }) });
    expect(prisma.user.findFirst).toHaveBeenLastCalledWith({ where: { OR: [
      { phone: '+919876543210' }, { phone: '9876543210' },
    ] } });
    expect(createProfile).toHaveBeenCalledWith({ data: { userId: 'patient-1' } });
  });

  async function request() {
    return PhoneOtpService.requestProviderLogin('9876543210');
  }

  it('logs the complete gateway response and status without outgoing credentials', async () => {
    config.LOG_WHATSAPP_GATEWAY_RESPONSE = true;
    const body = JSON.stringify({status:'success',providerDetails:'x'.repeat(5000),message:'Queued\nfor delivery'});
    (global.fetch as jest.Mock).mockResolvedValue({status:200,statusText:'OK',headers:new Headers({'content-type':'application/json'}),text:async()=>body});
    const result = await request();
    const line = (logger.info as jest.Mock).mock.calls[0][0] as string;
    expect(line).toContain('[WHATSAPP_OTP_GATEWAY_RESPONSE]');
    const logged = JSON.parse(line.slice(line.indexOf('{')));
    expect(logged).toMatchObject({challengeId:result.challengeId,phone:'******3210',httpStatus:200,statusText:'OK',contentType:'application/json',body});
    expect(line).not.toContain('test-password');
    expect(line).not.toContain('test-user');
  });
  it('logs failed gateway response before returning the classified delivery error', async () => {
    config.LOG_WHATSAPP_GATEWAY_RESPONSE = true;
    const body = 'API quota limit exceeded\nBalance: 0';
    (global.fetch as jest.Mock).mockResolvedValue({status:429,statusText:'Too Many Requests',text:async()=>body});
    await expect(request()).rejects.toThrow(/quota/);
    const line = (logger.info as jest.Mock).mock.calls[0][0] as string;
    expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({httpStatus:429,body});
  });
  it('can disable full response logging', async () => {
    await request();
    expect(logger.info).not.toHaveBeenCalled();
  });
  it('distinguishes a connection failure from a provider response', async () => {
    config.LOG_WHATSAPP_GATEWAY_RESPONSE = true;
    (global.fetch as jest.Mock).mockRejectedValue(new TypeError('Network failure'));
    await expect(request()).rejects.toThrow(/could not be delivered/);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[WHATSAPP_OTP_GATEWAY_NO_RESPONSE]'));
  });

  it('logs the delivered provider registration code only when enabled', async () => {
    config.LOG_PROVIDER_REGISTRATION_OTP = true;
    user = null;
    const result = await PhoneOtpService.requestProviderRegistration('9876543210', 'new@test.com', 'DOCTOR');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`otp=${sentCode}`));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('phone=******3210'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`challengeId=${result.challengeId}`));
    expect(result).not.toHaveProperty('code');
    expect(result).not.toHaveProperty('otp');
  });
  it('keeps registration codes out of logs by default', async () => {
    user = null;
    await PhoneOtpService.requestProviderRegistration('9876543210', 'new@test.com', 'NURSE');
    expect(logger.warn).not.toHaveBeenCalled();
  });
  it('does not log provider login codes even with test logging enabled', async () => {
    config.LOG_PROVIDER_REGISTRATION_OTP = true;
    await request();
    expect(logger.warn).not.toHaveBeenCalled();
  });
  it('does not log unusable codes when registration delivery fails', async () => {
    config.LOG_PROVIDER_REGISTRATION_OTP = true;
    user = null;
    (global.fetch as jest.Mock).mockResolvedValue({status:500,text:async()=> 'error'});
    await expect(PhoneOtpService.requestProviderRegistration('9876543210','new@test.com','NURSE')).rejects.toThrow(/could not be delivered/);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('otp='));
    expect(challenge).toBeNull();
  });

  it('logs only the patient login OTP when temporary logging is enabled', async () => {
    user.role = Role.PATIENT;
    config.LOG_USER_LOGIN_OTP = true;
    const result = await PhoneOtpService.requestLogin(user.phone);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`[USER_LOGIN_OTP_TEMP] phone=******3210 otp=${sentCode}`));
    expect(result).not.toHaveProperty('otp');
    expect(result).not.toHaveProperty('code');
    expect(JSON.stringify(result)).not.toContain(sentCode);
  });
  it('keeps a failed patient delivery verifiable only with both temporary flags enabled', async () => {
    user.role = Role.PATIENT;
    config.LOG_USER_LOGIN_OTP = true;
    config.USER_LOGIN_OTP_LOG_FALLBACK = true;
    (global.fetch as jest.Mock).mockImplementation(async (_url, init) => {
      sentCode = (init.body as URLSearchParams).get('Params')!;
      return {status:200,text:async()=> 'API quota limit exceeded'};
    });
    const result = await PhoneOtpService.requestLogin(user.phone);
    expect(result.message).toContain('quota');
    expect(result.message).not.toContain('sent on WhatsApp');
    expect(challenge).not.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('delivery=FAILED_LOG_FALLBACK'));
    const session = await PhoneOtpService.verify(user.phone, sentCode, result.challengeId, 'LOGIN');
    expect(session.user.id).toBe(user.id);
    await expect(PhoneOtpService.verify(user.phone, sentCode, result.challengeId, 'LOGIN')).rejects.toThrow(/expired/);
  });
  it('fails delivery normally when only logging is enabled', async () => {
    user.role = Role.PATIENT;
    config.LOG_USER_LOGIN_OTP = true;
    (global.fetch as jest.Mock).mockResolvedValue({status:200,text:async()=> 'Insufficient balance'});
    await expect(PhoneOtpService.requestLogin(user.phone)).rejects.toThrow(/quota or credits/);
    expect(challenge).toBeNull();
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('otp='));
  });
  it('never enables provider login fallback with the patient flags', async () => {
    config.LOG_USER_LOGIN_OTP = true;
    config.USER_LOGIN_OTP_LOG_FALLBACK = true;
    (global.fetch as jest.Mock).mockResolvedValue({status:429,text:async()=> 'Too many requests'});
    await expect(request()).rejects.toThrow(/rate-limiting/);
    expect(challenge).toBeNull();
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('otp='));
  });

  it('uses the real gateway and returns a doctor session with routing metadata', async () => {
    const result = await request();
    expect(sentCode).toMatch(/^\d{6}$/);
    expect(challenge.codeHash).not.toBe(sentCode);
    expect(result).not.toHaveProperty('code');
    const session = await PhoneOtpService.verifyProviderLogin('+919876543210', sentCode, result.challengeId);
    expect(session.user.staffProfile?.verificationStatus).toBe('APPROVED');
    expect(session.user.staffType).toBe('DOCTOR');
    expect(session.user).not.toHaveProperty('passwordHash');
    expect(jwt.verify(session.token, 'provider-test-secret')).toMatchObject({ userId: 'provider-1', role: 'STAFF' });
    await expect(PhoneOtpService.verifyProviderLogin(user.phone, sentCode, result.challengeId)).rejects.toThrow(/expired/);
  });

  it.each(['NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'])('preserves %s provider routing', async staffType => {
    user.staffProfile.staffType = staffType;
    user.staffProfile.verificationStatus = 'PENDING';
    const result = await request();
    const session = await PhoneOtpService.verifyProviderLogin(user.phone, sentCode, result.challengeId);
    expect(session.user.staffType).toBe(staffType);
    expect(session.user.staffProfile?.verificationStatus).toBe('PENDING');
  });

  it('routes pharmacy vendors with their actual approval status', async () => {
    user.role = Role.VENDOR; user.staffProfile = null;
    user.vendorProfile = { id: 'vendor-1', businessType: 'PHARMACY', approvalStatus: 'APPROVED', walletBalance: '0' };
    const result = await request();
    const session = await PhoneOtpService.verifyProviderLogin(user.phone, sentCode, result.challengeId);
    expect(session.user.role).toBe('PHARMACY');
    expect(session.user.staffProfile?.verificationStatus).toBe('APPROVED');
    expect(jwt.verify(session.token, 'provider-test-secret')).toMatchObject({ role: 'VENDOR' });
  });

  it.each([Role.PATIENT, Role.ADMIN, Role.SUPPORT_AGENT])('rejects %s accounts before sending', async role => {
    user.role = role;
    await expect(request()).rejects.toThrow(/No provider account/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('enforces resend cooldown and replaces old challenges after cooldown', async () => {
    const first = await request();
    await expect(request()).rejects.toThrow(/wait/);
    challenge.resendAfter = new Date(0);
    const second = await request();
    expect(second.challengeId).not.toBe(first.challengeId);
    await expect(PhoneOtpService.verifyProviderLogin(user.phone, sentCode, first.challengeId)).rejects.toThrow(/expired/);
  });

  it('rejects incorrect codes and locks out after five attempts', async () => {
    const result = await request();
    const wrong = sentCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      await expect(PhoneOtpService.verifyProviderLogin(user.phone, wrong, result.challengeId)).rejects.toThrow(/Incorrect/);
    }
    await expect(PhoneOtpService.verifyProviderLogin(user.phone, sentCode, result.challengeId)).rejects.toThrow(/expired/);
  });

  it('rejects expired codes', async () => {
    const result = await request(); challenge.expiresAt = new Date(0);
    await expect(PhoneOtpService.verifyProviderLogin(user.phone, sentCode, result.challengeId)).rejects.toThrow(/expired/);
  });

  it('rechecks account suspension before issuing a session', async () => {
    const result = await request();
    (signInRefusal as jest.Mock).mockResolvedValue('Your account is suspended.');
    await expect(PhoneOtpService.verifyProviderLogin(user.phone, sentCode, result.challengeId)).rejects.toThrow(/suspended/);
  });

  it('does not leave a usable challenge on gateway failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ status: 500, text: async () => 'error' });
    await expect(request()).rejects.toThrow(/could not be delivered/);
    expect(challenge).toBeNull();
  });

  it('accepts six digits only at the API boundary', () => {
    expect(() => providerPhoneOtpVerifySchema.parse({ body: {
      phone: '9876543210', code: '1234', challengeId: '11111111-1111-4111-8111-111111111111',
    } })).toThrow();
  });
  it.each(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER', 'VENDOR'])(
    'verifies real registration codes and binds %s proof to identity', async staffType => {
      user = null;
      const requested = await PhoneOtpService.requestProviderRegistration('9876543210', 'New@Test.com', staffType);
      expect(sentCode).toMatch(/^\d{6}$/);
      const verified = await PhoneOtpService.verifyProviderRegistration('9876543210', 'new@test.com', staffType, sentCode, requested.challengeId);
      expect(challenge).toBeNull();
      expect(await PhoneOtpService.registrationIdentity('9876543210', 'NEW@test.com', verified.registrationToken, staffType))
        .toEqual({ phone: '+919876543210', email: 'new@test.com' });
      await expect(PhoneOtpService.registrationIdentity('9876543211', 'new@test.com', verified.registrationToken, staffType)).rejects.toThrow(/does not match/);
      await expect(PhoneOtpService.registrationIdentity('9876543210', 'changed@test.com', verified.registrationToken, staffType)).rejects.toThrow(/does not match/);
      await expect(PhoneOtpService.registrationIdentity('9876543210', 'new@test.com', verified.registrationToken, 'OTHER')).rejects.toThrow(/does not match/);
    });
  it('rejects existing email or phone before sending any registration code', async () => {
    await expect(PhoneOtpService.requestProviderRegistration('9876543210', 'doctor@test.com', 'DOCTOR')).rejects.toThrow(/already registered/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({where: {OR: [
      {phone: {in: ['+919876543210', '9876543210', '919876543210']}},
      {email: {equals: 'doctor@test.com', mode: 'insensitive'}},
    ]}}));
  });
  it('rejects demo codes, expired codes and fabricated verification flags', async () => {
    user = null;
    const requested = await PhoneOtpService.requestProviderRegistration('9876543210', 'new@test.com', 'NURSE');
    await expect(PhoneOtpService.verifyProviderRegistration('9876543210', 'new@test.com', 'NURSE', '1234', requested.challengeId)).rejects.toThrow(/Incorrect/);
    challenge.expiresAt = new Date(0);
    await expect(PhoneOtpService.verifyProviderRegistration('9876543210', 'new@test.com', 'NURSE', sentCode, requested.challengeId)).rejects.toThrow(/expired/);
    await expect(PhoneOtpService.registrationIdentity('9876543210', 'new@test.com', undefined, 'NURSE')).rejects.toThrow(/Verify your mobile/);
  });
  it('checks uniqueness again at account creation after successful verification', async () => {
    user = null;
    const requested = await PhoneOtpService.requestProviderRegistration('9876543210', 'new@test.com', 'DOCTOR');
    const verified = await PhoneOtpService.verifyProviderRegistration('9876543210', 'new@test.com', 'DOCTOR', sentCode, requested.challengeId);
    user = {phone: '+919876543210'};
    await expect(PhoneOtpService.registrationIdentity('9876543210', 'new@test.com', verified.registrationToken, 'DOCTOR')).rejects.toThrow(/already registered/);
  });

});

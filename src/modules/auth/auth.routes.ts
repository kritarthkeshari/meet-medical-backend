import { Router } from 'express';
import { AuthController } from './auth.controller';
import { validate } from '../../middleware/validate.middleware';
import {
  registerSchema,
  loginSchema,
  requestOtpSchema,
  verifyOtpSchema,
  resetPasswordSchema
} from './auth.schema';
import { phoneOtpLoginRequestSchema, phoneOtpSignupRequestSchema, phoneOtpVerifySchema,
  providerPhoneOtpRequestSchema, providerPhoneOtpVerifySchema } from './auth.schema';
import { PhoneOtpService } from './phone-otp.service';
import { providerRegistrationOtpRequestSchema, providerRegistrationOtpVerifySchema } from './auth.schema';
import { Role } from '@prisma/client';
import { rateLimit } from 'express-rate-limit';

const router = Router();
const otpRequestLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10,
  standardHeaders: 'draft-7', legacyHeaders: false,
  message: { status: 'error', message: 'Too many code requests. Please try again later.' } });
const otpVerifyLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30,
  standardHeaders: 'draft-7', legacyHeaders: false,
  message: { status: 'error', message: 'Too many verification attempts. Please try again later.' } });

router.post('/provider-phone-otp/login/request', otpRequestLimit, validate(providerPhoneOtpRequestSchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.requestProviderLogin(req.body.phone) }); }
  catch (error) { next(error); }
});
router.post('/provider-phone-otp/registration/request', otpRequestLimit, validate(providerRegistrationOtpRequestSchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.requestProviderRegistration(req.body.phone, req.body.email, req.body.staffType) }); }
  catch (error) { next(error); }
});
router.post('/provider-phone-otp/registration/verify', otpVerifyLimit, validate(providerRegistrationOtpVerifySchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.verifyProviderRegistration(req.body.phone, req.body.email, req.body.staffType, req.body.code, req.body.challengeId) }); }
  catch (error) { next(error); }
});
router.post('/provider-phone-otp/login/verify', otpVerifyLimit, validate(providerPhoneOtpVerifySchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.verifyProviderLogin(req.body.phone, req.body.code, req.body.challengeId) }); }
  catch (error) { next(error); }
});

router.post('/phone-otp/login/request', otpRequestLimit, validate(phoneOtpLoginRequestSchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.requestLogin(req.body.phone, req.body.role as Role) }); }
  catch (error) { next(error); }
});
router.post('/phone-otp/signup/request', otpRequestLimit, validate(phoneOtpSignupRequestSchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.requestSignup(req.body) }); }
  catch (error) { next(error); }
});
router.post('/phone-otp/signup/resend', otpRequestLimit, validate(phoneOtpLoginRequestSchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.resendSignup(req.body.phone) }); }
  catch (error) { next(error); }
});
router.post('/phone-otp/login/verify', otpVerifyLimit, validate(phoneOtpVerifySchema), async (req, res, next) => {
  try { res.json({ status: 'success', data: await PhoneOtpService.verify(req.body.phone, req.body.code, req.body.challengeId, 'LOGIN', req.body.role as Role) }); }
  catch (error) { next(error); }
});
router.post('/phone-otp/signup/verify', otpVerifyLimit, validate(phoneOtpVerifySchema), async (req, res, next) => {
  try { res.status(201).json({ status: 'success', data: await PhoneOtpService.verify(req.body.phone, req.body.code, req.body.challengeId, 'SIGNUP', req.body.role as Role) }); }
  catch (error) { next(error); }
});

router.post('/register', validate(registerSchema), AuthController.register);
router.post('/login', validate(loginSchema), AuthController.login);
router.post('/otp/request', validate(requestOtpSchema), AuthController.requestOtp);
router.post('/otp/verify', validate(verifyOtpSchema), AuthController.verifyOtp);
router.post('/reset-password', validate(resetPasswordSchema), AuthController.resetPassword);

// Never allow an email/phone lookup to change account state without authentication.
router.post('/temp-toggle-status', (_req, res) => {
  res.status(410).json({ status: 'error', message: 'This testing endpoint is disabled. Use authenticated sign in or verified OTP.' });
});

export default router;

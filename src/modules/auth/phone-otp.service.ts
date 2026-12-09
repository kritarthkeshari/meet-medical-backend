import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { Role } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import logger from '../../utils/logger';
import { AppError, BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from '../../utils/errors';
import { signInRefusal } from '../providers/provider-status';
import jwt from 'jsonwebtoken';
import { parseGatewayResponse, gatewayFailureMessage } from './bhash-response';
import { onPatientSignedIn } from '../crm/lead-capture.service';

type Purpose = 'LOGIN' | 'SIGNUP' | 'PROVIDER_REGISTRATION';
type Signup = { name: string; email?: string; password?: string; role: Role; staffType?: string };

export function normalizeIndianPhone(value: string): { digits: string; stored: string } {
  const input = value.trim();
  const digits = input.startsWith('+91') ? input.slice(3) : input;
  if (!/^[6-9]\d{9}$/.test(digits)) throw new BadRequestError('Enter a valid 10-digit Indian mobile number.');
  return { digits, stored: `+91${digits}` };
}

function hashCode(id: string, phone: string, code: string): string {
  return createHmac('sha256', config.JWT_SECRET).update(`${id}:${phone}:${code}`).digest('hex');
}

async function deliverOtp(digits: string, code: string, challengeId: string): Promise<void> {
  if (!config.BSMS_USER || !config.BSMS_PASSWORD) throw new AppError('WhatsApp OTP is not configured.', 503);
  const url = new URL(config.BSMS_URL);
  if (url.protocol !== 'https:') throw new AppError('WhatsApp OTP requires a secure HTTPS gateway.', 503);
  const form = new URLSearchParams({
    user: config.BSMS_USER, pass: config.BSMS_PASSWORD, sender: 'BUZWAP',
    phone: digits, text: 'doc_otp', priority: 'wa', stype: 'auth', Params: code,
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form, redirect: 'error', signal: controller.signal,
    });
    const body = await response.text();
    if (config.LOG_WHATSAPP_GATEWAY_RESPONSE) {
      // One JSON record retains the entire response, including newlines, without
      // truncation or logging the outgoing credentials and request payload.
      logger.info(`[WHATSAPP_OTP_GATEWAY_RESPONSE] ${JSON.stringify({
        challengeId,
        phone: `******${digits.slice(-4)}`,
        httpStatus: response.status,
        statusText: response.statusText ?? '',
        contentType: response.headers?.get('content-type') ?? null,
        durationMs: Date.now() - startedAt,
        body,
      })}`);
    }
    if (!parseGatewayResponse(response.status, body)) {
      throw new AppError(gatewayFailureMessage(response.status, body), 502);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (config.LOG_WHATSAPP_GATEWAY_RESPONSE) {
      logger.warn(`[WHATSAPP_OTP_GATEWAY_NO_RESPONSE] ${JSON.stringify({
        challengeId, phone: `******${digits.slice(-4)}`,
        errorType: error instanceof Error ? error.name : 'UnknownError',
        durationMs: Date.now() - startedAt,
      })}`);
    }
    throw new AppError('WhatsApp OTP could not be delivered. Please try again.', 502);
  } finally {
    clearTimeout(timeout);
  }
}

async function findPhoneUser(stored: string, digits: string) {
  return prisma.user.findFirst({
    where: { OR: [{ phone: stored }, { phone: digits }] },
    include: { staffProfile: { select: { staffType: true } } },
  });
}

export class PhoneOtpService {
  static async registrationIdentity(phone: string, email: string, registrationToken: string | undefined, staffType: string) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const normalizedEmail = email.trim().toLowerCase();
    let proof: any;
    try { proof = jwt.verify(registrationToken || '', config.JWT_SECRET); }
    catch { throw new BadRequestError('Verify your mobile number before registering.'); }
    if (proof.purpose !== 'PROVIDER_REGISTRATION' || proof.phone !== stored ||
        proof.email !== normalizedEmail || proof.staffType !== staffType) {
      throw new BadRequestError('Mobile verification does not match these registration details. Verify again.');
    }
    await this.assertRegistrationUnique(stored, digits, normalizedEmail);
    return { phone: stored, email: normalizedEmail };
  }

  private static async assertRegistrationUnique(stored: string, digits: string, email: string) {
    const duplicate = await prisma.user.findFirst({ where: { OR: [
      { phone: { in: [stored, digits, `91${digits}`] } },
      { email: { equals: email, mode: 'insensitive' } },
    ] } });
    if (duplicate) throw new ConflictError('This mobile number or email is already registered. Please sign in instead.');
  }

  static async requestProviderRegistration(phone: string, email: string, staffType: string) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const normalizedEmail = email.trim().toLowerCase();
    await this.assertRegistrationUnique(stored, digits, normalizedEmail);
    const role = ['LAB', 'PHARMACY', 'VENDOR'].includes(staffType) ? Role.VENDOR : Role.STAFF;
    const { challengeId } = await this.issue(stored, digits, 'PROVIDER_REGISTRATION', role,
      { email: normalizedEmail, staffType } as any);
    return { challengeId, message: 'Verification code sent on WhatsApp.' };
  }

  static async verifyProviderRegistration(phone: string, email: string, staffType: string, code: string, challengeId: string) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const normalizedEmail = email.trim().toLowerCase();
    const challenge = await prisma.authOtpChallenge.findUnique({ where: {
      phone_purpose: { phone: stored, purpose: 'PROVIDER_REGISTRATION' },
    } });
    const payload = challenge?.signupData as { email: string; staffType: string } | null;
    if (!challenge || challenge.id !== challengeId || challenge.expiresAt <= new Date() || challenge.attempts >= 5 ||
        payload?.email !== normalizedEmail || payload.staffType !== staffType) {
      throw new BadRequestError('Code expired or details changed. Request a new code.');
    }
    if (!timingSafeEqual(Buffer.from(challenge.codeHash, 'hex'), Buffer.from(hashCode(challenge.id, stored, code), 'hex'))) {
      await prisma.authOtpChallenge.updateMany({ where: { id: challenge.id, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
      throw new BadRequestError('Incorrect verification code.');
    }
    await this.assertRegistrationUnique(stored, digits, normalizedEmail);
    const consumed = await prisma.authOtpChallenge.deleteMany({ where: { id: challenge.id,
      expiresAt: { gt: new Date() }, attempts: { lt: 5 } } });
    if (!consumed.count) throw new BadRequestError('Code expired or already used.');
    const registrationToken = jwt.sign({ purpose: 'PROVIDER_REGISTRATION', phone: stored,
      email: normalizedEmail, staffType }, config.JWT_SECRET, { expiresIn: '10m' });
    return { registrationToken, expiresIn: 600 };
  }
  // Infer the provider role from the registered account, never from the client.
  static async requestProviderLogin(phone: string) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const user = await findPhoneUser(stored, digits);
    if (!user || (user.role !== Role.STAFF && user.role !== Role.VENDOR)) {
      throw new NotFoundError('No provider account exists with this mobile number.');
    }
    return this.requestLogin(phone, user.role);
  }

  static async verifyProviderLogin(phone: string, code: string, challengeId: string) {
    const { stored } = normalizeIndianPhone(phone);
    const challenge = await prisma.authOtpChallenge.findUnique({
      where: { phone_purpose: { phone: stored, purpose: 'LOGIN' } },
    });
    if (!challenge || challenge.id !== challengeId ||
        (challenge.role !== Role.STAFF && challenge.role !== Role.VENDOR)) {
      throw new BadRequestError('Code expired or unavailable. Request a new code.');
    }
    const session = await this.verify(phone, code, challengeId, 'LOGIN', challenge.role);
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      include: {
        staffProfile: { include: { doctorProfile: { select: {
          id: true, staffProfileId: true, specialityId: true, experienceYears: true,
          medicalCouncilRegNo: true, clinicName: true, consultationVideo: true,
          consultationHome: true, workingHoursStart: true, workingHoursEnd: true,
          slotDurationMinutes: true,
        } } } },
        vendorProfile: true,
      },
    });
    if (!user || user.role !== challenge.role) throw new UnauthorizedError('Provider account unavailable.');
    const refusal = await signInRefusal(user);
    if (refusal) throw new UnauthorizedError(refusal);
    const vendor = user.vendorProfile;
    const staffType = user.staffProfile?.staffType ??
      (vendor?.businessType?.toUpperCase().includes('PHARMACY') ? 'PHARMACY' : null);
    return { token: session.token, user: {
      id: user.id, name: user.name, email: user.email, phone: user.phone,
      role: user.role === Role.VENDOR && staffType === 'PHARMACY' ? 'PHARMACY' : user.role,
      status: user.status, staffType,
      staffProfile: user.staffProfile ?? (vendor ? {
        id: vendor.id, userId: user.id, staffType: staffType ?? 'VENDOR',
        verificationStatus: vendor.approvalStatus, walletBalance: vendor.walletBalance,
      } : null),
    } };
  }

  static async requestLogin(phone: string, role: Role = Role.PATIENT) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const user = await findPhoneUser(stored, digits);
    if (!user || user.role !== role) throw new NotFoundError('No account exists with this phone number.');
    const refusal = await signInRefusal(user);
    if (refusal) throw new UnauthorizedError(refusal);
    const { challengeId, deliveryWarning } = await this.issue(stored, digits, 'LOGIN', role);
    return { message: deliveryWarning ?? 'Verification code sent on WhatsApp.', challengeId };
  }

  static async requestSignup(input: Signup & { phone: string }) {
    const { digits, stored } = normalizeIndianPhone(input.phone);
    const email = input.email?.trim().toLowerCase() || null;
    if (await findPhoneUser(stored, digits)) throw new ConflictError('A user with this phone number already exists.');
    if (email && await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } })) {
      throw new ConflictError('A user with this email address already exists.');
    }
    if (input.role !== Role.PATIENT) throw new BadRequestError('Provider registration is not enabled on this endpoint.');
    const signupData = { name: input.name.trim(), email,
      passwordHash: input.password ? await bcrypt.hash(input.password, 10) : null };
    const { challengeId } = await this.issue(stored, digits, 'SIGNUP', input.role, signupData);
    return { message: 'Verification code sent on WhatsApp. Your account will be created after verification.', challengeId };
  }

  static async resendSignup(phone: string) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const challenge = await prisma.authOtpChallenge.findUnique({ where: { phone_purpose: { phone: stored, purpose: 'SIGNUP' } } });
    if (!challenge || !challenge.signupData || challenge.expiresAt <= new Date()) {
      throw new BadRequestError('Signup session expired. Please start again.');
    }
    const { challengeId } = await this.issue(stored, digits, 'SIGNUP', Role.PATIENT, challenge.signupData as object);
    return { message: 'Verification code sent again on WhatsApp.', challengeId };
  }

  // Demo login for app-store review: a single configured number logs in with a
  // fixed OTP and no WhatsApp is sent. Active only when both env vars are set.
  private static isTestLogin(stored: string): boolean {
    if (!config.TEST_LOGIN_PHONE || !config.TEST_LOGIN_OTP) return false;
    try {
      return normalizeIndianPhone(config.TEST_LOGIN_PHONE).stored === stored;
    } catch {
      return false;
    }
  }

  private static async issue(stored: string, digits: string, purpose: Purpose, role: Role, signupData?: object) {
    const now = new Date();
    const existing = await prisma.authOtpChallenge.findUnique({ where: { phone_purpose: { phone: stored, purpose } } });
    if (existing && existing.resendAfter > now) throw new AppError('Please wait before requesting another code.', 429);
    const isTest = this.isTestLogin(stored);
    const code = isTest ? config.TEST_LOGIN_OTP! : randomInt(0, 1000000).toString().padStart(6, '0');
    const id = randomUUID();
    const data = {
      id, phone: stored, purpose, role, codeHash: hashCode(id, stored, code),
      signupData: signupData ?? undefined,
      expiresAt: new Date(now.getTime() + 5 * 60_000),
      resendAfter: new Date(now.getTime() + 60_000), attempts: 0,
    };
    if (existing) {
      const changed = await prisma.authOtpChallenge.updateMany({ where: { id: existing.id, resendAfter: { lte: now } }, data });
      if (!changed.count) throw new AppError('Please wait before requesting another code.', 429);
    } else {
      try { await prisma.authOtpChallenge.create({ data }); }
      catch { throw new AppError('Please wait before requesting another code.', 429); }
    }
    if (isTest) {
      // Demo account: the challenge is stored with the fixed code's hash, so the
      // normal verify() path accepts it. No WhatsApp message is sent.
      logger.warn(`[TEST_LOGIN_BYPASS] purpose=${purpose} role=${role} phone=******${digits.slice(-4)} challengeId=${id}`);
      return { challengeId: id, deliveryWarning: undefined };
    }
    const userLoginLogging = purpose === 'LOGIN' && role === Role.PATIENT && config.LOG_USER_LOGIN_OTP;
    let deliveryWarning: string | undefined;
    try { await deliverOtp(digits, code, id); }
    catch (error) {
      const message = error instanceof AppError ? error.message : 'WhatsApp OTP delivery failed.';
      logger.warn(`[OTP_DELIVERY_FAILED] purpose=${purpose} role=${role} phone=******${digits.slice(-4)} reason=${message}`);
      if (userLoginLogging && config.USER_LOGIN_OTP_LOG_FALLBACK) {
        deliveryWarning = `${message} Please contact support for a temporary login code. It expires in 5 minutes.`;
      } else {
        await prisma.authOtpChallenge.deleteMany({ where: { id } });
        throw error;
      }
    }
    if (userLoginLogging) {
      logger.warn(`[USER_LOGIN_OTP_TEMP] phone=******${digits.slice(-4)} otp=${code} expiresAt=${data.expiresAt.toISOString()} challengeId=${id} delivery=${deliveryWarning ? 'FAILED_LOG_FALLBACK' : 'QUEUED'}`);
    }
    if (purpose === 'PROVIDER_REGISTRATION' && config.LOG_PROVIDER_REGISTRATION_OTP) {
      const staffType = (signupData as { staffType?: string } | undefined)?.staffType ?? role;
      logger.warn(`[PROVIDER_REGISTRATION_OTP_TEST] role=${staffType} phone=******${digits.slice(-4)} otp=${code} expiresAt=${data.expiresAt.toISOString()} challengeId=${id}`);
    }
    return { challengeId: id, deliveryWarning };
  }

  static async verify(phone: string, code: string, challengeId: string, purpose: Purpose, role: Role = Role.PATIENT) {
    const { digits, stored } = normalizeIndianPhone(phone);
    const challenge = await prisma.authOtpChallenge.findUnique({ where: { phone_purpose: { phone: stored, purpose } } });
    if (!challenge || challenge.id !== challengeId || challenge.role !== role || challenge.expiresAt <= new Date() || challenge.attempts >= 5) {
      throw new BadRequestError('Code expired or unavailable. Request a new code.');
    }
    const expected = Buffer.from(challenge.codeHash, 'hex');
    const actual = Buffer.from(hashCode(challenge.id, stored, code), 'hex');
    if (!timingSafeEqual(expected, actual)) {
      await prisma.authOtpChallenge.updateMany({ where: { id: challenge.id, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
      throw new BadRequestError('Incorrect verification code.');
    }
    let user;
    try {
      user = await prisma.$transaction(async tx => {
      const consumed = await tx.authOtpChallenge.deleteMany({
        where: { id: challenge.id, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
      });
      if (!consumed.count) throw new BadRequestError('Code expired or already used.');
      if (purpose === 'LOGIN') {
        const existing = await tx.user.findFirst({ where: { OR: [{ phone: stored }, { phone: digits }] } });
        if (!existing || existing.role !== role) throw new NotFoundError('No account exists with this phone number.');
        return existing;
      }
      const payload = challenge.signupData as { name: string; email: string | null; passwordHash: string | null } | null;
      if (!payload) throw new BadRequestError('Signup session unavailable. Start again.');
      const duplicate = await tx.user.findFirst({ where: { OR: [
        { phone: stored }, { phone: digits },
        ...(payload.email ? [{ email: { equals: payload.email, mode: Prisma.QueryMode.insensitive } }] : []),
      ] } });
      if (duplicate) throw new ConflictError('Phone number or email is already registered.');
      const created = await tx.user.create({ data: {
        name: payload.name, email: payload.email, phone: stored,
        passwordHash: payload.passwordHash, role: Role.PATIENT, status: 'ACTIVE',
      } });
      await tx.patientProfile.create({ data: { userId: created.id } });
      return created;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('Phone number or email is already registered.');
      }
      throw error;
    }
    const refusal = await signInRefusal(user);
    if (refusal) throw new UnauthorizedError(refusal);
    const token = jwt.sign({ userId: user.id, phone: user.phone, role: user.role }, config.JWT_SECRET,
      { expiresIn: config.JWT_EXPIRES_IN as any });
    // New mobile number → lead at once. Fire and forget: never delays sign-in.
    onPatientSignedIn(user, { isNew: purpose === 'SIGNUP', method: 'OTP' });
    return { user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role }, token };
  }
}

import { adminSessionBinding } from '../../utils/admin-session';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Role, User } from '@prisma/client';
import prisma from '../../utils/prisma';
import config from '../../config';
import { AppError, ConflictError, UnauthorizedError, NotFoundError, ForbiddenError } from '../../utils/errors';
import logger from '../../utils/logger';
import { verifyFirebaseToken } from '../../utils/firebase';
import { NotificationsService } from '../notifications/notifications.service';
import { signInRefusal } from '../providers/provider-status';
import { assertTeamPortal, portalDenied } from '../access-control/portal-policy';
import { PhoneOtpService } from './phone-otp.service';
import { onPatientSignedIn } from '../crm/lead-capture.service';

export class AuthService {
  /**
   * Helper to sign a JWT token for a user.
   */
  private static signToken(user: User, portalHost?: string): string {
    if (user.role === Role.TEAM_MEMBER && !portalHost) throw portalDenied();
    return jwt.sign(
      { userId: user.id, phone: user.phone, role: user.role, ...(user.role === Role.ADMIN && { adminSession: adminSessionBinding(user) }), ...(portalHost && { portalHost }) },
      config.JWT_SECRET,
      { expiresIn: config.JWT_EXPIRES_IN as any }
    );
  }

  /**
   * Registers a new User and sets up the corresponding role profile in a transaction.
   */
  static async register(data: any) {
    if (data.role === Role.ADMIN) throw new ForbiddenError('Administrator accounts cannot be created through public registration.');
    if (data.role === Role.STAFF || data.role === Role.VENDOR) {
      const identity = await PhoneOtpService.registrationIdentity(data.phone, data.email, data.registrationToken,
        data.role === Role.VENDOR ? 'VENDOR' : data.staffType);
      data = { ...data, ...identity };
    }

    // Normalize email and phone before checking/storing
    const email = data.email?.trim().toLowerCase();
    const phone = data.phone?.trim();

    const existingUser = await prisma.user.findFirst({
      where: {
        OR: [
          { phone },
          { email: { equals: email, mode: 'insensitive' } }
        ]
      }
    });

    if (existingUser) {
      if (existingUser.phone === phone) {
        throw new ConflictError('A user with this phone number already exists.');
      }

      if (existingUser.email?.toLowerCase() === email) {
        throw new ConflictError('A user with this email address already exists.');
      }
    }

    let passwordHash: string | null = null;
    if (data.password) {
      passwordHash = await bcrypt.hash(data.password, 10);
    }

    // Execute database operations inside a single transaction
    const newUser = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: data.name,
          phone,
          email,
          passwordHash,
          role: data.role,
          // Accounts are active immediately; email/password login needs no OTP.
          status: 'ACTIVE',
        },
      });

      // Create linked profile based on role
      if (data.role === Role.PATIENT) {
        await tx.patientProfile.create({
          data: { userId: user.id },
        });
      } else if (data.role === Role.STAFF) {
        const staffData: any = {
          userId: user.id,
          staffType: data.staffType!,
        };

        if (data.staffType === 'DOCTOR') {
          staffData.doctorProfile = {
            create: {
              specialityId: data.specialityId,
              experienceYears: data.experienceYears,
              medicalCouncilRegNo: data.licenseNumber, // assuming licenseNumber meant this
            }
          };
        }
        await tx.staffProfile.create({ data: staffData });
      }

      if (data.role === Role.VENDOR) {
        await tx.vendorProfile.create({ data: { userId: user.id,
          companyName: data.companyName || data.name, businessType: data.businessType } });
      }
      return user;
    });

    logger.info(`User registered as ACTIVE: ${newUser.id} (Role: ${newUser.role})`);
    // A new number is a lead at once. Fire and forget: never delays signup.
    onPatientSignedIn(newUser, { isNew: true, method: 'PASSWORD' });

    // Issue a token so signup logs the user in directly (no OTP step).
    const token = this.signToken(newUser);

    if (data.fcmToken) {
      await NotificationsService.registerDeviceToken(newUser.id, data.fcmToken, data.deviceType);
    }

    return {
      user: {
        id: newUser.id,
        name: newUser.name,
        phone: newUser.phone,
        email: newUser.email,
        role: newUser.role,
        status: newUser.status,
        staffType: data.role === Role.STAFF ? (data.staffType ?? null) : null,
      },
      token,
    };
  }

  /**
   * Authenticates a user using phone and password.
   */
  static async login(identifier: string, password: string, fcmToken?: string, deviceType?: string, portalHeaders: Record<string, string | string[] | undefined> = {}) {
    const normalizedIdentifier = identifier.trim();

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: normalizedIdentifier },
          { email: { equals: normalizedIdentifier.toLowerCase(), mode: 'insensitive' } }
        ]
      },
      include: { staffProfile: { select: { staffType: true } }, accessRole: { select: { loginDomains: true, permissions: true } } },
    });

    if (!user || !user.passwordHash) {
      throw new UnauthorizedError('Invalid credentials.');
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedError('Invalid credentials.');
    }

    // Email/password login no longer requires mobile OTP verification.
    // Only accounts explicitly disabled by an admin are blocked.
    const refusal = await signInRefusal(user);
    if (refusal) {
      throw new UnauthorizedError(refusal);
    }

    const portalHost = user.role === Role.TEAM_MEMBER ? assertTeamPortal(user.accessRole, portalHeaders) : undefined;
    onPatientSignedIn(user, { method: 'PASSWORD' });

    if (fcmToken) {
      await NotificationsService.registerDeviceToken(user.id, fcmToken, deviceType);
    }

    const token = this.signToken(user, portalHost);
    return {
      user: {
        id: user.id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        role: user.role,
        staffType: user.staffProfile?.staffType ?? null,
      },
      token,
    };
  }

  /**
   * Guided instructions for OTP request.
   */
  static async requestOtp(phone: string) {
    const user = await prisma.user.findUnique({
      where: { phone },
    });

    if (!user) {
      throw new NotFoundError('No user registered with this phone number.');
    }

    logger.info(`[Firebase Guide] User ${phone} initiated OTP verification. Verify this client-side via Firebase SDK.`);
    return { 
      message: 'To complete verification, request an SMS OTP directly from the Firebase Client SDK, and pass the resulting idToken to /verify.' 
    };
  }

  /**
   * Verifies an OTP code and completes authentication.
   */
  static async verifyOtp(idToken: string) {
    const { phoneNumber, name, email } = await verifyFirebaseToken(idToken);

    let user = await prisma.user.findUnique({
      where: { phone: phoneNumber },
    });
    const isNew = !user;

    if (!user) {
      // Auto-register verified numbers as Patients if not already registered
      user = await prisma.$transaction(async (tx) => {
        const newUser = await tx.user.create({
          data: {
            name: name || 'Patient',
            phone: phoneNumber,
            email: email || null,
            role: Role.PATIENT,
            status: 'ACTIVE',
          },
        });
        await tx.patientProfile.create({
          data: { userId: newUser.id },
        });
        return newUser;
      });
      logger.info(`Auto-registered new user via verified Firebase phone number: ${user.id}`);
    } else if (user.status === 'PENDING') {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { status: 'ACTIVE' },
      });
      logger.info(`User ${user.id} activated via OTP verification.`);
    } else if (user.status !== 'ACTIVE') {
      const refusal = await signInRefusal(user);
      if (refusal) throw new UnauthorizedError(refusal);
    }

    const token = this.signToken(user);
    onPatientSignedIn(user, { isNew, method: 'FIREBASE' });
    return {
      user: {
        id: user.id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        role: user.role,
      },
      token,
    };
  }

  /**
   * Resets the user's password using a verified Firebase OTP token.
   */
  static async resetPassword(idToken: string, newPassword: string) {
    const { phoneNumber } = await verifyFirebaseToken(idToken);

    const user = await prisma.user.findUnique({
      where: { phone: phoneNumber },
    });

    if (!user) {
      throw new NotFoundError('No user found with this phone number.');
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
    });

    logger.info(`User ${user.id} reset their password via OTP.`);
    return { message: 'Password reset successfully.' };
  }

  /**
   * TEMPORARY endpoint service for toggling user status for testing since Firebase OTP is not configured yet.
   */
  static async tempToggleStatus(data: { userId?: string; phone?: string; email?: string; status: 'PENDING' | 'ACTIVE' | 'INACTIVE' }) {
    throw new ForbiddenError('This testing endpoint is disabled. Use authenticated sign in or verified OTP.');
  }
}

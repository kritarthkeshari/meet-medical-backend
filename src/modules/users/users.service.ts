import prisma from '../../utils/prisma';
import { NotFoundError, BadRequestError, ConflictError } from '../../utils/errors';
import { Prisma, Role, VerificationStatus } from '@prisma/client';
import { z } from 'zod';
import { normalizeDeleteGrant, normalizePermissions } from '../access-control/modules';
import logger from '../../utils/logger';
import { notifyProviderApproved } from '../providers/provider-approval-notify';
import { cacheStaffLocation, markStaffOnline } from '../tracking/tracking.service';

export class UsersService {
  static async getSavedServices(userId: string) {
    const saved = await prisma.savedService.findMany({
      where: { userId }, orderBy: { createdAt: 'desc' },
    });
    const nursingIds = saved.filter((s) => s.kind === 'NURSING').map((s) => s.referenceId);
    const specialityIds = saved.filter((s) => s.kind === 'SPECIALITY').map((s) => s.referenceId);
    const labIds = saved.filter((s) => s.kind === 'LAB').map((s) => s.referenceId);
    // DOCTOR saves reference the doctor's StaffProfile id (the same id the
    // patient app uses for /doctor/:id), hydrated into a doctor card here.
    const doctorIds = saved.filter((s) => s.kind === 'DOCTOR').map((s) => s.referenceId);

    const [nursing, specialities, labTests, doctors] = await Promise.all([
      nursingIds.length > 0
        ? prisma.nursingService.findMany({
            where: { id: { in: nursingIds } },
            select: { id: true, name: true, description: true, type: true, iconUrl: true, basePrice: true },
          })
        : [],
      specialityIds.length > 0
        ? prisma.speciality.findMany({
            where: { id: { in: specialityIds } },
            select: { id: true, name: true, description: true, iconUrl: true },
          })
        : [],
      labIds.length > 0
        ? prisma.labTest.findMany({
            where: { id: { in: labIds } },
            select: { id: true, name: true, about: true, price: true },
          })
        : [],
      doctorIds.length > 0
        ? prisma.staffProfile.findMany({
            where: { id: { in: doctorIds }, staffType: 'DOCTOR' },
            select: {
              id: true,
              rating: true,
              profilePicUrl: true,
              addressText: true,
              bio: true,
              user: { select: { name: true } },
              doctorProfile: {
                select: {
                  consultationFee: true,
                  videoConsultationFee: true,
                  homeConsultationFee: true,
                  speciality: { select: { name: true } },
                },
              },
            },
          })
        : [],
    ]);

    const nursingById = new Map(nursing.map((s) => [s.id, s]));
    const specialityById = new Map(specialities.map((s) => [s.id, s]));
    const labById = new Map(labTests.map((s) => [s.id, {
      id: s.id,
      name: s.name,
      description: s.about,
      price: s.price,
      type: 'LAB_TEST',
      basePrice: s.price,
      iconUrl: null,
    }]));
    const doctorById = new Map(doctors.map((d) => {
      const fee = d.doctorProfile?.consultationFee
        ?? d.doctorProfile?.videoConsultationFee
        ?? d.doctorProfile?.homeConsultationFee
        ?? null;
      return [d.id, {
        id: d.id,
        name: d.user?.name || 'Doctor',
        description: d.bio || null,
        specialty: d.doctorProfile?.speciality?.name || null,
        price: fee,
        basePrice: fee,
        rating: d.rating ?? 0,
        location: d.addressText || null,
        type: 'DOCTOR',
        iconUrl: d.profilePicUrl || null,
      }];
    }));

    return saved.flatMap((entry) => {
      let service: any = null;
      if (entry.kind === 'NURSING') service = nursingById.get(entry.referenceId);
      else if (entry.kind === 'SPECIALITY') service = specialityById.get(entry.referenceId);
      else if (entry.kind === 'LAB') service = labById.get(entry.referenceId);
      else if (entry.kind === 'DOCTOR') service = doctorById.get(entry.referenceId);

      if (!service) return [];
      return [{
        id: entry.id,
        kind: entry.kind,
        referenceId: entry.referenceId,
        createdAt: entry.createdAt,
        service,
      }];
    });
  }

  static async saveService(userId: string, kind: string, referenceId: string) {
    if (typeof kind !== 'string' || !['NURSING', 'SPECIALITY', 'LAB', 'DOCTOR'].includes(kind) ||
        typeof referenceId !== 'string' || !referenceId.trim() || referenceId.length > 150) {
      throw new BadRequestError('Invalid service reference.');
    }
    referenceId = referenceId.trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(referenceId);

    let serviceId: string | null = null;
    if (kind === 'NURSING') {
      const match = await prisma.nursingService.findFirst({
        where: isUuid
          ? { id: referenceId }
          : { OR: [{ id: referenceId }, { name: { equals: referenceId, mode: 'insensitive' } }, { name: { contains: referenceId, mode: 'insensitive' } }] },
        select: { id: true },
      });
      serviceId = match?.id ?? null;
    } else if (kind === 'SPECIALITY') {
      const match = await prisma.speciality.findFirst({
        where: isUuid
          ? { id: referenceId }
          : { OR: [{ id: referenceId }, { name: { equals: referenceId, mode: 'insensitive' } }, { name: { contains: referenceId, mode: 'insensitive' } }] },
        select: { id: true },
      });
      serviceId = match?.id ?? null;
    } else if (kind === 'LAB') {
      const match = await prisma.labTest.findFirst({
        where: isUuid
          ? { id: referenceId }
          : { OR: [{ id: referenceId }, { name: { equals: referenceId, mode: 'insensitive' } }] },
        select: { id: true },
      });
      serviceId = match?.id ?? null;
    } else if (kind === 'DOCTOR') {
      // A doctor is referenced by their StaffProfile id only (the name lives on
      // the related User), so match by id and confirm it is a doctor.
      const match = await prisma.staffProfile.findFirst({
        where: { id: referenceId, staffType: 'DOCTOR' },
        select: { id: true },
      });
      serviceId = match?.id ?? null;
    }

    const canonicalId = serviceId || referenceId;
    return prisma.savedService.upsert({
      where: { userId_kind_referenceId: { userId, kind, referenceId: canonicalId } },
      create: { userId, kind, referenceId: canonicalId },
      update: {},
    });
  }

  static async unsaveService(userId: string, kind: string, referenceId: string) {
    if (typeof kind !== 'string' || !referenceId || !referenceId.trim()) {
      throw new BadRequestError('Invalid service reference.');
    }
    referenceId = referenceId.trim();
    await prisma.savedService.deleteMany({
      where: {
        userId,
        kind,
        OR: [{ referenceId }, { id: referenceId }],
      },
    });
  }
  /**
   * Retrieves user profile along with role-specific details.
   */
  static async getProfile(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        createdAt: true,
        patientProfile: true,
        staffProfile: true,
        accessRole: { select: { id: true, name: true, systemKey: true, permissions: true, loginDomains: true, canDelete: true, dailyDeleteLimit: true } },
      },
    });

    if (!user) {
      throw new NotFoundError('User not found.');
    }

    // The admin app builds its menu from this. Only team members have a role.
    const { accessRole, ...rest } = user;
    return {
      ...rest,
      ...(user.role === Role.TEAM_MEMBER && {
        accessRole: accessRole && {
          id: accessRole.id,
          name: accessRole.name,
          isSystem: Boolean(accessRole.systemKey),
          permissions: normalizePermissions(accessRole.permissions),
          ...normalizeDeleteGrant(accessRole),
          loginDomains: accessRole.loginDomains,
        },
      }),
    };
  }

  /**
   * Updates patient profile details.
   */
  static async updatePatientProfile(userId: string, data: any) {
    const profile = await prisma.patientProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundError('Patient profile not found.');
    }

    // User-level fields (name/email) live on the User model.
    const userData: any = {};
    if (typeof data.name === 'string' && data.name.trim()) userData.name = data.name.trim();
    if (typeof data.email === 'string' && data.email.trim()) {
      const parsed = z.string().trim().toLowerCase().email().safeParse(data.email);
      if (!parsed.success) throw new BadRequestError('Enter a valid email address.');
      const existing = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (existing?.email && existing.email.toLowerCase() !== parsed.data) {
        throw new BadRequestError('This account already has an email address.');
      }
      if (!existing?.email) {
        const taken = await prisma.user.findFirst({ where: { email: { equals: parsed.data, mode: 'insensitive' }, NOT: { id: userId } }, select: { id: true } });
        if (taken) throw new ConflictError('This email address is already in use.');
        userData.email = parsed.data;
      }
    }

    // Whitelist the patient-profile fields we allow updating.
    const profileData: any = {};
    if (data.gender) profileData.gender = data.gender;
    if (data.bloodGroup !== undefined) profileData.bloodGroup = data.bloodGroup;
    if (data.emergencyContactName !== undefined) profileData.emergencyContactName = data.emergencyContactName;
    if (data.emergencyContactPhone !== undefined) profileData.emergencyContactPhone = data.emergencyContactPhone;
    if (data.dob) profileData.dob = new Date(data.dob);

    if (Object.keys(userData).length) {
      try {
        await prisma.user.update({ where: { id: userId }, data: userData });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictError('This email address is already in use.');
        }
        throw error;
      }
    }
    if (Object.keys(profileData).length) {
      await prisma.patientProfile.update({ where: { userId }, data: profileData });
    }

    // Return the full, refreshed profile so the client can update in one shot.
    return UsersService.getProfile(userId);
  }

  /**
   * Updates staff profile details.
   */
  static async updateStaffProfile(userId: string, data: any) {
    const profile = await prisma.staffProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundError('Staff profile not found.');
    }

    const updatedProfile = await prisma.staffProfile.update({
      where: { userId },
      data,
    });

    return updatedProfile;
  }

  /**
   * Update staff GPS coordinates for live tracking.
   */
  static async updateLocation(userId: string, latitude: number, longitude: number) {
    const profile = await prisma.staffProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new BadRequestError('Only staff accounts can update GPS coordinates.');
    }

    const updatedProfile = await prisma.staffProfile.update({
      where: { userId },
      data: {
        latitude,
        longitude,
        isOnline: true,
      },
      select: {
        id: true,
        isOnline: true,
        latitude: true,
        longitude: true,
      },
    });

    logger.debug(`Staff location updated: Profile: ${updatedProfile.id} | Coords: [${latitude}, ${longitude}]`);

    // Sync to Redis geo-cache for real-time proximity queries
    try {
      await cacheStaffLocation(userId, {
        lat: latitude,
        lng: longitude,
        heading: 0,
        speed: 0,
        accuracy: 0,
        timestamp: Date.now(),
      });
      await markStaffOnline(userId);
    } catch (redisErr) {
      logger.warn(`Redis geo-cache sync failed for ${userId}: ${(redisErr as Error).message}`);
      // Non-critical — Postgres is already updated
    }

    return updatedProfile;
  }

  /**
   * Verified/Approves healthcare partners documents (Admin-only).
   */
  static async verifyStaff(staffProfileId: string, status: VerificationStatus) {
    const profile = await prisma.staffProfile.findUnique({
      where: { id: staffProfileId },
      include: { user: true },
    });

    if (!profile) {
      throw new NotFoundError('Staff profile not found.');
    }

    const updatedProfile = await prisma.staffProfile.update({
      where: { id: staffProfileId },
      data: {
        verificationStatus: status,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
          },
        },
      },
    });

    logger.info(`Staff profile ${staffProfileId} status updated to: ${status}`);
    await notifyProviderApproved({ userId: profile.userId,
      profileId: profile.id, role: profile.staffType }, profile.verificationStatus, status);
    return updatedProfile;
  }

  // --- Address Management ---

  static async getAddresses(userId: string) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    return prisma.patientAddress.findMany({
      where: { patientId: profile.id },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async addAddress(userId: string, data: any) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    if (data.isDefault) {
      await prisma.patientAddress.updateMany({
        where: { patientId: profile.id, isDefault: true },
        data: { isDefault: false }
      });
    }

    return prisma.patientAddress.create({
      data: {
        patientId: profile.id,
        label: data.label || 'HOME',
        street: data.street,
        city: data.city,
        state: data.state,
        zipCode: data.zipCode || data.pincode || '',
        lat: data.lat || 0,
        lng: data.lng || 0,
        isDefault: data.isDefault || false
      }
    });
  }

  static async updateAddress(userId: string, addressId: string, data: any) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    const existing = await prisma.patientAddress.findFirst({
      where: { id: addressId, patientId: profile.id }
    });
    if (!existing) throw new NotFoundError('Address not found.');

    if (data.isDefault) {
      await prisma.patientAddress.updateMany({
        where: { patientId: profile.id, isDefault: true, id: { not: addressId } },
        data: { isDefault: false }
      });
    }

    return prisma.patientAddress.update({
      where: { id: addressId },
      data: {
        label: data.label,
        street: data.street,
        city: data.city,
        state: data.state,
        zipCode: data.zipCode || data.pincode,
        lat: data.lat,
        lng: data.lng,
        isDefault: data.isDefault
      }
    });
  }

  static async deleteAddress(userId: string, addressId: string) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    const existing = await prisma.patientAddress.findFirst({
      where: { id: addressId, patientId: profile.id }
    });
    if (!existing) throw new NotFoundError('Address not found.');

    await prisma.patientAddress.delete({ where: { id: addressId } });
    return { success: true };
  }

  // --- Saved Patient Details Management ---

  static async getSavedDetails(userId: string) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    return prisma.savedPatientDetail.findMany({
      where: { patientId: profile.id },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async addSavedDetail(userId: string, data: any) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    return prisma.savedPatientDetail.create({
      data: {
        patientId: profile.id,
        name: data.name,
        age: data.age,
        gender: data.gender,
        phone: data.phone,
        relation: data.relation || 'Self'
      }
    });
  }

  static async updateSavedDetail(userId: string, detailId: string, data: any) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    const existing = await prisma.savedPatientDetail.findFirst({
      where: { id: detailId, patientId: profile.id }
    });
    if (!existing) throw new NotFoundError('Patient detail not found.');

    return prisma.savedPatientDetail.update({
      where: { id: detailId },
      data: {
        name: data.name,
        age: data.age,
        gender: data.gender,
        phone: data.phone,
        relation: data.relation
      }
    });
  }

  static async deleteSavedDetail(userId: string, detailId: string) {
    const profile = await prisma.patientProfile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError('Patient profile not found.');

    const existing = await prisma.savedPatientDetail.findFirst({
      where: { id: detailId, patientId: profile.id }
    });
    if (!existing) throw new NotFoundError('Patient detail not found.');

    await prisma.savedPatientDetail.delete({ where: { id: detailId } });
    return { success: true };
  }
}

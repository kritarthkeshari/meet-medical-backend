import prisma from '../../utils/prisma';
import { notifyPatientServiceUpdate } from '../../utils/patient-service-notify';
import { assertVendorTakingNewWork } from '../providers/provider-status';
import { NotFoundError, BadRequestError, ForbiddenError } from '../../utils/errors';
import { Role, BookingStatus } from '@prisma/client';
import logger from '../../utils/logger';
import ServiceabilityService from '../locations/serviceability.service';

export class EquipmentService {
  /**
   * Create an equipment rental request (Patient only).
   * Auto-calculates totalAmount from dailyRate × number of rental days.
   */
  static async createRental(userId: string, data: any) {
    const patient = await prisma.patientProfile.findUnique({
      where: { userId },
    });

    if (!patient) {
      throw new BadRequestError('Only patients can rent medical equipment.');
    }

    // Verify vendor exists
    const vendor = await prisma.vendorProfile.findUnique({
      where: { id: data.vendorId },
    });

    if (!vendor) {
      throw new NotFoundError('Equipment vendor not found.');
    }

    // Auto-calculate total if rental end date is provided
    let totalAmount = null;
    if (data.rentalEndDate) {
      const startDate = new Date(data.rentalStartDate);
      const endDate = new Date(data.rentalEndDate);
      const days = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)));
      totalAmount = days * data.dailyRate;
    }

    await ServiceabilityService.assertServiceable(
      'EQUIPMENT_RENTAL',
      data.addressLat,
      data.addressLng,
      { label: data.deliveryAddress }
    );

    const rental = await prisma.equipmentRental.create({
      data: {
        patientId: patient.id,
        vendorId: data.vendorId,
        equipmentName: data.equipmentName,
        rentalStartDate: new Date(data.rentalStartDate),
        rentalEndDate: data.rentalEndDate ? new Date(data.rentalEndDate) : null,
        dailyRate: data.dailyRate,
        totalAmount,
        deliveryAddress: data.deliveryAddress,
        addressLat: data.addressLat ?? null,
        addressLng: data.addressLng ?? null,
        status: BookingStatus.PENDING,
      },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        vendor: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    logger.info(`Equipment rental created: ${rental.id} by patient: ${patient.id}`);
    return rental;
  }

  /**
   * Get rentals based on role.
   */
  static async getRentals(userId: string, role: Role) {
    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient) throw new NotFoundError('Patient profile not found.');

      return prisma.equipmentRental.findMany({
        where: { patientId: patient.id },
        include: { vendor: { include: { user: { select: { name: true, phone: true } } } } },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor) throw new NotFoundError('Vendor profile not found.');

      return prisma.equipmentRental.findMany({
        where: { vendorId: vendor.id },
        include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (role === Role.ADMIN) {
      return prisma.equipmentRental.findMany({
        include: {
          patient: { include: { user: { select: { name: true, phone: true } } } },
          vendor: { include: { user: { select: { name: true, phone: true } } } },
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    return [];
  }

  /**
   * Get a single rental by ID with ownership check.
   */
  static async getRentalById(userId: string, role: Role, rentalId: string) {
    const rental = await prisma.equipmentRental.findUnique({
      where: { id: rentalId },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        vendor: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    if (!rental) throw new NotFoundError('Equipment rental not found.');

    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== rental.patientId) {
        throw new ForbiddenError('You can only view your own rentals.');
      }
    } else if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== rental.vendorId) {
        throw new ForbiddenError('You can only view rentals assigned to you.');
      }
    }

    return rental;
  }

  /**
   * Update rental status with role-based guards.
   */
  static async updateRentalStatus(userId: string, role: Role, rentalId: string, status: BookingStatus) {
    const rental = await prisma.equipmentRental.findUnique({
      where: { id: rentalId },
    });

    if (!rental) throw new NotFoundError('Equipment rental not found.');

    if (role === Role.PATIENT) {
      if (status !== BookingStatus.CANCELLED) {
        throw new ForbiddenError('Patients can only cancel pending rentals.');
      }
      if (rental.status !== BookingStatus.PENDING) {
        throw new BadRequestError('Rentals can only be cancelled before they are accepted.');
      }
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== rental.patientId) {
        throw new ForbiddenError('You can only cancel your own rentals.');
      }
    } else if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== rental.vendorId) {
        throw new ForbiddenError('You can only update rentals assigned to you.');
      }
      if (status === BookingStatus.ACCEPTED || (rental.status === BookingStatus.PENDING && status !== BookingStatus.CANCELLED)) {
        await assertVendorTakingNewWork(userId);
      }
    }

    const updatedRental = await prisma.equipmentRental.update({
      where: { id: rentalId },
      data: { status },
    });

    logger.info(`Equipment rental ${rentalId} status updated to ${status}`);
    if (role !== Role.PATIENT && rental.status !== status) void notifyPatientServiceUpdate(rental.patientId, 'Equipment rental', rentalId, status);
    return updatedRental;
  }

  /**
   * Process equipment return: set end date and calculate final amount.
   */
  static async returnEquipment(userId: string, role: Role, rentalId: string) {
    const rental = await prisma.equipmentRental.findUnique({
      where: { id: rentalId },
    });

    if (!rental) throw new NotFoundError('Equipment rental not found.');

    if (rental.status !== BookingStatus.IN_PROGRESS && rental.status !== BookingStatus.ACCEPTED) {
      throw new BadRequestError('Equipment can only be returned for active rentals.');
    }

    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== rental.patientId) {
        throw new ForbiddenError('You can only return your own rented equipment.');
      }
    }

    const returnDate = new Date();
    const startDate = new Date(rental.rentalStartDate);
    const days = Math.max(1, Math.ceil((returnDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)));
    const finalAmount = days * Number(rental.dailyRate);

    const updatedRental = await prisma.equipmentRental.update({
      where: { id: rentalId },
      data: {
        rentalEndDate: returnDate,
        totalAmount: finalAmount,
        status: BookingStatus.COMPLETED,
      },
    });

    logger.info(`Equipment rental ${rentalId} returned. Days: ${days}, Final Amount: ${finalAmount}`);
    return updatedRental;
  }
}

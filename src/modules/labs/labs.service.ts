import SettingsService from '../settings/settings.service';
import prisma from '../../utils/prisma';
import { ProviderCollectionService } from '../payments/provider-collection.service';
import { notifyPatientServiceUpdate } from '../../utils/patient-service-notify';
import { NotFoundError, BadRequestError, ForbiddenError } from '../../utils/errors';
import { Role, BookingStatus } from '@prisma/client';
import logger from '../../utils/logger';
import ServiceabilityService from '../locations/serviceability.service';
import { WalletService } from '../wallet/wallet.service';
import { assertVendorTakingNewWork } from '../providers/provider-status';

/** Platform keeps 20%, matching the other domains. */

export class LabsService {
  /**
   * Book a lab test (Patient only).
   */
  static async createBooking(userId: string, data: any) {
    const patient = await prisma.patientProfile.findUnique({
      where: { userId },
    });

    if (!patient) {
      throw new BadRequestError('Only patients can book lab tests.');
    }

    // Validate vendor if provided
    if (data.vendorId) {
      const vendor = await prisma.vendorProfile.findUnique({
        where: { id: data.vendorId },
      });
      if (!vendor) throw new NotFoundError('Lab vendor not found.');
    }

    await ServiceabilityService.assertServiceable(
      'LAB_BOOKING',
      data.addressLat,
      data.addressLng,
      { label: data.sampleCollectionAddress }
    );

    const booking = await prisma.labTestBooking.create({
      data: {
        patientId: patient.id,
        testPackage: data.testPackage,
        scheduledAt: new Date(data.scheduledAt),
        sampleCollectionAddress: data.sampleCollectionAddress,
        addressLat: data.addressLat ?? null,
        addressLng: data.addressLng ?? null,
        amount: data.amount,
        paymentMethod: 'COD', paymentStatus: 'UNPAID', isPaid: false,
        vendorId: data.vendorId || null,
        status: BookingStatus.PENDING,
      },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        vendor: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    logger.info(`Lab test booking created: ${booking.id} for test: ${data.testPackage}`);
    return booking;
  }

  /**
   * Get lab bookings based on role.
   */
  static async getBookings(userId: string, role: Role) {
    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient) throw new NotFoundError('Patient profile not found.');

      return prisma.labTestBooking.findMany({
        where: { patientId: patient.id },
        include: { vendor: { include: { user: { select: { name: true, phone: true } } } } },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor) throw new NotFoundError('Vendor profile not found.');

      return prisma.labTestBooking.findMany({
        where: { vendorId: vendor.id },
        include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (role === Role.ADMIN) {
      return prisma.labTestBooking.findMany({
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
   * Get a single lab booking by ID with ownership check.
   */
  static async getBookingById(userId: string, role: Role, bookingId: string) {
    const booking = await prisma.labTestBooking.findUnique({
      where: { id: bookingId },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        vendor: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    if (!booking) throw new NotFoundError('Lab test booking not found.');

    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== booking.patientId) {
        throw new ForbiddenError('You can only view your own lab bookings.');
      }
    } else if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== booking.vendorId) {
        throw new ForbiddenError('You can only view lab bookings assigned to you.');
      }
    }

    return booking;
  }

  /**
   * Update lab booking status with role-based guards.
   */
  static async updateBookingStatus(userId: string, role: Role, bookingId: string, status: BookingStatus) {
    const booking = await prisma.labTestBooking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) throw new NotFoundError('Lab test booking not found.');

    if (role === Role.PATIENT) {
      if (status !== BookingStatus.CANCELLED) {
        throw new ForbiddenError('Patients can only cancel pending lab bookings.');
      }
      if (booking.status !== BookingStatus.PENDING) {
        throw new BadRequestError('Lab bookings can only be cancelled before they are accepted.');
      }
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== booking.patientId) {
        throw new ForbiddenError('You can only cancel your own lab bookings.');
      }
    } else if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== booking.vendorId) {
        throw new ForbiddenError('You can only update lab bookings assigned to you.');
      }
      if (status === BookingStatus.ACCEPTED || (booking.status === BookingStatus.PENDING && status !== BookingStatus.CANCELLED)) {
        await assertVendorTakingNewWork(userId);
      }
    }

    if (status === BookingStatus.COMPLETED) {
      if (!booking.isPaid && booking.paymentStatus !== 'PAID') throw new BadRequestError('Booking payment must be reconciled before completion.');
      await ProviderCollectionService.assertSettled('LAB', bookingId);
    }
    const updatedBooking = await prisma.labTestBooking.update({
      where: { id: bookingId },
      data: { status },
    });

    // Vendors are paid on completion. creditEarning is idempotent on the booking
    // id, so a repeated COMPLETED transition cannot pay twice.
    if (status === BookingStatus.COMPLETED && booking.vendorId) {
      await WalletService.creditEarning({
        ownerType: 'VENDOR',
        ownerId: booking.vendorId,
        amount: Number(booking.amount) * (await SettingsService.payoutShare('LAB', { vendorId: booking.vendorId })),
        domain: 'LAB_BOOKING',
        refId: bookingId,
      }).catch((err) =>
        logger.error(`Failed to credit lab payout for ${bookingId}: ${err?.message || err}`)
      );
    }
    logger.info(`Lab booking ${bookingId} status updated to ${status}`);
    if (role !== Role.PATIENT && booking.status !== status) void notifyPatientServiceUpdate(booking.patientId, 'Lab booking', bookingId, status);
    return updatedBooking;
  }

  /**
   * Upload lab report URL (Vendor or Admin only).
   */
  static async uploadReport(userId: string, role: Role, bookingId: string, reportUrl: string) {
    const booking = await prisma.labTestBooking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) throw new NotFoundError('Lab test booking not found.');

    if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== booking.vendorId) {
        throw new ForbiddenError('You can only upload reports for lab bookings assigned to you.');
      }
    } else if (role !== Role.ADMIN) {
      throw new ForbiddenError('Only vendors and admins can upload lab reports.');
    }

    if (!booking.isPaid && booking.paymentStatus !== 'PAID') throw new BadRequestError('Booking payment must be reconciled before completion.');
    await ProviderCollectionService.assertSettled('LAB', bookingId);
    const updatedBooking = await prisma.labTestBooking.update({
      where: { id: bookingId },
      data: {
        reportUrl,
        status: BookingStatus.COMPLETED,
      },
    });

    logger.info(`Lab report uploaded for booking ${bookingId}: ${reportUrl}`);
    void notifyPatientServiceUpdate(booking.patientId, 'Lab report', bookingId, 'READY');
    return updatedBooking;
  }
}

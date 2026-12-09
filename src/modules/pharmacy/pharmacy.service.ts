import SettingsService from '../settings/settings.service';
import prisma from '../../utils/prisma';
import { ProviderCollectionService } from '../payments/provider-collection.service';
import { notifyPatientServiceUpdate } from '../../utils/patient-service-notify';
import { assertVendorTakingNewWork } from '../providers/provider-status';
import { NotFoundError, BadRequestError, ForbiddenError } from '../../utils/errors';
import { Role, BookingStatus } from '@prisma/client';
import logger from '../../utils/logger';
import ServiceabilityService from '../locations/serviceability.service';
import { WalletService } from '../wallet/wallet.service';

/** Platform keeps 20%, matching the other domains. */

export class PharmacyService {
  /**
   * Create a pharmacy order (Patient only).
   */
  static async createOrder(userId: string, data: any) {
    const patient = await prisma.patientProfile.findUnique({
      where: { userId },
    });

    if (!patient) {
      throw new BadRequestError('Only patients can place pharmacy orders.');
    }

    await ServiceabilityService.assertServiceable(
      'PHARMACY_ORDER',
      data.addressLat,
      data.addressLng,
      { label: data.deliveryAddress }
    );

    const order = await prisma.pharmacyOrder.create({
      data: {
        patientId: patient.id,
        items: JSON.stringify(data.items),
        totalAmount: data.totalAmount,
        paymentMethod: 'COD', paymentStatus: 'UNPAID', isPaid: false,
        deliveryAddress: data.deliveryAddress,
        addressLat: data.addressLat ?? null,
        addressLng: data.addressLng ?? null,
        prescriptionUrl: data.prescriptionUrl || null,
        status: BookingStatus.PENDING,
      },
      include: {
        patient: {
          include: { user: { select: { name: true, phone: true } } },
        },
      },
    });

    logger.info(`Pharmacy order created: ${order.id} by patient: ${patient.id}`);
    return order;
  }

  static async getCategories() {
    return prisma.pharmacyCategory.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { products: true } } }
    });
  }

  static async getProducts({ categoryId, search }: { categoryId?: string; search?: string }) {
    const where: any = { isActive: true };
    if (categoryId) where.categoryId = categoryId;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
      ];
    }
    return prisma.pharmacyProduct.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { category: true, variants: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } }
    });
  }

  /**
   * Get orders based on role:
   * - Patient: own orders
   * - Vendor: orders assigned to them
   * - Admin: all orders
   */
  static async getOrders(userId: string, role: Role) {
    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient) throw new NotFoundError('Patient profile not found.');

      return prisma.pharmacyOrder.findMany({
        where: { patientId: patient.id },
        include: { vendor: { include: { user: { select: { name: true, phone: true } } } } },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor) throw new NotFoundError('Vendor profile not found.');

      return prisma.pharmacyOrder.findMany({
        where: { vendorId: vendor.id },
        include: { patient: { include: { user: { select: { name: true, phone: true } } } } },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (role === Role.ADMIN) {
      return prisma.pharmacyOrder.findMany({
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
   * Get a single order by ID with ownership check.
   */
  static async getOrderById(userId: string, role: Role, orderId: string) {
    const order = await prisma.pharmacyOrder.findUnique({
      where: { id: orderId },
      include: {
        patient: { include: { user: { select: { name: true, phone: true } } } },
        vendor: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    if (!order) throw new NotFoundError('Pharmacy order not found.');

    // Ownership check
    if (role === Role.PATIENT) {
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== order.patientId) {
        throw new ForbiddenError('You can only view your own orders.');
      }
    } else if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== order.vendorId) {
        throw new ForbiddenError('You can only view orders assigned to you.');
      }
    }

    return order;
  }

  /**
   * Update order status with role-based guards.
   * - Vendor: ACCEPTED → ON_THE_WAY → COMPLETED
   * - Patient: PENDING → CANCELLED only
   * - Admin: any transition
   */
  static async updateOrderStatus(userId: string, role: Role, orderId: string, status: BookingStatus) {
    const order = await prisma.pharmacyOrder.findUnique({
      where: { id: orderId },
    });

    if (!order) throw new NotFoundError('Pharmacy order not found.');

    if (role === Role.PATIENT) {
      if (status !== BookingStatus.CANCELLED) {
        throw new ForbiddenError('Patients can only cancel pending orders.');
      }
      if (order.status !== BookingStatus.PENDING) {
        throw new BadRequestError('Orders can only be cancelled before they are accepted.');
      }
      const patient = await prisma.patientProfile.findUnique({ where: { userId } });
      if (!patient || patient.id !== order.patientId) {
        throw new ForbiddenError('You can only cancel your own orders.');
      }
    } else if (role === Role.VENDOR) {
      const vendor = await prisma.vendorProfile.findUnique({ where: { userId } });
      if (!vendor || vendor.id !== order.vendorId) {
        throw new ForbiddenError('You can only update orders assigned to you.');
      }
      if (status === BookingStatus.ACCEPTED || (order.status === BookingStatus.PENDING && status !== BookingStatus.CANCELLED)) {
        await assertVendorTakingNewWork(userId);
      }
    }

    if (status === BookingStatus.COMPLETED) {
      if (!order.isPaid && order.paymentStatus !== 'PAID') throw new BadRequestError('Booking payment must be reconciled before completion.');
      await ProviderCollectionService.assertSettled('PHARMACY', orderId);
    }
    const updatedOrder = await prisma.pharmacyOrder.update({
      where: { id: orderId },
      data: { status },
    });

    // Vendors are paid on completion. creditEarning is idempotent on the order
    // id, so a repeated COMPLETED transition cannot pay twice.
    if (status === BookingStatus.COMPLETED && order.vendorId) {
      await WalletService.creditEarning({
        ownerType: 'VENDOR',
        ownerId: order.vendorId,
        amount: Number(order.totalAmount) * (await SettingsService.payoutShare('PHARMACY', { vendorId: order.vendorId })),
        domain: 'PHARMACY_ORDER',
        refId: orderId,
      }).catch((err) =>
        logger.error(`Failed to credit pharmacy payout for ${orderId}: ${err?.message || err}`)
      );
    }
    logger.info(`Pharmacy order ${orderId} status updated to ${status}`);
    if (role !== Role.PATIENT && order.status !== status) void notifyPatientServiceUpdate(order.patientId, 'Medicine order', orderId, status);
    return updatedOrder;
  }

  /**
   * Assign a vendor to a pharmacy order (Admin only).
   */
  static async assignVendor(orderId: string, vendorId: string) {
    const order = await prisma.pharmacyOrder.findUnique({
      where: { id: orderId },
    });

    if (!order) throw new NotFoundError('Pharmacy order not found.');

    if (order.vendorId) {
      throw new BadRequestError('A vendor is already assigned to this order.');
    }

    const vendor = await prisma.vendorProfile.findUnique({
      where: { id: vendorId },
    });

    if (!vendor) throw new NotFoundError('Vendor profile not found.');

    const updatedOrder = await prisma.pharmacyOrder.update({
      where: { id: orderId },
      data: { vendorId },
      include: {
        vendor: { include: { user: { select: { name: true, phone: true } } } },
      },
    });

    logger.info(`Vendor ${vendorId} assigned to pharmacy order ${orderId}`);
    return updatedOrder;
  }
}

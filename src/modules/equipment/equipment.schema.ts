import { z } from 'zod';
import { BookingStatus } from '@prisma/client';

export const createEquipmentRentalSchema = z.object({
  body: z.object({
    vendorId: z.string().uuid('Invalid vendor ID'),
    equipmentName: z.string().min(1, 'Equipment name is required'),
    rentalStartDate: z.preprocess((arg) => {
      if (typeof arg === 'string' || arg instanceof Date) return new Date(arg);
      return arg;
    }, z.date()),
    rentalEndDate: z.preprocess((arg) => {
      if (arg === null || arg === undefined) return arg;
      if (typeof arg === 'string' || arg instanceof Date) return new Date(arg);
      return arg;
    }, z.date().optional().nullable()),
    dailyRate: z.number().positive('Daily rate must be positive'),
    deliveryAddress: z.string().min(5, 'Delivery address is required'),
    // Optional until the customer apps ship coordinates; the gate for this domain
    // is dry-run until then (see locations/serviceability.config.ts).
    addressLat: z.number().min(-90).max(90).optional(),
    addressLng: z.number().min(-180).max(180).optional(),
  }),
});

export const updateEquipmentRentalStatusSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid rental ID'),
  }),
  body: z.object({
    status: z.nativeEnum(BookingStatus),
  }),
});

export const returnEquipmentSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid rental ID'),
  }),
});

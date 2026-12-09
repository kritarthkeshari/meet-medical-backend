import { z } from 'zod';
import { BookingStatus } from '@prisma/client';

export const createPharmacyOrderSchema = z.object({
  body: z.object({
    items: z.array(z.object({
      name: z.string().min(1, 'Item name is required'),
      quantity: z.number().int().positive('Quantity must be a positive integer'),
      price: z.number().positive('Price must be positive'),
    })).min(1, 'At least one item is required'),
    totalAmount: z.number().positive('Total amount must be positive'),
    deliveryAddress: z.string().min(5, 'Delivery address is required'),
    // Optional until the customer apps ship coordinates; the gate for this domain
    // is dry-run until then (see locations/serviceability.config.ts).
    addressLat: z.number().min(-90).max(90).optional(),
    addressLng: z.number().min(-180).max(180).optional(),
    prescriptionUrl: z.string().optional(),
  }),
});

export const updatePharmacyOrderStatusSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid order ID'),
  }),
  body: z.object({
    status: z.nativeEnum(BookingStatus),
  }),
});

export const assignVendorSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid order ID'),
  }),
  body: z.object({
    vendorId: z.string().uuid('Invalid vendor ID'),
  }),
});

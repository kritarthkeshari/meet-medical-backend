import { z } from 'zod';
import { NursingRequestStatus } from '@prisma/client';

export const registerNurseSchema = z.object({
  body: z.object({
    fullName: z.string().min(2, 'Full name must be at least 2 characters'),
    phone: z.string().regex(/^\+[1-9]\d{9,14}$/, 'Phone number must start with + and include country code'),
    email: z.string().email('Invalid email address'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    registrationToken: z.string().optional(),
  }),
});

export const loginNurseSchema = z.object({
  body: z.object({
    email: z.string().email('Invalid email address'),
    password: z.string().min(1, 'Password is required'),
  }),
});

export const toggleStatusSchema = z.object({
  body: z.object({
    isOnline: z.boolean().optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
  }).refine(
    (data) => data.isOnline === undefined || data.isOnline === false || (data.latitude !== undefined && data.longitude !== undefined),
    { message: 'latitude and longitude are required when going online', path: ['latitude'] }
  ),
});

export const registerDeviceTokenSchema = z.object({
  body: z.object({
    fcmToken: z.string().min(1, 'fcmToken is required'),
    // Accepted case-insensitively ("android" / "ANDROID") and normalised by the service.
    deviceType: z
      .string()
      .refine(
        (v) => ['android', 'ios', 'web'].includes(v.toLowerCase()),
        { message: "deviceType must be one of: android, ios, web" }
      )
      .optional(),
  }),
});

export const updateLocationSchema = z.object({
  body: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    heading: z.number().optional(),
    speed: z.number().optional(),
    accuracy: z.number().optional(),
  }),
});

export const nearbyRequestsSchema = z.object({
  query: z.object({
    radiusKm: z.coerce.number().min(1).max(100).optional(),
    latitude: z.coerce.number().min(-90).max(90).optional(),
    longitude: z.coerce.number().min(-180).max(180).optional(),
  }),
});

export const acceptRequestSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
});

export const updateRequestStatusSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    status: z.nativeEnum(NursingRequestStatus),
  }),
});

export const paymentCompleteSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    paymentMode: z.enum(['CASH', 'ONLINE']),
  }),
});

export const requestOtpSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
});

export const closeBookingSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    otp: z.string().min(4, 'OTP must be at least 4 digits'),
    summary: z.string().trim().max(10000).optional(),
    visitSummary: z.string().trim().max(10000).optional(),
  }),
});

export const calculatePaymentSchema = z.object({
  params: z.object({
    requestId: z.string().uuid('Invalid request ID'),
  }),
  body: z.object({
    extraItems: z.array(z.object({
      name: z.string(),
      price: z.number().min(0)
    })).optional(),
    items: z.array(z.object({
      name: z.string(),
      price: z.number().min(0)
    })).optional(),
  })
});

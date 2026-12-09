import { z } from 'zod';
import { ConsultationType, BookingMode } from '@prisma/client';

export const registerDoctorSchema = z.object({
  body: z.object({
    fullName: z.string().min(1, 'Full name is required'),
    phone: z.string().min(10, 'Valid phone is required'),
    email: z.string().email().optional(),
    password: z.string().min(6).optional(),
    confirmPassword: z.string().optional(),
    registrationToken: z.string().optional(),
  }).refine((data) => {
    if (data.password && data.password !== data.confirmPassword) {
      return false;
    }
    return true;
  }, {
    message: "Passwords don't match",
    path: ["confirmPassword"],
  }),
});

export const draftRegistrationSchema = z.object({
  body: z.record(z.any()),
  query: z.object({
    submit: z.string().optional(),
  }),
});

export const forgotPasswordSchema = z.object({
  body: z.object({
    phone: z.string().optional(),
    email: z.string().email().optional(),
  }).refine(data => data.phone || data.email, {
    message: "Provide either phone or email",
  }),
});

export const verifyForgotPasswordOtpSchema = z.object({
  body: z.object({
    phone: z.string().optional(),
    email: z.string().email().optional(),
    otp: z.string().min(4, "OTP is required"),
  }).refine(data => data.phone || data.email, {
    message: "Provide either phone or email",
  }),
});

export const resetPasswordSchema = z.object({
  body: z.object({
    idToken: z.string().min(1, "Firebase idToken is required"),
    password: z.string().min(6, "Password must be at least 6 characters"),
    confirmPassword: z.string(),
  }).refine((data) => data.password === data.confirmPassword, {
    message: "Passwords don't match",
    path: ["confirmPassword"],
  }),
});

export const loginDoctorSchema = z.object({
  body: z.object({
    phone: z.string().optional(),
    otp: z.string().optional(),
    email: z.string().email().optional(),
    password: z.string().optional(),
  }).refine(data => (data.phone && data.otp) || (data.email && data.password), {
    message: "Provide either phone+otp or email+password",
  }),
});

export const getBookingsSchema = z.object({
  query: z.object({
    // One status or a comma-separated list (e.g. "COMPLETED,CANCELLED").
    status: z.string().optional(),
    // HOME_VISIT and VIDEO are accepted as aliases of OFFLINE and ONLINE.
    consultationType: z.enum(['ALL', 'ONLINE', 'OFFLINE', 'HOME_VISIT', 'VIDEO']).default('ALL'),
    // Narrows the current list: ACTIVE leaves out expired requests, ONGOING is
    // visits under way, EXPIRED is pending requests whose time has passed.
    view: z.enum(['ACTIVE', 'ONGOING', 'EXPIRED']).optional(),
    search: z.string().optional(),
    page: z.string().regex(/^\d+$/).optional(),
    limit: z.string().regex(/^\d+$/).optional(),
    // TIME is creation time (kept for older builds); CREATED says so plainly;
    // SCHEDULED_TIME is the appointment time.
    sortBy: z.enum(['TIME', 'CREATED', 'SCHEDULED_TIME', 'AMOUNT']).optional(),
    sortOrder: z.enum(['ASC', 'DESC']).optional(),
  }),
});

export const updateBookingStatusSchema = z.object({
  params: z.object({
    bookingId: z.string().uuid(),
  }),
  body: z.object({
    reason: z.string().optional(),
  }).optional(),
});

export const startBookingSchema = z.object({
  params: z.object({ bookingId: z.string().uuid() })
});

export const reachedBookingSchema = z.object({
  params: z.object({ bookingId: z.string().uuid() }),
  body: z.object({
    latitude: z.number().optional(),
    longitude: z.number().optional(),
  })
});

export const closeBookingOtpSchema = z.object({
  params: z.object({ bookingId: z.string().uuid() })
});

export const closeBookingSchema = z.object({
  params: z.object({ bookingId: z.string().uuid() }),
  // Required for a home visit; a video consultation closes without one.
  body: z.object({
    otp: z.string().min(4).optional()
  })
});

export const submitConsultationSchema = z.object({
  params: z.object({
    bookingId: z.string().uuid(),
  }),
  body: z.object({
    isCompleted: z.boolean().optional(),
    incompleteReason: z.string().optional(),
    vitals: z.object({
      bloodPressure: z.string().optional(),
      bloodSugar: z.string().optional(),
      heartRate: z.string().optional(),
      oxygenLevel: z.string().optional(),
      temperature: z.string().optional(),
      weight: z.string().optional(),
      other: z.string().optional(),
    }).optional(),
    summary: z.string().optional(),
    doctorNote: z.string().optional(),
    diagnosis: z.string().optional(),
    followUpRequired: z.boolean().default(false),
    nextVisitDate: z.string().datetime().optional(),
    followUpNotes: z.string().optional(),
    prescriptionUrl: z.string().optional(),
    attachments: z.array(z.object({
      url: z.string().url(),
      name: z.string(),
      type: z.string().optional(), // e.g. 'lab_report', 'xray', 'document'
    })).optional(),
    medications: z.array(z.object({
      medicineName: z.string(),
      dose: z.string().optional(),
      duration: z.string().optional(),
      frequency: z.string().optional(),
      instructions: z.string().optional(),
      beforeAfterFood: z.enum(['BEFORE', 'AFTER', 'WITH']).optional(),
    })).optional(),
  }),
  query: z.object({
    submit: z.string().optional(),
  })
});

export const editPublicProfileSchema = z.object({
  body: z.object({
    consultationFee: z.never().optional(),
    homeConsultationFee: z.never().optional(),
    videoConsultationFee: z.never().optional(),
    platformCommission: z.never().optional(),
    homePlatformCommission: z.never().optional(),
    videoPlatformCommission: z.never().optional(),
    bio: z.string().optional(),
    specialityId: z.string().uuid().optional(),
    profilePicUrl: z.string().url().optional(),
    experienceYears: z.number().int().optional(),
    languages: z.array(z.string()).optional(),
    medicalCouncilRegNo: z.string().optional(),
    clinicName: z.string().optional(),
    dob: z.string().optional(),
    gender: z.string().optional(),
    addressLabel: z.string().optional(),
    addressText: z.string().optional(),
    symptomIds: z.array(z.string()).optional(),
  }),
});

export const editProfileSettingsSchema = z.object({
  body: z.object({
    isOnline: z.boolean().optional(),
    consultationVideo: z.boolean().optional(),
    consultationHome: z.boolean().optional(),
    workingHoursStart: z.string().optional(),
    workingHoursEnd: z.string().optional(),
    slotDurationMinutes: z.number().int().optional(),
    symptomIds: z.array(z.string()).optional()
  })
});

export const toggleStatusSchema = z.object({
  body: z.object({
    isOnline: z.boolean().optional(),
    consultationVideo: z.boolean().optional(),
    consultationHome: z.boolean().optional(),
    latitude: z.number().optional(),
    longitude: z.number().optional()
  }).refine((data) => {
    // If going online or enabling home consultation, require location
    if (data.isOnline === true || data.consultationHome === true) {
      return data.latitude !== undefined && data.longitude !== undefined;
    }
    return true;
  }, {
    message: "Latitude and longitude are required when home consultation is enabled or going online",
    path: ["latitude", "longitude"]
  })
});

export const availabilitySchema = z.object({
  body: z.object({
    date: z.string().datetime().optional(),
    dayOfWeek: z.number().int().min(1).max(7).optional(),
    startTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
    endTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
    isAvailable: z.boolean().optional(),
  })
});

export const withdrawSchema = z.object({
  body: z.object({
    amount: z.number().positive()
  })
});

export const editPrivateProfileSchema = z.object({
  body: z.object({
    name: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().email().optional(),
  }).refine(data => data.name || data.phone || data.email, {
    message: "Provide at least one detail to update",
  }),
});

export const initiateChatSchema = z.object({
  body: z.object({
    patientId: z.string(),
    referenceBookingId: z.string().optional(),
  })
});

export const getInboxSchema = z.object({
  query: z.object({
    filter: z.enum(['ALL', 'UNREAD', 'BOOKED', 'HISTORY', 'NO_BOOKINGS']).default('ALL'),
    search: z.string().optional(),
    page: z.string().regex(/^\d+$/).optional(),
    limit: z.string().regex(/^\d+$/).optional(),
  })
});

export const deleteMessageSchema = z.object({
  params: z.object({
    messageId: z.string().uuid()
  })
});

export const sendMessageSchema = z.object({
  body: z.object({
    message: z.string().optional(),
    mediaUrl: z.string().url().optional(),
    locationLat: z.number().optional(),
    locationLng: z.number().optional(),
  }).refine(data => data.message || data.mediaUrl || (data.locationLat && data.locationLng), {
    message: "Provide either a message, mediaUrl, or both locationLat and locationLng",
  }),
});

export const markMessageSeenSchema = z.object({
  params: z.object({
    roomId: z.string().uuid(),
    messageId: z.string().uuid(),
  })
});

export const registerDeviceTokenSchema = z.object({
  body: z.object({
    fcmToken: z.string().min(1, "FCM token is required"),
    deviceType: z.enum(['android', 'ios', 'web']).optional(),
  })
});

export const firebaseLoginSchema = z.object({
  body: z.object({
    idToken: z.string().min(1, "Firebase idToken is required"),
  })
});

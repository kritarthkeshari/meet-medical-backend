import { z } from 'zod';
import { ConsultationType, BookingMode, SeverityLevel } from '@prisma/client';

export const matchDoctorSchema = z.object({
  body: z.object({
    bookingMode: z.nativeEnum(BookingMode),
    consultationType: z.nativeEnum(ConsultationType),
    scheduledAt: z.string().datetime({ message: 'Invalid ISO datetime string' }),
    
    // For SPECIALITY mode
    speciality: z.string().optional(),
    
    // For SYMPTOMS mode
    symptoms: z.array(z.string()).optional(),
    severityLevel: z.nativeEnum(SeverityLevel).optional(),
  }).refine((data) => {
    if (data.bookingMode === BookingMode.SPECIALITY && !data.speciality) {
      return false;
    }
    if (data.bookingMode === BookingMode.SYMPTOMS && (!data.symptoms || data.symptoms.length === 0)) {
      return false;
    }
    return true;
  }, {
    message: 'Either speciality or symptoms must be provided based on bookingMode',
  }),
});

/** POST /doctor/match — scheduled consultations only; instant visits have their own flow. */
export const matchDoctorSlotSchema = z.object({
  body: z.object({
    consultationType: z.nativeEnum(ConsultationType),
    scheduledAt: z.string().datetime({ offset: true, message: 'Invalid ISO datetime string' }),
    speciality: z.string().trim().max(120).optional(),
    symptoms: z.array(z.string().trim().max(80)).max(20).optional(),
    doctorId: z.string().uuid('Invalid doctor ID').optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
});

export const bookDoctorSchema = z.object({
  body: z.object({
    doctorId: z.string().uuid('Invalid doctor ID').optional(),
    bookingMode: z.nativeEnum(BookingMode),
    consultationType: z.nativeEnum(ConsultationType),
    scheduledAt: z.string().datetime({ message: 'Invalid ISO datetime string' }),
    
    speciality: z.string().optional(),
    symptoms: z.array(z.string()).optional(),
    severityLevel: z.nativeEnum(SeverityLevel).optional(),
    
    patientDetails: z.object({
      name: z.string().min(1, 'Name is required'),
      phone: z.string().min(1, 'Phone is required'),
      age: z.number().positive(),
      gender: z.enum(['MALE', 'FEMALE', 'OTHER']),
      mainConcern: z.string().optional(),
      symptoms: z.array(z.string()).optional(),
    }),
    
    address: z.string().optional(),
    // Optional until the customer apps ship coordinates; the gate for this domain
    // is dry-run until then (see locations/serviceability.config.ts).
    addressLat: z.number().min(-90).max(90).optional(),
    addressLng: z.number().min(-180).max(180).optional(),
    // An existing prescription/report the patient attaches at booking time. Was
    // missing here, so the validate middleware silently stripped it from every
    // request before the booking was ever created — the file uploaded fine, but
    // the link never reached the doctor.
    prescriptionUrl: z.string().optional(),
    paymentMethod: z.string().optional(),
    walletReference: z.string().optional(),
  }).refine((data) => {
    if (data.consultationType === ConsultationType.HOME_VISIT && !data.address) {
      return false;
    }
    return true;
  }, {
    message: 'Address is required for home visits',
    path: ['address'],
  }).refine((data) => {
    if (data.bookingMode === BookingMode.SPECIFIC && !data.doctorId) {
      return false;
    }
    return true;
  }, {
    message: 'Doctor ID is required for SPECIFIC booking mode',
    path: ['doctorId'],
  }),
});

export const updateDoctorSettingsSchema = z.object({
  body: z.object({
    isOnline: z.boolean().optional(),
    consultationVideo: z.boolean().optional(),
    consultationHome: z.boolean().optional(),
    specialityId: z.string().uuid().optional(),
    symptomIds: z.array(z.string().uuid()).optional(),
    workingHoursStart: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)').optional(),
    workingHoursEnd: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)').optional(),
    slotDurationMinutes: z.number().int().positive().optional(),
  }),
});

export const getDoctorsSchema = z.object({
  query: z.object({
    page: z.string().regex(/^\d+$/).optional(),
    limit: z.string().regex(/^\d+$/).optional(),
    speciality: z.string().optional(),
    // Preferred over the name: exact, and immune to near-duplicate speciality names.
    specialityId: z.string().uuid().optional(),
    // Offline doctors are hidden from patients by default. Back-office callers
    // can opt in to the full list.
    includeOffline: z.enum(['true', 'false']).optional(),
    // Accepted and ignored: older app builds still send it, and rejecting it
    // would 400 their doctor list.
    onlineOnly: z.enum(['true', 'false']).optional(),
    consultationMode: z.enum(['ONLINE', 'HOME', 'CLINIC']).optional(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD format').optional(),
    gender: z.string().optional(),
    minExperience: z.string().regex(/^\d+$/).optional(),
    locationLat: z.string().optional(),
    locationLng: z.string().optional(),
  }),
});

export const getDoctorSlotsSchema = z.object({
  query: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD format').optional(),
  }),
});

export const cancelBookingSchema = z.object({
  body: z.object({
    reason: z.string().min(5, 'Reason must be at least 5 characters').optional(),
  }),
});

export const rescheduleBookingSchema = z.object({
  body: z.object({
    newScheduledAt: z.string().datetime({ message: 'Invalid ISO datetime string' }),
  }),
});

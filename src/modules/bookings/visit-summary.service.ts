import prisma from '../../utils/prisma';
import { Role } from '@prisma/client';
import { NotFoundError, ForbiddenError, ConflictError } from '../../utils/errors';

/** Everything a provider recorded about a completed visit, in one shape. */
export interface VisitSummary {
  bookingId: string;
  bookingType: 'DOCTOR' | 'SERVICE' | 'NURSING';
  serviceLabel: string | null;
  completedAt: Date | null;
  isCompleted: boolean;
  incompleteReason: string | null;

  summary: string | null;
  diagnosis: string | null;
  providerNote: string | null;

  vitals: Record<string, string> | null;
  medications: Array<{
    medicineName: string;
    dose: string;
    frequency: string;
    duration: string;
    instructions: string | null;
    beforeAfterFood: string | null;
  }>;

  followUp: {
    required: boolean;
    nextVisitDate: Date | null;
    notes: string | null;
  } | null;

  prescriptionUrl: string | null;
  attachments: Array<{ url: string; name?: string; type?: string }>;
  /** Consumables/materials the provider used and charged for. */
  extraItems: Array<{ name: string; price: number; quantity?: number }>;

  provider: { name: string | null; role: string | null } | null;
}

/** Non-empty vitals only — an all-null block is noise in the UI. */
function collectVitals(s: any): Record<string, string> | null {
  const map: Record<string, string | null> = {
    'Blood Pressure': s.vitalsBloodPressure,
    'Blood Sugar': s.vitalsBloodSugar,
    'Heart Rate': s.vitalsHeartRate,
    'Oxygen Level': s.vitalsOxygenLevel,
    Temperature: s.vitalsTemperature,
    Weight: s.vitalsWeight,
    Other: s.vitalsOther,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (v && String(v).trim()) out[k] = String(v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * When the visit finished. Only ServiceBooking carries a real `completedAt`;
 * for the other two the closest honest signal is when the row last changed
 * after being marked complete.
 */
function completionTime(status: string, updatedAt: Date): Date | null {
  return status === 'COMPLETED' ? updatedAt : null;
}

/**
 * Extra materials recorded against a ServiceBooking.
 *
 * ServiceBooking has no JSON column of its own, and the app already stores a
 * structured blob in `notes`, so the provider's extras are merged in there
 * under `extraItems` (see PartnerNurseService.calculatePayment).
 */
function extraItemsFromNotes(notes: string | null): Array<{ name: string; price: number }> {
  if (!notes) return [];
  const trimmed = notes.trim();
  if (!trimmed.startsWith('{')) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed.extraItems) ? parsed.extraItems : [];
  } catch {
    return [];
  }
}

/** Tolerates both a JSON string and an already-parsed column. */
function parseJsonArray(raw: unknown): any[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function recordedVisitNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw)?.visitSummary;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch { return null; }
}

export class VisitSummaryService {
  /**
   * The visit record for one booking, whichever table it lives in.
   *
   * Doctors write a full ConsultationSummary; the home-care partners record a
   * prescription and the consumables they used. Both were previously only
   * readable by the provider who wrote them — the patient and admin had no way
   * to see what happened during a visit they paid for.
   */
  static async get(
    bookingId: string,
    requester: { id?: string; staffId?: string; role?: Role }
  ): Promise<VisitSummary> {
    const doctorBooking = await prisma.doctorBooking.findUnique({
      where: { id: bookingId },
      include: {
        patient: { select: { userId: true } },
        doctor: {
          select: {
            staffProfileId: true,
            staffProfile: { select: { user: { select: { name: true } } } },
          },
        },
        consultationSummary: { include: { medications: true } },
      },
    });

    if (doctorBooking) {
      this.assertAccess(requester, {
        patientUserId: doctorBooking.patient?.userId,
        staffProfileId: doctorBooking.doctor?.staffProfileId,
      });

      const collection = await prisma.providerCollection.findUnique({ where: { bookingId } });
      this.assertClosed(requester, doctorBooking, collection);
      const s: any = doctorBooking.consultationSummary;
      return {
        bookingId,
        bookingType: 'DOCTOR',
        serviceLabel: doctorBooking.speciality ?? 'Doctor Consultation',
        completedAt: completionTime(doctorBooking.status, doctorBooking.updatedAt),
        isCompleted: s?.isCompleted ?? false,
        incompleteReason: s?.incompleteReason ?? null,
        summary: s?.summary ?? null,
        diagnosis: s?.diagnosis ?? null,
        providerNote: s?.doctorNote ?? null,
        vitals: s ? collectVitals(s) : null,
        medications: (s?.medications ?? []).map((m: any) => ({
          medicineName: m.medicineName,
          dose: m.dose,
          frequency: m.frequency,
          duration: m.duration,
          instructions: m.instructions ?? null,
          beforeAfterFood: m.beforeAfterFood ?? null,
        })),
        followUp: s
          ? {
              required: s.followUpRequired,
              nextVisitDate: s.nextVisitDate ?? null,
              notes: s.followUpNotes ?? null,
            }
          : null,
        prescriptionUrl: s?.prescriptionUrl ?? null,
        attachments: parseJsonArray(s?.attachments),
        extraItems: collection?.status === 'PAID' ? parseJsonArray(collection.items) : [],
        provider: {
          name: doctorBooking.doctor?.staffProfile?.user?.name ?? null,
          role: 'Doctor',
        },
      };
    }

    const nursingRequest = await prisma.nursingRequest.findUnique({
      where: { id: bookingId },
      include: {
        patient: { select: { userId: true } },
        nurse: {
          select: { id: true, staffType: true, user: { select: { name: true } } },
        },
        nursingService: { select: { name: true } },
        timeline: { where: { status: 'COMPLETED' }, orderBy: { timestamp: 'desc' }, take: 1 },
      },
    });

    if (nursingRequest) {
      this.assertAccess(requester, {
        patientUserId: nursingRequest.patient?.userId,
        staffProfileId: nursingRequest.nurseId ?? undefined,
      });

      const collection = await prisma.providerCollection.findUnique({ where: { bookingId } });
      this.assertClosed(requester, nursingRequest, collection);
      return {
        bookingId,
        bookingType: 'NURSING',
        serviceLabel: nursingRequest.nursingService?.name ?? 'Home Care Visit',
        completedAt: completionTime(nursingRequest.status, nursingRequest.updatedAt),
        isCompleted: nursingRequest.status === 'COMPLETED',
        incompleteReason: null,
        summary: recordedVisitNote(nursingRequest.timeline?.[0]?.notes),
        diagnosis: null,
        providerNote: null,
        vitals: null,
        medications: [],
        followUp: null,
        prescriptionUrl: nursingRequest.prescriptionUrl ?? null,
        attachments: [],
        extraItems: collection?.status === 'PAID' ? parseJsonArray(collection.items) : parseJsonArray(nursingRequest.consumables),
        provider: {
          name: nursingRequest.nurse?.user?.name ?? null,
          role: nursingRequest.nurse?.staffType ?? 'Nurse',
        },
      };
    }

    const serviceBooking = await prisma.serviceBooking.findUnique({
      where: { id: bookingId },
      include: {
        patient: { select: { userId: true } },
        staff: {
          select: { id: true, staffType: true, user: { select: { name: true } } },
        },
      },
    });

    if (serviceBooking) {
      this.assertAccess(requester, {
        patientUserId: serviceBooking.patient?.userId,
        staffProfileId: serviceBooking.staffId ?? undefined,
      });

      const collection = await prisma.providerCollection.findUnique({ where: { bookingId } });
      this.assertClosed(requester, serviceBooking, collection);
      return {
        bookingId,
        bookingType: 'SERVICE',
        serviceLabel: serviceBooking.serviceType,
        completedAt: serviceBooking.completedAt ?? null,
        isCompleted: serviceBooking.status === 'COMPLETED',
        incompleteReason: null,
        // `notes` is the patient's own booking form (name, phone, address,
        // payment method) that the app packs as JSON — not anything the
        // provider wrote. Surfacing it here dumped that raw blob into the
        // patient's "Visit Summary" as if a clinician had written it.
        summary: recordedVisitNote(serviceBooking.notes),
        diagnosis: null,
        providerNote: null,
        vitals: null,
        medications: [],
        followUp: null,
        prescriptionUrl: serviceBooking.prescriptionUrl ?? null,
        attachments: [],
        extraItems: collection?.status === 'PAID' ? parseJsonArray(collection.items) : extraItemsFromNotes(serviceBooking.notes),
        provider: {
          name: serviceBooking.staff?.user?.name ?? null,
          role: serviceBooking.staff?.staffType ?? null,
        },
      };
    }

    throw new NotFoundError('Booking not found');
  }

  /**
   * The visit report exists only once the visit is fully closed: the full
   * payment is collected (booking paid and any provider collection settled)
   * and the completion OTP is verified. Every completion path now requires
   * that OTP, so COMPLETED is the verified signal. Admins keep access for
   * support.
   */
  private static assertClosed(
    requester: { role?: Role },
    booking: { status: string; isPaid?: boolean | null; paymentStatus?: string | null },
    collection: { status: string } | null
  ): void {
    if (requester.role === Role.ADMIN) return;
    const paid = booking.isPaid === true || booking.paymentStatus === 'PAID';
    if (booking.status !== 'COMPLETED' || !paid || (collection && collection.status !== 'PAID')) {
      throw new ConflictError(
        'The visit report is available once payment is fully collected and the completion OTP is verified.'
      );
    }
  }

  /** Patient who owns it, the assigned provider, or an admin. */
  private static assertAccess(
    requester: { id?: string; staffId?: string; role?: Role },
    booking: { patientUserId?: string | null; staffProfileId?: string | null }
  ): void {
    if (requester.role === Role.ADMIN) return;
    if (requester.role === Role.STAFF) {
      if (requester.staffId && requester.staffId === booking.staffProfileId) return;
      throw new ForbiddenError('This visit is not assigned to you.');
    }
    if (requester.id && requester.id === booking.patientUserId) return;
    throw new ForbiddenError('You do not have access to this visit.');
  }
}

export default VisitSummaryService;

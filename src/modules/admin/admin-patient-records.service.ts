import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { NotFoundError } from '../../utils/errors';
import { decrypt, decryptJSON } from '../../utils/crypto';

/**
 * What the admin panel shows about one patient account: the full detail of a
 * booking it made, and every health record on file for it.
 *
 * Bookings live in three tables (ServiceBooking, DoctorBooking,
 * NursingRequest) and the patient typed in at checkout may not be the account
 * holder: "Harsh Ranjan" can book a nurse for "Julius Robert". So every
 * booking carries both: `bookedBy` (the account) and `patientEntered` (what
 * was typed).
 */

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** The account that made a booking. */
export interface BookingAccount {
  userId: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  /** The ID the admin panel shows, e.g. #PT-B2F07. */
  patientCode: string | null;
  profilePicUrl: string | null;
}

type PatientWithUser = {
  userId?: string | null;
  profilePicUrl?: string | null;
  user?: { id?: string | null; name?: string | null; phone?: string | null; email?: string | null } | null;
} | null | undefined;

/** The admin panel's patient ID: the last five characters of the user id. */
export function patientCode(userId: string | null | undefined): string | null {
  return userId ? `#PT-${userId.slice(-5).toUpperCase()}` : null;
}

export function bookingAccount(patient: PatientWithUser): BookingAccount {
  const userId = patient?.user?.id ?? patient?.userId ?? null;
  return {
    userId,
    name: patient?.user?.name ?? null,
    phone: patient?.user?.phone ?? null,
    email: patient?.user?.email ?? null,
    patientCode: patientCode(userId),
    profilePicUrl: patient?.profilePicUrl ?? null,
  };
}

/** Adds `bookedBy` to a booking row that includes `patient.user`. */
export function withBookedBy<T extends { patient?: PatientWithUser }>(booking: T): T & { bookedBy: BookingAccount } {
  return { ...booking, bookedBy: bookingAccount(booking.patient) };
}

/** Newest booking first, by when it was made. */
export function newestFirst<T extends { createdAt: Date | string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

const NOTES_MARKER = '__docnity__';

/** The JSON the apps pack into `notes` / `patientDetails`; plain text becomes the concern. */
export function parseBookingNotes(raw: string | null | undefined): Record<string, any> {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        delete parsed[NOTES_MARKER];
        return parsed;
      }
    } catch {
      // Not JSON after all: treat it as text.
    }
  }
  return { concern: trimmed };
}

/** The patient details typed in at checkout. */
export interface EnteredPatient {
  name: string | null;
  phone: string | null;
  age: string | null;
  gender: string | null;
  relation: string | null;
  concern: string | null;
  /** Everyone on a multi-patient booking (lab packages). */
  others: Array<Record<string, any>>;
}

const text = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

export function enteredPatient(notes: Record<string, any>): EnteredPatient {
  const first = Array.isArray(notes.patients) && notes.patients.length > 0 ? notes.patients[0] : {};
  return {
    name: text(notes.patientName ?? notes.name ?? first.name),
    phone: text(notes.patientPhone ?? notes.phone ?? first.phone),
    age: text(notes.patientAge ?? notes.age ?? first.age),
    gender: text(notes.patientGender ?? notes.gender ?? first.gender),
    relation: text(notes.relation ?? first.relation),
    concern: text(notes.concern ?? notes.mainConcern ?? first.mainConcern),
    others: Array.isArray(notes.patients) ? notes.patients.slice(1) : [],
  };
}

/** Digits only, without an Indian country code, for comparing phone numbers. */
const phoneKey = (v: string | null) => (v ? v.replace(/\D/g, '').replace(/^(91)(?=\d{10}$)/, '') : '');

/** True when the details typed in name someone other than the account holder. */
export function bookedForSomeoneElse(account: BookingAccount, entered: EnteredPatient): boolean {
  const nameDiffers = !!entered.name && !!account.name && entered.name.trim().toLowerCase() !== account.name.trim().toLowerCase();
  const phoneDiffers = !!entered.phone && !!account.phone && phoneKey(entered.phone) !== phoneKey(account.phone);
  return nameDiffers || phoneDiffers;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ---------------------------------------------------------------------------
// Invoice
// ---------------------------------------------------------------------------

export interface InvoiceLine {
  kind: 'SERVICE' | 'DISCOUNT' | 'FEE' | 'EXTRA';
  label: string;
  quantity: number;
  rate: number;
  amount: number;
}

export interface BookingInvoice {
  lines: InvoiceLine[];
  /** What the booking itself charged (service − discount + fees). */
  bookingTotal: number;
  /** Medical items the provider added at the visit. */
  extrasTotal: number;
  total: number;
  received: number;
  due: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The invoice for a booking, line by line.
 *
 * On a service booking `amount` is the price after the coupon plus Docnity's
 * fees (BookingFee rows), so the service line is worked back from it. Medical
 * items a provider adds at the visit (ProviderCollection.items) are billed on
 * top of the booking.
 */
export function buildInvoice(input: {
  kind: AdminBookingKind;
  serviceLabel: string;
  bookingTotal: number;
  /** Included in bookingTotal only on service bookings. */
  discount: number;
  couponCode: string | null;
  fees: { label: string; amount: number }[];
  quantity: number;
  isPaid: boolean;
  paymentStatus: string | null;
  splits: { amount: number; status: string }[];
  walletAmount: number;
  collection: { items: unknown; amount: unknown; extraAmount: unknown; status: string } | null;
}): BookingInvoice {
  const feeTotal = input.fees.reduce((sum, f) => sum + f.amount, 0);
  const discountInside = input.kind === 'SERVICE' && input.discount > 0;
  const serviceGross = Math.max(0, input.bookingTotal - feeTotal + (discountInside ? input.discount : 0));
  const quantity = input.quantity > 1 ? input.quantity : 1;

  const lines: InvoiceLine[] = [
    { kind: 'SERVICE', label: input.serviceLabel, quantity, rate: round2(serviceGross / quantity), amount: round2(serviceGross) },
  ];
  if (discountInside) {
    lines.push({
      kind: 'DISCOUNT',
      label: input.couponCode ? `Coupon discount (${input.couponCode})` : 'Discount',
      quantity: 1,
      rate: -input.discount,
      amount: -input.discount,
    });
  }
  for (const f of input.fees) lines.push({ kind: 'FEE', label: f.label, quantity: 1, rate: f.amount, amount: f.amount });

  const rawItems = Array.isArray(input.collection?.items) ? (input.collection!.items as any[]) : [];
  for (const item of rawItems) {
    const qty = Number(item?.quantity) > 0 ? Number(item.quantity) : 1;
    const price = Number(item?.price) || 0;
    lines.push({ kind: 'EXTRA', label: String(item?.name ?? 'Extra item'), quantity: qty, rate: price, amount: round2(price * qty) });
  }
  const itemsTotal = lines.filter((l) => l.kind === 'EXTRA').reduce((sum, l) => sum + l.amount, 0);
  const extrasTotal = round2(itemsTotal || (num(input.collection?.extraAmount) ?? 0));
  const total = round2(input.bookingTotal + extrasTotal);

  const bookingPaid = input.isPaid || input.paymentStatus === 'PAID';
  let received = bookingPaid
    ? input.bookingTotal
    : input.splits.length > 0
      ? input.splits.filter((sp) => sp.status === 'PAID').reduce((sum, sp) => sum + sp.amount, 0)
      : input.walletAmount;
  // A settled visit collection covers what was still owed plus the extras.
  if (String(input.collection?.status ?? '').toUpperCase() === 'PAID') received += num(input.collection?.amount) ?? 0;
  received = round2(Math.min(total, Math.max(0, received)));

  return { lines, bookingTotal: input.bookingTotal, extrasTotal, total, received, due: round2(Math.max(0, total - received)) };
}

// ---------------------------------------------------------------------------
// Booking detail
// ---------------------------------------------------------------------------

export type AdminBookingKind = 'SERVICE' | 'DOCTOR' | 'NURSING';

export interface TimelineEntry {
  at: Date;
  status: string;
  note: string | null;
  source: 'BOOKING' | 'TIMELINE' | 'EVENT';
}

const userSelect = { select: { id: true, name: true, phone: true, email: true } } as const;
const providerUser = { select: { id: true, name: true, phone: true } } as const;

function providerOf(staff: any): { id: string; userId: string | null; name: string | null; phone: string | null; staffType: string | null } | null {
  if (!staff) return null;
  return {
    id: staff.id,
    userId: staff.userId ?? staff.user?.id ?? null,
    name: staff.user?.name ?? null,
    phone: staff.user?.phone ?? null,
    staffType: staff.staffType ?? null,
  };
}

async function loadBooking(id: string): Promise<{ kind: AdminBookingKind; row: any } | null> {
  const service = await prisma.serviceBooking.findUnique({
    where: { id },
    include: {
      patient: { include: { user: userSelect } },
      staff: { include: { user: providerUser } },
      paymentSplits: { orderBy: { createdAt: 'asc' } },
      attendanceSessions: { orderBy: { dayNumber: 'asc' } },
      labReports: { orderBy: { createdAt: 'desc' }, select: { id: true, title: true, status: true, releasedAt: true, createdAt: true } },
      review: true,
    },
  });
  if (service) return { kind: 'SERVICE', row: service };

  const doctor = await prisma.doctorBooking.findUnique({
    where: { id },
    include: {
      patient: { include: { user: userSelect } },
      doctor: { include: { staffProfile: { include: { user: providerUser } } } },
      timelines: { orderBy: { createdAt: 'asc' } },
      consultationSummary: { include: { medications: true } },
      reviews: true,
    },
  });
  if (doctor) return { kind: 'DOCTOR', row: doctor };

  const nursing = await prisma.nursingRequest.findUnique({
    where: { id },
    include: {
      patient: { include: { user: userSelect } },
      nurse: { include: { user: providerUser } },
      nursingService: { select: { id: true, name: true } },
      carePlan: { select: { id: true, name: true } },
      timeline: { orderBy: { timestamp: 'asc' } },
      reports: { orderBy: { uploadedAt: 'desc' } },
      attendanceSessions: { orderBy: { dayNumber: 'asc' } },
      review: true,
    },
  });
  if (nursing) return { kind: 'NURSING', row: nursing };

  return null;
}

/**
 * Every field of one booking, whichever table it is in, for the admin's full
 * booking view.
 */
export async function getAdminBookingDetail(id: string) {
  const found = await loadBooking(id);
  if (!found) throw new NotFoundError('Booking not found.');
  const { kind, row } = found;

  const [events, couponRedemptions, walletTransactions, refunds, fees, collection] = await Promise.all([
    prisma.bookingEvent.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'asc' } }),
    prisma.couponRedemption.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'asc' } }),
    prisma.patientWalletTransaction.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'asc' } }),
    prisma.bookingRefund.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'asc' } }),
    prisma.bookingFee.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'asc' } }),
    prisma.providerCollection.findUnique({ where: { bookingId: id } }),
  ]);

  const notes = parseBookingNotes(kind === 'SERVICE' ? row.notes : row.patientDetails);
  const bookedBy = bookingAccount(row.patient);
  const patientEntered = enteredPatient(notes);

  const serviceType: string = kind === 'SERVICE' ? row.serviceType : kind === 'DOCTOR' ? 'DOCTOR_VISIT' : 'NURSE_VISIT';
  const serviceName: string | null =
    kind === 'NURSING'
      ? row.nursingService?.name ?? text(notes.serviceName)
      : kind === 'DOCTOR'
        ? text(row.speciality) ?? text(notes.serviceName)
        : text(notes.serviceName);

  const location =
    kind === 'DOCTOR'
      ? { address: text(row.address) ?? text(notes.address), lat: row.addressLat ?? null, lng: row.addressLng ?? null }
      : kind === 'NURSING'
        ? { address: text(row.address) ?? text(notes.address), lat: row.startLocationLat ?? null, lng: row.startLocationLng ?? null }
        : { address: text(notes.address), lat: row.startLocationLat ?? null, lng: row.startLocationLng ?? null };

  const total = num(kind === 'NURSING' ? row.estimatedPrice : row.amount) ?? num(notes.amount) ?? num(notes.totalPrice) ?? 0;
  const couponDiscount = couponRedemptions.reduce((sum, r) => sum + (num(r.discount) ?? 0), 0);
  const discount = kind === 'SERVICE' ? num(row.discountAmount) ?? 0 : couponDiscount;
  const walletAmount =
    kind === 'SERVICE'
      ? num(row.walletAmount) ?? 0
      : walletTransactions.filter((t) => !t.isCredit && t.status === 'COMPLETED').reduce((sum, t) => sum + (num(t.amount) ?? 0), 0);
  const feeLines = fees.map((f) => ({ label: f.label, amount: num(f.amount) ?? 0 }));

  const provider =
    kind === 'DOCTOR' ? providerOf(row.doctor?.staffProfile) : kind === 'NURSING' ? providerOf(row.nurse) : providerOf(row.staff);

  const timeline: TimelineEntry[] = [{ at: row.createdAt, status: 'BOOKED', note: null, source: 'BOOKING' }];
  if (kind === 'DOCTOR') {
    for (const t of row.timelines ?? []) timeline.push({ at: t.createdAt, status: t.status, note: t.notes ?? null, source: 'TIMELINE' });
  } else if (kind === 'NURSING') {
    for (const t of row.timeline ?? []) timeline.push({ at: t.timestamp, status: t.status, note: t.notes ?? null, source: 'TIMELINE' });
  }
  for (const e of events) {
    const moved = e.kind === 'RESCHEDULED' && e.toAt ? ` (${e.fromAt?.toISOString() ?? '?'} → ${e.toAt.toISOString()})` : '';
    timeline.push({ at: e.createdAt, status: e.kind, note: [`By ${e.actor}`, e.reason].filter(Boolean).join(': ') + moved, source: 'EVENT' });
  }
  if (row.completedAt) timeline.push({ at: row.completedAt, status: 'COMPLETED', note: null, source: 'BOOKING' });
  timeline.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  const cancellation = [...events].reverse().find((e) => e.kind === 'CANCELLED') ?? null;

  return {
    kind,
    id: row.id,
    bookingNumber: row.bookingNumber ?? null,
    serviceType,
    serviceName,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    bookedBy,
    patientEntered,
    bookedForSomeoneElse: bookedForSomeoneElse(bookedBy, patientEntered),
    notes,
    schedule: {
      scheduledAt: row.scheduledAt,
      completedAt: row.completedAt ?? null,
      consultationType: row.consultationType ?? null,
      bookingMode: row.bookingMode ?? null,
      consultationMode: text(notes.consultationMode),
      shiftType: row.shiftType ?? text(notes.shiftName),
      nurseCount: row.nurseCount ?? num(notes.numberOfNurses),
      visitsPerDay: row.visitsPerDay ?? num(notes.visitsPerDay),
      visitTimes: row.visitTimes ?? [],
      visitDates: row.visitDates?.length ? row.visitDates : Array.isArray(notes.visitDates) ? notes.visitDates : [],
      slot: text(notes.slot) ?? text(notes.deliverySlot),
      longTermSchedule: notes.longTermSchedule ?? null,
      staffGenderPreference: row.staffGenderPreference ?? text(notes.staffGenderPreference),
    },
    location,
    amounts: {
      total,
      discount,
      couponCode: (kind === 'SERVICE' ? row.couponCode : null) ?? couponRedemptions[0]?.code ?? null,
      walletAmount,
      dueAfterWallet: Math.max(0, total - walletAmount),
      fees: feeLines,
      doctorFee: kind === 'DOCTOR' ? num(row.doctorFee) : null,
      platformCommission: kind === 'DOCTOR' ? num(row.platformCommission) : null,
    },
    payment: {
      method: row.paymentMethod ?? text(notes.paymentMethod),
      status: row.paymentStatus ?? null,
      isPaid: !!row.isPaid,
      razorpayOrderId: row.razorpayOrderId ?? null,
      razorpayPaymentId: row.razorpayPaymentId ?? null,
      splits: (row.paymentSplits ?? []).map((s: any) => ({
        method: s.method,
        amount: num(s.amount) ?? 0,
        status: s.status,
        reference: s.reference ?? null,
        settledAt: s.settledAt ?? null,
      })),
    },
    couponRedemptions,
    walletTransactions,
    refunds,
    collection,
    invoice: buildInvoice({
      kind,
      serviceLabel: serviceName ?? serviceType.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      bookingTotal: total,
      discount,
      couponCode: (kind === 'SERVICE' ? row.couponCode : null) ?? couponRedemptions[0]?.code ?? null,
      fees: feeLines,
      quantity: notes.longTermSchedule?.careDays ?? (row.visitDates?.length || (Array.isArray(notes.visitDates) ? notes.visitDates.length : 0)),
      isPaid: !!row.isPaid,
      paymentStatus: row.paymentStatus ?? null,
      splits: (row.paymentSplits ?? []).map((sp: any) => ({ amount: num(sp.amount) ?? 0, status: sp.status })),
      walletAmount,
      collection,
    }),
    provider,
    timeline,
    cancellation: cancellation ? { at: cancellation.createdAt, actor: cancellation.actor, reason: cancellation.reason ?? null } : null,
    attendanceSessions: row.attendanceSessions ?? [],
    labReports: row.labReports ?? [],
    nursingReports: row.reports ?? [],
    consultationSummary: row.consultationSummary ?? null,
    prescriptionUrl: row.prescriptionUrl ?? text(notes.prescriptionUrl),
    completionOtp: row.completionOtp ?? null,
    carePlan: row.carePlan ?? null,
    symptoms: row.symptoms ?? [],
    severityLevel: row.severityLevel ?? null,
    review: row.review ?? row.reviews?.[0] ?? null,
  };
}

// ---------------------------------------------------------------------------
// Health records
// ---------------------------------------------------------------------------

export type HealthRecordKind = 'EMR' | 'CONSULTATION' | 'LAB_REPORT' | 'NURSING_REPORT' | 'PRESCRIPTION';

export interface HealthRecord {
  id: string;
  kind: HealthRecordKind;
  title: string;
  date: Date;
  bookingId: string | null;
  bookingNumber: number | null;
  provider: string | null;
  /** A link the admin can open, where the record is a file. */
  url: string | null;
  status: string | null;
  details: Record<string, unknown>;
}

async function signedUrl(key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  try {
    // Loaded on use: the S3 client (and its ESM-only deps) should not load
    // with the admin routes.
    const { UploadsService } = await import('../uploads/uploads.service');
    return await UploadsService.getPresignedUrl(key, 3600);
  } catch (err: any) {
    logger.error(`Could not sign health record file ${key}: ${err.message}`);
    return null;
  }
}

/**
 * Every health record on one patient account, newest first: clinical notes
 * (EMR), consultation summaries with their prescriptions, lab reports, nursing
 * reports and prescriptions uploaded with a booking.
 */
export async function getPatientHealthRecords(userId: string, requestedBy?: string): Promise<{ patientId: string | null; records: HealthRecord[] }> {
  const profile = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!profile) return { patientId: null, records: [] };
  const patientId = profile.id;

  const [emr, consultations, labReports, nursingReports, serviceRx, nursingRx, pharmacyRx] = await Promise.all([
    prisma.eMRRecord.findMany({
      where: { patientId },
      include: { staff: { include: { user: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.consultationSummary.findMany({
      where: { booking: { patientId } },
      include: {
        medications: true,
        booking: { select: { id: true, bookingNumber: true, doctor: { include: { staffProfile: { include: { user: { select: { name: true } } } } } } } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.labReport.findMany({
      where: { booking: { patientId } },
      include: { booking: { select: { id: true, bookingNumber: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.nursingReport.findMany({
      where: { nursingRequest: { patientId } },
      include: { nursingRequest: { select: { id: true, bookingNumber: true, nurse: { include: { user: { select: { name: true } } } } } } },
      orderBy: { uploadedAt: 'desc' },
    }),
    prisma.serviceBooking.findMany({
      where: { patientId, prescriptionUrl: { not: null } },
      select: { id: true, bookingNumber: true, serviceType: true, prescriptionUrl: true, createdAt: true },
    }),
    prisma.nursingRequest.findMany({
      where: { patientId, prescriptionUrl: { not: null } },
      select: { id: true, bookingNumber: true, prescriptionUrl: true, createdAt: true },
    }),
    prisma.pharmacyOrder.findMany({
      where: { patientId, prescriptionUrl: { not: null } },
      select: { id: true, bookingNumber: true, prescriptionUrl: true, createdAt: true },
    }),
  ]);

  const records: HealthRecord[] = [];

  for (const r of emr) {
    let details: Record<string, unknown>;
    try {
      details = {
        notes: decrypt(r.notesEncrypted),
        vitals: r.vitalsEncrypted ? decryptJSON(r.vitalsEncrypted) : null,
        prescriptions: r.prescEncrypted ? decryptJSON(r.prescEncrypted) : null,
        carePlan: r.planEncrypted ? decrypt(r.planEncrypted) : null,
      };
    } catch (err) {
      logger.error(`EMR decryption failed for record ${r.id}: ${(err as Error).message}`);
      details = { error: 'This record could not be decrypted.' };
    }
    records.push({
      id: r.id,
      kind: 'EMR',
      title: 'Clinical notes',
      date: r.createdAt,
      bookingId: null,
      bookingNumber: null,
      provider: r.staff?.user?.name ?? null,
      url: null,
      status: null,
      details,
    });
  }

  for (const c of consultations) {
    records.push({
      id: c.id,
      kind: 'CONSULTATION',
      title: c.diagnosis ? `Consultation: ${c.diagnosis}` : 'Consultation summary',
      date: c.createdAt,
      bookingId: c.booking?.id ?? c.bookingId,
      bookingNumber: c.booking?.bookingNumber ?? null,
      provider: c.booking?.doctor?.staffProfile?.user?.name ?? null,
      url: c.prescriptionUrl ?? null,
      status: c.isCompleted ? 'COMPLETED' : 'INCOMPLETE',
      details: {
        diagnosis: c.diagnosis,
        summary: c.summary,
        doctorNote: c.doctorNote,
        incompleteReason: c.incompleteReason,
        vitals: {
          bloodPressure: c.vitalsBloodPressure,
          bloodSugar: c.vitalsBloodSugar,
          heartRate: c.vitalsHeartRate,
          oxygenLevel: c.vitalsOxygenLevel,
          temperature: c.vitalsTemperature,
          weight: c.vitalsWeight,
          other: c.vitalsOther,
        },
        followUpRequired: c.followUpRequired,
        nextVisitDate: c.nextVisitDate,
        followUpNotes: c.followUpNotes,
        medications: c.medications,
        attachments: parseAttachments(c.attachments),
      },
    });
  }

  const labUrls = await Promise.all(labReports.map((r) => signedUrl(r.fileKey ?? r.sourceKey)));
  labReports.forEach((r, i) => {
    records.push({
      id: r.id,
      kind: 'LAB_REPORT',
      title: r.title,
      date: r.releasedAt ?? r.createdAt,
      bookingId: r.booking?.id ?? r.bookingId,
      bookingNumber: r.booking?.bookingNumber ?? null,
      provider: null,
      url: labUrls[i],
      status: r.status,
      details: { notes: r.notes ?? null, uploadedAt: r.createdAt, releasedAt: r.releasedAt },
    });
  });

  for (const r of nursingReports) {
    records.push({
      id: r.id,
      kind: 'NURSING_REPORT',
      title: r.description || 'Nursing report',
      date: r.uploadedAt,
      bookingId: r.nursingRequest?.id ?? r.nursingRequestId,
      bookingNumber: r.nursingRequest?.bookingNumber ?? null,
      provider: r.nursingRequest?.nurse?.user?.name ?? null,
      url: r.fileUrl,
      status: null,
      details: {},
    });
  }

  // A pharmacy order is not a booking the admin booking view can open, so it
  // carries its id in `details` rather than as `bookingId`.
  const prescription = (
    b: { id: string; bookingNumber: number | null; prescriptionUrl: string | null; createdAt: Date },
    source: string,
    isBooking = true,
  ) =>
    records.push({
      id: `rx-${b.id}`,
      kind: 'PRESCRIPTION',
      title: `Prescription uploaded with ${source}`,
      date: b.createdAt,
      bookingId: isBooking ? b.id : null,
      bookingNumber: b.bookingNumber,
      provider: null,
      url: b.prescriptionUrl,
      status: null,
      details: isBooking ? { source } : { source, pharmacyOrderId: b.id },
    });
  for (const b of serviceRx) prescription(b, readable(b.serviceType));
  for (const b of nursingRx) prescription(b, 'nurse visit');
  for (const b of pharmacyRx) prescription(b, 'pharmacy order', false);

  if (emr.length > 0 && requestedBy) {
    // Reading clinical notes is audited, as it is for providers.
    await prisma.auditLog
      .create({ data: { userId: requestedBy, action: 'READ_EMR', details: `Admin read EMR records for patient profile ${patientId} (${emr.length}).` } })
      .catch((err: Error) => logger.error(`Could not audit EMR read: ${err.message}`));
  }

  records.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  return { patientId, records };
}

function readable(serviceType: string): string {
  return serviceType.toLowerCase().replace(/_/g, ' ');
}

function parseAttachments(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

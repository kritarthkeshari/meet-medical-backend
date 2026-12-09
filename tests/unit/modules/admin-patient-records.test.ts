const mockPrisma = {
  serviceBooking: { findUnique: jest.fn(), findMany: jest.fn() },
  doctorBooking: { findUnique: jest.fn() },
  nursingRequest: { findUnique: jest.fn(), findMany: jest.fn() },
  bookingEvent: { findMany: jest.fn() },
  couponRedemption: { findMany: jest.fn() },
  patientWalletTransaction: { findMany: jest.fn() },
  bookingRefund: { findMany: jest.fn() },
  bookingFee: { findMany: jest.fn() },
  providerCollection: { findUnique: jest.fn() },
  patientProfile: { findUnique: jest.fn() },
  eMRRecord: { findMany: jest.fn() },
  consultationSummary: { findMany: jest.fn() },
  labReport: { findMany: jest.fn() },
  nursingReport: { findMany: jest.fn() },
  pharmacyOrder: { findMany: jest.fn() },
  auditLog: { create: jest.fn() },
};

jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../src/utils/crypto', () => ({
  decrypt: jest.fn((t: string) => {
    if (t === 'broken') throw new Error('bad tag');
    return t.replace('enc_', '');
  }),
  decryptJSON: jest.fn((t: string) => JSON.parse(t.replace('enc_', ''))),
}));
jest.mock('../../../src/modules/uploads/uploads.service', () => ({
  UploadsService: { getPresignedUrl: jest.fn(async (key: string) => `https://signed/${key}`) },
}));

import {
  bookedForSomeoneElse,
  buildInvoice,
  bookingAccount,
  enteredPatient,
  getAdminBookingDetail,
  getPatientHealthRecords,
  newestFirst,
  parseBookingNotes,
  patientCode,
  withBookedBy,
} from '../../../src/modules/admin/admin-patient-records.service';

const harsh = { userId: 'u-0000-abcdeb2f07', user: { id: 'u-0000-abcdeb2f07', name: 'Harsh Ranjan', phone: '+919324435163', email: null } };

function emptyExtras() {
  mockPrisma.bookingEvent.findMany.mockResolvedValue([]);
  mockPrisma.couponRedemption.findMany.mockResolvedValue([]);
  mockPrisma.patientWalletTransaction.findMany.mockResolvedValue([]);
  mockPrisma.bookingRefund.findMany.mockResolvedValue([]);
  mockPrisma.bookingFee.findMany.mockResolvedValue([]);
  mockPrisma.providerCollection.findUnique.mockResolvedValue(null);
}

beforeEach(() => {
  jest.clearAllMocks();
  emptyExtras();
});

describe('booking account helpers', () => {
  it('builds the panel patient ID from the user id', () => {
    expect(patientCode('u-0000-abcdeb2f07')).toBe('#PT-B2F07');
    expect(patientCode(null)).toBeNull();
  });

  it('reads the account holder off a booking', () => {
    expect(bookingAccount(harsh)).toEqual({
      userId: 'u-0000-abcdeb2f07',
      name: 'Harsh Ranjan',
      phone: '+919324435163',
      email: null,
      patientCode: '#PT-B2F07',
    });
    expect(bookingAccount(null).patientCode).toBeNull();
    expect(withBookedBy({ id: 'b1', patient: harsh }).bookedBy.name).toBe('Harsh Ranjan');
  });

  it('sorts newest first by createdAt, whatever the schedule', () => {
    const rows = [
      { id: 'old', createdAt: new Date('2026-11-01'), scheduledAt: new Date('2026-12-30') },
      { id: 'new', createdAt: new Date('2026-11-17'), scheduledAt: new Date('2026-11-18') },
      { id: 'mid', createdAt: '2026-11-10T00:00:00Z', scheduledAt: new Date('2026-11-11') },
    ];
    expect(newestFirst(rows).map((r) => r.id)).toEqual(['new', 'mid', 'old']);
    expect(rows[0].id).toBe('old'); // not mutated
  });

  it('parses app notes JSON and plain text', () => {
    expect(parseBookingNotes('{"__docnity__":1,"patientName":"Julius Robert"}')).toEqual({ patientName: 'Julius Robert' });
    expect(parseBookingNotes('fever since 2 days')).toEqual({ concern: 'fever since 2 days' });
    expect(parseBookingNotes('{not json')).toEqual({ concern: '{not json' });
    expect(parseBookingNotes(null)).toEqual({});
  });

  it('reads the entered patient from either notes shape', () => {
    expect(enteredPatient({ patientName: 'Julius Robert', patientPhone: '9999999999', patientAge: 40 })).toMatchObject({
      name: 'Julius Robert',
      phone: '9999999999',
      age: '40',
    });
    expect(enteredPatient({ name: 'A', phone: '1', mainConcern: 'cough' })).toMatchObject({ name: 'A', concern: 'cough' });
    expect(enteredPatient({ patients: [{ name: 'P1' }, { name: 'P2' }] })).toMatchObject({ name: 'P1', others: [{ name: 'P2' }] });
  });

  it('flags a booking made for someone else, ignoring +91 and case', () => {
    const account = bookingAccount(harsh);
    expect(bookedForSomeoneElse(account, enteredPatient({ patientName: 'Julius Robert', patientPhone: '9999999999' }))).toBe(true);
    expect(bookedForSomeoneElse(account, enteredPatient({ patientName: 'harsh ranjan', patientPhone: '9324435163' }))).toBe(false);
    expect(bookedForSomeoneElse(account, enteredPatient({}))).toBe(false);
  });
});

describe('getAdminBookingDetail', () => {
  it('returns a service booking with the account, entered patient, amounts and cancellation', async () => {
    mockPrisma.serviceBooking.findUnique.mockResolvedValue({
      id: 'b-1030',
      bookingNumber: 1030,
      serviceType: 'NURSE_VISIT',
      status: 'CANCELLED',
      createdAt: new Date('2026-11-17T11:04:00Z'),
      updatedAt: new Date('2026-11-17T12:00:00Z'),
      scheduledAt: new Date('2026-11-18T05:00:00Z'),
      completedAt: null,
      startLocationLat: 25.6,
      startLocationLng: 85.1,
      amount: '669',
      discountAmount: '50',
      couponCode: 'CARE50',
      walletAmount: '100',
      paymentMethod: 'CASH',
      paymentStatus: 'UNPAID',
      isPaid: false,
      notes: JSON.stringify({ __docnity__: 1, patientName: 'Julius Robert', patientPhone: '9999999999', address: 'Boring Road, Patna', serviceName: 'Injection at Home' }),
      patient: harsh,
      staff: null,
      paymentSplits: [{ method: 'WALLET', amount: '100', status: 'PAID', reference: 'w1', settledAt: null }],
      attendanceSessions: [],
      labReports: [],
      review: null,
    });
    mockPrisma.bookingEvent.findMany.mockResolvedValue([
      { kind: 'CANCELLED', actor: 'PATIENT', reason: 'Not needed', createdAt: new Date('2026-11-17T12:00:00Z'), fromAt: null, toAt: null },
    ]);
    mockPrisma.bookingFee.findMany.mockResolvedValue([{ label: 'Platform fee', amount: '19' }]);

    const d = await getAdminBookingDetail('b-1030');

    expect(mockPrisma.doctorBooking.findUnique).not.toHaveBeenCalled();
    expect(d.kind).toBe('SERVICE');
    expect(d.bookedBy).toMatchObject({ name: 'Harsh Ranjan', phone: '+919324435163', patientCode: '#PT-B2F07' });
    expect(d.patientEntered).toMatchObject({ name: 'Julius Robert', phone: '9999999999' });
    expect(d.bookedForSomeoneElse).toBe(true);
    expect(d.serviceName).toBe('Injection at Home');
    expect(d.location).toEqual({ address: 'Boring Road, Patna', lat: 25.6, lng: 85.1 });
    expect(d.amounts).toMatchObject({ total: 669, discount: 50, couponCode: 'CARE50', walletAmount: 100, dueAfterWallet: 569, fees: [{ label: 'Platform fee', amount: 19 }] });
    expect(d.payment).toMatchObject({ method: 'CASH', status: 'UNPAID', isPaid: false });
    expect(d.payment.splits).toHaveLength(1);
    expect(d.cancellation).toMatchObject({ actor: 'PATIENT', reason: 'Not needed' });
    expect(d.timeline.map((t) => t.status)).toEqual(['BOOKED', 'CANCELLED']);
  });

  it('falls through to a doctor booking and uses its timeline, address and coupon redemption', async () => {
    mockPrisma.serviceBooking.findUnique.mockResolvedValue(null);
    mockPrisma.doctorBooking.findUnique.mockResolvedValue({
      id: 'd1',
      bookingNumber: 1031,
      status: 'COMPLETED',
      consultationType: 'HOME_VISIT',
      bookingMode: 'SCHEDULED',
      speciality: 'General Physician',
      patientDetails: JSON.stringify({ name: 'Harsh Ranjan', phone: '9324435163', mainConcern: 'fever' }),
      address: 'Flat 2, Patna',
      addressLat: 1,
      addressLng: 2,
      amount: '800',
      doctorFee: '600',
      platformCommission: '200',
      paymentMethod: 'ONLINE',
      paymentStatus: 'PAID',
      isPaid: true,
      createdAt: new Date('2026-11-10T10:00:00Z'),
      updatedAt: new Date('2026-11-10T12:00:00Z'),
      scheduledAt: new Date('2026-11-10T11:00:00Z'),
      patient: harsh,
      doctor: { staffProfile: { id: 's1', userId: 'du', staffType: 'DOCTOR', user: { id: 'du', name: 'Dr. Rao', phone: '+911' } } },
      timelines: [{ createdAt: new Date('2026-11-10T10:30:00Z'), status: 'ACCEPTED', notes: null }],
      consultationSummary: null,
      reviews: [],
    });
    mockPrisma.couponRedemption.findMany.mockResolvedValue([{ code: 'DOC10', discount: 80 }]);

    const d = await getAdminBookingDetail('d1');

    expect(d.kind).toBe('DOCTOR');
    expect(d.serviceType).toBe('DOCTOR_VISIT');
    expect(d.bookedForSomeoneElse).toBe(false);
    expect(d.patientEntered.concern).toBe('fever');
    expect(d.provider).toMatchObject({ name: 'Dr. Rao', staffType: 'DOCTOR' });
    expect(d.location).toEqual({ address: 'Flat 2, Patna', lat: 1, lng: 2 });
    expect(d.amounts).toMatchObject({ total: 800, discount: 80, couponCode: 'DOC10', doctorFee: 600, platformCommission: 200 });
    expect(d.timeline.map((t) => t.status)).toEqual(['BOOKED', 'ACCEPTED']);
  });

  it('reads a nursing request: price, nurse, visit plan and wallet debits', async () => {
    mockPrisma.serviceBooking.findUnique.mockResolvedValue(null);
    mockPrisma.doctorBooking.findUnique.mockResolvedValue(null);
    mockPrisma.nursingRequest.findUnique.mockResolvedValue({
      id: 'n1',
      bookingNumber: 1032,
      status: 'PENDING',
      estimatedPrice: '1500',
      patientDetails: JSON.stringify({ name: 'Julius Robert' }),
      address: 'Kankarbagh',
      startLocationLat: 3,
      startLocationLng: 4,
      visitsPerDay: 2,
      visitTimes: ['09:00', '18:00'],
      visitDates: [],
      nurseCount: 1,
      shiftType: null,
      createdAt: new Date('2026-11-12T10:00:00Z'),
      updatedAt: new Date('2026-11-12T10:00:00Z'),
      scheduledAt: new Date('2026-11-13T09:00:00Z'),
      patient: harsh,
      nurse: null,
      nursingService: { id: 'ns', name: 'Elderly Care' },
      timeline: [],
      reports: [],
      attendanceSessions: [],
    });
    mockPrisma.patientWalletTransaction.findMany.mockResolvedValue([
      { isCredit: false, status: 'COMPLETED', amount: '200' },
      { isCredit: true, status: 'COMPLETED', amount: '200' },
    ]);

    const d = await getAdminBookingDetail('n1');

    expect(d.kind).toBe('NURSING');
    expect(d.serviceName).toBe('Elderly Care');
    expect(d.provider).toBeNull();
    expect(d.schedule).toMatchObject({ visitsPerDay: 2, visitTimes: ['09:00', '18:00'] });
    expect(d.amounts).toMatchObject({ total: 1500, walletAmount: 200, dueAfterWallet: 1300 });
  });

  it('throws NotFound when no table has the booking', async () => {
    mockPrisma.serviceBooking.findUnique.mockResolvedValue(null);
    mockPrisma.doctorBooking.findUnique.mockResolvedValue(null);
    mockPrisma.nursingRequest.findUnique.mockResolvedValue(null);
    await expect(getAdminBookingDetail('nope')).rejects.toThrow('Booking not found.');
  });
});

describe('getPatientHealthRecords', () => {
  function emptyRecords() {
    mockPrisma.eMRRecord.findMany.mockResolvedValue([]);
    mockPrisma.consultationSummary.findMany.mockResolvedValue([]);
    mockPrisma.labReport.findMany.mockResolvedValue([]);
    mockPrisma.nursingReport.findMany.mockResolvedValue([]);
    mockPrisma.serviceBooking.findMany.mockResolvedValue([]);
    mockPrisma.nursingRequest.findMany.mockResolvedValue([]);
    mockPrisma.pharmacyOrder.findMany.mockResolvedValue([]);
  }

  it('returns nothing for an account without a patient profile', async () => {
    mockPrisma.patientProfile.findUnique.mockResolvedValue(null);
    await expect(getPatientHealthRecords('u1')).resolves.toEqual({ patientId: null, records: [] });
    expect(mockPrisma.eMRRecord.findMany).not.toHaveBeenCalled();
  });

  it('merges every source, newest first, and audits the EMR read', async () => {
    mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
    emptyRecords();
    mockPrisma.eMRRecord.findMany.mockResolvedValue([
      { id: 'e1', createdAt: new Date('2026-11-01'), notesEncrypted: 'enc_stable', vitalsEncrypted: 'enc_{"bp":"120/80"}', prescEncrypted: null, planEncrypted: null, staff: { user: { name: 'Nurse A' } } },
      { id: 'e2', createdAt: new Date('2026-10-01'), notesEncrypted: 'broken', staff: null },
    ]);
    mockPrisma.consultationSummary.findMany.mockResolvedValue([
      { id: 'c1', bookingId: 'd1', createdAt: new Date('2026-11-15'), diagnosis: 'Viral fever', isCompleted: true, attachments: '[{"url":"x"}]', prescriptionUrl: 'https://rx', medications: [{ medicineName: 'Paracetamol' }], booking: { id: 'd1', bookingNumber: 1031, doctor: { staffProfile: { user: { name: 'Dr. Rao' } } } } },
    ]);
    mockPrisma.labReport.findMany.mockResolvedValue([
      { id: 'l1', bookingId: 's1', title: 'CBC', status: 'RELEASED', sourceKey: 'src.pdf', fileKey: 'final.pdf', releasedAt: new Date('2026-11-16'), createdAt: new Date('2026-11-14'), booking: { id: 's1', bookingNumber: 1020 } },
    ]);
    mockPrisma.nursingReport.findMany.mockResolvedValue([
      { id: 'nr1', nursingRequestId: 'n1', fileUrl: 'https://report', description: null, uploadedAt: new Date('2026-11-05'), nursingRequest: { id: 'n1', bookingNumber: 1010, nurse: null } },
    ]);
    mockPrisma.serviceBooking.findMany.mockResolvedValue([
      { id: 's9', bookingNumber: 1009, serviceType: 'MEDICINE_ORDER', prescriptionUrl: 'rx.jpg', createdAt: new Date('2026-11-17') },
    ]);
    mockPrisma.pharmacyOrder.findMany.mockResolvedValue([
      { id: 'ph1', bookingNumber: 1001, prescriptionUrl: 'ph.jpg', createdAt: new Date('2026-09-01') },
    ]);
    mockPrisma.auditLog.create.mockResolvedValue({});

    const { patientId, records } = await getPatientHealthRecords('u1', 'admin-1');

    expect(patientId).toBe('p1');
    expect(records.map((r) => r.id)).toEqual(['rx-s9', 'l1', 'c1', 'nr1', 'e1', 'e2', 'rx-ph1']);
    expect(records.find((r) => r.id === 'rx-ph1')).toMatchObject({ bookingId: null, details: { source: 'pharmacy order', pharmacyOrderId: 'ph1' } });
    const lab = records.find((r) => r.id === 'l1')!;
    expect(lab).toMatchObject({ kind: 'LAB_REPORT', url: 'https://signed/final.pdf', bookingNumber: 1020 });
    const consult = records.find((r) => r.id === 'c1')!;
    expect(consult).toMatchObject({ kind: 'CONSULTATION', title: 'Consultation: Viral fever', provider: 'Dr. Rao', url: 'https://rx' });
    expect(consult.details.attachments).toEqual([{ url: 'x' }]);
    expect(records.find((r) => r.id === 'e1')!.details).toMatchObject({ notes: 'stable', vitals: { bp: '120/80' } });
    expect(records.find((r) => r.id === 'e2')!.details).toEqual({ error: 'This record could not be decrypted.' });
    expect(records.find((r) => r.id === 'rx-s9')).toMatchObject({ kind: 'PRESCRIPTION', title: 'Prescription uploaded with medicine order', url: 'rx.jpg' });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'admin-1', action: 'READ_EMR' }) });
  });

  it('does not audit when there are no EMR records', async () => {
    mockPrisma.patientProfile.findUnique.mockResolvedValue({ id: 'p1' });
    emptyRecords();
    await getPatientHealthRecords('u1', 'admin-1');
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('buildInvoice', () => {
  const base = {
    kind: 'SERVICE' as const,
    serviceLabel: 'Injection at Home',
    bookingTotal: 669,
    discount: 50,
    couponCode: 'CARE50',
    fees: [{ label: 'Platform fee', amount: 19 }],
    quantity: 0,
    isPaid: false,
    paymentStatus: 'UNPAID',
    splits: [] as { amount: number; status: string }[],
    walletAmount: 0,
    collection: null,
  };

  it('works the service price back from amount = price − coupon + fees', () => {
    const inv = buildInvoice(base);
    expect(inv.lines).toEqual([
      { kind: 'SERVICE', label: 'Injection at Home', quantity: 1, rate: 700, amount: 700 },
      { kind: 'DISCOUNT', label: 'Coupon discount (CARE50)', quantity: 1, rate: -50, amount: -50 },
      { kind: 'FEE', label: 'Platform fee', quantity: 1, rate: 19, amount: 19 },
    ]);
    expect(inv.lines.reduce((sum, l) => sum + l.amount, 0)).toBe(669);
    expect(inv).toMatchObject({ total: 669, extrasTotal: 0, received: 0, due: 669 });
  });

  it('adds the provider extra items on top and counts a settled collection as received', () => {
    const inv = buildInvoice({
      ...base,
      walletAmount: 100,
      collection: {
        items: [{ name: 'IV cannula', quantity: 2, price: 45 }, { name: 'Saline 500ml', quantity: 1, price: 80 }],
        amount: 739, // 569 still owed + 170 of extras
        extraAmount: 170,
        status: 'PAID',
      },
    });
    expect(inv.lines.filter((l) => l.kind === 'EXTRA')).toEqual([
      { kind: 'EXTRA', label: 'IV cannula', quantity: 2, rate: 45, amount: 90 },
      { kind: 'EXTRA', label: 'Saline 500ml', quantity: 1, rate: 80, amount: 80 },
    ]);
    expect(inv).toMatchObject({ bookingTotal: 669, extrasTotal: 170, total: 839, received: 839, due: 0 });
  });

  it('leaves extras owed while the collection is pending, and uses paid splits', () => {
    const inv = buildInvoice({
      ...base,
      splits: [{ amount: 300, status: 'PAID' }, { amount: 369, status: 'PENDING' }],
      collection: { items: [{ name: 'Gloves', quantity: 1, price: 30 }], amount: 399, extraAmount: 30, status: 'PENDING' },
    });
    expect(inv).toMatchObject({ total: 699, received: 300, due: 399 });
  });

  it('splits a multi-day booking into a daily rate, and keeps non-service totals as charged', () => {
    const daily = buildInvoice({ ...base, discount: 0, couponCode: null, fees: [], bookingTotal: 3000, quantity: 5, isPaid: true });
    expect(daily.lines).toEqual([{ kind: 'SERVICE', label: 'Injection at Home', quantity: 5, rate: 600, amount: 3000 }]);
    expect(daily).toMatchObject({ received: 3000, due: 0 });

    const nursing = buildInvoice({ ...base, kind: 'NURSING', fees: [], bookingTotal: 1500 });
    expect(nursing.lines).toEqual([{ kind: 'SERVICE', label: 'Injection at Home', quantity: 1, rate: 1500, amount: 1500 }]);
  });
});

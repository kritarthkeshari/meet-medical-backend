import { BookingStatus, ConsultationType, PaymentStatus } from '@prisma/client';

let booking: any;
let payment: any;
let summary: any;
const timelines: any[] = [];
const earnings = new Set<string>();
const mockCredit = jest.fn(async (entry: any) => { earnings.add(entry.refId); });
const mockAttendance = jest.fn().mockResolvedValue(undefined);
const mockPrisma = {
  providerCollection: { findUnique: jest.fn().mockResolvedValue(null) },
  doctorBooking: {
    findFirst: jest.fn(async ({ where }: any) => {
      if (where.doctor?.staffProfileId !== 'doctor-staff') return null;
      if (where.id) return { ...booking, patient: { userId: 'patient-user' } };
      return [BookingStatus.IN_PROGRESS, BookingStatus.ON_THE_WAY].includes(booking.status) ? { ...booking } : null;
    }),
    update: jest.fn(async ({ data }: any) => Object.assign(booking, data)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (booking.status !== where.status || booking.scheduledAt <= where.scheduledAt.gt) return { count: 0 };
      Object.assign(booking, data); return { count: 1 };
    }),
    findUniqueOrThrow: jest.fn(async () => ({ ...booking })),
  },
  serviceBooking: { findUnique: jest.fn(async () => payment) },
  doctorBookingTimeline: { create: jest.fn(async ({ data }: any) => { timelines.push(data); return data; }) },
  consultationSummary: {
    upsert: jest.fn(async ({ create }: any) => { summary = { id: 'summary', ...create, medications: [] }; return summary; }),
    findUnique: jest.fn(async () => summary),
  },
  medication: { deleteMany: jest.fn(), createMany: jest.fn() },
};
const mockDeleteFiles = jest.fn();
jest.mock('../../../src/modules/uploads/uploads.service', () => ({ UploadsService: { deleteFiles: mockDeleteFiles } }));
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn() } }));
jest.mock('../../../src/utils/push-notification', () => ({ PushNotificationService: { sendToUser: jest.fn().mockResolvedValue({ success: true }) } }));
jest.mock('../../../src/modules/tracking/tracking.service', () => ({ markStaffOnline: jest.fn(), markStaffOffline: jest.fn(), cacheStaffLocation: jest.fn() }));
jest.mock('../../../src/utils/booking-sync.util', () => ({ syncBookingStatus: jest.fn(), releaseBooking: jest.fn() }));
jest.mock('../../../src/utils/attendance.util', () => ({ assertAttendanceComplete: mockAttendance }));
jest.mock('../../../src/modules/wallet/wallet.service', () => ({ WalletService: { creditEarning: mockCredit } }));
jest.mock('../../../src/modules/providers/provider-status', () => ({ assertTakingNewWork: jest.fn(), signInRefusal: jest.fn() }));
import { PartnerDoctorService as doctor, prescriptionKey } from '../../../src/modules/partner/doctor/partner-doctor.service';

describe('Doctor acceptance through session closure', () => {
  it('booking details show cash remaining after a wallet part-payment', async () => {
    booking.paymentStatus = PaymentStatus.UNPAID;
    booking.paymentMethod = 'COD';
    payment = { startLocationLat: 12.9, startLocationLng: 77.6, walletAmount: 300 };
    const result = await doctor.getBookingDetails('doctor-staff', 'visit');
    expect(result).toMatchObject({ isPaid: false, paymentStatus: 'UNPAID', paymentMethod: 'COD', walletAmount: 300, amountDue: 600 });
    booking.isPaid = true;
    booking.paymentStatus = PaymentStatus.PAID;
    expect((await doctor.getBookingDetails('doctor-staff', 'visit')).amountDue).toBe(0);
  });
  it('public profile editing cannot bypass fee review', async () => {
    await expect(doctor.editPublicProfile('doctor-staff', { consultationFee: 1 })).rejects.toThrow('admin approval');
    await expect(doctor.editPublicProfile('doctor-staff', { homeConsultationFee: 1, videoPlatformCommission: 0 })).rejects.toThrow('admin approval');
  });
  beforeEach(() => {
    jest.clearAllMocks(); timelines.length = 0; earnings.clear(); summary = null; payment = null;
    booking = { id: 'visit', status: BookingStatus.PENDING, scheduledAt: new Date(Date.now() + 3600000),
      consultationType: ConsultationType.HOME_VISIT, isPaid: false, amount: 900, doctorFee: 700 };
    mockAttendance.mockResolvedValue(undefined);
  });
  it('accepts, starts, reaches, completes checkup, saves draft, collects, submits and closes with OTP', async () => {
    await doctor.updateBookingStatus('doctor-staff', 'visit', BookingStatus.ACCEPTED);
    expect(booking.status).toBe(BookingStatus.ACCEPTED);
    await doctor.startBooking('doctor-staff', 'visit');
    expect(booking.status).toBe(BookingStatus.ON_THE_WAY);
    await doctor.reachedBooking('doctor-staff', 'visit');
    expect(booking.status).toBe(BookingStatus.ARRIVED);
    await doctor.checkupComplete('doctor-staff', 'visit');
    expect(booking.status).toBe(BookingStatus.IN_PROGRESS);
    const draft = await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true, summary: 'Clinical summary' });
    expect(draft.consultation?.isCompleted).toBe(true);
    expect(booking.status).toBe(BookingStatus.IN_PROGRESS);
    await expect(doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true }, true)).rejects.toThrow('unpaid');
    payment = { isPaid: true, paymentStatus: PaymentStatus.PAID };
    await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true, summary: 'Clinical summary' }, true);
    expect(booking.isPaid).toBe(true);
    expect(booking.status).toBe(BookingStatus.IN_PROGRESS);
    expect(mockCredit).not.toHaveBeenCalled();
    const { otp } = await doctor.requestBookingCloseOtp('doctor-staff', 'visit');
    await expect(doctor.closeBooking('doctor-staff', 'visit', 'wrong')).rejects.toThrow('OTP');
    expect(mockCredit).not.toHaveBeenCalled();
    await doctor.closeBooking('doctor-staff', 'visit', otp);
    expect(booking.status).toBe(BookingStatus.COMPLETED);
    await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true }, true);
    expect(earnings.size).toBe(1);
    expect(mockCredit).toHaveBeenCalledWith(expect.objectContaining({ amount: 700, refId: 'visit' }));
    expect(timelines.some(t => t.status === 'CLOSED')).toBe(true);
  });
  it('retries safely after status committed but payout was interrupted', async () => {
    booking.status = BookingStatus.IN_PROGRESS; booking.isPaid = true;
    mockCredit.mockRejectedValueOnce(new Error('Wallet temporarily unavailable'));
    booking.completionOtp = '1234';
    await expect(doctor.closeBooking('doctor-staff', 'visit', '1234')).rejects.toThrow('Wallet');
    expect(booking.status).toBe(BookingStatus.COMPLETED);
    await expect(doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true }, true)).resolves.toMatchObject({ draft: false });
    expect(earnings.size).toBe(1);
  });
  it('cannot close unpaid visits or cancel accepted visits through a false completion flag', async () => {
    booking.status = BookingStatus.IN_PROGRESS;
    await expect(doctor.requestBookingCloseOtp('doctor-staff', 'visit')).rejects.toThrow('unpaid');
    await expect(doctor.closeBooking('doctor-staff', 'visit', '1234')).rejects.toThrow('unpaid');
    await expect(doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: false }, true)).rejects.toThrow();
    expect(booking.status).toBe(BookingStatus.IN_PROGRESS);
  });
  it('rejects unverified attendance and other doctors', async () => {
    booking.status = BookingStatus.IN_PROGRESS; booking.isPaid = true;
    mockAttendance.mockRejectedValueOnce(new Error('Pending attendance'));
    await expect(doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true }, true)).rejects.toThrow('attendance');
    expect(booking.status).toBe(BookingStatus.IN_PROGRESS);
    await expect(doctor.submitConsultation('other-doctor', 'visit', { isCompleted: true }, true)).rejects.toThrow('not found');
  });
  it('a regenerated prescription removes the old PDF; drafts keep it', async () => {
    booking.status = BookingStatus.IN_PROGRESS;
    const first = 'https://api.example.test/api/v1/uploads/view?key=documents%2Fold.pdf';
    await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true, prescriptionUrl: first });
    expect(mockDeleteFiles).not.toHaveBeenCalled();
    await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true, prescriptionUrl: first });
    expect(mockDeleteFiles).not.toHaveBeenCalled();
    // A draft from the summary/medication steps keeps the stored PDF.
    await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true, prescriptionUrl: '' });
    expect(mockDeleteFiles).not.toHaveBeenCalled();
    expect(summary.prescriptionUrl).toBe(first);
    const second = 'https://api.example.test/api/v1/uploads/view?key=documents%2Fnew.pdf';
    await doctor.submitConsultation('doctor-staff', 'visit', { isCompleted: true, prescriptionUrl: second });
    expect(mockDeleteFiles).toHaveBeenCalledWith(['documents/old.pdf']);
  });
  it('only our own upload links resolve to a deletable key', () => {
    expect(prescriptionKey('https://x.test/api/v1/uploads/view?key=documents%2Fa.pdf')).toBe('documents/a.pdf');
    expect(prescriptionKey('documents/a.pdf')).toBe('documents/a.pdf');
    expect(prescriptionKey('https://elsewhere.test/a.pdf')).toBeNull();
    expect(prescriptionKey('')).toBeNull();
  });
});

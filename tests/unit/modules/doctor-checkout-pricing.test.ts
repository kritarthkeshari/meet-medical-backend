let approved: any;
let bookings: any[];
let doctorBookings: any[];
const mockPrisma: any = {
  patientProfile: { findUnique: jest.fn(async () => ({ id: 'patient-1' })) },
  staffProfile: { findUnique: jest.fn(async () => ({ id: 'staff-1', staffType: 'DOCTOR', doctorProfile: approved })) },
  serviceBooking: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
  doctorBooking: { create: jest.fn() },
  attendanceSession: { createMany: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/modules/locations/serviceability.service', () => ({ __esModule: true, default: { assertServiceable: jest.fn() } }));
jest.mock('../../../src/modules/providers/provider-status', () => ({ assertProviderAvailableForBookingRequest: jest.fn() }));
jest.mock('../../../src/modules/admin-notifications/admin-notifications.hooks', () => ({ onBookingCreated: jest.fn() }));
jest.mock('../../../src/modules/crm/lead-capture.service', () => ({ onBookingCreated: jest.fn() }));
jest.mock('../../../src/modules/bookings/booking-payment.service', () => ({ BookingPaymentService: {
  normaliseSplits: jest.fn(({ amount }) => [{ method: 'CASH', amount }]),
  validate: jest.fn(), applySplits: jest.fn(async () => ({ walletPaid: 0 })),
  summarise: jest.fn(() => ({ walletAmount: 0, isPaid: false, paymentStatus: 'UNPAID', paymentMethod: 'CASH' })),
} }));
// Slot availability has its own tests (doctor-slots.test.ts); here the slot is free unless a test says otherwise.
const mockIsSlotFree = jest.fn(async () => true);
jest.mock('../../../src/modules/doctor/doctor-slots.service', () => {
  const actual = jest.requireActual('../../../src/modules/doctor/doctor-slots.service');
  return { ...actual, isSlotFree: (...args: unknown[]) => (mockIsSlotFree as any)(...args), matchDoctorForSlot: jest.fn(async () => ({ status: 'SLOT_TAKEN' })) };
});
import { BookingsService } from '../../../src/modules/bookings/bookings.service';

describe('patient doctor checkout persists approved pricing atomically', () => {
  beforeEach(() => {
    jest.clearAllMocks(); bookings = []; doctorBookings = []; mockIsSlotFree.mockResolvedValue(true);
    approved = { id: 'doctor-1', consultationHome: true, consultationVideo: true,
      homeConsultationFee: 700, homePlatformCommission: 200, videoConsultationFee: 400, videoPlatformCommission: 100 };
    mockPrisma.serviceBooking.create.mockImplementation(async ({ data }: any) => {
      const booking = { id: `booking-${bookings.length + 1}`, ...data }; bookings.push(booking); return booking;
    });
    mockPrisma.serviceBooking.update.mockImplementation(async ({ where, data }: any) => Object.assign(bookings.find(b => b.id === where.id), data));
    mockPrisma.doctorBooking.create.mockImplementation(async ({ data }: any) => { doctorBookings.push(data); return data; });
    mockPrisma.$transaction.mockImplementation(async (fn: any) => {
      try { return await fn(mockPrisma); } catch (e) { bookings = []; doctorBookings = []; throw e; }
    });
  });
  const checkout = (video: boolean, amount: number) => BookingsService.createBooking('patient-user', {
    staffId: 'staff-1', serviceType: 'DOCTOR_VISIT', amount,
    startLocationLat: 12.91, startLocationLng: 77.67,
    scheduledAt: new Date(Date.now() + 3600000).toISOString(), paymentMethod: 'CASH',
    notes: JSON.stringify({ consultationMode: video ? 'Online Session' : 'Home Visit', patientName: 'Patient', address: 'Care Road' }),
  });
  it.each([[false, 900, 700, 200], [true, 500, 400, 100]])(
    'mode video=%s books its patient total %s and keeps the correct wallet split', async (video, total, fee, commission) => {
      const booking = await checkout(video as boolean, total as number);
      expect(booking.amount).toBe(total);
      expect(doctorBookings[0]).toMatchObject({ id: booking.id, doctorFee: fee, platformCommission: commission, amount: total,
        consultationType: video ? 'VIDEO' : 'HOME_VISIT' });
    });
  it('rejects the wrong service total before creating any booking', async () => {
    await expect(checkout(true, 900)).rejects.toThrow('price changed');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it('a newly approved fee applies to new bookings and never rewrites old snapshots', async () => {
    await checkout(false, 900);
    const previous = { ...doctorBookings[0] };
    approved.homeConsultationFee = 900;
    await expect(checkout(false, 900)).rejects.toThrow('price changed');
    expect(previous).toMatchObject({ doctorFee: 700, amount: 900 });
    const next = await checkout(false, 1100);
    expect(next.amount).toBe(1100);
    expect(doctorBookings[1]).toMatchObject({ doctorFee: 900, platformCommission: 200 });
  });
  it('rolls back the patient booking when its doctor fee snapshot cannot save', async () => {
    mockPrisma.doctorBooking.create.mockRejectedValueOnce(new Error('snapshot failed'));
    await expect(checkout(false, 900)).rejects.toThrow('snapshot failed');
    expect(bookings).toHaveLength(0); expect(doctorBookings).toHaveLength(0);
  });
  it('rejects a consultation mode the doctor does not offer', async () => {
    approved.consultationVideo = false;
    await expect(checkout(true, 500)).rejects.toThrow('does not offer');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it('refuses a doctor slot that is already taken and writes nothing', async () => {
    mockIsSlotFree.mockResolvedValue(false);
    await expect(checkout(false, 900)).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN', details: { status: 'SLOT_TAKEN' } });
    expect(bookings).toHaveLength(0); expect(doctorBookings).toHaveLength(0);
  });
});

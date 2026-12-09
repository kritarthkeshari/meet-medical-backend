let doctor: any;
let requests: any[];
const mockPrisma: any = {
  staffProfile: { findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
  doctorProfile: { update: jest.fn() },
  doctorFeeRequest: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn() } }));
jest.mock('../../../src/modules/wallet/wallet.service', () => ({ WalletService: {} }));
jest.mock('../../../src/modules/notifications/notifications.service', () => ({ NotificationsService: {} }));
jest.mock('../../../src/modules/providers/provider-availability', () => ({ listStatusEvents: jest.fn() }));
import { setDoctorPricing } from '../../../src/modules/providers/provider-admin.service';
import { getDoctorFees, requestDoctorFees, reviewDoctorFees, doctorFeeRequestSchema } from '../../../src/modules/doctor/doctor-fee.service';
import { consultationPrice, withPatientPrice } from '../../../src/modules/doctor/doctor-pricing';

describe('doctor fee request → admin review → patient price → booked split', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    doctor = { id: 'doctor-1', consultationFee: 700, platformCommission: 200,
      homeConsultationFee: 700, videoConsultationFee: 400, homePlatformCommission: 200, videoPlatformCommission: 100 };
    requests = [];
    mockPrisma.user.findUnique.mockImplementation(async () => ({ staffProfile: { id: 'staff-1', staffType: 'DOCTOR', doctorProfile: doctor } }));
    mockPrisma.staffProfile.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'staff-1' || where.userId === 'user-1' ? { staffType: 'DOCTOR', doctorProfile: doctor } : null);
    mockPrisma.doctorFeeRequest.create.mockImplementation(async ({ data }: any) => {
      if (requests.some(r => r.status === 'PENDING')) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      const request = { id: 'request-1', status: 'PENDING', ...data }; requests.push(request); return request;
    });
    mockPrisma.doctorFeeRequest.findMany.mockImplementation(async () => requests);
    mockPrisma.doctorFeeRequest.findFirst.mockImplementation(async ({ where }: any) => requests.find(r => r.id === where.id && r.doctorProfileId === where.doctorProfileId));
    mockPrisma.doctorFeeRequest.updateMany.mockImplementation(async ({ where, data }: any) => {
      const request = requests.find(r => (!where.id || r.id === where.id) && r.doctorProfileId === where.doctorProfileId && r.status === where.status);
      if (!request) return { count: 0 }; Object.assign(request, data); return { count: 1 };
    });
    mockPrisma.doctorProfile.update.mockImplementation(async ({ data }: any) => Object.assign(doctor, data));
    mockPrisma.$transaction.mockImplementation(async (fn: any) => {
      const before = JSON.parse(JSON.stringify({ doctor, requests }));
      try { return await fn(mockPrisma); } catch (e) { doctor = before.doctor; requests = before.requests; throw e; }
    });
  });
  const request = () => requestDoctorFees('staff-1', { homeConsultationFee: 900, videoConsultationFee: 600, reason: 'Updated consultation charges' });
  it('admin sets both mode fees and commissions, superseding a pending request atomically', async () => {
    await request();
    const result = await setDoctorPricing('admin-1', 'user-1', {
      homeConsultationFee: 1000, videoConsultationFee: 600, homePlatformCommission: 250, videoPlatformCommission: 150,
    });
    expect(result.home.patientPrice).toBe(1250);
    expect(result.video.patientPrice).toBe(750);
    expect(requests[0]).toMatchObject({ status: 'REJECTED', reviewedBy: 'admin-1' });
    await expect(reviewDoctorFees('admin-1', 'user-1', 'request-1', 'APPROVED')).rejects.toThrow('already been reviewed');
    expect(doctor.homeConsultationFee).toBe(1000);
  });
  it('keeps both approved totals live until approval, then changes only doctor fees', async () => {
    const bookedHome = consultationPrice(doctor, 'HOME_VISIT');
    const bookedVideo = consultationPrice(doctor, 'VIDEO');
    await request();
    expect((await getDoctorFees('staff-1')).requests[0].status).toBe('PENDING');
    expect(withPatientPrice(doctor)).toMatchObject({ homePatientPrice: 900, videoPatientPrice: 500 });
    expect(mockPrisma.doctorProfile.update).not.toHaveBeenCalled();
    await reviewDoctorFees('admin-1', 'user-1', 'request-1', 'APPROVED', 'Approved');
    expect(withPatientPrice(doctor)).toMatchObject({ homePatientPrice: 1100, videoPatientPrice: 700 });
    expect(consultationPrice(doctor, 'HOME_VISIT')).toEqual({ doctorFee: 900, platformCommission: 200, total: 1100 });
    expect(consultationPrice(doctor, 'VIDEO')).toEqual({ doctorFee: 600, platformCommission: 100, total: 700 });
    expect(bookedHome).toEqual({ doctorFee: 700, platformCommission: 200, total: 900 });
    expect(bookedVideo).toEqual({ doctorFee: 400, platformCommission: 100, total: 500 });
  });
  it('rejection leaves approved prices unchanged and permits a new request', async () => {
    await request(); await reviewDoctorFees('admin-1', 'user-1', 'request-1', 'REJECTED', 'Keep current rates');
    expect(withPatientPrice(doctor).videoPatientPrice).toBe(500);
    expect(mockPrisma.doctorProfile.update).not.toHaveBeenCalled();
    await expect(request()).resolves.toMatchObject({ status: 'PENDING' });
  });
  it('does not approve a request twice', async () => {
    await request(); await reviewDoctorFees('admin-1', 'user-1', 'request-1', 'APPROVED');
    await expect(reviewDoctorFees('admin-1', 'user-1', 'request-1', 'APPROVED')).rejects.toThrow('already been reviewed');
    expect(mockPrisma.doctorProfile.update).toHaveBeenCalledTimes(1);
  });
  it('rolls back the review if saving approved pricing fails', async () => {
    await request(); mockPrisma.doctorProfile.update.mockRejectedValueOnce(new Error('write failed'));
    await expect(reviewDoctorFees('admin-1', 'user-1', 'request-1', 'APPROVED')).rejects.toThrow('write failed');
    expect(requests[0].status).toBe('PENDING'); expect(doctor.homeConsultationFee).toBe(700);
  });
  it('rejects a duplicate pending request and refuses another doctor’s request', async () => {
    await request(); await expect(request()).rejects.toThrow('already under review');
    await expect(reviewDoctorFees('admin-1', 'user-1', 'different', 'APPROVED')).rejects.toThrow('not found');
  });
  it('other provider modules cannot request doctor pricing', async () => {
    mockPrisma.staffProfile.findUnique.mockResolvedValue({ staffType: 'NURSE', doctorProfile: doctor });
    await expect(request()).rejects.toThrow('Doctor profile not found');
  });
  it.each([-1, 1.5, 1000001])('rejects invalid fee %s', async value => {
    await expect(requestDoctorFees('staff-1', { homeConsultationFee: value, videoConsultationFee: 400 })).rejects.toThrow();
  });
  it('providers cannot include a commission or review decision', () => {
    expect(() => doctorFeeRequestSchema.parse({ homeConsultationFee: 900, videoConsultationFee: 600, homePlatformCommission: 0, status: 'APPROVED' })).toThrow();
  });
  it('legacy doctors retain their current split for both consultation types', () => {
    expect(consultationPrice({ consultationFee: 700, platformCommission: 200 }, 'VIDEO')).toEqual({ doctorFee: 700, platformCommission: 200, total: 900 });
  });
});

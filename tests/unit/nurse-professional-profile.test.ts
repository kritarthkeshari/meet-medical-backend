jest.mock('../../src/modules/providers/provider-requests.service', () => ({ lockProvider: jest.fn(), recordProviderRequest: jest.fn(), flushProviderRequestAlerts: jest.fn() }));
const mockPrisma: any = { $transaction: jest.fn(), staffProfile: { findUnique: jest.fn(), update: jest.fn() } };
jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { on: jest.fn(), get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: {} }));
import { PartnerNurseService } from '../../src/modules/partner/nurse/partner-nurse.service';

describe('nurse professional profile', () => {
  test('nursing request responses include confirmed payment fields', () => {
    const result = (PartnerNurseService as any).mapNursingRequest({ id: 'paid', estimatedPrice: 1200,
      patientDetails: '{}', paymentStatus: 'PAID', paymentMethod: 'WALLET', isPaid: true }, null);
    expect(result).toMatchObject({ paymentStatus: 'PAID', paymentMethod: 'WALLET', isPaid: true });
  });
  test.each(['NURSE_VISIT', 'PHYSIOTHERAPY', 'CARETAKER'])('%s service responses retain wallet credit and cash balance', serviceType => {
    const result = (PartnerNurseService as any).mapServiceBooking({ id: 'split', serviceType, amount: 1200,
      walletAmount: 400, notes: '{}', paymentStatus: 'UNPAID', paymentMethod: 'COD', isPaid: false }, null);
    expect(result).toMatchObject({ paymentStatus: 'UNPAID', paymentMethod: 'COD', isPaid: false,
      walletAmount: 400, amountDue: 800 });
  });
  test.each(['PAID', 'REFUNDED'])('%s service responses have no outstanding amount', paymentStatus => {
    const result = (PartnerNurseService as any).mapServiceBooking({ id: 'settled', serviceType: 'NURSE_VISIT',
      amount: 1200, notes: '{}', paymentStatus, paymentMethod: 'ONLINE', isPaid: true }, null);
    expect(result.amountDue).toBe(0);
  });
  let staff: any;
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockPrisma));
    staff = { id: 'nurse-1', staffType: 'NURSE', user: { name: 'Nurse' }, verificationStatus: 'APPROVED',
      educations: [{ degreeName: 'B.Sc Nursing', universityName: 'College', yearOfCompletion: '2018' }],
      documents: [{ documentType: 'NURSING_CERTIFICATE', fileUrl: 'https://example.com/nursing.pdf' }],
      addressText: 'Saved clinic address', gender: 'FEMALE', dob: new Date('1995-02-03'),
      registrationData: JSON.stringify({ nursingCouncilRegNo: 'NC123', experienceYears: 6 }),
    };
    mockPrisma.staffProfile.findUnique.mockImplementation(async () => staff);
    mockPrisma.staffProfile.update.mockImplementation(async ({ data }: { data: any }) => Object.assign(staff, data));
  });
  test('provider profile returns saved nursing credentials without a doctor record', async () => {
    const profile = await PartnerNurseService.getProfile('nurse-1');
    expect(profile.experienceYears).toBe(6);
    expect(profile.qualifications).toEqual(['B.Sc Nursing']);
    expect(profile.educations[0].yearOfCompletion).toBe('2018');
    expect(profile.documents).toEqual(staff.documents);
    expect(profile.nursingCouncilRegNo).toBe('NC123');
    expect(profile.addressText).toBe('Saved clinic address');
    expect(profile.dob).toEqual(staff.dob);
    expect(mockPrisma.staffProfile.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({ educations: true, documents: true }),
    }));
    expect(profile).not.toHaveProperty('registrationData');
  });
  test('editing experience preserves registration credentials and returns the saved value', async () => {
    const profile = await PartnerNurseService.updateProfile('nurse-1', { experienceYears: 8 });
    expect(profile.experienceYears).toBe(8);
    expect(JSON.parse(staff.registrationData).nursingCouncilRegNo).toBe('NC123');
    expect(profile.qualifications).toEqual(['B.Sc Nursing']);
  });
  test.each([-1, 81, 'not-a-number', null, '', true])('invalid experience %s cannot overwrite profile data', async experienceYears => {
    await expect(PartnerNurseService.updateProfile('nurse-1', { experienceYears })).rejects.toThrow('whole years');
    expect(mockPrisma.staffProfile.update).not.toHaveBeenCalled();
  });
  test('caretaker self profile includes saved identity, credentials and documents', async () => {
    Object.assign(staff, {
      staffType: 'CARETAKER', userId: 'care-user', registrationReferenceNo: 'CARE-123',
      addressLabel: 'Home', serviceRadiusKm: 18, isPublished: true,
      createdAt: new Date('2024-05-01'), updatedAt: new Date('2026-10-30'),
      registrationData: JSON.stringify({ experienceYears: 6, languages: ['Hindi', 'English'], password: 'never expose', otp: '123456' }),
    });
    const profile = await PartnerNurseService.getProfile(staff.id);
    expect(profile).toMatchObject({
      staffType: 'CARETAKER', userId: 'care-user', registrationReferenceNo: 'CARE-123',
      addressLabel: 'Home', serviceRadiusKm: 18, isPublished: true, languages: ['Hindi', 'English'],
    });
    expect(profile.documents).toEqual(staff.documents);
    expect(profile.educations).toEqual(expect.arrayContaining([expect.objectContaining({ degreeName: 'B.Sc Nursing' })]));
    expect(profile).not.toHaveProperty('registrationData');
    expect(profile).not.toHaveProperty('password');
    expect(profile).not.toHaveProperty('otp');
  });
});

jest.mock('../../../src/modules/providers/provider-requests.service', () => ({ lockProvider: jest.fn(), recordProviderRequest: jest.fn(), flushProviderRequestAlerts: jest.fn() }));
const mockPrisma = {
  staffProfile: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  vendorProfile: { findUnique: jest.fn(), update: jest.fn() },
  user: { update: jest.fn() }, speciality: { findUnique: jest.fn() }, $transaction: jest.fn(),
};
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: {} }));
import { ProviderCompletionService } from '../../../src/modules/providers/provider-completion.service';
import { assertTakingNewWork, assertVendorTakingNewWork } from '../../../src/modules/providers/provider-status';

const docs = ['PROFILE_PHOTO', 'IDENTITY_PROOF', 'DEGREE_VERIFICATION', 'MEDICAL_COUNCIL_REGISTRATION', 'CLINIC_LICENSE',
  'NURSING_COUNCIL_REGISTRATION', 'PHYSIO_COUNCIL_REGISTRATION', 'TRAINING_CERTIFICATE', 'ADDRESS_PROOF']
  .map(documentType => ({ documentType, fileUrl: 'https://uploads.example/file.pdf' }));
const completed = { bio: 'Experienced and compassionate provider.', name: 'Provider', phone: '9876543210', addressText: '12 Care Road', gender: 'FEMALE', dob: '1990-01-01',
  specialityId: '12345678-1234-4234-8234-123456789012', medicalCouncilRegNo: 'MCI123', clinicName: 'Care Clinic',
  nursingCouncilRegNo: 'INC123', physioCouncilRegNo: 'PT123',
  educations: [{ degreeName: 'Degree', universityName: 'University', yearOfCompletion: '2015', type: 'BACHELOR' }], documents: docs };

describe('profile completion from the provider account', () => {
  let staff: any;
  beforeEach(() => {
    jest.clearAllMocks();
    staff = { id: 'staff-1', userId: 'user-1', staffType: 'DOCTOR', verificationStatus: 'APPROVED', isPublished: true,
      addressText: '', gender: null, dob: null, registrationData: '{}', documents: [], educations: [], doctorProfile: null,
      user: { name: 'Provider', phone: '9876543210', status: 'ACTIVE' } };
    mockPrisma.staffProfile.findUnique.mockImplementation(async () => staff);
    mockPrisma.staffProfile.findFirst.mockImplementation(async () => staff);
    mockPrisma.speciality.findUnique.mockResolvedValue({ id: completed.specialityId });
    mockPrisma.$transaction.mockImplementation(async fn => fn(mockPrisma));
    mockPrisma.user.update.mockImplementation(async ({ data }) => { Object.assign(staff.user, data); return staff.user; });
    mockPrisma.staffProfile.update.mockImplementation(async ({ data }) => {
      const { documents, educations, doctorProfile, ...fields } = data;
      Object.assign(staff, fields);
      staff.documents = documents.create; staff.educations = educations.create;
      if (doctorProfile) staff.doctorProfile = doctorProfile.upsert.update;
      return staff;
    });
  });
  it.each(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'])(
    '%s can persist its full profile and accept only after approval', async role => {
      staff.staffType = role;
      expect((await ProviderCompletionService.get('user-1')).isComplete).toBe(false);
      await expect(assertTakingNewWork({ userId: 'user-1' })).rejects.toThrow('Complete your full provider profile');
      const saved = await ProviderCompletionService.submit('user-1', completed);
      expect(saved.isComplete).toBe(true); expect(saved.approved).toBe(false);
      expect(staff.isOnline).toBe(false);
      expect(staff.bio).toBe(completed.bio);
      expect(saved.profile).toHaveProperty("bio", completed.bio);
      await expect(assertTakingNewWork({ userId: 'user-1' })).rejects.toThrow('must be approved');
      staff.verificationStatus = 'APPROVED';
      await expect(assertTakingNewWork({ userId: 'user-1' })).resolves.toBeUndefined();
      expect(mockPrisma.staffProfile.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'staff-1' } }));
    },
  );
  it.each(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'])(
    '%s rejected complete application can reapply and returns pending', async role => {
      staff.staffType = role;
      await ProviderCompletionService.submit('user-1', completed);
      staff.verificationStatus = 'REJECTED';
      staff.rejectionReason = 'Please correct your credentials';
      staff.rejectionDate = new Date();
      const rejected = await ProviderCompletionService.get('user-1');
      expect(rejected.isComplete).toBe(true);
      expect(rejected.verificationStatus).toBe('REJECTED');
      expect(rejected.rejectionReason).toBe(staff.rejectionReason);
      const saved = await ProviderCompletionService.submit('user-1', completed);
      expect(saved.verificationStatus).toBe('PENDING');
      expect(saved.approved).toBe(false);
      expect(saved.rejectionReason).toBeNull();
      expect(staff.rejectionDate).toBeNull();
      await expect(assertTakingNewWork({ userId: 'user-1' })).rejects.toThrow('must be approved');
    });
  it('rejects missing credentials before writing any profile data', async () => {
    await expect(ProviderCompletionService.submit('user-1', { ...completed, documents: [] })).rejects.toThrow('Complete all required fields');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it('nursing completion persists entered experience and returns it without a doctor profile', async () => {
    staff.staffType = 'NURSE';
    const saved = await ProviderCompletionService.submit('user-1', { ...completed, experienceYears: '6' });
    expect(saved.profile).toHaveProperty('experienceYears', 6);
    expect(JSON.parse(staff.registrationData).experienceYears).toBe(6);
    expect(staff.verificationStatus).toBe('PENDING');
  });
  it('rejects unavailable specialty and invalid date before saving', async () => {
    mockPrisma.speciality.findUnique.mockResolvedValue(null);
    await expect(ProviderCompletionService.submit('user-1', completed)).rejects.toThrow('available specialty');
    await expect(ProviderCompletionService.submit('user-1', { ...completed, dob: 'broken' })).rejects.toThrow('date of birth');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it('cannot change the registered phone or trust a client approval flag', async () => {
    await expect(ProviderCompletionService.submit('user-1', { ...completed, phone: 'other' })).rejects.toThrow('registered phone');
    await ProviderCompletionService.submit('user-1', { ...completed, verificationStatus: 'APPROVED', isComplete: true });
    expect(staff.verificationStatus).toBe('PENDING');
  });
  it.each(['LAB', 'PHARMACY'])('%s rejected vendor can reapply without granting approval', async businessType => {
    staff = null;
    const vendor: any = { id: 'vendor-1', companyName: '', businessType, address: '', taxId: '', approvalStatus: 'REJECTED', user: { name: 'Owner', phone: '9876543210', status: 'ACTIVE' } };
    mockPrisma.vendorProfile.findUnique.mockImplementation(async () => vendor);
    mockPrisma.user.update.mockResolvedValue(vendor.user);
    mockPrisma.vendorProfile.update.mockImplementation(async ({ data }) => Object.assign(vendor, data));
    expect((await ProviderCompletionService.get('owner-1')).approvalStatus).toBe('REJECTED');
    const saved = await ProviderCompletionService.submit('owner-1', { name: 'Owner', phone: '9876543210', addressText: 'Care Road', companyName: 'Care Lab', businessType, taxId: 'GST123' });
    expect(saved.isComplete).toBe(true); expect(saved.approved).toBe(false);
    await expect(assertVendorTakingNewWork('owner-1')).rejects.toThrow('approved');
    vendor.approvalStatus = 'APPROVED';
    await expect(assertVendorTakingNewWork('owner-1')).resolves.toBeUndefined();
  });
});

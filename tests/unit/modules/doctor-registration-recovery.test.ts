const mockPrisma = { staffProfile: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() }, $transaction: jest.fn() };
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
import { recoverApprovedDoctorRegistration } from '../../../src/modules/providers/doctor-registration-recovery';

describe('saved doctor registration recovery', () => {
  const draft = { step: 3, dob: '1990-01-01', gender: 'FEMALE', address: { text: 'Care Road' },
    specialityId: 'specialty-1', medicalCouncilRegNo: 'MCI123', clinicName: 'Clinic',
    educations: [{ degreeName: 'MBBS', universityName: 'University', yearOfCompletion: '2015', type: 'BACHELOR' }],
    documents: [{ documentType: 'PROFILE_PHOTO', fileUrl: 'https://uploads.example/photo.jpg' }] };
  const profile = { id: 'staff-1', staffType: 'DOCTOR', verificationStatus: 'APPROVED', registrationData: JSON.stringify(draft) };
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async fn => fn(mockPrisma));
    mockPrisma.staffProfile.findUnique.mockResolvedValue({ ...profile, addressText: null, gender: null, dob: null,
      profilePicUrl: null, bio: null, documents: [], educations: [], doctorProfile: null });
    mockPrisma.staffProfile.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.staffProfile.update.mockResolvedValue({});
  });
  it('copies previously submitted and approved information without changing approval or fees', async () => {
    expect(await recoverApprovedDoctorRegistration(profile)).toBe(true);
    const data = mockPrisma.staffProfile.update.mock.calls[0][0].data;
    expect(data.addressText).toBe('Care Road');
    expect(data.documents.create).toEqual(draft.documents);
    expect(data.educations.create).toEqual(draft.educations);
    expect(data.doctorProfile.upsert.update.clinicName).toBe('Clinic');
    expect(data.verificationStatus).toBeUndefined();
    expect(data.doctorProfile.upsert.update.consultationFee).toBeUndefined();
  });
  it.each(['PENDING', 'REJECTED'])('does not turn a %s draft into a completed registration', async verificationStatus => {
    expect(await recoverApprovedDoctorRegistration({ ...profile, verificationStatus })).toBe(false);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
  it('does not accept completion flags or an unfinished draft', async () => {
    expect(await recoverApprovedDoctorRegistration({ ...profile,
      registrationData: JSON.stringify({ ...draft, step: 2, isComplete: true }) })).toBe(false);
  });
  it('does not repeatedly restore credentials later removed by an administrator', async () => {
    expect(await recoverApprovedDoctorRegistration({ ...profile,
      registrationData: JSON.stringify({ ...draft, registrationSubmitted: true }) })).toBe(false);
    expect(mockPrisma.staffProfile.update).not.toHaveBeenCalled();
  });
  it('preserves already saved profile fields and document records', async () => {
    mockPrisma.staffProfile.findUnique.mockResolvedValue({ ...profile, addressText: 'Updated Road', gender: 'MALE',
      dob: new Date('1980-01-01'), profilePicUrl: 'https://uploads.example/new.jpg', bio: 'Existing',
      documents: draft.documents, educations: draft.educations, doctorProfile: { clinicName: 'Updated Clinic' } });
    await recoverApprovedDoctorRegistration(profile);
    const data = mockPrisma.staffProfile.update.mock.calls[0][0].data;
    expect(data.addressText).toBeUndefined();
    expect(data.documents).toBeUndefined();
    expect(data.doctorProfile.upsert.update.clinicName).toBe('Updated Clinic');
  });
});

const mockPrisma = {
  staffProfile: { findFirst: jest.fn() },
  vendorProfile: { findUnique: jest.fn() },
};
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../src/utils/logger', () => ({ __esModule: true, default: {} }));
import { assertTakingNewWork, assertVendorTakingNewWork, assertProviderAvailableForBookingRequest } from '../../../src/modules/providers/provider-status';

describe('server acceptance guards', () => {
  it('checks persisted fields even when an incomplete provider is approved and published', async () => {
    mockPrisma.staffProfile.findFirst.mockResolvedValue({
      staffType: 'CARETAKER', verificationStatus: 'APPROVED', isPublished: true,
      addressText: '', gender: '', dob: null, registrationData: '{"isComplete":true}',
      user: { name: 'Provider', phone: '9876543210', status: 'ACTIVE' }, documents: [], educations: [], doctorProfile: null,
    });
    await expect(assertTakingNewWork({ staffProfileId: 'provider-1' })).rejects.toThrow('Complete your full provider profile');
    expect(mockPrisma.staffProfile.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'provider-1' }, select: expect.objectContaining({ documents: expect.any(Object), educations: expect.any(Object) }),
    }));
  });
  it('checks vendor registration using the authenticated user', async () => {
    mockPrisma.vendorProfile.findUnique.mockResolvedValue({
      companyName: 'Lab', businessType: 'LAB', address: '', taxId: '', approvalStatus: 'APPROVED',
      user: { name: 'Owner', phone: '9876543210', status: 'ACTIVE' },
    });
    await expect(assertVendorTakingNewWork('owner-1')).rejects.toThrow('Complete your full business profile');
    expect(mockPrisma.vendorProfile.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'owner-1' } }));
  });
  it('fails closed for an absent provider', async () => {
    mockPrisma.staffProfile.findFirst.mockResolvedValue(null);
    await expect(assertTakingNewWork({ userId: 'unknown' })).rejects.toThrow('Provider not found');
  });
});


describe('patient booking requests stay independent of provider profile completion', () => {
  const incomplete = (staffType: string) => ({
    staffType, verificationStatus: 'APPROVED', isPublished: true,
    addressText: '', gender: '', dob: null, registrationData: '{}',
    user: { name: 'Provider', phone: '9876543210', status: 'ACTIVE' },
    documents: [], educations: [], doctorProfile: null,
  });
  it.each(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER'])(
    'allows a patient request to %s but blocks provider acceptance until completion', async role => {
      mockPrisma.staffProfile.findFirst.mockResolvedValue(incomplete(role));
      await expect(assertProviderAvailableForBookingRequest({ staffProfileId: 'provider-1' })).resolves.toBeUndefined();
      await expect(assertTakingNewWork({ staffProfileId: 'provider-1' })).rejects.toThrow('Complete your full provider profile');
    },
  );
  it.each(['SUSPENDED', 'INACTIVE'])('still blocks patient requests for %s accounts', async status => {
    const profile = incomplete('DOCTOR');
    profile.user.status = status;
    mockPrisma.staffProfile.findFirst.mockResolvedValue(profile);
    await expect(assertProviderAvailableForBookingRequest({ staffProfileId: 'provider-1' })).rejects.toThrow();
  });
  it('still blocks an unavailable provider', async () => {
    mockPrisma.staffProfile.findFirst.mockResolvedValue({ ...incomplete('DOCTOR'), isPublished: false });
    await expect(assertProviderAvailableForBookingRequest({ staffProfileId: 'provider-1' })).rejects.toThrow('not taking new bookings');
  });
});

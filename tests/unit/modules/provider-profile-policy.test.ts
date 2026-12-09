import { assertProviderProfileComplete, assertVendorProfileComplete, ProviderRegistration } from '../../../src/modules/providers/provider-profile-policy';

function completeProfile(staffType = 'DOCTOR'): ProviderRegistration {
  return {
    staffType, verificationStatus: 'APPROVED', addressText: '12 Care Road', gender: 'FEMALE', dob: new Date('1990-01-01'),
    registrationData: JSON.stringify({ nursingCouncilRegNo: 'INC-123', physioCouncilRegNo: 'PT-123' }),
    user: { name: 'Provider', phone: '+919876543210' },
    doctorProfile: { specialityId: 'specialty-1', medicalCouncilRegNo: 'MCI-123', clinicName: 'Care Clinic' },
    educations: [{ degreeName: 'Degree', universityName: 'University', yearOfCompletion: '2015', type: 'BACHELOR' }],
    documents: ['PROFILE_PHOTO', 'IDENTITY_PROOF', 'DEGREE_VERIFICATION', 'MEDICAL_COUNCIL_REGISTRATION', 'CLINIC_LICENSE',
      'NURSING_COUNCIL_REGISTRATION', 'PHYSIO_COUNCIL_REGISTRATION', 'TRAINING_CERTIFICATE', 'ADDRESS_PROOF']
      .map(documentType => ({ documentType, fileUrl: 'https://uploads.example/verified.pdf' })),
  };
}

describe('provider registration eligibility', () => {
  it.each(['DOCTOR', 'NURSE', 'PHYSIOTHERAPIST', 'CARETAKER', 'AMBULANCE_DRIVER', 'LAB_TECHNICIAN', 'DELIVERY_PARTNER', 'PHARMACY_VENDOR'])(
    'allows a complete approved %s', role => expect(() => assertProviderProfileComplete(completeProfile(role))).not.toThrow(),
  );
  it.each(['name', 'phone', 'address', 'dob', 'gender', 'qualifications', 'documents', 'specialty', 'council', 'clinic'])(
    'blocks an approved doctor missing %s', field => {
      const profile = completeProfile();
      switch (field) {
        case 'name': profile.user.name = ' '; break;
        case 'phone': profile.user.phone = ''; break;
        case 'address': profile.addressText = null; break;
        case 'dob': profile.dob = null; break;
        case 'gender': profile.gender = ''; break;
        case 'qualifications': profile.educations = []; break;
        case 'documents': profile.documents = []; break;
        case 'specialty': profile.doctorProfile!.specialityId = null; break;
        case 'council': profile.doctorProfile!.medicalCouncilRegNo = ' '; break;
        case 'clinic': profile.doctorProfile!.clinicName = null; break;
      }
      expect(() => assertProviderProfileComplete(profile)).toThrow('Complete your full provider profile');
    },
  );
  it.each(['PENDING', 'REJECTED'])('blocks a complete %s profile', verificationStatus => {
    expect(() => assertProviderProfileComplete({ ...completeProfile(), verificationStatus })).toThrow('must be approved');
  });
  it.each(['NURSE', 'PHYSIOTHERAPIST'])('requires persisted council details for %s', role => {
    expect(() => assertProviderProfileComplete({ ...completeProfile(role), registrationData: '{broken' })).toThrow('registration number');
  });
  it('rejects a fabricated completion flag and draft-only documents', () => {
    const profile = completeProfile();
    profile.documents = [];
    profile.registrationData = JSON.stringify({ isComplete: true, documents: completeProfile().documents });
    expect(() => assertProviderProfileComplete(profile)).toThrow('profile photo');
  });
  it('requires each document type, not five copies of the same document', () => {
    const profile = completeProfile();
    profile.documents = Array(5).fill({ documentType: 'PROFILE_PHOTO', fileUrl: 'https://uploads.example/photo.jpg' });
    expect(() => assertProviderProfileComplete(profile)).toThrow('identity proof');
  });
  it('rejects an empty document URL and incomplete qualification', () => {
    const profile = completeProfile();
    profile.documents[0].fileUrl = ' ';
    profile.educations[0].universityName = '';
    expect(() => assertProviderProfileComplete(profile)).toThrow('qualifications, profile photo');
  });
});

describe('business provider eligibility', () => {
  const vendor = {
    companyName: 'Care Pharmacy', businessType: 'PHARMACY', address: '12 Care Road', taxId: 'GST123', approvalStatus: 'APPROVED',
    user: { name: 'Owner', phone: '+919876543210', status: 'ACTIVE' },
  };
  it('allows a complete approved business', () => expect(() => assertVendorProfileComplete(vendor)).not.toThrow());
  it.each(['companyName', 'businessType', 'address', 'taxId'])('rejects missing %s', field => {
    expect(() => assertVendorProfileComplete({ ...vendor, [field]: '' })).toThrow('Complete your full business profile');
  });
  it('rejects approval pending', () => expect(() => assertVendorProfileComplete({ ...vendor, approvalStatus: 'PENDING' })).toThrow('approved'));
  it.each(['SUSPENDED', 'INACTIVE'])('rejects %s businesses', status => {
    expect(() => assertVendorProfileComplete({ ...vendor, user: { ...vendor.user, status } })).toThrow('active');
  });
});


test('a provider still requires a phone number when admin-panel phones are optional', () => {
  const profile = completeProfile();
  profile.user.phone = null;
  expect(() => assertProviderProfileComplete(profile)).toThrow('phone number');
});

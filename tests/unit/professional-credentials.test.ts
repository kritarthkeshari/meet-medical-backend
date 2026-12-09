import { professionalCredentials } from '../../src/modules/providers/professional-credentials';

describe('assigned nurse credentials', () => {
  const nurse = { id: 'nurse-1', staffType: 'NURSE', user: { name: 'Nurse', email: 'private@example.com' },
    verificationStatus: 'APPROVED', educations: [{ degreeName: 'B.Sc Nursing', universityName: 'Nursing College', yearOfCompletion: '2019', type: 'DEGREE' }],
    registrationData: JSON.stringify({ experienceYears: 5, nursingCouncilRegNo: 'private-registration', documents: [{ fileUrl: 'private-kyc' }] }) };
  test('reads nursing education and actual saved years without requiring a doctor profile', () => {
    const result = professionalCredentials(nurse);
    expect(result.qualifications).toEqual(['B.Sc Nursing']);
    expect(result.experienceYears).toBe(5);
    expect(result.experience).toBe('5 Years');
    expect(result).not.toHaveProperty('registrationData');
    expect(result).not.toHaveProperty('documents');
    expect(result).not.toHaveProperty('email');
  });
  test('canonical education wins over old draft data', () => {
    expect(professionalCredentials({ ...nurse, registrationData: JSON.stringify({ educations: [{ title: 'Old Diploma' }] }) }).qualifications).toEqual(['B.Sc Nursing']);
  });
  test('recovers approved legacy education and leaves unknown experience blank', () => {
    const result = professionalCredentials({ ...nurse, educations: [], registrationData: JSON.stringify({ educations: [{ title: 'GNM', institution: 'College', year: '2020' }] }) });
    expect(result.qualifications).toEqual(['GNM']);
    expect(result.experienceYears).toBeNull();
    expect(result.experience).toBe('');
  });
  test('zero years is a supplied value and graduation year never becomes experience', () => {
    expect(professionalCredentials({ ...nurse, registrationData: '{"experienceYears":0}' }).experience).toBe('0 Years');
    expect(professionalCredentials({ ...nurse, registrationData: '{}' }).experience).toBe('');
  });
  test.each(['broken', 'null', '{"educations":{}}', '{"experienceYears":-1}'])('malformed profile %s cannot break patient display', registrationData => {
    expect(() => professionalCredentials({ ...nurse, educations: [], registrationData })).not.toThrow();
  });
});

import { randomUUID } from 'crypto';
import { formPhone, submissionBody, newsletterBody, listFormsSchema } from '../../../src/modules/website/forms.schema';

const root = { requestId: randomUUID(), source: 'careers', sourcePage: '/careers' };
const clinician = { name: 'Dr Test', phone: '+91 98765 00000', email: 'TEST@EXAMPLE.COM', role: 'Nurse', city: 'Mumbai', experience: 'Fresh Graduate', availability: 'Flexible', councilNumber: '', notes: 'ICU experience' };
describe('website form validation', () => {
  it('normalizes all supported Indian phone formats and rejects bad numbers', () => {
    for (const value of ['+91 98765 00000', '9876500000', '(91) 98765-00000']) expect(formPhone.parse(value)).toBe('9876500000');
    for (const value of ['1234567890', '98765', 'abc9876500000', '00919876500000']) expect(formPhone.safeParse(value).success).toBe(false);
  });
  it('keeps all clinician details and normalizes email', () => {
    const parsed = submissionBody.parse({ ...root, kind: 'CLINICIAN', data: clinician });
    expect(parsed.data).toMatchObject({ email: 'test@example.com', phone: '9876500000', notes: 'ICU experience' });
  });
  it('rejects malformed, oversized and injected fields', () => {
    const sample = { ...root, kind: 'CLINICIAN', data: clinician };
    for (const patch of [{ requestId: 'bad' }, { sourcePage: '//external.com' }, { sourcePage: '/careers?token=secret' }, { data: { ...clinician, email: 'bad' } }, { data: { ...clinician, notes: 'x'.repeat(5001) } }, { data: { ...clinician, status: 'CLOSED' } }]) {
      expect(submissionBody.safeParse({ ...sample, ...patch }).success).toBe(false);
    }
  });
  it('validates all other submission types and required fields', () => {
    const valid = [
      { kind: 'CORPORATE', data: { name: 'Test', workEmail: 'a@b.com', phone: '9876500000', company: 'Test Ltd', teamSize: '50', interest: 'Health camps', city: 'Mumbai' } },
      { kind: 'PARTNER', data: { orgName: 'Test Lab', orgType: 'Lab', contactPerson: 'Test', designation: 'Owner', email: 'a@b.com', phone: '9876500000', city: 'Pune', monthlyVolume: '500' } },
      { kind: 'CALLBACK', data: { phone: '9876500000' } },
      { kind: 'MEMBERSHIP', data: { contact: 'A@B.COM' } },
      { kind: 'MEMBERSHIP', data: { contact: '+91 9876500000' } },
    ];
    for (const entry of valid) {
      expect(submissionBody.safeParse({ ...root, ...entry }).success).toBe(true);
      expect(submissionBody.safeParse({ ...root, ...entry, data: {} }).success).toBe(false);
    }
    expect(submissionBody.safeParse({ ...root, kind: 'MEMBERSHIP', data: { contact: 'random' } }).success).toBe(false);
  });
  it('accepts slim contact-us enquiries without company, team size or service interest', () => {
    const slim = [
      { kind: 'CALLBACK', data: { topic: 'AREA_SERVICE', name: 'Test', phone: '9876500000', email: '', city: 'Andheri, Mumbai', message: '' } },
      { kind: 'CALLBACK', data: { topic: 'GENERAL', name: 'Test', phone: '', email: 'a@b.com', city: 'Pune' } },
      { kind: 'CALLBACK', data: { topic: 'AREA_SERVICE', name: 'Test', phone: '+91 98765 00000', city: 'Mumbai' } },
      { kind: 'CORPORATE', data: { topic: 'CORPORATE', name: 'Test', phone: '9876500000', workEmail: '', company: '', teamSize: '', city: 'Mumbai' } },
      { kind: 'CORPORATE', data: { topic: 'CORPORATE', name: 'Test', workEmail: 'a@b.com', city: 'Mumbai', company: 'Test Ltd', teamSize: '50 - 200 employees' } },
    ];
    for (const entry of slim) expect(submissionBody.safeParse({ ...root, ...entry }).success).toBe(true);
    const parsed = submissionBody.parse({ ...root, ...slim[0] });
    expect(parsed.data).toMatchObject({ topic: 'AREA_SERVICE', phone: '9876500000' });
    expect((parsed.data as Record<string, unknown>).email).toBeUndefined();
  });
  it('still requires a way to reach the enquirer and a known topic', () => {
    for (const entry of [
      { kind: 'CALLBACK', data: { name: 'Test', phone: '', email: '', city: 'Mumbai' } },
      { kind: 'CORPORATE', data: { name: 'Test', phone: '', workEmail: '', city: 'Mumbai' } },
      { kind: 'CORPORATE', data: { phone: '9876500000', city: 'Mumbai' } },
      { kind: 'CALLBACK', data: { topic: 'SOMETHING', phone: '9876500000' } },
      { kind: 'CALLBACK', data: { phone: '12345' } },
    ]) expect(submissionBody.safeParse({ ...root, ...entry }).success).toBe(false);
  });
  it('accepts an optional map pin on area requests, only as a valid pair', () => {
    const area = { name: 'Test', phone: '9876500000', city: 'Andheri West, Mumbai 400053', topic: 'AREA_SERVICE' };
    const ok = (data: object) => submissionBody.safeParse({ ...root, kind: 'CALLBACK', data }).success;
    expect(ok({ ...area, latitude: '19.136326', longitude: '72.827660' })).toBe(true);
    expect(ok({ ...area, latitude: '-33.8', longitude: '151.2' })).toBe(true);
    expect(ok({ ...area, latitude: '19.13' })).toBe(false);
    expect(ok({ ...area, latitude: '95', longitude: '72.8' })).toBe(false);
    expect(ok({ ...area, latitude: '19.1', longitude: 'east' })).toBe(false);
  });
  it('filters the admin list by contact topic', () => {
    expect(listFormsSchema.parse({ query: { topic: 'AREA_SERVICE' } }).query.topic).toBe('AREA_SERVICE');
    expect(listFormsSchema.safeParse({ query: { topic: 'OTHER' } }).success).toBe(false);
  });
  it('requires newsletter consent and bounds pagination', () => {
    const input = { email: 'TEST@EXAMPLE.COM', source: 'footer', sourcePage: '/', consent: true };
    expect(newsletterBody.parse(input).email).toBe('test@example.com');
    expect(newsletterBody.safeParse({ ...input, consent: false }).success).toBe(false);
    expect(listFormsSchema.parse({ query: {} }).query).toMatchObject({ page: 1, limit: 20 });
    expect(listFormsSchema.safeParse({ query: { limit: '101' } }).success).toBe(false);
    expect(listFormsSchema.safeParse({ query: { page: '-1' } }).success).toBe(false);
  });
});

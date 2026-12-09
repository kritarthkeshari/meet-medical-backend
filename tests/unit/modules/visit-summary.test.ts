const summaryDb = {
  doctorBooking: { findUnique: jest.fn() },
  nursingRequest: { findUnique: jest.fn() },
  serviceBooking: { findUnique: jest.fn() },
  providerCollection: { findUnique: jest.fn() },
};
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: summaryDb }));
import { VisitSummaryService } from '../../../src/modules/bookings/visit-summary.service';
import { Role } from '@prisma/client';
const request = { id: 'patient', role: Role.PATIENT };
const items = [{ name: 'Dressing', price: 75, quantity: 2 }];
beforeEach(() => {
  jest.resetAllMocks();
  summaryDb.providerCollection.findUnique.mockResolvedValue({ status: 'PAID', items });
});
test('service notes and paid quantity-based materials reach the patient summary', async () => {
  summaryDb.serviceBooking.findUnique.mockResolvedValue({ patient: { userId: 'patient' }, status: 'COMPLETED', isPaid: true, notes: JSON.stringify({ patientName: 'Private booking form', visitSummary: 'Dressing completed' }) });
  expect(await VisitSummaryService.get('visit', request)).toMatchObject({ summary: 'Dressing completed', extraItems: items });
});
test('nursing completion timeline supplies the note and collection supplies extras', async () => {
  summaryDb.nursingRequest.findUnique.mockResolvedValue({ patient: { userId: 'patient' }, status: 'COMPLETED', isPaid: true, timeline: [{ notes: JSON.stringify({ visitSummary: 'Wound cleaned' }) }], consumables: [] });
  expect(await VisitSummaryService.get('visit', request)).toMatchObject({ summary: 'Wound cleaned', extraItems: items });
});
test('patient booking fields are never substituted for a provider note', async () => {
  summaryDb.serviceBooking.findUnique.mockResolvedValue({ patient: { userId: 'patient' }, status: 'COMPLETED', paymentStatus: 'PAID', notes: JSON.stringify({ patientName: 'Patient', mainConcern: 'Concern' }) });
  expect((await VisitSummaryService.get('visit', request)).summary).toBeNull();
});
test('unrelated patients cannot read notes or payment items', async () => {
  summaryDb.nursingRequest.findUnique.mockResolvedValue({ patient: { userId: 'someone-else' } });
  await expect(VisitSummaryService.get('visit', request)).rejects.toThrow('access');
  expect(summaryDb.providerCollection.findUnique).not.toHaveBeenCalled();
});
test.each([
  ['visit not closed with the completion OTP', { status: 'IN_PROGRESS', isPaid: true }, { status: 'PAID', items }],
  ['booking unpaid', { status: 'COMPLETED', isPaid: false, paymentStatus: 'UNPAID' }, { status: 'PAID', items }],
  ['extras collection outstanding', { status: 'COMPLETED', isPaid: true }, { status: 'PENDING', items }],
])('no visit report while %s', async (_label, booking, collection) => {
  summaryDb.serviceBooking.findUnique.mockResolvedValue({ patient: { userId: 'patient' }, notes: null, ...booking });
  summaryDb.providerCollection.findUnique.mockResolvedValue(collection);
  await expect(VisitSummaryService.get('visit', request)).rejects.toThrow('completion OTP is verified');
  await expect(VisitSummaryService.get('visit', { role: Role.ADMIN })).resolves.toBeDefined();
});

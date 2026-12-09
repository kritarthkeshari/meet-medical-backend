import { availabilitySchema } from '../../src/modules/partner/doctor/partner-doctor.schema';
import { PartnerDoctorService } from '../../src/modules/partner/doctor/partner-doctor.service';
import prisma from '../../src/utils/prisma';
jest.mock('../../src/utils/prisma', () => ({ __esModule: true, default: {
 staffProfile: { findUnique: jest.fn() },
 doctorAvailability: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() }
}}));
describe('doctor availability save and reload', () => {
 beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-10-30T12:00:00Z'));
  (prisma.staffProfile.findUnique as jest.Mock).mockResolvedValue({doctorProfile:{id:'doctor'}});
  (prisma.doctorAvailability.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.doctorAvailability.create as jest.Mock).mockImplementation(({data}) => Promise.resolve(data));
 });
 afterEach(() => jest.useRealTimers());
 test.each([1,2,3,4,5,6,7])('preserves weekday %i through validation and persistence', async dayOfWeek => {
  const {body} = availabilitySchema.parse({body:{dayOfWeek,startTime:'09:00',endTime:'10:00'}});
  const saved = await PartnerDoctorService.addAvailability('staff', body);
  expect(saved.date.getUTCDay() || 7).toBe(dayOfWeek);
  expect(saved.date.getTime()).toBeGreaterThanOrEqual(new Date('2026-10-30').getTime());
  (prisma.doctorAvailability.findMany as jest.Mock).mockResolvedValue([saved]);
  const listed = await PartnerDoctorService.getAvailability('staff');
  // Weekly availability: rows are listed whatever their first date, with their weekday.
  expect(prisma.doctorAvailability.findMany).toHaveBeenLastCalledWith(expect.objectContaining({where:{doctorProfile:{staffProfileId:'staff'}}}));
  expect(listed[0].dayOfWeek).toBe(dayOfWeek);
 });
 test('rejects reversed intervals', async () => {
  await expect(PartnerDoctorService.addAvailability('staff',{dayOfWeek:1,startTime:'11:00',endTime:'10:00'})).rejects.toThrow();
 });
 test('rejects overlaps', async () => {
  // An existing Monday row from an earlier week still overlaps a new Monday row.
  (prisma.doctorAvailability.findMany as jest.Mock).mockResolvedValue([{id:'existing',date:new Date('2026-10-05')}]);
  await expect(PartnerDoctorService.addAvailability('staff',{dayOfWeek:1,startTime:'09:00',endTime:'10:00'})).rejects.toThrow('overlaps');
 });
 test('the same time on a different weekday is not an overlap', async () => {
  (prisma.doctorAvailability.findMany as jest.Mock).mockResolvedValue([{id:'existing',date:new Date('2026-10-06')}]);
  await expect(PartnerDoctorService.addAvailability('staff',{dayOfWeek:1,startTime:'09:00',endTime:'10:00'})).resolves.toBeTruthy();
 });
});

const mockDb = {
  $queryRaw: jest.fn(), $executeRaw: jest.fn(), notification: { upsert: jest.fn() },
  doctorBooking: {findMany:jest.fn(),findUnique:jest.fn()}, serviceBooking:{findMany:jest.fn(),findUnique:jest.fn()},
  nursingRequest:{findMany:jest.fn(),findUnique:jest.fn()},labTestBooking:{findMany:jest.fn(),findUnique:jest.fn()},
};
const mockPush=jest.fn();
jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:mockDb}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn()}}));
jest.mock('../../src/modules/notifications/notifications.service',()=>({NotificationsService:{sendCustomNotification:mockPush}}));
import { deliverBookingReminder, flushBookingReminders, stopBookingReminders } from '../../src/modules/notifications/booking-reminders.worker';
import { planBookingReminders } from '../../src/modules/notifications/booking-reminder-plan';
const now=new Date('2026-10-30T00:00:00Z');
const row=()=>({id:'booking',status:'ACCEPTED',scheduledAt:new Date('2026-10-30T04:30:00Z'),patient:{userId:'patient'},doctor:{staffProfile:{userId:'provider'}}});
const planned=()=>planBookingReminders({id:'booking',kind:'doctor',status:'ACCEPTED',scheduledAt:row().scheduledAt,patientUserId:'patient',providerUserId:'provider',label:'Doctor consultation',staffType:'DOCTOR',attendance:[]},now)[0];
beforeEach(()=>{
  jest.resetAllMocks();
  mockDb.$queryRaw.mockImplementation(async (sql:TemplateStringsArray)=>sql.join('').includes('to_regclass')?[{ready:true}]:[{id:'claimed'}]);
  mockDb.$executeRaw.mockResolvedValue(1);mockDb.notification.upsert.mockResolvedValue({});
  for(const source of [mockDb.doctorBooking,mockDb.serviceBooking,mockDb.nursingRequest,mockDb.labTestBooking]) source.findMany.mockResolvedValue([]);
  mockDb.doctorBooking.findUnique.mockResolvedValue(row());mockPush.mockResolvedValue({successCount:1,failureCount:0,errorCodes:[]});
});
afterEach(async()=>{await stopBookingReminders();});
test('leased reminder creates one stable inbox row and sends booking push',async()=>{
  const reminder=planned();await deliverBookingReminder(reminder,now);
  expect(mockDb.notification.upsert).toHaveBeenCalledWith(expect.objectContaining({where:{id:reminder.id},create:expect.objectContaining({userId:'patient'})}));
  expect(mockPush).toHaveBeenCalledWith('patient',expect.objectContaining({type:'BOOKING_REMINDER'}),'high','21600s',undefined,{persistInbox:false});
  expect(mockDb.$queryRaw.mock.calls[0][0].join('')).toContain('ON CONFLICT');
  expect(mockDb.$queryRaw.mock.calls[0][0].join('')).toContain('"leaseUntil" <=');
  expect(mockDb.$executeRaw.mock.calls[0][0].join('')).toContain('"sentAt" =');
});
test('another worker or already-sent lease cannot deliver duplicate push',async()=>{
  mockDb.$queryRaw.mockResolvedValue([]);await deliverBookingReminder(planned(),now);
  expect(mockPush).not.toHaveBeenCalled();expect(mockDb.notification.upsert).not.toHaveBeenCalled();
});
test.each(['CANCELLED','COMPLETED'])('fresh %s status stops a queued reminder',async status=>{
  mockDb.doctorBooking.findUnique.mockResolvedValue({...row(),status});await deliverBookingReminder(planned(),now);
  expect(mockPush).not.toHaveBeenCalled();expect(mockDb.notification.upsert).not.toHaveBeenCalled();
});
test('rescheduled visit suppresses the old reminder',async()=>{
  mockDb.doctorBooking.findUnique.mockResolvedValue({...row(),scheduledAt:new Date('2026-11-02T04:30:00Z')});
  await deliverBookingReminder(planned(),now);expect(mockPush).not.toHaveBeenCalled();
});
test('reassigned provider cannot receive the previous provider reminder',async()=>{
  const reminder=planBookingReminders({id:'booking',kind:'doctor',status:'ACCEPTED',scheduledAt:row().scheduledAt,patientUserId:'patient',providerUserId:'provider',label:'Doctor consultation',attendance:[]},now)[1];
  mockDb.doctorBooking.findUnique.mockResolvedValue({...row(),doctor:{staffProfile:{userId:'other'}}});
  await deliverBookingReminder(reminder,now);expect(mockPush).not.toHaveBeenCalled();
});
test('attendance completed while queued prevents delivery',async()=>{
  const b={id:'n',kind:'nursing' as const,status:'ACCEPTED',scheduledAt:row().scheduledAt,patientUserId:'patient',providerUserId:'provider',label:'Care',hasAttendance:true,attendance:[{id:'day',date:new Date('2026-10-30'),dayNumber:1,isCompleted:false}]};
  const reminder=planBookingReminders(b,now)[0];
  mockDb.nursingRequest.findUnique.mockResolvedValue({...row(),id:'n',nurse:{userId:'provider'},_count:{attendanceSessions:1},attendanceSessions:[{...b.attendance[0],isCompleted:true}]});
  await deliverBookingReminder(reminder,now);expect(mockPush).not.toHaveBeenCalled();
});
test.each([new Error('FCM unavailable'),{transient:true}])('transient transport failure leaves retry, not sent marker',async error=>{
  if(error instanceof Error)mockPush.mockRejectedValue(error);else mockPush.mockResolvedValue({failureCount:1,errorCodes:['messaging/server-unavailable']});
  await deliverBookingReminder(planned(),now);
  expect(mockDb.$executeRaw.mock.calls[0][0].join('')).toContain('"nextAttemptAt" =');
  expect(mockDb.$executeRaw.mock.calls[0][0].join('')).not.toContain('"sentAt" =');
});
test('retry reuses inbox identity',async()=>{
  mockPush.mockRejectedValueOnce(new Error('outage'));
  await deliverBookingReminder(planned(),now);await deliverBookingReminder(planned(),new Date(now.getTime()+360000));
  expect(mockDb.notification.upsert.mock.calls[0][0].where).toEqual(mockDb.notification.upsert.mock.calls[1][0].where);
});
test('no registered devices still leaves an inbox reminder',async()=>{
  mockPush.mockResolvedValue({successCount:0,failureCount:0,skipped:true});await deliverBookingReminder(planned(),now);
  expect(mockDb.notification.upsert).toHaveBeenCalled();expect(mockDb.$executeRaw.mock.calls[0][0].join('')).toContain('"sentAt"');
});
test('missing migration pauses without querying bookings',async()=>{
  mockDb.$queryRaw.mockResolvedValue([{ready:false}]);await flushBookingReminders(now);
  expect(mockDb.doctorBooking.findMany).not.toHaveBeenCalled();
});
test('scheduler scans all service sources and cannot overlap locally',async()=>{
  const first=flushBookingReminders(now);const second=flushBookingReminders(now);expect(second).toBe(first);await first;
  for(const source of [mockDb.doctorBooking,mockDb.serviceBooking,mockDb.nursingRequest,mockDb.labTestBooking])expect(source.findMany).toHaveBeenCalledTimes(1);
});

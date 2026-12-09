import { planBookingReminders, ReminderBooking } from '../../src/modules/notifications/booking-reminder-plan';
const visit = new Date('2026-10-30T04:30:00Z'); // 10 am IST
const booking = (extra: Partial<ReminderBooking> = {}): ReminderBooking => ({
  id:'booking',kind:'nursing',status:'ACCEPTED',scheduledAt:visit,patientUserId:'patient',providerUserId:'provider',
  label:'Nursing care',staffType:'NURSE',attendance:[],...extra });
const before = (hours: number) => new Date(visit.getTime() - hours * 3600000);
describe('upcoming visit reminders', () => {
  test.each([[24,'24h'],[12.01,'24h'],[12,'12h'],[6.01,'12h'],[6,'6h'],[0.01,'6h']])('%s hours before chooses only %s', (hours,slot) => {
    const reminders=planBookingReminders(booking(),before(Number(hours)));
    expect(reminders).toHaveLength(2);expect(reminders.map(r=>r.userId)).toEqual(['patient','provider']);
    expect(reminders.every(r=>r.slot===slot)).toBe(true);
  });
  test('outside 24 hours sends nothing',()=>expect(planBookingReminders(booking(),before(24.01))).toEqual([]));
  test.each(['PENDING','COMPLETED','CANCELLED','REJECTED'])('%s sends nothing',status=>expect(planBookingReminders(booking({status}),before(6))).toEqual([]));
  test('unassigned bookings do not send misleading reminders',()=>expect(planBookingReminders(booking({providerUserId:null}),before(6))).toEqual([]));
  test('repeated scans use stable recipient-specific keys',()=>{
    const a=planBookingReminders(booking(),before(5));const b=planBookingReminders(booking(),before(4));
    expect(a.map(r=>r.id)).toEqual(b.map(r=>r.id));expect(a[0].id).not.toBe(a[1].id);
  });
  test('reschedule or reassignment produces fresh keys',()=>{
    const old=planBookingReminders(booking(),before(5));
    expect(planBookingReminders(booking({scheduledAt:new Date(visit.getTime()+60000)}),before(5))[0].id).not.toBe(old[0].id);
    expect(planBookingReminders(booking({providerUserId:'other'}),before(5))[1].id).not.toBe(old[1].id);
  });
  test('day attendance completion stops reminders while next day remains independent',()=>{
    const sessions=[{id:'day1',date:new Date('2026-10-30'),dayNumber:1,isCompleted:true},{id:'day2',date:new Date('2026-10-31'),dayNumber:2,isCompleted:false}];
    const rows=planBookingReminders(booking({attendance:sessions,hasAttendance:true}),visit);
    expect(rows).toHaveLength(2);expect(rows.every(r=>r.data.dayNumber==='2' && r.slot==='24h')).toBe(true);
  });
  test('completed attendance never falls back to scheduledAt',()=>{
    expect(planBookingReminders(booking({hasAttendance:true,attendance:[{id:'day1',date:new Date('2026-10-30'),dayNumber:1,isCompleted:true}]}),before(6))).toEqual([]);
    expect(planBookingReminders(booking({hasAttendance:true,attendance:[]}),before(6))).toEqual([]);
  });
  test.each([0,6,12])('overdue attendance at +%s hours only reminds provider in six-hour slots',hours=>{
    const rows=planBookingReminders(booking(),before(-hours));
    expect(rows).toHaveLength(1);expect(rows[0].userId).toBe('provider');expect(rows[0].slot).toBe(`due-${hours/6}`);
  });
  test('overdue reminder expires at local midnight',()=>expect(planBookingReminders(booking(),new Date('2026-10-30T18:30:00Z'))).toEqual([]));
  test('IST attendance date gets scheduled clock time without timezone shift',()=>{
    const b=booking({scheduledAt:new Date('2026-10-29T19:00:00Z'),attendance:[{id:'d',date:new Date('2026-10-30'),dayNumber:1,isCompleted:false}]});
    expect(planBookingReminders(b,new Date('2026-10-29T18:00:00Z'))[0].visitAt.toISOString()).toBe('2026-10-29T19:00:00.000Z');
  });
  test('multiple daily visit times respect AM/PM and invalid times are skipped',()=>{
    const rows=planBookingReminders(booking({attendance:[{id:'d',date:new Date('2026-10-30'),dayNumber:1,isCompleted:false}],visitTimes:['10:00 AM','6:00 PM','25:00','12:99','12:00 AM']}),before(6));
    expect(rows.map(r=>r.visitAt.toISOString())).toEqual(expect.arrayContaining(['2026-10-30T04:30:00.000Z','2026-10-30T12:30:00.000Z']));
    expect(rows.filter(r=>r.userId==='patient')).toHaveLength(2);
  });
  test('duplicate times do not produce duplicate reminders',()=>{
    expect(planBookingReminders(booking({visitDates:[new Date('2026-10-30')],visitTimes:['10:00','10:00']}),before(6))).toHaveLength(2);
  });
  test.each(['doctor','service','nursing','lab'] as const)('%s reminders carry booking navigation payload',kind=>{
    const rows=planBookingReminders(booking({kind}),before(6));
    expect(rows[0].data).toMatchObject({type:'BOOKING_REMINDER',bookingId:'booking',bookingType:kind,notificationId:rows[0].id});
  });
});

test('legacy invalid slot labels fall back to the scheduled clock time',()=>{
  const rows=planBookingReminders(booking({visitDates:[new Date('2026-10-30')],visitTimes:['morning']}),before(6));
  expect(rows).toHaveLength(2);expect(rows[0].visitAt.toISOString()).toBe(visit.toISOString());
});

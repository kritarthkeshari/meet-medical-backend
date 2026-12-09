import express from 'express';
import request from 'supertest';
const rows:{service:any[];nursing:any[];doctor:any[]}={service:[],nursing:[],doctor:[]};
const mockFind=(kind:keyof typeof rows)=>(async({where}:any)=>rows[kind].find(row=>(!where.id || row.id===where.id) && row.patientId===where.patientId && row.staffId===(where.staffId??where.nurseId??where.doctor?.staffProfileId) && where.status.in.includes(row.status))??null);
const mockDb:any={
 serviceBooking:{findFirst:jest.fn(mockFind('service'))},nursingRequest:{findFirst:jest.fn(mockFind('nursing'))},doctorBooking:{findFirst:jest.fn(mockFind('doctor'))},
 chatRoom:{findUnique:jest.fn(),update:jest.fn()},chatMessage:{create:jest.fn()},
};
jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:mockDb}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,default:{error:jest.fn(),warn:jest.fn()}}));
jest.mock('../../src/config/socket',()=>({getIO:jest.fn(()=>{throw Error('offline');})}));
jest.mock('../../src/modules/notifications/notifications.service',()=>({NotificationsService:{sendCustomNotification:jest.fn()}}));
import {Role} from '@prisma/client';
import {hasActiveProviderChatRelationship,assertProviderBookingContact} from '../../src/utils/home-care-contact-policy';
import {getRoomParticipants,persistAndBroadcastMessage} from '../../src/modules/chat/chat.service';
import {ChatController} from '../../src/modules/chat/chat.controller';
const app=express();app.use(express.json());app.use((req:any,_res,next)=>{req.user={id:'staff-user',role:'STAFF',staffId:'staff'};next();});app.post('/:roomId/messages',ChatController.sendMessage);
beforeEach(()=>{jest.clearAllMocks();rows.service=[];rows.nursing=[];rows.doctor=[];mockDb.chatRoom.findUnique.mockResolvedValue({patientId:'patient',staffProfileId:'staff',staffProfile:{userId:'staff-user',staffType:'DOCTOR'},patient:{userId:'patient-user'}});});
it.each(['service','nursing','doctor'] as const)('completed %s booking alone locks legacy rooms and REST sends',async kind=>{
 rows[kind].push({patientId:'patient',staffId:'staff',status:'COMPLETED'});
 expect(await hasActiveProviderChatRelationship('patient','staff')).toBe(false);expect(await getRoomParticipants('room')).toBeNull();
 expect((await request(app).post('/room/messages').send({message:'Must not send'})).status).toBe(403);expect(mockDb.chatMessage.create).not.toHaveBeenCalled();
});
it.each(['service','nursing','doctor'] as const)('another accepted %s booking keeps the same patient thread open',async kind=>{
 rows[kind].push({patientId:'patient',staffId:'staff',status:'COMPLETED'},{patientId:'patient',staffId:'staff',status:'ACCEPTED'});
 expect(await hasActiveProviderChatRelationship('patient','staff')).toBe(true);expect(await getRoomParticipants('room')).toMatchObject({staffUserId:'staff-user'});
});
it.each(['PENDING','CANCELLED','REJECTED','EXPIRED'])('%s does not unlock a completed conversation',async status=>{
 for(const kind of ['service','nursing','doctor'] as const)rows[kind].push({patientId:'patient',staffId:'staff',status});
 expect(await getRoomParticipants('room')).toBeNull();
});
it.each(['service','nursing','doctor'] as const)('a closed %s booking cannot borrow contact access from another booking',async kind=>{
 rows[kind].push({id:'closed',patientId:'patient',staffId:'staff',status:'COMPLETED'},
   {id:'active',patientId:'patient',staffId:'staff',status:'ACCEPTED'});
 await expect(assertProviderBookingContact('closed','patient','staff')).rejects.toThrow(/no active booking/);
 await expect(assertProviderBookingContact('active','patient','staff')).resolves.toBeUndefined();
 await expect(assertProviderBookingContact('active','another-patient','staff')).rejects.toThrow();
 await expect(assertProviderBookingContact('active','patient','another-staff')).rejects.toThrow();
});
it('another patient or another provider cannot unlock this pair',async()=>{
 rows.service.push({patientId:'another-patient',staffId:'staff',status:'ACCEPTED'},{patientId:'patient',staffId:'another-staff',status:'IN_PROGRESS'});
 expect(await getRoomParticipants('room')).toBeNull();
});
it('an already-authorised socket cannot write after the last booking completes',async()=>{
 const booking={patientId:'patient',staffId:'staff',status:'IN_PROGRESS'};rows.doctor.push(booking);
 const participants=await getRoomParticipants('room');expect(participants).not.toBeNull();booking.status='COMPLETED';
 await expect(persistAndBroadcastMessage({roomId:'room',senderId:'staff-user',senderRole:Role.STAFF,message:'Old socket',participants:participants!})).rejects.toThrow(/no active booking/);
 expect(mockDb.chatMessage.create).not.toHaveBeenCalled();
});
it('accepted nursing assignment counts as an active relationship',async()=>{
 rows.nursing.push({patientId:'patient',staffId:'staff',status:'NURSE_ASSIGNED'});expect(await hasActiveProviderChatRelationship('patient','staff')).toBe(true);
});

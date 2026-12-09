import express from 'express';
import request from 'supertest';
const mockDb:any={doctorBooking:{findUnique:jest.fn(),findFirst:jest.fn()},serviceBooking:{findUnique:jest.fn(),findFirst:jest.fn()},nursingRequest:{findUnique:jest.fn(),findFirst:jest.fn()},chatRoom:{findUnique:jest.fn(),findFirst:jest.fn(),create:jest.fn()},chatMessage:{findMany:jest.fn(),count:jest.fn(),create:jest.fn()},patientProfile:{findUnique:jest.fn()}};
jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:mockDb}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,default:{error:jest.fn()}}));
jest.mock('../../src/config/socket',()=>({getIO:jest.fn(()=>{throw Error('offline');})}));
jest.mock('../../src/modules/notifications/notifications.service',()=>({NotificationsService:{sendCustomNotification:jest.fn()}}));
import {ChatController} from '../../src/modules/chat/chat.controller';
import {getRoomParticipants} from '../../src/modules/chat/chat.service';
import {resolveHomeCareCall,homeCareCallParties} from '../../src/utils/home-care-contact-policy';
const app=express();app.use(express.json());app.use((req:any,_res,next)=>{req.user={id:'caretaker-user',role:'STAFF',staffId:'staff'};next();});
app.get('/messages',ChatController.getMessagesByBooking);app.post('/:roomId/messages',ChatController.sendMessage);
beforeEach(()=>{jest.resetAllMocks();mockDb.doctorBooking.findUnique.mockResolvedValue(null);mockDb.nursingRequest.findUnique.mockResolvedValue(null);mockDb.serviceBooking.findUnique.mockResolvedValue(null);});
it.each(['PENDING','CANCELLED','COMPLETED'])('rejects booking chat and calls for %s even if a caretaker was preselected',async status=>{
 mockDb.serviceBooking.findUnique.mockResolvedValue({patientId:'patient',staffId:'staff',status,patient:{userId:'patient-user',user:{name:'Patient'}},staff:{id:'staff',userId:'caretaker-user',user:{name:'Carer'}}});
 expect((await request(app).get('/messages?bookingId=booking')).status).toBe(400);expect(mockDb.chatRoom.create).not.toHaveBeenCalled();
 await expect(resolveHomeCareCall('booking','caretaker-user')).rejects.toThrow(/after accepting/);
});
it('opens booking chat only after successful acceptance',async()=>{
 mockDb.serviceBooking.findUnique.mockResolvedValue({patientId:'patient',staffId:'staff',status:'ACCEPTED'});mockDb.chatRoom.findFirst.mockResolvedValue(null);mockDb.chatRoom.create.mockResolvedValue({id:'room'});mockDb.chatMessage.findMany.mockResolvedValue([]);mockDb.chatMessage.count.mockResolvedValue(0);
 expect((await request(app).get('/messages?bookingId=booking')).status).toBe(200);expect(mockDb.chatRoom.create).toHaveBeenCalledWith({data:{patientId:'patient',staffProfileId:'staff'}});
});
it('legacy room HTTP sending and socket membership cannot bypass acceptance',async()=>{
 mockDb.chatRoom.findUnique.mockResolvedValue({patientId:'patient',staffProfileId:'staff',staffProfile:{userId:'caretaker-user',staffType:'CARETAKER'},patient:{userId:'patient-user'}});
 mockDb.serviceBooking.findFirst.mockResolvedValue(null);mockDb.nursingRequest.findFirst.mockResolvedValue(null);
 expect(await getRoomParticipants('room')).toBeNull();expect((await request(app).post('/room/messages').send({message:'blocked'})).status).toBe(403);expect(mockDb.chatMessage.create).not.toHaveBeenCalled();
 mockDb.nursingRequest.findFirst.mockResolvedValue({id:'accepted-care'});expect(await getRoomParticipants('room')).toMatchObject({staffUserId:'caretaker-user'});
});
it.each(['service','nursing'])('accepted %s calls include both participants, reject outsiders and support call teardown',async source=>{
 const row={status:source==='nursing'?'NURSE_ASSIGNED':'ACCEPTED',patient:{userId:'patient-user',user:{name:'Patient'}},scheduledAt:new Date(),[source==='nursing'?'nurse':'staff']:{id:'staff',userId:'caretaker-user',staffType:'CARETAKER',user:{name:'Carer'}}};
 mockDb[source==='nursing'?'nursingRequest':'serviceBooking'].findUnique.mockResolvedValue(row);
 await expect(resolveHomeCareCall('booking','caretaker-user')).resolves.toMatchObject({patientUserId:'patient-user',staffUserId:'caretaker-user'});
 await expect(resolveHomeCareCall('booking','patient-user')).resolves.toMatchObject({staffType:'CARETAKER'});
 await expect(resolveHomeCareCall('booking','another-user')).rejects.toThrow();
 expect(await homeCareCallParties('booking')).toEqual({patientUserId:'patient-user',staffUserId:'caretaker-user'});
});

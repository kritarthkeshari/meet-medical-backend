import 'express-async-errors';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
jest.mock('../../src/utils/logger', () => ({ __esModule:true, logAudit:jest.fn(), default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn()} }));
jest.mock('../../src/utils/firebase', () => ({isFirebaseConfigured:()=>false,verifyFirebaseToken:jest.fn()}));
jest.mock('../../src/utils/redis', () => ({__esModule:true,default:{on:jest.fn(),get:jest.fn(),set:jest.fn()},isRedisReady:()=>false}));
jest.mock('../../src/utils/razorpay', () => ({razorpay:null}));
jest.mock('../../src/utils/push-notification', () => ({PushNotificationService:{sendToUser:jest.fn(),sendBookingToUser:jest.fn()}}));
jest.mock('../../src/modules/notifications/notifications.service', () => ({NotificationsService:{registerDeviceToken:jest.fn(),sendNotificationToUser:jest.fn(),sendCustomNotification:jest.fn()}}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks', () => new Proxy({}, {get:()=>jest.fn()}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.service', () => ({raiseAdminNotification:jest.fn(),notifyAdmins:jest.fn()}));
jest.mock('../../src/modules/crm/lead-capture.service', () => new Proxy({}, {get:()=>jest.fn()}));
import prisma from '../../src/utils/prisma';
import chatRoutes from '../../src/modules/chat/chat.routes';
import { resolveHomeCareCall } from '../../src/utils/home-care-contact-policy';
import { getRoomParticipants } from '../../src/modules/chat/chat.service';
import config from '../../src/config';
import authRoutes from '../../src/modules/auth/auth.routes';
import draftRoutes from '../../src/modules/providers/provider-registration-draft.routes';
import vendorRoutes from '../../src/modules/vendors/vendors.routes';
import {ProviderRegistrationDraftService} from '../../src/modules/providers/provider-registration-draft.service';
import {PartnerNurseService} from '../../src/modules/partner/nurse/partner-nurse.service';
import {PartnerDoctorService} from '../../src/modules/partner/doctor/partner-doctor.service';
import {AuthService} from '../../src/modules/auth/auth.service';
import {authenticate} from '../../src/middleware/auth.middleware';
import * as providerRequests from '../../src/modules/providers/provider-requests.service';

const app=express();app.use(express.json({limit:'256kb'}));
app.use('/api/v1/auth',authRoutes);
app.use('/api/v1/chat',chatRoutes);
app.use('/api/v1/partner/registration-draft',draftRoutes);
app.use('/api/v1/vendors',vendorRoutes);
app.patch('/api/v1/partner/:role/profile',authenticate,async(req,res)=>{
  res.json({status:'success',data:await PartnerNurseService.updateProfile((req.user as any).staffId,req.body)});
});
app.put('/api/v1/partner/doctor/register',authenticate,async(req,res)=>{
  res.json({status:'success',data:await PartnerDoctorService.updateRegistrationDraft(req.user!.id,req.body,req.query.submit==='true')});
});
app.put('/test/drop-draft-response',authenticate,async(req,res)=>{
  await ProviderRegistrationDraftService.save(req.user!.id,req.body);res.destroy();
});
app.post('/test/drop-account-response',async(req,res)=>{await AuthService.register(req.body);res.destroy();});
app.post('/test/drop-submit-response',authenticate,async(req,res)=>{
  await PartnerNurseService.updateProfile((req.user as any).staffId,req.body);res.destroy();
});
app.use((error:any,_req:any,res:any,_next:any)=>res.status(error.statusCode??400).json({status:'error',message:error.message}));
let sequence=0,specialityId:string;
const roles=['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER','LAB','PHARMACY'];
const docs=['PROFILE_PHOTO','IDENTITY_PROOF','DEGREE_VERIFICATION','MEDICAL_COUNCIL_REGISTRATION','CLINIC_LICENSE','NURSING_COUNCIL_REGISTRATION','PHYSIO_COUNCIL_REGISTRATION','TRAINING_CERTIFICATE','ADDRESS_PROOF'].map(documentType=>({documentType,fileUrl:`https://uploads.example/${documentType}.jpg`}));
const education=[{degreeName:'Professional qualification',universityName:'Test University',yearOfCompletion:'2020',type:'BACHELOR'}];
function body(role:string){
 const n=++sequence;const phone=`+9197${n.toString().padStart(8,'0')}`,email=`registration-${n}@example.test`;
 const vendor=['LAB','PHARMACY'].includes(role);
 return {name:`Provider ${role}`,phone,email,password:'test-password-123',confirmPassword:'test-password-123',role:vendor?'VENDOR':'STAFF',
  ...(vendor?{companyName:`Business ${role}`,businessType:role}:{staffType:role}),
  registrationToken:jwt.sign({purpose:'PROVIDER_REGISTRATION',phone,email,staffType:vendor?'VENDOR':role},config.JWT_SECRET,{expiresIn:'10m'})};
}
async function register(role:string){
 const data=body(role);const response=await request(app).post('/api/v1/auth/register').send(data);
 if(response.status!==201)throw new Error(`Registration failed: ${JSON.stringify(response.body)}`);
 expect(response.status).toBe(201);return{...response.body.data,identity:data,role};
}
function payload(account:any){return{fields:{name:'Reviewed Provider',ownerName:'Reviewed Owner',email:account.identity.email,phone:account.identity.phone,
 address:'Reviewed work address',companyName:'Reviewed business',taxId:'GST-TEST-123',drugLicenseNumber:'LIC-TEST-123'},extra:{educationList:education,uploadedDocs:Object.fromEntries(docs.map(d=>[d.documentType,d.fileUrl]))}};}
const auth=(account:any)=>({Authorization:`Bearer ${account.token}`});
async function save(account:any,data:any=payload(account),version=0,step=2){return request(app).put('/api/v1/partner/registration-draft').set(auth(account)).send({payload:data,version,step});}
async function details(account:any){
 if(['LAB','PHARMACY'].includes(account.role))return;
 if(account.role==='DOCTOR'){
  expect((await request(app).put('/api/v1/partner/doctor/register').set(auth(account)).send({step:1,medicalCouncilRegNo:'MCI-123',clinicName:'Test Clinic',specialityId,dob:'1990-01-01',gender:'FEMALE',address:{label:'Work',text:'Reviewed work address'}})).status).toBe(200);
  expect((await request(app).put('/api/v1/partner/doctor/register').set(auth(account)).send({step:2,educations:education})).status).toBe(200);
 }else{
  expect((await request(app).patch(`/api/v1/partner/${account.role.toLowerCase()}/profile`).set(auth(account)).send({name:'Reviewed Provider',address:'Reviewed work address',gender:'FEMALE',dob:'1990-01-01',nursingCouncilRegNo:'NURSE-123',physioCouncilRegNo:'PHYSIO-123',educations:education})).status).toBe(200);
 }
}
function submit(account:any,version:number){
 if(['LAB','PHARMACY'].includes(account.role))return request(app).post('/api/v1/vendors').set(auth(account)).send({companyName:'Reviewed business',address:'Reviewed work address',taxId:'GST-TEST-123',businessType:account.role,registrationDraftVersion:version});
 if(account.role==='DOCTOR')return request(app).put('/api/v1/partner/doctor/register?submit=true').set(auth(account)).send({step:3,documents:docs,registrationDraftVersion:version});
 return request(app).patch(`/api/v1/partner/${account.role.toLowerCase()}/profile`).set(auth(account)).send({documents:docs,registrationDraftVersion:version});
}
beforeAll(async()=>{
 const url=new URL(process.env.DATABASE_URL!);
 if(process.env.REGISTRATION_E2E_ISOLATED!=='1'||!['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/docnity_registration_e2e')throw new Error('These tests require the isolated registration test database.');
 jest.spyOn(providerRequests,'flushProviderRequestAlerts').mockResolvedValue(undefined);
 specialityId=(await prisma.speciality.create({data:{id:crypto.randomUUID(),name:'Registration test specialty'}})).id;
});
afterAll(async()=>{await prisma.$disconnect();});
it.each(roles)('%s persists unfinished registration across sign-in and submits the reviewed details exactly once',async role=>{
 const account=await register(role);
 let state=(await request(app).get('/api/v1/partner/registration-draft').set(auth(account))).body.data;
 expect(state.role).toBe(role);expect(state.isSubmitted).toBe(false);expect(state.version).toBe(0);
 const original=payload(account);original.fields.name='Before editing';
 expect((await save(account,original)).status).toBe(200);
 const edited=payload(account);const saved=await save(account,edited,1);expect(saved.status).toBe(200);expect(saved.body.data.version).toBe(2);
 await prisma.$disconnect();
 const login=await request(app).post('/api/v1/auth/login').send({email:account.identity.email,password:account.identity.password});
 expect(login.status).toBe(200);account.token=login.body.data.token;
 state=(await request(app).get('/api/v1/partner/registration-draft').set(auth(account))).body.data;
 expect(state.payload).toEqual(edited);expect(state.step).toBe(2);expect(state.isSubmitted).toBe(false);
 await details(account);
 const response=await submit(account,2);expect([200,201]).toContain(response.status);
 state=(await request(app).get('/api/v1/partner/registration-draft').set(auth(account))).body.data;
 expect(state.isSubmitted).toBe(true);
 expect((await save(account,edited,2)).status).toBe(409);
 const again=await submit(account,2);expect([200,201]).toContain(again.status);
 if(['LAB','PHARMACY'].includes(role)){
  const profile=await prisma.vendorProfile.findUnique({where:{userId:account.user.id},include:{user:true}});
  expect(profile!.companyName).toBe('Reviewed business');expect(profile!.user.name).toBe('Reviewed Owner');
 }else{
  const profile=await prisma.staffProfile.findUnique({where:{userId:account.user.id},include:{user:true,documents:true}});
  expect(profile!.user.name).toBe('Reviewed Provider');expect(profile!.documents.length).toBe(docs.length);
  expect(await prisma.providerRequest.count({where:{staffProfileId:profile!.id,status:'PENDING'}})).toBe(1);
 }
});
it('lost account response recovers through authenticated sign-in without creating a second account',async()=>{
 const data=body('NURSE');await expect(request(app).post('/test/drop-account-response').send(data)).rejects.toThrow();
 const login=await request(app).post('/api/v1/auth/login').send({email:data.email,password:data.password});expect(login.status).toBe(200);
 const state=await request(app).get('/api/v1/partner/registration-draft').set('Authorization',`Bearer ${login.body.data.token}`);
 expect(state.body.data.isSubmitted).toBe(false);expect(await prisma.user.count({where:{email:data.email}})).toBe(1);
});
it('lost draft acknowledgement replays idempotently even with reordered JSON keys',async()=>{
 const a=await register('NURSE'),data=payload(a);
 await expect(request(app).put('/test/drop-draft-response').set(auth(a)).send({payload:data,step:2,version:0})).rejects.toThrow();
 const replay=await save(a,{extra:data.extra,fields:data.fields},0);expect(replay.status).toBe(200);expect(replay.body.data.version).toBe(1);
});
it('concurrent conflicting edits cannot overwrite the winning device draft',async()=>{
 const a=await register('NURSE');const one=payload(a),two=payload(a);two.fields.name='Other device';
 const results=await Promise.all([save(a,one),save(a,two)]);expect(results.map(r=>r.status).sort()).toEqual([200,409]);
});
it('another device cannot change details after review without forcing a new review',async()=>{
 const a=await register('NURSE');await save(a);await details(a);const changed=payload(a);changed.fields.name='Newer edit';await save(a,changed,1);
 const response=await submit(a,1);expect(response.status).toBe(409);
 expect(await prisma.providerRequest.count({where:{staffProfile:{userId:a.user.id}}})).toBe(0);
});
it('a lost final acknowledgement resumes as submitted and retry does not duplicate its request',async()=>{
 const a=await register('NURSE');await save(a);await details(a);
 await expect(request(app).post('/test/drop-submit-response').set(auth(a)).send({documents:docs,registrationDraftVersion:1})).rejects.toThrow();
 const state=await request(app).get('/api/v1/partner/registration-draft').set(auth(a));expect(state.body.data.isSubmitted).toBe(true);
 expect((await submit(a,1)).status).toBe(200);expect(await prisma.providerRequest.count({where:{staffProfile:{userId:a.user.id},status:'PENDING'}})).toBe(1);
});
it('invalid final documents roll back without losing the saved draft',async()=>{
 const a=await register('NURSE');await save(a);await details(a);
 const response=await request(app).patch('/api/v1/partner/nurse/profile').set(auth(a)).send({documents:[docs[0]],registrationDraftVersion:1});
 expect(response.status).toBe(400);expect(await prisma.staffDocument.count({where:{staffProfile:{userId:a.user.id}}})).toBe(0);
 expect((await request(app).get('/api/v1/partner/registration-draft').set(auth(a))).body.data.payload).toEqual(payload(a));
});
it('draft endpoints enforce authentication, ownership, payload size and secret exclusion',async()=>{
 expect((await request(app).get('/api/v1/partner/registration-draft')).status).toBe(401);
 const a=await register('NURSE'),b=await register('LAB');await save(a);await save(b);
 const own=await request(app).get(`/api/v1/partner/registration-draft?userId=${b.user.id}`).set(auth(a));expect(own.body.data.role).toBe('NURSE');
 expect((await save(a,{fields:{name:'Name'},extra:{nested:[{password:'never-store'}]}})).status).toBe(400);
 const large=Object.fromEntries(Array.from({length:30},(_,i)=>[`field${i}`,'a'.repeat(5000)]));
 expect((await save(a,{fields:large,extra:{}})).status).toBe(400);
 expect((await request(app).put('/api/v1/partner/registration-draft').set(auth(a)).send({payload:payload(a),version:1,step:0,userId:b.user.id})).status).toBe(400);
});

it.each(['SERVICE_BOOKING','NURSING_REQUEST'])('caretaker %s cannot contact patients until real acceptance, and cannot call after cancellation',async source=>{
 const account=await register('CARETAKER');await save(account);await details(account);expect((await submit(account,1)).status).toBe(200);
 const staff=await prisma.staffProfile.update({where:{userId:account.user.id},data:{verificationStatus:'APPROVED',isPublished:true}});
 const patientUser=await prisma.user.create({data:{name:'Contact policy patient',email:`contact-${++sequence}@example.test`,phone:`+9198${sequence.toString().padStart(8,'0')}`,role:'PATIENT',status:'ACTIVE',patientProfile:{create:{}}},include:{patientProfile:true}});
 const patientId=patientUser.patientProfile!.id;
 const catalogue=source==='NURSING_REQUEST'?await prisma.nursingService.create({data:{name:'Caretaker acceptance test',type:'Caretaker'}}):null;
 const booking=source==='SERVICE_BOOKING'
  ? await prisma.serviceBooking.create({data:{patientId,serviceType:'CARETAKER',scheduledAt:new Date(),startLocationLat:22,startLocationLng:88,amount:100,paymentMethod:'COD'}})
  : await prisma.nursingRequest.create({data:{patientId,nursingServiceId:catalogue!.id,scheduledAt:new Date(),patientDetails:'{}',address:'Test address',estimatedPrice:100,paymentMethod:'COD'}});
 // A pre-existing room must not bypass booking acceptance on REST or socket membership.
 const legacyRoom=await prisma.chatRoom.create({data:{patientId,staffProfileId:staff.id}});
 expect((await request(app).get(`/api/v1/chat/messages?bookingId=${booking.id}`).set(auth(account))).status).toBe(400);
 expect((await request(app).post(`/api/v1/chat/${legacyRoom.id}/messages`).set(auth(account)).send({message:'blocked'})).status).toBe(403);
 expect(await getRoomParticipants(legacyRoom.id)).toBeNull();
 await expect(resolveHomeCareCall(booking.id,account.user.id)).rejects.toThrow(/after accepting/);
 await PartnerNurseService.acceptRequest(staff.id,booking.id);
 expect((await request(app).get(`/api/v1/chat/messages?bookingId=${booking.id}`).set(auth(account))).status).toBe(200);
 expect((await request(app).post(`/api/v1/chat/${legacyRoom.id}/messages`).set(auth(account)).send({message:'Accepted care message'})).status).toBe(201);
 expect(await getRoomParticipants(legacyRoom.id)).toMatchObject({staffUserId:account.user.id,patientUserId:patientUser.id});
 await expect(resolveHomeCareCall(booking.id,account.user.id)).resolves.toMatchObject({patientUserId:patientUser.id,staffUserId:account.user.id});
 await expect(resolveHomeCareCall(booking.id,patientUser.id)).resolves.toMatchObject({staffUserId:account.user.id});
 await expect(resolveHomeCareCall(booking.id,'other-provider')).rejects.toThrow(/after accepting/);
 if(source==='SERVICE_BOOKING')await prisma.serviceBooking.update({where:{id:booking.id},data:{status:'CANCELLED'}});
 else await prisma.nursingRequest.update({where:{id:booking.id},data:{status:'CANCELLED'}});
 expect(await getRoomParticipants(legacyRoom.id)).toBeNull();
 expect((await request(app).post(`/api/v1/chat/${legacyRoom.id}/messages`).set(auth(account)).send({message:'blocked after cancellation'})).status).toBe(403);
 await expect(resolveHomeCareCall(booking.id,account.user.id)).rejects.toThrow(/after accepting/);
});

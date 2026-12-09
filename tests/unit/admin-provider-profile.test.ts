import 'express-async-errors';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
const mockData={users:new Map<string,any>(),staff:new Map<string,any>(),doctors:new Map<string,any>(),vendors:new Map<string,any>(),drafts:new Map<string,any>(),docs:[] as any[],education:[] as any[]};
let mockSeq=0;
const mockId=()=>`row-${++mockSeq}`;
const mockTime=()=>new Date();
const mockHydrate=(id:string)=>{
 const user=mockData.users.get(id);if(!user)return null;
 const staff=mockData.staff.get(id),doctor=staff?mockData.doctors.get(staff.id):null;
 return {...user,staffProfile:staff?{...staff,documents:mockData.docs.filter(d=>d.staffProfileId===staff.id),educations:mockData.education.filter(e=>e.staffProfileId===staff.id),doctorProfile:doctor??null}:null,vendorProfile:mockData.vendors.get(id)??null,registrationDraft:mockData.drafts.get(id)??null};
};
const mockDb:any={
 $queryRaw:jest.fn(),
 user:{findUnique:jest.fn(async({where}:any)=>mockHydrate(where.id)),findFirst:jest.fn(async({where}:any)=>{for(const [id,u] of mockData.users){if(id===where.id?.not)continue;if(where.OR?.some((p:any)=>p.phone?.in?.includes(u.phone)||p.email&&u.email?.toLowerCase()===p.email.equals.toLowerCase()))return {id};}return null;}),create:jest.fn(async({data}:any)=>{const u={...data,createdAt:mockTime(),updatedAt:mockTime()};mockData.users.set(u.id,u);return u;}),update:jest.fn(async({where,data}:any)=>{const u={...mockData.users.get(where.id),...data,updatedAt:mockTime()};mockData.users.set(u.id,u);return u;})},
 staffProfile:{upsert:jest.fn(async({where,create,update}:any)=>{const old=mockData.staff.get(where.userId);const next={...old,...(old?update:create),id:old?.id??mockId(),updatedAt:mockTime()};if(next.bankDetails===Prisma.JsonNull)next.bankDetails=null;mockData.staff.set(where.userId,next);return next;}),findUnique:jest.fn(async({where}:any)=>{for(const [uid,s]of mockData.staff){if(s.id===where.id||uid===where.userId)return {...mockHydrate(uid).staffProfile,user:mockData.users.get(uid)};}return null;})},
 doctorProfile:{upsert:jest.fn(async({where,create,update}:any)=>{const old=mockData.doctors.get(where.staffProfileId);const data=old?update:create;const next={...old,...data,id:old?.id??mockId(),symptoms:(data.symptoms.set??data.symptoms.connect??[])};mockData.doctors.set(where.staffProfileId,next);return next;})},
 vendorProfile:{upsert:jest.fn(async({where,create,update}:any)=>{const old=mockData.vendors.get(where.userId);const next={...old,...(old?update:create),id:old?.id??mockId(),updatedAt:mockTime()};if(next.bankDetails===Prisma.JsonNull)next.bankDetails=null;mockData.vendors.set(where.userId,next);return next;})},
 providerRegistrationDraft:{upsert:jest.fn(async({where,create,update}:any)=>{const old=mockData.drafts.get(where.userId);const next={...(old??create),...(old?update:{}),version:old?old.version+1:1};mockData.drafts.set(where.userId,next);return next;})},
 staffDocument:{deleteMany:jest.fn(async({where}:any)=>{mockData.docs=mockData.docs.filter(d=>d.staffProfileId!==where.staffProfileId);}),createMany:jest.fn(async({data}:any)=>{mockData.docs.push(...data.map((d:any)=>({...d,id:mockId()})));})},
 staffEducation:{deleteMany:jest.fn(async({where}:any)=>{mockData.education=mockData.education.filter(d=>d.staffProfileId!==where.staffProfileId);}),createMany:jest.fn(async({data}:any)=>{mockData.education.push(...data.map((d:any)=>({...d,id:mockId()})));})},
 speciality:{findUnique:jest.fn(async({where}:any)=>where.id==='11111111-1111-4111-8111-111111111111'?{id:where.id}:null)},symptom:{count:jest.fn(async({where}:any)=>where.id.in.length)},providerStatusEvent:{create:jest.fn()},providerRequest:{updateMany:jest.fn()},
};
mockDb.$transaction=jest.fn(async(fn:any)=>{const snapshot=structuredClone(mockData);try{return await fn(mockDb);}catch(e){Object.assign(mockData,snapshot);throw e;}});
jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:mockDb}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,logAudit:jest.fn(),default:{info:jest.fn(),warn:jest.fn(),error:jest.fn()}}));
jest.mock('../../src/utils/firebase',()=>({isFirebaseConfigured:()=>false}));
jest.mock('../../src/utils/redis',()=>({__esModule:true,default:{on:jest.fn()},isRedisReady:()=>false}));
jest.mock('../../src/utils/razorpay',()=>({razorpay:null}));
jest.mock('../../src/modules/crm/lead-capture.service',()=>new Proxy({},{get:()=>jest.fn()}));
jest.mock('../../src/modules/admin-notifications/admin-notifications.hooks',()=>new Proxy({},{get:()=>jest.fn()}));
jest.mock('../../src/modules/providers/provider-requests.service',()=>({recordProviderRequest:jest.fn(),reviewLatestProviderRequest:jest.fn(),REQUEST_ROLES:['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER']}));
jest.mock('../../src/modules/providers/provider-approval-notify',()=>({notifyProviderApproved:jest.fn()}));
import config from '../../src/config';
import adminRoutes from '../../src/modules/admin/admin.routes';
import {adminProviderBody,adminProviderRoles,editableAdminProvider,getAdminProviderProfile,saveAdminProviderProfile} from '../../src/modules/providers/provider-profile-admin.service';
import {logAudit} from '../../src/utils/logger';
const adminId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const app=express();app.use(express.json());app.use('/admin',adminRoutes);app.use((e:any,_req:any,res:any,_next:any)=>res.status(e.statusCode??400).json({message:e.message}));
const auth=(role='ADMIN')=>({Authorization:`Bearer ${jwt.sign({userId:role==='ADMIN'?adminId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',role},config.JWT_SECRET)}`});
function body(type='NURSE'):any{return {creationKey:randomUUID(),type,name:'Full Provider',phone:'9876543210',email:'provider@example.test',password:'test-password-123',verificationStatus:'PENDING',addressText:'Care Road',gender:'FEMALE',dob:'1990-01-01',experienceYears:5,educations:[{degreeName:'Degree',universityName:'College',yearOfCompletion:'2020',type:'Degree'}],nursingCouncilRegNo:'NURSE-123',physioCouncilRegNo:'PHYSIO-123',specialityId:type==='DOCTOR'?'11111111-1111-4111-8111-111111111111':null,medicalCouncilRegNo:'MCI-123',clinicName:'Care Clinic',companyName:'Care Business',taxId:'GST123',profilePicUrl:'https://uploads.test/camera.jpg',documents:['IDENTITY_PROOF','DEGREE_VERIFICATION','NURSING_COUNCIL_REGISTRATION','PHYSIO_COUNCIL_REGISTRATION','MEDICAL_COUNCIL_REGISTRATION','CLINIC_LICENSE','TRAINING_CERTIFICATE','ADDRESS_PROOF'].map(documentType=>({documentType,fileUrl:`https://uploads.test/${documentType}.pdf`}))};}
beforeEach(()=>{jest.clearAllMocks();for(const key of ['users','staff','doctors','vendors','drafts'] as const)mockData[key].clear();mockData.docs=[];mockData.education=[];mockData.users.set(adminId,{id:adminId,role:'ADMIN',status:'ACTIVE'});mockData.users.set('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',{id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',role:'STAFF',status:'ACTIVE'});});
it.each(adminProviderRoles)('%s saves and reopens the full role-specific registration',async type=>{
 const input=body(type);const result=await saveAdminProviderProfile(adminId,null,input);const saved=await getAdminProviderProfile(result.userId);
 expect(saved.name).toBe('Full Provider');expect(saved.phone).toBe('+919876543210');expect(saved.type).toBe(type);expect(saved).not.toHaveProperty('password');expect(saved).not.toHaveProperty('passwordHash');expect(saved).not.toHaveProperty('adminCreation');
 expect((saved as any).documents.length).toBeGreaterThan(0);
 const {userId,...update}=saved;await saveAdminProviderProfile(adminId,userId,{...update,name:'Edited Provider',adminNote:'Correcting registration'});
 expect((await getAdminProviderProfile(userId)).name).toBe('Edited Provider');
});
it('replays a lost creation response without another account',async()=>{const input=body();const one=await saveAdminProviderProfile(adminId,null,input),two=await saveAdminProviderProfile(adminId,null,input);expect(two.userId).toBe(one.userId);expect(two.replayed).toBe(true);expect(mockDb.user.create).toHaveBeenCalledTimes(1);});
it('rolls back account, profile and documents if the doctor write fails',async()=>{mockDb.doctorProfile.upsert.mockRejectedValueOnce(Error('doctor database failure'));const input=body('DOCTOR');await expect(saveAdminProviderProfile(adminId,null,input)).rejects.toThrow(/database failure/);expect(mockData.users.has(input.creationKey)).toBe(false);expect(mockData.staff.size).toBe(0);expect(mockData.docs).toHaveLength(0);});
it('rejects duplicate canonical identities, stale edits and role conversion',async()=>{
 const original=body();await saveAdminProviderProfile(adminId,null,original);await expect(saveAdminProviderProfile(adminId,null,{...body(),phone:'+919876543210'})).rejects.toThrow(/already belongs/);
 const saved=await getAdminProviderProfile(original.creationKey);const {userId,...data}=saved;
 await saveAdminProviderProfile(adminId,userId,{...data,adminNote:'First update',bio:'New data'});
 await expect(saveAdminProviderProfile(adminId,userId,{...data,adminNote:'Stale update'})).rejects.toThrow(/changed since/);
 await expect(saveAdminProviderProfile(adminId,userId,{...data,type:'CARETAKER',adminNote:'Change role'})).rejects.toThrow(/role cannot be changed/);
});
it('does not treat live GPS/online updates as conflicting registration edits',async()=>{
 const original=body();await saveAdminProviderProfile(adminId,null,original);const saved=await getAdminProviderProfile(original.creationKey);const s=mockData.staff.get(original.creationKey);s.latitude=22;s.isOnline=true;s.updatedAt=new Date(Date.now()+1000);
 const {userId,...data}=saved;await expect(saveAdminProviderProfile(adminId,userId,{...data,adminNote:'Correct profile'})).resolves.toMatchObject({userId});
});
it('requires full registration before approval and does not create partial accounts',async()=>{const input={...body('DOCTOR'),verificationStatus:'APPROVED',documents:[],educations:[]};await expect(saveAdminProviderProfile(adminId,null,input)).rejects.toThrow(/before approving/);expect(mockData.users.has(input.creationKey)).toBe(false);});
it('allows a complete caretaker to be approved and excludes passwords/bank numbers from audit logs',async()=>{const input={...body('CARETAKER'),verificationStatus:'APPROVED'};await saveAdminProviderProfile(adminId,null,input);expect(mockData.staff.get(input.creationKey).verificationStatus).toBe('APPROVED');expect(JSON.stringify((logAudit as jest.Mock).mock.calls)).not.toContain(input.password);});
it.each([{phone:'123'},{dob:'2020-02-31'},{serviceRadiusKm:-1},{experienceYears:100},{bankDetails:{accountNumber:'bad'}},{walletBalance:999},{documents:[{documentType:'IDENTITY_PROOF',fileUrl:'javascript:alert(1)'}]}])('rejects invalid or non-registration fields %j',change=>{expect(()=>adminProviderBody.parse({...body(),...change})).toThrow();});
it('HTTP routes reject anonymous and non-admin callers',async()=>{expect((await request(app).post('/admin/provider-profiles').send(body())).status).toBe(401);expect((await request(app).post('/admin/provider-profiles').set(auth('STAFF')).send(body())).status).toBe(403);expect(mockDb.user.create).not.toHaveBeenCalled();});
it('HTTP admin creation and update round-trip uses the same full editor contract',async()=>{const input=body('DOCTOR');const created=await request(app).post('/admin/provider-profiles').set(auth()).send(input);expect(created.status).toBe(201);const loaded=await request(app).get(`/admin/provider-profiles/${created.body.data.userId}`).set(auth());expect(loaded.status).toBe(200);const {userId,...data}=loaded.body.data;const updated=await request(app).put(`/admin/provider-profiles/${userId}`).set(auth()).send({...data,adminNote:'Correct clinic',clinicName:'Updated clinic'});expect(updated.status).toBe(200);expect((await getAdminProviderProfile(userId)).clinicName).toBe('Updated clinic');});

it('preserves a business rejection reason for administrative review',async()=>{const input={...body('LAB'),verificationStatus:'REJECTED',rejectionReason:'Replace the expired certificate'};const result=await saveAdminProviderProfile(adminId,null,input);expect((await getAdminProviderProfile(result.userId)).rejectionReason).toBe(input.rejectionReason);});

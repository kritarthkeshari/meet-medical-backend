import { createHash, createHmac } from 'crypto';
import config from '../../config';
import bcrypt from 'bcryptjs';
import { Prisma, StaffType } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../utils/prisma';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { logAudit } from '../../utils/logger';
import { missingProviderProfileFields } from './provider-profile-policy';
import { notifyProviderApproved } from './provider-approval-notify';
import { recordProviderRequest } from './provider-requests.service';

export const adminProviderRoles = ['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER','LAB_TECHNICIAN','AMBULANCE_DRIVER','DELIVERY_PARTNER','PHARMACY_VENDOR','LAB','PHARMACY'] as const;
const text = z.string().trim().max(2000);
const url = z.string().url().max(4000).refine(v=>['https:','http:'].includes(new URL(v).protocol),'Use an HTTP or HTTPS URL.').nullable().default(null);
const money=z.number().int().min(0).max(1_000_000).nullable().default(null);
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>{const d=new Date(`${v}T00:00:00Z`);return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===v&&d<=new Date()&&d.getUTCFullYear()>=1900;},'Enter a valid past date of birth.').nullable().default(null);
export const adminProviderBody = z.object({
  type:z.enum(adminProviderRoles), name:text.min(2).max(120), phone:z.string().trim().transform(v=>v.replace(/[\s()-]/g,'')).refine(v=>/^(?:\+91|91)?[6-9]\d{9}$/.test(v),'Enter a valid Indian mobile number.').transform(v=>`+91${v.slice(-10)}`),
  email:z.string().trim().email().max(254).transform(v=>v.toLowerCase()).nullable().default(null),
  password:z.string().min(8).max(128).optional(), gender:z.enum(['MALE','FEMALE','OTHER']).nullable().default(null),dob:date,
  addressText:text.default(''),addressLabel:text.max(80).default('Work'),bio:text.default(''),profilePicUrl:url,
  experienceYears:z.number().int().min(0).max(80).nullable().default(null),nursingCouncilRegNo:text.max(120).default(''),physioCouncilRegNo:text.max(120).default(''),
  educations:z.array(z.object({degreeName:text.min(1).max(200),universityName:text.min(1).max(300),yearOfCompletion:z.string().regex(/^(19|20)\d{2}$/),type:text.min(1).max(80)}).strict()).max(30).default([]),
  documents:z.array(z.object({documentType:z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),fileUrl:z.string().url().max(4000).refine(v=>/^https?:/.test(v))}).strict()).max(40).default([]),
  bankDetails:z.object({accountHolderName:text.min(1).max(120),bankName:text.min(1).max(120),accountNumber:z.string().regex(/^\d{6,24}$/),ifscCode:z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/),upiId:text.max(120).optional()}).strict().nullable().default(null),
  verificationStatus:z.enum(['PENDING','APPROVED','REJECTED']).default('PENDING'),rejectionReason:text.default(''),isPublished:z.boolean().default(true),
  serviceRadiusKm:z.number().min(1).max(200).default(15),radiusLockedByAdmin:z.boolean().default(true),
  specialityId:z.string().uuid().nullable().default(null),symptomIds:z.array(z.string().uuid()).max(100).default([]),medicalCouncilRegNo:text.max(120).default(''),clinicName:text.max(200).default(''),
  languages:z.array(z.string().trim().min(1).max(80)).max(30).default([]),consultationHome:z.boolean().default(true),consultationVideo:z.boolean().default(true),
  workingHoursStart:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('09:00'),workingHoursEnd:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('17:00'),slotDurationMinutes:z.number().int().min(5).max(240).default(30),
  homeConsultationFee:money,videoConsultationFee:money,homePlatformCommission:money,videoPlatformCommission:money,
  companyName:text.max(200).default(''),taxId:text.max(120).default(''),drugLicenseNumber:text.max(120).default(''),statePharmacyCouncil:text.max(120).default(''),pincode:z.string().regex(/^\d{6}$/).or(z.literal('')).default(''),nabl:text.max(120).default(''),employeeCount:z.number().int().min(0).max(100000).nullable().default(null),
  staffEducationList:z.array(z.object({role:text.min(1).max(100),qualificationTitle:text.min(1).max(200),institution:text.min(1).max(300),completionYear:z.string().regex(/^(19|20)\d{2}$/),qualificationType:text.max(100)}).strict()).max(100).default([]),
  adminNote:z.string().trim().max(1000).default(''),revision:z.string().optional(),creationKey:z.string().uuid().optional(),
}).strict().superRefine((d,ctx)=>{
  if(new Set(d.documents.map(v=>v.documentType)).size!==d.documents.length)ctx.addIssue({code:'custom',path:['documents'],message:'Each document type must be unique.'});
  if(d.type==='DOCTOR'&&d.workingHoursEnd<=d.workingHoursStart)ctx.addIssue({code:'custom',path:['workingHoursEnd'],message:'End time must be after start time.'});
  if(d.verificationStatus==='REJECTED'&&!d.rejectionReason.trim())ctx.addIssue({code:'custom',path:['rejectionReason'],message:'Give a rejection reason.'});
});
const vendorRole=(role:string)=>['LAB','PHARMACY'].includes(role);
const json=(raw:unknown):Record<string,any>=>{try {return typeof raw==='string'?JSON.parse(raw):raw&&typeof raw==='object'?raw:{};}catch{return {};}};
const include={staffProfile:{include:{doctorProfile:{include:{symptoms:true}},documents:true,educations:true}},vendorProfile:true,registrationDraft:true};
function roleOf(u:any){return u.staffProfile?.staffType??u.vendorProfile?.businessType;}
function revision(u:any){
 const staff=u.staffProfile?{...u.staffProfile}:null;
 if(staff){for(const key of ['isOnline','latitude','longitude','lastLocationAt','walletBalance','updatedAt','createdAt'])delete staff[key];
 staff.documents=[...staff.documents].sort((a:any,b:any)=>a.id.localeCompare(b.id));staff.educations=[...staff.educations].sort((a:any,b:any)=>a.id.localeCompare(b.id));
 if(staff.doctorProfile)staff.doctorProfile={...staff.doctorProfile,symptoms:[...staff.doctorProfile.symptoms].sort((a:any,b:any)=>a.id.localeCompare(b.id))};}
 const vendor=u.vendorProfile?{...u.vendorProfile}:null;if(vendor){delete vendor.walletBalance;delete vendor.updatedAt;delete vendor.createdAt;}
 return createHash('sha256').update(JSON.stringify({name:u.name,phone:u.phone,email:u.email,passwordHash:u.passwordHash,status:u.status,staff,vendor,draftVersion:u.registrationDraft?.version})).digest('hex');
}
export function editableAdminProvider(u:any):{userId:string}&Record<string,any>{
  const s=u.staffProfile,v=u.vendorProfile,d=s?.doctorProfile;
  const draft=s?json(s.registrationData):json(u.registrationDraft?.payload).fields??{};
  const extras=json(u.registrationDraft?.payload).extra??{};
  const bank=json(s?.bankDetails??v?.bankDetails);
  const cleanBank=(s?.bankDetails??v?.bankDetails)?{accountHolderName:String(bank.accountHolderName??bank.accountName??bank.accountHolder??''),accountNumber:String(bank.accountNumber??bank.accountNo??''),bankName:String(bank.bankName??''),ifscCode:String(bank.ifscCode??bank.ifsc??'').toUpperCase(),upiId:String(bank.upiId??'')}:null;
  const data:any={...draft,type:roleOf(u),name:u.name,phone:u.phone,email:u.email,password:undefined,revision:revision(u),adminNote:'',
    gender:s?.gender??null,dob:s?.dob?.toISOString().slice(0,10)??null,addressText:s?.addressText??v?.address??'',addressLabel:s?.addressLabel??'Work',bio:s?.bio??'',profilePicUrl:s?.profilePicUrl??draft.profilePicUrl??null,
    experienceYears:d?.experienceYears??draft.experienceYears??null,nursingCouncilRegNo:draft.nursingCouncilRegNo??'',physioCouncilRegNo:draft.physioCouncilRegNo??'',
    educations:(s?.educations??[]).map(({degreeName,universityName,yearOfCompletion,type}:any)=>({degreeName,universityName,yearOfCompletion,type})),
    documents:s?s.documents.map(({documentType,fileUrl}:any)=>({documentType,fileUrl})):Object.entries(extras.uploadedDocs??{}).map(([documentType,fileUrl])=>({documentType,fileUrl})),
    bankDetails:cleanBank,verificationStatus:s?.verificationStatus??v?.approvalStatus,rejectionReason:s?.rejectionReason??draft.rejectionReason??'',isPublished:s?.isPublished??true,serviceRadiusKm:s?.serviceRadiusKm??15,radiusLockedByAdmin:s?.radiusLockedByAdmin??true,
    specialityId:d?.specialityId??null,symptomIds:d?.symptoms.map((x:any)=>x.id)??[],medicalCouncilRegNo:d?.medicalCouncilRegNo??'',clinicName:d?.clinicName??'',languages:d?.languages??[],consultationHome:d?.consultationHome??true,consultationVideo:d?.consultationVideo??true,workingHoursStart:d?.workingHoursStart??'09:00',workingHoursEnd:d?.workingHoursEnd??'17:00',slotDurationMinutes:d?.slotDurationMinutes??30,
    homeConsultationFee:d?.homeConsultationFee??null,videoConsultationFee:d?.videoConsultationFee??null,homePlatformCommission:d?.homePlatformCommission??null,videoPlatformCommission:d?.videoPlatformCommission??null,
    companyName:v?.companyName??'',taxId:v?.taxId??'',drugLicenseNumber:draft.drugLicenseNumber??'',statePharmacyCouncil:draft.statePharmacyCouncil??'',pincode:draft.pincode??'',nabl:draft.nabl??'',employeeCount:draft.employeeCount==null?null:Number(draft.employeeCount),staffEducationList:extras.staffEducationList??[]};
  // Return only editable registration fields, never internal draft metadata or credentials.
  return {userId:u.id,...Object.fromEntries(Object.keys(adminProviderBody.innerType().shape).filter(k=>data[k]!==undefined).map(k=>[k,data[k]]))};
}
export async function getAdminProviderProfile(userId:string){
  const user=await prisma.user.findUnique({where:{id:userId},include});
  if(!user||!['STAFF','VENDOR'].includes(user.role)||!adminProviderRoles.includes(roleOf(user)))throw new NotFoundError('Provider not found.');
  return editableAdminProvider(user);
}
export async function saveAdminProviderProfile(adminId:string,userId:string|null,input:unknown){
 const data=adminProviderBody.parse(input);
 if(!userId&&(!data.creationKey||!data.password))throw new BadRequestError('A creation key and a password of at least 8 characters are required.');
 if(userId&&(!data.revision||data.adminNote.length<3))throw new BadRequestError('Reload this profile and give a reason for your changes.');
 const fingerprint=createHmac('sha256',config.JWT_SECRET).update(JSON.stringify(data)).digest('hex');
 const hash=data.password?await bcrypt.hash(data.password,10):undefined;
 const targetId=userId??data.creationKey!;
 let prior='PENDING';
 try {
 const result=await prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`admin-provider:${targetId}`}))::text`;
  await tx.$queryRaw`SELECT id FROM users WHERE id=${targetId} FOR UPDATE`;
  const current=await tx.user.findUnique({where:{id:targetId},include});
  if(!userId&&current){
   const marker=current.staffProfile?json(current.staffProfile.registrationData).adminCreation:json(current.registrationDraft?.payload).extra?.adminCreation;
   if(marker?.adminId===adminId&&marker?.fingerprint===fingerprint)return {userId:targetId,profileId:current.staffProfile?.id??current.vendorProfile!.id,created:true,replayed:true};
   throw new ConflictError('This creation request was already used. Open the existing provider before creating another.');
  }
  if(userId&&(!current||!['STAFF','VENDOR'].includes(current.role)))throw new NotFoundError('Provider not found.');
  if(current&&roleOf(current)!==data.type)throw new BadRequestError('An existing provider role cannot be changed.');
  if(current&&revision(current)!==data.revision)throw new ConflictError('This profile changed since you opened it. Reload before saving.');
  const phoneVariants=[data.phone,data.phone.slice(1),data.phone.slice(-10)];
  const duplicate=await tx.user.findFirst({where:{id:{not:targetId},OR:[{phone:{in:phoneVariants}},...(data.email?[{email:{equals:data.email,mode:'insensitive' as const}}]:[])]},select:{id:true}});
  if(duplicate)throw new ConflictError('This mobile number or email already belongs to another account.');
  if(data.type==='DOCTOR'){
   if(data.specialityId&&!await tx.speciality.findUnique({where:{id:data.specialityId},select:{id:true}}))throw new BadRequestError('Choose an existing specialty.');
   if(data.symptomIds.length&&await tx.symptom.count({where:{id:{in:[...new Set(data.symptomIds)]}}})!==new Set(data.symptomIds).size)throw new BadRequestError('Choose existing symptoms.');
  }
  const docs=[...data.documents];
  if(data.profilePicUrl){const i=docs.findIndex(d=>d.documentType==='PROFILE_PHOTO');if(i<0)docs.push({documentType:'PROFILE_PHOTO',fileUrl:data.profilePicUrl});else docs[i].fileUrl=data.profilePicUrl;}
  const registration={...json(current?.staffProfile?.registrationData),experienceYears:data.experienceYears,nursingCouncilRegNo:data.nursingCouncilRegNo,physioCouncilRegNo:data.physioCouncilRegNo,
    registrationSubmitted:true,adminProfileChanges:[...(json(current?.staffProfile?.registrationData).adminProfileChanges??[]).slice(-19),{adminId,note:data.adminNote,at:new Date().toISOString()}],
    ...(!current?{adminCreation:{adminId,fingerprint}}:{})};
  if(data.verificationStatus==='APPROVED'){
   const missing=vendorRole(data.type)?[['owner name',data.name],['business name',data.companyName],['address',data.addressText],['GST / Tax ID',data.taxId]].filter(([,v])=>!v).map(([k])=>k):missingProviderProfileFields({staffType:data.type,verificationStatus:'APPROVED',addressText:data.addressText,gender:data.gender,dob:data.dob?new Date(data.dob):null,registrationData:JSON.stringify(registration),user:{name:data.name,phone:data.phone},documents:docs,educations:data.educations,doctorProfile:data.type==='DOCTOR'?{specialityId:data.specialityId,medicalCouncilRegNo:data.medicalCouncilRegNo,clinicName:data.clinicName}:null});
   if(missing.length)throw new BadRequestError(`Complete the registration before approving: ${missing.join(', ')}.`);
  }
  if(!current)await tx.user.create({data:{id:targetId,name:data.name,phone:data.phone,email:data.email,passwordHash:hash,role:vendorRole(data.type)?'VENDOR':'STAFF',status:'ACTIVE'}});
  else await tx.user.update({where:{id:targetId},data:{name:data.name,phone:data.phone,email:data.email,...(hash?{passwordHash:hash}:{})}});
  let profileId=targetId;
  if(vendorRole(data.type)){
   prior=current?.vendorProfile?.approvalStatus??'PENDING';
   const vendor=await tx.vendorProfile.upsert({where:{userId:targetId},create:{userId:targetId,companyName:data.companyName,businessType:data.type,address:data.addressText,taxId:data.taxId,approvalStatus:data.verificationStatus,bankDetails:data.bankDetails??Prisma.JsonNull},update:{companyName:data.companyName,address:data.addressText,taxId:data.taxId,approvalStatus:data.verificationStatus,bankDetails:data.bankDetails??Prisma.JsonNull}});
   profileId=vendor.id;
   const oldExtra=json(current?.registrationDraft?.payload).extra??{};
   const payload={fields:{ownerName:data.name,email:data.email??'',phone:data.phone,companyName:data.companyName,address:data.addressText,taxId:data.taxId,drugLicenseNumber:data.drugLicenseNumber,statePharmacyCouncil:data.statePharmacyCouncil,pincode:data.pincode,nabl:data.nabl,employeeCount:data.employeeCount==null?'':String(data.employeeCount),profilePicUrl:data.profilePicUrl??'',rejectionReason:data.verificationStatus==='REJECTED'?data.rejectionReason:''},extra:{...oldExtra,uploadedDocs:Object.fromEntries(docs.map(d=>[d.documentType,d.fileUrl])),staffEducationList:data.staffEducationList,adminChanges:[...(oldExtra.adminChanges??[]).slice(-19),{adminId,note:data.adminNote,at:new Date().toISOString()}],...(!current?{adminCreation:{adminId,fingerprint}}:{})}};
   await tx.providerRegistrationDraft.upsert({where:{userId:targetId},create:{userId:targetId,role:data.type,step:2,payload},update:{payload,version:{increment:1}}});
  }else{
   prior=current?.staffProfile?.verificationStatus??'PENDING';
   const fields={staffType:data.type as StaffType,gender:data.gender,dob:data.dob?new Date(data.dob):null,bio:data.bio,profilePicUrl:data.profilePicUrl,addressText:data.addressText,addressLabel:data.addressLabel,registrationData:JSON.stringify(registration),verificationStatus:data.verificationStatus,rejectionReason:data.verificationStatus==='REJECTED'?data.rejectionReason:null,rejectionDate:data.verificationStatus==='REJECTED'?new Date():null,allowResubmit:data.verificationStatus==='REJECTED',isPublished:data.isPublished,serviceRadiusKm:data.serviceRadiusKm,radiusLockedByAdmin:data.radiusLockedByAdmin,bankDetails:data.bankDetails??Prisma.JsonNull};
   const staff=await tx.staffProfile.upsert({where:{userId:targetId},create:{...fields,userId:targetId,isOnline:false},update:fields});
   profileId=staff.id;
   await tx.staffEducation.deleteMany({where:{staffProfileId:staff.id}});if(data.educations.length)await tx.staffEducation.createMany({data:data.educations.map(d=>({...d,staffProfileId:staff.id}))});
   await tx.staffDocument.deleteMany({where:{staffProfileId:staff.id}});if(docs.length)await tx.staffDocument.createMany({data:docs.map(d=>({...d,staffProfileId:staff.id}))});
   if(data.type==='DOCTOR'){
    const doctor={specialityId:data.specialityId,experienceYears:data.experienceYears,medicalCouncilRegNo:data.medicalCouncilRegNo,clinicName:data.clinicName,languages:data.languages,qualifications:data.educations.map(e=>e.degreeName),consultationHome:data.consultationHome,consultationVideo:data.consultationVideo,workingHoursStart:data.workingHoursStart,workingHoursEnd:data.workingHoursEnd,slotDurationMinutes:data.slotDurationMinutes,homeConsultationFee:data.homeConsultationFee,videoConsultationFee:data.videoConsultationFee,homePlatformCommission:data.homePlatformCommission,videoPlatformCommission:data.videoPlatformCommission,symptoms:{set:data.symptomIds.map(id=>({id}))}};
    await tx.doctorProfile.upsert({where:{staffProfileId:staff.id},create:{...doctor,staffProfileId:staff.id,symptoms:{connect:data.symptomIds.map(id=>({id}))}},update:doctor});
   }
   if(current&&current.staffProfile?.isPublished!==data.isPublished)await tx.providerStatusEvent.create({data:{staffProfileId:staff.id,action:data.isPublished?'PUBLISHED':'UNPUBLISHED',reason:data.adminNote,adminUserId:adminId}});
   await tx.providerRequest.updateMany({where:{staffProfileId:staff.id,status:'PENDING'},data:{status:'SUPERSEDED'}});
   if(data.verificationStatus==='PENDING'&&['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER'].includes(data.type)){
    const candidate=await tx.staffProfile.findUnique({where:{id:staff.id},include:{user:true,educations:true,documents:true,doctorProfile:true}});
    if(candidate&&!missingProviderProfileFields(candidate).length)await recordProviderRequest(tx,staff.id,current?'PROFILE_COMPLETION':'REGISTRATION');
   }
  }
  return {userId:targetId,profileId,created:!current,replayed:false};
 },{timeout:30000});
 if(!result.replayed){logAudit(result.created?'ADMIN_PROVIDER_CREATED':'ADMIN_PROVIDER_UPDATED',adminId,JSON.stringify({providerId:result.userId,type:data.type,passwordChanged:!!data.password}));await notifyProviderApproved({userId:targetId,profileId:result.profileId,role:data.type},prior,data.verificationStatus);}
 return result;
 }catch(error){if((error as any).code==='P2002')throw new ConflictError('This mobile number or email is already registered.');throw error;}
}

import { randomUUID } from 'crypto';
import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { spawn, execFileSync } from 'child_process';
import path from 'path';
import assert from 'assert';

jest.mock('../../src/config', () => ({ __esModule: true, default: { NODE_ENV: 'test', JWT_SECRET: 'provider-request-test-secret', JWT_EXPIRES_IN: '1h', DATABASE_URL: process.env.DATABASE_URL } }));
jest.mock('../../src/utils/redis', () => ({ __esModule: true, default: { on: jest.fn(), get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock('../../src/utils/push-notification', () => ({ PushNotificationService: {} }));
jest.mock('../../src/utils/firebase', () => ({ verifyFirebaseToken: jest.fn() }));
jest.mock('../../src/modules/auth/phone-otp.service', () => ({ PhoneOtpService: { registrationIdentity: jest.fn(async (phone, email) => ({ phone, email })) } }));
jest.mock('../../src/modules/notifications/notifications.service', () => ({ NotificationsService: { sendCustomNotification: jest.fn(async () => {}) } }));
jest.mock('../../src/modules/admin-notifications/admin-push.service', () => ({ pushAdminNotification: jest.fn(async () => {}) }));
jest.mock('../../src/config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }, logAudit: jest.fn() }));

import prisma from '../../src/utils/prisma';
import { accountDeletionRoutes, adminDeletionRoutes } from '../../src/modules/account-deletion/account-deletion.routes';
import { flushDeletionAlerts } from '../../src/modules/account-deletion/account-deletion.service';
import { authenticate } from '../../src/middleware/auth.middleware';
import routes, { requestListSchema } from '../../src/modules/providers/provider-requests.routes';
import completionRoutes from '../../src/modules/providers/provider-completion.routes';
import { AuthService } from '../../src/modules/auth/auth.service';
import { PartnerNurseService } from '../../src/modules/partner/nurse/partner-nurse.service';
import { PartnerDoctorService } from '../../src/modules/partner/doctor/partner-doctor.service';
import { ProviderCompletionService } from '../../src/modules/providers/provider-completion.service';
import { flushProviderRequestAlerts, recordProviderRequest } from '../../src/modules/providers/provider-requests.service';
import { assertTakingNewWork } from '../../src/modules/providers/provider-status';
import { raiseAdminNotification } from '../../src/modules/admin-notifications/admin-notifications.service';
import * as AdminAlerts from '../../src/modules/admin-notifications/admin-notifications.service';
import adminNotificationRoutes from '../../src/modules/admin-notifications/admin-notifications.routes';
const raiseSpy = jest.spyOn(AdminAlerts, 'raiseAdminNotification');
import { NotificationsService } from '../../src/modules/notifications/notifications.service';

const target = new URL(process.env.DATABASE_URL!);
if (process.env.PROVIDER_REQUESTS_REAL_DB !== '1' || target.hostname !== '127.0.0.1' || target.port !== '54429' || !target.pathname.startsWith('/docnity_provider_requests_test_')) {
  throw new Error('Run with scripts/test-provider-requests.mjs: an isolated local test database is required.');
}
const app = express(); app.use(cors({ origin: true, credentials: true }), express.json());
app.use('/api/v1/admin/provider-requests', routes);
app.use('/api/v1/account/deletion-requests', accountDeletionRoutes);
app.use('/api/v1/admin/account-deletion-requests', adminDeletionRoutes);
app.use('/api/v1/partner/profile-completion', completionRoutes);
app.get('/api/v1/users/me', authenticate, async (req, res) => { const user = await prisma.user.findUnique({ where: { id: req.user!.id } }); res.json({ status: 'success', data: { profile: user } }); });
app.get('/api/v1/admin/users', (_req, res) => res.json({ status: 'success', data: { users: [] } }));
app.get('/api/v1/admin/bookings', (_req, res) => res.json({ status: 'success', data: { bookings: [] } }));
app.get('/api/v1/metadata', (_req, res) => res.json({ status: 'success', data: { specialities: [], symptoms: [] } }));
app.use('/api/v1/admin/notifications', adminNotificationRoutes);
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ status: 'error', message: err.message }));
const token = (id: string) => jwt.sign({ userId: id }, 'provider-request-test-secret', { expiresIn: '1h' });
const documents = ['PROFILE_PHOTO','IDENTITY_PROOF','DEGREE_VERIFICATION','MEDICAL_COUNCIL_REGISTRATION','CLINIC_LICENSE','NURSING_COUNCIL_REGISTRATION','PHYSIO_COUNCIL_REGISTRATION','TRAINING_CERTIFICATE','ADDRESS_PROOF'].map(documentType => ({ documentType, fileUrl: 'https://example.com/test.pdf' }));
const education = [{ degreeName: 'Care qualification', universityName: 'Test College', yearOfCompletion: '2020', type: 'OTHER' }];
let adminId: string, adminToken: string, specialityId: string;
async function signup(role: 'DOCTOR' | 'NURSE' | 'PHYSIOTHERAPIST' | 'CARETAKER', name = `Test ${role}`) {
  const phone = `+91${String(Date.now()).slice(-7)}${Math.floor(Math.random()*1000).toString().padStart(3,'0')}`;
  const email = `${randomUUID()}@example.test`;
  const input = { fullName: name, name, phone, email, password: 'Test-password-123', role: 'STAFF', staffType: role, registrationToken: 'verified-test-otp' };
  const result = role === 'DOCTOR' ? await PartnerDoctorService.registerDoctor(input) : await AuthService.register(input);
  const userId = result.user.id;
  const staff = await prisma.staffProfile.findUniqueOrThrow({ where: { userId } });
  const data = { name, phone, address: 'Test care address', addressText: 'Test care address', gender: 'FEMALE', dob: '1995-01-01', bio: 'Test provider bio',
    nursingCouncilRegNo: 'NUR-123', physioCouncilRegNo: 'PHY-123', medicalCouncilRegNo: 'MED-123', clinicName: 'Test Clinic', specialityId, educations: education, documents };
  if (role === 'DOCTOR') await PartnerDoctorService.updateRegistrationDraft(userId, { ...data, address: { label: 'Clinic', text: data.addressText } }, true);
  else {
    await PartnerNurseService.updateProfile(staff.id, { ...data, documents: undefined });
    assert.equal(await prisma.providerRequest.count({ where: { staffProfileId: staff.id } }), 0, 'Drafts must not enter review');
    await PartnerNurseService.updateProfile(staff.id, { documents });
  }
  await flushProviderRequestAlerts();
  return { userId, staffId: staff.id, data };
}
const list = (query = '') => request(app).get(`/api/v1/admin/provider-requests${query}`).set('Authorization', `Bearer ${adminToken}`);
const detail = (id: string) => request(app).get(`/api/v1/admin/provider-requests/${id}`).set('Authorization', `Bearer ${adminToken}`);
const review = (id: string, profileVersion: string, decision: 'APPROVED' | 'REJECTED', reviewNote?: string) => request(app).post(`/api/v1/admin/provider-requests/${id}/review`).set('Authorization', `Bearer ${adminToken}`).send({ decision, profileVersion, reviewNote });

beforeAll(async () => {
  const legacy = await prisma.providerRequest.findFirst({ where: { staffProfile: { user: { name: 'Legacy Applicant' } } } });
  expect(legacy?.snapshot).toEqual({ legacy: true });
});
beforeEach(async () => {
  await flushProviderRequestAlerts();
  await flushDeletionAlerts();
  await prisma.accountDeletionEvent.deleteMany(); await prisma.accountDeletionRequest.deleteMany();
  await prisma.adminNotification.deleteMany();
  await prisma.providerRequest.deleteMany(); await prisma.user.deleteMany(); await prisma.speciality.deleteMany();
  jest.clearAllMocks();
  const admin = await prisma.user.create({ data: { name: 'Review Admin', phone: randomUUID(), role: 'ADMIN', status: 'ACTIVE' } });
  adminId = admin.id; adminToken = token(adminId);
  specialityId = (await prisma.speciality.create({ data: { name: `Test ${randomUUID()}` } })).id;
});
afterAll(async () => { await flushDeletionAlerts(); await flushProviderRequestAlerts(); await prisma.$disconnect(); });

it.each(['DOCTOR','NURSE','PHYSIOTHERAPIST','CARETAKER'] as const)('%s registration → admin approval → profile completion → reapproval works end to end', async role => {
  const provider = await signup(role);
  const rows = await list(); expect(rows.status).toBe(200); expect(rows.body.data.items).toHaveLength(1);
  expect(rows.body.data.items[0].kind).toBe('REGISTRATION');
  const id = rows.body.data.items[0].id;
  const loaded = await detail(id); expect(loaded.body.data.missingFields).toEqual([]);
  expect(JSON.stringify(loaded.body.data.snapshot)).not.toMatch(/passwordHash|consultationFee|platformCommission|registrationToken/);
  await expect(assertTakingNewWork({ userId: provider.userId })).rejects.toThrow('approved');
  expect((await review(id, loaded.body.data.profileVersion, 'APPROVED')).status).toBe(200);
  await flushProviderRequestAlerts();
  await expect(assertTakingNewWork({ userId: provider.userId })).resolves.toBeUndefined();
  expect((await prisma.staffProfile.findUniqueOrThrow({ where: { id: provider.staffId } })).isOnline).toBe(false);
  expect(raiseSpy).toHaveBeenCalledWith(expect.objectContaining({ eventKey: 'provider.registration_submitted', entityId: id }));
  expect(await prisma.adminNotification.count({ where: { eventKey: 'provider.registration_submitted', entityId: id } })).toBe(1);
  expect(NotificationsService.sendCustomNotification).toHaveBeenCalledWith(provider.userId, expect.objectContaining({ type: 'PROVIDER_APPROVED', role }), 'high', '86400s', undefined, { persistInbox: false });
  const submitted = await request(app).post('/api/v1/partner/profile-completion').set('Authorization', `Bearer ${token(provider.userId)}`).send({ ...provider.data, bio: 'Updated professional summary' });
  expect(submitted.status).toBe(200); expect(submitted.body.data.approved).toBe(false);
  await flushProviderRequestAlerts();
  const completion = (await list('?kind=PROFILE_COMPLETION')).body.data.items[0]; expect(completion.kind).toBe('PROFILE_COMPLETION');
  const latest = (await detail(completion.id)).body.data;
  expect((await review(completion.id, latest.profileVersion, 'APPROVED')).status).toBe(200);
  await expect(assertTakingNewWork({ userId: provider.userId })).resolves.toBeUndefined();
});

it('rejects unprivileged access, invalid limits and rejection without a reason', async () => {
  expect((await request(app).get('/api/v1/admin/provider-requests')).status).toBe(401);
  const p = await signup('NURSE');
  expect((await request(app).get('/api/v1/admin/provider-requests').set('Authorization', `Bearer ${token(p.userId)}`)).status).toBe(403);
  for (const q of ['?limit=0','?limit=101','?page=-1','?role=ADMIN','?search='+'a'.repeat(101)]) expect((await list(q)).status).toBe(400);
  const id=(await list()).body.data.items[0].id, loaded=(await detail(id)).body.data;
  expect((await review(id, loaded.profileVersion, 'REJECTED')).status).toBe(400);
  expect((await review(id, loaded.profileVersion, 'REJECTED', 'Upload clearer council registration')).status).toBe(200);
  const staff=await prisma.staffProfile.findUniqueOrThrow({ where: { id:p.staffId } });
  expect(staff.allowResubmit).toBe(true); expect(staff.rejectionReason).toContain('clearer council');
  await expect(assertTakingNewWork({ userId: p.userId })).rejects.toThrow('approved');
  await ProviderCompletionService.submit(p.userId, p.data);
  expect((await list()).body.data.items).toHaveLength(1);
});

it('serializes competing reviewers and rejects stale profile versions', async () => {
  const p=await signup('CARETAKER'); const id=(await list()).body.data.items[0].id;
  const loaded=(await detail(id)).body.data;
  const competing=await Promise.all([review(id, loaded.profileVersion, 'APPROVED'), review(id, loaded.profileVersion, 'REJECTED','Other decision')]);
  expect(competing.map(r=>r.status).sort()).toEqual([200,409]);
  await ProviderCompletionService.submit(p.userId, { ...p.data, bio:'New bio' });
  const pending=(await list()).body.data.items[0]; const before=(await detail(pending.id)).body.data;
  await prisma.staffProfile.update({ where:{id:p.staffId},data:{bio:'Changed after review opened'} });
  expect((await review(pending.id,before.profileVersion,'APPROVED')).status).toBe(409);
});

it('deduplicates repeated submissions, supersedes changed submissions and retries alert failures without duplicate provider inbox entries', async () => {
  const p=await signup('PHYSIOTHERAPIST');
  const first=(await list()).body.data.items[0];
  await PartnerNurseService.updateProfile(p.staffId,{documents}); await flushProviderRequestAlerts();
  expect((await list()).body.data.items[0].id).toBe(first.id);
  await PartnerNurseService.updateProfile(p.staffId,{bio:'Revised bio',documents}); await flushProviderRequestAlerts();
  expect((await list('?status=SUPERSEDED')).body.data.items).toHaveLength(1);
  const next=(await list()).body.data.items[0]; const loaded=(await detail(next.id)).body.data;
  (NotificationsService.sendCustomNotification as jest.Mock).mockRejectedValueOnce(new Error('temporary push failure'));
  await review(next.id,loaded.profileVersion,'APPROVED'); await flushProviderRequestAlerts(); await flushProviderRequestAlerts();
  expect(await prisma.notification.count({where:{userId:p.userId}})).toBe(1);
  expect((await prisma.providerRequest.findUniqueOrThrow({where:{id:next.id}})).decisionNotifiedAt).not.toBeNull();
});

it('paginates with stable ordering and clamps the last page after filters change', async () => {
  for(let i=0;i<23;i++) {
    const user=await prisma.user.create({data:{name:`Applicant ${i}`,phone:randomUUID(),role:'STAFF',staffProfile:{create:{staffType:i%2?'NURSE':'CARETAKER'}}},include:{staffProfile:true}});
    await prisma.$transaction(tx=>recordProviderRequest(tx,user.staffProfile!.id,'REGISTRATION'));
  }
  const a=(await list('?limit=10')).body.data, b=(await list('?limit=10&page=2')).body.data;
  expect(a.pagination).toEqual({page:1,limit:10,total:23,totalPages:3}); expect(new Set([...a.items,...b.items].map(r=>r.id)).size).toBe(20);
  const last=(await list('?limit=10&page=99&role=NURSE')).body.data;
  expect(last.pagination.page).toBe(2); expect(last.pagination.total).toBe(11);
  expect((await list('?search=Applicant%2022')).body.data.pagination.total).toBe(1);
  expect(requestListSchema.parse({query:{}}).query.limit).toBe(20);
});

it('admin browser panel filters, paginates, opens a deep link and reviews an actual PostgreSQL-backed application', async () => {
  const p=await signup('NURSE','Browser Applicant');
  const id=(await list()).body.data.items[0].id;
  const server=app.listen(0,'127.0.0.1'); await new Promise<void>(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as any).port}/api/v1`;
  const frontRoot=path.resolve('../docnity-frontend');
  const next=spawn(process.execPath,[path.join(frontRoot,'node_modules/next/dist/bin/next'),'dev','--port','3031','--hostname','127.0.0.1'],{
    cwd:frontRoot,env:{...process.env,NODE_ENV:'development',DOCNITY_TEST_DIST_DIR:'.next-request-tests-browser',NEXT_PUBLIC_API_URL:base,API_URL:base},stdio:'pipe',windowsHide:true,
  });
  let logs=''; next.stdout?.on('data',v=>{logs+=v.toString();}); next.stderr?.on('data',v=>{logs+=v.toString();});
  const {chromium}=require(path.resolve('node_modules/.provider-test-tools/node_modules/playwright'));
  let browser:any;
  try {
    let ready=false;
    for(let i=0;i<90;i++){ if(logs.includes('Ready in')){ready=true;break;} if(next.exitCode!==null)throw new Error(logs.slice(-2000)); await new Promise(r=>setTimeout(r,1000)); }
    if(!ready)throw new Error(`Next did not start: ${logs.slice(-2000)}`);
    browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
    const context=await browser.newContext({viewport:{width:1440,height:1000}});
    await context.route('**/*',(route:any)=>route.request().url().startsWith('http://127.0.0.1:')?route.continue():route.abort());
    await context.addCookies([{name:'docnity-admin-session',value:adminToken,url:'http://127.0.0.1:3031'}]);
    await context.addInitScript(({token,user}:any)=>{(globalThis as any).localStorage.setItem('docnity-auth-token',token);(globalThis as any).localStorage.setItem('docnity-auth-storage',JSON.stringify({state:{token,user,isAuthenticated:true},version:0}));},{token:adminToken,user:{id:adminId,name:'Review Admin',role:'ADMIN',status:'ACTIVE'}});
    const page=await context.newPage(); const errors:string[]=[];page.on('pageerror',(e:any)=>errors.push(e.message));
    try { await page.goto(`http://127.0.0.1:3031/admin/provider-requests?request=${id}`,{timeout:120000,waitUntil:'domcontentloaded'}); } catch(error) { throw new Error(`${(error as Error).message}\nNext output: ${logs.slice(-8000)}`); }
    try { await page.getByRole('heading',{name:'Browser Applicant',exact:true}).waitFor({timeout:90000}); } catch(error) { throw new Error(`${(error as Error).message}\nNext output: ${logs.slice(-6000)}`); }
    assert.equal(await page.getByRole('button',{name:'Request changes / Reject'}).isDisabled(),true);
    await page.getByLabel('Review note').fill('Please upload a clearer certificate');
    const reviewResponse=page.waitForResponse((response:any)=>response.url().includes(`/provider-requests/${id}/review`)&&response.request().method()==='POST');
    await page.getByRole('button',{name:'Request changes / Reject'}).click();
    const reviewed=await reviewResponse; assert.equal(reviewed.status(),200,await reviewed.text());
    await page.getByText('Please upload a clearer certificate',{exact:true}).waitFor();
    assert.equal((await prisma.staffProfile.findUniqueOrThrow({where:{id:p.staffId}})).verificationStatus,'REJECTED');
    await page.getByRole('button',{name:'All provider requests'}).click();
    await page.getByLabel('Request status',{exact:true}).selectOption('REJECTED');
    await page.getByRole('button',{name:'View details',exact:true}).waitFor();
    await page.getByLabel('Requests per page').selectOption('10');
    await page.getByLabel('Search provider requests').fill('No matching provider');
    await page.getByText('No requests match these filters.',{exact:true}).waitFor();
    await page.getByLabel('Search provider requests').fill('');
    await page.getByRole('button',{name:'View details',exact:true}).waitFor();
    await page.screenshot({path:path.resolve('node_modules/.provider-test-tools/provider-requests-panel.png'),fullPage:true});
    // An actual owner request travels from the public page to the separate admin panel.
    const ownerUser=await prisma.user.create({data:{name:'Browser deletion owner',phone:randomUUID(),role:'PATIENT'}});
    const patientContext=await browser.newContext({viewport:{width:390,height:844}});
    await patientContext.route('**/*',(route:any)=>route.request().url().startsWith('http://127.0.0.1:')?route.continue():route.abort());
    await patientContext.addInitScript(({token,user}:any)=>{(globalThis as any).localStorage.setItem('docnity-auth-token',token);(globalThis as any).localStorage.setItem('docnity-auth-storage',JSON.stringify({state:{token,user,isAuthenticated:true},version:0}));},{token:token(ownerUser.id),user:{id:ownerUser.id,name:ownerUser.name,role:'PATIENT'}});
    const ownerPage=await patientContext.newPage();ownerPage.on('pageerror',(e:any)=>errors.push(e.message));
    await ownerPage.goto('http://127.0.0.1:3031/delete-account',{timeout:120000,waitUntil:'domcontentloaded'});
    await ownerPage.getByRole('button',{name:'Submit deletion request',exact:true}).waitFor();
    assert.equal(await ownerPage.getByRole('button',{name:'Submit deletion request',exact:true}).isDisabled(),true);
    await ownerPage.getByRole('checkbox').check();
    await ownerPage.getByRole('button',{name:'Submit deletion request',exact:true}).click();
    await ownerPage.getByRole('button',{name:'Withdraw request',exact:true}).waitFor();
    assert.equal(await ownerPage.evaluate(()=>{const g=globalThis as any;return g.document.documentElement.scrollWidth<=g.innerWidth;}),true);
    const deletion=await prisma.accountDeletionRequest.findFirstOrThrow({where:{userId:ownerUser.id}});
    await page.goto('http://127.0.0.1:3031/admin/account-deletion-requests',{timeout:120000,waitUntil:'domcontentloaded'});
    await page.getByRole('button',{name:/Browser deletion owner/}).click();
    await page.getByLabel('Review / outcome shared with account owner *',{exact:true}).fill('Identity verified and record review started.');
    await page.getByRole('button',{name:'Start review',exact:true}).click();
    await page.getByLabel('Deletion status',{exact:true}).selectOption('IN_REVIEW');
    await page.getByRole('button',{name:/Browser deletion owner/}).click();
    assert.equal(await page.getByRole('button',{name:'Record completed processing',exact:true}).isDisabled(),true);
    await page.getByLabel('Review / outcome shared with account owner *',{exact:true}).fill('Test processing was completed in the isolated fixture.');
    await page.getByLabel('Retained data and reason *',{exact:true}).fill('No personal data retained in this isolated test fixture.');
    await page.getByRole('checkbox').check();
    const completionResponse=page.waitForResponse((response:any)=>response.url().includes(`/account-deletion-requests/${deletion.id}/review`)&&response.request().method()==='POST');
    await page.getByRole('button',{name:'Record completed processing',exact:true}).click();
    const completed=await completionResponse;assert.equal(completed.status(),200,await completed.text());
    await page.getByLabel('Deletion status',{exact:true}).waitFor();
    assert.equal((await prisma.accountDeletionRequest.findUniqueOrThrow({where:{id:deletion.id}})).status,'COMPLETED');
    await ownerPage.reload({waitUntil:'domcontentloaded'});
    await ownerPage.getByText('Test processing was completed in the isolated fixture.',{exact:false}).first().waitFor();
    await page.evaluate(()=>{(globalThis as any).scrollTo(0,0);});
    await page.screenshot({path:path.resolve('node_modules/.provider-test-tools/account-deletion-panel.png'),fullPage:true});
    await ownerPage.evaluate(()=>{(globalThis as any).scrollTo(0,0);});
    await ownerPage.screenshot({path:path.resolve('node_modules/.provider-test-tools/account-deletion-mobile-web.png'),fullPage:true});
    await patientContext.close();
    const guest=await browser.newPage();await guest.goto('http://127.0.0.1:3031/delete-account',{timeout:120000,waitUntil:'domcontentloaded'});
    await guest.getByRole('link',{name:'Sign in to request deletion',exact:true}).waitFor();
    assert.ok(await guest.getByRole('link',{name:'Delete account',exact:true}).count()>=1);
    assert.equal(await guest.getByRole('button',{name:'Submit deletion request',exact:true}).count(),0);
    expect(errors).toEqual([]);
  } finally {
    if(next.pid){try{execFileSync('taskkill',['/PID',String(next.pid),'/T','/F'],{stdio:'ignore'});}catch{next.kill();}}
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});


it.each(['PATIENT','STAFF','VENDOR'] as const)('%s can submit, track and withdraw only their own deletion request; admin records an audited outcome', async role => {
  const user=await prisma.user.create({data:{name:`Deletion ${role}`,phone:randomUUID(),role}});
  const other=await prisma.user.create({data:{name:'Other account',phone:randomUUID(),role:'PATIENT'}});
  const owner=(method:'get'|'post',url:string)=>request(app)[method](`/api/v1/account/deletion-requests${url}`).set('Authorization',`Bearer ${token(user.id)}`);
  expect((await request(app).get('/api/v1/account/deletion-requests')).status).toBe(401);
  expect((await owner('post','').send({reason:'No longer needed'})).status).toBe(400);
  const responses=await Promise.all([owner('post','').send({acknowledged:true,reason:'No longer needed'}),owner('post','').send({acknowledged:true})]);
  expect(responses.map(r=>r.status)).toEqual([201,201]);
  const row=responses[0].body.data; expect(responses[1].body.data.id).toBe(row.id);
  expect(await prisma.accountDeletionRequest.count({where:{userId:user.id}})).toBe(1);
  expect((await request(app).post(`/api/v1/account/deletion-requests/${row.id}/cancel`).set('Authorization',`Bearer ${token(other.id)}`).send({version:1})).status).toBe(404);
  expect((await request(app).get('/api/v1/admin/account-deletion-requests').set('Authorization',`Bearer ${token(user.id)}`)).status).toBe(403);
  const adminReview=(body:any)=>request(app).post(`/api/v1/admin/account-deletion-requests/${row.id}/review`).set('Authorization',`Bearer ${adminToken}`).send(body);
  expect((await adminReview({status:'COMPLETED',version:1,outcome:'Verified and processed.',retainedData:'None',processingConfirmed:true})).status).toBe(400);
  expect((await adminReview({status:'IN_REVIEW',version:1,outcome:'Identity verified; checking records.'})).status).toBe(200);
  expect((await owner('post',`/${row.id}/cancel`).send({version:1})).status).toBe(409);
  expect((await adminReview({status:'COMPLETED',version:2,outcome:'Processed via authorised data operations.'})).status).toBe(400);
  const finished=await adminReview({status:'COMPLETED',version:2,outcome:'Processed via authorised data operations.',retainedData:'Test fixture: none.',processingConfirmed:true});expect(finished.status).toBe(200);
  expect((await adminReview({status:'REJECTED',version:2,outcome:'Stale administrator action.'})).status).toBe(409);
  const mine=(await owner('get','')).body.data;
  expect(mine.items).toHaveLength(1);expect(mine.items[0].status).toBe('COMPLETED');expect(mine.items[0].events).toHaveLength(3);expect(mine.items[0].retainedData).toBe('Test fixture: none.');
  await flushDeletionAlerts();
  expect(await prisma.adminNotification.count({where:{entityId:row.id}})).toBe(1);
  expect(await prisma.notification.count({where:{userId:user.id}})).toBe(3);
  const cancelled=await owner('post','').send({acknowledged:true});
  expect((await owner('post',`/${cancelled.body.data.id}/cancel`).send({version:1})).status).toBe(200);
  expect((await owner('get','')).body.data.items[0].status).toBe('CANCELLED');
});
it('deletion admin queue validates pagination, filters and concurrent review versions', async()=>{
  for(let i=0;i<12;i++){const user=await prisma.user.create({data:{name:`Delete applicant ${i}`,phone:randomUUID(),role:'PATIENT'}});await request(app).post('/api/v1/account/deletion-requests').set('Authorization',`Bearer ${token(user.id)}`).send({acknowledged:true});}
  const queue=(q:string)=>request(app).get(`/api/v1/admin/account-deletion-requests${q}`).set('Authorization',`Bearer ${adminToken}`);
  expect((await queue('?limit=101')).status).toBe(400);
  const a=(await queue('?limit=10')).body.data,b=(await queue('?limit=10&page=99')).body.data;
  expect(a.pagination).toEqual({page:1,limit:10,total:12,totalPages:2});expect(b.pagination.page).toBe(2);expect(b.items).toHaveLength(2);
  expect((await queue('?search=Delete%20applicant%2011')).body.data.items).toHaveLength(1);
  const row=a.items[0];const result=await Promise.all(['First review note','Second review note'].map(outcome=>request(app).post(`/api/v1/admin/account-deletion-requests/${row.id}/review`).set('Authorization',`Bearer ${adminToken}`).send({status:'IN_REVIEW',version:1,outcome})));
  expect(result.map(r=>r.status).sort()).toEqual([200,409]);
});

it('restricted accounts retain authenticated privacy controls, while notification writes retry without duplicate inbox rows',async()=>{
  const user=await prisma.user.create({data:{name:'Restricted patient',phone:randomUUID(),role:'PATIENT',status:'SUSPENDED'}});
  const raised=raiseSpy.mockRejectedValueOnce(new Error('Temporary alert outage'));
  const req=await request(app).post('/api/v1/account/deletion-requests').set('Authorization',`Bearer ${token(user.id)}`).send({acknowledged:true});
  expect(req.status).toBe(201); await flushDeletionAlerts(); await flushDeletionAlerts();
  expect(await prisma.adminNotification.count({where:{entityId:req.body.data.id}})).toBe(1);
  expect(await prisma.notification.count({where:{userId:user.id}})).toBe(1);
  expect((await request(app).get('/api/v1/account/deletion-requests').set('Authorization',`Bearer ${token(user.id)}`)).body.data.items).toHaveLength(1);
});

it('an incomplete provider application cannot be approved from the new review panel',async()=>{
  const user=await prisma.user.create({data:{name:'Incomplete applicant',phone:randomUUID(),role:'STAFF',staffProfile:{create:{staffType:'NURSE',verificationStatus:'PENDING'}}},include:{staffProfile:true}});
  const row=await prisma.$transaction(tx=>recordProviderRequest(tx,user.staffProfile!.id,'REGISTRATION'));
  const current=(await detail(row!.id)).body.data;
  expect(current.missingFields.length).toBeGreaterThan(0);
  expect((await review(row!.id,current.profileVersion,'APPROVED')).status).toBe(400);
  expect((await prisma.staffProfile.findUniqueOrThrow({where:{id:user.staffProfile!.id}})).verificationStatus).toBe('PENDING');
});

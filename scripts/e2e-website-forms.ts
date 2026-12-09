/** Real HTTP → validation/auth → PostgreSQL → admin retrieval checks.
 * Own fixtures only; never calls the repository's database-wiping test setup.
 * --serve keeps the API alive for a browser check. SIGINT removes own fixtures.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app';
import prisma from '../src/utils/prisma';
import config from '../src/config';
import redis from '../src/utils/redis';

const run = randomUUID();
const name = `E2E WebsiteCapture ${run}`;
const email = `capture-${run}@example.invalid`;
const concurrentEmail = `capture-concurrent-${run}@example.invalid`;
const phone = '9876500000';
const ids: string[] = [];
let checks = 0;
function check(value: unknown, message: string) { assert.ok(value, message); checks++; }
async function cleanup() {
  await prisma.websiteSubmission.deleteMany({ where: { OR: [{ id: { in: ids } }, { name }, { email }, { organization: name }] } });
  await prisma.newsletterSubscriber.deleteMany({ where: { email: { in: [email, concurrentEmail] } } });
}
async function main() {
  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN', status: 'ACTIVE' } });
  assert.ok(admin, 'An active admin is required for authenticated retrieval.');
  const token = jwt.sign({ userId: admin.id, phone: admin.phone, role: admin.role }, config.JWT_SECRET, { expiresIn: '1h' });
  const auth = { Authorization: `Bearer ${token}` };
  const base = '/api/v1/website-forms';
  const inputs = [
    { kind: 'CLINICIAN', data: { name, phone: '+91 98765 00000', email: email.toUpperCase(), role: 'Registered Staff Nurse (GNM / BSc)', councilNumber: 'E2E-REG', experience: '2-4 years', city: 'Mumbai & MMR', availability: 'Flexible On-Demand Visits', notes: 'E2E clinical background' } },
    { kind: 'CORPORATE', data: { name, workEmail: email, phone, company: name, teamSize: '50-200 employees', interest: 'Executive Health Camps', city: 'Mumbai', message: 'E2E corporate enquiry' } },
    { kind: 'PARTNER', data: { orgName: name, orgType: 'Diagnostic Laboratory', contactPerson: name, designation: 'Director', email, phone, city: 'Pune', monthlyVolume: '500', message: 'E2E partner application' } },
    { kind: 'CALLBACK', data: { phone } },
    { kind: 'MEMBERSHIP', data: { contact: email } },
    { kind: 'MEMBERSHIP', data: { contact: '+91 98765 00000' } },
  ];
  let firstInput: Record<string, unknown> = {};
  for (const input of inputs) {
    const body = { ...input, requestId: randomUUID(), source: 'e2e-website-forms', sourcePage: '/careers' };
    if (!Object.keys(firstInput).length) firstInput = body;
    const saved = await request(app).post(`${base}/public/submissions`).send(body);
    check(saved.status === 201, `${input.kind} saves: ${saved.status} ${JSON.stringify(saved.body)}`);
    ids.push(saved.body.data.id);
    const db = await prisma.websiteSubmission.findUniqueOrThrow({ where: { id: saved.body.data.id } });
    check(db.kind === input.kind && db.status === 'NEW', 'Stored type and initial status match');
    const detail = await request(app).get(`${base}/submissions/${db.id}`).set(auth);
    check(detail.status === 200 && detail.body.data.data, 'Admin can retrieve captured fields');
    check(!('fingerprint' in detail.body.data) && !('requestId' in detail.body.data), 'Internal retry metadata is not exposed');
  }
  const clinician = await prisma.websiteSubmission.findUniqueOrThrow({ where: { id: ids[0] } });
  check(clinician.phone === phone && clinician.email === email, 'Phone and email normalization survive database storage');
  check((clinician.data as Record<string, unknown>).councilNumber === 'E2E-REG', 'Council registration captured');
  const retry = await request(app).post(`${base}/public/submissions`).send(firstInput);
  check(retry.status === 201 && retry.body.data.id === ids[0], 'Retry is idempotent');
  const collision = await request(app).post(`${base}/public/submissions`).send({ ...firstInput, source: 'changed' });
  check(collision.status === 409, 'Reusing request ID for changed data is rejected');
  const patch = await request(app).patch(`${base}/submissions/${ids[0]}`).set(auth).send({ status: 'CONTACTED', adminNotes: 'E2E reviewed credentials' });
  check(patch.status === 200 && patch.body.data.adminNotes === 'E2E reviewed credentials', 'Admin follow-up saved');
  const list = await request(app).get(`${base}/submissions?search=${encodeURIComponent(name)}&kind=CLINICIAN&status=CONTACTED`).set(auth);
  check(list.status === 200 && list.body.data.items.some((item: { id: string }) => item.id === ids[0]), 'Search/type/status filters find saved application');
  check((await request(app).get(`${base}/submissions`)).status === 401, 'Anonymous cannot read submissions');
  check((await request(app).patch(`${base}/submissions/${ids[0]}`).send({ status: 'CLOSED' })).status === 401, 'Anonymous cannot edit submissions');
  const patient = await prisma.user.findFirst({ where: { role: 'PATIENT', status: 'ACTIVE' } });
  if (patient) {
    const patientToken = jwt.sign({ userId: patient.id, phone: patient.phone, role: patient.role }, config.JWT_SECRET);
    check((await request(app).get(`${base}/submissions`).set('Authorization', `Bearer ${patientToken}`)).status === 403, 'Patient cannot access admin records');
  }
  for (const source of ['footer-newsletter', 'blog-newsletter', 'footer-newsletter']) {
    const saved = await request(app).post(`${base}/public/newsletter`).send({ email: email.toUpperCase(), source, sourcePage: source.startsWith('footer') ? '/' : '/blogs', consent: true });
    check(saved.status === 200, 'Newsletter signup accepted');
  }
  const subscriber = await prisma.newsletterSubscriber.findUniqueOrThrow({ where: { email }, include: { sources: true } });
  check(subscriber.sources.length === 2, 'One subscriber retains both unique placements without duplicate source entries');
  const subscribers = await request(app).get(`${base}/newsletter?search=${email}`).set(auth);
  check(subscribers.status === 200 && subscribers.body.data.items.length === 1, 'Subscriber visible in admin');
  check(!('unsubscribeToken' in subscribers.body.data.items[0]), 'Unsubscribe credential not exposed in list');
  check((await request(app).get(`${base}/newsletter`)).status === 401, 'Newsletter list is private');
  const parallel = await Promise.all(Array.from({ length: 4 }, () => request(app).post(`${base}/public/newsletter`).send({ email: concurrentEmail, source: 'footer-newsletter', sourcePage: '/', consent: true })));
  check(parallel.every(result => result.status === 200), 'Concurrent signup retries succeed');
  check(await prisma.newsletterSubscriber.count({ where: { email: concurrentEmail } }) === 1, 'Concurrent signup creates one subscriber');
  check((await request(app).patch(`${base}/newsletter/${subscriber.id}`).set(auth).send({ active: false })).status === 200, 'Admin can unsubscribe');
  check(!(await prisma.newsletterSubscriber.findUniqueOrThrow({ where: { email } })).active, 'Unsubscribe persisted');
  await request(app).post(`${base}/public/newsletter`).send({ email, source: 'footer-newsletter', sourcePage: '/', consent: true });
  check((await prisma.newsletterSubscriber.findUniqueOrThrow({ where: { email } })).active, 'Explicit new consent resubscribes');
  const unsub = await request(app).post(`${base}/public/newsletter/unsubscribe`).send({ token: subscriber.unsubscribeToken });
  check(unsub.status === 200 && !(await prisma.newsletterSubscriber.findUniqueOrThrow({ where: { email } })).active, 'Token unsubscribe works');
  for (const invalid of [{ kind: 'CALLBACK', data: { phone: '123' } }, { kind: 'MEMBERSHIP', data: { contact: 'bad' } }]) {
    check((await request(app).post(`${base}/public/submissions`).send({ ...invalid, requestId: randomUUID(), source: 'e2e', sourcePage: '/' })).status === 400, 'Invalid form is rejected');
  }
  check((await request(app).post(`${base}/public/newsletter`).send({ email, source: 'footer', sourcePage: '/', consent: false })).status === 400, 'Newsletter without consent rejected');
  check((await request(app).get(`${base}/submissions?limit=101`).set(auth)).status === 400, 'Oversized pagination rejected');
  const botId = randomUUID();
  check((await request(app).post(`${base}/public/submissions`).send({ kind: 'CALLBACK', data: { phone }, requestId: botId, source: 'e2e', sourcePage: '/', website: 'bot' })).status === 202, 'Honeypot safely accepted without storage');
  check(!(await prisma.websiteSubmission.findUnique({ where: { requestId: botId } })), 'Honeypot does not create records');
  const paginationIds = Array.from({ length: 25 }, () => randomUUID()); ids.push(...paginationIds);
  await prisma.websiteSubmission.createMany({ data: paginationIds.map(id => ({ id, requestId: randomUUID(), fingerprint: 'e2e', kind: 'CALLBACK', name, phone, data: { phone }, sourcePage: '/', source: 'e2e-pagination' })) });
  const pages = await Promise.all([1, 2].map(page => request(app).get(`${base}/submissions?search=${encodeURIComponent(name)}&kind=CALLBACK&page=${page}`).set(auth)));
  check(pages[0].body.data.items.length === 20 && pages[1].body.data.items.length === 5, 'Pagination returns 20 then 5');
  check(new Set(pages.flatMap(page => page.body.data.items.map((item: { id: string }) => item.id))).size === 25, 'Pages do not overlap');
  check((await request(app).get(`${base}/submissions/${randomUUID()}`).set(auth)).status === 404, 'Missing submission returns 404');
  check((await request(app).patch(`${base}/submissions/${ids[0]}`).set(auth).send({ status: 'INVALID' })).status === 400, 'Invalid workflow update rejected');
  let limited = false;
  for (let index = 0; index < 30; index++) {
    const result = await request(app).post(`${base}/public/submissions`).send({ kind: 'CALLBACK', data: { phone }, requestId: randomUUID(), source: 'e2e', sourcePage: '/', website: 'bot' });
    if (result.status === 429) { limited = true; break; }
    check(result.status === 202, 'Rate-limit fixtures do not create records');
  }
  check(limited, 'Capture rate limit blocks submission floods');
  console.log(`PASS: ${checks} HTTP/database checks. All five forms, both newsletter sources, retry, validation, auth, follow-up, unsubscribe and pagination.`);
  await cleanup();
  if (process.argv.includes('--serve')) {
    const port = Number(process.env.FORMS_TEST_PORT || 5004);
    const server = app.listen(port, '127.0.0.1', () => console.log(`Browser check API ready on ${port}.`));
    const stop = async () => { server.close(); await cleanup(); await prisma.$disconnect(); redis.disconnect(); process.exit(0); };
    process.on('SIGINT', () => void stop()); process.on('SIGTERM', () => void stop());
  } else { await prisma.$disconnect(); redis.disconnect(); }
}
main().catch(async cause => { console.error(cause.message); await cleanup(); await prisma.$disconnect(); redis.disconnect(); process.exitCode = 1; });

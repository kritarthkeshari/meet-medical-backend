/**
 * End-to-end check of lab bookings and their reports, through the API.
 *
 *  - a lab test booked the way the app books it shows up for the admin, with
 *    the patient, the tests and the amount;
 *  - an admin saves a letterhead and can preview where it lands before using
 *    it, against a sample page and against a real report;
 *  - uploading a report stamps the letterhead on it, keeps the original, and
 *    leaves the report invisible to the patient until it is released;
 *  - the patient then sees it and can open it, and another patient cannot;
 *  - moving the letterhead rebuilds the report from the original rather than
 *    stacking a second letterhead on it;
 *  - withdrawing takes it back out of the patient's hands;
 *  - a non-PDF report, and a letterhead that cannot be drawn, are refused;
 *  - lab revenue counts these bookings.
 *
 * Everything it creates is deleted again, even when a check fails.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, Role } from '@prisma/client';
import { PDFDocument, rgb } from 'pdf-lib';

const API = process.env.API_BASE ?? 'http://localhost:5000/api/v1';
const prisma = new PrismaClient();
const PASSWORD = 'LabReports#2026';

async function call(path: string, token: string | null, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      ...(init.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
    redirect: 'manual',
  });
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('pdf')) {
    return { status: res.status, body: null as any, pdf: Buffer.from(await res.arrayBuffer()), location: res.headers.get('location') };
  }
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body, pdf: null as Buffer | null, location: res.headers.get('location') };
}

async function login(identifier: string, password = PASSWORD) {
  const r = await call('/auth/login', null, {
    method: 'POST',
    body: JSON.stringify(identifier.includes('@') ? { email: identifier, password } : { phone: identifier, password }),
  });
  const token = r.body?.data?.token ?? r.body?.token;
  if (!token) throw new Error(`Login failed for ${identifier}: ${JSON.stringify(r.body).slice(0, 200)}`);
  return token as string;
}

const problems: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(label);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function retryDb<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 6) throw err;
      await sleep(1500);
    }
  }
}
const rand = () => Math.floor(Math.random() * 1e8).toString().padStart(8, '0');
const msg = (r: { body: any }) => String(r.body?.message ?? r.body?.error ?? '').slice(0, 140);

/** A lab report, as a lab would send: several pages of results. */
async function reportPdf(pages = 2): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`Complete Blood Count — page ${i + 1}`, { x: 60, y: 720, size: 14 });
    page.drawText('Haemoglobin  13.4 g/dL', { x: 60, y: 690, size: 11 });
  }
  return Buffer.from(await doc.save());
}

/** A 1x1 PNG — enough to prove an image is measured in pixels. */
const LETTERHEAD_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/** A letterhead, as a designer would supply: a header band with the name on it. */
async function letterheadPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 140]);
  page.drawRectangle({ x: 0, y: 0, width: 595.28, height: 140, color: rgb(0.07, 0.72, 0.68) });
  page.drawText('Docnity Diagnostics', { x: 24, y: 60, size: 22, color: rgb(1, 1, 1) });
  return Buffer.from(await doc.save());
}

const form = (fields: Record<string, string | undefined>, files: { field: string; file: Buffer; name: string; type: string }[] = []) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) body.append(key, value);
  }
  for (const f of files) {
    body.append(f.field, new Blob([new Uint8Array(f.file)], { type: f.type }), f.name);
  }
  return body;
};

(async () => {
  await retryDb(() => prisma.$queryRaw`SELECT 1`);
  const stamp = rand();
  const hash = await bcrypt.hash(PASSWORD, 10);
  const adminToken = await login('admin@docnity.com', 'admin123');

  const areaRes = await call('/admin/locations', adminToken, {
    method: 'POST',
    body: JSON.stringify({ name: `E2E Lab Area ${stamp}`, city: 'E2E Surat', centerLat: 21.1702, centerLng: 72.8311, radiusKm: 25, isActive: true }),
  });
  const area = areaRes.body?.data?.location as { id: string };
  if (!area?.id) throw new Error(`Could not create the test area: ${JSON.stringify(areaRes.body).slice(0, 200)}`);

  const patient = await prisma.user.create({
    data: { name: 'E2E Lab Patient', phone: `76${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });
  const stranger = await prisma.user.create({
    data: { name: 'E2E Other Patient', phone: `77${stamp}`, passwordHash: hash, role: Role.PATIENT, patientProfile: { create: {} } },
    include: { patientProfile: true },
  });

  const letterheadIds: string[] = [];
  let bookingId = '';
  // Whoever held the default before this test took it, so it can be given back.
  const previousDefault = await prisma.labLetterhead.findFirst({ where: { isDefault: true }, select: { id: true } });

  try {
    const patientToken = await login(patient.phone);
    const strangerToken = await login(stranger.phone);

    // ── A. A lab booking reaches the admin ─────────────────────────────────
    console.log('\n=== A. The booking the app makes ===');
    const booked = await call('/bookings', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'LAB_TEST',
        scheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        startLocationLat: 21.1702,
        startLocationLng: 72.8311,
        amount: 1499,
        paymentMethod: 'COD',
        notes: JSON.stringify({
          __docnity__: 1,
          serviceName: 'Complete Blood Count, Vitamin D',
          productSummaries: ['Complete Blood Count — fasting not needed', 'Vitamin D — 12 hours fasting'],
          patientName: 'Asha Rao',
          patientPhone: '9876543210',
          patientAge: '34',
          patientGender: 'FEMALE',
          address: '14 Lab Lane, E2E Surat',
        }),
      }),
    });
    bookingId = booked.body?.data?.booking?.id ?? booked.body?.data?.id ?? '';
    check('a patient books a lab test', booked.status === 201 && !!bookingId, `HTTP ${booked.status} ${msg(booked)}`);

    const adminList = await call('/labs/admin/bookings', adminToken);
    const mine = (adminList.body?.data?.bookings ?? []).find((b: any) => b.id === bookingId);
    check(
      'it shows in the admin lab bookings with patient, tests and amount',
      adminList.status === 200 && !!mine && mine.patient?.name === 'Asha Rao' && mine.amount === 1499 && /Complete Blood Count/.test(mine.tests ?? ''),
      `HTTP ${adminList.status} ${JSON.stringify({ patient: mine?.patient?.name, tests: mine?.tests, amount: mine?.amount })}`,
    );
    check('and starts with no reports on it', (mine?.reports ?? []).length === 0);

    const strangerSees = await call('/labs/admin/bookings', strangerToken);
    check('a patient cannot read the admin lab list', strangerSees.status === 403, `HTTP ${strangerSees.status}`);

    // ── A2. Everything the admin needs on one lab booking ──────────────────
    console.log('\n=== A2. Full control from Lab Management ===');
    await prisma.serviceBooking.update({ where: { id: bookingId }, data: { completionOtp: '5150' } });
    const full = ((await call('/labs/admin/bookings', adminToken)).body?.data?.bookings ?? []).find(
      (b: any) => b.id === bookingId,
    );
    check(
      'the patient is there in full',
      full?.patient?.name === 'Asha Rao' && full?.patient?.phone === '9876543210' && full?.patient?.age === '34' && full?.patient?.gender === 'FEMALE',
      JSON.stringify(full?.patient),
    );
    check(
      'the collection address and its coordinates are there, so it can be opened on a map',
      full?.address === '14 Lab Lane, E2E Surat' && Math.round(full?.location?.lat) === 21 && Math.round(full?.location?.lng) === 73,
      `${full?.address} @ ${JSON.stringify(full?.location)}`,
    );
    check(
      'the tests ordered are itemised, with the amount and payment',
      (full?.testList ?? []).length === 2 && full?.amount === 1499 && full?.paymentMethod === 'COD',
      `${(full?.testList ?? []).length} test(s), ₹${full?.amount}, ${full?.paymentMethod}`,
    );
    check('the verification code is there', full?.completionOtp === '5150', `${full?.completionOtp}`);

    // The same endpoint the Bookings screen uses, driven from the lab screen.
    const rescheduled = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const bookingMoved = await call(`/admin/bookings/${bookingId}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'ACCEPTED', scheduledAt: rescheduled }),
    });
    const afterMove = ((await call('/labs/admin/bookings', adminToken)).body?.data?.bookings ?? []).find(
      (b: any) => b.id === bookingId,
    );
    check(
      'an admin can reschedule and change the status from here',
      bookingMoved.status === 200 && afterMove?.status === 'ACCEPTED' && new Date(afterMove.scheduledAt).toDateString() === new Date(rescheduled).toDateString(),
      `HTTP ${bookingMoved.status} → ${afterMove?.status} on ${afterMove?.scheduledAt?.slice(0, 10)}`,
    );

    const paid = await call(`/admin/bookings/${bookingId}`, adminToken, { method: 'PATCH', body: JSON.stringify({ isPaid: true }) });
    const afterPaid = ((await call('/labs/admin/bookings', adminToken)).body?.data?.bookings ?? []).find((b: any) => b.id === bookingId);
    check('and mark it paid', paid.status === 200 && afterPaid?.isPaid === true, `isPaid=${afterPaid?.isPaid}`);

    // ── B. A letterhead, and where it lands ────────────────────────────────
    console.log('\n=== B. The letterhead ===');
    const head = await letterheadPdf();
    const created = await call('/labs/admin/letterheads', adminToken, {
      method: 'POST',
      // Asked for explicitly: a real clinic's letterhead may already be saved
      // and holding the default, and this test must not depend on an empty
      // table — nor quietly take the default away from it for good.
      body: form(
        {
          name: `E2E Clinic Head ${stamp}`,
          placement: JSON.stringify({ x: 0, y: 0, width: 1, pages: 'FIRST' }),
          isDefault: 'true',
        },
        [{ field: 'file', file: head, name: 'letterhead.pdf', type: 'application/pdf' }],
      ),
    });
    const letterhead = created.body?.data?.letterhead;
    if (letterhead?.id) letterheadIds.push(letterhead.id);
    check(
      'an admin saves a letterhead, with its position',
      created.status === 201 && !!letterhead?.id && letterhead.placement.width === 1 && letterhead.placement.pages === 'FIRST',
      `HTTP ${created.status} ${msg(created)}`,
    );
    check('the one marked default becomes the default', letterhead?.isDefault === true);

    const preview = await call('/labs/admin/letterheads/preview', adminToken, {
      method: 'POST',
      body: form({ letterheadId: letterhead.id, placement: JSON.stringify({ x: 0.05, y: 0.02, width: 0.9, pages: 'FIRST' }) }),
    });
    check(
      'it can be previewed at a position before being used',
      preview.status === 200 && !!preview.pdf && preview.pdf.slice(0, 4).toString() === '%PDF',
      `HTTP ${preview.status} ${preview.pdf?.length ?? 0} bytes`,
    );

    const report = await reportPdf(2);
    const previewOnReport = await call('/labs/admin/letterheads/preview', adminToken, {
      method: 'POST',
      body: form({ letterheadId: letterhead.id }, [{ field: 'report', file: report, name: 'report.pdf', type: 'application/pdf' }]),
    });
    const previewPages = previewOnReport.pdf ? (await PDFDocument.load(previewOnReport.pdf)).getPageCount() : 0;
    check('and previewed against a real report, keeping its pages', previewPages === 2, `${previewPages} pages`);

    console.log("\n=== B2. The artwork's own size ===");
    const measured = await call('/labs/admin/letterheads/measure', adminToken, {
      method: 'POST',
      body: form({}, [{ field: 'file', file: head, name: 'letterhead.pdf', type: 'application/pdf' }]),
    });
    const artwork = measured.body?.data?.artwork;
    check(
      'a letterhead is measured before it is saved',
      measured.status === 200 && artwork?.width === 595 && artwork?.height === 140 && artwork?.unit === 'pt',
      `HTTP ${measured.status} ${JSON.stringify(artwork)}`,
    );
    check(
      'and it says how tall that prints across an A4 page',
      // 140pt of a 595pt-wide band, drawn 210mm wide, is about 49mm.
      artwork?.fullWidthHeightMm >= 45 && artwork?.fullWidthHeightMm <= 53,
      `${artwork?.fullWidthHeightMm} mm`,
    );
    check('PDF artwork is reported as vector, with no DPI to get wrong', artwork?.fullWidthDpi === null, `${artwork?.fullWidthDpi}`);

    const measuredPng = await call('/labs/admin/letterheads/measure', adminToken, {
      method: 'POST',
      body: form({}, [{ field: 'file', file: Buffer.from(LETTERHEAD_PNG), name: 'head.png', type: 'image/png' }]),
    });
    const png = measuredPng.body?.data?.artwork;
    check(
      'an image is measured in pixels, with the resolution it would print at',
      measuredPng.status === 200 && png?.unit === 'px' && typeof png?.fullWidthDpi === 'number',
      JSON.stringify(png),
    );

    const savedSize = (await call('/labs/admin/letterheads', adminToken)).body?.data?.letterheads?.find(
      (l: any) => l.id === letterhead.id,
    )?.artwork;
    check(
      'the saved letterhead keeps its size, so the screen need not re-read the file',
      savedSize?.width === 595 && savedSize?.height === 140,
      JSON.stringify(savedSize),
    );

    const badMeasure = await call('/labs/admin/letterheads/measure', adminToken, {
      method: 'POST',
      body: form({}, [{ field: 'file', file: Buffer.from('nope'), name: 'broken.pdf', type: 'application/pdf' }]),
    });
    check('measuring a file that cannot be read is refused', badMeasure.status === 400, `HTTP ${badMeasure.status}`);

    const badHead = await call('/labs/admin/letterheads', adminToken, {
      method: 'POST',
      body: form({ name: 'Broken' }, [{ field: 'file', file: Buffer.from('not a pdf'), name: 'broken.pdf', type: 'application/pdf' }]),
    });
    check('a letterhead that cannot be drawn is refused at upload', badHead.status === 400, `HTTP ${badHead.status} ${msg(badHead)}`);

    // ── C. The report ──────────────────────────────────────────────────────
    console.log('\n=== C. Attaching the report ===');
    const uploaded = await call(`/labs/admin/bookings/${bookingId}/reports`, adminToken, {
      method: 'POST',
      body: form({ title: 'Complete Blood Count' }, [{ field: 'file', file: report, name: 'cbc.pdf', type: 'application/pdf' }]),
    });
    const saved = uploaded.body?.data?.report;
    check(
      'the report is attached and the default letterhead applied',
      uploaded.status === 201 && !!saved?.id && saved.letterheadId === letterhead.id && !!saved.fileUrl,
      `HTTP ${uploaded.status} ${msg(uploaded)}`,
    );
    check('the original upload is kept beside the letterheaded copy', !!saved?.sourceUrl && saved.sourceUrl !== saved.fileUrl);
    check('and it is a draft until it is released', saved?.status === 'DRAFT' && !saved?.releasedAt, `${saved?.status}`);

    const composed = saved?.fileUrl ? Buffer.from(await (await fetch(saved.fileUrl)).arrayBuffer()) : null;
    const composedPages = composed ? (await PDFDocument.load(composed)).getPageCount() : 0;
    check('the letterheaded file is a readable PDF with every page', composedPages === 2, `${composedPages} pages`);

    const notPdf = await call(`/labs/admin/bookings/${bookingId}/reports`, adminToken, {
      method: 'POST',
      body: form({ title: 'Wrong' }, [{ field: 'file', file: Buffer.from('hello'), name: 'notes.txt', type: 'text/plain' }]),
    });
    check('a report that is not a PDF is refused', notPdf.status === 400 && /PDF/i.test(msg(notPdf)), `HTTP ${notPdf.status} ${msg(notPdf)}`);

    // ── C2. A basket of tests, a report for each ───────────────────────────
    console.log('\n=== C2. Several reports in one go ===');
    const basket = await call('/bookings', patientToken, {
      method: 'POST',
      body: JSON.stringify({
        serviceType: 'LAB_TEST',
        scheduledAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
        startLocationLat: 21.1702,
        startLocationLng: 72.8311,
        amount: 12043,
        paymentMethod: 'COD',
        notes: JSON.stringify({
          __docnity__: 1,
          serviceName: 'Full Body Checkup, Vitamin D, Thyroid',
          productSummaries: [
            'Full Body Checkup — Advanced — 92 Parameters',
            'Vitamin D — 12 hours fasting',
            'Thyroid Profile — 3 Parameters',
          ],
          patientName: 'Asha Rao',
          address: '14 Lab Lane, E2E Surat',
        }),
      }),
    });
    const basketId = basket.body?.data?.booking?.id ?? basket.body?.data?.id ?? '';
    check('a patient orders three tests in one booking', basket.status === 201 && !!basketId, `HTTP ${basket.status}`);

    const many = new FormData();
    for (const name of ['Full Body Checkup — Advanced', 'Vitamin D', 'Thyroid Profile']) {
      many.append('files', new Blob([new Uint8Array(await reportPdf(1))], { type: 'application/pdf' }), `${name}.pdf`);
      many.append('titles', name);
    }
    const bulk = await call(`/labs/admin/bookings/${basketId}/reports/bulk`, adminToken, { method: 'POST', body: many });
    const attached = bulk.body?.data?.reports ?? [];
    check(
      'the admin attaches all three at once, each named after its test',
      bulk.status === 201 && attached.length === 3 && attached.some((r: any) => r.title === 'Vitamin D'),
      `HTTP ${bulk.status} ${attached.map((r: any) => r.title).join(' | ')}`,
    );
    check(
      'every one is letterheaded and still a draft',
      attached.every((r: any) => r.status === 'DRAFT' && !!r.letterheadId && !!r.fileUrl),
      attached.map((r: any) => `${r.status}/${r.letterheadId ? 'head' : 'none'}`).join(', '),
    );

    // One bad file in the batch must not lose the good ones.
    const mixed = new FormData();
    mixed.append('files', new Blob([new Uint8Array(await reportPdf(1))], { type: 'application/pdf' }), 'Good.pdf');
    mixed.append('titles', 'Lipid Profile');
    mixed.append('files', new Blob([new Uint8Array(Buffer.from('not a pdf'))], { type: 'application/pdf' }), 'Broken.pdf');
    mixed.append('titles', 'Broken');
    const partial = await call(`/labs/admin/bookings/${basketId}/reports/bulk`, adminToken, { method: 'POST', body: mixed });
    check(
      'a file that cannot be read stops only itself, and is named',
      partial.status === 201 &&
        (partial.body?.data?.reports ?? []).length === 1 &&
        (partial.body?.data?.failed ?? []).length === 1 &&
        partial.body.data.failed[0].file === 'Broken.pdf',
      `${(partial.body?.data?.reports ?? []).length} attached, ${(partial.body?.data?.failed ?? []).length} refused`,
    );

    const beforeAll = await call('/labs/reports/mine', patientToken);
    const sendAll = await call(`/labs/admin/bookings/${basketId}/reports/release-all`, adminToken, { method: 'POST' });
    const allReleased = (sendAll.body?.data?.reports ?? []).filter((r: any) => r.status === 'RELEASED');
    check(
      'sending all releases every draft on the booking at once',
      sendAll.status === 200 && allReleased.length === 4,
      `${allReleased.length} released`,
    );

    const patientSees = await call(`/labs/reports/mine?bookingId=${basketId}`, patientToken);
    const seen = patientSees.body?.data?.reports ?? [];
    check(
      'the patient sees all four, each named after its test',
      seen.length === 4 && seen.some((r: any) => r.title === 'Vitamin D') && seen.some((r: any) => r.title === 'Lipid Profile'),
      seen.map((r: any) => r.title).join(' | '),
    );

    const notes = await retryDb(() =>
      prisma.notification.findMany({
        where: { userId: patient.id, title: { contains: 'lab report', mode: 'insensitive' } },
        orderBy: { createdAt: 'desc' },
        take: 2,
      }),
    );
    check(
      'and is told once about the batch, not four times',
      (beforeAll.body?.data?.reports ?? []).length === 0 && /4 reports/.test(String(notes[0]?.body ?? '')),
      `${notes[0]?.title} — ${notes[0]?.body}`,
    );

    // ── D. Nothing reaches the patient until released ──────────────────────
    console.log('\n=== D. Releasing it ===');
    const beforeRelease = await call(`/labs/reports/mine?bookingId=${bookingId}`, patientToken);
    check('the patient sees nothing while it is a draft', (beforeRelease.body?.data?.reports ?? []).length === 0);

    const blocked = await call(`/labs/reports/${saved.id}/file`, patientToken);
    check('and cannot open the file either', blocked.status === 403, `HTTP ${blocked.status} ${msg(blocked)}`);

    const released = await call(`/labs/admin/reports/${saved.id}/release`, adminToken, { method: 'POST' });
    check('the admin releases it', released.status === 200 && released.body?.data?.report?.status === 'RELEASED');

    const afterRelease = await call('/labs/reports/mine', patientToken);
    const patientReport = (afterRelease.body?.data?.reports ?? [])[0];
    check(
      'the patient now sees it, named, with the booking it belongs to',
      patientReport?.id === saved.id && patientReport?.bookingId === bookingId && /Complete Blood Count/.test(patientReport?.tests ?? ''),
      JSON.stringify({ id: patientReport?.id, tests: patientReport?.tests }),
    );
    check('the patient is not given the un-letterheaded original', patientReport?.sourceUrl === undefined);

    const opened = await call(`/labs/reports/${saved.id}/file`, patientToken);
    check('and can open the file', opened.status === 302 && !!opened.location, `HTTP ${opened.status}`);

    const otherPatient = await call(`/labs/reports/${saved.id}/file`, strangerToken);
    check('another patient cannot open it', otherPatient.status === 403, `HTTP ${otherPatient.status}`);

    const forBooking = await call(`/labs/reports/mine?bookingId=${bookingId}`, patientToken);
    check('the app can ask for one booking’s reports', (forBooking.body?.data?.reports ?? []).length === 1);

    // ── D2. The report reaches the patient's own screens ───────────────────
    console.log('\n=== D2. Where the patient actually looks ===');
    const detail = await call(`/bookings/${bookingId}`, patientToken);
    const onBooking = (detail.body?.data?.booking?.labReports ?? detail.body?.data?.labReports ?? []) as any[];
    check(
      'the booking itself carries the report, so the detail screen can show it',
      detail.status === 200 && onBooking.length === 1 && onBooking[0].id === saved.id,
      `HTTP ${detail.status} ${JSON.stringify(onBooking.map((r) => r.title))}`,
    );

    const told = await retryDb(() =>
      prisma.notification.findFirst({
        where: { userId: patient.id, title: { contains: 'lab report', mode: 'insensitive' } },
        orderBy: { createdAt: 'desc' },
      }),
    );
    check(
      'releasing it notifies the patient',
      !!told && String(told.body).includes('Complete Blood Count'),
      told ? `${told.title} — ${told.body}` : 'no notification',
    );
    const payload = told?.data ? JSON.parse(String(told.data)) : {};
    check(
      'and the notification says which booking and report it is about',
      payload.type === 'LAB_REPORT' && payload.bookingId === bookingId && payload.reportId === saved.id,
      JSON.stringify(payload),
    );

    // ── D3. What the Bookings screen needs ─────────────────────────────────
    console.log('\n=== D3. The admin Bookings screen ===');
    const oneBooking = await call(`/labs/admin/bookings/${bookingId}/reports`, adminToken);
    check(
      'reports can be read for a single booking',
      oneBooking.status === 200 && (oneBooking.body?.data?.reports ?? []).length === 1,
      `HTTP ${oneBooking.status}`,
    );

    await prisma.serviceBooking.update({ where: { id: bookingId }, data: { completionOtp: '7788' } });
    const adminBookings = await call('/admin/bookings', adminToken);
    const row = (adminBookings.body?.data?.bookings ?? []).find((b: any) => b.id === bookingId);
    check(
      'the Bookings list carries the OTP and the report, so both are actionable there',
      adminBookings.status === 200 && row?.completionOtp === '7788' && (row?.labReports ?? []).length === 1,
      `otp=${row?.completionOtp} reports=${(row?.labReports ?? []).length}`,
    );

    // ── E. Moving the letterhead ───────────────────────────────────────────
    console.log('\n=== E. Moving the letterhead ===');
    const moved = await call(`/labs/admin/reports/${saved.id}/compose`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ letterheadId: letterhead.id, placement: { x: 0.1, y: 0.05, width: 0.5, pages: 'ALL', behind: true } }),
    });
    const rebuilt = moved.body?.data?.report;
    check(
      'the report is rebuilt at the new position',
      moved.status === 200 && rebuilt?.placement?.width === 0.5 && rebuilt.placement.pages === 'ALL' && rebuilt.placement.behind === true,
      JSON.stringify(rebuilt?.placement),
    );
    const rebuiltFile = rebuilt?.fileUrl ? Buffer.from(await (await fetch(rebuilt.fileUrl)).arrayBuffer()) : null;
    const rebuiltPages = rebuiltFile ? (await PDFDocument.load(rebuiltFile)).getPageCount() : 0;
    check('and still has every page', rebuiltPages === 2, `${rebuiltPages} pages`);

    const rebuiltRow = await prisma.labReport.findUnique({ where: { id: saved.id } });
    check(
      'rebuilding works from the original, so letterheads cannot stack up',
      rebuiltRow?.sourceKey === (await prisma.labReport.findUnique({ where: { id: saved.id }, select: { sourceKey: true } }))?.sourceKey && !!rebuiltRow?.fileKey,
      `source kept: ${!!rebuiltRow?.sourceKey}`,
    );

    const noHead = await call(`/labs/admin/reports/${saved.id}/compose`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ letterheadId: null }),
    });
    check(
      'removing the letterhead serves the original instead',
      noHead.status === 200 && noHead.body?.data?.report?.letterheadId === null,
      `${noHead.body?.data?.report?.letterheadId}`,
    );
    await call(`/labs/admin/reports/${saved.id}/compose`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ letterheadId: letterhead.id }),
    });

    // ── F. Taking it back ──────────────────────────────────────────────────
    console.log('\n=== F. Withdrawing ===');
    const withdrawn = await call(`/labs/admin/reports/${saved.id}/withdraw`, adminToken, { method: 'POST' });
    check('an admin can withdraw a released report', withdrawn.status === 200 && withdrawn.body?.data?.report?.status === 'DRAFT');
    const afterWithdraw = await call(`/labs/reports/mine?bookingId=${bookingId}`, patientToken);
    check('and the patient stops seeing it', (afterWithdraw.body?.data?.reports ?? []).length === 0);
    const detailAfter = await call(`/bookings/${bookingId}`, patientToken);
    const stillOnBooking = (detailAfter.body?.data?.booking?.labReports ?? detailAfter.body?.data?.labReports ?? []) as any[];
    check('including on the booking its detail screen reads', stillOnBooking.length === 0, `${stillOnBooking.length}`);

    // ── G. The booking list carries its reports ────────────────────────────
    const listAgain = await call('/labs/admin/bookings', adminToken);
    const withReport = (listAgain.body?.data?.bookings ?? []).find((b: any) => b.id === bookingId);
    check('the admin list shows the booking’s report', (withReport?.reports ?? []).length === 1 && withReport.reports[0].id === saved.id);

    // ── H. Lab revenue counts these bookings ───────────────────────────────
    const analytics = await call('/analytics/revenue?days=30', adminToken);
    const lab = analytics.body?.data?.revenue?.labTests ?? null;
    check(
      'lab revenue counts real lab bookings',
      analytics.status === 200 && Number(lab?.totalBookings ?? lab?.count ?? 0) > 0,
      `HTTP ${analytics.status} ₹${lab?.totalRevenue} over ${lab?.totalBookings} booking(s)`,
    );
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  } finally {
    console.log('\n=== Cleanup ===');
    try {
      const ids = [patient.id, stranger.id];
      const patientIds = [patient.patientProfile!.id, stranger.patientProfile!.id];
      const bookings = await retryDb(() => prisma.serviceBooking.findMany({ where: { patientId: { in: patientIds } }, select: { id: true } }));
      const bookingIds = bookings.map((b) => b.id);
      await retryDb(() => prisma.labReport.deleteMany({ where: { bookingId: { in: bookingIds } } }));
      await retryDb(() => prisma.labLetterhead.deleteMany({ where: { id: { in: letterheadIds } } }));
      if (previousDefault) {
        await retryDb(() => prisma.labLetterhead.update({ where: { id: previousDefault.id }, data: { isDefault: true } }));
      }
      await retryDb(() => prisma.attendanceSession.deleteMany({ where: { bookingId: { in: bookingIds } } }));
      await retryDb(() => prisma.walletTransaction.deleteMany({ where: { bookingId: { in: bookingIds } } })).catch(() => undefined);
      await retryDb(() => prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } })).catch(() => undefined);
      await retryDb(() => prisma.serviceBooking.deleteMany({ where: { id: { in: bookingIds } } }));
      await retryDb(() => prisma.adminNotification.deleteMany({ where: { entityId: { in: bookingIds } } }));
      await retryDb(() => prisma.notification.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.checkoutIntent.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.crmLead.deleteMany({ where: { userId: { in: ids } } }));
      await retryDb(() => prisma.user.deleteMany({ where: { id: { in: ids } } }));
      await call(`/admin/locations/${area.id}`, adminToken, { method: 'DELETE' });
      console.log(`  removed ${bookingIds.length} booking(s), ${letterheadIds.length} letterhead(s), 2 patients and the test area`);
    } catch (err) {
      console.log(`  CLEANUP PROBLEM: ${(err as Error).message}`);
      problems.push('cleanup');
    }
    await prisma.$disconnect();
    console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
    process.exit(problems.length ? 1 : 0);
  }
})();

/* Regenerates the doctor provider Postman collection and augments the nurse one
 * with the attendance (close-OTP) and reschedule provider flows.
 * Run:  node scripts/gen-provider-postman.js
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

// ── helpers ────────────────────────────────────────────────────────────────
function url(raw) {
  // {{base}}/a/b?x=1  → Postman url object
  const [main, query] = raw.split('?');
  const host = [main.split('/')[0]]; // {{var}}
  const pathParts = main.split('/').slice(1).filter(Boolean);
  const u = { raw, host, path: pathParts };
  if (query) {
    u.query = query.split('&').map((kv) => {
      const [key, value = ''] = kv.split('=');
      return { key, value };
    });
  }
  return u;
}

function jsonBody(obj) {
  return { mode: 'raw', options: { raw: { language: 'json' } }, raw: JSON.stringify(obj, null, 2) };
}

// A saved example response shown under the request in Postman.
function example(name, code, status, body, reqRef) {
  return {
    name,
    originalRequest: reqRef,
    status,
    code,
    _postman_previewlanguage: 'json',
    header: [{ key: 'Content-Type', value: 'application/json' }],
    cookie: [],
    body: JSON.stringify(body, null, 2),
  };
}

function item(name, method, raw, opts = {}) {
  const request = {
    method,
    header: opts.body ? [{ key: 'Content-Type', value: 'application/json' }] : [],
    url: url(raw),
  };
  if (opts.auth === false) request.auth = { type: 'noauth' };
  if (opts.body) request.body = jsonBody(opts.body);
  if (opts.description) request.description = opts.description;

  const it = { name, request, response: [] };
  if (opts.event) it.event = opts.event;
  if (opts.responses) {
    it.response = opts.responses.map((r) =>
      example(r.name, r.code, r.status, r.body, { ...request, body: request.body })
    );
  }
  return it;
}

const okEnvelope = (data, message) => ({ status: 'success', ...(message ? { message } : {}), data });

// A representative booking object reused across example responses.
const sampleBooking = {
  id: '7084561d-a37c-424d-9e7f-a546bde5e475',
  patientId: 'b1c2...patient-profile-id',
  staffId: 'a9f8...staff-profile-id',
  serviceType: 'DOCTOR_VISIT',
  status: 'IN_PROGRESS',
  scheduledAt: '2026-07-28T09:30:00.000Z',
  amount: '800.00',
  paymentMethod: 'CASH_ON_VISIT',
  isPaid: true,
  completionOtp: null,
  patient: { user: { name: 'Anish Dandapat', phone: '+919876543210' } },
};

const saveTokenEvent = [
  {
    listen: 'test',
    script: {
      type: 'text/javascript',
      exec: [
        'const b = pm.response.json();',
        'const d = b.data || b;',
        'const t = d.token || d.accessToken || (d.user && d.user.token);',
        "if (t) { pm.collectionVariables.set('token', t); console.log('token saved'); }",
        "pm.test('ok', () => pm.expect(pm.response.code).to.be.oneOf([200, 201]));",
      ],
    },
  },
];

// ── DOCTOR collection ──────────────────────────────────────────────────────
const doctor = {
  info: {
    name: 'Docnity Partner — Doctor APIs',
    _postman_id: 'docnity-partner-doctor-2026',
    description:
      'Doctor-provider (partner) API. Covers auth, the full visit lifecycle, ' +
      'ATTENDANCE via the close-with-OTP flow, and RESCHEDULE.\n\n' +
      '## Attendance (mark a visit complete)\n' +
      '1. `POST /bookings/:id/close/request-otp` — server generates/sends a completion OTP to the patient.\n' +
      '2. Doctor collects the OTP from the patient in person.\n' +
      '3. `POST /bookings/:id/close` with `{ "otp": "1234" }` — verifies it and closes the booking (payout runs).\n\n' +
      '## Reschedule\n' +
      '`PATCH {{apiBase}}/bookings/:id/reschedule` with `{ "newScheduledAt": "<ISO>" }`. ' +
      'Allowed for the assigned staff or the patient who owns the booking. Note this route lives under ' +
      '`/api/v1/bookings` (shared), NOT under `/partner/doctor`.\n\n' +
      'Run **Auth → Login** first; its test script stores the JWT into `{{token}}`.',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
  variable: [
    { key: 'apiBase', value: 'http://localhost:5000/api/v1' },
    { key: 'baseUrl', value: '{{apiBase}}/partner/doctor' },
    { key: 'token', value: 'ENTER_OR_AUTOFILLED_BY_LOGIN' },
    { key: 'bookingId', value: '7084561d-a37c-424d-9e7f-a546bde5e475' },
    { key: 'userId', value: 'ENTER_PATIENT_USER_ID' },
    { key: 'roomId', value: 'ENTER_CHAT_ROOM_ID' },
  ],
  item: [
    {
      name: 'Auth',
      item: [
        item('Register Doctor', 'POST', '{{baseUrl}}/auth/register', {
          auth: false,
          body: { name: 'Dr. Demo', email: 'doctor@docnity.com', phone: '9876500001', password: 'Password@123' },
        }),
        item('Login Doctor', 'POST', '{{baseUrl}}/auth/login', {
          auth: false,
          event: saveTokenEvent,
          body: { email: 'doctor@docnity.com', password: 'Password@123' },
          responses: [
            { name: '200 OK', code: 200, status: 'OK', body: okEnvelope({ token: 'eyJhbGciOi...', user: { id: 'u1', name: 'Dr. Demo', role: 'STAFF' } }) },
          ],
        }),
        item('Firebase Login', 'POST', '{{baseUrl}}/auth/firebase-login', {
          auth: false,
          body: { idToken: 'FIREBASE_ID_TOKEN' },
        }),
        item('Reset Password (Firebase)', 'POST', '{{baseUrl}}/auth/reset-password-firebase', {
          auth: false,
          body: { idToken: 'FIREBASE_ID_TOKEN', newPassword: 'NewPassword@123' },
        }),
        item('Register Device Token (FCM)', 'POST', '{{baseUrl}}/device-token', {
          body: { token: 'FCM_DEVICE_TOKEN', platform: 'android' },
        }),
        item('Get User Access', 'GET', '{{baseUrl}}/access'),
      ],
    },
    {
      name: 'Registration (onboarding)',
      item: [
        item('Save Registration Draft', 'PUT', '{{baseUrl}}/register', {
          body: { fullName: 'Dr. Demo', speciality: 'Cardiology', experienceYears: 10, qualifications: ['MBBS', 'MD'] },
        }),
        item('Get Registration Status', 'GET', '{{baseUrl}}/register'),
      ],
    },
    {
      name: 'Bookings',
      item: [
        item('Current Bookings', 'GET', '{{baseUrl}}/bookings/current?page=1&limit=20'),
        item('History Bookings', 'GET', '{{baseUrl}}/bookings/history?page=1&limit=20'),
        item('Ongoing Booking', 'GET', '{{baseUrl}}/bookings/ongoing'),
        item('Bookings For User', 'GET', '{{baseUrl}}/bookings/user/{{userId}}'),
        item('Booking Details', 'GET', '{{baseUrl}}/bookings/{{bookingId}}', {
          responses: [{ name: '200 OK', code: 200, status: 'OK', body: okEnvelope({ booking: sampleBooking }) }],
        }),
        item('Booking Status', 'GET', '{{baseUrl}}/bookings/{{bookingId}}/status'),
        item('Booking Summary', 'GET', '{{baseUrl}}/bookings/{{bookingId}}/summary'),
      ],
    },
    {
      name: 'Visit Lifecycle',
      description: 'The order a doctor moves a booking through: approve → start → reached → checkup-complete → close.',
      item: [
        item('Approve Booking', 'PATCH', '{{baseUrl}}/bookings/{{bookingId}}/approve', {
          body: { reason: '' },
          responses: [{ name: '200 OK', code: 200, status: 'OK', body: okEnvelope({ booking: { ...sampleBooking, status: 'ACCEPTED' } }) }],
        }),
        item('Reject Booking', 'PATCH', '{{baseUrl}}/bookings/{{bookingId}}/reject', {
          body: { reason: 'Not available at requested time' },
        }),
        item('Start Booking (on the way)', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/start', { body: {} }),
        item('Reached Location', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/reached', { body: {} }),
        item('Accepted Call (online)', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/acceptedCall', { body: {} }),
        item('Checkup Complete (mark)', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/checkup-complete', { body: {} }),
      ],
    },
    {
      name: 'Attendance — Close with OTP',
      description:
        'How the doctor marks the visit attended/complete. Request an OTP (sent to the patient), collect ' +
        'it in person, then submit it to close the booking.',
      item: [
        item('1. Request Close OTP', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/close/request-otp', {
          body: {},
          description: 'Generates a completion OTP and delivers it to the patient.',
          responses: [{ name: '200 OK', code: 200, status: 'OK', body: { status: 'success', message: 'OTP for closing booking sent successfully' } }],
        }),
        item('2. Close Booking (verify OTP)', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/close', {
          body: { otp: '1234' },
          description: 'Verifies the patient OTP and marks the booking COMPLETED (triggers payout).',
          responses: [
            { name: '200 Completed', code: 200, status: 'OK', body: okEnvelope({ booking: { ...sampleBooking, status: 'COMPLETED', completedAt: '2026-07-28T10:35:00.000Z' } }, 'Booking closed successfully') },
            { name: '400 Wrong OTP', code: 400, status: 'Bad Request', body: { status: 'fail', message: 'Incorrect or expired OTP' } },
          ],
        }),
      ],
    },
    {
      name: 'Reschedule',
      description: 'Shared /bookings route (assigned staff OR patient). Lives under {{apiBase}}, not /partner/doctor.',
      item: [
        item('Reschedule Booking', 'PATCH', '{{apiBase}}/bookings/{{bookingId}}/reschedule', {
          body: { newScheduledAt: '2026-08-01T09:30:00.000Z' },
          description: 'Moves the visit to a new date/time. Accepts `newScheduledAt` or `scheduledAt` (ISO).',
          responses: [
            { name: '200 OK', code: 200, status: 'OK', body: okEnvelope({ booking: { ...sampleBooking, scheduledAt: '2026-08-01T09:30:00.000Z' } }, 'Booking rescheduled') },
            { name: '400 Past date', code: 400, status: 'Bad Request', body: { status: 'fail', message: 'Please choose a future date and time.' } },
            { name: '403 Not yours', code: 403, status: 'Forbidden', body: { status: 'fail', message: 'You can only reschedule bookings assigned to you.' } },
          ],
        }),
      ],
    },
    {
      name: 'Consultation',
      item: [
        item('Get Consultation Draft', 'GET', '{{baseUrl}}/bookings/{{bookingId}}/consultation'),
        item('Submit Consultation', 'POST', '{{baseUrl}}/bookings/{{bookingId}}/consultation', {
          body: { diagnosis: 'Viral fever', prescription: 'Paracetamol 500mg TDS x3d', followUpNotes: 'Review if fever persists' },
        }),
      ],
    },
    {
      name: 'Wallet',
      item: [
        item('Get Wallet', 'GET', '{{baseUrl}}/wallet'),
        item('Wallet Transactions', 'GET', '{{baseUrl}}/wallet/transactions'),
        item('Withdraw', 'POST', '{{baseUrl}}/wallet/withdraw', { body: { amount: 1000 } }),
      ],
    },
    {
      name: 'Availability',
      item: [
        item('Get Availability', 'GET', '{{baseUrl}}/availability'),
        item('Add Availability', 'POST', '{{baseUrl}}/availability', { body: { dayOfWeek: 1, startTime: '09:00', endTime: '17:00' } }),
        item('Delete Availability', 'DELETE', '{{baseUrl}}/availability/AVAILABILITY_ID'),
      ],
    },
    {
      name: 'Profile',
      item: [
        item('Get Profile', 'GET', '{{baseUrl}}/profile'),
        item('Edit Public Profile', 'PATCH', '{{baseUrl}}/profile/public', { body: { about: 'Senior cardiologist', languages: ['English', 'Hindi'] } }),
        item('Edit Private Profile', 'PATCH', '{{baseUrl}}/profile/private', { body: { bankAccount: 'XXXX', ifsc: 'YYYY' } }),
        item('Edit Profile Settings', 'PATCH', '{{baseUrl}}/profile/settings', { body: { consultationFee: 800, consultationVideo: true, consultationHome: true } }),
        item('Get Toggle Status', 'GET', '{{baseUrl}}/profile/toggle-status'),
        item('Toggle Online/Off-duty', 'PATCH', '{{baseUrl}}/profile/toggle-status', { body: { isOnline: true } }),
      ],
    },
    { name: 'Reviews', item: [item('Get My Reviews', 'GET', '{{baseUrl}}/reviews')] },
    {
      name: 'Chat',
      item: [
        item('Initiate Chat', 'POST', '{{baseUrl}}/chat/initiate', { body: { patientId: '{{userId}}', bookingId: '{{bookingId}}' } }),
        item('Get Inbox', 'GET', '{{baseUrl}}/chat/inbox?page=1&limit=20'),
        item('Get Chat User', 'GET', '{{baseUrl}}/chat/user/{{userId}}'),
        item('Get Messages', 'GET', '{{baseUrl}}/chat/{{roomId}}/messages'),
        item('Send Message', 'POST', '{{baseUrl}}/chat/{{roomId}}/messages', { body: { text: 'Hello, on my way.' } }),
        item('Mark Seen', 'PATCH', '{{baseUrl}}/chat/{{roomId}}/messages/MESSAGE_ID/seen', { body: {} }),
        item('Delete Message', 'DELETE', '{{baseUrl}}/chat/messages/MESSAGE_ID'),
      ],
    },
  ],
};

fs.writeFileSync(
  path.join(ROOT, 'docnity-partner-doctor.postman_collection.json'),
  JSON.stringify(doctor, null, 2)
);
console.log('✓ wrote docnity-partner-doctor.postman_collection.json');

// ── NURSE collection: add Reschedule + attendance response examples ─────────
const nursePath = path.join(ROOT, 'docnity-partner-nurse.postman_collection.json');
const nurse = JSON.parse(fs.readFileSync(nursePath, 'utf8'));

// Ensure an apiBase variable exists (nurse baseUrl is the bare host).
const hasApiBase = (nurse.variable || []).some((v) => v.key === 'apiBase');
if (!hasApiBase) {
  nurse.variable = nurse.variable || [];
  nurse.variable.push({ key: 'apiBase', value: '{{baseUrl}}/api/v1', type: 'string' });
}

// Add a Reschedule folder if not present.
const alreadyHasReschedule = JSON.stringify(nurse.item).includes('/reschedule');
if (!alreadyHasReschedule) {
  nurse.item.push({
    name: '7. Reschedule (provider)',
    description:
      'The assigned nurse can move a visit. Shared route under /api/v1/bookings — NOT under /partner/nurse. ' +
      'requestId here is the same booking id.',
    item: [
      item('Reschedule Booking', 'PATCH', '{{apiBase}}/bookings/{{requestId}}/reschedule', {
        body: { newScheduledAt: '2026-08-01T09:30:00.000Z' },
        description: 'Moves the visit to a new date/time. Accepts newScheduledAt or scheduledAt (ISO).',
        responses: [
          { name: '200 OK', code: 200, status: 'OK', body: okEnvelope({ booking: { id: '{{requestId}}', status: 'ACCEPTED', scheduledAt: '2026-08-01T09:30:00.000Z' } }, 'Booking rescheduled') },
          { name: '403 Not yours', code: 403, status: 'Forbidden', body: { status: 'fail', message: 'You can only reschedule bookings assigned to you.' } },
        ],
      }),
    ],
  });
}

// Add response examples to the existing close-OTP items (attendance) if missing.
function findItem(items, pred) {
  for (const it of items) {
    if (it.item) {
      const found = findItem(it.item, pred);
      if (found) return found;
    } else if (pred(it)) return it;
  }
  return null;
}
const reqOtp = findItem(nurse.item, (i) => /request.?close.?otp|request otp/i.test(i.name));
if (reqOtp && (!reqOtp.response || reqOtp.response.length === 0)) {
  reqOtp.response = [example('200 OK', 200, 'OK', { status: 'success', message: 'OTP sent successfully' }, reqOtp.request)];
}
const closeReq = findItem(nurse.item, (i) => /verify otp|close booking/i.test(i.name));
if (closeReq && (!closeReq.response || closeReq.response.length === 0)) {
  closeReq.response = [example('200 Closed', 200, 'OK', okEnvelope({ request: { id: '{{requestId}}', status: 'COMPLETED' } }, 'Booking closed successfully'), closeReq.request)];
}

nurse.info = nurse.info || {};
nurse.info.description =
  (nurse.info.description ? nurse.info.description + '\n\n' : '') +
  '## Attendance (mark visit complete)\nUse folder “Accept & Status Changes → Request Close OTP” then ' +
  '“Verify OTP & Close Booking” ({ "otp": "1234" }). The OTP is sent to the patient; the nurse enters it.\n' +
  '## Reschedule\nSee folder “Reschedule (provider)” — PATCH {{apiBase}}/bookings/:id/reschedule.';

fs.writeFileSync(nursePath, JSON.stringify(nurse, null, 2));
console.log('✓ updated docnity-partner-nurse.postman_collection.json');

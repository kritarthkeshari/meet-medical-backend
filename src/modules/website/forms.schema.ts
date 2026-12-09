import { z } from 'zod';

const text = (max = 200) => z.string().trim().min(1).max(max);
const optional = (max = 200) => z.string().trim().max(max).optional();
const email = z.string().trim().toLowerCase().email().max(254);
export const formPhone = z.string().trim().transform(value => {
  const digits = value.replace(/[\s()+-]/g, '');
  return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
}).pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid Indian mobile number.'));
const page = z.string().trim().max(500).regex(/^\/(?!\/)[^?#]*$/, 'Provide a website path without query parameters.');
const optionalEmail = z.union([email, z.literal('')]).optional().transform(value => value || undefined);
const optionalPhone = z.union([formPhone, z.literal('')]).optional().transform(value => value || undefined);
export const contactTopics = ['AREA_SERVICE', 'GENERAL', 'CORPORATE'] as const;
const topic = z.enum(contactTopics).optional();
// Optional map pin from the contact form ("Choose on map"), sent as decimal strings.
const coordinate = (limit: number) => z.string().trim().regex(/^-?\d{1,3}(\.\d{1,8})?$/, 'Enter a valid coordinate.')
  .refine(value => Math.abs(Number(value)) <= limit, 'Coordinate out of range.').optional();
const pinned = (data: Record<string, unknown>) => !data.latitude === !data.longitude;
const pinMessage = { message: 'Provide both latitude and longitude.', path: ['latitude'] };
const reachable = (keys: [string, string]) => (data: Record<string, unknown>) => Boolean(data[keys[0]] || data[keys[1]]);
const reachMessage = { message: 'Provide a phone number or email.', path: ['phone'] };
const common = { requestId: z.string().uuid(), sourcePage: page, source: text(80), website: z.string().max(200).optional() };
export const submissionBody = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('CLINICIAN'), data: z.object({
    name: text(), phone: formPhone, email, role: text(), councilNumber: optional(),
    experience: text(), city: text(), availability: text(), notes: optional(5000),
  }).strict() }).strict(),
  // Contact-us corporate enquiries: only name, a way to reach them and city are
  // required; company, team size and service interest are optional extras.
  z.object({ ...common, kind: z.literal('CORPORATE'), data: z.object({
    topic, name: text(), workEmail: optionalEmail, phone: optionalPhone, company: optional(),
    teamSize: optional(), interest: optional(), city: text(), message: optional(5000),
  }).strict().refine(reachable(['phone', 'workEmail']), reachMessage) }).strict(),
  z.object({ ...common, kind: z.literal('PARTNER'), data: z.object({
    orgName: text(), orgType: text(), contactPerson: text(), designation: text(),
    email, phone: formPhone, city: text(), monthlyVolume: text(), message: optional(5000),
  }).strict() }).strict(),
  // Callback / general contact: the FAQ widget sends just a phone; the contact page
  // adds name, city, topic and a message. Phone or email must be present.
  z.object({ ...common, kind: z.literal('CALLBACK'), data: z.object({
    topic, name: optional(), phone: optionalPhone, email: optionalEmail, city: optional(), message: optional(5000),
    latitude: coordinate(90), longitude: coordinate(180),
  }).strict().refine(reachable(['phone', 'email']), reachMessage).refine(pinned, pinMessage) }).strict(),
  z.object({ ...common, kind: z.literal('MEMBERSHIP'), data: z.object({
    contact: z.union([email, formPhone]),
  }).strict() }).strict(),
]);
export const captureSubmissionSchema = z.object({ body: submissionBody });
export const newsletterBody = z.object({ email, source: text(80), sourcePage: page, consent: z.literal(true), website: z.string().max(200).optional() }).strict();
export const captureNewsletterSchema = z.object({ body: newsletterBody });
export const listFormsSchema = z.object({ query: z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  kind: z.enum(['CLINICIAN', 'CORPORATE', 'PARTNER', 'CALLBACK', 'MEMBERSHIP']).optional(),
  topic: z.enum(contactTopics).optional(),
  status: z.enum(['NEW', 'IN_REVIEW', 'CONTACTED', 'CLOSED', 'SPAM']).optional(),
  active: z.enum(['true', 'false']).optional(),
}) });
export const formIdSchema = z.object({ params: z.object({ id: z.string().uuid() }) });
export const updateSubmissionSchema = formIdSchema.extend({ body: z.object({
  status: z.enum(['NEW', 'IN_REVIEW', 'CONTACTED', 'CLOSED', 'SPAM']).optional(),
  adminNotes: z.string().trim().max(10000).optional(),
}).strict().refine(data => Object.keys(data).length > 0, 'Provide a status or note.') });
export const updateNewsletterSchema = formIdSchema.extend({ body: z.object({ active: z.boolean() }).strict() });
export const unsubscribeSchema = z.object({ body: z.object({ token: z.string().uuid() }).strict() });

import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../utils/prisma';
import { ConflictError, NotFoundError } from '../../utils/errors';
import { submissionBody, newsletterBody, listFormsSchema } from './forms.schema';

export async function captureSubmission(input: z.infer<typeof submissionBody>) {
  const { requestId, website, ...payload } = input;
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const data = input.data;
  // Most contact fields are optional now, so read them loosely and store null when absent.
  const fields = data as Record<string, string | undefined>;
  const contact = fields.contact ?? null;
  const name = fields.name || fields.contactPerson || null;
  const email = fields.email || fields.workEmail || (contact?.includes('@') ? contact : null);
  const phone = fields.phone || (contact && !contact.includes('@') ? contact : null);
  const organization = fields.company || fields.orgName || null;
  try {
    const saved = await prisma.websiteSubmission.create({ data: {
      requestId, fingerprint, kind: input.kind, name, email, phone, organization,
      sourcePage: input.sourcePage, source: input.source, data: data as Prisma.InputJsonValue,
    }, select: { id: true } });
    return saved;
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
    const prior = await prisma.websiteSubmission.findUnique({ where: { requestId }, select: { id: true, fingerprint: true } });
    if (!prior || prior.fingerprint !== fingerprint) throw new ConflictError('This request was already used. Please submit again.');
    return { id: prior.id };
  }
}

export async function captureNewsletter(input: z.infer<typeof newsletterBody>) {
  await prisma.$transaction(async tx => {
    const subscriber = await tx.newsletterSubscriber.upsert({
      where: { email: input.email },
      create: { email: input.email },
      update: { active: true, consentAt: new Date() },
      select: { id: true },
    });
    await tx.newsletterSignupSource.upsert({
      where: { subscriberId_source_sourcePage: { subscriberId: subscriber.id, source: input.source, sourcePage: input.sourcePage } },
      create: { subscriberId: subscriber.id, source: input.source, sourcePage: input.sourcePage }, update: {},
    });
  });
}

type Query = z.infer<typeof listFormsSchema>['query'];
export async function listSubmissions(query: Query) {
  const where: Prisma.WebsiteSubmissionWhereInput = {
    ...(query.kind && { kind: query.kind }), ...(query.status && { status: query.status }),
    // Contact-us topic (area request, general question, corporate) lives in the JSON data.
    ...(query.topic && { data: { path: ['topic'], equals: query.topic } }),
    ...(query.search && { OR: ['name', 'email', 'phone', 'organization'].map(field => ({ [field]: { contains: query.search, mode: 'insensitive' } })) }),
  };
  const [items, total] = await prisma.$transaction([
    prisma.websiteSubmission.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.limit, take: query.limit,
      select: { id: true, kind: true, status: true, name: true, email: true, phone: true, organization: true, source: true, sourcePage: true, createdAt: true, data: true } }),
    prisma.websiteSubmission.count({ where }),
  ]);
  // The list needs only the topic and city from data, not the whole form body.
  const rows = items.map(({ data, ...item }) => {
    const fields = (data ?? {}) as Record<string, unknown>;
    return { ...item, topic: typeof fields.topic === 'string' ? fields.topic : null, city: typeof fields.city === 'string' ? fields.city : null };
  });
  return { items: rows, total, page: query.page, limit: query.limit };
}

export async function getSubmission(id: string) {
  const item = await prisma.websiteSubmission.findUnique({ where: { id } });
  if (!item) throw new NotFoundError('Submission not found.');
  const { fingerprint, requestId, ...publicItem } = item;
  return publicItem;
}

export async function updateSubmission(id: string, patch: { status?: 'NEW' | 'IN_REVIEW' | 'CONTACTED' | 'CLOSED' | 'SPAM'; adminNotes?: string }) {
  await getSubmission(id);
  await prisma.websiteSubmission.update({ where: { id }, data: patch });
  return getSubmission(id);
}

export async function listSubscribers(query: Query) {
  const where: Prisma.NewsletterSubscriberWhereInput = {
    ...(query.active !== undefined && { active: query.active === 'true' }),
    ...(query.search && { email: { contains: query.search, mode: 'insensitive' } }),
  };
  const [items, total] = await prisma.$transaction([
    prisma.newsletterSubscriber.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.limit, take: query.limit,
      select: { id: true, email: true, active: true, consentAt: true, createdAt: true, sources: { select: { source: true, sourcePage: true, createdAt: true } } } }),
    prisma.newsletterSubscriber.count({ where }),
  ]);
  return { items, total, page: query.page, limit: query.limit };
}

export async function setSubscriberActive(id: string, active: boolean) {
  const result = await prisma.newsletterSubscriber.updateMany({ where: { id }, data: { active } });
  if (!result.count) throw new NotFoundError('Subscriber not found.');
}

export async function unsubscribe(token: string) {
  await prisma.newsletterSubscriber.updateMany({ where: { unsubscribeToken: token }, data: { active: false } });
}

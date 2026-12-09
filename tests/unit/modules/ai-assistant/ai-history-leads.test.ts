/**
 * Retry-safe sends, insights and AI-chat leads. The database and the CRM are
 * in-memory fakes, so nothing touches a real database.
 */
type Row = Record<string, any>;
const db = { conversations: [] as Row[], messages: [] as Row[] };
let nextId = 1;

jest.mock('../../../../src/utils/prisma', () => {
  const ownerOf = (conversationId: string) => db.conversations.find((c) => c.id === conversationId)?.userId;
  const aiMessage = {
    count: jest.fn(async () => 0),
    findMany: jest.fn(async ({ where }: any) => db.messages.filter((m) => m.conversationId === where.conversationId).reverse()),
    findFirst: jest.fn(async ({ where }: any) => {
      const m = db.messages.find((r) =>
        (where.clientMessageId === undefined || r.clientMessageId === where.clientMessageId)
        && (where.replyToId === undefined || r.replyToId === where.replyToId)
        && (where.role === undefined || r.role === where.role)
        && (!where.conversation || ownerOf(r.conversationId) === where.conversation.userId));
      if (!m) return null;
      const c = db.conversations.find((x) => x.id === m.conversationId);
      return { ...m, conversation: { title: c?.title ?? null } };
    }),
    create: jest.fn(async ({ data }: any) => {
      if (data.clientMessageId && db.messages.some((m) => m.clientMessageId === data.clientMessageId)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
      const row = { id: `m${nextId++}`, suggestions: null, followUps: null, sources: null, caution: null, grounded: null, ...data };
      db.messages.push(row);
      return row;
    }),
  };
  const aiConversation = {
    findFirst: jest.fn(async ({ where }: any) => db.conversations.find((c) => c.id === where.id && c.userId === where.userId) ?? null),
    create: jest.fn(async ({ data }: any) => { const c = { id: `c${nextId++}`, leadId: null, ...data }; db.conversations.push(c); return c; }),
    update: jest.fn(async ({ where, data }: any) => {
      const c = db.conversations.find((x) => x.id === where.id)!;
      for (const [k, v] of Object.entries(data)) if (k !== 'messageCount') c[k] = v;
      return c;
    }),
  };
  const client = {
    aiMessage, aiConversation,
    patientProfile: { findUnique: jest.fn(async () => null) },
    $transaction: jest.fn(async (fn: any) => fn({ aiMessage, aiConversation })),
  };
  return { __esModule: true, default: client, prisma: client };
});

const raiseLead = jest.fn(async (_input: any) => ({ lead: { id: 'lead-1' }, created: true }));
jest.mock('../../../../src/modules/crm/lead-capture.service', () => ({ raiseLead: (input: any) => raiseLead(input) }));

import { ChatService } from '../../../../src/modules/ai-assistant/ai.chat.service';
import { DEFAULT_SETTINGS, type AiSettings } from '../../../../src/modules/ai-assistant/ai.settings';
import { GeminiClient, type Fetch } from '../../../../src/modules/ai-assistant/gemini.client';
import { mergeInsights, parseInsights, serviceTypeFor } from '../../../../src/modules/ai-assistant/ai.insights';
import type { CatalogService } from '../../../../src/modules/ai-assistant/ai.catalog';

const catalog: CatalogService[] = [
  { ref: 'S1', kind: 'SPECIALITY', id: 'spec-gp', name: 'General Physician', category: 'Doctor Consultation' },
];

const answer = (payload: Record<string, unknown>) => new Response(JSON.stringify({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ topic: 'HEALTH', followUps: [], suggestedServices: [], usedSources: [], ...payload }) }] } }],
}), { status: 200 });

function chat(responses: Response[], settings: Partial<AiSettings> = {}) {
  let requests = 0;
  const fetch: Fetch = async () => { requests++; const r = responses.shift(); if (!r) throw new Error('unexpected request'); return r; };
  const client = new GeminiClient({ apiKey: 't', fetch, retryDelayMs: 0, fallbackModels: [] });
  const service = new ChatService({
    client,
    store: { search: jest.fn(), hasKnowledge: async () => false },
    catalog: async () => catalog,
    settings: async () => ({ ...DEFAULT_SETTINGS, ...settings }),
  });
  return { service, requests: () => requests };
}

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => { db.conversations = []; db.messages = []; raiseLead.mockClear(); });

describe('retry-safe sends', () => {
  it('answers a repeated message once and returns the stored answer', async () => {
    const { service, requests } = chat([answer({ stage: 'CLARIFYING', reply: 'How long have you had the fever?' })]);
    const first = await service.reply({ userId: 'u1', message: 'I have a fever', clientMessageId: 'msg-abc-123' });
    const again = await service.reply({ userId: 'u1', message: 'I have a fever', clientMessageId: 'msg-abc-123' });
    expect(requests()).toBe(1);
    expect(again).toMatchObject({ reply: first.reply, conversationId: first.conversationId, replayed: true, stage: 'CLARIFYING' });
    expect(db.messages.filter((m) => m.role === 'USER')).toHaveLength(1);
  });

  it('waits for a send that is still being answered instead of asking twice', async () => {
    const { service, requests } = chat([answer({ stage: 'INFO', reply: 'Rest well.' })]);
    const [a, b] = await Promise.all([
      service.reply({ userId: 'u1', message: 'tips for a cold', clientMessageId: 'msg-same-1' }),
      service.reply({ userId: 'u1', message: 'tips for a cold', clientMessageId: 'msg-same-1' }),
    ]);
    expect(requests()).toBe(1);
    expect(a.messageId).toBe(b.messageId);
  });

  it("never returns another patient's answer for the same id", async () => {
    const { service, requests } = chat([answer({ stage: 'INFO', reply: 'A.' }), answer({ stage: 'INFO', reply: 'B.' })]);
    await service.reply({ userId: 'u1', message: 'tips for a cold', clientMessageId: 'msg-shared-9' });
    // The unique id clashes in storage, so the second patient gets an error, not u1's answer.
    await expect(service.reply({ userId: 'u2', message: 'tips for a cold', clientMessageId: 'msg-shared-9' })).rejects.toBeTruthy();
    expect(requests()).toBe(2);
  });

  it('stores the caution separately from the answer text', async () => {
    const { service } = chat([answer({ stage: 'INFO', reply: 'Warm fluids help.' })]);
    await service.reply({ userId: 'u1', message: 'is ginger tea good for a cough', clientMessageId: 'msg-caution-1' });
    const stored = db.messages.find((m) => m.role === 'ASSISTANT')!;
    expect(stored.content).toBe('Warm fluids help.');
    expect(stored.caution).toBe(DEFAULT_SETTINGS.cautionMessage);
    expect(stored.grounded).toBe(false);
  });
});

describe('insights and leads', () => {
  it('keeps what the patient said across the conversation', async () => {
    const { service } = chat([
      answer({ stage: 'CLARIFYING', reply: 'How long?', insights: { symptoms: ['Fever', 'body ache'], forWhom: 'PARENT', city: 'Pune' } }),
      answer({
        stage: 'SUGGESTING', reply: 'Please see a doctor.',
        suggestedServices: [{ serviceRef: 'S1', reason: 'Fever for 4 days' }],
        insights: { symptoms: ['fever'], duration: '4 days', severity: 'MODERATE', patientAge: 68, summary: 'Father has had fever for 4 days.' },
      }),
    ]);
    const first = await service.reply({ userId: 'u1', message: 'my father has fever and body ache, we are in Pune' });
    expect(raiseLead).not.toHaveBeenCalled();
    await service.reply({ userId: 'u1', message: '4 days', conversationId: first.conversationId! });
    await flush();

    const insights = db.conversations[0].insights;
    expect(insights).toMatchObject({
      symptoms: ['fever', 'body ache'], forWhom: 'PARENT', city: 'Pune', duration: '4 days', severity: 'MODERATE',
      interestedServices: ['General Physician'],
    });

    expect(raiseLead).toHaveBeenCalledTimes(1);
    expect(raiseLead.mock.calls[0][0]).toMatchObject({
      userId: 'u1', trigger: 'AI_CHAT', serviceType: 'DOCTOR_VISIT', serviceLabel: 'General Physician', city: 'Pune',
      details: expect.objectContaining({ conversationId: first.conversationId, symptoms: ['fever', 'body ache'] }),
    });
    expect(db.conversations[0].leadId).toBe('lead-1');
  });

  it('raises no lead when the admin turned lead capture off', async () => {
    const { service } = chat([answer({ stage: 'SUGGESTING', reply: 'See a doctor.', suggestedServices: [{ serviceRef: 'S1', reason: 'x' }], insights: { forWhom: 'SELF', patientAge: 30, symptoms: ['fever'] } })], { leadCapture: false });
    await service.reply({ userId: 'u1', message: 'I have had a fever for a week' });
    await flush();
    expect(raiseLead).not.toHaveBeenCalled();
  });

  it('cleans model insights and never keeps "unknown" values', () => {
    const i = parseInsights({ symptoms: ['  Cough ', 'cough', ''], severity: 'UNKNOWN', forWhom: 'CHILD', patientAge: 250, city: 'not mentioned', address: '12 MG Road' });
    expect(i).toMatchObject({ symptoms: ['cough'], forWhom: 'CHILD', address: '12 MG Road' });
    expect(i.severity).toBeUndefined();
    expect(i.patientAge).toBeUndefined();
    expect(i.city).toBeUndefined();
    expect(mergeInsights({ city: 'Delhi', symptoms: ['cough'] }, parseInsights({ symptoms: ['fever'] })).city).toBe('Delhi');
  });

  it('maps suggested services to CRM service types', () => {
    const card = (kind: 'SPECIALITY' | 'NURSING' | 'LAB', category: string, name = 'x') => ({ kind, id: 'i', name, category, reason: '' });
    expect(serviceTypeFor(card('LAB', 'Lab Test at Home'))).toBe('LAB_TEST');
    expect(serviceTypeFor(card('NURSING', 'Physiotherapy at Home'))).toBe('PHYSIOTHERAPY');
    expect(serviceTypeFor(card('NURSING', 'Caretaker'))).toBe('CARETAKER');
    expect(serviceTypeFor(card('NURSING', 'Home Nursing (quick visit)', 'Injection At Home'))).toBe('INJECTION');
    expect(serviceTypeFor(card('NURSING', 'Home Nursing (quick visit)', 'Wound Dressing'))).toBe('NURSE_VISIT');
  });
});

/**
 * The admin's daily limit counts only Gemini answers. The database is an
 * in-memory fake, so nothing touches a real database.
 */
type Msg = { conversationId: string; role: string; content: string; model?: string | null; createdAt: Date };
const db = { conversations: [] as { id: string; userId: string }[], messages: [] as Msg[] };

jest.mock('../../../../src/utils/prisma', () => {
  const aiMessage = {
    count: jest.fn(async ({ where }: any) => db.messages.filter((m) =>
      m.role === where.role
      && (where.model?.not === null ? m.model != null : true)
      && m.createdAt >= where.createdAt.gte
      && db.conversations.some((c) => c.id === m.conversationId && c.userId === where.conversation.userId)).length),
    findMany: jest.fn(async ({ where }: any) => db.messages.filter((m) => m.conversationId === where.conversationId).reverse()),
    create: jest.fn(async ({ data }: any) => { db.messages.push({ ...data }); return { id: `m${db.messages.length}` }; }),
  };
  const aiConversation = {
    findFirst: jest.fn(async ({ where }: any) => db.conversations.find((c) => c.id === where.id && c.userId === where.userId) ?? null),
    create: jest.fn(async ({ data }: any) => { const c = { id: `c${db.conversations.length + 1}`, userId: data.userId }; db.conversations.push(c); return c; }),
    update: jest.fn(async ({ where }: any) => db.conversations.find((c) => c.id === where.id)),
  };
  const client = {
    aiMessage, aiConversation,
    patientProfile: { findUnique: jest.fn(async () => null) },
    $transaction: jest.fn(async (fn: any) => fn({ aiMessage, aiConversation })),
  };
  return { __esModule: true, default: client, prisma: client };
});

import { ChatService, AiLimitError } from '../../../../src/modules/ai-assistant/ai.chat.service';
import { DEFAULT_SETTINGS } from '../../../../src/modules/ai-assistant/ai.settings';
import { GeminiClient, type Fetch } from '../../../../src/modules/ai-assistant/gemini.client';

const generated = () => new Response(JSON.stringify({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ stage: 'INFO', reply: 'Drink fluids.', followUps: [], suggestedServices: [], usedSources: [] }) }] } }],
}), { status: 200 });

function chat(dailyLimit: number) {
  let requests = 0;
  const fetch: Fetch = async () => { requests++; return generated(); };
  const client = new GeminiClient({ apiKey: 't', fetch, retryDelayMs: 0, fallbackModels: [] });
  const service = new ChatService({
    client,
    store: { search: jest.fn(), hasKnowledge: async () => false },
    catalog: async () => [],
    settings: async () => ({ ...DEFAULT_SETTINGS, dailyLimit }),
  });
  return { service, requests: () => requests };
}

beforeEach(() => { db.conversations = []; db.messages = []; });

describe('daily Gemini answer limit', () => {
  it('counts only Gemini answers, and blocks only Gemini once reached', async () => {
    const { service, requests } = chat(2);
    const user = 'u1';
    let conversationId: string | undefined;
    const say = async (message: string) => {
      const r = await service.reply({ userId: user, message, conversationId });
      conversationId = r.conversationId ?? undefined;
      return r;
    };

    await say('hello');
    await say('what is docnity');
    await say('my mother has chest pain');
    expect(requests()).toBe(0);

    await say('how much water in fever');
    await say('is ORS useful');
    expect(requests()).toBe(2);

    await expect(say('and for children?')).rejects.toBeInstanceOf(AiLimitError);
    await expect(say('and for children?')).rejects.toThrow(/today's 2 Docnity AI answers/);
    expect(requests()).toBe(2);

    // Free replies still work after the limit.
    expect((await say('thanks')).reply).toMatch(/welcome/);
  });

  it('applies per patient', async () => {
    const { service } = chat(1);
    await service.reply({ userId: 'a', message: 'how much water in fever' });
    await expect(service.reply({ userId: 'a', message: 'is ORS useful' })).rejects.toBeInstanceOf(AiLimitError);
    await expect(service.reply({ userId: 'b', message: 'is ORS useful' })).resolves.toMatchObject({ reply: 'Drink fluids.' });
  });

  it('0 means no limit, and the admin playground is never limited', async () => {
    const unlimited = chat(0);
    for (let i = 0; i < 4; i++) await unlimited.service.reply({ userId: 'u', message: `question about fever ${i}` });
    expect(unlimited.requests()).toBe(4);

    const playground = chat(1);
    for (let i = 0; i < 3; i++) await playground.service.reply({ message: `question about fever ${i}` });
    expect(playground.requests()).toBe(3);
  });
});

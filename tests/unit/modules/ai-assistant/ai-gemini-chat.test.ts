import { GeminiClient, GeminiError, classifyGeminiFailure, type Fetch } from '../../../../src/modules/ai-assistant/gemini.client';
import { ChatService, AiUnavailableError } from '../../../../src/modules/ai-assistant/ai.chat.service';
import { DEFAULT_SETTINGS } from '../../../../src/modules/ai-assistant/ai.settings';
import { extractPdf } from '../../../../src/modules/ai-assistant/ai.pdf';
import type { CatalogService } from '../../../../src/modules/ai-assistant/ai.catalog';
import { decide, normalizePermissions, MODULE_KEYS } from '../../../../src/modules/access-control/modules';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A fetch that answers from a queue and records each request. */
function fakeFetch(responses: (Response | ((url: string, body: any) => Response))[]) {
  const calls: { url: string; body: any }[] = [];
  const fn: Fetch = async (url, init) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return typeof next === 'function' ? next(url, body) : next;
  };
  return { fn, calls };
}

const generated = (payload: unknown) => json(200, {
  candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 120 },
});

const embedded = (count: number, dims = 4) => json(200, { embeddings: Array.from({ length: count }, () => ({ values: Array(dims).fill(2) })) });

const client = (fetch: Fetch) => new GeminiClient({ apiKey: 'test', dimensions: 4, fetch, retryDelayMs: 0, chatModel: 'chat-a', fallbackModels: ['chat-b'], embeddingModel: 'emb' });

describe('Gemini client', () => {
  it('classifies billing, rate-limit and outage failures', () => {
    expect(classifyGeminiFailure(429, 'Your prepayment credits are depleted.')).toBe('BILLING');
    expect(classifyGeminiFailure(429, 'Resource has been exhausted')).toBe('RATE_LIMIT');
    expect(classifyGeminiFailure(503, 'The model is overloaded')).toBe('UNAVAILABLE');
    expect(classifyGeminiFailure(400, 'API key not valid')).toBe('BAD_REQUEST');
  });

  it('embeds in batches of 100 and returns unit vectors', async () => {
    const { fn, calls } = fakeFetch([embedded(100), embedded(5)]);
    const vectors = await client(fn).embed(Array.from({ length: 105 }, (_, i) => `t${i}`), 'RETRIEVAL_DOCUMENT', 'Fever Guide');
    expect(vectors).toHaveLength(105);
    expect(vectors[0]).toEqual([0.5, 0.5, 0.5, 0.5]);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('models/emb:batchEmbedContents');
    expect(calls[0].body.requests[0]).toMatchObject({ taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: 4, title: 'Fever Guide' });
  });

  it('rejects embeddings of the wrong size', async () => {
    const { fn } = fakeFetch([embedded(1, 3)]);
    await expect(client(fn).embed(['x'], 'RETRIEVAL_QUERY')).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('retries an overloaded model, then falls back to the second model', async () => {
    const busy = json(503, { error: { message: 'overloaded' } });
    const { fn, calls } = fakeFetch([busy, json(503, { error: { message: 'overloaded' } }), json(503, { error: { message: 'overloaded' } }), generated({ reply: 'ok' })]);
    const result = await client(fn).generate({ system: 's', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], responseSchema: { type: 'OBJECT' } });
    expect(result).toMatchObject({ model: 'chat-b', tokensIn: 900, tokensOut: 120 });
    expect(calls.map((c) => c.url.match(/models\/([^:]+)/)![1])).toEqual(['chat-a', 'chat-a', 'chat-a', 'chat-b']);
    expect(calls[0].body.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: { type: 'OBJECT' } });
    expect(calls[0].body.systemInstruction.parts[0].text).toBe('s');
  });

  it('walks the fallback chain past a retired model', async () => {
    const retired = json(404, { error: { message: 'This model models/chat-b is no longer available to new users.' } });
    const { fn, calls } = fakeFetch([json(503, { error: { message: 'overloaded' } }), json(503, { error: { message: 'overloaded' } }), json(503, { error: { message: 'overloaded' } }), retired, generated({ reply: 'ok' })]);
    const chain = new GeminiClient({ apiKey: 't', fetch: fn, retryDelayMs: 0, chatModel: 'chat-a', fallbackModels: ['chat-b', 'chat-c', 'chat-a'] });
    expect(chain.fallbackModels).toEqual(['chat-b', 'chat-c']);
    expect(await chain.generate({ system: 's', contents: [] })).toMatchObject({ model: 'chat-c' });
    expect(calls.map((c) => c.url.match(/models\/([^:]+)/)![1])).toEqual(['chat-a', 'chat-a', 'chat-a', 'chat-b', 'chat-c']);
    expect(classifyGeminiFailure(404, 'This model models/gemini-2.5-flash is no longer available to new users.')).toBe('MODEL_GONE');
  });

  it('falls back when thinking used the whole budget, and sends the thinking level', async () => {
    const thoughtOnly = json(200, { candidates: [{ content: { parts: [{ text: 'hmm', thought: true }] }, finishReason: 'MAX_TOKENS' }] });
    const { fn, calls } = fakeFetch([thoughtOnly, generated({ reply: 'ok' })]);
    const c = new GeminiClient({ apiKey: 't', fetch: fn, retryDelayMs: 0, chatModel: 'a', fallbackModels: ['b'], thinkingLevel: 'low' });
    expect(await c.generate({ system: 's', contents: [] })).toMatchObject({ model: 'b' });
    expect(calls[0].body.generationConfig).toMatchObject({ maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'low' } });
    const plain = fakeFetch([generated({ reply: 'ok' })]);
    await new GeminiClient({ apiKey: 't', fetch: plain.fn }).generate({ system: 's', contents: [] });
    expect(plain.calls[0].body.generationConfig.thinkingConfig).toBeUndefined();
  });

  it('treats HTTP 402 as a billing problem and stops', async () => {
    const { fn, calls } = fakeFetch([json(402, { error: { message: 'Your prepayment credits are depleted.', status: 'RESOURCE_EXHAUSTED' } })]);
    await expect(client(fn).generate({ system: 's', contents: [] })).rejects.toMatchObject({ code: 'BILLING' });
    expect(calls).toHaveLength(1);
  });

  it('does not retry or fall back on a billing failure', async () => {
    const { fn, calls } = fakeFetch([json(429, { error: { message: 'Your prepayment credits are depleted.' } })]);
    await expect(client(fn).generate({ system: 's', contents: [] })).rejects.toMatchObject({ code: 'BILLING' });
    expect(calls).toHaveLength(1);
  });

  it('refuses to call without a key', async () => {
    await expect(new GeminiClient({}).embed(['x'], 'RETRIEVAL_QUERY')).rejects.toBeInstanceOf(GeminiError);
  });
});

describe('chat service (playground mode: nothing stored)', () => {
  const catalog: CatalogService[] = [
    { ref: 'S1', kind: 'SPECIALITY', id: 'spec-gp', name: 'General Physician', category: 'Doctor Consultation' },
    { ref: 'L1', kind: 'LAB', id: 'lab-cbc', name: 'Complete Blood Count', category: 'Lab Test at Home', price: 349 },
  ];
  const knowledge = [{ chunkId: 'c1', documentId: 'doc-1', title: 'Fever Care Guide', page: 2, content: 'Most fevers are viral and settle in 3 days.', score: 0.81 }];

  const service = (fetch: Fetch, settings = DEFAULT_SETTINGS) => {
    const search = jest.fn().mockResolvedValue(knowledge);
    return {
      search,
      chat: new ChatService({ client: client(fetch), store: { search }, catalog: async () => catalog, settings: async () => settings }),
    };
  };

  it('asks clarifying questions first, with knowledge in the prompt', async () => {
    const { fn, calls } = fakeFetch([
      embedded(1),
      generated({
        stage: 'CLARIFYING',
        reply: 'Fever is usually the body fighting an infection, often viral. How long have you had it, and how high is it?',
        followUps: ['Since today', '2–3 days', 'More than 3 days'],
        suggestedServices: [],
        usedSources: [1],
        title: 'Fever',
      }),
    ]);
    const { chat, search } = service(fn);
    const reply = await chat.reply({ message: 'Why am I getting fever' });
    expect(reply).toMatchObject({ stage: 'CLARIFYING', services: [], conversationId: null, sources: [{ documentId: 'doc-1', title: 'Fever Care Guide', page: 2 }] });
    expect(reply.followUps).toHaveLength(3);
    expect(search).toHaveBeenCalledWith([0.5, 0.5, 0.5, 0.5], DEFAULT_SETTINGS.topK, DEFAULT_SETTINGS.minScore);
    const system = calls[1].body.systemInstruction.parts[0].text as string;
    expect(system).toContain('Most fevers are viral');
    expect(system).toContain('S1 | Doctor Consultation | General Physician');
  });

  it('suggests real services once the picture is clear', async () => {
    const { fn, calls } = fakeFetch([
      embedded(1),
      generated({
        stage: 'SUGGESTING',
        reply: 'A fever of 102°F for 4 days should be checked by a doctor.',
        followUps: ['Book a doctor'],
        suggestedServices: [{ serviceRef: 'S1', reason: 'Fever for 4 days needs a check-up' }, { serviceRef: 'L1', reason: 'Rules out infection' }, { serviceRef: 'Z7', reason: 'made up' }],
        usedSources: [],
        // The intake is done: who, age and the problem are all known.
        insights: { forWhom: 'SELF', patientAge: 34, symptoms: ['fever'] },
      }),
    ]);
    const reply = await service(fn).chat.reply({
      message: '4 days, around 102',
      history: [{ role: 'USER', content: 'I have fever' }, { role: 'ASSISTANT', content: 'How long and how high?' }],
    });
    expect(reply.stage).toBe('SUGGESTING');
    expect(reply.services.map((s) => [s.kind, s.id])).toEqual([['SPECIALITY', 'spec-gp'], ['LAB', 'lab-cbc']]);
    // History goes to the model as alternating turns; the query includes earlier context.
    expect(calls[1].body.contents.map((c: any) => c.role)).toEqual(['user', 'model', 'user']);
    expect(calls[0].body.requests[0].content.parts[0].text).toBe('I have fever\n4 days, around 102');
  });

  it('"I want to book a doctor" is asked who it is for, not shown services', async () => {
    const { fn, calls } = fakeFetch([
      embedded(1),
      // The model jumps straight to a suggestion…
      generated({
        stage: 'SUGGESTING', topic: 'DOCNITY', reply: 'Book a General Physician.', followUps: [],
        suggestedServices: [{ serviceRef: 'S1', reason: 'General check-up' }], usedSources: [],
      }),
      // …so it is sent back once with the next question to ask.
      generated({
        stage: 'CLARIFYING', topic: 'DOCNITY', reply: 'Happy to help you book a doctor. Who is this for?',
        followUps: ['For me', 'My mother', 'My father', 'My child'], suggestedServices: [], usedSources: [],
      }),
    ]);
    const reply = await service(fn).chat.reply({ message: 'I want to book a doctor' });
    expect(reply).toMatchObject({ stage: 'CLARIFYING', services: [], reply: 'Happy to help you book a doctor. Who is this for?' });
    expect(reply.followUps).toContain('My mother');
    // The second ask carries the intake check, naming who needs care first.
    expect(calls[2].body.systemInstruction.parts[0].text).toMatch(/INTAKE CHECK[\s\S]*ask ONLY this one question: who needs the care/);
  });

  it('never shows cards before the intake, even if the model insists', async () => {
    const insist = () => generated({
      stage: 'SUGGESTING', reply: 'Book a doctor.', followUps: [], usedSources: [],
      suggestedServices: [{ serviceRef: 'S1', reason: 'x' }],
    });
    const { fn } = fakeFetch([embedded(1), insist(), insist()]);
    const reply = await service(fn).chat.reply({ message: 'need a doctor' });
    expect(reply.services).toEqual([]);
    expect(reply.stage).toBe('CLARIFYING');
  });

  it('shows options straight away when the patient asks just to see them', async () => {
    const { fn, calls } = fakeFetch([
      embedded(1),
      generated({
        stage: 'SUGGESTING', reply: 'Here are our doctors.', followUps: [], usedSources: [],
        suggestedServices: [{ serviceRef: 'S1', reason: 'General care' }],
      }),
    ]);
    const reply = await service(fn).chat.reply({ message: 'just show me the doctors you have' });
    expect(reply.services.map((s) => s.id)).toEqual(['spec-gp']);
    expect(calls).toHaveLength(2);
  });

  it('includes the conversation playbook in every prompt', async () => {
    const { fn, calls } = fakeFetch([
      embedded(1),
      generated({ stage: 'CLARIFYING', reply: 'Who needs care?', followUps: [], suggestedServices: [], usedSources: [] }),
    ]);
    const search = jest.fn().mockResolvedValue([]);
    const searchPlaybook = jest.fn().mockResolvedValue([
      { chunkId: 'p1', documentId: 'flow', title: 'Docnity AI Chat Booking Flow', page: 2, content: 'Ask one question at a time. 1 Who needs care?', score: 0.2 },
    ]);
    const chat = new ChatService({ client: client(fn), store: { search, searchPlaybook }, catalog: async () => catalog, settings: async () => DEFAULT_SETTINGS });
    await chat.reply({ message: 'need a nurse at home' });
    const system = calls[1].body.systemInstruction.parts[0].text;
    expect(system).toContain('DOCNITY CONVERSATION PLAYBOOK');
    expect(system).toContain('Ask one question at a time. 1 Who needs care?');
  });

  it('an age range answering the assistant reaches the assistant', async () => {
    const { fn, calls } = fakeFetch([
      embedded(1),
      generated({ stage: 'CLARIFYING', reply: 'Thanks. What problem is your father facing?', followUps: [], suggestedServices: [], usedSources: [] }),
    ]);
    const reply = await service(fn).chat.reply({
      message: '60-75',
      history: [
        { role: 'USER', content: 'My father' },
        { role: 'ASSISTANT', content: 'How old is your father, so I can provide the right guidance?' },
      ],
    });
    expect(reply.stage).toBe('CLARIFYING');
    expect(calls).toHaveLength(2);
  });

  it('answers emergencies and out-of-scope requests without calling Gemini', async () => {
    const { fn, calls } = fakeFetch([]);
    const { chat } = service(fn);
    // Urgent advice first, then a doctor to follow up with once safe.
    const urgent = await chat.reply({ message: 'my mother has severe chest pain' });
    expect(urgent).toMatchObject({ stage: 'EMERGENCY', services: [{ id: 'spec-gp' }] });
    expect(urgent.reply).toMatch(/^This could be a medical emergency[\s\S]*Still want help with this concern\?/);
    expect((await chat.reply({ message: 'write javascript code for a todo app' })).stage).toBe('OUT_OF_SCOPE');
    expect(calls).toHaveLength(0);
  });

  it('reports Gemini billing problems as unavailable', async () => {
    const { fn } = fakeFetch([json(429, { error: { message: 'Your prepayment credits are depleted.' } })]);
    await expect(service(fn).chat.reply({ message: 'I have a headache' })).rejects.toMatchObject({ reason: 'BILLING', statusCode: 503 });
  });

  it('still answers when retrieval fails for another reason', async () => {
    const { fn } = fakeFetch([json(500, { error: { message: 'internal' } }), json(500, { error: { message: 'internal' } }), json(500, { error: { message: 'internal' } }),
      generated({ stage: 'INFO', reply: 'Drink fluids.', followUps: [], suggestedServices: [], usedSources: [] })]);
    expect((await service(fn).chat.reply({ message: 'how much water should I drink in fever' })).reply).toBe('Drink fluids.');
  });

  it('refuses when an admin has turned it off', async () => {
    const { fn } = fakeFetch([]);
    await expect(service(fn, { ...DEFAULT_SETTINGS, enabled: false }).chat.reply({ message: 'fever' })).rejects.toBeInstanceOf(AiUnavailableError);
  });
});

// Text-layer and scanned-PDF extraction run under plain Node in
// scripts/check-ai-pdf.ts (npm run test:ai-pdf): pdfjs loads its worker with a
// dynamic import, which Jest's sandbox does not allow.
describe('PDF guard', () => {
  it('rejects files that are not PDFs before parsing', async () => {
    await expect(extractPdf(Buffer.from('hello world'), new GeminiClient({}))).rejects.toThrow(/not a valid PDF/);
  });
});

describe('admin access to the AI module', () => {
  const req = (method: string, path: string) => ({ method, path, body: {} });
  const viewer = normalizePermissions({ ai_assistant: 'READ' });
  const editor = normalizePermissions({ ai_assistant: 'WRITE' });

  it('is a grantable module', () => {
    expect(MODULE_KEYS).toContain('ai_assistant');
  });

  it('lets view-only roles read, search and use the playground, but not change anything', () => {
    expect(decide(req('GET', '/api/v1/ai/admin/documents'), viewer)).toMatchObject({ allowed: true, module: 'ai_assistant' });
    expect(decide(req('POST', '/api/v1/ai/admin/search'), viewer)).toMatchObject({ allowed: true, level: 'READ' });
    expect(decide(req('POST', '/api/v1/ai/admin/playground'), viewer)).toMatchObject({ allowed: true, level: 'READ' });
    expect(decide(req('POST', '/api/v1/ai/admin/documents'), viewer)).toMatchObject({ allowed: false, reason: 'NO_ACCESS' });
    expect(decide(req('PUT', '/api/v1/ai/admin/settings'), viewer)).toMatchObject({ allowed: false });
  });

  it('needs write to upload and the delete grant to delete', () => {
    expect(decide(req('POST', '/api/v1/ai/admin/documents'), editor)).toMatchObject({ allowed: true, level: 'WRITE' });
    expect(decide(req('DELETE', '/api/v1/ai/admin/documents/abc'), editor)).toMatchObject({ allowed: false, reason: 'DELETE' });
    expect(decide(req('DELETE', '/api/v1/ai/admin/documents/abc'), editor, { canDelete: true, dailyDeleteLimit: null })).toMatchObject({ allowed: true, level: 'DELETE' });
  });

  it('is not reachable through other modules', () => {
    expect(decide(req('GET', '/api/v1/ai/admin/documents'), normalizePermissions({ services: 'WRITE' }))).toMatchObject({ allowed: false });
  });
});

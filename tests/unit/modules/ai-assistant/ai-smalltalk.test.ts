import { assistantAskedQuestion, matchSmallTalk } from '../../../../src/modules/ai-assistant/ai.smalltalk';
import { ChatService } from '../../../../src/modules/ai-assistant/ai.chat.service';
import { DEFAULT_CAUTION, DEFAULT_SETTINGS, type AiSettings } from '../../../../src/modules/ai-assistant/ai.settings';
import { buildSystemPrompt } from '../../../../src/modules/ai-assistant/ai.prompt';
import { GeminiClient, type Fetch } from '../../../../src/modules/ai-assistant/gemini.client';

describe('small talk', () => {
  it.each([
    ['hi', 'GREETING'], ['Hello!', 'GREETING'], ['hii docnity', 'GREETING'], ['Good morning 🙂', 'GREETING'], ['namaste ji', 'GREETING'],
    ['how are you?', 'HOW_ARE_YOU'], ['kaise ho', 'HOW_ARE_YOU'],
    ['thanks', 'THANKS'], ['thank you so much!', 'THANKS'], ['dhanyavaad', 'THANKS'],
    ['bye', 'BYE'], ['take care', 'BYE'],
    ['what is docnity', 'ABOUT_DOCNITY'], ['Tell me about Docnity?', 'ABOUT_DOCNITY'], ['docnity kya hai', 'ABOUT_DOCNITY'], ['what services do you offer', 'ABOUT_DOCNITY'],
    ['who are you', 'ABOUT_ASSISTANT'], ['what can you do?', 'ABOUT_ASSISTANT'],
    ['ok', 'ACK'], ['theek hai', 'ACK'],
    ['What services docnity is providing?', 'ABOUT_DOCNITY'], ['which services are available', 'ABOUT_DOCNITY'], ['list your services', 'ABOUT_DOCNITY'], ['what all services docnity offers', 'ABOUT_DOCNITY'],
  ])('answers "%s" without the model', (text, kind) => {
    expect(matchSmallTalk(text)?.kind).toBe(kind);
  });

  it.each(['hi, I have a fever', 'hello my knee hurts', 'what is dengue', 'tell me about diabetes', 'thanks but my pain is worse', 'ok so my child has a cough', 'what services are there for fever', 'what services is good for my knee pain'])(
    'leaves real questions to the model: %s', (text) => expect(matchSmallTalk(text)).toBeNull(),
  );

  it('treats "ok" as an answer when the assistant just asked something', () => {
    expect(matchSmallTalk('ok', { awaitingAnswer: true })).toBeNull();
    expect(matchSmallTalk('thanks', { awaitingAnswer: true })?.kind).toBe('THANKS');
    expect(assistantAskedQuestion([{ role: 'ASSISTANT', content: 'How long have you had it?' }])).toBe(true);
    expect(assistantAskedQuestion([{ role: 'ASSISTANT', content: 'Take care.' }])).toBe(false);
  });
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const generated = (payload: unknown) => json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] });

function service(responses: Response[], store: { search: jest.Mock; hasKnowledge?: () => Promise<boolean> }, settings: Partial<AiSettings> = {}) {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => { calls.push(url); const r = responses.shift(); if (!r) throw new Error('unexpected request'); return r; };
  const client = new GeminiClient({ apiKey: 't', dimensions: 4, fetch, retryDelayMs: 0, chatModel: 'a', fallbackModels: [] });
  const chat = new ChatService({ client, store, catalog: async () => [], settings: async () => ({ ...DEFAULT_SETTINGS, ...settings }) });
  return { chat, calls };
}

describe('chat cost and caution', () => {
  it('answers greetings and "what is Docnity" with no Gemini request', async () => {
    const { chat, calls } = service([], { search: jest.fn() });
    expect(await chat.reply({ message: 'hello' })).toMatchObject({ stage: 'INFO', grounded: true, services: [] });
    expect((await chat.reply({ message: 'what is docnity?' })).reply).toMatch(/home healthcare platform/);
    expect(calls).toHaveLength(0);
  });

  it('skips the embedding call when the knowledge base is empty, and adds the caution', async () => {
    const search = jest.fn();
    const { chat, calls } = service(
      [generated({ stage: 'CLARIFYING', topic: 'HEALTH', reply: 'Ear pain is often from an infection. How long has it hurt?', followUps: [], suggestedServices: [], usedSources: [] })],
      { search, hasKnowledge: async () => false },
    );
    const reply = await chat.reply({ message: 'my ear hurts' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(':generateContent');
    expect(search).not.toHaveBeenCalled();
    expect(reply).toMatchObject({ grounded: false, caution: DEFAULT_CAUTION });
  });

  it('gives no caution when Docnity knowledge answered', async () => {
    const embedded = json(200, { embeddings: [{ values: [1, 1, 1, 1] }] });
    const search = jest.fn().mockResolvedValue([{ chunkId: 'c', documentId: 'd', title: 'Guide', page: 1, content: 'x', score: 0.9 }]);
    const { chat } = service(
      [embedded, generated({ stage: 'INFO', reply: 'Rest and fluids.', followUps: [], suggestedServices: [], usedSources: [1] })],
      { search, hasKnowledge: async () => true },
    );
    const reply = await chat.reply({ message: 'how to manage a viral fever' });
    expect(reply.grounded).toBe(true);
    expect(reply.caution).toBeUndefined();
  });

  it('tells the model to be extra careful without knowledge', () => {
    const base = { catalog: '', patient: undefined, assistantTurns: 0 };
    expect(buildSystemPrompt({ ...base, knowledge: [] })).toContain('NO VERIFIED DOCNITY KNOWLEDGE');
    expect(buildSystemPrompt({ ...base, knowledge: [{ chunkId: 'c', documentId: 'd', title: 'G', page: 1, content: 'x', score: 1 }] })).not.toContain('NO VERIFIED DOCNITY KNOWLEDGE');
  });

  const ungrounded = (topic: string) => generated({ stage: 'INFO', topic, reply: 'An answer.', followUps: [], suggestedServices: [], usedSources: [] });

  it('never cautions answers about Docnity itself', async () => {
    const { chat } = service([ungrounded('DOCNITY')], { search: jest.fn(), hasKnowledge: async () => false });
    const reply = await chat.reply({ message: 'do you have nurses for night shifts in Pune' });
    expect(reply.grounded).toBe(false);
    expect(reply.caution).toBeUndefined();
  });

  it('uses the admin caution text, and the admin can turn it off', async () => {
    const custom = service([ungrounded('HEALTH')], { search: jest.fn(), hasKnowledge: async () => false }, { cautionMessage: 'Check with your doctor.' });
    expect((await custom.chat.reply({ message: 'is turmeric milk good for a cold' })).caution).toBe('Check with your doctor.');
    const off = service([ungrounded('HEALTH')], { search: jest.fn(), hasKnowledge: async () => false }, { cautionEnabled: false });
    expect((await off.chat.reply({ message: 'is turmeric milk good for a cold' })).caution).toBeUndefined();
  });
});

describe('developer question', () => {
  const { isDeveloperQuestion, DEVELOPER_REPLY } = jest.requireActual('../../../../src/modules/ai-assistant/ai.developer');

  it.each([
    'Who developed this app?', 'who built docnity ai', 'Who created the Docnity website?', 'who is your developer',
    'Who coded the backend?', 'who designed the admin panel', 'docnity kisne banaya', 'ye app kisne develop kiya',
    'app ka developer kaun hai', 'डॉकनिटी किसने बनाया', 'which company made this app', 'who is behind docnity',
  ])('recognises "%s"', (text) => expect(isDeveloperQuestion(text)).toBe(true));

  it.each(['who made my booking', 'I have a fever', 'what is docnity', 'enable developer mode', 'who will visit my home'])(
    'ignores "%s"', (text) => expect(isDeveloperQuestion(text)).toBe(false),
  );

  it('gives the fixed credit', () => {
    expect(DEVELOPER_REPLY).toContain('Developer: Shravan Thakur');
    expect(DEVELOPER_REPLY).toContain('shrawankumar0147@gmail.com');
    expect(DEVELOPER_REPLY).toContain('https://linkedin.com/in/shravan-thakur');
  });
});

import { detectLanguage } from '../../../../src/modules/ai-assistant/ai.language';
import { matchSmallTalk } from '../../../../src/modules/ai-assistant/ai.smalltalk';
import { detectEmergency, emergencyReply, outOfScopeReply } from '../../../../src/modules/ai-assistant/ai.guardrails';
import { buildSystemPrompt } from '../../../../src/modules/ai-assistant/ai.prompt';
import { ChatService, limitMessage } from '../../../../src/modules/ai-assistant/ai.chat.service';
import { DEFAULT_SETTINGS } from '../../../../src/modules/ai-assistant/ai.settings';
import { GeminiClient, type Fetch } from '../../../../src/modules/ai-assistant/gemini.client';

describe('language detection', () => {
  it.each([
    ['Why am I getting fever', 'en'],
    ['is it ok to take paracetamol', 'en'],
    ['I want to go to the doctor', 'en'],
    ['mujhe 2 din se bukhar hai', 'hinglish'],
    ['sir dard ho raha hai', 'hinglish'],
    ['kya docnity ghar pe doctor bhejta hai', 'hinglish'],
    ['मुझे बुखार है', 'hi'],
    ['আমার জ্বর হয়েছে', 'bn'],
    ['எனக்கு காய்ச்சல்', 'ta'],
    ['నాకు జ్వరం ఉంది', 'te'],
    ['મને તાવ છે', 'gu'],
    ['Mane khub taav chhe', 'gu-Latn'],
    ['mara maathu dukhe chhe', 'gu-Latn'],
    ['kem cho', 'gu-Latn'],
    ['Mala khup taap aahe', 'mr-Latn'],
    ['majha doka dukhtay', 'mr-Latn'],
    ['मला खूप ताप आहे', 'mr'],
    ['mujhe ulti ho rahi hai', 'hinglish'],
  ])('%s → %s', (text, lang) => expect(detectLanguage(text)).toBe(lang));
});

describe('free replies in the patient language', () => {
  it('greets in Hindi, Hinglish or English', () => {
    expect(matchSmallTalk('नमस्ते')?.reply).toMatch(/^नमस्ते! मैं Docnity AI हूँ/);
    expect(matchSmallTalk('namaste ji')?.reply).toMatch(/^Namaste! Main Docnity AI hoon/);
    expect(matchSmallTalk('hello')?.reply).toMatch(/^Hello! I'm Docnity AI/);
    expect(matchSmallTalk('धन्यवाद')?.followUps[0]).toBe('एक और सवाल है');
  });

  it('answers "what is Docnity" in Hindi and Hinglish', () => {
    expect(matchSmallTalk('डॉकनिटी क्या है')?.reply).toMatch(/होम हेल्थकेयर प्लेटफ़ॉर्म/);
    expect(matchSmallTalk('docnity kya kya services deta hai')?.reply).toMatch(/home healthcare platform hai/);
    expect(matchSmallTalk('आप कौन हो?')?.kind).toBe('ABOUT_ASSISTANT');
  });

  it('leaves other languages to Gemini, which answers in them', () => {
    expect(matchSmallTalk('வணக்கம்')).toBeNull();
    expect(matchSmallTalk('kem cho')).toBeNull();
    expect(matchSmallTalk('namaskar mala bara nahi')).toBeNull();
  });

  it('spots emergencies written in Hindi and Hinglish, and answers in that language', () => {
    expect(detectEmergency('papa ke seene me dard ho raha hai')).toBe('MEDICAL');
    expect(detectEmergency('माँ बेहोश हो गई है')).toBe('MEDICAL');
    expect(detectEmergency('मैं आत्महत्या करना चाहता हूँ')).toBe('SELF_HARM');
    expect(detectEmergency('mujhe bukhar hai')).toBeNull();
    expect(emergencyReply('MEDICAL', 'hi')).toMatch(/^यह मेडिकल इमरजेंसी/);
    expect(emergencyReply('MEDICAL', 'hinglish')).toMatch(/^Yeh medical emergency/);
    expect(emergencyReply('MEDICAL', 'ta')).toMatch(/^This could be a medical emergency/);
    expect(outOfScopeReply('hinglish').followUps[0]).toBe('Mujhe bukhar hai');
    expect(limitMessage(50, 'hi')).toMatch(/आज के 50 Docnity AI जवाब/);
  });
});

describe('Gemini is told the language', () => {
  it('names the detected language in the prompt and keeps insights in English', () => {
    const prompt = buildSystemPrompt({ catalog: '', knowledge: [], assistantTurns: 0, language: 'Tamil (Tamil script)' });
    expect(prompt).toContain("The patient's latest message is in: Tamil (Tamil script)");
    expect(prompt).toContain('same language AND script');
    expect(prompt).toContain('ALWAYS write insights in English');
    expect(prompt).toContain('Never answer these in Hindi or Hinglish just because they use Roman letters');
  });

  it('passes the language of each message to the model', async () => {
    const bodies: any[] = [];
    const fetch: Fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ stage: 'CLARIFYING', topic: 'HEALTH', reply: 'कितने दिन से?', followUps: ['2 दिन से'], suggestedServices: [], usedSources: [] }) }] } }] }), { status: 200 });
    };
    const chat = new ChatService({
      client: new GeminiClient({ apiKey: 't', fetch, retryDelayMs: 0, fallbackModels: [] }),
      store: { search: jest.fn(), hasKnowledge: async () => false },
      catalog: async () => [],
      settings: async () => DEFAULT_SETTINGS,
    });
    const reply = await chat.reply({ message: 'मुझे बुखार है' });
    expect(reply.reply).toBe('कितने दिन से?');
    expect(bodies[0].systemInstruction.parts[0].text).toContain("latest message is in: Hindi in Devanagari script");
  });
});

describe('Gujarati and Marathi reach Gemini with their own language named', () => {
  it.each([
    ['Mane khub taav chhe', 'Gujarati written in Roman'],
    ['Mala khup taap aahe', 'Marathi written in Roman'],
    ['मला खूप ताप आहे', 'Marathi in Devanagari script'],
  ])('%s', async (message, named) => {
    const bodies: any[] = [];
    const fetch: Fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ stage: 'CLARIFYING', topic: 'HEALTH', reply: 'ok', followUps: [], suggestedServices: [], usedSources: [] }) }] } }] }), { status: 200 });
    };
    const chat = new ChatService({
      client: new GeminiClient({ apiKey: 't', fetch, retryDelayMs: 0, fallbackModels: [] }),
      store: { search: jest.fn(), hasKnowledge: async () => false },
      catalog: async () => [],
      settings: async () => DEFAULT_SETTINGS,
    });
    await chat.reply({ message });
    expect(bodies[0].systemInstruction.parts[0].text).toContain(`latest message is in: ${named}`);
  });
});

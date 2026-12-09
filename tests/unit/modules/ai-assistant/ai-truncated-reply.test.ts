import { couldNotAnswer, parseModelReply } from '../../../../src/modules/ai-assistant/ai.prompt';
import { catalogForPrompt, resolveSuggestions, type CatalogService } from '../../../../src/modules/ai-assistant/ai.catalog';

describe('parseModelReply with a cut-off reply', () => {
  it('keeps the reply when the JSON was cut off later on (token limit)', () => {
    const raw = '{"stage":"CLARIFYING","topic":"HEALTH","reply":"तेज़ बुखार के कई कारण हो सकते हैं।\\nकितने दिन से है?","followUps":["2 दिन से","1 हफ़्ते से"],"suggestedServices":[],"usedSources":[],"insights":{"symptoms":["fever","fever","fever';
    const parsed = parseModelReply(raw, 0, 'hi');
    expect(parsed.failed).toBeFalsy();
    expect(parsed.reply).toBe('तेज़ बुखार के कई कारण हो सकते हैं।\nकितने दिन से है?');
    expect(parsed.stage).toBe('CLARIFYING');
    expect(parsed.followUps).toEqual(['2 दिन से', '1 हफ़्ते से']);
  });

  it('marks it failed, in the patient language, when even the reply was cut off', () => {
    const parsed = parseModelReply('{"stage":"INFO","topic":"HEALTH","reply":"तेज़ बुखार के कई', 0, 'hi');
    expect(parsed.failed).toBe(true);
    expect(parsed.reply).toBe(couldNotAnswer('hi'));
  });

  it('a complete reply is not failed', () => {
    const parsed = parseModelReply('{"stage":"INFO","topic":"DOCNITY","reply":"Open Services.","followUps":[],"suggestedServices":[],"usedSources":[]}', 0);
    expect(parsed.failed).toBeFalsy();
    expect(parsed.reply).toBe('Open Services.');
  });
});

describe('video consultation in the catalogue', () => {
  const items: CatalogService[] = [
    { ref: 'S1', kind: 'SPECIALITY', id: 'gp', name: 'General Physician', category: 'Doctor Consultation', video: true },
    { ref: 'S2', kind: 'SPECIALITY', id: 'ortho', name: 'Orthopaedic', category: 'Doctor Consultation', video: false },
  ];

  it('tells the model which consultations can be by video', () => {
    const text = catalogForPrompt(items);
    expect(text).toContain('S1 | Doctor Consultation (home visit or video call) | General Physician');
    expect(text).toContain('S2 | Doctor Consultation | Orthopaedic');
  });

  it('marks the suggested card as video-capable', () => {
    const cards = resolveSuggestions([{ serviceRef: 'S1', reason: 'fever' }, { serviceRef: 'S2', reason: 'knee' }], items);
    expect(cards[0].video).toBe(true);
    expect(cards[1].video).toBeUndefined();
  });
});

describe('assistant branding', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { brandingOf, DEFAULT_SETTINGS, settingsSchema } = require('../../../../src/modules/ai-assistant/ai.settings');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { buildSystemPrompt } = require('../../../../src/modules/ai-assistant/ai.prompt');

  it('falls back to the built-in name and mascot', () => {
    expect(brandingOf(DEFAULT_SETTINGS)).toEqual({ name: 'Docnity AI', avatarImage: null, navLogo: null, navColors: { bgStart: null, bgEnd: null, ringLight: null, ringDeep: null } });
  });

  it('returns what the admin set', () => {
    const b = brandingOf({ ...DEFAULT_SETTINGS, assistantName: 'Asha', avatarImage: 'ai/asha.png', navLogo: 'ai/asha.gif' });
    expect(b).toMatchObject({ name: 'Asha', avatarImage: 'ai/asha.png', navLogo: 'ai/asha.gif' });
  });

  it('passes nav colours through and refuses bad ones', () => {
    const b = brandingOf({ ...DEFAULT_SETTINGS, navBgStart: '#112233', navRingDeep: '#AABBCC' });
    expect(b.navColors).toEqual({ bgStart: '#112233', bgEnd: null, ringLight: null, ringDeep: '#AABBCC' });
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, navBgStart: 'teal' }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, navBgStart: '' }).success).toBe(true);
  });

  it('refuses an empty name', () => {
    expect(settingsSchema.safeParse({ ...DEFAULT_SETTINGS, assistantName: '  ' }).success).toBe(false);
  });

  it('the assistant introduces itself by the admin name', () => {
    const prompt = buildSystemPrompt({ catalog: '', knowledge: [], assistantTurns: 0, assistantName: 'Asha' });
    expect(prompt).toContain('You are "Asha"');
    expect(prompt).not.toContain('You are "Docnity AI"');
  });
});

describe('urgent follow-up and physiotherapy suggestions', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { urgentFollowUpServices, withPhysiotherapy } = require('../../../../src/modules/ai-assistant/ai.catalog');
  const catalog: CatalogService[] = [
    { ref: 'S1', kind: 'SPECIALITY', id: 'gp', name: 'General Physician', category: 'Doctor Consultation' },
    { ref: 'S2', kind: 'SPECIALITY', id: 'cardio', name: 'Cardiologist', category: 'Doctor Consultation' },
    { ref: 'S3', kind: 'SPECIALITY', id: 'ortho', name: 'Orthopaedic', category: 'Doctor Consultation' },
    { ref: 'N1', kind: 'NURSING', id: 'p-ortho', name: 'Orthopaedic Physiotherapy', category: 'Physiotherapy at Home' },
    { ref: 'N2', kind: 'NURSING', id: 'p-sport', name: 'Sports Injury Physiotherapy', category: 'Physiotherapy at Home' },
    { ref: 'N3', kind: 'NURSING', id: 'inj', name: 'Injection At Home', category: 'Home Nursing (quick visit)' },
  ];

  it('chest pain: cardiologist, then general physician', () => {
    const cards = urgentFollowUpServices('MEDICAL', 'I have chest pain', catalog, 'follow-up');
    expect(cards.map((c: { id: string }) => c.id)).toEqual(['cardio', 'gp']);
  });

  it('adds orthopaedic physiotherapy for body, knee and back pain', () => {
    const doctor = { kind: 'SPECIALITY', id: 'ortho', name: 'Orthopaedic', category: 'Doctor Consultation', reason: 'pain' };
    const cards = withPhysiotherapy([doctor], 'Symptom check: Body pain, Knee pain, Back pain.', catalog, 'physio');
    expect(cards.map((c: { id: string }) => c.id)).toEqual(['ortho', 'p-ortho']);
  });

  it('picks sports physiotherapy for a sprain, and nothing for a fever', () => {
    expect(withPhysiotherapy([], 'sprained my ankle playing cricket', catalog, 'physio')[0].id).toBe('p-sport');
    expect(withPhysiotherapy([], 'I have fever and cough', catalog, 'physio')).toEqual([]);
  });

  it('the model may suggest follow-up doctors in an emergency, but nothing else', () => {
    const parsed = parseModelReply(JSON.stringify({
      stage: 'EMERGENCY', topic: 'HEALTH', reply: 'Call 112 now.', followUps: [], usedSources: [],
      suggestedServices: [{ serviceRef: 'S2', reason: 'heart' }, { serviceRef: 'N3', reason: 'x' }],
    }), 0);
    expect(parsed.picks.map((p) => p.serviceRef)).toEqual(['S2']);
  });
});

describe('intake check', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { intakeGaps, wantsToSkipIntake } = require('../../../../src/modules/ai-assistant/ai.intake');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isPlaybook } = require('../../../../src/modules/ai-assistant/ai.vector-store');
  const none = { symptoms: [], conditions: [], interestedServices: [] };

  it('asks who, then age, then the problem', () => {
    expect(intakeGaps(none)).toEqual(['WHO', 'AGE', 'PROBLEM']);
    expect(intakeGaps({ ...none, forWhom: 'PARENT' })).toEqual(['AGE', 'PROBLEM']);
    expect(intakeGaps({ ...none, forWhom: 'PARENT', patientAge: 70, symptoms: ['knee pain'] })).toEqual([]);
  });

  it("uses the signed-in patient's own age only when the care is for them", () => {
    expect(intakeGaps({ ...none, forWhom: 'SELF', symptoms: ['fever'] }, { age: 34 })).toEqual([]);
    expect(intakeGaps({ ...none, forWhom: 'CHILD', symptoms: ['fever'] }, { age: 34 })).toEqual(['AGE']);
  });

  it('lets "just show me" and price questions through', () => {
    expect(wantsToSkipIntake('just show me the doctors')).toBe(true);
    expect(wantsToSkipIntake('what services do you have')).toBe(true);
    expect(wantsToSkipIntake('physiotherapy price kitna hai')).toBe(true);
    expect(wantsToSkipIntake('I want to book a doctor')).toBe(false);
    expect(wantsToSkipIntake('need a nurse at home')).toBe(false);
  });

  it('spots conversation-rule PDFs by title or category', () => {
    expect(isPlaybook('Docnity Simple AI Chat Booking Flow Nursing Caretaker v2')).toBe(true);
    expect(isPlaybook('Anything', 'Conversation rules')).toBe(true);
    expect(isPlaybook('Docnity Health Knowledge Base', null)).toBe(false);
  });
});

describe('answers to the assistant are never out of scope', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isOutOfScope } = require('../../../../src/modules/ai-assistant/ai.guardrails');

  it('an age or a range is not maths', () => {
    for (const t of ['60-75', '72', '40 - 60', '18-40', '1.5']) expect(isOutOfScope(t)).toBe(false);
    for (const t of ['12*8', '5+5', '2^10', '100/4', '3 x 4']) expect(isOutOfScope(t)).toBe(true);
  });

  it('after a question, the reply is an answer; hard blocks still apply', () => {
    expect(isOutOfScope('what is 12 + 8', { awaitingAnswer: true })).toBe(false);
    expect(isOutOfScope('write python code for a todo app', { awaitingAnswer: true })).toBe(true);
  });
});

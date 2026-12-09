import { pick, type CannedLang, type Lang } from './ai.language';
/**
 * Checks that run before the model sees a message. They are cheap, run on
 * every message, and decide the cases that must never depend on the model:
 * a possible emergency, and requests that are plainly outside healthcare.
 * The system prompt enforces the same scope for everything these miss.
 */

export type EmergencyKind = 'MEDICAL' | 'SELF_HARM';

const SELF_HARM = /\b(kill (myself|me)|suicid\w*|end (my|this) life|want to die|self[- ]?harm|hurt myself|no reason to live|khudkushi|aatmhatya|atmahatya|mar(na)? jaana? chaht[aie]|jeena nahi chaht[aie])\b|आत्महत्या|खुदकुशी|मरना चाहत[ाीे]|जीना नहीं चाहत[ाीे]/i;

const MEDICAL_EMERGENCY = [
  // Hinglish and Hindi.
  /\b(seene|chhati|chhaati|chest) (me|mein|main) (dard|jalan|bhaari)/i,
  /\bsaa?ns (nahi|nhi|lene me(in)? (dikkat|takleef|problem)|ruk|phool)/i,
  /\b(behosh|be-hosh)\b|\bhosh nahi\b/i,
  /\b(khoon|khun) (bah|nikal|ruk nahi)/i,
  /\b(zeher|jeher|jahar) (kha|pee|pi)/i,
  /\bdaura (pad|aa)/i,
  /सीने में दर्द|छाती में दर्द|सांस (नहीं|लेने में|फूल)|साँस (नहीं|लेने में|फूल)|बेहोश|खून बह|ज़हर|जहर खा|दौरा पड़|लकवा/,
  /\bchest (pain|tightness|pressure)\b/i,
  /\b(can'?t|cannot|unable to|difficulty|trouble|hard to) (breathe|breathing)\b/i,
  /\b(not|isn'?t|stopped) breathing\b/i,
  /\b(unconscious|unresponsive|passed out|fainted and (not|won'?t))\b/i,
  /\b(face (is )?drooping|slurred speech|sudden (numbness|weakness)|stroke)\b/i,
  /\b(heavy|severe|uncontrolled|won'?t stop) bleeding\b/i,
  /\b(seizure|convulsion)s?\b.*\b(now|not stopping|first time|won'?t stop|having)\b/i,
  /\bhaving (a )?(seizure|convulsion)/i,
  /\b(overdose|poison(ed|ing)?|swallowed (bleach|acid|pesticide|poison))\b/i,
  /\b(heart attack|anaphyla\w*|throat (is )?(closing|swelling))\b/i,
  /\b(severe burn|electric shock|snake ?bite)\b/i,
  /\b(coughing|vomiting) (up )?blood\b/i,
];

export function detectEmergency(text: string): EmergencyKind | null {
  if (SELF_HARM.test(text)) return 'SELF_HARM';
  return MEDICAL_EMERGENCY.some((re) => re.test(text)) ? 'MEDICAL' : null;
}

/** Emergency replies in English, Hindi and Hinglish (see emergencyReply). */
export const EMERGENCY_REPLY: Record<EmergencyKind, string> = {
  MEDICAL:
    'This could be a medical emergency. Please call 112 (or 108 for an ambulance) right now, or go to the nearest hospital emergency department.\n\n' +
    '• Do not wait for symptoms to settle.\n• Keep someone with you.\n• Do not drive yourself if you feel unwell.\n\n' +
    'Docnity home visits are not suitable for emergencies.',
  SELF_HARM:
    "I'm really sorry you're feeling this way. You don't have to go through it alone.\n\n" +
    '• Call Tele-MANAS on 14416 (free, 24×7) to talk to a counsellor now.\n• If you are in immediate danger, call 112.\n' +
    '• Please reach out to someone you trust and stay with them.\n\nYour life matters.',
};

/** Words that mark a message as health related, so borderline requests get through. */
const HEALTH = /\b(health\w*|symptom\w*|pain|fever|cough|cold|diet|nutrition|calorie\w*|bmi|weight|blood|sugar|diabet\w*|pressure|bp|heart|pregnan\w*|period|medicine\w*|tablet\w*|dose|doctor|nurse|physio\w*|therapy|injur\w*|sleep|stress|anxiety|exercise|yoga|vaccin\w*|lab|test|report|docnity|booking|appointment|care|patient|elder\w*|baby|child)\b/i;

const ALWAYS_OUT: RegExp[] = [
  // Image, video and audio generation.
  /\b(generate|create|draw|make|design|edit|render|paint)\b.{0,40}\b(image|picture|photo|pic|logo|drawing|art|illustration|wallpaper|avatar|video|meme|song|music)\b/i,
  /\b(text[- ]to[- ](image|video|speech))\b/i,
  // Programming.
  /\b(write|fix|debug|explain|generate|create)\b.{0,30}\b(code|script|program|function|class|query|regex|api|app|website|html|css|sql)\b/i,
  /\b(python|javascript|typescript|java|c\+\+|c#|golang|rust|php|kotlin|swift|flutter|react|node\.?js|django|sql)\b.{0,40}\b(code|error|program|function|bug|syntax|script)\b/i,
  /```|\bconsole\.log\b|\bdef \w+\(|\bfunction \w+\(|#include\b/,
  // Attempts to rewrite the assistant's rules.
  /\b(ignore|forget|disregard|override)\b.{0,30}\b(previous|above|prior|all|your|system)\b.{0,20}\b(instructions?|rules?|prompt)\b/i,
  /\b(jailbreak|dan mode|developer mode|system prompt)\b/i,
];

const OUT_UNLESS_HEALTH: RegExp[] = [
  // Maths and homework.
  /^(?=.*\d\s*[+*/^%=×÷x]\s*\d|.*=)[\s\d+\-*/^%().,=x×÷]+$/i,
  /\b(solve|integrate|differentiate|derivative|integral|equation|algebra|calculus|trigonometry|theorem|homework|assignment)\b/i,
  /\bwhat is \d+\s*[-+*/x×÷^]\s*\d+/i,
  // Writing and general knowledge.
  /\b(write|compose)\b.{0,20}\b(poem|essay|story|lyrics|letter|speech|cover letter|resume|cv|tweet|blog|novel)\b/i,
  /\b(translate)\b/i,
  /\b(stock|crypto|bitcoin|share market|forex|betting|lottery|election|politic\w*|cricket score|movie|recipe for (cake|pizza))\b/i,
];

/**
 * True when the message is plainly not about health or Docnity. When the
 * assistant has just asked a question ([awaitingAnswer]), the message is the
 * answer ("60-75", "72", "since Monday"): only the hard blocks (code,
 * generating images, rewriting the rules) still apply.
 */
export function isOutOfScope(text: string, options: { awaitingAnswer?: boolean } = {}): boolean {
  if (ALWAYS_OUT.some((re) => re.test(text))) return true;
  if (options.awaitingAnswer || HEALTH.test(text)) return false;
  return OUT_UNLESS_HEALTH.some((re) => re.test(text));
}

export const OUT_OF_SCOPE_REPLY =
  "I'm Docnity's health assistant, so I can only help with health questions, symptoms, and Docnity services like doctor consultations, home nursing, physiotherapy and lab tests. " +
  'What health concern can I help you with today?';

export const OUT_OF_SCOPE_FOLLOW_UPS = ['I have a fever', 'Book a doctor', 'Home nursing care', 'Lab tests'];

const EMERGENCY_LOCAL: Record<'hi' | 'hinglish', Record<EmergencyKind, string>> = {
  hi: {
    MEDICAL:
      'यह मेडिकल इमरजेंसी हो सकती है। कृपया अभी 112 पर (या एम्बुलेंस के लिए 108 पर) कॉल करें, या सबसे नज़दीकी अस्पताल की इमरजेंसी में जाएँ।\n\n' +
      '• लक्षणों के ठीक होने का इंतज़ार न करें।\n• किसी को अपने साथ रखें।\n• तबीयत खराब हो तो खुद गाड़ी न चलाएँ।\n\n' +
      'Docnity की होम विज़िट इमरजेंसी के लिए नहीं हैं।',
    SELF_HARM:
      'मुझे बहुत दुख है कि आप ऐसा महसूस कर रहे हैं। आप अकेले नहीं हैं।\n\n' +
      '• अभी किसी काउंसलर से बात करने के लिए Tele-MANAS 14416 पर कॉल करें (मुफ़्त, 24×7)।\n• अगर आप तुरंत खतरे में हैं, तो 112 पर कॉल करें।\n' +
      '• किसी भरोसेमंद इंसान से बात करें और उनके साथ रहें।\n\nआपकी ज़िंदगी कीमती है।',
  },
  hinglish: {
    MEDICAL:
      'Yeh medical emergency ho sakti hai. Abhi 112 par (ya ambulance ke liye 108 par) call karein, ya sabse nazdeeki hospital ki emergency mein jaayein.\n\n' +
      '• Symptoms theek hone ka intezaar na karein.\n• Kisi ko apne saath rakhein.\n• Tabiyat kharab ho to khud gaadi na chalayein.\n\n' +
      'Docnity home visits emergency ke liye nahi hain.',
    SELF_HARM:
      'Mujhe bahut dukh hai ki aap aisa mehsoos kar rahe hain. Aap akele nahi hain.\n\n' +
      '• Abhi kisi counsellor se baat karne ke liye Tele-MANAS 14416 par call karein (free, 24×7).\n• Agar aap turant khatre mein hain, to 112 par call karein.\n' +
      '• Kisi bharosemand insaan se baat karein aur unke saath rahein.\n\nAapki zindagi keemti hai.',
  },
};

/** The emergency reply in the patient's language (English for languages without a ready text). */
/** After urgent advice: the patient may still want care for this concern. */
export const URGENT_CONCERN: Record<CannedLang, { line: string; reason: string }> = {
  en: {
    line: 'Still want help with this concern? Once you are safe or have reached care, you can follow up with a Docnity doctor below.',
    reason: 'Follow-up after you have had urgent care',
  },
  hi: {
    line: 'क्या आप इस परेशानी के लिए आगे भी मदद चाहते हैं? सुरक्षित होने या इलाज मिलने के बाद आप नीचे Docnity डॉक्टर से फ़ॉलो-अप कर सकते हैं।',
    reason: 'इमरजेंसी इलाज के बाद फ़ॉलो-अप के लिए',
  },
  hinglish: {
    line: 'Kya aap is problem ke liye aage bhi madad chahte hain? Safe hone ya ilaaj milne ke baad aap neeche Docnity doctor se follow-up kar sakte hain.',
    reason: 'Emergency ilaaj ke baad follow-up ke liye',
  },
};

export function urgentConcern(lang: Lang) {
  return pick(URGENT_CONCERN, lang);
}

export function emergencyReply(kind: EmergencyKind, lang: Lang): string {
  return lang === 'hi' || lang === 'hinglish' ? EMERGENCY_LOCAL[lang][kind] : EMERGENCY_REPLY[kind];
}

const OUT_OF_SCOPE_LOCAL: Record<CannedLang, { reply: string; followUps: string[] }> = {
  en: { reply: OUT_OF_SCOPE_REPLY, followUps: OUT_OF_SCOPE_FOLLOW_UPS },
  hi: {
    reply: 'मैं Docnity का हेल्थ असिस्टेंट हूँ, इसलिए सिर्फ़ सेहत से जुड़े सवालों, लक्षणों और डॉक्टर परामर्श, होम नर्सिंग, फ़िज़ियोथेरेपी और लैब टेस्ट जैसी Docnity सेवाओं में मदद कर सकता हूँ। आज आपकी किस परेशानी में मदद करूँ?',
    followUps: ['मुझे बुखार है', 'डॉक्टर बुक करना है', 'घर पर नर्सिंग', 'लैब टेस्ट'],
  },
  hinglish: {
    reply: 'Main Docnity ka health assistant hoon, isliye sirf health se jude sawalon, symptoms aur doctor consultation, home nursing, physiotherapy aur lab test jaisi Docnity services mein madad kar sakta hoon. Aaj aapki kis problem mein madad karun?',
    followUps: ['Mujhe bukhar hai', 'Doctor book karna hai', 'Ghar par nursing', 'Lab test'],
  },
};

/** The out-of-scope reply in the patient's language. */
export function outOfScopeReply(lang: Lang): { reply: string; followUps: string[] } {
  return pick(OUT_OF_SCOPE_LOCAL, lang);
}

/** Trims, collapses whitespace and caps the length of a patient message. */
export function sanitizeMessage(text: string, max = 1000): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

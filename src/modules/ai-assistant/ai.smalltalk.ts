import { cannedLang, detectLanguage, type CannedLang } from './ai.language';
/**
 * Greetings, thanks, goodbyes and "what is Docnity" questions, answered
 * without Gemini so they cost nothing. A message counts only when it is
 * small talk from start to end: "hi, I have a fever" still goes to the model.
 * Keep the wording in step with the app's copy (lib/features/ai/ai_small_talk.dart).
 */

export interface SmallTalkReply {
  kind: 'GREETING' | 'HOW_ARE_YOU' | 'THANKS' | 'BYE' | 'ABOUT_DOCNITY' | 'ABOUT_ASSISTANT' | 'ACK';
  reply: string;
  followUps: string[];
}

const START = ['I have a fever', 'Book a doctor', 'Home nursing care', 'Lab tests at home'];

export const ABOUT_DOCNITY =
  'Docnity is a home healthcare platform. Through the app you can:\n' +
  '• Consult doctors by speciality: General Physician, Paediatrician, Gynaecologist, Dermatologist, Orthopaedic and Cardiologist\n' +
  '• Get nursing at home: injections, IV therapy, wound dressing, catheter care and vaccination\n' +
  '• Arrange long-term care: elderly care, bedridden and chronic illness care, dementia and palliative care, caretakers and attendants\n' +
  '• Book physiotherapy at home\n' +
  '• Book lab tests with home sample collection\n\n' +
  'Tell me what you need, or describe a health concern and I will guide you to the right care.';

const REPLIES: Record<SmallTalkReply['kind'], Omit<SmallTalkReply, 'kind'>> = {
  GREETING: {
    reply: "Hello! I'm Docnity AI. I can help you understand a health concern, find the right Docnity service, or show you how to use the app. How are you feeling today?",
    followUps: START,
  },
  HOW_ARE_YOU: {
    reply: "I'm doing well, thank you for asking! More importantly, how are you feeling? Tell me about any health concern and I'll help.",
    followUps: START,
  },
  THANKS: {
    reply: "You're welcome! If anything else comes up, I'm here. Take care of yourself.",
    followUps: ['I have another question', 'Book a doctor'],
  },
  BYE: {
    reply: 'Take care! If you feel unwell or need help with a booking, just message me. In an emergency, call 112 or 108.',
    followUps: [],
  },
  ABOUT_DOCNITY: { reply: ABOUT_DOCNITY, followUps: ['Book a doctor', 'Home nursing care', 'Physiotherapy at home', 'Lab tests at home'] },
  ABOUT_ASSISTANT: {
    reply: "I'm Docnity AI, the health assistant in the Docnity app. I can explain symptoms in simple words, ask a few questions to understand your concern, and suggest the right Docnity service to book. I can't diagnose or prescribe, and I only help with health and Docnity. For emergencies, call 112 or 108.",
    followUps: START,
  },
  ACK: {
    reply: 'Okay! Is there a health concern or a Docnity service I can help you with?',
    followUps: START,
  },
};

const FILLER = String.raw`(?:\s*(?:docnity(?: ai)?|there|bot|ji|sir|madam|mam|team|dear|everyone|again|जी|डॉकनिटी|बॉट))*`;
const END = String.raw`[\s!.?,:)\u{1F300}-\u{1FAFF}☀-➿]*$`;
const whole = (body: string) => new RegExp(String.raw`^\s*(?:${body})${FILLER}${END}`, 'iu');

const PATTERNS: [SmallTalkReply['kind'], RegExp][] = [
  ['GREETING', whole(String.raw`नमस्ते|नमस्कार|प्रणाम|हेलो|हैलो|हाय|सुप्रभात|शुभ (?:प्रभात|संध्या)|h+i+|h+e+l+o+|hey+|hii+|hai|hola|namaste|namaskar|namaskaram|vanakkam|sat sri akal|salaam|assalam(?:u|o) ?alaikum|good (?:morning|afternoon|evening|day)|gm|yo|sup|what'?s up|hello+ hi|hi+ hello`)],
  ['HOW_ARE_YOU', whole(String.raw`(?:आप )?कैसे (?:हो|हैं)(?: आप)?|क्या हाल (?:है|हैं)|(?:hi |hello |hey )?how are (?:you|u)(?: doing)?|how r u|how do you do|kaise ho|kaise hain(?: aap)?|kya haal(?: hai)?|aap kaise ho`)],
  ['THANKS', whole(String.raw`धन्यवाद|शुक्रिया|बहुत (?:धन्यवाद|शुक्रिया)|(?:ok(?:ay)? )?(?:thanks?(?: you)?(?: so much| a lot| very much)?|thank u|thx|ty|dhanyavaad|dhanyawad|shukriya|great thanks|that helps?|helpful)`)],
  ['BYE', whole(String.raw`अलविदा|फिर मिलेंगे|शुभ रात्रि|bye+|good ?bye|see (?:you|u)(?: later)?|tata|good night|gn|take care|alvida`)],
  ['ABOUT_DOCNITY', whole(String.raw`(?:डॉकनिटी|docnity) (?:क्या है|के बारे में (?:बताओ|बताइए|बताएं))|(?:डॉकनिटी|आप) (?:कौन सी|क्या क्या|क्या) सेवाएं? (?:देते|देती|देता) (?:हो|हैं|है)|(?:docnity|aap) (?:kya kya|kaun si|kaun kaun si|konsi) services? (?:deta|deti|dete|provide karta|provide karte) (?:hai|hain|ho)|kaun kaun si services (?:hai|hain)|(?:what(?:'s| is)|tell me (?:about|more about)|explain|about|who (?:is|are)|kya hai)\s+(?:the\s+)?(?:docnity|this app|the app|your app|your company|your services|docnity app|docnity services)|(?:docnity|docnity app) (?:kya hai|ke bare me(?:in)? batao)|(?:what|which)(?: all| kind of| type of| types of)? (?:services?|care|facilities|treatments?)(?: (?:do|does|is|are|can))?(?: (?:you|docnity|this app|the app|u))?(?: (?:is|are))? (?:provid\w*|offer\w*|giv\w*|ha(?:ve|s)|do|available)(?: (?:by|on|in|at) (?:docnity|this app|the app))?|(?:list|show)(?: me)?(?: (?:of|all))?(?: (?:your|docnity|the))? services|(?:docnity|your|all) services|services (?:of|on|by|at) docnity|what (?:can i|do you) (?:book|offer) (?:here|on docnity|in this app)`)],
  ['ABOUT_ASSISTANT', whole(String.raw`(?:आप|तुम) कौन (?:हो|हैं)|(?:आप|तुम) क्या कर (?:सकते|सकती) (?:हो|हैं)|aap kya kar sakte (?:ho|hain)|who are (?:you|u)|what are (?:you|u)|what can (?:you|u) do|what do (?:you|u) do|how can (?:you|u) help(?: me)?|are (?:you|u) (?:a )?(?:bot|robot|human|ai|real)|tum kaun ho|aap kaun ho|help|what is docnity ai`)],
  ['ACK', whole(String.raw`ठीक है|अच्छा|ओके|ठीक|ok(?:ay)?|okk+|k|kk|fine|cool|nice|great|alright|sure|hmm+|achha|acha|theek hai|thik hai`)],
];

const START_LOCAL = {
  hi: ['मुझे बुखार है', 'डॉक्टर बुक करना है', 'घर पर नर्सिंग', 'घर पर लैब टेस्ट'],
  hinglish: ['Mujhe bukhar hai', 'Doctor book karna hai', 'Ghar par nursing', 'Ghar par lab test'],
};

const REPLIES_LOCAL: Record<'hi' | 'hinglish', Record<SmallTalkReply['kind'], Omit<SmallTalkReply, 'kind'>>> = {
  hi: {
    GREETING: { reply: 'नमस्ते! मैं Docnity AI हूँ। मैं आपकी सेहत से जुड़ी परेशानी समझने, सही Docnity सेवा ढूँढने या ऐप इस्तेमाल करने में मदद कर सकता हूँ। आज आप कैसा महसूस कर रहे हैं?', followUps: START_LOCAL.hi },
    HOW_ARE_YOU: { reply: 'मैं ठीक हूँ, पूछने के लिए धन्यवाद! आप बताइए, आपकी तबीयत कैसी है? अपनी कोई भी सेहत की परेशानी बताइए, मैं मदद करूँगा।', followUps: START_LOCAL.hi },
    THANKS: { reply: 'आपका स्वागत है! कुछ और पूछना हो तो मैं यहीं हूँ। अपना ख्याल रखिए।', followUps: ['एक और सवाल है', 'डॉक्टर बुक करना है'] },
    BYE: { reply: 'अपना ख्याल रखिए! तबीयत खराब लगे या बुकिंग में मदद चाहिए तो मुझे मैसेज कीजिए। इमरजेंसी में 112 या 108 पर कॉल करें।', followUps: [] },
    ABOUT_DOCNITY: {
      reply: 'Docnity एक होम हेल्थकेयर प्लेटफ़ॉर्म है। ऐप से आप:\n' +
        '• स्पेशलिटी के हिसाब से डॉक्टर से परामर्श ले सकते हैं: जनरल फ़िज़िशियन, बच्चों के डॉक्टर, स्त्री रोग, त्वचा, हड्डी और हृदय रोग विशेषज्ञ\n' +
        '• घर पर नर्सिंग: इंजेक्शन, IV थेरेपी, घाव की ड्रेसिंग, कैथेटर केयर और टीकाकरण\n' +
        '• लंबी देखभाल: बुज़ुर्गों की देखभाल, बिस्तर पर रहने वाले और पुरानी बीमारी के मरीज़, डिमेंशिया और पैलिएटिव केयर, केयरटेकर और अटेंडेंट\n' +
        '• घर पर फ़िज़ियोथेरेपी\n• घर से सैंपल लेकर लैब टेस्ट\n\n' +
        'बताइए आपको क्या चाहिए, या अपनी सेहत की परेशानी बताइए, मैं सही देखभाल तक पहुँचने में मदद करूँगा।',
      followUps: ['डॉक्टर बुक करना है', 'घर पर नर्सिंग', 'घर पर फ़िज़ियोथेरेपी', 'घर पर लैब टेस्ट'],
    },
    ABOUT_ASSISTANT: { reply: 'मैं Docnity AI हूँ, Docnity ऐप का हेल्थ असिस्टेंट। मैं लक्षणों को आसान शब्दों में समझा सकता हूँ, आपकी परेशानी समझने के लिए कुछ सवाल पूछ सकता हूँ और बुक करने के लिए सही Docnity सेवा सुझा सकता हूँ। मैं डायग्नोसिस या दवा नहीं लिख सकता, और सिर्फ़ सेहत और Docnity से जुड़ी मदद करता हूँ। इमरजेंसी में 112 या 108 पर कॉल करें।', followUps: START_LOCAL.hi },
    ACK: { reply: 'ठीक है! क्या कोई सेहत की परेशानी या Docnity सेवा है जिसमें मैं मदद करूँ?', followUps: START_LOCAL.hi },
  },
  hinglish: {
    GREETING: { reply: 'Namaste! Main Docnity AI hoon. Main aapki health problem samajhne, sahi Docnity service dhoondhne ya app use karne mein madad kar sakta hoon. Aaj aap kaisa feel kar rahe hain?', followUps: START_LOCAL.hinglish },
    HOW_ARE_YOU: { reply: 'Main theek hoon, poochhne ke liye shukriya! Aap bataiye, aapki tabiyat kaisi hai? Koi bhi health problem ho to bataiye, main madad karunga.', followUps: START_LOCAL.hinglish },
    THANKS: { reply: 'Aapka swagat hai! Kuch aur poochhna ho to main yahin hoon. Apna khayal rakhiye.', followUps: ['Ek aur sawal hai', 'Doctor book karna hai'] },
    BYE: { reply: 'Apna khayal rakhiye! Tabiyat kharab lage ya booking mein madad chahiye to mujhe message kijiye. Emergency mein 112 ya 108 par call karein.', followUps: [] },
    ABOUT_DOCNITY: {
      reply: 'Docnity ek home healthcare platform hai. App se aap:\n' +
        '• Speciality ke hisaab se doctor se consult kar sakte hain: General Physician, Paediatrician, Gynaecologist, Dermatologist, Orthopaedic aur Cardiologist\n' +
        '• Ghar par nursing: injection, IV therapy, wound dressing, catheter care aur vaccination\n' +
        '• Long-term care: elderly care, bedridden aur chronic illness care, dementia aur palliative care, caretaker aur attendant\n' +
        '• Ghar par physiotherapy\n• Ghar se sample lekar lab test\n\n' +
        'Bataiye aapko kya chahiye, ya apni health problem bataiye, main sahi care tak pahunchne mein madad karunga.',
      followUps: ['Doctor book karna hai', 'Ghar par nursing', 'Ghar par physiotherapy', 'Ghar par lab test'],
    },
    ABOUT_ASSISTANT: { reply: 'Main Docnity AI hoon, Docnity app ka health assistant. Main symptoms ko aasaan shabdon mein samjha sakta hoon, aapki problem samajhne ke liye kuch sawal pooch sakta hoon aur book karne ke liye sahi Docnity service suggest kar sakta hoon. Main diagnosis ya dawai nahi likh sakta, aur sirf health aur Docnity se judi madad karta hoon. Emergency mein 112 ya 108 par call karein.', followUps: START_LOCAL.hinglish },
    ACK: { reply: 'Theek hai! Koi health problem ya Docnity service hai jismein main madad karun?', followUps: START_LOCAL.hinglish },
  },
};

const replyFor = (kind: SmallTalkReply['kind'], lang: CannedLang): SmallTalkReply =>
  ({ kind, ...(lang === 'en' ? REPLIES[kind] : REPLIES_LOCAL[lang][kind]) });

/**
 * The canned reply for a pure small-talk message, or null. When the assistant
 * has just asked a question, "ok" / "help" are answers to it and go to the model.
 */
export function matchSmallTalk(text: string, options: { awaitingAnswer?: boolean } = {}): SmallTalkReply | null {
  const message = text.trim();
  if (!message || message.length > 80) return null;
  // Other languages get their answer from Gemini, in that language.
  const lang = cannedLang(detectLanguage(message));
  if (!lang) return null;
  for (const [kind, pattern] of PATTERNS) {
    if (!pattern.test(message)) continue;
    if (options.awaitingAnswer && (kind === 'ACK' || (kind === 'ABOUT_ASSISTANT' && /^\s*help\b/i.test(message)))) return null;
    return replyFor(kind, lang);
  }
  return null;
}

/** True when the assistant's last message asked the patient something. */
export function assistantAskedQuestion(history: { role: string; content: string }[]): boolean {
  const last = [...history].reverse().find((h) => h.role !== 'USER');
  return !!last && /\?/.test(last.content.slice(-160));
}

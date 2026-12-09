/**
 * Which language a patient wrote in, so every reply (free or from Gemini)
 * comes back in the same language and script. Keep in step with the app's
 * lib/features/ai/ai_language.dart.
 */

export type Lang =
  | 'en' | 'hi' | 'hinglish' | 'mr'
  | 'bn' | 'pa' | 'gu' | 'or' | 'ta' | 'te' | 'kn' | 'ml' | 'ur'
  // Gujarati and Marathi typed in Roman (English) letters.
  | 'gu-Latn' | 'mr-Latn';

/** Languages with ready-written free replies; others always go to Gemini. */
export type CannedLang = 'en' | 'hi' | 'hinglish';

export const LANGUAGE_NAME: Record<Lang, string> = {
  en: 'English',
  hi: 'Hindi in Devanagari script (if it is actually Marathi or Nepali, use that language)',
  mr: 'Marathi in Devanagari script (NOT Hindi)',
  'gu-Latn': 'Gujarati written in Roman (English) letters, like "tamne kem chhe", NOT Hindi or Hinglish',
  'mr-Latn': 'Marathi written in Roman (English) letters, like "tumhala kay hota", NOT Hindi or Hinglish',
  hinglish: 'Hinglish: Hindi written in Roman (English) letters, mixed with English words',
  bn: 'Bengali (Bangla script)',
  pa: 'Punjabi (Gurmukhi script)',
  gu: 'Gujarati (Gujarati script)',
  or: 'Odia (Odia script)',
  ta: 'Tamil (Tamil script)',
  te: 'Telugu (Telugu script)',
  kn: 'Kannada (Kannada script)',
  ml: 'Malayalam (Malayalam script)',
  ur: 'Urdu (Urdu script)',
};

const SCRIPTS: [Lang, RegExp][] = [
  ['hi', /[ऀ-ॿ]/g],
  ['bn', /[ঀ-৿]/g],
  ['pa', /[਀-੿]/g],
  ['gu', /[઀-૿]/g],
  ['or', /[଀-୿]/g],
  ['ta', /[஀-௿]/g],
  ['te', /[ఀ-౿]/g],
  ['kn', /[ಀ-೿]/g],
  ['ml', /[ഀ-ൿ]/g],
  ['ur', /[؀-ۿ]/g],
];

/** Hindi words that are not English words: one is enough to call it Hinglish. */
const HINGLISH_STRONG = new Set([
  'hai', 'hain', 'hoon', 'hun', 'mujhe', 'mujhko', 'mera', 'meri', 'mere', 'humein', 'hume', 'kya', 'kyaa', 'kaise', 'kaisa', 'kaisi',
  'nahi', 'nahin', 'nhi', 'kab', 'kyun', 'kyu', 'kitna', 'kitni', 'kitne', 'batao', 'bataiye', 'bataye', 'bataen', 'karna', 'karo',
  'kare', 'karein', 'karu', 'karun', 'hoga', 'hogi', 'raha', 'rahi', 'rahe', 'tha', 'thi', 'aur', 'bhi', 'lekin', 'dard', 'bukhar',
  'khansi', 'zukam', 'jukam', 'ulti', 'chakkar', 'kamzori', 'sardi', 'theek', 'thik', 'accha', 'acha', 'achha', 'haan', 'ji',
  'liye', 'wala', 'wali', 'chahiye', 'dawai', 'dawa', 'jaldi', 'abhi', 'kal', 'aaj', 'aap', 'apna', 'apni', 'tabiyat', 'pet',
  'sir', 'gala', 'namaste', 'namaskar', 'dhanyavaad', 'dhanyawad', 'shukriya', 'bahut', 'thoda', 'zyada', 'jyada', 'din', 'raat',
  'subah', 'shaam', 'bacche', 'baccha', 'beta', 'maa', 'papa', 'dadi', 'nani', 'bimari', 'ilaaj', 'ilaj', 'kuch',
]);
/** Common in Hinglish but also short English-looking words: two are needed. */
const HINGLISH_WEAK = new Set(['ho', 'se', 'ko', 'ka', 'ki', 'ke', 'ne', 'mein', 'me', 'par', 'pe', 'to', 'na', 'ye', 'yeh', 'woh', 'wo']);

/** Gujarati words typed in Roman letters (not Hindi or English words). */
const GUJARATI_ROMAN = new Set([
  'mane', 'mara', 'mari', 'maru', 'mare', 'tame', 'tamne', 'tamaru', 'tamari', 'tamara', 'amne', 'amaru', 'chhe', 'che', 'chho',
  'cho', 'chhu', 'chu', 'nathi', 'hatu', 'hati', 'hata', 'shu', 'kem', 'kevi', 'kevu', 'kevo', 'kyare', 'thay', 'thai', 'thayu',
  'thaya', 'khub', 'ghanu', 'ghani', 'taav', 'tav', 'dukhe', 'dukhavo', 'maathu', 'mathu', 'petma', 'pet ma', 'aaje', 'kale', 'karvu',
  'karvanu', 'joie', 'joiye', 'ane', 'mate', 'saru', 'saras', 'ben', 'bapu', 'dikro', 'dikri', 'ghare', 'davakhanu', 'dava', 'ulti',
  'shardi', 'udhras', 'dukhava', 'lagyu', 'lage', 'avjo', 'aavjo',
]);
/** Marathi words typed in Roman letters (not Hindi or English words). */
const MARATHI_ROMAN = new Set([
  'mala', 'majha', 'majhi', 'majhe', 'maza', 'mazi', 'maze', 'tumhi', 'tumhala', 'tumcha', 'tumchi', 'aamhi', 'amhala', 'aahe',
  'ahe', 'aahet', 'ahet', 'nahiye', 'kay', 'kasa', 'kashi', 'kase', 'kuthe', 'kevha', 'khup', 'taap', 'dukhat', 'dukhte', 'dukhtay',
  'doka', 'zala', 'zali', 'zale', 'jhala', 'jhali', 'jhale', 'karaycha', 'karaychi', 'pahije', 'udya', 'aani', 'ani', 'sathi',
  'kiti', 'hota', 'hoti', 'hote', 'ghari', 'davakhana', 'aai', 'baba', 'mulga', 'mulgi', 'bara', 'thik', 'sangaa', 'sanga',
  'sangu', 'khokla', 'sardi', 'ulti', 'vatte', 'vatat', 'yeta', 'yete',
]);
/** Marathi words in Devanagari that Hindi does not use. */
const MARATHI_DEVANAGARI = /(^|[\s,.!?।])(आहे|आहेत|मला|माझा|माझी|माझे|तुम्ही|तुम्हाला|खूप|झाला|झाली|झाले|करायचं|करायचा|पाहिजे|काय|कसा|कशी|कुठे|उद्या|आणि|साठी|नाहीये|दुखतंय|दुखत|ताप)(?=$|[\s,.!?।])/g;

/** Detects the language and script of a message. */
export function detectLanguage(text: string): Lang {
  let best: Lang | null = null;
  let bestCount = 0;
  for (const [lang, re] of SCRIPTS) {
    const count = text.match(re)?.length ?? 0;
    if (count > bestCount) { best = lang; bestCount = count; }
  }
  const letters = text.match(/[A-Za-z]/g)?.length ?? 0;
  // A native script wins unless it is only a word or two in an English message.
  if (best && bestCount * 2 >= letters) {
    // Marathi shares Devanagari with Hindi: two Marathi-only words decide it.
    if (best === 'hi' && (text.match(MARATHI_DEVANAGARI)?.length ?? 0) >= 2) return 'mr';
    return best;
  }

  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (!words.length) return best ?? 'en';
  // Gujarati or Marathi in Roman letters, before Hinglish (they share a few words).
  const gu = words.filter((w) => GUJARATI_ROMAN.has(w)).length;
  const mr = words.filter((w) => MARATHI_ROMAN.has(w)).length;
  // Hindi grammar words that are not English words; "sir" and "pet" are English too.
  const strong = words.filter((w) => HINGLISH_STRONG.has(w) && w !== 'sir' && w !== 'pet').length;
  const weak = words.filter((w) => HINGLISH_WEAK.has(w)).length;
  const regional = Math.max(gu, mr);
  if (regional >= 2 || (regional === 1 && words.length <= 3 && strong === 0)) {
    if (regional > strong || (regional === strong && regional >= 2)) return gu >= mr ? 'gu-Latn' : 'mr-Latn';
  }
  if (strong >= 1 && (strong + weak >= 2 || words.length <= 3)) return 'hinglish';
  if (strong === 0 && weak >= 3) return 'hinglish';
  return 'en';
}

/** The language a ready-written reply can be given in, or null for "ask Gemini". */
export function cannedLang(lang: Lang): CannedLang | null {
  return lang === 'en' || lang === 'hi' || lang === 'hinglish' ? lang : null;
}

/** Picks the reply for a language, falling back to English. */
export function pick<T>(table: Record<CannedLang, T>, lang: Lang): T {
  return table[cannedLang(lang) ?? 'en'];
}

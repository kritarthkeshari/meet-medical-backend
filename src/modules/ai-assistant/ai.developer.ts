/**
 * Fixed answer for "who developed Docnity / its AI, app, website, backend or
 * admin?". It lives in code, not in the knowledge base, so it is the same in
 * every language and never depends on Gemini or uploaded documents.
 */

export const DEVELOPER_REPLY =
  'Docnity (its AI assistant, app, website, backend and admin panel) was developed by:\n' +
  'Developer: Shravan Thakur\n' +
  'Email: shrawankumar0147@gmail.com\n' +
  'LinkedIn: https://linkedin.com/in/shravan-thakur';

// What the question is about: Docnity or one of its parts.
const SUBJECT = String.raw`docnity|app|application|website|web ?site|site|backend|back end|admin|admin panel|dashboard|ai|assistant|chat ?bot|bot|you|your|this|platform|system|software|डॉकनिटी|ऐप|वेबसाइट|आप|तुम|इसे|इस`;
const BUILD_VERB = String.raw`develop\w*|built|build|made|make|creat\w*|design\w*|coded|code|program\w*|wrote|behind`;

const PATTERNS: RegExp[] = [
  // "who developed this app", "which company built docnity ai", "who is behind docnity"
  new RegExp(String.raw`\b(?:who|whom|which (?:company|team|person|developer))\b.{0,40}\b(?:${BUILD_VERB})\b`, 'i'),
  // "who is your developer", "docnity app developer name", "creator of this website"
  new RegExp(String.raw`\b(?:developer|developers|creator|creators|dev team)\b(?!\s*mode)`, 'i'),
  // Hinglish: "docnity kisne banaya", "ye app kisne develop kiya", "developer kaun hai"
  /\b(?:kisne|kis ne|kaun|kon)\b.{0,30}\b(?:banaya|banayi|banaai|banai|banaye|develop|design|code|build)/i,
  /\b(?:banaya|develop kiya|design kiya|build kiya)\b.{0,20}\b(?:kisne|kis ne|kaun|kon)\b/i,
  // Hindi: "डॉकनिटी किसने बनाया", "इसका डेवलपर कौन है"
  /(?:किसने|किस ने|कौन).{0,30}(?:बनाया|बनाई|बनाए|डेवलप|विकसित)|(?:डेवलपर|निर्माता)/,
];

const SUBJECT_RE = new RegExp(String.raw`(?:^|[^\p{L}])(?:${SUBJECT})(?:$|[^\p{L}])`, 'iu');

/** True when the message asks who developed Docnity or one of its parts. */
export function isDeveloperQuestion(text: string): boolean {
  const message = text.trim();
  if (!message || message.length > 200) return false;
  if (!PATTERNS.some((p) => p.test(message))) return false;
  // "who made my booking" is not about Docnity's makers; the subject must be Docnity or a part of it.
  return SUBJECT_RE.test(message) || /\b(?:developer|developers|creator|creators)\b|डेवलपर|निर्माता/i.test(message);
}

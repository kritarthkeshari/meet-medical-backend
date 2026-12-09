import { z } from 'zod';
import prisma from '../../utils/prisma';

/** Admin-editable assistant settings, stored as JSON in app_configs. */

const KEY = 'ai_assistant_settings';

/** '#RRGGBB', or '' for the default. */
const hexColor = z.string().trim().regex(/^(#[0-9a-fA-F]{6})?$/, 'Use a colour like #0D9488.');

export const settingsSchema = z.object({
  /** Off: the app keeps only its local guide; the chat endpoint refuses. */
  enabled: z.boolean(),
  /** Extra guidance appended to the system prompt (cannot override its rules). */
  extraInstructions: z.string().max(3000),
  /** Snippets retrieved per message. */
  topK: z.number().int().min(1).max(12),
  /** Minimum cosine similarity for a snippet to be used (0–1). */
  minScore: z.number().min(0).max(1),
  /**
   * Gemini answers each patient may get in a rolling 24 hours; 0 = no limit.
   * Free replies (greetings, "what is Docnity", emergency and out-of-scope
   * answers, and everything the app answers itself) do not count.
   */
  dailyLimit: z.number().int().min(0).max(1000),
  /** Show a note under health answers that no Docnity document covered. */
  cautionEnabled: z.boolean(),
  /** The note's text, shown as-is in the app and the admin test chat. */
  cautionMessage: z.string().trim().min(1).max(200),
  /** Raise a CRM lead when the assistant suggests a service to a patient. */
  leadCapture: z.boolean(),
  /** Branding shown in the app and website; empty images use the built-in mascot. */
  assistantName: z.string().trim().min(1).max(40),
  /** Avatar (upload key or URL): chat header, chat bubbles, banners, website. */
  avatarImage: z.string().trim().max(500),
  /** Animated logo (GIF or animated WebP) for the app's middle nav button. */
  navLogo: z.string().trim().max(500),
  /**
   * The middle nav button's colours as #RRGGBB; '' = the app's teal default.
   * Background is a gradient start → end; the ring sweeps light → deep.
   */
  navBgStart: hexColor,
  navBgEnd: hexColor,
  navRingLight: hexColor,
  navRingDeep: hexColor,
});

export const DEFAULT_ASSISTANT_NAME = 'Docnity AI';

export const DEFAULT_CAUTION = 'General guidance only. Please confirm with an expert.';

export type AiSettings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: AiSettings = {
  enabled: true,
  extraInstructions: '',
  topK: 6,
  minScore: 0.5,
  dailyLimit: 50,
  cautionEnabled: true,
  cautionMessage: DEFAULT_CAUTION,
  leadCapture: true,
  assistantName: DEFAULT_ASSISTANT_NAME,
  avatarImage: '',
  navLogo: '',
  navBgStart: '',
  navBgEnd: '',
  navRingLight: '',
  navRingDeep: '',
};

export interface AiBranding {
  name: string;
  /** Upload key or URL; null = use the built-in mascot. */
  avatarImage: string | null;
  navLogo: string | null;
  /** Nav button colours (#RRGGBB); null = the app's teal default. */
  navColors: { bgStart: string | null; bgEnd: string | null; ringLight: string | null; ringDeep: string | null };
}

/** The public branding (no auth): the app and website show it, falling back to their own assets. */
export function brandingOf(settings: AiSettings): AiBranding {
  return {
    name: settings.assistantName?.trim() || DEFAULT_ASSISTANT_NAME,
    avatarImage: settings.avatarImage?.trim() || null,
    navLogo: settings.navLogo?.trim() || null,
    navColors: {
      bgStart: settings.navBgStart?.trim() || null,
      bgEnd: settings.navBgEnd?.trim() || null,
      ringLight: settings.navRingLight?.trim() || null,
      ringDeep: settings.navRingDeep?.trim() || null,
    },
  };
}

let cached: { at: number; value: AiSettings } | null = null;

export async function getSettings(): Promise<AiSettings> {
  if (cached && Date.now() - cached.at < 30_000) return cached.value;
  const row = await prisma.appConfig.findUnique({ where: { key: KEY } });
  let value = DEFAULT_SETTINGS;
  if (row) {
    try {
      const parsed = settingsSchema.partial().safeParse(JSON.parse(row.value));
      if (parsed.success) value = { ...DEFAULT_SETTINGS, ...parsed.data };
    } catch { /* keep defaults */ }
  }
  cached = { at: Date.now(), value };
  return value;
}

export async function saveSettings(input: Partial<AiSettings>): Promise<AiSettings> {
  const value = settingsSchema.parse({ ...(await getSettings()), ...input });
  await prisma.appConfig.upsert({
    where: { key: KEY },
    create: { key: KEY, value: JSON.stringify(value) },
    update: { value: JSON.stringify(value) },
  });
  cached = { at: Date.now(), value };
  return value;
}

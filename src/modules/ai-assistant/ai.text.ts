/**
 * Text helpers for the knowledge base: cleaning extracted PDF text and
 * splitting it into overlapping chunks for embedding. Pure functions.
 */

export interface PageText {
  page: number;
  text: string;
}

export interface Chunk {
  position: number;
  page: number | null;
  content: string;
}

export interface ChunkOptions {
  /** Target characters per chunk (~4 chars per token). */
  size?: number;
  /** Characters carried over from the end of the previous chunk. */
  overlap?: number;
  /** Chunks shorter than this are merged into their neighbour or dropped. */
  minSize?: number;
}

/** Cleans PDF text: joins hyphenated line breaks, unwraps lines, keeps paragraphs. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/­/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    // "infec-\ntion" → "infection"
    .replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')
    // Page footers like "-- 3 of 12 --" added by the extractor.
    .replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gm, '')
    .split(/\n{2,}/)
    .map((para) => para.replace(/[ \t]*\n[ \t]*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

/** Splits text into sentences, keeping the terminator with the sentence. */
export function splitSentences(text: string): string[] {
  const parts = text.match(/[^.!?\n]+(?:[.!?]+["')\]]*|\n|$)/g) ?? [text];
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** Pieces of at most `size` characters, breaking long sentences on spaces. */
function pieces(paragraph: string, size: number): string[] {
  if (paragraph.length <= size) return [paragraph];
  const out: string[] = [];
  for (const sentence of splitSentences(paragraph)) {
    if (sentence.length <= size) { out.push(sentence); continue; }
    let rest = sentence;
    while (rest.length > size) {
      const cut = rest.lastIndexOf(' ', size);
      const at = cut > size * 0.5 ? cut : size;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** The tail of a chunk to repeat at the start of the next, on a word boundary. */
function tail(text: string, overlap: number): string {
  if (overlap <= 0 || text.length <= overlap) return overlap > 0 ? text : '';
  const start = text.indexOf(' ', text.length - overlap);
  return start === -1 ? '' : text.slice(start + 1);
}

/**
 * Chunks pages of text. Paragraphs are packed together up to `size`; a chunk
 * never spans pages, so every chunk can cite the page it came from.
 */
export function chunkPages(pages: PageText[], options: ChunkOptions = {}): Chunk[] {
  const size = options.size ?? 1200;
  const overlap = Math.min(options.overlap ?? 200, Math.floor(size / 3));
  const minSize = options.minSize ?? 60;
  const chunks: Chunk[] = [];

  for (const { page, text } of pages) {
    const cleaned = cleanText(text);
    if (!cleaned) continue;
    const units = cleaned.split('\n\n').flatMap((p) => pieces(p, size));
    let current = '';
    const flush = () => {
      const content = current.trim();
      if (!content) return;
      const last = chunks[chunks.length - 1];
      if (content.length < minSize && last && last.page === page && last.content.length + content.length + 1 <= size * 1.25) {
        last.content = `${last.content}\n${content}`;
      } else if (content.length >= minSize || units.length === 1) {
        chunks.push({ position: chunks.length, page, content });
      }
      current = '';
    };
    for (const unit of units) {
      if (current && current.length + unit.length + 1 > size) {
        const carried = tail(current, overlap);
        flush();
        current = carried ? `${carried} ${unit}` : unit;
      } else {
        current = current ? `${current}\n${unit}` : unit;
      }
    }
    flush();
  }
  return chunks.map((c, i) => ({ ...c, position: i }));
}

/** Rough token count for logging and context budgeting. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

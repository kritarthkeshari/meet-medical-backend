import type { PDFParse as PDFParseClass } from 'pdf-parse';
import logger from '../../utils/logger';
import type { PageText } from './ai.text';
import { GeminiClient } from './gemini.client';

/** Fits under the API proxy's 12 MB body cap (deploy/nginx/docnity-upload-limits.conf). */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** Below this many characters per page a PDF is treated as scanned images. */
const SCANNED_CHARS_PER_PAGE = 40;

export interface ExtractedPdf {
  pages: PageText[];
  pageCount: number;
  /** "text" from the PDF's own text layer, "ocr" when Gemini read the images. */
  method: 'text' | 'ocr';
}

export function looksLikePdf(buffer: Buffer): boolean {
  return buffer.length > 4 && buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

let pdfParse: Promise<typeof PDFParseClass> | null = null;

/**
 * Loads pdf-parse on first use, not at start-up: if the package is missing on a
 * server (dependencies not reinstalled after a deploy), only PDF uploads fail —
 * the API itself keeps running.
 */
function loadPdfParse(): Promise<typeof PDFParseClass> {
  pdfParse ??= import('pdf-parse')
    .then((m) => m.PDFParse)
    .catch((error: unknown) => {
      pdfParse = null;
      logger.error(`pdf-parse could not be loaded; run npm ci on the server. ${(error as Error).message}`);
      throw new Error('PDF reading is not available on the server right now.');
    });
  return pdfParse;
}

async function readTextLayer(buffer: Buffer): Promise<{ pages: PageText[]; total: number }> {
  const PDFParse = await loadPdfParse();
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return { pages: result.pages.map((p) => ({ page: p.num, text: p.text ?? '' })), total: result.total };
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

/** Splits Gemini OCR output on its "=== Page N ===" markers. */
export function splitOcrPages(text: string): PageText[] {
  const parts = text.split(/^\s*=+\s*page\s+(\d+)\s*=+\s*$/gim);
  if (parts.length < 3) return text.trim() ? [{ page: 1, text: text.trim() }] : [];
  const pages: PageText[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const body = (parts[i + 1] ?? '').trim();
    if (body) pages.push({ page: Number(parts[i]), text: body });
  }
  return pages;
}

async function ocr(buffer: Buffer, client: GeminiClient): Promise<PageText[]> {
  const { text } = await client.generate({
    system: 'You transcribe documents. Output only the document text, nothing else.',
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'application/pdf', data: buffer.toString('base64') } },
        { text: 'Transcribe every page of this PDF verbatim. Before each page write a line "=== Page N ===". Keep headings and lists as plain text; describe tables row by row.' },
      ],
    }],
    temperature: 0,
    maxOutputTokens: 60_000,
    noFallback: true,
  });
  return splitOcrPages(text);
}

/**
 * Extracts the text of a PDF page by page. Uses the PDF's text layer, and asks
 * Gemini to read the pages when there is next to none (a scanned document).
 */
export async function extractPdf(buffer: Buffer, client: GeminiClient): Promise<ExtractedPdf> {
  if (!looksLikePdf(buffer)) throw new Error('The file is not a valid PDF.');
  let layer: { pages: PageText[]; total: number };
  try {
    layer = await readTextLayer(buffer);
  } catch (error) {
    const message = (error as Error).message || '';
    if (/password/i.test(message)) throw new Error('The PDF is password protected. Upload an unlocked copy.');
    throw new Error(`Could not read the PDF: ${message}`);
  }
  const chars = layer.pages.reduce((n, p) => n + p.text.replace(/\s+/g, '').length, 0);
  if (chars >= Math.max(1, layer.total) * SCANNED_CHARS_PER_PAGE) {
    return { pages: layer.pages, pageCount: layer.total, method: 'text' };
  }
  if (!client.configured) throw new Error('This PDF has no text layer (scanned) and Gemini is not configured to read it.');
  logger.info(`[ai] PDF has little text (${chars} chars / ${layer.total} pages); reading it with Gemini`);
  const pages = await ocr(buffer, client);
  if (!pages.length) throw new Error('No readable text was found in this PDF.');
  return { pages, pageCount: Math.max(layer.total, pages.length), method: 'ocr' };
}

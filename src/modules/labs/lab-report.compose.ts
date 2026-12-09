import { PDFDocument, PDFEmbeddedPage, PDFImage, PDFPage, degrees } from 'pdf-lib';

import { BadRequestError } from '../../utils/errors';

/**
 * Putting a clinic's letterhead onto a lab report.
 *
 * The lab sends a plain PDF; the clinic wants its own letterhead on it. Rather
 * than ask anyone to do that by hand, the artwork is stamped on here, at a
 * position the admin sets once and can move afterwards.
 *
 * Two decisions are worth stating.
 *
 * Placement is held as fractions of the page, not points: reports arrive as A4,
 * as Letter, and as phone scans of who-knows-what size, and a letterhead fixed
 * at "72 points from the top" lands somewhere different on each. Fractions land
 * in the same visual place on all of them.
 *
 * And a letterhead can go *behind* the report rather than over it. Drawing over
 * a page is easy but hides whatever is under it; behind means rebuilding each
 * page — letterhead first, then the original page on top — which is what a
 * clinic actually wants when the report already has text near the header.
 */

export type LetterheadPages = 'FIRST' | 'ALL';

export interface LetterheadPlacement {
  /// Distance from the left edge, 0–1 of the page width.
  x: number;
  /// Distance from the top edge, 0–1 of the page height.
  y: number;
  /// How wide the artwork is drawn, 0–1 of the page width.
  width: number;
  /// 0–1. Below 1 lets the report show through a letterhead drawn over it.
  opacity: number;
  /// Which pages it is stamped on.
  pages: LetterheadPages;
  /// True puts the letterhead under the report's own content.
  behind: boolean;
  /// Clockwise rotation in degrees, for artwork that runs down the side.
  rotate: number;
}

export const DEFAULT_PLACEMENT: LetterheadPlacement = {
  x: 0,
  y: 0,
  width: 1,
  opacity: 1,
  pages: 'FIRST',
  behind: false,
  rotate: 0,
};

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/**
 * A placement the composer can trust, from whatever the client sent.
 *
 * Every field is clamped rather than rejected: a width of 3 is a slip, not a
 * reason to refuse a report, and a letterhead three times the page width would
 * simply be invisible.
 */
export function readPlacement(input: unknown): LetterheadPlacement {
  const raw = (input ?? {}) as Record<string, unknown>;
  const pages = String(raw.pages ?? '').toUpperCase() === 'ALL' ? 'ALL' : 'FIRST';
  return {
    x: clamp(raw.x, -1, 2, DEFAULT_PLACEMENT.x),
    y: clamp(raw.y, -1, 2, DEFAULT_PLACEMENT.y),
    // A zero-width letterhead would draw nothing at all, which reads as "the
    // feature is broken" rather than "the number was wrong".
    width: clamp(raw.width, 0.05, 2, DEFAULT_PLACEMENT.width),
    opacity: clamp(raw.opacity, 0.05, 1, DEFAULT_PLACEMENT.opacity),
    pages: pages as LetterheadPages,
    behind: raw.behind === true,
    rotate: clamp(raw.rotate, -180, 180, DEFAULT_PLACEMENT.rotate),
  };
}

/** What the artwork is, as far as drawing it is concerned. */
export function letterheadKind(mimeType: string | undefined, fileName: string | undefined): 'PDF' | 'IMAGE' {
  const type = (mimeType ?? '').toLowerCase();
  const name = (fileName ?? '').toLowerCase();
  if (type.includes('pdf') || name.endsWith('.pdf')) return 'PDF';
  if (type.includes('png') || type.includes('jpeg') || type.includes('jpg')) return 'IMAGE';
  if (/\.(png|jpe?g)$/.test(name)) return 'IMAGE';
  throw new BadRequestError('A letterhead has to be a PDF, PNG or JPEG.');
}

interface Artwork {
  /// Drawn on a page. Both kinds expose the same two numbers.
  width: number;
  height: number;
  draw: (page: PDFPage, options: { x: number; y: number; width: number; height: number; opacity: number; rotate: ReturnType<typeof degrees> }) => void;
}

async function loadArtwork(doc: PDFDocument, bytes: Uint8Array, kind: 'PDF' | 'IMAGE'): Promise<Artwork> {
  if (kind === 'IMAGE') {
    let image: PDFImage;
    try {
      image = await doc.embedPng(bytes);
    } catch {
      try {
        image = await doc.embedJpg(bytes);
      } catch {
        throw new BadRequestError('That letterhead image could not be read. Use a PNG or JPEG.');
      }
    }
    return {
      width: image.width,
      height: image.height,
      draw: (page, options) => page.drawImage(image, options),
    };
  }

  let embedded: PDFEmbeddedPage;
  try {
    const source = await PDFDocument.load(bytes);
    if (source.getPageCount() === 0) throw new Error('empty');
    // Only the first page of a letterhead PDF is artwork; the rest, if any, is
    // someone's stationery pack and nobody wants it stamped on a report.
    [embedded] = await doc.embedPdf(source, [0]);
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
    throw new BadRequestError('That letterhead PDF could not be read.');
  }
  return {
    width: embedded.width,
    height: embedded.height,
    draw: (page, options) => page.drawPage(embedded, options),
  };
}

/// A4 in PDF points, which is what a lab report almost always is.
export const A4_WIDTH_PT = 595.28;
export const A4_HEIGHT_PT = 841.89;
/// 25.4 mm to the inch, 72 points to the inch.
const MM_PER_PT = 25.4 / 72;

export interface ArtworkSize {
  /// Pixels for an image, points for a PDF.
  width: number;
  height: number;
  unit: 'px' | 'pt';
  /// height ÷ width. What decides how tall the letterhead prints.
  ratio: number;
  /// How tall it prints across the full width of an A4 page, in millimetres.
  fullWidthHeightMm: number;
  /// Effective resolution when printed across a full A4 width. Below about 150
  /// an image looks soft in print; PDF artwork is drawn from vectors and has
  /// no such limit, so this is null for a PDF.
  fullWidthDpi: number | null;
}

/**
 * What the artwork actually is, so an admin can be told whether it fits.
 *
 * Without this the only feedback on a letterhead that is the wrong shape or too
 * small is the finished report looking wrong, which is late.
 */
export async function measureArtwork(bytes: Uint8Array, kind: 'PDF' | 'IMAGE'): Promise<ArtworkSize> {
  const doc = await PDFDocument.create();
  const artwork = await loadArtwork(doc, bytes, kind);
  const ratio = artwork.height / artwork.width;
  const heightPt = A4_WIDTH_PT * ratio;
  return {
    width: Math.round(artwork.width),
    height: Math.round(artwork.height),
    unit: kind === 'IMAGE' ? 'px' : 'pt',
    ratio: Number(ratio.toFixed(4)),
    fullWidthHeightMm: Math.round(heightPt * MM_PER_PT),
    fullWidthDpi: kind === 'IMAGE' ? Math.round(artwork.width / (A4_WIDTH_PT / 72)) : null,
  };
}

/**
 * Refuses a file that is not a readable PDF.
 *
 * Checked before the report is stored: composing used to be the first thing
 * that opened the file, by which point the upload and its row already existed,
 * so a corrupt file became a report that could be sent to a patient.
 */
export async function assertReadablePdf(bytes: Uint8Array): Promise<number> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes);
  } catch {
    throw new BadRequestError('That file could not be read as a PDF.');
  }
  const pages = doc.getPageCount();
  if (pages === 0) throw new BadRequestError('That PDF has no pages.');
  return pages;
}

export interface ComposeResult {
  /// The finished PDF.
  bytes: Buffer;
  pageCount: number;
  /// How many pages actually carry the letterhead.
  stampedPages: number;
}

/**
 * The report with the letterhead on it.
 *
 * The source is never modified: this returns new bytes, so the original upload
 * stays exactly as the lab sent it and the report can be rebuilt with a
 * different letterhead later.
 */
export async function composeReport(params: {
  reportPdf: Uint8Array;
  letterhead: Uint8Array;
  letterheadKind: 'PDF' | 'IMAGE';
  placement: LetterheadPlacement;
}): Promise<ComposeResult> {
  const { placement } = params;

  let report: PDFDocument;
  try {
    report = await PDFDocument.load(params.reportPdf);
  } catch {
    throw new BadRequestError('That report could not be read as a PDF.');
  }
  if (report.getPageCount() === 0) {
    throw new BadRequestError('That report has no pages.');
  }

  const targets = placement.pages === 'ALL' ? report.getPageIndices() : [0];

  if (!placement.behind) {
    const artwork = await loadArtwork(report, params.letterhead, params.letterheadKind);
    for (const index of targets) {
      const page = report.getPage(index);
      const { width: pageWidth, height: pageHeight } = page.getSize();
      const drawWidth = pageWidth * placement.width;
      const drawHeight = (artwork.height / artwork.width) * drawWidth;
      artwork.draw(page, {
        x: pageWidth * placement.x,
        // Placement is measured from the top, as an admin reads a page; PDF
        // coordinates start at the bottom, so the artwork's own height comes
        // off here rather than in the admin screen.
        y: pageHeight - pageHeight * placement.y - drawHeight,
        width: drawWidth,
        height: drawHeight,
        opacity: placement.opacity,
        rotate: degrees(placement.rotate),
      });
    }
    return {
      bytes: Buffer.from(await report.save()),
      pageCount: report.getPageCount(),
      stampedPages: targets.length,
    };
  }

  // Behind: each page is rebuilt — letterhead down first, then the original
  // page drawn over it, so nothing in the report is covered.
  const out = await PDFDocument.create();
  const artwork = await loadArtwork(out, params.letterhead, params.letterheadKind);
  const copied = await out.embedPdf(report, report.getPageIndices());

  report.getPageIndices().forEach((index: number) => {
    const original = report.getPage(index);
    const { width, height } = original.getSize();
    const page = out.addPage([width, height]);

    if (targets.includes(index)) {
      const drawWidth = width * placement.width;
      const drawHeight = (artwork.height / artwork.width) * drawWidth;
      artwork.draw(page, {
        x: width * placement.x,
        y: height - height * placement.y - drawHeight,
        width: drawWidth,
        height: drawHeight,
        opacity: placement.opacity,
        rotate: degrees(placement.rotate),
      });
    }

    page.drawPage(copied[index], { x: 0, y: 0, width, height });
  });

  return {
    bytes: Buffer.from(await out.save()),
    pageCount: out.getPageCount(),
    stampedPages: targets.length,
  };
}

/**
 * A blank A4 page with a few lines of text on it.
 *
 * Used to preview a letterhead's placement before any real report exists: an
 * admin positioning artwork needs to see it against something page-shaped, and
 * a patient's report is not the thing to experiment on.
 */
export async function samplePdf(lines: string[] = []): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]); // A4, in points.
  const text = lines.length > 0 ? lines : ['Sample report', 'Haemoglobin  13.4 g/dL', 'Platelets  240,000 /µL'];
  text.forEach((line, i) => {
    page.drawText(line, { x: 60, y: 620 - i * 22, size: 12 });
  });
  return Buffer.from(await doc.save());
}

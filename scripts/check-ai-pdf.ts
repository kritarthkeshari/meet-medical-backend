/**
 * Checks PDF text extraction under plain Node (pdfjs needs real dynamic
 * import, which Jest's sandbox does not provide). Run: npx tsx scripts/check-ai-pdf.ts
 */
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { extractPdf } from '../src/modules/ai-assistant/ai.pdf';
import { GeminiClient } from '../src/modules/ai-assistant/gemini.client';
import { chunkPages } from '../src/modules/ai-assistant/ai.text';

async function pdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of lines) {
    const page = doc.addPage([600, 800]);
    if (text) page.drawText(text, { x: 40, y: 740, size: 12, font });
  }
  return Buffer.from(await doc.save());
}

(async () => {
  const text = await extractPdf(await pdf([
    'Fever above 103 F in adults needs a doctor visit. Keep drinking fluids and rest well.',
    'Dengue warning signs include severe stomach pain, persistent vomiting and bleeding gums.',
  ]), new GeminiClient({}));
  assert.equal(text.method, 'text');
  assert.equal(text.pageCount, 2);
  assert.match(text.pages[1].text, /Dengue warning signs/);
  assert.equal(chunkPages(text.pages).length, 2);

  const fetch = async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '=== Page 1 ===\nScanned leaflet about malaria.' }] } }] }), { status: 200 });
  const scanned = await extractPdf(await pdf(['']), new GeminiClient({ apiKey: 'x', fetch }));
  assert.equal(scanned.method, 'ocr');
  assert.equal(scanned.pages[0].text, 'Scanned leaflet about malaria.');

  await assert.rejects(extractPdf(await pdf(['']), new GeminiClient({})), /no text layer/);
  await assert.rejects(extractPdf(Buffer.from('hello'), new GeminiClient({})), /not a valid PDF/);
  console.log('PDF extraction checks passed');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });

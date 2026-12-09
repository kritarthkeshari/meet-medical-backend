/**
 * Checks the letterhead composer on its own, without the API.
 *
 *  - a letterhead image and a letterhead PDF both stamp onto a report;
 *  - "first page" stamps one page and "all pages" stamps every one;
 *  - the page count and page sizes of the report are never changed;
 *  - drawing behind the report rebuilds the pages without losing any;
 *  - nonsense placement is clamped rather than throwing;
 *  - a file that is not a PDF is refused with a readable message.
 */
import { PDFDocument, rgb } from 'pdf-lib';
import { composeReport, readPlacement, samplePdf } from '../src/modules/labs/lab-report.compose';

const problems: string[] = [];
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) problems.push(label);
}

/** A multi-page report, as a lab would send. */
async function reportPdf(pages = 3): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`Result page ${i + 1}`, { x: 60, y: 700, size: 14 });
  }
  return doc.save();
}

/** A 1x1 PNG — enough to prove the image path embeds and draws. */
const LETTERHEAD_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/** A letterhead as a PDF, which is how a designer usually supplies one. */
async function letterheadPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 140]);
  page.drawRectangle({ x: 0, y: 0, width: 595.28, height: 140, color: rgb(0.07, 0.72, 0.68) });
  page.drawText('Docnity Diagnostics', { x: 24, y: 60, size: 22, color: rgb(1, 1, 1) });
  return doc.save();
}

(async () => {
  try {
    const report = await reportPdf(3);
    const pdfHead = await letterheadPdf();

    // A. Both kinds of artwork
    console.log('\n=== A. A letterhead goes on ===');
    const withImage = await composeReport({
      reportPdf: report,
      letterhead: LETTERHEAD_PNG,
      letterheadKind: 'IMAGE',
      placement: readPlacement({ x: 0, y: 0, width: 1, pages: 'FIRST' }),
    });
    check('an image letterhead composes', withImage.bytes.length > 0 && withImage.pageCount === 3, `${withImage.pageCount} pages`);

    const withPdf = await composeReport({
      reportPdf: report,
      letterhead: pdfHead,
      letterheadKind: 'PDF',
      placement: readPlacement({ x: 0, y: 0, width: 1, pages: 'FIRST' }),
    });
    check('a PDF letterhead composes', withPdf.bytes.length > 0 && withPdf.pageCount === 3, `${withPdf.pageCount} pages`);
    check('the report keeps all of its pages', withPdf.pageCount === 3 && withPdf.stampedPages === 1, `stamped ${withPdf.stampedPages}`);

    const sizes = await PDFDocument.load(withPdf.bytes).then((d) =>
      d.getPages().map((p) => `${Math.round(p.getWidth())}x${Math.round(p.getHeight())}`),
    );
    check('and every page keeps its size', sizes.every((s) => s === '595x842'), sizes.join(', '));

    // B. Which pages
    console.log('\n=== B. First page or every page ===');
    const allPages = await composeReport({
      reportPdf: report,
      letterhead: pdfHead,
      letterheadKind: 'PDF',
      placement: readPlacement({ x: 0, y: 0, width: 1, pages: 'ALL' }),
    });
    check('"all pages" stamps every page', allPages.stampedPages === 3, `${allPages.stampedPages}`);
    check('"first page" stamps one', withPdf.stampedPages === 1, `${withPdf.stampedPages}`);

    // C. Behind the report
    console.log('\n=== C. Behind the report ===');
    const behind = await composeReport({
      reportPdf: report,
      letterhead: pdfHead,
      letterheadKind: 'PDF',
      placement: readPlacement({ x: 0, y: 0, width: 1, pages: 'ALL', behind: true }),
    });
    const behindDoc = await PDFDocument.load(behind.bytes);
    check(
      'a letterhead drawn behind keeps every page, at its own size',
      behind.pageCount === 3 && behindDoc.getPages().every((p) => Math.round(p.getWidth()) === 595),
      `${behind.pageCount} pages`,
    );

    // D. Placement is forgiving
    console.log('\n=== D. Placement ===');
    const wild = readPlacement({ x: 9, y: -9, width: 50, opacity: 7, rotate: 999, pages: 'nonsense' });
    check(
      'nonsense placement is clamped, not thrown away',
      wild.width <= 2 && wild.opacity === 1 && wild.x <= 2 && wild.y >= -1 && wild.pages === 'FIRST',
      JSON.stringify(wild),
    );
    const clamped = await composeReport({ reportPdf: report, letterhead: pdfHead, letterheadKind: 'PDF', placement: wild });
    check('and still composes', clamped.pageCount === 3);

    const empty = readPlacement(undefined);
    check('no placement at all falls back to the default', empty.width === 1 && empty.pages === 'FIRST', JSON.stringify(empty));

    // E. Bad input
    console.log('\n=== E. Bad input ===');
    let refusedReport = '';
    try {
      await composeReport({
        reportPdf: Buffer.from('this is not a pdf'),
        letterhead: pdfHead,
        letterheadKind: 'PDF',
        placement: readPlacement({}),
      });
    } catch (err) {
      refusedReport = (err as Error).message;
    }
    check('a report that is not a PDF is refused clearly', /could not be read as a PDF/i.test(refusedReport), refusedReport);

    let refusedHead = '';
    try {
      await composeReport({
        reportPdf: report,
        letterhead: Buffer.from('not a pdf either'),
        letterheadKind: 'PDF',
        placement: readPlacement({}),
      });
    } catch (err) {
      refusedHead = (err as Error).message;
    }
    check('a letterhead that is not a PDF is refused clearly', /letterhead PDF could not be read/i.test(refusedHead), refusedHead);

    // F. The preview page
    const sample = await samplePdf();
    const previewed = await composeReport({
      reportPdf: sample,
      letterhead: pdfHead,
      letterheadKind: 'PDF',
      placement: readPlacement({ x: 0, y: 0, width: 1 }),
    });
    check('a letterhead can be previewed against a sample page', previewed.pageCount === 1 && previewed.bytes.length > 0);
  } catch (err) {
    console.log(`  CRASH: ${(err as Error).stack}`);
    problems.push('crash');
  }

  console.log(problems.length ? `\n${problems.length} FAILED:\n - ${problems.join('\n - ')}` : '\nAll checks passed.');
  process.exit(problems.length ? 1 : 0);
})();

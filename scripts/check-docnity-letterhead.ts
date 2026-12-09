/**
 * Composes the Docnity letterhead artwork onto a sample report, through the
 * same code the lab-report screen uses — so the artwork is checked against the
 * system that will actually stamp it, not just looked at.
 */
import fs from 'fs';
import path from 'path';

import { composeReport, measureArtwork, readPlacement, samplePdf } from '../src/modules/labs/lab-report.compose';

const DIR =
  'C:/Users/mypcs/AppData/Local/Temp/claude/D--docnity-app/a294b8f2-b6e4-4873-b591-87180a95894a/scratchpad/letterhead';

(async () => {
  const report = await samplePdf([
    'Complete Blood Count',
    'Haemoglobin  13.4 g/dL',
    'Platelets  240,000 /uL',
    'WBC  7,200 /uL',
  ]);

  for (const [name, kind] of [
    ['docnity-letterhead-header.png', 'IMAGE'],
    ['docnity-letterhead-header.pdf', 'PDF'],
  ] as const) {
    const bytes = fs.readFileSync(path.join(DIR, name));
    const size = await measureArtwork(bytes, kind);
    console.log(`${name}: ${size.width} x ${size.height} ${size.unit}, prints ${size.fullWidthHeightMm} mm tall at full width${size.fullWidthDpi ? `, ${size.fullWidthDpi} DPI` : ' (vector)'}`);

    const composed = await composeReport({
      reportPdf: report,
      letterhead: bytes,
      letterheadKind: kind,
      placement: readPlacement({ x: 0, y: 0, width: 1, pages: 'FIRST' }),
    });
    const out = path.join(DIR, `composed-${name.replace(/\.\w+$/, '')}.pdf`);
    fs.writeFileSync(out, composed.bytes);
    console.log(`  composed: ${composed.pageCount} page(s), ${composed.stampedPages} stamped, ${(composed.bytes.length / 1024).toFixed(0)} KB`);
  }

  // The whole-page version is what "behind the report" is for.
  const a4 = fs.readFileSync(path.join(DIR, 'docnity-letterhead-a4.pdf'));
  const behind = await composeReport({
    reportPdf: report,
    letterhead: a4,
    letterheadKind: 'PDF',
    placement: readPlacement({ x: 0, y: 0, width: 1, pages: 'ALL', behind: true }),
  });
  fs.writeFileSync(path.join(DIR, 'composed-a4-behind.pdf'), behind.bytes);
  console.log(`a4 stationery behind the report: ${behind.pageCount} page(s), ${(behind.bytes.length / 1024).toFixed(0)} KB`);
})();

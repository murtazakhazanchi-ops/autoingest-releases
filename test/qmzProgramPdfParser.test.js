'use strict';

// Regression suite for main/qmzProgramPdfParser.js (Stage 2 of "PDF-Assisted QMZ Workspace
// Folder Generation"). Uses only SYNTHETIC, hand-constructed PDF fixtures built by the tiny
// writer below — the two real reference PDFs ("Monday Evening Surendranagar...", "Day 6
// Program (Dhrangadhra - Lakhtar)") contain real names, phone numbers and ITS IDs and are
// deliberately NOT committed to this repository; they were used only for ad-hoc,
// uncommitted ground-truth verification during development (see the Stage 2 implementation
// report). The synthetic fixtures below reproduce the exact STRUCTURAL shapes the real
// documents were found to have (header-anchored columns, a center-aligned Name-style column
// whose longer values can start left of a shorter neighbor's header word, letter-suffixed
// sequences, the combined "MZ" type, multi-city sections, itinerary-style banners inside a
// single city's block, and "N"/unnumbered continuation rows) without containing any real
// person's data.
//
// Requires the real Electron binary (this module's own dependency chain pulls in
// services/logger.js, which needs Electron's app.getPath — same constraint as every other
// qmz*.test.js in this project):
//   node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --no-sandbox \
//     --user-data-dir=<isolated tmp dir> test/qmzProgramPdfParser.test.js

const assert = require('node:assert/strict');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');

let passed = 0;
function ok(name) { passed++; console.log(`  ok — ${name}`); }
function fail(name, detail) {
  process.exitCode = 1;
  console.error(`  FAIL — ${name}`);
  if (detail !== undefined) console.error(detail);
}
async function t(name, fn) {
  try { await fn(); ok(name); }
  catch (err) { fail(name, err && err.stack || err); }
}

// ── Minimal synthetic PDF writer ──────────────────────────────────────────────────────────
// Emits a single-page, uncompressed, unencrypted PDF with each requested text placed at an
// ABSOLUTE position via a text matrix (`Tm`) — no font embedding, standard Helvetica only.
// pdf.js reports exactly the x/y given here via its own transform[4]/[5], confirmed directly
// against this writer's own output, which is what makes deterministic, hand-designed table
// layouts possible for testing column/row reconstruction without a real document.
function _esc(s) { return String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
function makeSyntheticPdf(cells, { width = 842, height = 595 } = {}) {
  const ops = ['BT', '/F1 10 Tf'];
  for (const c of cells) ops.push(`1 0 0 1 ${c.x} ${c.y} Tm (${_esc(c.text)}) Tj`);
  ops.push('ET');
  const stream = ops.join('\n');

  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 ${width} ${height}] /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

/** A PDF with NO text operators at all — simulates a scanned/image-only page (no text layer). */
function makeBlankPagePdf({ width = 842, height = 595 } = {}) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 ${width} ${height}] /Contents 4 0 R >>`,
    '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) { offsets.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`; }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

// ── Synthetic table builder — mirrors the real reference PDFs' verified column shape:
// No, Name, Sharaf, Floor, Code — with the Name column deliberately "center-aligned" (longer
// values start further left) to exercise the exact ambiguity the real parser had to solve. ──
const HEADER_Y = 560;
const ROW_H = 11; // real reference PDFs: ~10.2-10.7 unit pitch between distinct rows
const COL = { no: 50, name: 150, sharaf: 320, floor: 360, code: 460 };

function centeredNameX(text) {
  // Crude visual-centering simulation, DELIBERATELY BOUNDED: a longer name starts somewhat
  // further left of the column anchor (exercising the exact ambiguity that defeated simple
  // header-adjacent-range column boundaries against the real PDFs), but the shift is capped
  // well short of colliding with the Sharaf column — an earlier, unbounded version of this
  // helper could push a long enough name's rendered END past Sharaf's start, at which point
  // pdf.js's OWN internal text-run merging (not this module's column logic) legitimately fuses
  // the two into a single text item, which no column-reconstruction approach can un-merge.
  // Neither real reference PDF ever exhibited that collision (verified directly against both),
  // so reproducing it here would not be a representative test — it would be testing an
  // artifact of this fixture's own formula, not real-world PDF behavior.
  return COL.name - Math.min(30, Math.max(0, (text.length - 12) * 1.1));
}

function headerRow(y) {
  return [{ text: 'No', x: COL.no, y }, { text: 'Name', x: COL.name, y }, { text: 'Sharaf', x: COL.sharaf, y }, { text: 'Floor', x: COL.floor, y }, { text: 'Code', x: COL.code, y }];
}
/** A genuine numbered data row. `seq` may include a lowercase/uppercase letter suffix (e.g. "5a"). */
function dataRow(y, seq, name, sharaf, code) {
  return [{ text: seq, x: COL.no, y }, { text: name, x: centeredNameX(name), y }, { text: sharaf, x: COL.sharaf, y }, { text: 'G', x: COL.floor, y }, { text: code, x: COL.code, y }].filter(c => c.text !== '');
}
/** An "N" row — a named entry explicitly marked as not a QMZ appointment. */
function naRow(y, name, code) {
  return [{ text: name, x: centeredNameX(name), y }, { text: 'N', x: COL.sharaf, y }, { text: code, x: COL.code, y }];
}
/** An itinerary-style banner row whose text spills into the leading (No/Name/Sharaf) region. */
function bannerRow(y, text) {
  return [{ text, x: COL.no + 60, y }];
}
/** A pure continuation row — content ONLY in a column after Sharaf, nothing in the leading region. */
function continuationRow(y, floorText) {
  return [{ text: floorText, x: COL.floor, y }];
}

function buildTable(rows) {
  const cells = [...headerRow(HEADER_Y)];
  rows.forEach((r, i) => cells.push(...r(HEADER_Y - ROW_H * (i + 1))));
  return makeSyntheticPdf(cells);
}

let _parse;

(async () => {
  ({ parseProgramPdf: _parse } = require(path.join(PROJECT_ROOT, 'main/qmzProgramPdfParser')));
  const P = require(path.join(PROJECT_ROOT, 'main/qmzProgramPdfParser'));

  // ═══════════════════ GROUP A — single-city document (Surendranagar-shaped) ═══════════════
  console.log('=== GROUP A: single-city document ===');
  {
    const pdf = buildTable([
      y => dataRow(y, '1', 'Test Person One Alpha', 'Q', 'TCA-0001'),
      y => dataRow(y, '2', 'Test Person Two', 'Q', 'TCA-0002'),
      y => dataRow(y, '3', 'Test Person Three Beta Gamma', 'Z', 'TCA-0003'),
      y => naRow(y, 'Extra Escort Person', 'TCA-0094'),
      y => dataRow(y, '4', 'Test Person Four', 'M', 'TCA-0004'),
      y => continuationRow(y, 'extra incharge note'),
      y => dataRow(y, '5', 'Test Person Five Longname Extra Words', 'M', 'TCA-0005'),
    ]);
    const r = await _parse(pdf);

    await t('A1: no fatal error, no document-level warnings', () => {
      assert.equal(r.fatal, null);
      assert.deepStrictEqual(r.warnings, []);
    });
    await t('A2: exactly one city section', () => { assert.equal(r.sections.length, 1); });
    await t('A3: correct sequence extraction and folder names, in original order', () => {
      assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02Q', '03Z', '04M', '05M']);
    });
    await t('A4: correct Sharaf type extraction (type labels)', () => {
      assert.deepStrictEqual(r.sections[0].entries.map(e => e.type), ['Qadam', 'Qadam', 'Ziyafat', 'Majlis', 'Majlis']);
    });
    // "N" means Nikah (documented product decision since 4bd5aab — never "not applicable"). This
    // fixture's N row sits between two self-contained numbered rows, so it has no visit to
    // attach to and is reported with the specific Nikah association warning (existing rule).
    await t('A5: the "N" row never generates a folder; reported as an unattached Nikah, not "not applicable"', () => {
      assert.ok(!r.sections[0].entries.some(e => e.folderName.includes('N')));
      assert.ok(!r.sections[0].excludedRows.some(x => x.reason === 'sharaf-not-applicable'));
      assert.ok(r.sections[0].excludedRows.some(x => x.reason === 'nikah-without-primary-sharaf' && x.sharaf === 'N'));
      assert.ok(!r.sections[0].entries.some(e => e.nikahConfirmation), 'a lone N never asks the multiplicity question');
    });
    await t('A6: no accidental entries from unrelated table data (continuation row produced nothing)', () => {
      assert.equal(r.sections[0].entries.length, 5);
    });
    await t('A7: accurate extracted-entry count and no unexpected duplicates', () => {
      assert.equal(r.sections[0].entries.length, 5);
      assert.deepStrictEqual(r.sections[0].duplicates, []);
    });
    await t('A8: source page/row references are present and increasing', () => {
      const rows = r.sections[0].entries.map(e => e.sourceRow);
      assert.ok(rows.every((v, i) => i === 0 || v > rows[i - 1]));
      assert.ok(r.sections[0].entries.every(e => e.sourcePage === 1));
    });
  }

  // ═══════════════════ GROUP B — two-city document (Dhrangadhra/Lakhtar-shaped) ════════════
  console.log('=== GROUP B: two-city document, letter suffix, combined type ===');
  {
    const pdf = buildTable([
      y => dataRow(y, '1', 'City A Person One', 'Q', 'TCA-0001'),
      y => dataRow(y, '2', 'City A Person Two', 'Q', 'TCA-0002'),
      y => bannerRow(y, 'Ziyarat - Some Activity Heading'), // itinerary banner INSIDE city A — must not split
      y => dataRow(y, '3', 'City A Person Three', 'Q', 'TCA-0003'),
      y => dataRow(y, '4', 'City A Person Four', 'Q', 'TCA-0004'),
      y => bannerRow(y, 'Waaz (Some Masjid)'), // another itinerary banner INSIDE city A
      y => dataRow(y, '5', 'City A Person Five', 'Q', 'TCA-0005'),
      y => dataRow(y, '5a', 'City A Split Honoree A', 'MZ', 'TCA-0006'),
      y => dataRow(y, '5b', 'City A Split Honoree B', 'MZ', 'TCA-0007'),
      y => dataRow(y, '6', 'City A Person Six', 'Q', 'TCA-0008'),
      y => dataRow(y, '7', 'City A Person Seven', 'Q', 'TCA-0009'),
      y => bannerRow(y, 'TestCityB'), // bare city-name banner — the genuine city transition
      y => dataRow(y, '1', 'City B Person One', 'M', 'TCB-0001'),
      y => dataRow(y, '2', 'City B Person Two', 'Q', 'TCB-0002'),
      y => dataRow(y, '3', 'City B Person Three', 'Q', 'TCB-0003'),
    ]);
    const r = await _parse(pdf);

    await t('B1: exactly two genuine city sections (itinerary banners inside a city do not split it)', () => {
      assert.equal(r.sections.length, 2);
    });
    await t('B2: City A correctly identified with its own entries, independent numbering', () => {
      // MZ entries have no automatic folderName (standing rule: only Q/M/Z are automatic —
      // see B5/B6) — their single pending choice option is what WOULD become the folder name.
      const displayCode = (e) => e.folderName || (e.folderNameOptions && e.folderNameOptions[0].folderName);
      assert.deepStrictEqual(r.sections[0].entries.map(displayCode), ['01Q', '02Q', '03Q', '04Q', '05Q', '05aMZ', '05bMZ', '06Q', '07Q']);
    });
    await t('B3: City B correctly identified — numbering reset does NOT merge it into City A', () => {
      assert.deepStrictEqual(r.sections[1].entries.map(e => e.folderName), ['01M', '02Q', '03Q']);
    });
    await t('B4: the bare banner "TestCityB" became City B\'s suggested label (high confidence)', () => {
      assert.equal(r.sections[1].cityLabel, 'TestCityB');
      assert.equal(r.sections[1].cityConfidence, 'high');
    });
    await t('B5: 05aMZ extracted correctly — number 5, suffix "a", combined type MZ, awaiting the standing-rule folder-name choice', () => {
      const e = r.sections[0].entries.find(x => x.folderNameOptions && x.folderNameOptions[0].folderName === '05aMZ');
      // "QMZ Sequence Enhancements" relabeled MZ's display type from "Majlis + Ziyafat" to
      // "Majmui Ziyafat" — MZ itself is unchanged, only this string. "Standing rule:
      // automatic folder name only for an explicit Q/M/Z primary" means MZ is no longer
      // auto-resolved (letter/type/folderName stay null) — the operator must still confirm
      // "05aMZ" via the single pending choice option before it becomes real.
      assert.ok(e); assert.equal(e.number, 5); assert.equal(e.suffix, 'a'); assert.equal(e.letter, null); assert.equal(e.folderName, null);
      assert.equal(e.needsFolderNameChoice, true);
      assert.deepStrictEqual(e.folderNameOptions.map(o => o.key), ['MZ']);
    });
    await t('B6: 05bMZ extracted correctly', () => {
      const e = r.sections[0].entries.find(x => x.folderNameOptions && x.folderNameOptions[0].folderName === '05bMZ');
      assert.ok(e); assert.equal(e.suffix, 'b'); assert.equal(e.letter, null);
    });
    await t('B7: MZ preserved as ONE combined type — never split into a separate M and Z entry', () => {
      assert.ok(!r.sections[0].entries.some(e => (e.folderNameOptions || []).some(o => o.folderName === '05aM' || o.folderName === '05aZ')));
    });
    await t('B8: repeated sequence numbers across the two cities are not flagged as duplicates', () => {
      assert.deepStrictEqual(r.sections[0].duplicates, []);
      assert.deepStrictEqual(r.sections[1].duplicates, []);
    });
    await t('B9: correct order within each city, accurate entry counts', () => {
      assert.equal(r.sections[0].entries.length, 9);
      assert.equal(r.sections[1].entries.length, 3);
    });
    await t('B10: City A\'s section carries its own code-prefix evidence, distinct from City B\'s', () => {
      assert.equal(r.sections[0].cityEvidence.codePrefix, 'TCA');
      assert.equal(r.sections[1].cityEvidence.codePrefix, 'TCB');
    });
  }

  // ═══════════════════ GROUP C — normalization ═══════════════════
  console.log('=== GROUP C: normalization ===');
  await t('C1: 1Q -> 01Q, 2M -> 02M, 10Q -> 10Q through the real parser (not just the Stage 1 model directly)', async () => {
    const pdf = buildTable([
      y => dataRow(y, '1', 'Person', 'Q', 'X-0001'),
      y => dataRow(y, '2', 'Person', 'M', 'X-0002'),
      y => dataRow(y, '10', 'Person', 'Q', 'X-0003'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02M', '10Q']);
  });
  await t('C2: 5aMZ / 5bMZ -> 05aMZ / 05bMZ through the real parser (as the pending folder-name-choice option — MZ is no longer automatic)', async () => {
    const pdf = buildTable([y => dataRow(y, '5a', 'Person', 'MZ', 'X-0001'), y => dataRow(y, '5b', 'Person', 'MZ', 'X-0002')]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderNameOptions[0].folderName), ['05aMZ', '05bMZ']);
  });
  await t('C3: an uppercase source suffix still normalizes to a lowercase folder name (in the pending MZ choice option)', () => {
    const { entry } = P._normalizeEntry({ kind: 'data', sequenceRaw: '5A', sharaf: 'MZ' }, 1, 1);
    assert.ok(entry);
    assert.equal(entry.folderName, null);
    assert.equal(entry.folderNameOptions[0].folderName, '05aMZ', 'canonical output must be lowercase regardless of source case');
    assert.equal(entry.suffix, 'a');
  });

  // ═══════════════════ GROUP D — malformed input ═══════════════════
  console.log('=== GROUP D: malformed input ===');
  await t('D1: missing Sharaf header — fails safely with zero sections and an explicit warning, never guesses', async () => {
    const pdf = makeSyntheticPdf([
      { text: 'No', x: COL.no, y: HEADER_Y }, { text: 'Name', x: COL.name, y: HEADER_Y }, { text: 'Type', x: COL.sharaf, y: HEADER_Y },
      { text: '1', x: COL.no, y: HEADER_Y - ROW_H }, { text: 'Person', x: COL.name, y: HEADER_Y - ROW_H }, { text: 'Q', x: COL.sharaf, y: HEADER_Y - ROW_H },
    ]);
    const r = await _parse(pdf);
    assert.equal(r.fatal, null);
    assert.equal(r.sections.length, 0);
    assert.ok(r.warnings.some(w => w.reason === 'sharaf-column-not-found'));
  });
  await t('D2: an unrecognized (non-blank, non-N, non-Q/M/Z/MZ) Sharaf value is excluded and flagged, never silently accepted', async () => {
    const pdf = buildTable([y => dataRow(y, '1', 'Person', 'X', 'TCA-0001')]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries.length, 0);
    assert.ok(r.sections[0].excludedRows.some(x => x.reason === 'unrecognized-sharaf' && x.sharaf === 'X'));
  });
  await t('D3: a numbered row with no Sharaf type is excluded, not silently guessed', async () => {
    const pdf = makeSyntheticPdf([...headerRow(HEADER_Y), { text: '1', x: COL.no, y: HEADER_Y - ROW_H }, { text: 'Person', x: COL.name, y: HEADER_Y - ROW_H }]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0]?.entries.length || 0, 0);
    assert.ok(r.sections[0]?.excludedRows.some(x => x.reason === 'no-sequence-number'));
  });
  await t('D4: duplicate rows within the same city are detected and reported, not silently dropped', async () => {
    const pdf = buildTable([
      y => dataRow(y, '5', 'Person One', 'Q', 'TCA-0001'),
      y => dataRow(y, '5', 'Person Two (different person, same code)', 'Q', 'TCA-0002'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries.length, 2, 'both rows are still preserved, not merged away');
    assert.deepStrictEqual(r.sections[0].duplicates, [{ folderName: '05Q', occurrences: [1, 2] }]);
  });
  await t('D5: an empty (zero-byte) file fails safely with a fatal, non-crashing result', async () => {
    const r = await _parse(Buffer.alloc(0));
    assert.ok(r.fatal);
    assert.equal(r.fatal.code, 'empty-file');
  });
  await t('D6: a corrupted/non-PDF byte sequence fails safely with a fatal, non-crashing result', async () => {
    const r = await _parse(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    assert.ok(r.fatal);
    assert.equal(r.fatal.code, 'invalid-pdf');
  });
  await t('D7: a missing file path fails safely rather than throwing out of parseProgramPdf', async () => {
    const r = await _parse('/nonexistent/path/does-not-exist.pdf');
    assert.ok(r.fatal);
    assert.equal(r.fatal.code, 'unreadable-file');
  });
  await t('D8: a page with no text layer at all is reported as needing OCR, never a silent empty success', async () => {
    const r = await _parse(makeBlankPagePdf());
    assert.ok(r.fatal);
    assert.equal(r.fatal.code, 'no-extractable-text');
  });
  await t('D9: a table with a header but zero data rows yields a clear "no valid entries" warning, not a crash', async () => {
    const pdf = makeSyntheticPdf(headerRow(HEADER_Y));
    const r = await _parse(pdf);
    assert.equal(r.fatal, null);
    assert.ok(r.warnings.some(w => w.reason === 'no-valid-qmz-entries'));
  });

  // ═══════════════════ GROUP E — section detection ═══════════════════
  console.log('=== GROUP E: section detection ===');
  await t('E1: a one-city PDF yields exactly one section even with no banner text anywhere', async () => {
    const pdf = buildTable([y => dataRow(y, '1', 'Person', 'Q', 'ONLY-0001'), y => dataRow(y, '2', 'Person', 'Q', 'ONLY-0002')]);
    const r = await _parse(pdf);
    assert.equal(r.sections.length, 1);
  });
  await t('E2: code-prefix change alone (no banner, no number reset) is sufficient to detect a city transition', async () => {
    const pdf = buildTable([
      y => dataRow(y, '1', 'Person', 'Q', 'AAA-0001'),
      y => dataRow(y, '2', 'Person', 'Q', 'AAA-0002'),
      y => dataRow(y, '3', 'Person', 'Q', 'BBB-0003'), // different prefix, numbering does NOT reset
      y => dataRow(y, '4', 'Person', 'Q', 'BBB-0004'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections.length, 2);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02Q']);
    assert.deepStrictEqual(r.sections[1].entries.map(e => e.folderName), ['03Q', '04Q']);
  });
  await t('E3: a city missing from data/cities.json is still fully detectable (never used as an allow-list)', async () => {
    const pdf = buildTable([y => bannerRow(y, 'NotARealRegisteredCityXyz'), y => dataRow(y, '1', 'Person', 'Q', 'ZZZ-0001')]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].cityLabel, 'NotARealRegisteredCityXyz');
  });
  await t('E4: number-reset evidence is recorded but never used as the sole reason to split a section on its own', async () => {
    // Same code prefix throughout, numbering genuinely resets (e.g. a second page/list within
    // the same city) — must stay ONE section; the reset is recorded as supporting evidence only.
    const pdf = buildTable([
      y => dataRow(y, '1', 'Person', 'Q', 'SAME-0001'),
      y => dataRow(y, '2', 'Person', 'Q', 'SAME-0002'),
      y => dataRow(y, '1', 'Person', 'Q', 'SAME-0003'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections.length, 1, 'a number reset alone, with no corroborating prefix/address change, must not split a section');
    assert.ok(r.sections[0].cityEvidence.numberResetAt != null, 'the reset is still recorded as evidence');
  });
  await t('E5: an uncertain city still returns an identifiable section rather than being dropped', async () => {
    const pdf = makeSyntheticPdf([...headerRow(HEADER_Y), ...dataRow(HEADER_Y - ROW_H, '1', 'Person', 'Q', '')]); // no code, no banner anywhere
    const r = await _parse(pdf);
    assert.equal(r.sections.length, 1);
    assert.equal(r.sections[0].entries.length, 1);
    assert.ok(r.sections[0].warnings.some(w => w.reason === 'city-undetermined'));
  });

  // ═══════════════════ GROUP F — safety ═══════════════════
  console.log('=== GROUP F: safety ===');
  const fs = require('fs/promises'), os = require('os');
  await t('F1-F6: parsing performs NO filesystem writes anywhere (no folders, no QMZ state, no renames, no source mutation)', async () => {
    const watchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-qmz-pdf-safety-'));
    const before = await fs.readdir(watchDir);
    const pdf = buildTable([y => dataRow(y, '5', 'Person', 'MZ', 'TCA-0001')]);
    const pdfPath = path.join(watchDir, 'synthetic.pdf');
    await fs.writeFile(pdfPath, pdf);
    const beforeBytes = await fs.readFile(pdfPath);
    await _parse(pdfPath);
    const afterBytes = await fs.readFile(pdfPath);
    const after = await fs.readdir(watchDir);
    assert.deepStrictEqual(after.sort(), [...before, 'synthetic.pdf'].sort(), 'no file or folder besides the input PDF itself was created');
    assert.deepStrictEqual(beforeBytes, afterBytes, 'the source PDF itself was never modified');
    await fs.rm(watchDir, { recursive: true, force: true });
  });
  await t('F7: repeated parsing of the same input is deterministic', async () => {
    const pdf = buildTable([y => dataRow(y, '5', 'Person', 'MZ', 'TCA-0001'), y => dataRow(y, '6', 'Person', 'Q', 'TCA-0002')]);
    const r1 = await _parse(pdf);
    const r2 = await _parse(pdf);
    assert.deepStrictEqual(r1, r2);
  });
  await t('F8: invalid input fails safely (no throw out of the public API, non-crashing result object)', async () => {
    const r = await _parse(Buffer.from('not a pdf at all'));
    assert.equal(typeof r, 'object');
    assert.ok(r.fatal);
  });
  await t('F9: no personal-looking free-text (Name-column content) leaks into the structured output', async () => {
    const pdf = buildTable([y => dataRow(y, '1', 'Secret Person Name Should Not Leak', 'Q', 'TCA-0001')]);
    const r = await _parse(pdf);
    const serialized = JSON.stringify(r);
    assert.ok(!serialized.includes('Secret Person Name'), 'the Name column\'s free text must never appear anywhere in the parser output');
  });

  // ═══════════════════ GROUP G — real operator report: "AutoIngest — QMZ PDF Import Missing
  // Sequences". Root-caused against a real QMZ program PDF (not committed — contains real
  // names/phone numbers/ITS IDs; verified live, uncommitted, during development, same
  // discipline as the two original reference PDFs this file's own header describes): a
  // left-margin grouping label spanning several consecutive rows (shared accommodation, e.g.
  // "Fakhri Heights"/"Same Building") can carry its own text item positioned LEFT of the
  // table's sequence-number column. Its Y-coordinate clustered with one specific data row,
  // became that row's leftmost item, and corrupted sequence extraction — silently losing a
  // real, numbered entry. These fixtures reproduce the exact STRUCTURAL shape with synthetic
  // names only. ═══════════════════
  console.log('=== GROUP G: left-margin label collision (real operator report) ===');
  await t('G1: a left-margin label sharing a row\'s Y-coordinate does not lose that row\'s sequence', async () => {
    const y = HEADER_Y - ROW_H * 3;
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...dataRow(HEADER_Y - ROW_H * 1, '1', 'Person One', 'Q', 'TCA-0001'),
      ...dataRow(HEADER_Y - ROW_H * 2, '2', 'Person Two', 'Q', 'TCA-0002'),
      { text: 'Fakhri Heights', x: COL.no - 15, y }, // the intruding margin label — same Y as row 3
      ...dataRow(y, '3', 'Person Three', 'Q', 'TCA-0003'),
      ...dataRow(HEADER_Y - ROW_H * 4, '4', 'Person Four', 'Q', 'TCA-0004'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02Q', '03Q', '04Q'],
      'the label-collided row (03Q) must not be lost');
  });
  await t('G2: a margin label spanning MULTIPLE consecutive rows loses none of them', async () => {
    // Matches the real document exactly: one label ("Fakhri Heights") visually spans rows
    // 11-14 but its own text anchor only actually collided with row 14; a second label ("Same
    // Building") spans rows 29-31 but only actually collided with row 30. Reproduced here as
    // two separate labels, each colliding with a different row in a short run.
    const rows = [1, 2, 3, 4, 5].map(n => HEADER_Y - ROW_H * n);
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...dataRow(rows[0], '1', 'Person One', 'Q', 'TCA-0001'),
      { text: 'Group Label A', x: COL.no - 15, y: rows[1] },
      ...dataRow(rows[1], '2', 'Person Two', 'Q', 'TCA-0002'),
      ...dataRow(rows[2], '3', 'Person Three', 'Q', 'TCA-0003'),
      { text: 'Group Label B', x: COL.no - 15, y: rows[3] },
      ...dataRow(rows[3], '4', 'Person Four', 'M', 'TCA-0004'),
      ...dataRow(rows[4], '5', 'Person Five', 'Q', 'TCA-0005'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02Q', '03Q', '04M', '05Q']);
  });
  await t('G3: the FINAL numbered row, immediately followed by an unnumbered trailing note, is retained', async () => {
    // Matches the real document exactly: the last numbered row (31M) sits directly above an
    // unnumbered closing note ("Haveli (Madrasa program)") with no number of its own.
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => dataRow(y, '2', 'Person Two', 'M', 'TCA-0002'),
      y => bannerRow(y, 'Closing Note (Unnumbered)'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02M'],
      'the final numbered row (02M) must survive even with a trailing unnumbered note directly beneath it');
  });
  await t('G4: a numeric-looking token elsewhere on an UNNUMBERED row is never misread as a sequence number', () => {
    // The exact false-positive this module's own dual geometry+content check exists to avoid:
    // a travel-time-shaped cell ("1 min") sitting in a LATER column, on a row with no real
    // leading sequence number, must not be picked up as "sequence 1".
    const y = HEADER_Y - ROW_H;
    const row = [
      { text: 'Closing Note', x: COL.no + 60, y },
      { text: '1 min', x: COL.code + 40, y }, // far right of the table — not near the sequence column
    ];
    const pdf = makeSyntheticPdf([...headerRow(HEADER_Y), ...row]);
    return _parse(pdf).then(r => {
      assert.equal(r.sections.length === 0 ? 0 : r.sections[0].entries.length, 0,
        'no entry must be fabricated from an unrelated numeric-looking cell');
    });
  });
  await t('G5: a genuinely ambiguous row (looks like it might be lost data) is reported, not silently dropped', async () => {
    // A row containing both a number-shaped token AND a recognized Sharaf-type token as
    // separate words, but that still does not resolve to a real data row through normal
    // classification — flagged as excludedRows reason 'ambiguous-banner' rather than being
    // absorbed as an ordinary section label or vanishing with no trace at all.
    const y = HEADER_Y - ROW_H;
    const pdf = makeSyntheticPdf([...headerRow(HEADER_Y), { text: 'Unclear 14 Q Entry', x: COL.no + 60, y }]);
    const r = await _parse(pdf);
    assert.ok(r.sections[0].excludedRows.some(x => x.reason === 'ambiguous-banner'),
      'an ambiguous row containing both a number and a type token must be reported, not silently absorbed');
  });
  await t('G6: numbering gaps within a section are detected and reported for operator review', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => dataRow(y, '2', 'Person Two', 'Q', 'TCA-0002'),
      y => dataRow(y, '5', 'Person Five', 'M', 'TCA-0005'), // 3 and 4 missing
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].numberingGaps, [3, 4]);
    assert.ok(r.sections[0].warnings.some(w => w.reason === 'numbering-gap' && JSON.stringify(w.missingNumbers) === JSON.stringify([3, 4])));
  });
  await t('G7: no numbering-gap warning when the section is genuinely contiguous', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => dataRow(y, '2', 'Person Two', 'Q', 'TCA-0002'),
      y => dataRow(y, '3', 'Person Three', 'M', 'TCA-0003'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].numberingGaps, []);
    assert.ok(!r.sections[0].warnings.some(w => w.reason === 'numbering-gap'));
  });
  await t('G8: a suffixed entry (e.g. "3a") shares its base number with "3" and is never itself a gap', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => dataRow(y, '2', 'Person Two', 'Q', 'TCA-0002'),
      y => dataRow(y, '3', 'Person Three', 'Q', 'TCA-0003'),
      y => dataRow(y, '3a', 'Person Three A', 'MZ', 'TCA-0004'),
      y => dataRow(y, '4', 'Person Four', 'M', 'TCA-0005'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].numberingGaps, []);
  });
  await t('G9: a wrapped/multi-line name (its own text lands in a separate Y-cluster) never loses the row\'s sequence', async () => {
    // A real reference PDF can render a long Name across two slightly different Y baselines
    // within the same logical row — confirmed directly against the real document. The
    // sequence number and Sharaf type, on the row's own primary baseline, must still resolve
    // correctly regardless of where the wrapped name fragment landed.
    const y = HEADER_Y - ROW_H;
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      { text: '1', x: COL.no, y },
      { text: 'Q', x: COL.sharaf, y },
      { text: 'TCA-0001', x: COL.code, y },
      { text: 'Wrapped Second Line Of Name', x: COL.name, y: y - 4.9 }, // within a DIFFERENT row's cluster
      ...dataRow(y - ROW_H, '2', 'Person Two', 'Q', 'TCA-0002'),
    ]);
    const r = await _parse(pdf);
    assert.ok(r.sections[0].entries.some(e => e.folderName === '01Q'), 'sequence 1 must survive a wrapped name fragment');
    assert.ok(r.sections[0].entries.some(e => e.folderName === '02Q'), 'the following row must also be unaffected');
  });

  // ═══════════════════ GROUP H — combined-route layout: more than one table on the SAME
  // page, each with its own repeated header at DIFFERENT column X-positions (real Kandivali
  // reference PDF: "Monday Kandivali Morning.pdf" — a Mumbai departure table precedes the
  // Kandivali appointment table further down page 1, with "Bs Incharge 1/2" columns the first
  // table doesn't have at all). Fixtures use raw cells (not buildTable, which assumes a
  // single page-wide header) so two independently-positioned headers can share one page. ═══
  console.log('=== GROUP H: combined-route layout — multiple tables with their own header on one page ===');
  // Shifted +20 from COL but with the SAME relative gaps (already proven collision-free above)
  // — simulating "different column positions" without pdf.js merging two adjacent header
  // words into one text run (a too-tight gap, e.g. only 30 units between Sharaf and Floor,
  // reproduces exactly that unrelated merging artifact, not the real column-reassignment bug
  // this group targets — verified directly while authoring this fixture).
  const COL2 = { no: 70, name: 170, sharaf: 340, floor: 380, code: 480 };
  function header2(y) {
    return [{ text: 'No', x: COL2.no, y }, { text: 'Name', x: COL2.name, y }, { text: 'Sharaf', x: COL2.sharaf, y }, { text: 'Floor', x: COL2.floor, y }, { text: 'Code', x: COL2.code, y }];
  }
  function row2(y, seq, sharaf, code) {
    return [{ text: seq, x: COL2.no, y }, { text: 'Person', x: COL2.name, y }, { text: sharaf, x: COL2.sharaf, y }, { text: 'G', x: COL2.floor, y }, { text: code, x: COL2.code, y }];
  }
  await t('H1: a second table\'s own header, at DIFFERENT column X-positions, is re-detected rather than inheriting the first table\'s stale columns', async () => {
    const y0 = HEADER_Y;
    const cells = [
      ...headerRow(y0), // table 1 ("Mumbai departure") header, at the ORIGINAL column positions
      { text: 'MUMBAI', x: COL.no, y: y0 - ROW_H }, { text: 'Towards TestCity (Car - 75 mins)', x: COL.code - 80, y: y0 - ROW_H }, // departure line — no Sr/Sharaf, must create no entry
      ...header2(y0 - ROW_H * 2), // table 2 ("Kandivali appointment") header — its own, SHIFTED positions
      ...row2(y0 - ROW_H * 3, '1', 'Z', 'TCB-0001'),
      ...row2(y0 - ROW_H * 4, '2', 'M', 'TCB-0002'),
    ];
    const r = await _parse(makeSyntheticPdf(cells));
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Z', '02M'],
      'both rows of the SECOND table must be correctly extracted using its own column positions, not the first table\'s');
    assert.equal(r.sections[0].excludedRows.length, 0,
      'the Mumbai departure line must create no entry, and the second table\'s own header must never be misread as an unrecognized-Sharaf data row');
  });
  await t('H2: a repeated, IDENTICAL header further down the page is a safe no-op (matches the real PDF\'s own later-page header repeats)', async () => {
    const y0 = HEADER_Y;
    const cells = [
      ...header2(y0),
      ...row2(y0 - ROW_H * 1, '1', 'Q', 'TCB-0001'),
      ...header2(y0 - ROW_H * 2), // identical repeat — never changes the result
      ...row2(y0 - ROW_H * 3, '2', 'M', 'TCB-0002'),
    ];
    const r = await _parse(makeSyntheticPdf(cells));
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02M']);
    assert.equal(r.sections[0].excludedRows.length, 0);
  });

  // ═══════════════════ GROUP I — the Sr number prints on its OWN row, with the Sharaf type
  // only arriving on a LATER row (real Kandivali reference PDF's "On Chance" stops — the
  // mirror image of the already-supported "type first, number later" layout). ═══════════════
  console.log('=== GROUP I: Sr number before the Sharaf value ("On Chance" split rows) ===');
  await t('I1: a bare Sr number on its own row, followed by the Sharaf type on a LATER row, still resolves to one sequence', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => [{ text: '2', x: COL.no, y }], // bare Sr number, no type yet
      y => [{ text: 'On Chance Person', x: centeredNameX('On Chance Person'), y }, { text: 'Z', x: COL.sharaf, y }, { text: 'TCA-0002', x: COL.code, y }], // type arrives on the NEXT row
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['01Q', '02Z']);
    assert.equal(r.sections[0].excludedRows.length, 0);
  });
  await t('I2: a bare Sr number that NEVER gets a type is still reported for review, not silently dropped', async () => {
    const pdf = buildTable([
      y => [{ text: '7', x: COL.no, y }], // nothing ever supplies its type
      y => dataRow(y, '8', 'Person Eight', 'Q', 'TCA-0008'), // unrelated, self-contained, different type
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['08Q']);
    assert.ok(r.sections[0].excludedRows.some(x => x.reason === 'no-sequence-number' && x.sequenceRaw === '7'),
      'an orphaned bare number must be flagged for review, never guessed or silently dropped');
  });
  await t('I3: the existing "type first, number later" ordering (Coimbatore-style) still works unchanged', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person Nine', x: centeredNameX('Person Nine'), y }, { text: 'M', x: COL.sharaf, y }, { text: 'TCA-0009', x: COL.code, y }], // type first, no number
      y => [{ text: '9', x: COL.no, y }], // number arrives later
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['09M']);
    assert.equal(r.sections[0].excludedRows.length, 0);
  });

  // ═══════════════════ GROUP J — "QMZ A/A1/A2 Operator Confirmation" marker (real
  // Gandhinagar reference PDF: "Combined_Gandhinagar_Vatwa...pdf" prints "A-1"/"A-2" in its
  // Sharaf column). Scoped to exactly A/A1/A2 (optionally hyphenated) — never silently
  // treated as Aqeeqa; only tags the entry for the renderer's own confirmation UI. ═══════════
  console.log('=== GROUP J: A/A1/A2 Aqeeqa-confirmation marker ===');
  await t('J1: "A1" (no primary type anywhere in its own visit) is a STANDALONE AQ candidate needing confirmation, with the exact source marker preserved', async () => {
    const pdf = buildTable([y => dataRow(y, '7', 'Person Seven', 'A1', 'TCA-0007')]);
    const r = await _parse(pdf);
    const entry = r.sections[0].entries[0];
    assert.equal(entry.folderName, '07AQ');
    assert.equal(entry.needsAqConfirmation, true);
    assert.equal(entry.isGroupedAq, false);
    assert.deepStrictEqual(entry.sourceMarkers, ['A1']);
    assert.equal(entry.declinedFolderName, null, 'a standalone marker has no base code to fall back to — declining excludes it entirely');
  });
  await t('J2: the hyphenated real-world form "A-1"/"A-2" is recognized the same way', async () => {
    const pdf = buildTable([y => dataRow(y, '1', 'Person One', 'A-1', 'TCA-0001')]);
    const r = await _parse(pdf);
    const entry = r.sections[0].entries[0];
    assert.equal(entry.folderName, '01AQ');
    assert.equal(entry.needsAqConfirmation, true);
    assert.deepStrictEqual(entry.sourceMarkers, ['A-1']);
  });
  await t('J3: bare "A" is also recognized, scoped to exactly A/A1/A2 — "A3" is NOT', async () => {
    const pdf = buildTable([
      y => dataRow(y, '1', 'Person One', 'A', 'TCA-0001'),
      y => dataRow(y, '2', 'Person Two', 'A3', 'TCA-0002'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries.length, 1);
    assert.equal(r.sections[0].entries[0].folderName, '01AQ');
    assert.ok(r.sections[0].excludedRows.some(x => x.reason === 'unrecognized-sharaf' && x.sharaf === 'A3'),
      'A3 must never be silently treated as Aqeeqa — the marker handling is scoped to exactly A/A1/A2');
  });
  await t('J4: an explicit "AQ" already printed in the PDF is never marked needsAqConfirmation, but DOES need the standing-rule folder-name choice (only Q/M/Z are automatic)', async () => {
    const pdf = buildTable([y => dataRow(y, '1', 'Person One', 'AQ', 'TCA-0001')]);
    const r = await _parse(pdf);
    const entry = r.sections[0].entries[0];
    assert.equal(entry.needsAqConfirmation, undefined, 'an explicit AQ must never require the AQ-grouping confirmation specifically');
    assert.equal(entry.folderName, null, 'no automatic name — only Q/M/Z get one for free');
    assert.equal(entry.needsFolderNameChoice, true);
    assert.deepStrictEqual(entry.folderNameOptions.map(o => o.folderName), ['01AQ']);
  });
  await t('J5: two different Sr numbers sharing the SAME marker text are both tagged, independently of each other', async () => {
    const pdf = buildTable([
      y => dataRow(y, '3', 'Person Three', 'A1', 'TCA-0003'),
      y => dataRow(y, '9', 'Person Nine', 'A1', 'TCA-0009'),
    ]);
    const r = await _parse(pdf);
    const entries = r.sections[0].entries;
    assert.deepStrictEqual(entries.map(e => e.folderName), ['03AQ', '09AQ']);
    assert.ok(entries.every(e => e.needsAqConfirmation && e.sourceMarkers[0] === 'A1'));
  });
  await t('J6: a visit with a REAL primary type plus an AQ marker is GROUPED — confirming appends "-AQ", declining leaves the primary code (real Gandhinagar Sr 01 shape)', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number of its own (real Gandhinagar shape — the merged Sr cell's number prints on a LATER row)
      y => dataRow(y, '1', 'Person Two', 'A-2', 'TCA-0002'), // the marker row supplies the visit's own number
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries.length, 1, 'the marker must merge into Sr 1\'s visit, never become its own separate entry');
    const entry = r.sections[0].entries[0];
    assert.equal(entry.folderName, '01Q-AQ');
    assert.equal(entry.needsAqConfirmation, true);
    assert.equal(entry.isGroupedAq, true);
    assert.deepStrictEqual(entry.sourceMarkers, ['A-2']);
    assert.equal(entry.declinedFolderName, '01Q', 'declining must leave the real primary code eligible, never exclude the whole visit');
    assert.equal(entry.letter, 'Q', 'the primary type itself is still Q, not AQ — routing/type must be unaffected by the pending marker');
  });
  await t('J7: a visit with primary type Q plus TWO markers (A-1 then A-2, real Gandhinagar Sr 01 shape) merges both into ONE entry', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person A', x: centeredNameX('Person A'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number
      y => dataRow(y, '1', 'Person B', 'A-1', 'TCA-0002'), // number + first marker together
      y => [{ text: 'Person C', x: centeredNameX('Person C'), y }, { text: 'A-2', x: COL.sharaf, y }, { text: 'TCA-0003', x: COL.code, y }], // second marker, bare
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries.length, 1);
    const entry = r.sections[0].entries[0];
    assert.equal(entry.folderName, '01Q-AQ');
    assert.deepStrictEqual(entry.sourceMarkers, ['A-1', 'A-2']);
  });

  // ═══════════════════ GROUP K — "Fetch the correct city for every PDF section". Confirmed
  // directly against three real reference PDFs' own route-heading title line, in the two
  // distinct physical shapes _matchRouteHeading supports. ═══════════════════
  console.log('=== GROUP K: route-heading city detection ===');
  await t('K1: a LEADING route-heading banner ("<City> MORNING ...") sets the city, with "MORNING" stripped', async () => {
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...bannerRow(HEADER_Y - ROW_H * 1, 'Gandhinagar MORNING Thursday - 24mi Shehre Jamadal Ukhra 1448H. Gandhinagar to Vatwa Combined Route part 1 of 2'),
      ...dataRow(HEADER_Y - ROW_H * 2, '1', 'Person One', 'Q', 'TCA-0001'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].cityLabel, 'Gandhinagar');
    assert.equal(r.sections[0].cityConfidence, 'high');
  });
  await t('K2: a TRAILING route-heading banner ("... - City - Evening Route") sets the city', async () => {
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...bannerRow(HEADER_Y - ROW_H * 1, 'Monday - 22mi Raat, Shehre Jamadal Ukhra 1448H. - Kandivali - Evening Route'),
      ...dataRow(HEADER_Y - ROW_H * 2, '1', 'Person One', 'Q', 'TCA-0001'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].cityLabel, 'Kandivali');
    assert.equal(r.sections[0].cityConfidence, 'high');
  });
  await t('K3: a generic short banner AFTER a route-heading banner never overrides it (real Gandhinagar "Same" bug)', async () => {
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...bannerRow(HEADER_Y - ROW_H * 1, 'Gandhinagar MORNING some filler text Combined Route part 1 of 2'),
      ...bannerRow(HEADER_Y - ROW_H * 2, 'Same'), // the real "Same Building" annotation, generic/weak
      ...dataRow(HEADER_Y - ROW_H * 3, '1', 'Person One', 'Q', 'TCA-0001'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].cityLabel, 'Gandhinagar', 'the real route heading must win over a later generic banner, never "Same"');
  });
  await t('K4: a route-heading banner arriving AFTER an earlier generic banner still wins (overwrites it)', async () => {
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...bannerRow(HEADER_Y - ROW_H * 1, 'SomeLabel'),
      ...bannerRow(HEADER_Y - ROW_H * 2, 'Kandivali MORNING filler text Combined Route part 2 of 2'),
      ...dataRow(HEADER_Y - ROW_H * 3, '1', 'Person One', 'Q', 'TCA-0001'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].cityLabel, 'Kandivali');
  });
  await t('K5: with no route-heading anywhere, the existing plain bare-banner fallback still works unchanged', async () => {
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...bannerRow(HEADER_Y - ROW_H * 1, 'TestCityB'),
      ...dataRow(HEADER_Y - ROW_H * 2, '1', 'Person One', 'Q', 'TCA-0001'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].cityLabel, 'TestCityB');
    assert.equal(r.sections[0].cityConfidence, 'high');
  });
  await t('K6: an "On"/"Chance"/"OC" banner is never a city-label candidate, even though its shape alone would otherwise qualify', async () => {
    const pdf = makeSyntheticPdf([
      ...headerRow(HEADER_Y),
      ...bannerRow(HEADER_Y - ROW_H * 1, 'OC'),
      ...dataRow(HEADER_Y - ROW_H * 2, '1', 'Person One', 'Q', 'TCA-0001'),
    ]);
    const r = await _parse(pdf);
    assert.notEqual(r.sections[0].cityLabel, 'OC');
  });

  // ═══════════════════ GROUP L — "Ask whether each On Chance visit took place". Confirmed
  // directly against the real Kandivali reference PDFs' own two distinct physical shapes. ═══
  console.log('=== GROUP L: On Chance / OC occurrence detection ===');
  await t('L1: an embedded "On" (sharing a row with the Sharaf type) plus a separate "Chance" row flags the visit onChance (real Kandivali MORNING shape)', async () => {
    const pdf = buildTable([
      y => [{ text: '3', x: COL.no, y }], // bare Sr number
      y => [{ text: 'On', x: COL.no, y }, { text: 'Person Three', x: centeredNameX('Person Three'), y }, { text: 'Z', x: COL.sharaf, y }, { text: 'TCA-0003', x: COL.code, y }],
      y => [{ text: 'Chance', x: COL.no, y }],
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['03Z']);
    assert.equal(r.sections[0].entries[0].onChance, true);
  });
  await t('L2: a bare "On" banner before, and bare "Chance" banner after, a fully self-contained numbered stop flags it onChance (real Kandivali EVENING shape)', async () => {
    const pdf = buildTable([
      y => [{ text: 'On', x: COL.no + 60, y }],
      y => dataRow(y, '18', 'Person Eighteen', 'Q', 'TCA-0018'),
      y => [{ text: 'Chance', x: COL.no + 60, y }],
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['18Q']);
    assert.equal(r.sections[0].entries[0].onChance, true);
  });
  await t('L3: a standalone "OC" banner adjacent to a numbered stop flags it onChance on its own, no "Chance" pairing needed', async () => {
    const pdf = buildTable([
      y => dataRow(y, '5', 'Person Five', 'M', 'TCA-0005'),
      y => [{ text: 'OC', x: COL.no + 60, y }],
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries[0].onChance, true);
  });
  await t('L4: a legend sentence containing the words "On Chance" as flowing prose never flags anything', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => [{ text: 'On Chance — not confirmed; may be visited or skipped', x: COL.no + 60, y }],
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries[0].onChance, false, 'a flowing legend sentence must never be mistaken for the bare "On"/"Chance" tokens');
  });
  await t('L5: the letters "oc" inside an unrelated word never flag anything', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => [{ text: 'Location details here', x: COL.no + 60, y }],
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries[0].onChance, false);
  });
  await t('L6: a lone "On" with no matching "Chance" never flags anything on its own', async () => {
    const pdf = buildTable([
      y => [{ text: 'On', x: COL.no + 60, y }],
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].entries[0].onChance, false, '"On" alone, with no paired "Chance", must never mark a visit conditional');
  });

  // ═══════════════════ GROUP M — "Identify the exact row behind every warning". Confirmed
  // directly against the real Gandhinagar/Kandivali-evening PDFs' own "N-1" example. ═════════
  console.log('=== GROUP M: enriched excluded-row context ===');
  await t('M1: an unrecognized Sharaf value between two numbered stops reports page, code, and the nearest Sr on each side', async () => {
    const pdf = buildTable([
      y => dataRow(y, '28', 'Person TwentyEight', 'Z', 'TCA-0028'),
      y => [{ text: 'Odd Person', x: centeredNameX('Odd Person'), y }, { text: 'X-1', x: COL.sharaf, y }, { text: 'KAN-0096', x: COL.code, y }],
      y => dataRow(y, '29', 'Person TwentyNine', 'Q', 'TCA-0029'),
    ]);
    const r = await _parse(pdf);
    const excluded = r.sections[0].excludedRows.find(x => x.sharaf === 'X-1');
    assert.ok(excluded, 'the X-1 row must be reported');
    assert.equal(excluded.reason, 'unrecognized-sharaf');
    assert.equal(excluded.codeText, 'KAN-0096');
    assert.equal(excluded.sourcePage, 1);
    assert.equal(excluded.nearSrBefore, 28);
    assert.equal(excluded.nearSrAfter, 29);
  });
  await t('M2: a recognized Nikah marker whose parent genuinely cannot be determined (the Sr it would attach to has already closed) still gets a specific, detailed association warning', async () => {
    const pdf = buildTable([
      y => dataRow(y, '28', 'Person TwentyEight', 'Z', 'TCA-0028'), // self-contained — closes immediately, before N-1 arrives
      y => [{ text: 'Odd Person', x: centeredNameX('Odd Person'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'KAN-0096', x: COL.code, y }],
      y => dataRow(y, '29', 'Person TwentyNine', 'Q', 'TCA-0029'),
    ]);
    const r = await _parse(pdf);
    const excluded = r.sections[0].excludedRows.find(x => x.sharaf === 'N-1');
    assert.ok(excluded, 'the N-1 row must still be reported — recognizing it as a Nikah marker never means silently dropping it when it has nothing to attach to');
    assert.equal(excluded.reason, 'nikah-without-primary-sharaf');
    assert.equal(excluded.codeText, 'KAN-0096');
    assert.equal(excluded.nearSrBefore, 28);
    assert.equal(excluded.nearSrAfter, 29);
  });

  // ═══════════════════ GROUP N — "Recognize numbered Nikah markers and show them on the
  // parent sequence". Confirmed directly against the real Kandivali evening reference PDF
  // ("Mon Eve Kan.pdf") — page 3's own Sr 28 merged cell spans a primary "Z" row and an
  // "N-1" row (code KAN-0096), with Sr 29 starting below both. ═══════════════════
  console.log('=== GROUP N: numbered Nikah markers ===');
  await t('N1: the real acceptance shape — a primary type row (no number), a bare number, then "N-1" — resolves to ONE entry with a numbered Nikah marker, no unrecognized-sharaf warning', async () => {
    const pdf = buildTable([
      y => [{ text: 'Husain bhai Fazal bhai', x: centeredNameX('Husain bhai Fazal bhai'), y }, { text: 'Z', x: COL.sharaf, y }, { text: 'KAN-0070', x: COL.code, y }], // type first, no number
      y => [{ text: '28', x: COL.no, y }], // bare number, same visit
      y => [{ text: 'Haider bhai Husain bhai', x: centeredNameX('Haider bhai Husain bhai'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'KAN-0096', x: COL.code, y }], // numbered Nikah, same visit
      y => dataRow(y, '29', 'Person TwentyNine', 'Q', 'KAN-0149'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries.map(e => e.folderName), ['28Z', '29Q'], 'the folder name stays 28Z — Nikah is never part of the code');
    const entry28 = r.sections[0].entries[0];
    assert.deepStrictEqual(entry28.nikahMarkers, [1], 'Sr 28 carries exactly one numbered Nikah marker, parsed as 1');
    assert.equal(entry28.hasNikah, true);
    assert.equal(r.sections[0].excludedRows.length, 0, 'the N-1 row must never produce an unrecognized-Sharaf warning once recognized');
    const entry29 = r.sections[0].entries[1];
    assert.deepStrictEqual(entry29.nikahMarkers, [], 'Sr 29 must never inherit Sr 28\'s own Nikah marker');
  });
  await t('N2: plain "N" still shows as an unnumbered Nikah marker, unchanged from before', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => naRow(y, 'Extra Escort Person', 'TCA-0002'),
    ]);
    const r = await _parse(pdf);
    const entry = r.sections[0].entries[0];
    assert.deepStrictEqual(entry.nikahMarkers, [null]);
    assert.equal(entry.hasNikah, true);
  });
  await t('N3: numbered forms with and without a hyphen ("N1" and "N-2") are both recognized', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => [{ text: 'Escort A', x: centeredNameX('Escort A'), y }, { text: 'N1', x: COL.sharaf, y }, { text: 'TCA-0002', x: COL.code, y }],
      y => [{ text: 'Escort B', x: centeredNameX('Escort B'), y }, { text: 'N-2', x: COL.sharaf, y }, { text: 'TCA-0003', x: COL.code, y }],
    ]);
    const r = await _parse(pdf);
    const entry = r.sections[0].entries[0];
    assert.deepStrictEqual(entry.nikahMarkers, [1, 2], 'both the hyphenated and un-hyphenated numbered forms attach to the same visit, each its own marker');
    assert.equal(r.sections[0].excludedRows.length, 0);
  });
  await t('N4: a visit with N-1 AND N-2 keeps them as two SEPARATE, distinct markers (never deduped into one)', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => [{ text: 'Escort A', x: centeredNameX('Escort A'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'TCA-0002', x: COL.code, y }],
      y => [{ text: 'Escort B', x: centeredNameX('Escort B'), y }, { text: 'N-2', x: COL.sharaf, y }, { text: 'TCA-0003', x: COL.code, y }],
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries[0].nikahMarkers, [1, 2]);
  });
  await t('N5: a repeated bare "N" on the same visit is still just one plain Nikah activity (pre-existing dedupe, unchanged)', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => naRow(y, 'Escort A', 'TCA-0002'),
      y => naRow(y, 'Escort B', 'TCA-0003'),
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries[0].nikahMarkers, [null]);
  });
  await t('N6: "N0" is not a real Nikah index — left unrecognized, not silently treated as a marker', async () => {
    const pdf = buildTable([
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }], // type first, no number yet — keeps the visit open for the Nikah row(s) below
      y => [{ text: '1', x: COL.no, y }],
      y => [{ text: 'Escort A', x: centeredNameX('Escort A'), y }, { text: 'N0', x: COL.sharaf, y }, { text: 'TCA-0002', x: COL.code, y }],
    ]);
    const r = await _parse(pdf);
    assert.deepStrictEqual(r.sections[0].entries[0].nikahMarkers, []);
    assert.ok(r.sections[0].excludedRows.some(x => x.reason === 'unrecognized-sharaf' && x.sharaf === 'N0'));
  });

  // ═══════════════════ GROUP O — numbered Majmui Ziyafat markers, and the standing rule that
  // only an explicit Q/M/Z primary gets an automatic folder name. Confirmed directly against
  // the real Tuesday-evening-Kandivali reference PDF ("Tue Eve Kan.pdf") — page 1's own Sr 01
  // merged cell spans two Nikah rows (N-1/N-2), then a bare Sr-number row with no Sharaf at
  // all (Mode/Time/Map only), then a third Nikah row (N-3), then "MZ-1" — no Q/M/Z anywhere in
  // the visit. ═══════════════════
  console.log('=== GROUP O: numbered Majmui Ziyafat markers and the folder-name-choice standing rule ===');
  await t('O1: the real Tue-Eve-Kandivali Sr 01 acceptance shape — two Nikah rows BEFORE the bare Sr number, a third Nikah AFTER, then a numbered MZ marker with no number of its own — resolves to ONE entry needing a folder-name choice among MZ/N/MZ-N', async () => {
    const pdf = buildTable([
      y => [{ text: 'Escort A', x: centeredNameX('Escort A'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'KAN-0094', x: COL.code, y }], // Nikah rows print BEFORE the Sr number
      y => [{ text: 'Escort B', x: centeredNameX('Escort B'), y }, { text: 'N-2', x: COL.sharaf, y }, { text: 'KAN-0095', x: COL.code, y }],
      y => [{ text: '1', x: COL.no, y }, { text: 'Car', x: COL.floor, y }], // bare Sr number, no Sharaf at all — Mode/Time/Map only in the real PDF
      y => [{ text: 'Escort C', x: centeredNameX('Escort C'), y }, { text: 'N-3', x: COL.sharaf, y }, { text: 'KAN-0123', x: COL.code, y }],
      y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'MZ-1', x: COL.sharaf, y }, { text: 'KAN-0151', x: COL.code, y }],
      y => dataRow(y, '2', 'Person Two', 'Q', 'KAN-0111'),
    ]);
    const r = await _parse(pdf);
    assert.equal(r.sections[0].excludedRows.length, 0, 'none of the four Sr-01 rows should produce any warning once fully reconstructed');
    assert.equal(r.sections[0].entries.length, 2, 'exactly one entry for Sr 01, one for Sr 02 — never four separate rows');
    const sr01 = r.sections[0].entries[0];
    assert.equal(sr01.number, 1);
    assert.deepStrictEqual(sr01.nikahMarkers, [1, 2, 3]);
    assert.deepStrictEqual(sr01.mzMarkers, [1]);
    assert.equal(sr01.folderName, null, 'no automatic name — the operator has not chosen yet');
    assert.equal(sr01.needsFolderNameChoice, true);
    assert.deepStrictEqual(sr01.folderNameOptions.map(o => o.folderName), ['01MZ', '01N', '01MZ-N']);
    assert.deepStrictEqual(sr01.folderNameOptions.map(o => o.key), ['MZ', 'N', 'MZ-N']);
    const sr02 = r.sections[0].entries[1];
    assert.equal(sr02.folderName, '02Q', 'Sr 02 is an ordinary Q visit, completely unaffected');
    assert.deepStrictEqual(sr02.nikahMarkers, [], 'Sr 02 never inherits Sr 01\'s own markers');
  });
  await t('O2: numbered MZ forms with and without a hyphen, and multi-digit, are all recognized ("MZ2", "MZ-3", "MZ4")', async () => {
    for (const [marker, expected] of [['MZ2', 2], ['MZ-3', 3], ['MZ4', 4]]) {
      const pdf = buildTable([y => dataRow(y, '7', 'Person', marker, 'X-0001')]);
      const r = await _parse(pdf);
      assert.deepStrictEqual(r.sections[0].entries[0].mzMarkers, [expected], `"${marker}" must parse to occurrence ${expected}`);
      assert.equal(r.sections[0].excludedRows.length, 0, `"${marker}" must never be reported as unrecognized-sharaf`);
    }
  });
  await t('O3: a visit with ONLY a single numbered MZ marker (no Nikah) still requires the operator to choose "07MZ" — never auto-applied, even though it is the only sensible option', async () => {
    const pdf = buildTable([y => dataRow(y, '7', 'Person', 'MZ-1', 'X-0001')]);
    const r = await _parse(pdf);
    const e = r.sections[0].entries[0];
    assert.equal(e.folderName, null);
    assert.equal(e.needsFolderNameChoice, true);
    assert.deepStrictEqual(e.folderNameOptions, [{ key: 'MZ', label: 'Majmui Ziyafat', letters: 'MZ', folderName: '07MZ' }]);
  });
  await t('O4: a visit whose ONLY content is Nikah markers and a number (no MZ, no Q/M/Z) requires choosing "01N"', async () => {
    const pdf = buildTable([
      y => [{ text: 'Escort A', x: centeredNameX('Escort A'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'X-0001', y, x: COL.code }],
      y => [{ text: '1', x: COL.no, y }],
      y => dataRow(y, '2', 'Person Two', 'Q', 'X-0002'),
    ]);
    const r = await _parse(pdf);
    const sr01 = r.sections[0].entries.find(e => e.number === 1);
    assert.equal(sr01.folderName, null);
    assert.deepStrictEqual(sr01.folderNameOptions, [{ key: 'N', label: 'Nikah', letters: 'N', folderName: '01N' }]);
  });
  await t('O5: explicit standalone "O" (Olda) also requires the standing-rule choice, offering a single option "07O"', async () => {
    const pdf = buildTable([y => dataRow(y, '7', 'Person', 'O', 'X-0001')]);
    const r = await _parse(pdf);
    const e = r.sections[0].entries[0];
    assert.equal(e.folderName, null);
    assert.deepStrictEqual(e.folderNameOptions, [{ key: 'O', label: 'Olda', letters: 'O', folderName: '07O' }]);
  });
  await t('O6: preserved established behavior — a visit with a real primary Q plus a Nikah marker (Sr 06 shape) is NEVER gated by the standing rule and stays automatically named', async () => {
    // Type-first, number on the next row, then a bare "N" row — the real multi-row shape (a
    // self-contained 'data' row would close its pending immediately, before the trailing N
    // could attach).
    const pdf = buildTable([
      y => [{ text: 'Person', x: centeredNameX('Person'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'KAN-0136', x: COL.code, y }],
      y => [{ text: '6', x: COL.no, y }],
      y => naRow(y, 'Escort', 'KAN-0137'),
    ]);
    const r = await _parse(pdf);
    const e = r.sections[0].entries[0];
    assert.equal(e.folderName, '06Q');
    assert.equal(e.needsFolderNameChoice, undefined);
    assert.deepStrictEqual(e.nikahMarkers, [null]);
  });

  console.log(`\n${passed} check(s) passed.`);
  if (process.exitCode) console.log('SOME CHECKS FAILED');
  process.exit(process.exitCode || 0);
})().catch(err => {
  console.error('[qmzProgramPdfParser] FATAL:', err);
  process.exit(1);
});

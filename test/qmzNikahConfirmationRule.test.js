'use strict';

// EQI-5 — "Revised QMZ Nikah Marker Confirmation Rule". Plain Node (parser + shared format
// module + qmzService state persistence against a disposable temp workspace).
//
// Rule under test: one bare "N" is one Nikah (no question); two or more bare "N" rows on one
// visit, or bare "N" rows alongside numbered N1/N2 markers, require the operator to confirm the
// count — never auto-collapsed, never auto-expanded. Numbered markers keep their identity and
// are never duplicated. The answer never changes the sequence folder.
//
// Run: node test/qmzNikahConfirmationRule.test.js

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === '../services/logger' || request.endsWith('/services/logger')) return { log: () => {} };
  return origLoad.call(this, request, ...args);
};

const parser = require('../main/qmzProgramPdfParser');
const { nikahChipLabels } = require('../renderer/qmzSequenceFormat.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { failed++; console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

// ── Synthetic PDF construction (identical convention to the established QMZ test suites —
// see test/qmzFinalValidationLiveE2E.test.js's own makeSyntheticPdf) ─────────────────────────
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
  for (let i = 0; i < objs.length; i++) { offsets.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`; }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const COL = { sr: 50, name: 150, sharaf: 320, floor: 360, code: 460 };
const HEADER_Y = 560, ROW_H = 12;

function headerRow(y) { return [{ text: 'Sr', x: COL.sr, y }, { text: 'Name', x: COL.name, y }, { text: 'Sharaf', x: COL.sharaf, y }, { text: 'Floor', x: COL.floor, y }, { text: 'Code', x: COL.code, y }]; }

// Each spec is one of:
//   { full: [seq, name, sharaf, code] }        — number + name + primary type together (single physical row)
//   { sharafOnly: [name, sharaf, code] }        — primary type (+ name), no number on this row
//   { seqOnly: seq }                            — bare sequence number alone
//   { nikah: [name, code] }                     — "N" (+ name), no number
//   { name: text }                              — a bare name/continuation-looking row
//   { banner: text }                            — an itinerary/activity banner (e.g. "Waaz (...)")
function buildRows(specs) {
  const cells = [...headerRow(HEADER_Y)];
  specs.forEach((spec, i) => {
    const y = HEADER_Y - ROW_H * (i + 1);
    if (spec.full) {
      const [seq, name, sharaf, code] = spec.full;
      cells.push({ text: `${seq} ${name}`, x: COL.sr, y }, { text: sharaf, x: COL.sharaf, y }, { text: code, x: COL.code, y });
    } else if (spec.sharafOnly) {
      const [name, sharaf, code] = spec.sharafOnly;
      cells.push({ text: name, x: COL.name, y }, { text: sharaf, x: COL.sharaf, y }, { text: code, x: COL.code, y });
    } else if (spec.seqOnly !== undefined) {
      cells.push({ text: String(spec.seqOnly), x: COL.sr, y });
    } else if (spec.nikah) {
      const [name, code, marker = 'N'] = spec.nikah;
      if (name) cells.push({ text: name, x: COL.name, y });
      cells.push({ text: marker, x: COL.sharaf, y });
      if (code) cells.push({ text: code, x: COL.code, y });
    } else if (spec.name !== undefined) {
      cells.push({ text: spec.name, x: COL.name, y });
    } else if (spec.banner !== undefined) {
      cells.push({ text: spec.banner, x: COL.sr, y });
    }
  });
  return cells;
}

function buildPdf(specs) { return makeSyntheticPdf(buildRows(specs)); }
async function parse(specs) { return parser.parseProgramPdf(buildPdf(specs)); }
const allEntries = (r) => r.sections.flatMap(s => s.entries);
const byNumber = (r, n) => allEntries(r).find(e => e.number === n);
const folders = (r) => allEntries(r).map(e => e.folderName).filter(Boolean);

(async () => {
  await t('1. one N: one Nikah chip, no confirmation', async () => {
    const r = await parse([{ sharafOnly: ['A', 'Q', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B', 'ABC-0002'] }, { full: [2, 'Next', 'Z', 'ABC-0003'] }]);
    const e = byNumber(r, 1);
    assert.equal(e.folderName, '01Q');
    assert.equal(e.nikahConfirmation, null);
    assert.equal(e.nikahCount, 1);
    assert.deepStrictEqual(nikahChipLabels(e), ['Nikah']);
  });

  const qnn = [{ sharafOnly: ['A', 'Q', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B', 'ABC-0002'] }, { nikah: ['C', 'ABC-0003'] }, { full: [2, 'Next', 'Z', 'ABC-0004'] }];

  await t('2. Q + N + N: confirmation required, no final count, folder unaffected', async () => {
    const r = await parse(qnn);
    const e = byNumber(r, 1);
    assert.equal(e.folderName, '01Q');
    assert.deepStrictEqual(e.nikahConfirmation, { mode: 'unnumbered', unnumberedRows: 2, numbered: [], minCount: 1, maxCount: 2 });
    assert.equal(e.nikahCount, null);
    assert.equal(nikahChipLabels(e), null, 'unresolved: never a guessed chip list');
    assert.equal(nikahChipLabels(e, undefined), null);
  });

  await t('3. two N confirmed as one Nikah -> one chip', async () => {
    const e = byNumber(await parse(qnn), 1);
    assert.deepStrictEqual(nikahChipLabels(e, 1), ['Nikah']);
  });

  await t('4. two N confirmed as two Nikahs -> two chips, still one folder', async () => {
    const r = await parse(qnn);
    const e = byNumber(r, 1);
    assert.deepStrictEqual(nikahChipLabels(e, 2), ['Nikah 1', 'Nikah 2']);
    assert.equal(folders(r).filter(f => f.startsWith('01')).length, 1);
  });

  await t('5. three N with each confirmed count; out-of-range counts refused', async () => {
    const r = await parse([{ sharafOnly: ['A', 'M', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B'] }, { nikah: ['C'] }, { nikah: ['D'] }, { full: [2, 'Next', 'Q', 'ABC-0005'] }]);
    const e = byNumber(r, 1);
    assert.equal(e.nikahConfirmation.maxCount, 3);
    assert.deepStrictEqual(nikahChipLabels(e, 1), ['Nikah']);
    assert.deepStrictEqual(nikahChipLabels(e, 2), ['Nikah 1', 'Nikah 2']);
    assert.deepStrictEqual(nikahChipLabels(e, 3), ['Nikah 1', 'Nikah 2', 'Nikah 3']);
    assert.equal(nikahChipLabels(e, 0), null);
    assert.equal(nikahChipLabels(e, 4), null);
    assert.equal(nikahChipLabels(e, 1.5), null);
  });

  await t('6. N1 + N2: numbered identities kept, no confirmation', async () => {
    const r = await parse([{ sharafOnly: ['A', 'Z', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B', 'ABC-0002', 'N1'] }, { nikah: ['C', 'ABC-0003', 'N-2'] }, { full: [2, 'Next', 'Q', 'ABC-0004'] }]);
    const e = byNumber(r, 1);
    assert.equal(e.nikahConfirmation, null);
    assert.equal(e.nikahCount, 2);
    assert.deepStrictEqual(nikahChipLabels(e), ['Nikah 1', 'Nikah 2']);
  });

  await t('7. N + N1 + N2: asks about additional Nikahs; never duplicates a numbered chip', async () => {
    const r = await parse([{ sharafOnly: ['A', 'Z', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B', 'ABC-0002', 'N1'] }, { nikah: ['C', 'ABC-0003', 'N2'] }, { nikah: ['D', 'ABC-0004'] }, { full: [2, 'Next', 'Q', 'ABC-0005'] }]);
    const e = byNumber(r, 1);
    assert.deepStrictEqual(e.nikahConfirmation, { mode: 'mixed', unnumberedRows: 1, numbered: [1, 2], minCount: 0, maxCount: 1 });
    assert.equal(nikahChipLabels(e), null);
    assert.deepStrictEqual(nikahChipLabels(e, 0), ['Nikah 1', 'Nikah 2'], 'duplicate of a numbered Nikah: no extra chip');
    assert.deepStrictEqual(nikahChipLabels(e, 1), ['Nikah 1', 'Nikah 2', 'Additional Nikah']);
    const labels = nikahChipLabels(e, 1);
    assert.equal(new Set(labels).size, labels.length, 'no duplicate chip labels');
  });

  await t('8. MZ + N + N: MZ primary preserved, confirmation required', async () => {
    const r = await parse([{ sharafOnly: ['A', 'MZ', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B'] }, { nikah: ['C'] }, { full: [2, 'Next', 'Q', 'ABC-0004'] }]);
    const e = byNumber(r, 1);
    assert.equal(e.needsFolderNameChoice, true, 'MZ still needs its own folder-name choice (unchanged)');
    assert.ok(e.folderNameOptions.some(o => o.folderName === '01MZ'));
    assert.equal(e.nikahConfirmation.mode, 'unnumbered');
    assert.equal(e.nikahConfirmation.maxCount, 2);
  });

  await t('9. standalone Nikah visit (N + N, no primary): folder-name choice AND Nikah confirmation', async () => {
    const r = await parse([{ full: [1, 'Prior', 'Q', 'ABC-0001'] }, { seqOnly: 2 }, { nikah: ['B'] }, { nikah: ['C'] }, { full: [3, 'Next', 'Q', 'ABC-0004'] }]);
    const e = byNumber(r, 2);
    assert.equal(e.folderName, null);
    assert.equal(e.needsFolderNameChoice, true);
    assert.deepStrictEqual(e.folderNameOptions.map(o => o.folderName), ['02N']);
    assert.equal(e.nikahConfirmation.maxCount, 2);
    assert.equal(byNumber(r, 1).nikahConfirmation, null);
    assert.equal(byNumber(r, 3).nikahConfirmation, null);
  });

  await t('10. standalone single-N visit: folder-name choice only, no Nikah question', async () => {
    const r = await parse([{ full: [1, 'Prior', 'Q', 'ABC-0001'] }, { seqOnly: 2 }, { nikah: ['B'] }, { full: [3, 'Next', 'Q', 'ABC-0004'] }]);
    const e = byNumber(r, 2);
    assert.equal(e.needsFolderNameChoice, true);
    assert.equal(e.nikahConfirmation, null);
  });

  await t('11. multiple sequences carry independent Nikah questions', async () => {
    const r = await parse([
      { sharafOnly: ['A', 'Q', 'ABC-0001'] }, { seqOnly: 1 }, { nikah: ['B'] }, { nikah: ['C'] },
      { sharafOnly: ['D', 'Z', 'ABC-0004'] }, { seqOnly: 2 }, { nikah: ['E'] }, { nikah: ['F'] }, { nikah: ['G'] },
      { sharafOnly: ['H', 'M', 'ABC-0008'] }, { seqOnly: 3 }, { nikah: ['I'] },
      { full: [4, 'Next', 'Q', 'ABC-0010'] },
    ]);
    assert.equal(byNumber(r, 1).nikahConfirmation.maxCount, 2);
    assert.equal(byNumber(r, 2).nikahConfirmation.maxCount, 3);
    assert.equal(byNumber(r, 3).nikahConfirmation, null);
    assert.equal(byNumber(r, 4).hasNikah, false);
    assert.deepStrictEqual(folders(r), ['01Q', '02Z', '03M', '04Q']);
  });

  await t('12. Aqeeqa markers and Nikah confirmation coexist independently', async () => {
    const r = await parse([{ sharafOnly: ['A', 'Q', 'ABC-0001'] }, { seqOnly: 1 }, { sharafOnly: ['B', 'A-1', 'ABC-0002'] }, { nikah: ['C'] }, { nikah: ['D'] }, { full: [2, 'Next', 'Z', 'ABC-0005'] }]);
    const e = byNumber(r, 1);
    assert.equal(e.needsAqConfirmation, true);
    assert.equal(e.isGroupedAq, true);
    assert.equal(e.nikahConfirmation.maxCount, 2);
  });

  // ── persistence: the confirmed total is recorded with the sequence (save/restart) ──────
  const qmzService = require('../main/qmzService');
  const tmpRoots = [];
  const newRoot = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qmz-nikah-confirm-')); tmpRoots.push(d); return d; };
  const readState = (root) => JSON.parse(fs.readFileSync(path.join(root, 'qmz-sequences.json'), 'utf8'));

  await t('13. createReviewedSequences records the confirmed nikahCount; single Nikah unchanged', async () => {
    const root = newRoot();
    const resp = await qmzService.createReviewedSequences(root, [
      { number: 1, letter: 'Q', suffix: '', hasNikah: true, nikahCount: 2 },
      { number: 2, letter: 'Z', suffix: '', hasNikah: true, nikahCount: 1 },
      { number: 3, letter: 'M', suffix: '', hasNikah: false, nikahCount: 0 },
    ], { includeEnroute: false });
    assert.ok(resp.ok !== false, JSON.stringify(resp));
    const seqs = readState(root).sequences;
    const s1 = seqs.find(s => s.code === '01Q'), s2 = seqs.find(s => s.code === '02Z'), s3 = seqs.find(s => s.code === '03M');
    assert.equal(s1.nikahCount, 2);
    assert.deepStrictEqual(s1.additionalActivities, ['Nikah']);
    assert.equal(s2.nikahCount, 1);
    assert.equal(s3.nikahCount, undefined);
    assert.equal(s3.additionalActivities, undefined);
    assert.ok(fs.statSync(path.join(root, '01Q')).isDirectory(), 'one folder for the two-Nikah visit');
    assert.ok(!fs.existsSync(path.join(root, '01Q-N')));
  });

  await t('14. reimport never overwrites an earlier recorded total; invalid counts ignored; removal clears it', async () => {
    const root = newRoot();
    await qmzService.createReviewedSequences(root, [{ number: 1, letter: 'Q', suffix: '', hasNikah: true, nikahCount: 2 }], { includeEnroute: false });
    await qmzService.createReviewedSequences(root, [{ number: 1, letter: 'Q', suffix: '', hasNikah: true, nikahCount: 3 }], { includeEnroute: false });
    assert.equal(readState(root).sequences.find(s => s.code === '01Q').nikahCount, 2);
    await qmzService.createReviewedSequences(root, [{ number: 2, letter: 'Q', suffix: '', hasNikah: true, nikahCount: 'x' }, { number: 3, letter: 'Q', suffix: '', hasNikah: true, nikahCount: 0 }], { includeEnroute: false });
    const st = readState(root).sequences;
    assert.equal(st.find(s => s.code === '02Q').nikahCount, undefined);
    assert.equal(st.find(s => s.code === '03Q').nikahCount, undefined);
    const rm = await qmzService.removeSequenceNikah(root, '01Q');
    assert.equal(rm.ok, true);
    const after = readState(root).sequences.find(s => s.code === '01Q');
    assert.equal(after.nikahCount, undefined);
    assert.equal(after.additionalActivities, undefined);
  });

  await t('15. a type edit keeps the recorded Nikah total', async () => {
    const root = newRoot();
    await qmzService.createReviewedSequences(root, [{ number: 1, letter: 'Q', suffix: '', hasNikah: true, nikahCount: 2 }], { includeEnroute: false });
    const r = await qmzService.editSequenceType(root, '01Q', 'Z');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(readState(root).sequences.find(s => s.code === '01Z').nikahCount, 2);
  });

  for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  console.log(`\n${passed} passed, ${failed} failed`);
})();

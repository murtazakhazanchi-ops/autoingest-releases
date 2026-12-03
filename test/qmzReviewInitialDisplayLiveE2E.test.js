'use strict';
// Live end-to-end verification of the multi-city PDF "first open" fix in QMZ Program ->
// Review Sequences. Drives the REAL Electron app and the real review modal end to end, using
// only a SYNTHETIC two-city PDF fixture (the "Gandhinagar"/"Vatwa" city labels are reused
// here as plain text, matching this project's own existing convention of real city names in
// synthetic fixtures — e.g. "Dhrangadhra"/"Lakhtar" elsewhere; no real reference PDF or
// personal data is read here).
//
// Root cause (see renderer.js's own comment on _qprOpenReview): a native <select> always
// visually shows SOME option as current, regardless of what `_qprActiveSectionId` itself
// holds — leaving that id null whenever no section uniquely matched the active workspace
// made the dropdown LOOK like it already pointed at the first section while the table's own
// lookup genuinely found nothing and showed its empty state, until the operator manually
// switched sections away and back. This file asserts the modal's state IMMEDIATELY after
// import — before clicking the dropdown or dispatching any change event — which is exactly
// the window the bug lived in.
//
// Run: node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --no-sandbox \
//        --user-data-dir=<isolated tmp dir> test/qmzReviewInitialDisplayLiveE2E.test.js
// (or simply: node test/qmzReviewInitialDisplayLiveE2E.test.js, which spawns Electron itself via playwright)

const { _electron: electron } = require('playwright-core');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = __dirname ? path.resolve(__dirname, '..') : process.cwd();

function log(...args) { console.log('[qmz-review-initial-display-e2e]', ...args); }
let failures = 0;
function check(cond, msg) { if (cond) { log('PASS —', msg); } else { failures++; log('FAIL —', msg); } }
async function mkTmp(prefix) { return fsp.mkdtemp(path.join(os.tmpdir(), prefix)); }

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

const HEADER_Y = 560, ROW_H = 11;
const COL = { no: 50, name: 150, sharaf: 320, floor: 360, code: 460 };
function centeredNameX(text) { return COL.name - Math.min(30, Math.max(0, (text.length - 12) * 1.1)); }
function headerRow(y) { return [{ text: 'No', x: COL.no, y }, { text: 'Name', x: COL.name, y }, { text: 'Sharaf', x: COL.sharaf, y }, { text: 'Floor', x: COL.floor, y }, { text: 'Code', x: COL.code, y }]; }
function dataRow(y, seq, name, sharaf, code) { return [{ text: seq, x: COL.no, y }, { text: name, x: centeredNameX(name), y }, { text: sharaf, x: COL.sharaf, y }, { text: 'G', x: COL.floor, y }, { text: code, x: COL.code, y }]; }
function bannerRow(y, text) { return [{ text, x: COL.no + 60, y }]; }

// GANDHINAGAR listed FIRST (3 rows: a grouped-AQ Sr 01 plus two ordinary stops) — matches the
// real document's own ordering, where Gandhinagar precedes Vatwa. VATWA listed SECOND (2
// rows, both ordinary) — matches the real document's own smaller return-leg section.
function buildTwoCityPdf() {
  const cells = [...headerRow(HEADER_Y)];
  const rows = [
    y => bannerRow(y, 'Gandhinagar'),
    y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'GHR-0001', x: COL.code, y }], // type first, no number
    y => dataRow(y, '1', 'Person Two', 'A-1', 'GHR-0002'), // the marker row supplies Sr 01's own number
    y => [{ text: 'Person Three', x: centeredNameX('Person Three'), y }, { text: 'A-2', x: COL.sharaf, y }, { text: 'GHR-0003', x: COL.code, y }], // second marker, bare
    y => dataRow(y, '2', 'Person Four', 'Z', 'GHR-0004'),
    y => dataRow(y, '3', 'Person Five', 'Q', 'GHR-0005'),
    y => bannerRow(y, 'Vatwa'),
    y => dataRow(y, '1', 'Person Six', 'Q', 'VTW-0001'),
    y => dataRow(y, '2', 'Person Seven', 'Q', 'VTW-0002'),
  ];
  rows.forEach((r, i) => cells.push(...r(HEADER_Y - ROW_H * (i + 1))));
  return makeSyntheticPdf(cells);
}

(async () => {
  const userDataDir = await mkTmp('ai-qmz-initial-e2e-userdata-');
  const fixturesDir = await mkTmp('ai-qmz-initial-e2e-fixtures-');
  const pdfPath = path.join(fixturesDir, 'gandhinagar-vatwa.pdf');
  await fsp.writeFile(pdfPath, buildTwoCityPdf());
  log('userDataDir =', userDataDir);

  const electronApp = await electron.launch({ args: [PROJECT_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'], cwd: PROJECT_ROOT, timeout: 60000 });
  electronApp.process().stdout.on('data', (d) => process.stdout.write('[main-stdout] ' + d));
  electronApp.process().stderr.on('data', (d) => process.stdout.write('[main-stderr] ' + d));

  await electronApp.evaluate(async ({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dialog.__qprNextPath] });
  });
  async function setNextDialog(filePath) {
    await electronApp.evaluate(async ({ dialog }, p) => { dialog.__qprNextPath = p; }, filePath);
  }

  let window = await electronApp.firstWindow({ timeout: 60000 });
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);

  const splashState = await window.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return el && el.style.display !== 'none'; };
    return { welcome: vis('splashWelcome'), select: vis('splashSelect'), create: vis('splashCreate') };
  }).catch(() => ({}));
  const mainWindowPromise = electronApp.waitForEvent('window', { timeout: 30000 });
  if (splashState.create) {
    await window.fill('#splashInputName', 'Initial Display Test'); await window.fill('#splashInputRole', 'QA');
    await window.click('#splashCreateStartBtn');
  } else if (splashState.select) {
    const hasUsers = await window.evaluate(() => document.querySelectorAll('.splash-user-item').length > 0);
    if (hasUsers) { await window.click('.splash-user-item'); await window.click('#splashSelectStartBtn'); }
    else {
      await window.click('#splashNewProfileBtn'); await window.waitForTimeout(300);
      await window.fill('#splashInputName', 'Initial Display Test'); await window.fill('#splashInputRole', 'QA');
      await window.click('#splashCreateStartBtn');
    }
  } else if (splashState.welcome) { await window.click('#splashContinueBtn'); }
  window = await mainWindowPromise;
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);
  await window.evaluate(() => document.getElementById('onboardingOverlay')?.classList.remove('visible'));

  async function domClick(selector) {
    return window.evaluate((sel) => { const el = document.querySelector(sel); if (!el) return false; el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return true; }, selector);
  }
  async function openQmzAt(root, ctx) { await window.evaluate(({ r, c }) => window.openQMZManager(r, c), { r: root, c: ctx }); await window.waitForTimeout(500); }
  async function closeQmz() { await window.evaluate(() => window._closeQMZManager()); await window.waitForTimeout(200); }
  async function entryRowCount() { return window.evaluate(() => document.querySelectorAll('#qprEntryList .qpr-entry-row').length); }
  async function selCount() { return window.evaluate(() => document.getElementById('qprSelCount')?.textContent || ''); }
  async function selectedSectionOption() {
    return window.evaluate(() => {
      const sel = document.getElementById('qprSectionSelect');
      return sel ? sel.options[sel.selectedIndex]?.textContent : document.getElementById('qprSectionRow')?.textContent || '';
    });
  }
  async function aqQuestions() { return window.evaluate(() => Array.from(document.querySelectorAll('.qpr-aq-question')).map(q => q.textContent)); }
  async function pdfInfoText() { return window.evaluate(() => document.getElementById('qprPdfInfo')?.textContent || ''); }

  // ═══════════ Scenario 1 — UNMATCHED workspace: first section (Gandhinagar) shown immediately ═══════════
  log('=== Scenario 1: unmatched workspace city -> first detected section shown on FIRST render ===');
  await openQmzAt(await mkTmp('ai-qmz-initial-e2e-root1-'), { component: { location: 'Hall A', city: 'SomeOtherCity', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1500); // no dropdown click, no change event dispatched — inspecting the FIRST render only

  const info1 = await pdfInfoText();
  check(info1.includes('5 valid sequence'), `S1a: the document-wide total (3 Gandhinagar + 2 Vatwa = 5) is shown, distinct from any one section's own count (got: "${info1}")`);
  check((await selectedSectionOption()).includes('Gandhinagar'), 'S1b: the selector itself shows "Gandhinagar" as current on the very first render');
  check((await entryRowCount()) === 3, `S1c: the table shows Gandhinagar\'s 3 rows immediately, with NO dropdown click or change event dispatched (got ${await entryRowCount()})`);
  const sel1 = await selCount();
  check(sel1.includes('Selected: 0 of'), `S1d: conservative defaults — an unmatched (merely first-shown) section starts with nothing pre-checked (got "${sel1}")`);
  const questions1 = await aqQuestions();
  check(questions1.some(q => q.includes('Sequence 01') && q.includes('A-1') && q.includes('A-2')), `S1e: Sr 01's Aqeeqa question is visible on this same first render (got ${JSON.stringify(questions1)})`);
  await domClick('#qprCancelBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  // ═══════════ Scenario 2 — MATCHING "Vatwa" workspace: Vatwa shown immediately, even though listed second ═══════════
  log('=== Scenario 2: matching Vatwa workspace -> Vatwa shown on first render despite being listed second ===');
  const root2 = await mkTmp('ai-qmz-initial-e2e-root2-');
  await openQmzAt(root2, { component: { location: 'Hall A', city: 'Vatwa', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1500);

  check((await selectedSectionOption()).includes('Vatwa'), 'S2a: the selector shows "Vatwa" as current on the first render');
  check((await entryRowCount()) === 2, `S2b: the table shows Vatwa\'s 2 rows immediately (got ${await entryRowCount()})`);
  check((await selCount()).includes('Selected: 2 of 2'), 'S2c: a CONFIRMED workspace match still gets full conservative pre-checked defaults, exactly as before this fix');

  // ═══════════ Scenario 3 — switching cities preserves each section's own choices ═══════════
  // Deselects only ONE row (not Clear All) — an EMPTY selection set is indistinguishable, by
  // pre-existing design that predates this fix, from "never touched" (see
  // _qprRenderSectionSelector's own "restore its defaults... the first time it's viewed"
  // comment) — a partial deselect is what genuinely exercises "preserve each section's own
  // choices" without tripping over that separate, pre-existing edge case.
  log('=== Scenario 3: switching cities and back preserves per-section state ===');
  await window.evaluate(() => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === '1');
    row.querySelector('.qpr-entry-check').click();
  });
  await window.waitForTimeout(200);
  check((await selCount()).includes('Selected: 1 of 2'), 'S3a: Vatwa Sr 1 manually deselected, Sr 2 stays checked');
  await window.evaluate(() => {
    const sel = document.getElementById('qprSectionSelect');
    const opt = Array.from(sel.options).find(o => o.textContent.includes('Gandhinagar'));
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await window.waitForTimeout(300);
  check((await entryRowCount()) === 3, 'S3b: switching to Gandhinagar shows its own 3 rows');
  await window.evaluate(() => {
    const sel = document.getElementById('qprSectionSelect');
    const opt = Array.from(sel.options).find(o => o.textContent.includes('Vatwa'));
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await window.waitForTimeout(300);
  check((await selCount()).includes('Selected: 1 of 2'), 'S3c: switching back to Vatwa restores its own partial selection, not re-defaulted to fully checked');
  await domClick('#qprDoneBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  // ═══════════ Scenario 4 — closing and reopening re-imports cleanly from a fresh document state ═══════════
  log('=== Scenario 4: reopen with the SAME matching workspace re-initializes correctly ===');
  await openQmzAt(root2, { component: { location: 'Hall A', city: 'Vatwa', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1500);
  check((await selectedSectionOption()).includes('Vatwa'), 'S4a: a fresh import again shows Vatwa on first render');
  check((await selCount()).includes('Selected: 2 of 2'), 'S4b: a fresh import re-applies full defaults — no stale state from the earlier cleared selection');
  await domClick('#qprCancelBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  await electronApp.close();
  log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('[qmz-review-initial-display-e2e] FATAL:', err);
  process.exit(1);
});

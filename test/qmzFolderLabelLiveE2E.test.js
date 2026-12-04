'use strict';
// Live end-to-end verification of the free-typing "Folder label" field in QMZ Program ->
// Review Sequences. Drives the REAL Electron app and the real review modal end to end, using
// a SYNTHETIC PDF fixture. Real-file confirmation against the actual Combined_Gandhinagar_
// Vatwa PDF was run in the same session this test was added (see _real-folder-label.js,
// never committed; real PDFs stay out of Git) — including the real gap this session's own
// testing found and fixed: scanRoot()/moveFilesToSequence()/editSequenceType()/
// removeSequence()/removeSequenceNikah() did not originally recognize a LABELED folder name
// at all (only the bare SEQ_RE shape) — see qmzService.js's own parseLabeledCode() comment.
//
// Run: node test/qmzFolderLabelLiveE2E.test.js

const { _electron: electron } = require('playwright-core');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = __dirname ? path.resolve(__dirname, '..') : process.cwd();

function log(...args) { console.log('[qmz-label-e2e]', ...args); }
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
function dataRow(y, seq, name, sharaf, code) { return [{ text: seq, x: COL.no, y }, { text: name, x: centeredNameX(name), y }, { text: sharaf, x: COL.sharaf, y }, { text: 'G', x: COL.floor, y }, { text: code, x: COL.code, y }].filter(c => c.text !== ''); }
function bannerRow(y, text) { return [{ text, x: COL.no + 60, y }]; }
function buildTable(rows) {
  const cells = [...headerRow(HEADER_Y)];
  rows.forEach((r, i) => cells.push(...r(HEADER_Y - ROW_H * (i + 1))));
  return makeSyntheticPdf(cells);
}

// Sr 02 (plain Q, for the main label flow), Sr 01 (Q printed first with no number, then the
// bare number, then A-1/A-2 markers — the real Gandhinagar reference PDF's own Sr 01 shape,
// so this correctly GROUPS into "01Q" + markers, never a separate standalone "01AQ").
function buildLabelPdf(cityBanner) {
  const rows = [
    ...(cityBanner ? [y => bannerRow(y, cityBanner)] : []),
    y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }],
    y => [{ text: '1', x: COL.no, y }],
    y => dataRow(y, '', 'Person Two', 'A-1', 'TCA-0002'),
    y => dataRow(y, '', 'Person Three', 'A-2', 'TCA-0003'),
    y => dataRow(y, '2', 'Person Four', 'Q', 'TCA-0004'),
  ];
  return buildTable(rows);
}

async function launchAndImport(pdfPath, { city = 'TestCity', root: existingRoot = null } = {}) {
  const userDataDir = await mkTmp('ai-qmz-label-userdata-');
  const root = existingRoot || await mkTmp('ai-qmz-label-root-');
  const electronApp = await electron.launch({ args: [PROJECT_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'], cwd: PROJECT_ROOT, timeout: 60000 });
  electronApp.process().stderr.on('data', (d) => process.stdout.write('[main-stderr] ' + d));

  await electronApp.evaluate(async ({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dialog.__qprNextPath] }); });
  async function setNextDialog(filePath) { await electronApp.evaluate(async ({ dialog }, p) => { dialog.__qprNextPath = p; }, filePath); }

  let window = await electronApp.firstWindow({ timeout: 60000 });
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);
  const splashState = await window.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return el && el.style.display !== 'none'; };
    return { welcome: vis('splashWelcome'), select: vis('splashSelect'), create: vis('splashCreate') };
  }).catch(() => ({}));
  const mainWindowPromise = electronApp.waitForEvent('window', { timeout: 30000 });
  if (splashState.create) {
    await window.fill('#splashInputName', 'Label Test'); await window.fill('#splashInputRole', 'QA');
    await window.click('#splashCreateStartBtn');
  } else if (splashState.select) {
    const hasUsers = await window.evaluate(() => document.querySelectorAll('.splash-user-item').length > 0);
    if (hasUsers) { await window.click('.splash-user-item'); await window.click('#splashSelectStartBtn'); }
    else {
      await window.click('#splashNewProfileBtn'); await window.waitForTimeout(300);
      await window.fill('#splashInputName', 'Label Test'); await window.fill('#splashInputRole', 'QA');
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
  await window.evaluate(({ r, c }) => window.openQMZManager(r, c), { r: root, c: { component: { location: 'Hall A', city, country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null } });
  await window.waitForTimeout(500);
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1500);
  await window.evaluate(() => { const cb = document.getElementById('qprEnrouteCheckbox'); if (cb && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); } });

  return { electronApp, window, domClick, root };
}

function labelFieldFor(sv) { return `#qprEntryList .qpr-entry-row:has(.qpr-seq-field[value="${sv}"]) .qpr-folder-label-field`; }
function rowCode(window, sv) {
  return window.evaluate((v) => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === v);
    return row ? row.querySelector('.qpr-folder-name-code')?.textContent : null;
  }, sv);
}
async function ackMismatchIfShown(window) {
  const shown = await window.evaluate(() => !document.getElementById('qprPreviewMismatchAck')?.classList.contains('hidden'));
  if (shown) {
    await window.evaluate(() => { const cb = document.getElementById('qprMismatchAckCheckbox'); cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); });
    await window.waitForTimeout(200);
  }
}
async function numberedFolders(root) {
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory() && e.name !== '_Unsequenced' && e.name !== 'Enroute').map(e => e.name).sort();
}

(async () => {
  const pdfPath = path.join(await mkTmp('ai-qmz-label-pdf-'), 'synthetic.pdf');
  await fsp.writeFile(pdfPath, buildLabelPdf('TestCity'));

  log('=== Typing a label into 02Q, live preview, caret/focus preserved, create exact name ===');
  let { electronApp, window, domClick, root } = await launchAndImport(pdfPath, { city: 'TestCity' });
  const labeledRoot = root; // reused later for the re-import-conflict scenario

  const field02 = labelFieldFor('2');
  await window.click(field02);
  await window.type(field02, 'Maghrib Isha Namaz', { delay: 15 });
  await window.waitForTimeout(150);
  check((await rowCode(window, '2')) === '02Q-Maghrib Isha Namaz', `B1: live code shows "02Q-Maghrib Isha Namaz" (got: "${await rowCode(window, '2')}")`);
  check(await window.evaluate((sel) => document.activeElement === document.querySelector(sel), field02), 'B2: the label field keeps focus after typing (no re-render stole it)');
  check((await window.evaluate((sel) => document.querySelector(sel).selectionStart, field02)) === 'Maghrib Isha Namaz'.length, 'B3: caret sits at the end of the typed text');

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(300);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(400);
  const previewText = await window.evaluate(() => document.getElementById('qprPreviewToCreate')?.textContent || '');
  check(previewText.includes('02Q-Maghrib Isha Namaz'), `B4: preview shows the exact labeled name (got: "${previewText}")`);
  await ackMismatchIfShown(window);
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(1200);
  let folders = await numberedFolders(root);
  check(folders.includes('02Q-Maghrib Isha Namaz'), `B5: "02Q-Maghrib Isha Namaz" created exactly (got ${JSON.stringify(folders)})`);
  check(!folders.includes('02Q'), 'B6: no separate unlabeled "02Q" also created');

  log('=== Reopen workspace: labeled folder recognized (scanRoot/parseLabeledCode) ===');
  await domClick('#qprDoneBtn');
  await window.waitForTimeout(400);
  await window.evaluate(async () => { if (typeof _qmzRefresh === 'function') await _qmzRefresh(); });
  await window.waitForTimeout(400);
  const knownAfterReopen = await window.evaluate(() => (_qmzData?.sequences || []).map(s => s.code));
  check(knownAfterReopen.includes('02Q-Maghrib Isha Namaz'), `B7: reopened workspace recognizes the labeled folder (got ${JSON.stringify(knownAfterReopen)})`);
  await electronApp.close();

  // === Compound Sharaf code: 01Q-AQ + label ===
  log('=== Compound Sharaf code (01Q + confirmed Aqeeqa) plus a label ===');
  ({ electronApp, window, domClick, root } = await launchAndImport(pdfPath, { city: 'TestCity' }));
  await window.evaluate(() => {
    const g = document.querySelector('.qpr-aq-group');
    const btn = g && g.querySelector('.qpr-aq-confirm-btn');
    if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await window.waitForTimeout(300);
  const field01 = labelFieldFor('1');
  await window.click(field01);
  await window.type(field01, 'Family Visit', { delay: 15 });
  await window.waitForTimeout(150);
  check((await rowCode(window, '1')) === '01Q-AQ-Family Visit', `C1: compound code + label shows "01Q-AQ-Family Visit" (got: "${await rowCode(window, '1')}")`);
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(300);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(400);
  await ackMismatchIfShown(window);
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(1200);
  folders = await numberedFolders(root);
  check(folders.includes('01Q-AQ-Family Visit'), `C2: "01Q-AQ-Family Visit" created exactly (got ${JSON.stringify(folders)})`);

  // === Clearing a label reverts to the plain code ===
  log('=== Clearing a label reverts the live preview to the plain code ===');
  await domClick('#qprDoneBtn');
  await window.waitForTimeout(300);
  await electronApp.close();
  ({ electronApp, window, domClick, root } = await launchAndImport(pdfPath, { city: 'TestCity' }));
  const field02b = labelFieldFor('2');
  await window.click(field02b);
  await window.type(field02b, 'Draft Label', { delay: 10 });
  await window.waitForTimeout(100);
  await window.evaluate((sel) => { const el = document.querySelector(sel); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }, field02b);
  await window.waitForTimeout(100);
  check((await rowCode(window, '2')) === '02Q', `D1: clearing the label reverts the live code to plain "02Q" (got: "${await rowCode(window, '2')}")`);

  // === Invalid label (path separator) shows inline error, row unselectable ===
  log('=== Invalid label (path separator) ===');
  await window.fill(field02b, 'Bad/Label');
  await window.dispatchEvent(field02b, 'input');
  await window.waitForTimeout(150);
  const invalidClass = await window.evaluate((sel) => document.querySelector(sel).classList.contains('invalid'), field02b);
  check(invalidClass, 'E1: the label field itself gets the "invalid" styling for a path separator');
  await window.evaluate((sel) => { const el = document.querySelector(sel); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }, field02b);
  await electronApp.close();

  // === Re-import with a different label surfaces a conflict ===
  // Reuses `labeledRoot` from the very first scenario above, which already has
  // "02Q-Maghrib Isha Namaz" on disk — the whole point of this check.
  log('=== Re-import with a different label surfaces the existing-folder conflict ===');
  ({ electronApp, window, domClick } = await launchAndImport(pdfPath, { city: 'TestCity', root: labeledRoot }));
  const f02c = labelFieldFor('2');
  await window.click(f02c);
  await window.type(f02c, 'Evening Session', { delay: 10 });
  await window.waitForTimeout(150);
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  const blockedText = await window.evaluate(() => document.getElementById('qprPreviewBlocked')?.textContent || '');
  log('blocked text:', blockedText.slice(0, 200));
  check(blockedText.includes('Maghrib Isha Namaz'), `F1: re-import with a different label surfaces the existing "02Q-Maghrib Isha Namaz" conflict (got: "${blockedText.slice(0, 200)}")`);
  await electronApp.close();

  log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('[qmz-label-e2e] FATAL:', err);
  process.exit(1);
});

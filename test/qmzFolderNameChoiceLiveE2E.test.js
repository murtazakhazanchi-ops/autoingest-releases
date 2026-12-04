'use strict';
// Live end-to-end verification of the "standing rule" — a sequence gets an automatic folder
// name only when its visit has an explicit primary Sharaf of Q, M, or Z. Every other visit
// (MZ, O, explicit AQ, or Nikah-only) must show the operator an explicit folder-name choice
// and never auto-apply one, even when only a single option makes sense. Drives the REAL
// Electron app and the real review modal end to end, using a SYNTHETIC PDF fixture built to
// match the real Tuesday-evening-Kandivali reference PDF's own Sr 01 acceptance shape (two
// Nikah rows BEFORE the bare Sr number, a third Nikah AFTER, then a numbered MZ marker, no
// Q/M/Z anywhere in the visit) — verified directly against the real PDF in the same session
// this test was added (see _real-tue-eve-namechoice.js, never committed; real PDFs stay out
// of Git).
//
// Run: node test/qmzFolderNameChoiceLiveE2E.test.js

const { _electron: electron } = require('playwright-core');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = __dirname ? path.resolve(__dirname, '..') : process.cwd();

function log(...args) { console.log('[qmz-namechoice-e2e]', ...args); }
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
function buildTable(rows) {
  const cells = [...headerRow(HEADER_Y)];
  rows.forEach((r, i) => cells.push(...r(HEADER_Y - ROW_H * (i + 1))));
  return makeSyntheticPdf(cells);
}

// The real Tue-Eve-Kandivali Sr 01 acceptance shape: N-1/N-2 print BEFORE the bare Sr number,
// N-3 and MZ-1 print after — no Q/M/Z anywhere in the visit. Sr 06 (Q + N-1) is included to
// prove the standing rule never touches a visit that already has a real primary.
function buildNameChoicePdf() {
  const rows = [
    y => [{ text: 'Escort A', x: centeredNameX('Escort A'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'KAN-0094', x: COL.code, y }],
    y => [{ text: 'Escort B', x: centeredNameX('Escort B'), y }, { text: 'N-2', x: COL.sharaf, y }, { text: 'KAN-0095', x: COL.code, y }],
    y => [{ text: '1', x: COL.no, y }, { text: 'Car', x: COL.floor, y }],
    y => [{ text: 'Escort C', x: centeredNameX('Escort C'), y }, { text: 'N-3', x: COL.sharaf, y }, { text: 'KAN-0123', x: COL.code, y }],
    y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'MZ-1', x: COL.sharaf, y }, { text: 'KAN-0151', x: COL.code, y }],
    y => dataRow(y, '2', 'Person Two', 'Q', 'KAN-0111'),
    y => [{ text: 'Person Six', x: centeredNameX('Person Six'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'KAN-0136', x: COL.code, y }],
    y => [{ text: '6', x: COL.no, y }],
    y => [{ text: 'Escort D', x: centeredNameX('Escort D'), y }, { text: 'N-1', x: COL.sharaf, y }, { text: 'KAN-0137', x: COL.code, y }],
  ];
  return buildTable(rows);
}

async function launchAndImport(pdfPath) {
  const userDataDir = await mkTmp('ai-qmz-namechoice-userdata-');
  const root = await mkTmp('ai-qmz-namechoice-root-');
  const electronApp = await electron.launch({ args: [PROJECT_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'], cwd: PROJECT_ROOT, timeout: 60000 });
  electronApp.process().stderr.on('data', (d) => process.stdout.write('[main-stderr] ' + d));

  await electronApp.evaluate(async ({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dialog.__qprNextPath] }); });
  async function setNextDialog(filePath) { await electronApp.evaluate(async ({ dialog }, p) => { dialog.__qprNextPath = p; }, filePath); }

  let window = await electronApp.firstWindow({ timeout: 60000 });
  window.on('pageerror', (err) => console.error('[page-error]', err));
  window.on('console', (msg) => { if (msg.type() === 'error') console.error('[page-console-error]', msg.text()); });
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);
  const splashState = await window.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return el && el.style.display !== 'none'; };
    return { welcome: vis('splashWelcome'), select: vis('splashSelect'), create: vis('splashCreate') };
  }).catch(() => ({}));
  const mainWindowPromise = electronApp.waitForEvent('window', { timeout: 30000 });
  if (splashState.create) {
    await window.fill('#splashInputName', 'NameChoice Test'); await window.fill('#splashInputRole', 'QA');
    await window.click('#splashCreateStartBtn');
  } else if (splashState.select) {
    const hasUsers = await window.evaluate(() => document.querySelectorAll('.splash-user-item').length > 0);
    if (hasUsers) { await window.click('.splash-user-item'); await window.click('#splashSelectStartBtn'); }
    else {
      await window.click('#splashNewProfileBtn'); await window.waitForTimeout(300);
      await window.fill('#splashInputName', 'NameChoice Test'); await window.fill('#splashInputRole', 'QA');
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
  await window.evaluate(({ r, c }) => window.openQMZManager(r, c), { r: root, c: { component: { location: 'Hall A', city: 'Kandivali', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null } });
  await window.waitForTimeout(500);
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1500);
  await window.evaluate(() => { const cb = document.getElementById('qprEnrouteCheckbox'); if (cb && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); } });

  return { electronApp, window, domClick, root };
}

function rowState(window, sv) {
  return window.evaluate((v) => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === v);
    if (!row) return null;
    return { folderText: row.querySelector('.qpr-folder-name')?.textContent, checked: row.querySelector('.qpr-entry-check')?.checked, disabled: row.querySelector('.qpr-entry-check')?.disabled };
  }, sv);
}
function nameChoiceGroup(window, srText) {
  return window.evaluate((sr) => {
    const groups = Array.from(document.querySelectorAll('.qpr-aq-group'));
    for (const g of groups) {
      const q = g.querySelector('.qpr-aq-question');
      if (q && q.textContent.includes(sr)) {
        return {
          key: g.dataset.key,
          question: q.textContent,
          groupRole: g.querySelector('.qpr-choice-group')?.getAttribute('role'),
          buttons: Array.from(g.querySelectorAll('.qpr-choice-option')).map(b => ({
            text: b.textContent.replace(/\s+/g, ' ').trim(),
            choice: b.dataset.choice,
            role: b.getAttribute('role'),
            checked: b.getAttribute('aria-checked'),
          })),
        };
      }
    }
    return null;
  }, srText);
}
function clickNameChoice(window, key, choice) {
  return window.evaluate(({ k, c }) => {
    const g = document.querySelector(`.qpr-aq-group[data-key="${k}"]`);
    const btn = g && Array.from(g.querySelectorAll('.qpr-choice-option')).find(b => b.dataset.choice === c);
    if (!btn) return false;
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  }, { k: key, c: choice });
}
function typeSelectInfo(window, sv) {
  return window.evaluate((v) => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === v);
    const sel = row && row.querySelector('.qpr-type-field');
    if (!sel) return null;
    return {
      value: sel.value,
      selectedOptionText: sel.options[sel.selectedIndex]?.textContent,
      allOptions: Array.from(sel.options).map(o => ({ value: o.value, selected: o.selected, disabled: o.disabled })),
    };
  }, sv);
}
function setTypeSelect(window, sv, value) {
  return window.evaluate(({ v, val }) => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === v);
    const sel = row && row.querySelector('.qpr-type-field');
    if (!sel) return false;
    sel.value = val;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, { v: sv, val: value });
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
  const pdfPath = path.join(await mkTmp('ai-qmz-namechoice-pdf-'), 'synthetic.pdf');
  await fsp.writeFile(pdfPath, buildNameChoicePdf());

  // ═══════════ Scenario 1 — question/buttons render on first open; Sr 06 unaffected ═══════════
  log('=== Scenario 1: question + 3 buttons on first open; Sr 06 (Q + Nikah) unaffected ===');
  let { electronApp, window, domClick, root } = await launchAndImport(pdfPath);

  const group = await nameChoiceGroup(window, 'sequence 01');
  check(!!group, 'S1a: Sr 01 shows a folder-name-choice question');
  check(group && group.question === 'Which folder name should be used for sequence 01?', `S1b: exact question text (got: "${group?.question}")`);
  check(group && group.groupRole === 'radiogroup', `S1b2: the choice group has role="radiogroup" (got: "${group?.groupRole}")`);
  const buttonTexts = group ? group.buttons.map(b => b.text) : [];
  check(JSON.stringify(buttonTexts) === JSON.stringify(['01MZ — Majmui Ziyafat', '01N — Nikah', '01MZ-N — Majmui Ziyafat and Nikah']), `S1c: exact three button labels (got ${JSON.stringify(buttonTexts)})`);
  check(group && group.buttons.every(b => b.role === 'radio' && b.checked === 'false'), `S1c2: every option is role="radio" and aria-checked="false" before any choice (got ${JSON.stringify(group?.buttons.map(b => ({ role: b.role, checked: b.checked })))})`);

  const row01Before = await rowState(window, '1');
  check(row01Before && row01Before.disabled === true, 'S1d: Sr 01 checkbox disabled before any choice is made');
  const row06 = await rowState(window, '6');
  check(row06.folderText.includes('06Q') && row06.folderText.includes('Nikah 1') && !row06.folderText.includes('MZ'), `S1e: Sr 06 stays "06Q" with a "Nikah 1" chip, never gated by the standing rule (got: "${row06?.folderText}")`);

  // Root cause reproduction (before the fix, below): the Sharaf dropdown on row 01 had no
  // option matching "" and no option at all for the eventual choice, so the native <select>
  // silently fell back to its own first real option. Confirmed here, BEFORE any choice: an
  // explicit placeholder is selected, never a real type.
  const typeBefore = await typeSelectInfo(window, '1');
  check(typeBefore && typeBefore.value === '', `S1h: row 01's Sharaf dropdown value is the empty placeholder before any choice (got: "${typeBefore?.value}")`);
  check(typeBefore && JSON.stringify(typeBefore.allOptions.map(o => o.value)) === JSON.stringify(['', 'MZ', 'N', 'MZ-N']), `S1i: row 01's Sharaf dropdown offers exactly its own applicable options, in order (got ${JSON.stringify(typeBefore?.allOptions)})`);

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(300);
  const row01AfterSelectAll = await rowState(window, '1');
  check(row01AfterSelectAll.checked === false, 'S1f: Select All leaves Sr 01 pending — never guesses an answer');
  const row06AfterSelectAll = await rowState(window, '6');
  check(row06AfterSelectAll.checked === true, 'S1g: Select All still includes Sr 06 (unaffected by Sr 01 being pending)');

  // ═══════════ Scenario 2 — choosing "01MZ-N" auto-selects immediately, all 4 chips shown,
  // AND the Sharaf dropdown now correctly shows/checks "MZ-N" (the root-cause fix) ═══════════
  log('=== Scenario 2: choosing 01MZ-N ===');
  await clickNameChoice(window, group.key, 'MZ-N');
  await window.waitForTimeout(300);
  const row01After = await rowState(window, '1');
  check(row01After.checked === true, 'S2a: choosing "01MZ-N" auto-selects the row immediately — no second click, no Select All');
  check(row01After.folderText.includes('01MZ-N'), `S2b: folder name shows "01MZ-N" (got: "${row01After?.folderText}")`);
  for (const chip of ['Nikah 1', 'Nikah 2', 'Nikah 3', 'Majmui Ziyafat']) {
    check(row01After.folderText.includes(chip), `S2c: chip "${chip}" present (got: "${row01After?.folderText}")`);
  }
  const groupAfterChoice = await nameChoiceGroup(window, 'sequence 01');
  const checkedStates = groupAfterChoice ? groupAfterChoice.buttons.map(b => [b.choice, b.checked]) : [];
  check(JSON.stringify(checkedStates) === JSON.stringify([['MZ', 'false'], ['N', 'false'], ['MZ-N', 'true']]), `S2f: only the "MZ-N" option carries aria-checked="true" (got ${JSON.stringify(checkedStates)})`);

  const typeAfter = await typeSelectInfo(window, '1');
  check(typeAfter && typeAfter.value === 'MZ-N', `S2g: root-cause fix — row 01's Sharaf dropdown value is "MZ-N", never falls back to "Q" (got: "${typeAfter?.value}")`);
  check(typeAfter && typeAfter.allOptions.find(o => o.value === 'MZ-N')?.selected === true, `S2h: opening the dropdown shows "MZ-N" actually checked (got ${JSON.stringify(typeAfter?.allOptions)})`);

  // ═══════════ Scenario 2b — changing the row's OWN dropdown to "N" immediately re-syncs the
  // question/radio group AND the folder preview (bidirectional sync), and a manual label
  // survives the change intact with its own code swapped in. ═══════════
  log('=== Scenario 2b: changing the Sharaf dropdown to N re-syncs the question + label survives ===');
  const labelField = `#qprEntryList .qpr-entry-row:has(.qpr-seq-field[value="1"]) .qpr-folder-label-field`;
  await window.click(labelField);
  await window.type(labelField, 'Evening Bethak', { delay: 10 });
  await window.waitForTimeout(150);
  const row01WithLabel = await rowState(window, '1');
  check(row01WithLabel.folderText.includes('01MZ-N-Evening Bethak'), `S2i: label applied on top of "01MZ-N" (got: "${row01WithLabel?.folderText}")`);

  await setTypeSelect(window, '1', 'N');
  await window.waitForTimeout(300);
  const groupAfterDropdownChange = await nameChoiceGroup(window, 'sequence 01');
  const checkedAfterDropdown = groupAfterDropdownChange ? groupAfterDropdownChange.buttons.map(b => [b.choice, b.checked]) : [];
  check(JSON.stringify(checkedAfterDropdown) === JSON.stringify([['MZ', 'false'], ['N', 'true'], ['MZ-N', 'false']]), `S2j: changing the dropdown to N immediately re-selects "01N" in the question's own radio group (got ${JSON.stringify(checkedAfterDropdown)})`);
  const row01AfterDropdownChange = await rowState(window, '1');
  check(row01AfterDropdownChange.folderText.includes('01N-Evening Bethak') && !row01AfterDropdownChange.folderText.includes('MZ'), `S2k: folder preview updates to "01N-Evening Bethak" — the label survives the choice change (got: "${row01AfterDropdownChange?.folderText}")`);
  check(row01AfterDropdownChange.checked === true, 'S2l: still auto-selected after switching via the dropdown');

  await domClick('#qprCreateBtn');
  await window.waitForTimeout(400);
  await ackMismatchIfShown(window); // synthetic rows use "KAN-" codes (matching the real PDF's own acceptance shape), which the parser's own code-prefix fallback reads as a city distinct from the test workspace's "Kandivali" — never itself a defect under test here
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(1200);
  const folders1 = await numberedFolders(root);
  check(folders1.includes('01N-Evening Bethak'), `S2m: the exact final name "01N-Evening Bethak" is what was actually created (got ${JSON.stringify(folders1)})`);
  check(!folders1.some(f => f.startsWith('01') && f !== '01N-Evening Bethak'), `S2n: exactly ONE folder exists for Sr 01 — no leftover "01MZ-N..." from before the dropdown change (got ${JSON.stringify(folders1.filter(f => f.startsWith('01')))})`);
  check(folders1.includes('06Q'), 'S2o: "06Q" also created on disk, unaffected');
  await electronApp.close();

  // ═══════════ Scenario 3 — a single-option MZ-only visit still requires explicit confirmation ═══════════
  log('=== Scenario 3: single-option MZ-only visit (no Nikah) still requires an explicit click ===');
  const singlePdfPath = path.join(await mkTmp('ai-qmz-namechoice-pdf2-'), 'synthetic2.pdf');
  await fsp.writeFile(singlePdfPath, buildTable([y => dataRow(y, '7', 'Person', 'MZ-1', 'X-0001')]));
  ({ electronApp, window, domClick, root } = await launchAndImport(singlePdfPath));
  const group3 = await nameChoiceGroup(window, 'sequence 07');
  check(group3 && group3.buttons.length === 1 && group3.buttons[0].text === '07MZ — Majmui Ziyafat', `S3a: exactly one button, "07MZ — Majmui Ziyafat" (got ${JSON.stringify(group3?.buttons)})`);
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(300);
  const row07BeforeChoice = await rowState(window, '7');
  check(row07BeforeChoice.checked === false, 'S3b: Select All never guesses the single option — still pending');
  await clickNameChoice(window, group3.key, 'MZ');
  await window.waitForTimeout(300);
  const row07AfterChoice = await rowState(window, '7');
  check(row07AfterChoice.checked === true && row07AfterChoice.folderText.includes('07MZ'), `S3c: explicit click selects "07MZ" immediately (got: "${row07AfterChoice?.folderText}", checked=${row07AfterChoice?.checked})`);
  await electronApp.close();

  log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('[qmz-namechoice-e2e] FATAL:', err);
  process.exit(1);
});

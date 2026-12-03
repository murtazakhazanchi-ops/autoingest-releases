'use strict';
// Live end-to-end verification of "QMZ A/A1/A2 Operator Confirmation" — drives the REAL
// Electron app, the real QMZ Sequence Manager, and the real PDF review modal end to end.
// Uses only a SYNTHETIC PDF fixture (same hand-rolled writer as
// test/qmzPdfReviewLiveE2E.test.js) — no real reference PDF or personal data is read here.
// Real-file verification against the actual Gandhinagar reference PDF ("Combined_Gandhinagar_
// Vatwa_...pdf", which prints the marker as "A-1"/"A-2") was done separately, ad hoc and
// uncommitted, during development — see the fix's own implementation report.
//
// Covers:
//   A. Pending state — a row needing confirmation starts unselected, disabled, excluded from
//      the default selection and from Select All; its confirmation question names every
//      affected Sr number sharing that exact marker.
//   B. Confirming — "Yes" makes the affected rows individually selectable (never
//      auto-selected) and included in a SUBSEQUENT Select All; writes nothing to disk.
//   C. Declining — "No" keeps the affected rows permanently excluded from selection/Select
//      All/creation for this review, without blocking the rest of the section.
//   D. Creation — only a confirmed-AND-selected AQ entry is ever created; a declined or still-
//      pending one is not, even if somehow present in the selection set.
//   E. Fresh review — closing and re-importing resets every confirmation decision.
//   F. Sr 07 / "A-2" (the exact hyphenated spelling the real Gandhinagar PDF prints), driven
//      through two FRESH temporary workspaces with Create Enroute Folder off — pending then
//      declined in the first, confirmed then created in the second, with an explicit guard
//      that the resulting folder number comes from Sr 07 and never from the digit embedded in
//      the marker text itself ("02AQ" must never appear).
//
// Run: node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --no-sandbox \
//        --user-data-dir=<isolated tmp dir> test/qmzAqConfirmationLiveE2E.test.js
// (or simply: node test/qmzAqConfirmationLiveE2E.test.js, which spawns Electron itself via playwright)

const { _electron: electron } = require('playwright-core');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = __dirname ? path.resolve(__dirname, '..') : process.cwd();

function log(...args) { console.log('[qmz-aq-confirm-e2e]', ...args); }
let failures = 0;
function check(cond, msg) {
  if (cond) { log('PASS —', msg); }
  else { failures++; log('FAIL —', msg); }
}

async function mkTmp(prefix) { return fsp.mkdtemp(path.join(os.tmpdir(), prefix)); }

// ── Minimal synthetic PDF writer (identical approach to test/qmzPdfReviewLiveE2E.test.js) ──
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
function buildSingleCityPdf(cityLabel, rows) {
  const cells = [...headerRow(HEADER_Y)];
  const allRows = [y => bannerRow(y, cityLabel), ...rows];
  allRows.forEach((r, i) => cells.push(...r(HEADER_Y - ROW_H * (i + 1))));
  return makeSyntheticPdf(cells);
}

(async () => {
  const userDataDir = await mkTmp('ai-qmz-aq-e2e-userdata-');
  const qmzRoot = await mkTmp('ai-qmz-aq-e2e-root-');
  const fixturesDir = await mkTmp('ai-qmz-aq-e2e-fixtures-');
  log('userDataDir =', userDataDir);
  log('qmzRoot =', qmzRoot);

  // 01Q: ordinary entry, needs no confirmation.
  // 02/03: BOTH print "A1" — one confirmation group covers both Sr numbers.
  // 04: prints "A2" — its own, independent confirmation group.
  // 05: an explicit "AQ" already printed in the PDF — must behave exactly as before, no
  //     confirmation of any kind.
  const pdfPath = path.join(fixturesDir, 'testcity.pdf');
  await fsp.writeFile(pdfPath, buildSingleCityPdf('TestCity', [
    y => dataRow(y, '1', 'Person One', 'Q', 'TCA-0001'),
    y => dataRow(y, '2', 'Person Two', 'A1', 'TCA-0002'),
    y => dataRow(y, '3', 'Person Three', 'A1', 'TCA-0003'),
    y => dataRow(y, '4', 'Person Four', 'A2', 'TCA-0004'),
    y => dataRow(y, '5', 'Person Five', 'AQ', 'TCA-0005'),
  ]));

  const electronApp = await electron.launch({
    args: [PROJECT_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
    cwd: PROJECT_ROOT,
    timeout: 60000,
  });
  electronApp.process().stdout.on('data', (d) => process.stdout.write('[main-stdout] ' + d));
  electronApp.process().stderr.on('data', (d) => process.stdout.write('[main-stderr] ' + d));

  let nextDialogPath = null;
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
    await window.fill('#splashInputName', 'QMZ AQ Confirmation Test Operator');
    await window.fill('#splashInputRole', 'QA');
    await window.click('#splashCreateStartBtn');
  } else if (splashState.select) {
    const hasUsers = await window.evaluate(() => document.querySelectorAll('.splash-user-item').length > 0);
    if (hasUsers) {
      await window.click('.splash-user-item');
      await window.click('#splashSelectStartBtn');
    } else {
      await window.click('#splashNewProfileBtn');
      await window.waitForTimeout(300);
      await window.fill('#splashInputName', 'QMZ AQ Confirmation Test Operator');
      await window.fill('#splashInputRole', 'QA');
      await window.click('#splashCreateStartBtn');
    }
  } else if (splashState.welcome) {
    await window.click('#splashContinueBtn');
  }
  window = await mainWindowPromise;
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);
  await window.evaluate(() => document.getElementById('onboardingOverlay')?.classList.remove('visible'));

  async function domClick(selector) {
    return window.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    }, selector);
  }
  async function openQmz(eventContext) {
    await window.evaluate(({ root, ctx }) => window.openQMZManager(root, ctx), { root: qmzRoot, ctx: eventContext });
    await window.waitForTimeout(500);
  }
  async function rowState(key) {
    return window.evaluate((k) => {
      const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-folder-name')?.textContent.includes(k) || r.querySelector('.qpr-seq-field')?.value === k);
      if (!row) return null;
      return {
        checked: row.querySelector('.qpr-entry-check')?.checked,
        disabled: row.querySelector('.qpr-entry-check')?.disabled,
        pill: row.querySelector('.qpr-status-pill')?.textContent,
      };
    }, key);
  }
  async function selCount() { return window.evaluate(() => document.getElementById('qprSelCount')?.textContent || ''); }
  async function aqGroups() {
    return window.evaluate(() => Array.from(document.querySelectorAll('.qpr-aq-group')).map(g => ({
      marker: g.dataset.marker,
      question: g.querySelector('.qpr-aq-question')?.textContent || '',
      status: g.querySelector('.qpr-aq-status')?.textContent || '',
    })));
  }
  async function clickAqDecision(marker, decision) {
    return window.evaluate(({ m, d }) => {
      const btn = document.querySelector(`.qpr-aq-group[data-marker="${m}"] button[data-decision="${d}"]`);
      if (!btn) return false;
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    }, { m: marker, d: decision });
  }

  await openQmz({ component: { location: 'Hall A', city: 'TestCity', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });

  // ═══════════════ GROUP A — pending state ═══════════════
  log('=== GROUP A: pending state ===');
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  check(await window.evaluate(() => document.querySelectorAll('#qprEntryList .qpr-entry-row').length) === 5, 'A1: all 5 rows appear in the review list');

  const groups = await aqGroups();
  check(groups.length === 2, `A2: exactly two distinct confirmation groups shown (got ${groups.length})`);
  const groupA1 = groups.find(g => g.marker === 'A1');
  const groupA2 = groups.find(g => g.marker === 'A2');
  check(!!groupA1 && /02,\s*03/.test(groupA1.question) && /Sequences/.test(groupA1.question), `A3: the "A1" group names BOTH affected Sr numbers (got: "${groupA1?.question}")`);
  check(!!groupA2 && /04/.test(groupA2.question) && /Sequence /.test(groupA2.question), `A4: the "A2" group names its single affected Sr number (got: "${groupA2?.question}")`);
  check(groupA1.status.includes('Awaiting') && groupA2.status.includes('Awaiting'), 'A5: both groups start in the pending/awaiting state');

  const row02 = await rowState('02');
  check(row02.disabled === true && row02.checked === false, 'A6: a pending row\'s checkbox is disabled and unchecked');
  check(row02.pill === 'Needs Confirmation', 'A7: a pending row shows the "Needs Confirmation" status pill');

  const selAfterOpen = await selCount();
  // 01Q and 05AQ(explicit) are eligible by default; 02/03/04 are gated — 2 of 2 eligible.
  check(selAfterOpen.includes('Selected: 2 of 2'), `A8: default selection excludes every pending row (got "${selAfterOpen}")`);

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  check((await selCount()).includes('Selected: 2 of 2'), 'A9: Select All still excludes pending rows — only the already-eligible ones are selected');
  const row04AfterSelectAll = await rowState('04');
  check(row04AfterSelectAll.checked === false, 'A10: Select All never checks a pending row\'s checkbox');

  // ═══════════════ GROUP B — confirming ═══════════════
  log('=== GROUP B: confirming ===');
  const foldersBeforeConfirm = await fsp.readdir(qmzRoot).catch(() => []);
  await clickAqDecision('A1', 'confirmed');
  await window.waitForTimeout(300);
  const foldersAfterConfirm = await fsp.readdir(qmzRoot).catch(() => []);
  check(JSON.stringify(foldersBeforeConfirm) === JSON.stringify(foldersAfterConfirm), 'B1: confirming writes nothing to disk by itself');

  const groupA1After = (await aqGroups()).find(g => g.marker === 'A1');
  check(groupA1After.status.includes('Confirmed'), 'B2: the "A1" group now shows Confirmed');
  const row02AfterConfirm = await rowState('02');
  const row03AfterConfirm = await rowState('03');
  check(row02AfterConfirm.disabled === false && row02AfterConfirm.checked === false, 'B3: a just-confirmed row is now selectable, but NOT auto-selected');
  check(row03AfterConfirm.disabled === false && row03AfterConfirm.checked === false, 'B4: the OTHER row sharing the same marker is also now individually selectable');
  check(row02AfterConfirm.pill === 'Valid', 'B5: a confirmed row shows the normal "Valid" status pill');

  const row04StillPending = await rowState('04');
  check(row04StillPending.disabled === true, 'B6: confirming the "A1" group never affects the independent "A2" group');

  // Individually select one of the two newly-eligible rows.
  await window.evaluate(() => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === '2');
    row.querySelector('.qpr-entry-check').click();
  });
  await window.waitForTimeout(200);
  // Eligible is now 4 (01Q/05AQ defaults + the two just-confirmed 02AQ/03AQ); selected is 3
  // (01Q/05AQ defaults + the one just individually checked) — 03 stays unchecked on purpose.
  check((await selCount()).includes('Selected: 3 of 4'), 'B7: individually checking a confirmed row updates the selection count, without auto-selecting its sibling');

  // ═══════════════ GROUP C — declining ═══════════════
  log('=== GROUP C: declining ===');
  await clickAqDecision('A2', 'declined');
  await window.waitForTimeout(300);
  const groupA2After = (await aqGroups()).find(g => g.marker === 'A2');
  check(groupA2After.status.includes('Declined'), 'C1: the "A2" group now shows Declined');
  const row04AfterDecline = await rowState('04');
  check(row04AfterDecline.disabled === true && row04AfterDecline.checked === false, 'C2: a declined row\'s checkbox stays disabled/unchecked');
  check(row04AfterDecline.pill === 'Declined', 'C3: a declined row shows the "Declined" status pill');

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  const selAfterSecondSelectAll = await selCount();
  check(selAfterSecondSelectAll.includes('Selected: 4 of 4'), `C4: a SUBSEQUENT Select All now includes the confirmed "A1" rows but still excludes the declined "A2" row (got "${selAfterSecondSelectAll}")`);
  const row04AfterSecondSelectAll = await rowState('04');
  check(row04AfterSecondSelectAll.checked === false, 'C5: Select All never checks a declined row');

  // ═══════════════ GROUP D — creation ═══════════════
  log('=== GROUP D: creation ===');
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  const toCreateList = await window.evaluate(() => Array.from(document.querySelectorAll('#qprPreviewToCreate li')).map(li => li.textContent));
  check(toCreateList.includes('02AQ') && toCreateList.includes('03AQ'), `D1: the preview's "To Create" list includes both confirmed AQ rows (got ${JSON.stringify(toCreateList)})`);
  check(!toCreateList.includes('04AQ'), 'D2: the declined row never appears in the creation preview');
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  const createdFolders = await fsp.readdir(qmzRoot).catch(() => []);
  check(createdFolders.includes('02AQ') && createdFolders.includes('03AQ'), `D3: both confirmed AQ folders were actually created on disk (got ${JSON.stringify(createdFolders)})`);
  check(!createdFolders.includes('04AQ'), 'D4: the declined marker\'s folder was never created');
  check(createdFolders.includes('01Q') && createdFolders.includes('05AQ'), 'D5: the two entries that never needed confirmation (default-selected from the start) were created normally, unaffected by this feature');

  await domClick('#qprDoneBtn');
  await window.waitForTimeout(300);

  // ═══════════════ GROUP E — a fresh review resets every decision ═══════════════
  log('=== GROUP E: fresh review resets confirmation ===');
  await setNextDialog(pdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  const groupsOnReopen = await aqGroups();
  check(groupsOnReopen.every(g => g.status.includes('Awaiting')), 'E1: re-importing the SAME PDF resets every A/A1/A2 confirmation decision to pending');
  const row02OnReopen = await rowState('02');
  check(row02OnReopen.disabled === true, 'E2: a previously-confirmed row is gated again after a fresh import');

  // ═══════════════ GROUP F — Sr 07 / "A-2" (exact hyphenated Gandhinagar spelling), two
  // FRESH temporary workspaces, Enroute off. The real Gandhinagar reference PDF has no
  // identifiable Sr for its own "A-2" row (see the fix's own implementation report), so this
  // uses a minimal synthetic PDF instead: 06Q (control) + 07/"A-2". Explicitly guards against
  // the folder number ever coming from a digit embedded in the MARKER text itself (e.g. the
  // "2" in "A-2") rather than from the real Sr column — "02AQ" must never appear. ═══════════
  log('=== GROUP F: Sr 07 / "A-2" exact-spelling, two fresh workspaces, Enroute off ===');
  const aq07PdfPath = path.join(fixturesDir, 'testcity-sr07.pdf');
  await fsp.writeFile(aq07PdfPath, buildSingleCityPdf('TestCityAQ07', [
    y => dataRow(y, '6', 'Person Six', 'Q', 'TCD-0006'),
    y => dataRow(y, '7', 'Person Seven', 'A-2', 'TCD-0007'),
  ]));

  async function openQmzAt(root, ctx) {
    await window.evaluate(({ r, c }) => window.openQMZManager(r, c), { r: root, c: ctx });
    await window.waitForTimeout(500);
  }
  async function uncheckEnroute() {
    await window.evaluate(() => {
      const cb = document.getElementById('qprEnrouteCheckbox');
      if (cb && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    });
  }
  async function previewToCreateList() {
    return window.evaluate(() => Array.from(document.querySelectorAll('#qprPreviewToCreate li')).map(li => li.textContent));
  }
  async function numberedFolders(root) {
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    return entries.filter(e => e.isDirectory() && e.name !== '_Unsequenced' && e.name !== 'Enroute').map(e => e.name).sort();
  }

  // Close out whatever the prior groups left open before starting two brand-new workspaces.
  await domClick('#qprCancelBtn');
  await window.waitForTimeout(200);
  await window.evaluate(() => window._closeQMZManager());
  await window.waitForTimeout(200);

  // ── Run 1 — pending, then declined ──────────────────────────────────────────────────────
  log('--- Run 1: pending and declined ---');
  const run1Root = await mkTmp('ai-qmz-aq-e2e-run1-root-');
  await openQmzAt(run1Root, { component: { location: 'Hall A', city: 'TestCityAQ07', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(aq07PdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();

  const run1Groups = await aqGroups();
  check(run1Groups.length === 1 && run1Groups[0].marker === 'A-2', `F1: exactly one confirmation group, marker is the exact hyphenated "A-2" (got ${JSON.stringify(run1Groups)})`);
  check(/07/.test(run1Groups[0]?.question || '') && /Sequence /.test(run1Groups[0]?.question || '') && /Aqeeqa \(AQ\)/.test(run1Groups[0]?.question || ''), `F2: the prompt identifies Sr 07 and asks whether "A-2" means Aqeeqa (AQ) (got: "${run1Groups[0]?.question}")`);
  check(run1Groups[0].status.includes('Awaiting'), 'F3: the question starts pending/unanswered');

  // Leave the question unanswered — Select All and open the creation preview.
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  const run1PendingPreview = await previewToCreateList();
  check(JSON.stringify(run1PendingPreview) === JSON.stringify(['06Q']), `F4: with the question still unanswered, the creation preview includes 06Q only (got ${JSON.stringify(run1PendingPreview)})`);

  // Return to review, answer No, Select All again, complete creation.
  await domClick('#qprBackToReviewBtn');
  await window.waitForTimeout(200);
  await clickAqDecision('A-2', 'declined');
  await window.waitForTimeout(200);
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  const run1Folders = await numberedFolders(run1Root);
  check(JSON.stringify(run1Folders) === JSON.stringify(['06Q']), `F5: after declining, the only numbered folder on disk is 06Q (got ${JSON.stringify(run1Folders)})`);

  await domClick('#qprDoneBtn');
  await window.waitForTimeout(200);
  await window.evaluate(() => window._closeQMZManager());
  await window.waitForTimeout(200);

  // ── Run 2 — confirmed ────────────────────────────────────────────────────────────────────
  log('--- Run 2: confirmed ---');
  const run2Root = await mkTmp('ai-qmz-aq-e2e-run2-root-');
  await openQmzAt(run2Root, { component: { location: 'Hall A', city: 'TestCityAQ07', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(aq07PdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();

  const run2GroupsBefore = await aqGroups();
  check(run2GroupsBefore.length === 1 && run2GroupsBefore[0].marker === 'A-2' && run2GroupsBefore[0].status.includes('Awaiting'), `F6: in the second, fresh workspace the "A-2" question is pending again (got ${JSON.stringify(run2GroupsBefore)})`);

  await clickAqDecision('A-2', 'confirmed');
  await window.waitForTimeout(300);
  const run2FoldersAfterConfirmOnly = await numberedFolders(run2Root);
  check(run2FoldersAfterConfirmOnly.length === 0, `F7: confirming alone, before any selection or creation, creates no numbered folders (got ${JSON.stringify(run2FoldersAfterConfirmOnly)})`);

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  const run2Preview = await previewToCreateList();
  check(JSON.stringify([...run2Preview].sort()) === JSON.stringify(['06Q', '07AQ']), `F8: after Select All, the preview lists exactly 06Q and 07AQ (got ${JSON.stringify(run2Preview)})`);

  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  const run2Folders = await numberedFolders(run2Root);
  check(JSON.stringify(run2Folders) === JSON.stringify(['06Q', '07AQ']), `F9: the numbered folders on disk are exactly 06Q and 07AQ (got ${JSON.stringify(run2Folders)})`);
  check(!run2Folders.includes('02AQ'), 'F10: "02AQ" is explicitly absent — the folder number came from Sr 07, never from the digit embedded in the marker "A-2" itself');

  await electronApp.close();

  log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('[qmz-aq-confirm-e2e] FATAL:', err);
  process.exit(1);
});

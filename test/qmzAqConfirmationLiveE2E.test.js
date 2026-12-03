'use strict';
// Live end-to-end verification of "QMZ Included Aqeeqa" and "Ask whether each On Chance
// visit took place" — drives the REAL Electron app, the real QMZ Sequence Manager, and the
// real PDF review modal end to end. Uses only SYNTHETIC PDF fixtures (same hand-rolled
// writer as test/qmzPdfReviewLiveE2E.test.js) — no real reference PDF or personal data is
// read here. Real-file verification against the actual Gandhinagar/Kandivali reference PDFs
// was done separately, ad hoc and uncommitted, during development — see the fix's own
// implementation report.
//
// Covers:
//   A. GROUPED Aqeeqa (real Gandhinagar Sr 01 shape — a primary type plus one or more AQ
//      markers within the SAME merged visit): one selectable row, Yes appends "-AQ", No
//      leaves the base code eligible — never excludes the visit.
//   B. STANDALONE Aqeeqa (the pre-existing Sr 06/Q + Sr 07/A-2 regression): Yes makes the
//      whole code AQ, No excludes the entry entirely; pending/declined gives only the
//      control row; confirmation alone writes nothing.
//   C. On-Chance occurrence — standalone "OC" and split "On"/"Chance", Select All respecting
//      pending/skipped decisions, a visit needing BOTH AQ and occurrence confirmation
//      (independently resolvable in either order), and a fresh re-import resetting every
//      decision.
//   D. Re-import conflict — an existing "01Q" folder and a new review resolving the same
//      visit to "01Q-AQ" is surfaced as a conflict, never silently double-created.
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
function buildSingleCityPdf(cityLabel, rowsFn) {
  const cells = [...headerRow(HEADER_Y)];
  const allRows = [y => bannerRow(y, cityLabel), ...rowsFn];
  allRows.forEach((r, i) => cells.push(...r(HEADER_Y - ROW_H * (i + 1))));
  return makeSyntheticPdf(cells);
}

(async () => {
  const userDataDir = await mkTmp('ai-qmz-aq-e2e-userdata-');
  const fixturesDir = await mkTmp('ai-qmz-aq-e2e-fixtures-');
  log('userDataDir =', userDataDir);

  // GROUPED fixture (real Gandhinagar Sr 01 shape): type-first (no number), then the Sr's
  // own number arrives on a marker row, then a second marker merges in bare — 01 ends up Q
  // plus ["A-1","A-2"]. 02M is an ordinary control row.
  const groupedPdfPath = path.join(fixturesDir, 'grouped.pdf');
  await fsp.writeFile(groupedPdfPath, buildSingleCityPdf('TestCityAQ', [
    y => [{ text: 'Person One', x: centeredNameX('Person One'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCA-0001', x: COL.code, y }],
    y => dataRow(y, '1', 'Person Two', 'A-1', 'TCA-0002'),
    y => [{ text: 'Person Three', x: centeredNameX('Person Three'), y }, { text: 'A-2', x: COL.sharaf, y }, { text: 'TCA-0003', x: COL.code, y }],
    y => dataRow(y, '2', 'Person Four', 'M', 'TCA-0004'),
  ]));

  // STANDALONE fixture (the pre-existing Sr 06/Q + Sr 07/A-2 regression).
  const standalonePdfPath = path.join(fixturesDir, 'standalone.pdf');
  await fsp.writeFile(standalonePdfPath, buildSingleCityPdf('TestCityStandalone', [
    y => dataRow(y, '6', 'Person Six', 'Q', 'TCD-0006'),
    y => dataRow(y, '7', 'Person Seven', 'A-2', 'TCD-0007'),
  ]));

  // On-Chance fixture: 01Q ordinary; 02Z standalone "OC"; 03M split "On"/"Chance"; 04Q-AQ(A-1)
  // marked "OC" too — needs BOTH AQ and occurrence confirmation, independently.
  const ocPdfPath = path.join(fixturesDir, 'onchance.pdf');
  await fsp.writeFile(ocPdfPath, buildSingleCityPdf('TestCityOC', [
    y => dataRow(y, '1', 'Person One', 'Q', 'TCE-0001'),
    y => dataRow(y, '2', 'Person Two', 'Z', 'TCE-0002'),
    y => [{ text: 'OC', x: COL.no + 60, y }],
    y => [{ text: 'On', x: COL.no + 60, y }],
    y => dataRow(y, '3', 'Person Three', 'M', 'TCE-0003'),
    y => [{ text: 'Chance', x: COL.no + 60, y }],
    y => [{ text: 'Person Four', x: centeredNameX('Person Four'), y }, { text: 'Q', x: COL.sharaf, y }, { text: 'TCE-0004a', x: COL.code, y }], // primary type, no number yet
    y => dataRow(y, '4', 'Person Four B', 'A-1', 'TCE-0004'), // the marker row supplies the visit's own number — GROUPED (Q + A-1)
    y => [{ text: 'OC', x: COL.no + 60, y }],
  ]));

  // Legend fixture — a flowing sentence containing "On Chance" must never be mistaken for
  // the bare tokens, and a real numbered row near it must stay unaffected.
  const legendPdfPath = path.join(fixturesDir, 'legend.pdf');
  await fsp.writeFile(legendPdfPath, buildSingleCityPdf('TestCityLegend', [
    y => dataRow(y, '1', 'Person One', 'Q', 'TCF-0001'),
    y => [{ text: 'On Chance — not confirmed; may be visited or skipped', x: COL.no + 60, y }],
  ]));

  const electronApp = await electron.launch({
    args: [PROJECT_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
    cwd: PROJECT_ROOT,
    timeout: 60000,
  });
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
  async function openQmzAt(root, ctx) {
    await window.evaluate(({ r, c }) => window.openQMZManager(r, c), { r: root, c: ctx });
    await window.waitForTimeout(500);
  }
  async function closeQmz() {
    await window.evaluate(() => window._closeQMZManager());
    await window.waitForTimeout(200);
  }
  async function uncheckEnroute() {
    await window.evaluate(() => {
      const cb = document.getElementById('qprEnrouteCheckbox');
      if (cb && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    });
  }
  async function rowState(seqValue) {
    return window.evaluate((sv) => {
      const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === sv);
      if (!row) return null;
      return {
        checked: row.querySelector('.qpr-entry-check')?.checked,
        disabled: row.querySelector('.qpr-entry-check')?.disabled,
        pill: row.querySelector('.qpr-status-pill')?.textContent,
        folderText: row.querySelector('.qpr-folder-name')?.textContent,
      };
    }, seqValue);
  }
  async function selCount() { return window.evaluate(() => document.getElementById('qprSelCount')?.textContent || ''); }
  async function aqConfirmGroups() {
    return window.evaluate(() => Array.from(document.querySelectorAll('.qpr-aq-group')).map(g => ({
      key: g.dataset.key,
      questions: Array.from(g.querySelectorAll('.qpr-aq-question')).map(q => q.textContent),
      statuses: Array.from(g.querySelectorAll('.qpr-aq-status')).map(s => s.textContent),
    })));
  }
  function findGroupBySeq(groups, seqText) {
    return groups.find(g => g.questions.some(q => q.includes(`Sequence ${seqText}`)));
  }
  async function clickDecisionByKeyAndSelector(key, selector) {
    return window.evaluate(({ k, sel }) => {
      const group = document.querySelector(`.qpr-aq-group[data-key="${k}"]`);
      const btn = group && group.querySelector(sel);
      if (!btn) return false;
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    }, { k: key, sel: selector });
  }
  async function previewToCreateList() {
    return window.evaluate(() => Array.from(document.querySelectorAll('#qprPreviewToCreate li')).map(li => li.textContent));
  }
  async function numberedFolders(root) {
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    return entries.filter(e => e.isDirectory() && e.name !== '_Unsequenced' && e.name !== 'Enroute').map(e => e.name).sort();
  }

  // ═══════════════ GROUP A — GROUPED Aqeeqa (real Gandhinagar Sr 01 shape) ═══════════════
  log('=== GROUP A: grouped Aqeeqa ===');
  const rootA = await mkTmp('ai-qmz-aq-e2e-rootA-');
  await openQmzAt(rootA, { component: { location: 'Hall A', city: 'TestCityAQ', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(groupedPdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();

  check((await window.evaluate(() => document.querySelectorAll('#qprEntryList .qpr-entry-row').length)) === 2, 'A1: the merged visit (Sr 1) and the ordinary Sr 2 appear as exactly 2 rows — the markers never created separate rows');
  const groupsA = await aqConfirmGroups();
  const groupA1 = findGroupBySeq(groupsA, '01');
  check(!!groupA1 && groupA1.questions[0].includes('Qadam (Q)') && groupA1.questions[0].includes('A-1') && groupA1.questions[0].includes('A-2'), `A2: the question names the primary type and BOTH markers (got: "${groupA1?.questions[0]}")`);
  check(groupA1.statuses[0].includes('Awaiting'), 'A3: starts pending');

  const row01Pending = await rowState('1');
  check(row01Pending.disabled === true, 'A4: Sr 1 is gated (unselectable) while pending');

  await clickDecisionByKeyAndSelector(groupA1.key, '.qpr-aq-decline-btn');
  await window.waitForTimeout(300);
  const row01Declined = await rowState('1');
  check(row01Declined.disabled === false, 'A5: declining a GROUPED visit leaves it selectable, never excluded');
  check(row01Declined.checked === true, 'A5b: declining resolves its last required decision to an eligible folder, so it is auto-selected immediately — no second click needed');
  check(row01Declined.folderText.includes('01Q') && !row01Declined.folderText.includes('01Q-AQ'), `A6: declining shows the base code "01Q", not "01Q-AQ" (got: "${row01Declined.folderText}")`);
  check(row01Declined.pill === 'Valid', 'A7: a declined-but-eligible GROUPED row shows the normal "Valid" pill, not "Declined"');

  // Manually deselect, then verify a PLAIN re-render (section-selector round trip) preserves
  // that manual choice rather than re-forcing it back on.
  await window.evaluate(() => {
    const row = Array.from(document.querySelectorAll('#qprEntryList .qpr-entry-row')).find(r => r.querySelector('.qpr-seq-field')?.value === '1');
    row.querySelector('.qpr-entry-check').click();
  });
  await window.waitForTimeout(200);
  check((await rowState('1')).checked === false, 'A7b: the operator can still manually uncheck an auto-selected row');

  // Change the decision back to confirmed and verify the "-AQ" code appears, and that THIS
  // NEW decision click auto-selects again (a fresh decision, not a passive re-render).
  await clickDecisionByKeyAndSelector(groupA1.key, '.qpr-aq-confirm-btn');
  await window.waitForTimeout(300);
  const row01Confirmed = await rowState('1');
  check(row01Confirmed.folderText.includes('01Q-AQ'), `A8: confirming shows "01Q-AQ" (got: "${row01Confirmed.folderText}")`);
  check(row01Confirmed.disabled === false && row01Confirmed.checked === true, 'A9: confirming resolves the last required decision to an eligible folder, so it is immediately checked, included in the count, and ready for the creation preview — no second click or Select All needed');

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  check((await selCount()).includes('Selected: 2 of 2'), 'A10: Select All now includes the confirmed grouped visit alongside the ordinary row');
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  const previewA = await previewToCreateList();
  check(previewA.includes('01Q-AQ') && previewA.includes('02M'), `A11: the preview lists 01Q-AQ and 02M (got ${JSON.stringify(previewA)})`);
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  const foldersA = await numberedFolders(rootA);
  check(JSON.stringify(foldersA) === JSON.stringify(['01Q-AQ', '02M']), `A12: exactly 01Q-AQ and 02M were created (got ${JSON.stringify(foldersA)})`);

  await domClick('#qprDoneBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  // ═══════════════ GROUP B — STANDALONE Aqeeqa (pre-existing Sr 06/Q + Sr 07/A-2 regression) ═══════════════
  log('=== GROUP B: standalone Aqeeqa regression ===');
  const rootB1 = await mkTmp('ai-qmz-aq-e2e-rootB1-');
  await openQmzAt(rootB1, { component: { location: 'Hall A', city: 'TestCityStandalone', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(standalonePdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();

  const groupsB = await aqConfirmGroups();
  const groupB07 = findGroupBySeq(groupsB, '07');
  check(!!groupB07 && !groupB07.questions[0].includes('includes'), `B1: the standalone question never uses the GROUPED wording (got: "${groupB07?.questions[0]}")`);

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  check(JSON.stringify(await previewToCreateList()) === JSON.stringify(['06Q']), 'B2: with the question unanswered, the preview includes 06Q only');
  await domClick('#qprBackToReviewBtn');
  await window.waitForTimeout(200);
  await clickDecisionByKeyAndSelector(groupB07.key, '.qpr-aq-decline-btn');
  await window.waitForTimeout(200);
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  check(JSON.stringify(await numberedFolders(rootB1)) === JSON.stringify(['06Q']), 'B3: after declining, the only numbered folder on disk is 06Q');
  await domClick('#qprDoneBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  const rootB2 = await mkTmp('ai-qmz-aq-e2e-rootB2-');
  await openQmzAt(rootB2, { component: { location: 'Hall A', city: 'TestCityStandalone', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(standalonePdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();
  const groupsB2Before = await aqConfirmGroups();
  const groupB2_07 = findGroupBySeq(groupsB2Before, '07');
  await clickDecisionByKeyAndSelector(groupB2_07.key, '.qpr-aq-confirm-btn');
  await window.waitForTimeout(300);
  check((await numberedFolders(rootB2)).length === 0, 'B4: confirming alone, before any selection or creation, creates no numbered folders');
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  check(JSON.stringify((await previewToCreateList()).sort()) === JSON.stringify(['06Q', '07AQ']), 'B5: after Select All, the preview lists exactly 06Q and 07AQ');
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  const foldersB2 = await numberedFolders(rootB2);
  check(JSON.stringify(foldersB2) === JSON.stringify(['06Q', '07AQ']), `B6: the numbered folders on disk are exactly 06Q and 07AQ (got ${JSON.stringify(foldersB2)})`);
  check(!foldersB2.includes('02AQ'), 'B7: "02AQ" is explicitly absent — the folder number came from Sr 07, never a digit in the marker itself');
  await domClick('#qprDoneBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  // ═══════════════ GROUP C — On-Chance occurrence ═══════════════
  log('=== GROUP C: On-Chance occurrence ===');
  const rootC = await mkTmp('ai-qmz-aq-e2e-rootC-');
  await openQmzAt(rootC, { component: { location: 'Hall A', city: 'TestCityOC', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(ocPdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();

  check((await window.evaluate(() => document.querySelectorAll('#qprEntryList .qpr-entry-row').length)) === 4, 'C1: all 4 rows appear (01Q, 02Z, 03M, 04Q-AQ-candidate)');
  const row02Pending = await rowState('2');
  check(row02Pending.disabled === true, 'C2: the standalone-"OC" row (Sr 2) is gated while its occurrence is pending');
  const row03Pending = await rowState('3');
  check(row03Pending.disabled === true, 'C3: the split "On"/"Chance" row (Sr 3) is also gated while pending');

  const groupsC = await aqConfirmGroups();
  const groupC02 = findGroupBySeq(groupsC, '02');
  check(!!groupC02 && groupC02.questions[0].includes("marked 'On Chance'") && groupC02.questions[0].includes('Did it take place?'), `C4: the occurrence question matches the exact worked example (got: "${groupC02?.questions[0]}")`);
  const groupC04 = findGroupBySeq(groupsC, '04');
  check(!!groupC04 && groupC04.questions.length === 2, `C5: Sr 4 (On-Chance + AQ marker) shows BOTH an occurrence question and an AQ question (got ${groupC04?.questions.length})`);

  // Mixed decisions: Sr2 took place, Sr3 skipped.
  await clickDecisionByKeyAndSelector(groupC02.key, '.qpr-oc-confirm-btn');
  const groupsCAfter02 = await aqConfirmGroups();
  const groupC03 = findGroupBySeq(groupsCAfter02, '03');
  await clickDecisionByKeyAndSelector(groupC03.key, '.qpr-oc-decline-btn');
  await window.waitForTimeout(300);
  const row02TookPlace = await rowState('2');
  check(row02TookPlace.disabled === false, 'C6: Sr 2 ("took place") is now selectable');
  const row03Skipped = await rowState('3');
  check(row03Skipped.disabled === true && row03Skipped.pill === 'Skipped', 'C7: Sr 3 ("skip it") stays permanently gated, shown as Skipped');

  // Select All must respect both decisions — and Sr 4 still gated pending its AQ answer.
  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  check((await selCount()).includes('Selected: 2 of 2'), 'C8: Select All includes only 01/02 — 03 is skipped and 04 is still fully gated (both its occurrence and AQ answers are pending)');
  const row04StillGated = await rowState('4');
  check(row04StillGated.disabled === true, 'C9: Sr 4 stays gated — its occurrence is confirmed-pending-independently from its AQ answer, which is ALSO still pending');

  // Resolve Sr 4's occurrence (took place) and its AQ question (confirm) independently, in that order.
  const groupsCForRow4 = await aqConfirmGroups();
  const groupC04b = findGroupBySeq(groupsCForRow4, '04');
  await clickDecisionByKeyAndSelector(groupC04b.key, '.qpr-oc-confirm-btn');
  await window.waitForTimeout(200);
  const row04OcResolvedOnly = await rowState('4');
  check(row04OcResolvedOnly.disabled === true, 'C10: resolving ONLY the occurrence still leaves Sr 4 gated — its AQ question is independently still pending');
  await clickDecisionByKeyAndSelector(groupC04b.key, '.qpr-aq-confirm-btn');
  await window.waitForTimeout(200);
  const row04BothResolved = await rowState('4');
  check(row04BothResolved.disabled === false && row04BothResolved.folderText.includes('04Q-AQ'), `C11: with BOTH resolved, Sr 4 is selectable and shows "04Q-AQ" (got: "${row04BothResolved?.folderText}")`);

  await domClick('#qprSelectAllBtn');
  await window.waitForTimeout(200);
  check((await selCount()).includes('Selected: 3 of 3'), 'C12: Select All now includes Sr 4 too (01/02/04) — Sr 3 stays permanently excluded as skipped');

  await domClick('#qprDoneBtn');
  await window.waitForTimeout(200);
  await setNextDialog(ocPdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  const groupsCReopen = await aqConfirmGroups();
  check(groupsCReopen.every(g => g.statuses.every(s => s.includes('Awaiting'))), 'C13: re-importing the SAME PDF resets every On-Chance AND AQ decision to pending');
  await domClick('#qprCancelBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  // Legend never triggers anything.
  const rootLegend = await mkTmp('ai-qmz-aq-e2e-rootLegend-');
  await openQmzAt(rootLegend, { component: { location: 'Hall A', city: 'TestCityLegend', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  await setNextDialog(legendPdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  check((await aqConfirmGroups()).length === 0, 'C14: a flowing legend sentence ("On Chance — not confirmed...") never produces a confirmation question');
  const row01Legend = await rowState('1');
  check(row01Legend.disabled === false, 'C15: the real numbered row near the legend is completely unaffected');
  await domClick('#qprCancelBtn');
  await window.waitForTimeout(200);
  await closeQmz();

  // ═══════════════ GROUP D — re-import conflict ═══════════════
  log('=== GROUP D: re-import conflict (existing 01Q, new review resolves to 01Q-AQ) ===');
  const rootD = await mkTmp('ai-qmz-aq-e2e-rootD-');
  await openQmzAt(rootD, { component: { location: 'Hall A', city: 'TestCityAQ', country: 'India' }, isMulti: false, eventTitle: 'Waaz Mubarak', hijriDate: '1448-02-10', eventJsonPath: null, componentTitle: null });
  // Pre-create 01Q manually, as if from an earlier plain import/manual add.
  await window.fill('#qmzSeqNumInput', '1');
  await window.evaluate(() => { const sel = document.getElementById('qmzSeqLetterSelect'); if (sel) sel.value = 'Q'; });
  await domClick('#qmzAddSpecificBtn');
  await window.waitForTimeout(600);
  check((await fsp.readdir(rootD)).includes('01Q'), 'D1: 01Q pre-exists on disk before the conflicting re-import');

  await setNextDialog(groupedPdfPath);
  await domClick('#qmzImportPdfBtn');
  await window.waitForTimeout(1200);
  await uncheckEnroute();
  const groupsD = await aqConfirmGroups();
  const groupD01 = findGroupBySeq(groupsD, '01');
  await clickDecisionByKeyAndSelector(groupD01.key, '.qpr-aq-confirm-btn'); // resolves to 01Q-AQ, which conflicts with the pre-existing 01Q
  await window.waitForTimeout(300);
  check((await rowState('1')).checked === true, 'D1b: confirming already auto-selected the row — no manual click needed, even though its resolved code conflicts');
  await domClick('#qprCreateBtn');
  await window.waitForTimeout(300);
  const previewD = await window.evaluate(() => ({
    toCreate: Array.from(document.querySelectorAll('#qprPreviewToCreate li')).map(li => li.textContent),
    blocked: Array.from(document.querySelectorAll('#qprPreviewBlocked li')).map(li => li.textContent),
  }));
  check(!previewD.toCreate.includes('01Q-AQ'), 'D2: 01Q-AQ never appears under "To Create" while its sibling 01Q already exists');
  check(previewD.blocked.some(t => t.includes('01Q-AQ')), `D3: the conflict is surfaced under "Needs Attention"/blocked (got ${JSON.stringify(previewD.blocked)})`);
  await domClick('#qprConfirmCreateBtn');
  await window.waitForTimeout(800);
  const foldersD = await fsp.readdir(rootD).catch(() => []);
  check(!foldersD.includes('01Q-AQ'), 'D4: 01Q-AQ was never actually created on disk — no silent second folder for the same visit');
  check(foldersD.includes('01Q'), 'D5: the pre-existing 01Q folder was left completely untouched, never renamed');

  await electronApp.close();

  log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('[qmz-aq-confirm-e2e] FATAL:', err);
  process.exit(1);
});

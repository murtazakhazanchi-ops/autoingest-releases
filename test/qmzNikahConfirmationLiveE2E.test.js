'use strict';

// EQI-5 — "Revised QMZ Nikah Marker Confirmation Rule": live Electron coverage through the real
// QMZ PDF review UI. Synthetic PDF built in-process, disposable temp workspace and user-data
// directory, no real personal information. Covers: unresolved state + "Nikah?" gate, Select All
// cannot bypass it, chip preview per option, confirmed counts (2 of 2 / 0 additional for a
// mixed visit), refresh, an unresolved (cancelled) visit never created, created folders, the
// persisted Nikah total, the workspace chip, and restore after a full app relaunch.
//
// Run: node test/qmzNikahConfirmationLiveE2E.test.js

const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = __dirname.replace(/\/test$/, '');
const PACKAGED_APP = process.env.AI_PACKAGED_APP || null;
function log(...args) { console.log('[qmz-nikah-confirm-e2e]', ...args); }
let failures = 0;
function check(cond, msg) { if (cond) { log('PASS —', msg); } else { failures++; log('FAIL —', msg); } }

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

// Seq 1: Q + N + N          -> confirm 2 Nikahs
// Seq 2: Z + N1 + N2 + N    -> mixed; confirm "same Nikah" (0 additional)
// Seq 3: M + N              -> single Nikah, no question
// Seq 4: (no primary) N + N -> folder-name choice + Nikah question, left unresolved
// Seq 5: Q                  -> plain
const SPECS = [
  { sharafOnly: ['P One', 'Q', 'TST-0001'] }, { seqOnly: 1 }, { nikah: ['P Two', 'TST-0002'] }, { nikah: ['P Three', 'TST-0003'] },
  { sharafOnly: ['P Four', 'Z', 'TST-0004'] }, { seqOnly: 2 }, { nikah: ['P Five', 'TST-0005', 'N1'] }, { nikah: ['P Six', 'TST-0006', 'N2'] }, { nikah: ['P Seven', 'TST-0007'] },
  { sharafOnly: ['P Eight', 'M', 'TST-0008'] }, { seqOnly: 3 }, { nikah: ['P Nine', 'TST-0009'] },
  { seqOnly: 4 }, { nikah: ['P Ten', 'TST-0010'] }, { nikah: ['P Eleven', 'TST-0011'] },
  { full: [5, 'P Twelve', 'Q', 'TST-0012'] },
];

async function domClick(window, selector) {
  return window.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  }, selector);
}

async function launch(userDataDir, pdfPath) {
  // AI_PACKAGED_APP=<path to the packaged executable> runs the same checks against a packaged build
  // (e.g. dist/mac-arm64/AutoIngest.app/Contents/MacOS/AutoIngest) instead of the source tree.
  const electronApp = PACKAGED_APP
    ? await electron.launch({ executablePath: PACKAGED_APP, args: [`--user-data-dir=${userDataDir}`], timeout: 60000 })
    : await electron.launch({ args: [PROJECT_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'], cwd: PROJECT_ROOT, timeout: 60000 });
  electronApp.process().stderr.on('data', (d) => { const s = String(d); if (/error/i.test(s)) process.stdout.write('[main-stderr] ' + s); });
  await electronApp.evaluate(async ({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, pdfPath);
  let window = await electronApp.firstWindow({ timeout: 60000 });
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);
  const splash = await window.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return !!el && el.style.display !== 'none'; };
    return { welcome: vis('splashWelcome'), select: vis('splashSelect'), create: vis('splashCreate') };
  }).catch(() => ({}));
  const mainWindowPromise = electronApp.waitForEvent('window', { timeout: 30000 });
  const createProfile = async () => {
    await window.fill('#splashInputName', 'Nikah Confirm Operator');
    await window.fill('#splashInputRole', 'QA');
    await window.click('#splashCreateStartBtn');
  };
  if (splash.create) await createProfile();
  else if (splash.select) {
    const hasUsers = await window.evaluate(() => document.querySelectorAll('.splash-user-item').length > 0);
    if (hasUsers) { await window.click('.splash-user-item'); await window.click('#splashSelectStartBtn'); }
    else { await window.click('#splashNewProfileBtn'); await window.waitForTimeout(300); await createProfile(); }
  } else if (splash.welcome) await window.click('#splashContinueBtn');
  window = await mainWindowPromise;
  window.on('pageerror', err => log('[pageerror]', err.message));
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(2000);
  await window.evaluate(() => document.getElementById('onboardingOverlay')?.classList.remove('visible'));
  return { electronApp, window };
}

async function openQmz(window, qmzRoot) {
  await window.evaluate((r) => window.openQMZManager(r, {
    component: { location: 'Hall A', city: null, country: 'India' },
    isMulti: false, eventTitle: 'Nikah Confirmation Verification', hijriDate: '1448-01-14',
    eventJsonPath: null, componentTitle: null,
  }), qmzRoot);
  await window.waitForTimeout(600);
}

async function importPdf(window) {
  await domClick(window, '#qmzImportPdfBtn');
  await window.waitForTimeout(1500);
  return window.evaluate(() => !document.getElementById('qmzPdfReviewOverlay')?.classList.contains('hidden'));
}

// Row snapshot keyed by sequence number.
async function rows(window) {
  return window.evaluate(() => {
    const out = {};
    const section = _qprActiveSection();
    for (const entry of section.entries) {
      const key = _qprEntryKey(entry);
      const row = document.querySelector(`.qpr-entry-row[data-key="${key}"]`);
      out[entry.number] = {
        key,
        chips: [...(row?.querySelectorAll('.qpr-nikah-badge') || [])].map(el => el.textContent.trim()),
        status: row?.querySelector('.qpr-status-pill')?.textContent.trim() || '',
        checked: !!row?.querySelector('input[type="checkbox"]')?.checked,
        gated: _qprIsGated(section, entry),
        nikahGated: _qprIsNikahGated(section, entry),
      };
    }
    return out;
  });
}

async function nikahGroup(window, key) {
  return window.evaluate((k) => {
    const group = document.querySelector(`.qpr-aq-group[data-key="${k}"]`);
    if (!group) return null;
    return {
      question: [...group.querySelectorAll('.qpr-aq-question')].map(q => q.textContent).join(' | '),
      options: [...group.querySelectorAll('.qpr-nikah-option')].map(b => ({
        count: b.dataset.count, checked: b.getAttribute('aria-checked'),
        label: b.querySelector('.qpr-choice-label')?.textContent.trim(),
        chips: [...b.querySelectorAll('.qpr-nikah-badge')].map(c => c.textContent.trim()),
      })),
      status: group.querySelector('.qpr-nikah-choice-group + .qpr-aq-controls')?.textContent.trim() || '',
    };
  }, key);
}

(async () => {
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-qmz-nikah-confirm-'));
  const userDataDir = path.join(work, 'userdata');
  const qmzRoot = path.join(work, 'qmz');
  await fsp.mkdir(userDataDir); await fsp.mkdir(qmzRoot);
  const pdfPath = path.join(work, 'synthetic-route.pdf');
  await fsp.writeFile(pdfPath, buildPdf(SPECS));

  // ═══ Launch 1 ═══
  let { electronApp, window } = await launch(userDataDir, pdfPath);
  await openQmz(window, qmzRoot);
  check(await importPdf(window), '1. synthetic PDF imported, review open');

  let r = await rows(window);
  check(Object.keys(r).length === 5, `2. five sequences listed (got ${Object.keys(r).length})`);
  check(r[1].nikahGated && r[1].status === 'Nikah?', `3. Q+N+N row is gated and marked "Nikah?" (status "${r[1].status}")`);
  check(JSON.stringify(r[1].chips) === '["Nikah ?"]', `3. unresolved row shows only the "Nikah ?" placeholder chip (got ${JSON.stringify(r[1].chips)})`);
  check(r[2].nikahGated, '4. N1+N2+N (mixed) row is gated');
  check(!r[3].nikahGated && JSON.stringify(r[3].chips) === '["Nikah"]', `5. single N row: one "Nikah" chip, no question (got ${JSON.stringify(r[3].chips)})`);
  check(r[4].nikahGated && r[4].gated, '6. standalone N+N visit needs the Nikah answer (and its folder name)');
  check(!r[5].gated, '7. plain Q row is not gated');

  const g1 = await nikahGroup(window, r[1].key);
  check(!!g1 && g1.question.includes('Multiple Nikah markers detected in Sequence 01. How many separate Nikah events should be represented?'), `8. Seq 01 asks the confirmation question (got ${JSON.stringify(g1?.question)})`);
  check(!!g1 && JSON.stringify(g1.options.map(o => o.chips)) === JSON.stringify([['Nikah'], ['Nikah 1', 'Nikah 2']]), `9. Seq 01 offers 1..2 with a chip preview each (got ${JSON.stringify(g1?.options)})`);
  check(!!g1 && g1.status.includes('Nikah confirmation required'), `10. Seq 01 is marked "Nikah confirmation required" (got "${g1?.status}")`);
  const g2 = await nikahGroup(window, r[2].key);
  check(!!g2 && /N1 and N2/.test(g2.question) && /additional Nikahs/.test(g2.question), `11. mixed Seq 02 asks additional-vs-same (got ${JSON.stringify(g2?.question)})`);
  check(!!g2 && JSON.stringify(g2.options.map(o => o.chips)) === JSON.stringify([['Nikah 1', 'Nikah 2'], ['Nikah 1', 'Nikah 2', 'Additional Nikah']]), `12. mixed Seq 02 previews never duplicate a numbered chip (got ${JSON.stringify(g2?.options?.map(o => o.chips))})`);

  await domClick(window, '#qprSelectAllBtn');
  await window.waitForTimeout(200);
  r = await rows(window);
  check(!r[1].checked && !r[2].checked && !r[4].checked && r[3].checked && r[5].checked, `13. Select All cannot bypass unresolved Nikah rows (checked: ${[1,2,3,4,5].filter(n => r[n].checked)})`);
  const creatableBefore = await window.evaluate(() => _qprSelectedCreatableEntries().map(e => e.code));
  check(JSON.stringify(creatableBefore) === '["03M","05Q"]', `14. only resolved rows are creatable (got ${JSON.stringify(creatableBefore)})`);

  await domClick(window, `.qpr-nikah-option[data-key="${r[1].key}"][data-count="2"]`);
  await window.waitForTimeout(200);
  await domClick(window, `.qpr-nikah-option[data-key="${r[2].key}"][data-count="0"]`);
  await window.waitForTimeout(200);
  r = await rows(window);
  check(!r[1].gated && r[1].checked && JSON.stringify(r[1].chips) === '["Nikah 1","Nikah 2"]', `15. Seq 01 confirmed as two: two chips, auto-selected (chips ${JSON.stringify(r[1].chips)}, checked ${r[1].checked})`);
  check(!r[2].gated && JSON.stringify(r[2].chips) === '["Nikah 1","Nikah 2"]', `16. Seq 02 confirmed "same Nikah": numbered chips only (got ${JSON.stringify(r[2].chips)})`);
  check(r[4].nikahGated && !r[4].checked, '17. unresolved Seq 04 stays gated and unselected');

  // Change of mind, then back — the decision is the operator's, and stays changeable.
  await domClick(window, `.qpr-nikah-option[data-key="${r[1].key}"][data-count="1"]`);
  await window.waitForTimeout(150);
  check(JSON.stringify((await rows(window))[1].chips) === '["Nikah"]', '18. changing Seq 01 to one Nikah shows one chip');
  await domClick(window, `.qpr-nikah-option[data-key="${r[1].key}"][data-count="2"]`);
  await window.waitForTimeout(150);

  // Review refresh: a full re-render keeps every decision.
  await window.evaluate(() => _qprRender());
  await window.waitForTimeout(150);
  r = await rows(window);
  check(JSON.stringify(r[1].chips) === '["Nikah 1","Nikah 2"]' && !r[2].gated && r[4].nikahGated, '19. decisions survive a review refresh');

  // Seq 04: choose its folder name but leave the Nikah question unanswered (cancelled).
  await domClick(window, `.qpr-choice-option:not(.qpr-nikah-option)[data-key="${r[4].key}"]`);
  await window.waitForTimeout(150);
  await domClick(window, '#qprSelectAllBtn');
  await window.waitForTimeout(150);
  r = await rows(window);
  check(r[4].nikahGated && !r[4].checked, '20. a folder-name choice alone does not resolve the Nikah question; Select All still skips it');

  const entries = await window.evaluate(() => _qprSelectedCreatableEntries().map(e => ({ code: e.code, nikahCount: e.nikahCount })));
  check(JSON.stringify(entries) === JSON.stringify([{ code: '01Q', nikahCount: 2 }, { code: '02Z', nikahCount: 2 }, { code: '03M', nikahCount: 1 }, { code: '05Q', nikahCount: 0 }]), `21. creation payload carries confirmed totals only (got ${JSON.stringify(entries)})`);

  await domClick(window, '#qprCreateBtn');
  await window.waitForTimeout(500);
  const previewText = await window.evaluate(() => document.getElementById('qprPreviewToCreate')?.textContent || '');
  check(!/04N/.test(previewText), `22. the unresolved standalone Nikah visit is not in the creation preview (got "${previewText.replace(/\s+/g, ' ')}")`);
  await domClick(window, '#qprConfirmCreateBtn');
  await window.waitForTimeout(2500);

  const dirs = (await fsp.readdir(qmzRoot)).filter(d => /^\d/.test(d)).sort();
  check(JSON.stringify(dirs) === '["01Q","02Z","03M","05Q"]', `23. exactly the resolved sequence folders were created, one per visit (got ${JSON.stringify(dirs)})`);
  const state = JSON.parse(fs.readFileSync(path.join(qmzRoot, 'qmz-sequences.json'), 'utf8'));
  const byCode = Object.fromEntries(state.sequences.map(s => [s.code, s]));
  check(byCode['01Q']?.nikahCount === 2 && byCode['02Z']?.nikahCount === 2 && byCode['03M']?.nikahCount === 1 && byCode['05Q']?.nikahCount === undefined,
    `24. confirmed Nikah totals saved with each sequence (got ${JSON.stringify(state.sequences.map(s => [s.code, s.nikahCount]))})`);

  await window.evaluate(() => window._closeQMZManager());
  await window.waitForTimeout(300);
  await openQmz(window, qmzRoot);
  const chipText = await window.evaluate(() => Object.fromEntries([...document.querySelectorAll('.qmz-seq-chip-nikah')].map(el => [el.dataset.code, el.textContent.trim()])));
  check(chipText['01Q'] === 'Nikah ×2' && chipText['03M'] === 'Nikah', `25. workspace chips show the saved totals (got ${JSON.stringify(chipText)})`);
  await electronApp.close().catch(() => {});

  // ═══ Launch 2 (relaunch) — re-import restores the saved answers ═══
  ({ electronApp, window } = await launch(userDataDir, pdfPath));
  await openQmz(window, qmzRoot);
  check(await importPdf(window), '26. after relaunch, the same PDF re-imports');
  r = await rows(window);
  check(!r[1].nikahGated && JSON.stringify(r[1].chips) === '["Nikah 1","Nikah 2"]', `27. Seq 01's two-Nikah answer is restored after relaunch (got ${JSON.stringify(r[1].chips)})`);
  check(!r[2].nikahGated && JSON.stringify(r[2].chips) === '["Nikah 1","Nikah 2"]', `28. Seq 02's "same Nikah" answer is restored (got ${JSON.stringify(r[2].chips)})`);
  const g1b = await nikahGroup(window, r[1].key);
  check(!!g1b && g1b.status.includes('Restored from the earlier save'), `29. a restored answer is labelled as restored (got "${g1b?.status}")`);
  check(r[4].nikahGated, '30. the never-answered Seq 04 is still unresolved after relaunch');
  await electronApp.close().catch(() => {});

  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  log(failures === 0 ? 'ALL CHECKS PASSED (final)' : `${failures} CHECK(S) FAILED (final)`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => { console.error('[qmz-nikah-confirm-e2e] FATAL', err); process.exit(1); });

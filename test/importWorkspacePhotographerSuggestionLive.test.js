'use strict';

// RC.16 correction (Part E) — LIVE: the real app's Import Workspace photographer fields (Quick Import and Event
// Import confirmation) with the main-process suggestion query (companionService.photographerSuggestionForSource,
// reached through the real IPC + preload) answering each case. Checks what the operator sees and that the field is
// filled only for a confirmed single-camera card, never over a choice the operator already made.
// Synthetic names only; no card, archive or registry is touched.
//
// Run: node test/importWorkspacePhotographerSuggestionLive.test.js

const { _electron: electron } = require('playwright-core');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
let failures = 0, passes = 0;
const log = (...a) => console.log('[iw-photographer-live]', ...a);
const check = (c, m) => { if (c) { passes++; log('PASS —', m); } else { failures++; log('FAIL —', m); } };

(async () => {
  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-iwpg-ud-'));
  const app = await require('./support/devOrPackagedLaunch').launchApp(electron, { projectRoot: PROJECT_ROOT, userDataDir });
  try {
    let win = await app.firstWindow({ timeout: 60000 });
    await win.waitForLoadState('domcontentloaded');
    await win.waitForTimeout(1500);
    // Splash → main window (as the other live suites do; a throwaway profile).
    const splash = await win.evaluate(() => {
      const vis = (id) => { const el = document.getElementById(id); return el && el.style.display !== 'none'; };
      return { welcome: vis('splashWelcome'), select: vis('splashSelect'), create: vis('splashCreate') };
    }).catch(() => ({}));
    const mainP = app.waitForEvent('window', { timeout: 30000 });
    const createProfile = async () => { await win.fill('#splashInputName', 'Photographer Suggestion Test'); await win.fill('#splashInputRole', 'QA'); await win.click('#splashCreateStartBtn'); };
    if (splash.create) await createProfile();
    else if (splash.select) { await win.click('#splashNewProfileBtn'); await win.waitForTimeout(300); await createProfile(); }
    else if (splash.welcome) await win.click('#splashContinueBtn');
    win = await mainP;
    await win.waitForLoadState('domcontentloaded');
    await win.waitForTimeout(1500);
    await win.evaluate(() => document.getElementById('onboardingOverlay')?.classList.remove('visible'));
    await win.waitForFunction(() => typeof showQuickImportConfirmModal === 'function', null, { timeout: 15000 });

    // Main side: replace the suggestion query's answer per scenario (the IPC handler looks it up at call time).
    // The real channel is first asked once (no card attached → state "none"), then its handler is replaced.
    const real = await win.evaluate(() => window.api.photographerSuggestForSource('/Volumes/AITESTCARD'));
    check(real && real.state === 'none' && real.preselect === null, `real handler with no card attached → "none" (${real && real.reason})`);
    const answer = async (r) => app.evaluate(({ ipcMain }, src) => {
      global.__iwCalls = 0;
      // eslint-disable-next-line no-new-func
      const value = src.fn ? new Function(`return (${src.fn})`)() : src.value;
      ipcMain.removeHandler('photographer:suggestForSource');
      ipcMain.handle('photographer:suggestForSource', (_ev, arg) => { global.__iwCalls++; global.__iwArg = arg; return typeof value === 'function' ? value() : value; });
    }, typeof r === 'function' ? { fn: r.toString() } : { value: r });
    const ready = (o) => ({ state: 'ready', reason: null, cameras: 1, unidentified: 0, progress: null, ...o });

    // Renderer side: an active card source, then open the Quick Import confirmation.
    const open = async () => {
      await win.evaluate(() => {
        activeSource = { type: 'memory-card', path: '/Volumes/AITESTCARD', name: 'AITESTCARD' };
        window.__qi = showQuickImportConfirmModal(3, '/tmp/ai-test-dest');
      });
      await win.waitForTimeout(700);
      return win.evaluate(() => {
        const hint = document.querySelector('#qiModalPhotographerContainer .pg-suggest-hint');
        return {
          value: _qiPhotographerDD && _qiPhotographerDD.getValue() ? _qiPhotographerDD.getValue().label : null,
          input: document.querySelector('#qiModalPhotographerContainer input') ? document.querySelector('#qiModalPhotographerContainer input').value : null,
          hint: hint && !hint.hidden ? hint.textContent : null, cls: hint ? hint.className : '',
          buttons: [...document.querySelectorAll('#qiModalPhotographerContainer .pg-suggest-use')].map(b => b.textContent),
          importDisabled: document.getElementById('qiModalImportBtn').disabled,
          role: hint ? hint.getAttribute('role') : null,
        };
      });
    };
    const closeModal = () => win.evaluate(() => document.getElementById('qiModalCancelBtn').click());

    // 1. confirmed, single camera → field filled, labelled as a suggestion to check
    await answer(ready({ status: 'confirmed', candidates: [{ name: 'Testalpha Bhai', basis: 'confirmed' }], preselect: 'Testalpha Bhai' }));
    let s = await open();
    check(s.value === 'Testalpha Bhai' && s.input === 'Testalpha Bhai', `confirmed single camera → field filled (${s.value})`);
    check(/Suggested from this card's registered camera: Testalpha Bhai\. Check it before importing\./.test(s.hint || ''), `labelled a suggestion (${s.hint})`);
    check(s.importDisabled === false && s.role === 'status', 'Import enabled; hint is a polite status region');
    const t0 = await app.evaluate(() => global.__iwCalls);
    check(t0 >= 1, `the main-process query was reached through IPC (${t0} call)`);
    await closeModal();

    // 2. observed (not confirmed) → never filled, offered as a button; clicking it selects
    await answer(ready({ status: 'observed', candidates: [{ name: 'Testalpha Bhai', basis: 'observed' }], preselect: null }));
    s = await open();
    check(s.value === null && s.importDisabled === true, 'observed → field stays empty, Import disabled');
    check(/was seen with \(not confirmed\) Testalpha Bhai/.test(s.hint || '') && s.buttons.join() === 'Use Testalpha Bhai', `observed shown with a Use button (${s.hint})`);
    await win.evaluate(() => document.querySelector('#qiModalPhotographerContainer .pg-suggest-use').click());
    const after = await win.evaluate(() => ({ v: _qiPhotographerDD.getValue() && _qiPhotographerDD.getValue().label, d: document.getElementById('qiModalImportBtn').disabled }));
    check(after.v === 'Testalpha Bhai' && after.d === false, 'Use → selected, Import enabled');
    await closeModal();

    // 3. multiple → both offered, none selected, every-photo warning
    await answer(ready({ status: 'multiple', cameras: 2, candidates: [{ name: 'Testalpha Bhai', basis: 'confirmed' }, { name: 'Testgamma Bhai', basis: 'confirmed' }], preselect: null }));
    s = await open();
    check(s.value === null && s.buttons.length === 2, `multiple → no selection, two choices (${s.buttons.join(' / ')})`);
    check(/applied to every photo in this import/.test(s.hint || '') && /pg-suggest-multiple/.test(s.cls), 'multiple warns the choice covers every photo');
    await closeModal();

    // 4. unknown (model-only) → plain reason, nothing filled
    await answer(ready({ status: 'unknown', reason: 'model-only', candidates: [], preselect: null }));
    s = await open();
    check(s.value === null && /Only the camera model is known/.test(s.hint || '') && s.buttons.length === 0, `model-only → reason shown, no choice made (${s.hint})`);
    await closeModal();

    // 5. not a registered card / companion off → nothing shown at all (no clutter)
    await answer({ state: 'none', status: 'unknown', reason: 'not-a-card', candidates: [], preselect: null, cameras: 0, unidentified: 0, progress: null });
    s = await open();
    check(s.hint === null && s.value === null, 'not a card → no hint, field untouched');
    await closeModal();

    // 6. assessing first, then confirmed → "Reading…" then filled, without waiting for the operator
    await app.evaluate(() => { global.__iwN = 0; });
    await answer(() => (++global.__iwN < 3
      ? { state: 'assessing', status: 'unknown', reason: 'assessing', candidates: [], preselect: null, cameras: 0, unidentified: 0, progress: { done: 10, total: 300 } }
      : { state: 'ready', status: 'confirmed', reason: null, candidates: [{ name: 'Testbeta Bhai', basis: 'confirmed' }], preselect: 'Testbeta Bhai', cameras: 1, unidentified: 0, progress: null }));
    s = await open();
    check(/Reading camera details/.test(s.hint || '') && s.value === null, `while the card is assessed → "Reading…" (${s.hint})`);
    await win.waitForTimeout(2600);
    const later = await win.evaluate(() => _qiPhotographerDD.getValue() && _qiPhotographerDD.getValue().label);
    check(later === 'Testbeta Bhai', `assessment finished → suggestion applied (${later})`);
    await closeModal();

    // 7. operator chooses BEFORE the suggestion arrives → never overwritten, both names shown
    await app.evaluate(() => { global.__iwN = 0; });
    await answer(() => (++global.__iwN < 3
      ? { state: 'assessing', status: 'unknown', reason: 'assessing', candidates: [], preselect: null, cameras: 0, unidentified: 0, progress: null }
      : { state: 'ready', status: 'confirmed', reason: null, candidates: [{ name: 'Testbeta Bhai', basis: 'confirmed' }], preselect: 'Testbeta Bhai', cameras: 1, unidentified: 0, progress: null }));
    await open();
    await win.evaluate(() => _qiPhotographerDD._select('other-person', 'Other Person'));
    await win.waitForTimeout(2600);
    s = await win.evaluate(() => ({ v: _qiPhotographerDD.getValue().label, hint: document.querySelector('#qiModalPhotographerContainer .pg-suggest-hint').textContent }));
    check(s.v === 'Other Person', `operator's choice kept (${s.v})`);
    check(/registered for Testbeta Bhai\. You chose Other Person\./.test(s.hint), `difference shown, not applied (${s.hint})`);
    await closeModal();

    // 8. Event Import confirmation uses the same suggestion
    await answer(ready({ status: 'confirmed', candidates: [{ name: 'Testalpha Bhai', basis: 'confirmed' }], preselect: 'Testalpha Bhai' }));
    await win.evaluate(() => {
      activeSource = { type: 'memory-card', path: '/Volumes/AITESTCARD', name: 'AITESTCARD' };
      window.__ei = showEventImportConfirmModal([{ uid: 'g1', label: 'Group 1', files: new Set(['a']) }],
        { event: { name: 'Test Event', displayName: 'Test Event', components: [{ name: 'C1' }] } });
    });
    await win.waitForTimeout(1200);
    const ei = await win.evaluate(() => ({ v: _eiPhotographerDD && _eiPhotographerDD.getValue() && _eiPhotographerDD.getValue().label,
      hint: (document.querySelector('#eiPhotographerContainer .pg-suggest-hint') || {}).textContent, d: document.getElementById('eiImportBtn').disabled }));
    check(ei.v === 'Testalpha Bhai' && /Suggested from this card's registered camera/.test(ei.hint || '') && ei.d === false, `Event Import field: same suggestion (${ei.v})`);
  } catch (err) {
    failures++; log('FAIL — fatal:', err.stack || err.message);
  } finally {
    await app.close().catch(() => {});
    await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
  log(`${passes} passed${failures ? `, ${failures} FAILED` : ''}`);
  process.exit(failures ? 1 : 0);
})();

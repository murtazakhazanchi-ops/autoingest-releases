'use strict';
// RC.16 safety gate, live companion UI: a metadata batch of an earlier session that was writing without its
// crash-recovery record when AutoIngest quit (the marker it leaves behind is seeded here) is shown in the
// bottom metadata status bar as Requires Attention, named in the details with the remedy; opening Metadata
// Management from the bar does NOT clear it; only the explicit "Dismiss notice" does, durably. A batch that
// finished with failed files (marker kept with outcome "failed") is reported the same way. The button never
// claims an audit passed; the instruction asks for Metadata Audit before dismissing.
// Isolated: test identity, temp profile, stubbed drive list, quit guard.
// Run: node test/companionRecoveryNoticeLive.test.js

const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const H = require('./support/liveTestHarness');
const { sleep, waitFor, createHelpers } = require('./support/eventDumpLiveHelpers');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ELECTRON_BIN = require(path.join(PROJECT_ROOT, 'node_modules', 'electron'));
const { passSplash, mainRequire } = createHelpers({ projectRoot: PROJECT_ROOT });
// No card is connected here, so the shared helper (which waits for a card row) does not apply: open the popup
// the way the operator's click does and retry if it closed (it is destroyed on blur by design).
async function withPopup(app, fn) {
  for (let attempt = 1; ; attempt++) {
    let page = app.windows().find(p => !p.isClosed() && p.url().endsWith('companion.html'));
    try {
      if (!page) {
        const pageP = app.waitForEvent('window', { predicate: p => p.url().endsWith('companion.html'), timeout: 15000 });
        await mainRequire(app, '../services/companionService', 'm.showPopup(); return true;');
        page = await pageP;
      } else await mainRequire(app, '../services/companionService', 'm.showPopup(); return true;');
      await page.waitForLoadState('domcontentloaded');
      await page.waitForSelector('#bg', { state: 'attached', timeout: 15000 });
      return await fn(page);
    } catch (err) { if (attempt >= 4) throw err; await sleep(500); }
  }
}
const EVENT = '1448-01-01 _01-Waaz-Hall A-Mumbai';
const EVENT2 = '1448-01-02 _02-Majlis-Hall B-Mumbai';
let failures = 0;
const log = (...a) => console.log('[recovery-notice-live]', ...a);
const check = (ok, msg) => { if (!ok) failures++; log(ok ? 'PASS —' : 'FAIL —', msg); };

(async () => {
  const work = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-rnotice-')));
  const ud = path.join(work, 'userData');
  const markerDir = path.join(ud, 'metadata-queue', 'unprotected');
  await fsp.mkdir(markerDir, { recursive: true });
  await fsp.writeFile(path.join(markerDir, 'crashed-batch-1.json'), JSON.stringify({ batchId: 'crashed-batch-1', total: 40, eventId: EVENT, at: '2026-12-15T10:00:00Z' }));
  await fsp.writeFile(path.join(markerDir, 'failed-batch-2.json'), JSON.stringify({ batchId: 'failed-batch-2', total: 20, eventId: EVENT2, at: '2026-12-15T11:00:00Z', outcome: 'failed', failed: 3 }));
  const iso = H.prepareIsolatedApp({ tag: 'rnotice', work, projectRoot: PROJECT_ROOT });
  const kcBefore = H.keychainHas(iso.keychainItem);
  let app;
  try {
    app = await electron.launch({ executablePath: ELECTRON_BIN, args: [...iso.args, '--user-data-dir=' + ud, '--no-sandbox'], cwd: PROJECT_ROOT, env: iso.env(ud), timeout: 60000 });
    await H.verifyIsolation(app, iso, ud);
    await app.evaluate(({ dialog }) => { global.__aiDialogs = []; dialog.showMessageBox = async (o) => { global.__aiDialogs.push(o.message); return { response: 0 }; }; });
    await passSplash(app);
    await waitFor(async () => (await app.evaluate(() => global.__aiDialogs.length)) > 0, 20000, 200);
    const dialogs = await app.evaluate(() => global.__aiDialogs);
    check(dialogs.includes('Metadata may be incomplete for an earlier import'), 'launch warning shown once');

    const read = (page) => page.evaluate(() => {
      const bg = document.getElementById('bg');
      const more = document.getElementById('bg-more');
      if (more && more.getAttribute('aria-expanded') !== 'true' && !more.hidden) more.click();
      const items = [...document.querySelectorAll('#bg-list li')].map(li => ({ text: li.textContent, state: li.dataset.state, button: !!li.querySelector('.bg-dismiss'), buttonText: (li.querySelector('.bg-dismiss') || {}).textContent || null }));
      const quit = document.getElementById('quit-btn').getBoundingClientRect();
      const bar = bg.getBoundingClientRect();
      return { hidden: bg.hidden, text: document.getElementById('bg-text').textContent, state: bg.dataset.state, items, barBelowQuit: bar.top >= quit.bottom - 1, last: document.body.lastElementChild === bg || [...document.body.querySelectorAll('*')].filter(e => e.getBoundingClientRect().height > 0).every(e => e.getBoundingClientRect().bottom <= bar.bottom + 1 || bg.contains(e)) };
    });
    const st = await waitFor(async () => { const s = await withPopup(app, read); return s && !s.hidden && s.items.length ? s : null; }, 20000, 300);
    log('bar:', JSON.stringify(st && { text: st.text, state: st.state, items: st.items.map(i => i.text.slice(0, 60)) }));
    check(st && st.text === 'Metadata: Requires Attention — an earlier import may be incomplete', 'status bar: Requires Attention, earlier import may be incomplete');
    check(st && st.state === 'attention', 'status bar in its attention state');
    check(st && st.barBelowQuit && st.last, 'the metadata status bar is at the bottom of the companion (below Quit AutoIngest)');
    const item = st && st.items.find(i => i.text.startsWith(EVENT));
    check(!!item && /quit before it finished/.test(item.text) && /Run Metadata Audit for this event before dismissing\./.test(item.text) && item.button, 'details name the event, give the remedy and offer the explicit dismissal');
    check(!!item && item.buttonText === 'Dismiss notice', `dismissal reads "Dismiss notice" (${item && item.buttonText})`);
    check(st && !JSON.stringify(st.items).includes('Audit done') && !/audit (passed|complete)/i.test(JSON.stringify(st.items)), 'nothing claims an audit was done or passed');
    const item2 = st && st.items.find(i => i.text.startsWith(EVENT2));
    check(!!item2 && /3 files failed/.test(item2.text) && /will not be retried/.test(item2.text) && /before dismissing/.test(item2.text) && item2.buttonText === 'Dismiss notice', 'a batch that finished with failures is reported with its own reason and the same dismissal');
    check(st && !JSON.stringify(st).includes(work), 'no path in the popup');

    // Opening Metadata Management from the bar does not clear it.
    await withPopup(app, (page) => page.evaluate(() => { document.getElementById('bg-bar').click(); return true; }));
    await sleep(1500);
    const st2 = await waitFor(async () => { const s = await withPopup(app, read); return s && !s.hidden ? s : null; }, 20000, 300);
    check(st2 && st2.state === 'attention' && st2.items.some(i => i.text.startsWith(EVENT)) && st2.items.some(i => i.text.startsWith(EVENT2)), 'still shown after opening Metadata Management');
    check(fs.existsSync(path.join(markerDir, 'crashed-batch-1.json')) && fs.existsSync(path.join(markerDir, 'failed-batch-2.json')), 'markers still on disk after opening Metadata Management');

    // Dismissing one leaves the other (each needs its own acknowledgement).
    await withPopup(app, (page) => page.evaluate((ev) => { const li = [...document.querySelectorAll('#bg-list li')].find(l => l.textContent.startsWith(ev)); const b = li && li.querySelector('.bg-dismiss'); if (b) b.click(); return !!b; }, EVENT2));
    const st2b = await waitFor(async () => { const s = await withPopup(app, read); return s && !s.hidden && !s.items.some(i => i.text.startsWith(EVENT2)) ? s : null; }, 20000, 300);
    check(!!st2b && st2b.state === 'attention' && st2b.items.some(i => i.text.startsWith(EVENT)), 'dismissing one notice leaves the other at Requires Attention');
    check(!fs.existsSync(path.join(markerDir, 'failed-batch-2.json')) && fs.existsSync(path.join(markerDir, 'crashed-batch-1.json')), 'only the dismissed marker removed');

    // The explicit dismissal clears it.
    await withPopup(app, (page) => page.evaluate(() => { const b = document.querySelector('#bg-list .bg-dismiss'); if (b) b.click(); return !!b; }));
    // With no other metadata this session the whole bar hides (its stale list stays in the hidden DOM).
    const st3 = await waitFor(async () => { const s = await withPopup(app, read); return s && (s.hidden || !(s.items || []).some(i => i.text.startsWith(EVENT))) ? s : null; }, 20000, 300);
    check(!!st3, 'dismissed from the details');
    check(st3 && (st3.hidden || st3.text !== 'Metadata: Requires Attention — an earlier import may be incomplete'), `bar no longer reports it (${st3 && (st3.hidden ? 'bar hidden: nothing else to show' : st3.text)})`);
    check(!fs.existsSync(path.join(markerDir, 'crashed-batch-1.json')), 'marker removed');
  } catch (err) {
    failures++; log('FAIL — unexpected error:', String(err && err.message).split('\n')[0]);
  } finally {
    try { if (app) await Promise.race([app.close(), sleep(15000)]); } catch { /* */ }
    check(H.removeTestKeychainItem(iso, kcBefore), 'test Keychain item absent after the run');
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  log(failures ? `${failures} FAILURE(S)` : 'ALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})();

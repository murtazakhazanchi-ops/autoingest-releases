'use strict';
// LIVE (card lifecycle audit): event-driven card detection with interval-polling fallback, on REAL mounts.
//
// A disposable ExFAT disk image (synthetic JPEG + RAW under DCIM) is attached under /Volumes, detached and
// re-attached three times while the isolated app runs. The mount-table watcher only ever triggers an earlier
// poll; the drive listing itself stays the drivelist stub (written the moment the volume mounts / unmounts,
// as the real listing would change), so recognition still goes through the app's normal poll path.
// Measured: insert → card listed, remove → card gone. The interval poll alone is up to 5 s (mean ≈ 2.5 s).
//
// Isolation (test/support/liveTestHarness.js): test-only identity and Keychain item, temp profile, drivelist
// stub, external-Quit guard; synthetic files only; no real card is touched (no import, no cleanup).
// Run: node test/cardMountWatchLive.test.js        AI_WATCH_ROOT=<other checkout> measures that build instead

const { _electron: electron } = require('playwright-core');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const H = require('./support/liveTestHarness');
const { sleep, fakeDrive, createHelpers, noiseJpeg } = require('./support/eventDumpLiveHelpers');

const PROJECT_ROOT = path.resolve(process.env.AI_WATCH_ROOT || path.join(__dirname, '..'));
const ELECTRON_BIN = require(path.join(__dirname, '..', 'node_modules', 'electron'));
const CYCLES = Number(process.env.AI_WATCH_CYCLES || 3);
const { diag, passSplash } = createHelpers({ projectRoot: PROJECT_ROOT });

let failures = 0;
const log = (...a) => console.log('[mountwatch-live]', ...a);
const check = (c, m) => { if (c) log('PASS —', m); else { failures++; log('FAIL —', m); } };
const J = (x) => JSON.stringify(x);
const hdi = (...a) => execFileSync('hdiutil', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

(async () => {
  const work = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-mountwatch-')));
  const ud = path.join(work, 'userData');
  const iso = H.prepareIsolatedApp({ tag: 'mountwatch', work, projectRoot: PROJECT_ROOT });
  const prodBefore = H.prodKeychainSnapshot();
  const testKcBefore = H.keychainHas(iso.keychainItem);
  const label = `AIWATCH${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const img = path.join(work, `${label}.dmg`);
  const mnt = path.join('/Volumes', label);
  let app = null, attached = false;
  const setDrives = (on) => fs.writeFileSync(iso.drivesFile, J(on ? [fakeDrive(mnt, label)] : []));
  // Playwright occasionally reports "Resulting promise was garbage collected" for a main-process evaluate: retry it.
  const diagOf = async () => { for (let i = 0; ; i++) { try { return await diag(app); } catch (e) { if (i >= 5 || !/garbage collected/.test(String(e && e.message))) throw e; await sleep(50); } } };
  const listed = async () => ((await diagOf()).snapshot?.sources || []).some(s => s.label === label);
  const timeUntil = async (want, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if ((await listed()) === want) return Date.now() - t0; await sleep(50); }
    return null;
  };
  try {
    // the disposable card: populated once at a private mount point, then detached
    hdi('create', '-size', '40m', '-fs', 'ExFAT', '-volname', label, img);
    const prep = path.join(work, 'prep');
    fs.mkdirSync(prep);
    hdi('attach', '-nobrowse', '-mountpoint', prep, img);
    const dcim = path.join(prep, 'DCIM', '100CANON');
    await fsp.mkdir(dcim, { recursive: true });
    for (let i = 0; i < 6; i++) {
      await fsp.writeFile(path.join(dcim, `WAT_${i}.JPG`), await noiseJpeg(path.join(__dirname, '..'), 64, 64));
      await fsp.writeFile(path.join(dcim, `WAT_${i}.CR3`), crypto.randomBytes(2048));
    }
    hdi('detach', prep);

    app = await electron.launch({ executablePath: ELECTRON_BIN, args: [...iso.args, '--user-data-dir=' + ud, '--no-sandbox'], cwd: PROJECT_ROOT, env: iso.env(ud), timeout: 60000 });
    await H.verifyIsolation(app, iso, ud);
    await passSplash(app);
    await sleep(3000);
    const mon = (await diagOf()).monitor || {};
    log('monitor', J({ running: mon.running, watchingMounts: mon.watchingMounts }));
    if (!process.env.AI_WATCH_ROOT) check(mon.running && mon.watchingMounts === true, 'the source monitor is running and watching the mount table');

    const ins = [], rem = [];
    for (let c = 1; c <= CYCLES; c++) {
      // Random phase against the 5 s interval, so a lucky interval tick cannot pass for the watcher.
      await sleep(1000 + Math.floor(Math.random() * 4000));
      hdi('attach', '-nobrowse', img);
      attached = true;
      setDrives(true);
      const tIn = await timeUntil(true);
      ins.push(tIn);
      await sleep(1000 + Math.floor(Math.random() * 4000));
      hdi('detach', mnt);
      attached = false;
      setDrives(false);
      const tOut = await timeUntil(false);
      rem.push(tOut);
      log(`cycle ${c}: insert → listed ${tIn} ms, remove → gone ${tOut} ms`);
    }
    const max = (a) => Math.max(...a.map(v => (v == null ? Infinity : v)));
    log('summary', J({ insertMs: ins, removeMs: rem }));
    if (!process.env.AI_WATCH_ROOT) {
      check(ins.every(v => v != null) && rem.every(v => v != null), 'every insert and removal was recognized');
      check(max(ins) <= 2500, `insert recognized within the early polls, every cycle (max ${max(ins)} ms)`);
      check(max(rem) <= 2500, `removal recognized within the early polls, every cycle (max ${max(rem)} ms)`);
    }
    const errs = fs.readFileSync(path.join(ud, 'app.log'), 'utf8').split('\n').filter(l => /mount watch unavailable|poll error/.test(l));
    check(errs.length === 0, `no watcher or poll errors in the app log (${errs.length})`);
  } catch (err) {
    failures++;
    log('FAIL — unexpected error:', err && err.stack || err);
  } finally {
    try { if (app) await Promise.race([app.close(), sleep(15000)]); } catch { /* */ }
    try { if (app && app.process() && app.process().exitCode === null) app.process().kill('SIGKILL'); } catch { /* */ }
    if (attached) { try { hdi('detach', mnt); } catch { log('could not detach the disposable volume — detach it by hand'); } }
    check(!fs.existsSync(mnt), 'the disposable volume is detached');
    check(J(H.prodKeychainSnapshot()) === J(prodBefore), 'production Keychain items unchanged (presence only)');
    check(H.removeTestKeychainItem(iso, testKcBefore), 'test Keychain item absent after the run');
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  log(failures ? `${failures} FAILURE(S)` : 'ALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})();

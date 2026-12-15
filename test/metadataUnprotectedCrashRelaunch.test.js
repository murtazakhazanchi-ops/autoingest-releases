'use strict';
// RC.16 safety gate: a metadata batch whose crash-recovery record could NOT be saved, killed mid-batch
// (real SIGKILL), must be reported at the next launch — warning + companion status — never silently
// forgotten, never reported as complete or protected, and cleared only by an explicit dismissal.
//
// Requires playwright-core (see test/metadataPipelineLive.test.js for install notes).
// Run: node test/metadataUnprotectedCrashRelaunch.test.js

const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

// The checkout this test lives in (it used to name one fixed checkout, so other worktrees silently tested it).
const PROJECT_ROOT = path.resolve(__dirname, '..');

function log(...args) { console.log('[unprot-crash]', ...args); }
let failures = 0;
function check(cond, msg) {
  if (cond) { log('PASS —', msg); }
  else { failures++; log('FAIL —', msg); }
}

async function mkTmp(prefix) { return fsp.mkdtemp(path.join(os.tmpdir(), prefix)); }
async function rawFile(p) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, Buffer.from('not-a-real-raw-file-just-bytes'));
}

// Isolated like every live test: test identity, temp profile, stubbed drive list, quit guard.
const H = require('./support/liveTestHarness');
const ISO_WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-unprot-iso-')));
const iso = H.prepareIsolatedApp({ tag: 'unprotcrash', work: ISO_WORK, projectRoot: PROJECT_ROOT });
const testKcBefore = H.keychainHas(iso.keychainItem);
const ELECTRON_BIN = require(path.join(PROJECT_ROOT, 'node_modules', 'electron'));

async function launchApp(userDataDir) {
  const app = await electron.launch({
    executablePath: ELECTRON_BIN,
    args: [...iso.args, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
    cwd: PROJECT_ROOT, env: iso.env(userDataDir),
    timeout: 60000,
  });
  await H.verifyIsolation(app, iso, userDataDir);
  app.process().stdout.on('data', (d) => process.stdout.write('[main-stdout] ' + d));
  app.process().stderr.on('data', (d) => process.stdout.write('[main-stderr] ' + d));
  // The app's own modules (same module cache as main.js).
  await app.evaluate(({}, root) => { global.__aiReq = process.getBuiltinModule('module').createRequire(root + '/main/main.js'); }, PROJECT_ROOT);
  return app;
}

(async () => {
  const userDataDir = await mkTmp('ai-crash-userdata-');
  const archiveRoot = await mkTmp('ai-crash-archive-');
  const sourceDir = await mkTmp('ai-crash-source-');
  log('userDataDir =', userDataDir);
  log('archiveRoot =', archiveRoot);

  // ── Phase 1: launch, start a real metadata batch, kill mid-flight ────────────
  let electronApp = await launchApp(userDataDir);
  electronApp.on('close', () => log('phase 1 app CLOSED'));
  let window = await electronApp.firstWindow({ timeout: 60000 });
  await window.waitForLoadState('domcontentloaded');

  await window.waitForTimeout(1500);
  const splashState = await window.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return el && el.style.display !== 'none'; };
    return { welcome: vis('splashWelcome'), select: vis('splashSelect'), create: vis('splashCreate') };
  }).catch(() => ({}));
  log('splash state:', JSON.stringify(splashState));

  const mainWindowPromise = electronApp.waitForEvent('window', { timeout: 30000 });
  if (splashState.create) {
    await window.fill('#splashInputName', 'Crash Test Operator');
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
      await window.fill('#splashInputName', 'Crash Test Operator');
      await window.fill('#splashInputRole', 'QA');
      await window.click('#splashCreateStartBtn');
    }
  } else if (splashState.welcome) {
    await window.click('#splashContinueBtn');
  }
  window = await mainWindowPromise;
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(1500);

  await window.evaluate(async (root) => window.api.setMainArchiveRoot(root), archiveRoot);
  await window.waitForTimeout(300);

  const evDir = path.join(archiveRoot, 'CollCrash', '1448-01-01 _01-Waaz-Hall A-Mumbai');
  const evJsonData = {
    version: 1, hijriDate: '1448-01-01', sequence: 1, eventName: 'Waaz',
    components: [{ location: 'Hall A', city: 'Mumbai', country: 'India', types: ['Majlis'], folderName: null }],
  };
  await window.evaluate(async ({ dir, data }) => window.api.writeEventJson(dir, data), { dir: evDir, data: evJsonData });

  // 40 real files — enough that MAX_CONCURRENCY=2 write queue has a genuine
  // multi-second window where some files are done, some mid-write, some never started.
  const N = 40;
  const fileJobs = [];
  for (let i = 0; i < N; i++) {
    const src = path.join(sourceDir, `img_${i}.cr2`);
    await rawFile(src);
    fileJobs.push({ src, dest: path.join(evDir, 'Jane Doe', `img_${i}.cr2`) });
  }

  // The recovery record cannot be saved for this batch (e.g. a full startup disk); record warnings instead of showing them.
  await electronApp.evaluate(({ dialog }) => {
    global.__aiDialogs = [];
    dialog.showMessageBox = async (o) => { global.__aiDialogs.push(o.message); return { response: 0 }; };
    const qs = global.__aiReq('./metadataQueueStore');
    qs.writeManifestOnce = async () => { const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; };
  });

  // Fire-and-forget from the driver's perspective: commitImportTransaction's own
  // metadata batch (applyBatch) runs asynchronously after the copy resolves, so we
  // don't await the metadata portion — we just need the copy+enqueue to happen,
  // then kill while ExifTool is actively working through the queue.
  const commitPromise = window.evaluate(async ({ jobs, eventJsonPath, ctx }) => {
    return window.api.commitImportTransaction(jobs, eventJsonPath, ctx);
  }, {
    jobs: fileJobs, eventJsonPath: evDir,
    ctx: { groups: [], photographer: 'Jane Doe', liveComps: null, subEventNames: null, collName: 'CollCrash', source: 'crash-e2e-test', importedBy: 'Crash Test Operator' },
  });

  // Give the copy time to finish and metadata writing to genuinely be in flight.
  await window.waitForTimeout(1200);
  const before = await electronApp.evaluate(() => ({ dialogs: global.__aiDialogs, q: global.__aiReq('./exifService').queueSummary() }));
  check(before.dialogs.includes('Metadata recovery record could not be saved'), 'warning shown when the record could not be saved');
  check(before.q.unprotectedActive === 1, 'the writing batch is reported as unprotected');
  const markers = fs.readdirSync(path.join(userDataDir, 'metadata-queue', 'unprotected')).filter(n => n.endsWith('.json'));
  check(markers.length === 1, `durable unprotected marker written (${markers.length})`);

  const pid = electronApp.process().pid;
  log('killing real OS process, pid =', pid);
  process.kill(pid, 'SIGKILL');
  await commitPromise.catch(() => {}); // the IPC call itself will reject/hang — ignore.
  await new Promise((resolve) => {
    electronApp.process().once('exit', resolve);
    setTimeout(resolve, 5000); // safety timeout in case 'exit' doesn't fire cleanly
  });
  log('phase 1 process confirmed dead');

  // Snapshot: how many sidecars exist right after the kill (some subset — proves
  // the kill genuinely landed mid-batch, not before-any-write or after-all-writes).
  let sidecarsAfterKill = 0;
  for (let i = 0; i < N; i++) {
    const sidecar = path.join(evDir, 'Jane Doe', `img_${i}.xmp`);
    if (fs.existsSync(sidecar)) sidecarsAfterKill++;
  }
  log(`sidecars present immediately after kill: ${sidecarsAfterKill}/${N}`);
  check(sidecarsAfterKill > 0 && sidecarsAfterKill < N, `kill landed genuinely mid-batch (0 < ${sidecarsAfterKill} < ${N})`);

  // ── Phase 2: relaunch; the interrupted, unprotected batch must be reported ──
  const app2 = await launchApp(userDataDir);
  await app2.firstWindow({ timeout: 60000 });
  await app2.evaluate(({ dialog }) => {
    global.__aiDialogs = [];
    dialog.showMessageBox = async (o) => { global.__aiDialogs.push(o.message); return { response: 0 }; };
  });
  await new Promise(r => setTimeout(r, 8000)); // startup reporting runs 3 s after ready
  const after = await app2.evaluate(() => ({ dialogs: global.__aiDialogs, q: global.__aiReq('./exifService').queueSummary() }));
  log('after relaunch:', JSON.stringify({ dialogs: after.dialogs, interrupted: after.q.interruptedUnprotected }));
  check(after.dialogs.includes('Metadata may be incomplete for an earlier import'), 'relaunch shows the "metadata may be incomplete" warning');
  check(after.q.interruptedUnprotected.length === 1, 'the interrupted batch is reported (companion status bar source)');
  check(after.q.interruptedUnprotected[0] && after.q.interruptedUnprotected[0].eventId === path.basename(evDir), 'it names the event');
  check(!JSON.stringify(after.q).includes(archiveRoot), 'no path in the status');
  let ev = {};
  try { ev = JSON.parse(await fsp.readFile(path.join(evDir, 'event.json'), 'utf8')); } catch { /* none */ }
  check(!(ev.metadataState && ev.metadataState.state === 'metadata-complete'), `event.json is never reported metadata-complete (${ev.metadataState && ev.metadataState.state})`);
  let sidecars = 0;
  for (let i = 0; i < N; i++) if (fs.existsSync(path.join(evDir, 'Jane Doe', `img_${i}.xmp`))) sidecars++;
  check(sidecars === sidecarsAfterKill, `nothing pretends to resume it (${sidecars} sidecars, ${sidecarsAfterKill} at the kill)`);
  // a later successful batch does not clear it
  const N2 = 3; const jobs2 = [];
  for (let i = 0; i < N2; i++) { const s = path.join(sourceDir, `ok_${i}.cr2`); await rawFile(s); jobs2.push({ src: s, dest: path.join(evDir, 'Jane Doe', `ok_${i}.cr2`) }); }
  // run the second batch directly through the one metadata queue (a successful batch, record saved)
  await app2.evaluate(({}, { jobs }) => new Promise((resolve) => {
    const ex = global.__aiReq('./exifService');
    const fs2 = process.getBuiltinModule('fs'); const pth = process.getBuiltinModule('path');
    for (const j of jobs) { fs2.mkdirSync(pth.dirname(j.dest), { recursive: true }); fs2.copyFileSync(j.src, j.dest); }
    ex.applyBatch(`ok-${Date.now()}`, jobs, { photographer: 'Jane Doe', groups: [], hijriDate: '1448-01-01', eventDescription: 'Waaz', diskComponents: [{ location: 'Hall A', city: 'Mumbai', country: 'India', types: ['Majlis'], folderName: null }] },
      (p) => { if (p.event === 'batch_complete') resolve(true); });
  }), { jobs: jobs2 });
  const afterOk = await app2.evaluate(() => global.__aiReq('./exifService').queueSummary());
  check(afterOk.interruptedUnprotected.length === 1, 'a later successful batch does not clear the notice');
  // explicit dismissal clears it, durably
  const dismissed = await app2.evaluate(({}, id) => global.__aiReq('./exifService').dismissInterruptedUnprotected(id), after.q.interruptedUnprotected[0].batchId);
  check(dismissed === true, 'dismissed by the explicit action');
  await app2.close().catch(() => {});
  await new Promise(r => setTimeout(r, 1500));

  // ── Phase 3: relaunch again — nothing reported any more ──
  const app3 = await launchApp(userDataDir);
  await app3.firstWindow({ timeout: 60000 });
  await app3.evaluate(({ dialog }) => { global.__aiDialogs = []; dialog.showMessageBox = async (o) => { global.__aiDialogs.push(o.message); return { response: 0 }; }; });
  await new Promise(r => setTimeout(r, 8000));
  const third = await app3.evaluate(() => ({ dialogs: global.__aiDialogs, q: global.__aiReq('./exifService').queueSummary() }));
  check(third.q.interruptedUnprotected.length === 0 && !third.dialogs.length, 'after dismissal the next launch reports nothing');

  await app3.close().catch(() => {});
  check(H.quitGuardSummary(iso).endedWithoutExit === 1, 'exactly one launch ended without exiting (the intended SIGKILL)');
  check(H.removeTestKeychainItem(iso, testKcBefore), 'test Keychain item absent after the run');
  log('=== SUMMARY:', failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`, '===');
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('[unprot-crash] FATAL:', err);
  process.exit(1);
});

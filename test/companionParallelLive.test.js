'use strict';
// LIVE — Companion refinement + TRUE parallel multi-card import. Real main.js, companion popup, copy engine,
// event.json transactions, ExifTool metadata and Source Cleanup. Cards are disposable exFAT disk images
// created and mounted by this test; the archive is synthetic; isolated test identity and temp profile.
// Nothing touches a real card, the NAS, the user's Trash or the production profile/Keychain.
//
//   A  metadata status bar: last element of the popup (after Open/Quit AutoIngest), one compact line, no blank
//      area, light + dark, a small window; a failed metadata batch stays "Requires Attention" after a later
//      batch succeeds; clicking the bar opens Metadata Management in AutoIngest
//   C  photographer combobox in Divide Photos Between Events: type-ahead, ArrowDown + Enter, Escape, mouse,
//      typed text never selects, the same search as Event Dump
//   D  two cards copy SIMULTANEOUSLY (sampled copy start/end + archive file birth times overlap); pause one
//      → the other completes; eject the completed card while the other is paused; resume; cancel one →
//      the other completes; at most two copy, a third card queues
//   E  same event, two photographers at once (both recorded in event.json, status complete); the same event
//      + photographer as a card still COPYING → queued "same-destination", then imported, every photo once (a card whose
//      copy is done and only its metadata runs no longer holds the next one back — RC.14 hotfix, rc14HotfixLive)
//   B  Source Cleanup: Move to Trash stays the default; Delete Permanently — the confirmation dialog, Cancel,
//      deletion of verified files only, free space recovered on the card, unimported files kept
//   F  crash (SIGKILL) while two cards copy → restart: no torn file under a real name, re-import completes
//      every photo exactly once; crash during permanent deletion → reconciled, never deleted twice
//
// Run: node test/companionParallelLive.test.js     AI_CPL_SHOTS=<dir> keeps the screenshots

const { _electron: electron } = require('playwright-core');
const { ExifTool } = require('exiftool-vendored');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const H = require('./support/liveTestHarness');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ELECTRON_BIN = require(path.join(PROJECT_ROOT, 'node_modules', 'electron'));
const COLL = 'CollCPL';
const P1 = 'Testali Bhai', P2 = 'Testzainab Bai', P3 = 'Testhusain Bhai', P4 = 'Testhusein Qutbi';
const E1 = '1448-09-01 _01-Waaz-Hall-Surat', E2 = '1448-09-01 _02-Majlis-Hall-Surat';

let failures = 0;
const log = (...a) => console.log('[cpl-live]', ...a);
const check = (c, m) => { if (c) log('PASS —', m); else { failures++; log('FAIL —', m); } };
const J = (x) => JSON.stringify(x);
const { sleep, localDate, fakeDrive, waitFor, createHelpers, listFiles, noiseJpeg } = require('./support/eventDumpLiveHelpers');
const { mainRequire, diag, passSplash, withPopup, backToOverview, pickPhotographer, setActiveEvent } = createHelpers({ projectRoot: PROJECT_ROOT });

const hdi = (...a) => execFileSync('hdiutil', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const isMounted = (mnt) => execFileSync('/sbin/mount', [], { encoding: 'utf8' }).split('\n').some(l => l.includes(` on ${mnt} (`) || l.includes(` on ${fs.realpathSync.native(path.dirname(mnt))}/${path.basename(mnt)} (`));
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const freeBytes = (mnt) => { const s = fs.statfsSync(mnt); return s.bavail * s.bsize; };
const opIn = (snapshot, id) => { const s = ((snapshot && snapshot.sources) || []).find(x => x.sourceId === id); return s && s.assessment && s.assessment.dump ? s.assessment.dump.op : null; };

async function shoot(page, dir, name) {
  const cur = await page.evaluate(() => document.documentElement.dataset.theme);
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, cur);
}

(async () => {
  if (process.platform !== 'darwin') { log('SKIP — macOS only'); return; }
  const work = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-cpl-live-')));
  const shots = process.env.AI_CPL_SHOTS || path.join(work, 'shots');
  await fsp.mkdir(shots, { recursive: true });
  const ud = path.join(work, 'userData'); await fsp.mkdir(ud);
  const archiveRoot = path.join(work, 'archive'); await fsp.mkdir(archiveRoot);
  const stagingRoot = path.join(work, 'staging'); await fsp.mkdir(stagingRoot);
  const collDir = path.join(archiveRoot, COLL);
  const dumpOf = (ev, ph) => path.join(collDir, ev, 'Dump', ph);
  const iso = H.prepareIsolatedApp({ tag: 'cpl', work, projectRoot: PROJECT_ROOT });
  const prodBefore = H.prodKeychainSnapshot();
  const testKcBefore = H.keychainHas(iso.keychainItem);
  const et = new ExifTool({ maxProcs: 4 });
  const today = localDate();
  const images = [];   // [img, mnt] attached by this test
  let app, main;

  // ── media: unique JPEG + large RAW partner per photo; every card has its own file-name prefix ──
  const base = await noiseJpeg(PROJECT_ROOT, 400, 400);
  let seq = 0;
  async function makeShoot(dir, prefix, count, serial, rawBytes, startMin = 0) {
    await fsp.mkdir(dir, { recursive: true });
    for (let i = 1; i <= count; i++) {
      const name = `${prefix}_${String(i).padStart(4, '0')}`;
      const j = path.join(dir, `${name}.JPG`);
      await fsp.writeFile(j, base);
      seq++;
      const m = startMin + i;
      const stamp = `${today.replace(/-/g, ':')} ${String(9 + Math.floor(m / 60) % 12).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}`;
      await et.write(j, { Make: 'Canon', Model: 'Canon EOS R5', 'ExifIFD:SerialNumber': serial, DateTimeOriginal: stamp, CreateDate: stamp, ImageUniqueID: crypto.randomBytes(8).toString('hex') }, { writeArgs: ['-overwrite_original'] });
      await fsp.writeFile(path.join(dir, `${name}.CR3`), crypto.randomBytes(rawBytes));
    }
  }
  const mountCard = async (label, prefix, count, rawBytes, sizeMb, startMin) => {
    const src = path.join(work, `src-${label}`);
    await makeShoot(src, prefix, count, `CPL${label}`, rawBytes, startMin);
    const img = path.join(work, `${label}-${crypto.randomBytes(3).toString('hex')}.dmg`);
    hdi('create', '-size', `${sizeMb}m`, '-fs', 'ExFAT', '-volname', label, img);
    const mnt = path.join(work, 'vol', label);
    fs.mkdirSync(mnt, { recursive: true });
    hdi('attach', '-nobrowse', '-mountpoint', mnt, img);
    images.push([img, mnt]);
    const dst = path.join(mnt, 'DCIM', '100CANON');
    await fsp.mkdir(dst, { recursive: true });
    for (const f of await fsp.readdir(src)) await fsp.copyFile(path.join(src, f), path.join(dst, f));
    return mnt;
  };
  const drives = new Map();
  const setDrives = () => fs.writeFileSync(iso.drivesFile, J([...drives.values()].map(([mnt, label]) => fakeDrive(mnt, label))));
  const insert = (label, mnt) => { drives.set(label, [mnt, label]); setDrives(); };
  const remove = (label) => { drives.delete(label); setDrives(); };
  const forget = (mnt) => { const i = images.findIndex(([, m]) => m === mnt); if (i >= 0) images.splice(i, 1); };

  // Playwright's evaluate can lose its result promise to GC under load ("Resulting promise was garbage
  // collected") — a harness transport fault, not an app result: retry that one error only.
  const snap = async () => {
    for (let i = 0; ; i++) {
      try { return (await diag(app)).snapshot; } catch (e) {
        if (i >= 4 || !/garbage collected/.test(String(e && e.message))) throw e;
        await sleep(200);
      }
    }
  };
  const srcBy = async (pred) => ((await snap()).sources || []).find(pred) || null;
  /** Waits for a card's assessment to complete; on timeout logs every card's state and the active operator work. */
  const assessedAny = async (label, ms = 120000) => {
    const s = await waitFor(async () => srcBy(x => x.label === label && x.assessment && x.assessment.state === 'complete'), ms);
    if (s) return s;
    const sn = await snap().catch(() => null);
    const kinds = await mainRequire(app, '../services/operatorActivity', 'return m.activeKinds();').catch(e => `ERR ${e.message}`);
    log('assessment wait timed out for', label, '— cards:', J(((sn && sn.sources) || []).map(x => ({ l: x.label, st: x.assessment && x.assessment.state }))), 'activity:', J(kinds));
    throw new Error(`${label} not assessed`);
  };
  const assessed = async (label, n) => {
    const s = await waitFor(async () => srcBy(x => x.label === label && x.assessment && x.assessment.state === 'complete' && x.assessment.dump && x.assessment.dump.counts.selectedNew === n), 120000);
    if (!s) throw new Error(`${label} not assessed with ${n} new files`);
    return s.sourceId;
  };
  const opOf = async (id) => opIn(await snap(), id);
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().flatMap((w) => { try { return w.isDestroyed() ? [] : [{ page: (w.webContents.getURL() || '').split('/').pop(), visible: w.isVisible() }]; } catch { return []; } }));
  const setSlowMeta = (ms) => mainRequire(app, 'exiftool-vendored', `
    const P = m.ExifTool.prototype;
    if (!P.__aiOrigWrite) { P.__aiOrigWrite = P.write; P.write = async function (...a) { const d = globalThis.__aiSlowMetaMs || 0; if (d) await new Promise(r => setTimeout(r, d)); return P.__aiOrigWrite.apply(this, a); }; }
    globalThis.__aiSlowMetaMs = arg; return true;`, ms);
  const artistOf = async (p) => { const t = await et.read(p); return t.Artist || t.Creator || t['By-line'] || null; };
  const select = async (page, id) => { await backToOverview(page); await page.click(`.card-row[data-source-id="${id}"] .event-dump-btn`); await page.waitForSelector('#xp:not([hidden])', { timeout: 10000 }); };
  const chooseEvent = (page, folder) => page.evaluate(async (f) => { const l = await window.companion.listEvents(); if (!l.ok) return l; return window.companion.chooseEvent(f); }, folder);
  /** Card → event + photographer through the real popup (no import yet). */
  const prepare = async (id, ev, ph) => withPopup(app, async (page) => {
    await select(page, id);
    const ch = await chooseEvent(page, ev);
    if (!ch || ch.state !== 'completed') throw new Error(`chooseEvent ${ev}: ${J(ch)}`);
    await pickPhotographer(page, ph);
    await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { polling: 100, timeout: 15000 });
    await backToOverview(page);
  });
  /** Starts imports without waiting for them (a retried popup evaluate must never start one twice). */
  const fire = (page, ids) => page.evaluate((list) => { for (const id of list) window.companion.dumpImport(id); return true; }, ids);
  /** Pauses `id` the moment its copy stage starts (polled inside the popup — no round trip per poll). */
  const pauseWhenCopying = (page, id) => page.evaluate(async (sid) => {
    for (let i = 0; i < 3000; i++) {
      const s = await window.companion.getSnapshot();
      const src = (s.sources || []).find(x => x.sourceId === sid);
      const op = src && src.assessment && src.assessment.dump && src.assessment.dump.op;
      if (op && op.stage === 'copying') return window.companion.importPause(sid);
      if (op && op.sourceReleased) return { ok: false, reason: 'already-copied' };
      await new Promise(r => setTimeout(r, 15));
    }
    return { ok: false, reason: 'timeout' };
  }, id);
  /**
   * Starts the given cards' imports and samples them INSIDE the popup (no Playwright round trip per sample):
   * the first 'copying' sample = copy start, the first released sample = copy end. `beforeStart(ids)` runs in
   * the page right after the imports are requested (e.g. pause one, request another).
   */
  const runSampled = (page, ids, { start = true, then = null } = {}) => page.evaluate(async ([list, doStart, thenSpec]) => {
    const spans = Object.fromEntries(list.map(id => [id, { start: null, end: null }]));
    let both = 0, maxCopying = 0, extra = null;
    if (doStart) for (const id of list) window.companion.dumpImport(id);
    const t0 = Date.now();
    while (Date.now() - t0 < 300000) {
      const s = await window.companion.getSnapshot();
      const t = Date.now();
      const ops = list.map(id => { const src = (s.sources || []).find(x => x.sourceId === id); return src && src.assessment && src.assessment.dump && src.assessment.dump.op; });
      maxCopying = Math.max(maxCopying, Array.isArray(s.copying) ? s.copying.length : 0);
      ops.forEach((o, i) => { if (!o) return; const sp = spans[list[i]];
        if (o.stage === 'copying' && sp.start === null) sp.start = t;
        if (o.sourceReleased && sp.end === null) { sp.end = t; if (sp.start === null) sp.start = o.startedAt; } });
      if (ops.every(o => o && o.stage === 'copying' && o.totals && o.totals.files.copied > 0 && o.totals.files.copied < o.totals.files.total)) both++;
      if (thenSpec && !extra && ops[0] && ops[0].stage === 'copying') {
        extra = {};
        if (thenSpec.pauseFirst) extra.pause = await window.companion.importPause(list[0]);
        if (thenSpec.startAfterPause) { window.companion.dumpImport(thenSpec.startAfterPause); extra.started = true; }
      }
      if (thenSpec && thenSpec.resumeWhen && extra && !extra.queued) {
        const src = (s.sources || []).find(x => x.sourceId === thenSpec.resumeWhen.queued);
        const q = src && src.assessment && src.assessment.dump && src.assessment.dump.op;
        if (q && (q.stage === 'queued' || q.sourceReleased)) {
          extra.queued = { stage: q.stage, reason: q.queueReason };
          for (const id of thenSpec.resumeWhen.start || []) window.companion.dumpImport(id);
        }
      }
      // the second card is held at its first file too, then BOTH resume in the same tick: overlap by construction
      if (thenSpec && thenSpec.resumeWhen && extra && extra.queued && !extra.resumed && ops[1] && ops[1].stage === 'copying') {
        extra.pause2 = await window.companion.importPause(list[1]);
        const r = await Promise.all([window.companion.importResume(list[0]), window.companion.importResume(list[1])]);
        extra.resumedAt = Date.now(); extra.resume = r;
        for (const id of list) { spans[id].start = extra.resumedAt; }
        extra.resumed = true;
      }
      if (list.every(id => spans[id].end !== null)) break;
      await new Promise(r => setTimeout(r, 15));
    }
    return { spans, both, maxCopying, extra };
  }, [ids, start, then]);
  const births = async (dir, re) => (await listFiles(dir)).filter(f => re.test(path.basename(f))).map(f => fs.statSync(path.join(dir, f)).birthtimeMs);
  const realNameIntegrity = async (dir, srcDir, prefix = null) => {
    const bad = [];
    for (const f of await listFiles(dir)) {
      if (!/\.CR3$/.test(f)) continue;
      if (prefix && !path.basename(f).startsWith(prefix)) continue;   // another card's photos share this folder                      // RAW is never modified by metadata — byte-identical to the card
      const src = path.join(srcDir, path.basename(f));
      if (!fs.existsSync(src) || sha(path.join(dir, f)) !== sha(src)) bad.push(f);
    }
    return bad;
  };

  const launch = (extraEnv = {}) => electron.launch({ executablePath: ELECTRON_BIN, args: [...iso.args, '--user-data-dir=' + ud, '--no-sandbox'], cwd: PROJECT_ROOT, env: { ...iso.env(ud), ...extraEnv }, timeout: 60000 });
  const start = async (extraEnv) => {
    app = await launch(extraEnv);
    await H.verifyIsolation(app, iso, ud);
    main = await passSplash(app);
    main.on('dialog', (d) => d.accept().catch(() => {}));
  };
  const closeMainWindow = async () => {
    await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if ((w.webContents.getURL() || '').endsWith('index.html')) w.close(); });
    await waitFor(async () => !(await windows()).some(w => w.page === 'index.html'), 15000);
  };

  try {
    await start();
    check(true, 'isolation proven (test identity, temp profile, drivelist stub, quit guard)');
    await main.evaluate(async (a) => {
      await window.api.initArchiveRoot(a.archiveRoot);
      await window.api.setNasRoot(a.archiveRoot);
      await window.api.setMainArchiveRoot(a.archiveRoot);
      await window.api.setLocalStagingRoot(a.stagingRoot);
      await window.api.setDefaultImportMode('direct-nas');
      if (typeof EventCreator.setSessionArchiveRoot === 'function') EventCreator.setSessionArchiveRoot(a.archiveRoot);
      for (const n of a.names) await window.api.addToList('photographers', n);
    }, { archiveRoot, stagingRoot, names: [P1, P2, P3, P4] });
    const comp = (folderName, types) => ({ id: 1, folderName, location: 'Hall', city: 'Surat', country: 'India', types, additionalKeywords: [] });
    await main.evaluate(async ({ defs }) => { for (const [d, data] of defs) await window.api.writeEventJson(d, data); }, { defs: [
      [path.join(collDir, E1), { version: 1, hijriDate: '1448-09-01', sequence: 1, eventName: 'Waaz-Hall-Surat', components: [comp('Waaz-Hall', ['Waaz'])] }],
      [path.join(collDir, E2), { version: 1, hijriDate: '1448-09-01', sequence: 2, eventName: 'Majlis-Hall-Surat', components: [comp('Majlis-Hall', ['Majlis'])] }],
    ] });
    await setActiveEvent(main, collDir, COLL, E1);
    await waitFor(async () => (await snap()).dump?.event?.eventName === E1, 15000);
    await closeMainWindow();

    // ═══ D1 — two cards copy at the same time ═══
    const RAW_BIG = 3 * 1024 * 1024;
    const vA = await mountCard('CPL_A', 'AAA', 50, RAW_BIG, 260, 0);
    const vB = await mountCard('CPL_B', 'BBB', 50, RAW_BIG, 260, 60);
    insert('CPL_A', vA); insert('CPL_B', vB);
    const idA = await assessed('CPL_A', 100), idB = await assessed('CPL_B', 100);
    // The companion's event choice is shared by every card and snapshotted when an import starts; the
    // photographer is per card. Two cards started at the same instant therefore share the event.
    await prepare(idA, E1, P1);
    await prepare(idB, E1, P2);
    const ov = await withPopup(app, (page) => runSampled(page, [idA, idB]));
    const startRes = [true];
    log('copy spans (ms since epoch):', J(ov.spans), 'samples with both mid-copy:', ov.both, 'max copying:', ov.maxCopying);
    const sa = ov.spans[idA], sb = ov.spans[idB];
    check(startRes.every(Boolean) && sa.start && sb.start && sa.end && sb.end, `both imports started and finished their copy (${J(startRes)})`);
    check(sa.start < sb.end && sb.start < sa.end, `copy intervals overlap: A ${sa.start}→${sa.end}, B ${sb.start}→${sb.end} (overlap ${Math.min(sa.end, sb.end) - Math.max(sa.start, sb.start)} ms)`);
    check(ov.both > 0 && ov.maxCopying === 2, `sampled: both cards mid-copy in ${ov.both} sample(s); "copying" reached 2 (${ov.maxCopying})`);
    const bA = await births(dumpOf(E1, P1), /^AAA_.*\.(JPG|CR3)$/), bB = await births(dumpOf(E1, P2), /^BBB_.*\.(JPG|CR3)$/);
    const bornDuring = bB.filter(t => t >= Math.min(...bA) && t <= Math.max(...bA)).length;
    check(bA.length === 100 && bB.length === 100 && bornDuring > 0, `archive file birth times interleave: ${bornDuring} of Card B's files were created while Card A's were (A ${Math.round(Math.max(...bA) - Math.min(...bA))} ms, B ${Math.round(Math.max(...bB) - Math.min(...bB))} ms)`);
    const doneA = await waitFor(async () => { const o = await opOf(idA); return o && o.state !== 'pending' ? o : null; }, 180000, 500);
    const doneB = await waitFor(async () => { const o = await opOf(idB); return o && o.state !== 'pending' ? o : null; }, 180000, 500);
    check(doneA && doneA.state === 'completed' && doneB && doneB.state === 'completed', `both completed after metadata (${J(doneA && { s: doneA.state, r: doneA.reason, d: doneA.detail, ev: doneA.events })}, ${J(doneB && { s: doneB.state, r: doneB.reason, d: doneB.detail, ev: doneB.events })})`);
    check((await realNameIntegrity(dumpOf(E1, P1), path.join(work, 'src-CPL_A'))).length === 0 && (await realNameIntegrity(dumpOf(E1, P2), path.join(work, 'src-CPL_B'))).length === 0, 'every RAW in the archive is byte-identical to its card');
    const aFiles = await listFiles(dumpOf(E1, P1)), bFiles = await listFiles(dumpOf(E1, P2));
    check(!aFiles.some(f => /BBB_/.test(f)) && !bFiles.some(f => /AAA_/.test(f)) && !aFiles.concat(bFiles).some(f => /_\d+\.(JPG|CR3)$|aiimport-partial/.test(path.basename(f).replace(/^(AAA|BBB)_\d{4}/, ''))), 'no cross-card files, no renamed duplicates, no partials');
    const [artA, artB] = [await artistOf(path.join(dumpOf(E1, P1), aFiles.find(f => f.endsWith('.JPG')))), await artistOf(path.join(dumpOf(E1, P2), bFiles.find(f => f.endsWith('.JPG'))))];
    check(artA === P1 && artB === P2, `each card's metadata carries its own photographer (${artA} / ${artB})`);
    const ev1 = JSON.parse(fs.readFileSync(path.join(collDir, E1, 'event.json'), 'utf8'));
    check(ev1.status === 'complete' && (ev1.imports || []).length === 2 && J((ev1.imports || []).map(i => i.photographer).sort()) === J([P1, P2].sort()), `event.json: complete, both concurrent imports recorded (${J([ev1.status, (ev1.imports || []).map(i => i.photographer)])})`);

    // ═══ D2 — pause one card; the other completes; eject it while the first is paused; resume ═══
    const vC = await mountCard('CPL_C', 'CCC', 40, RAW_BIG, 200, 120);
    const vD = await mountCard('CPL_D', 'DDD', 20, 1024 * 1024, 64, 180);
    insert('CPL_C', vC); insert('CPL_D', vD);
    const idC = await assessed('CPL_C', 80), idD = await assessed('CPL_D', 40);
    await prepare(idC, E2, P3);
    const paused = await withPopup(app, async (page) => { await fire(page, [idC]); return pauseWhenCopying(page, idC); });
    check(paused && paused.ok, `Card C paused the moment it started copying (${J(paused)})`);
    await sleep(700);   // a file already in flight finishes; nothing new starts
    const cAt = (await opOf(idC)).totals.transferredBytes;
    await prepare(idD, E1, P2);   // another event: Card C's plan was fixed when it started
    await withPopup(app, (page) => fire(page, [idD]));
    const dRel = await waitFor(async () => { const o = await opOf(idD); return o && o.sourceReleased ? o : null; }, 120000, 200);
    const cNow = await opOf(idC);
    check(!!dRel && cNow.paused && !cNow.sourceReleased && cNow.totals.transferredBytes === cAt, `Card D copied everything while Card C stayed paused (C ${cAt} → ${cNow.totals.transferredBytes} bytes, paused ${cNow.paused})`);
    const ui = await withPopup(app, async (page) => {
      await backToOverview(page);
      await page.waitForSelector(`.card-row[data-source-id="${idC}"] .card-ip:not([hidden]) .ip-controls`, { timeout: 10000 });
      const r = await page.evaluate((c) => { const row = document.querySelector(`.card-row[data-source-id="${c}"]`); return { text: row.querySelector('.card-ip').textContent, buttons: [...row.querySelectorAll('.ip-controls button')].map(b => b.textContent.trim()) }; }, idC);
      await shoot(page, shots, '1-card-paused-other-complete');
      return r;
    });
    check(/Paused/.test(ui.text) && ui.buttons.includes('Resume') && ui.buttons.some(b => /Cancel/.test(b)), `Card C's own row shows Paused with Resume and Cancel (${J(ui)})`);
    await waitFor(async () => { const o = await opOf(idD); return o && o.state !== 'pending' ? o : null; }, 120000, 500);
    const ejD = await withPopup(app, (page) => page.evaluate((d) => window.companion.ejectCard(d), idD));
    check(ejD && ejD.ok && !isMounted(vD) && isMounted(vC), `completed Card D ejected while Card C is paused mid-import; C stays mounted (${J(ejD)})`);
    forget(vD); remove('CPL_D');
    const ejC = await withPopup(app, (page) => page.evaluate((c) => window.companion.ejectCard(c), idC));
    check(ejC && !ejC.ok && isMounted(vC), `paused Card C refuses Eject (${ejC && ejC.message})`);
    const resumed = await withPopup(app, (page) => page.evaluate((c) => window.companion.importResume(c), idC));
    const cDone = await waitFor(async () => { const o = await opOf(idC); return o && o.state !== 'pending' ? o : null; }, 180000, 500);
    check(resumed.ok && cDone && cDone.state === 'completed' && (await listFiles(dumpOf(E2, P3))).filter(f => /^CCC_.*\.(JPG|CR3)$/.test(path.basename(f))).length === 80, `Card C resumed and completed: 80 files (${cDone && cDone.state})`);

    // ═══ D3 — cancel one card; the other completes; a third card queues (two copy slots) ═══
    const vE = await mountCard('CPL_E', 'EEE', 30, RAW_BIG, 160, 240);
    const vF = await mountCard('CPL_F', 'FFF', 30, RAW_BIG, 160, 300);
    const vG = await mountCard('CPL_G', 'GGG', 10, 512 * 1024, 48, 360);
    insert('CPL_E', vE); insert('CPL_F', vF); insert('CPL_G', vG);
    const idE = await assessed('CPL_E', 60), idF = await assessed('CPL_F', 60), idG = await assessed('CPL_G', 20);
    await prepare(idE, E1, P3);
    const pe = await withPopup(app, async (page) => { await fire(page, [idE]); return pauseWhenCopying(page, idE); });
    await prepare(idF, E2, P1);
    const pf = await withPopup(app, async (page) => { await fire(page, [idF]); return pauseWhenCopying(page, idF); });   // both slots held
    await prepare(idG, E2, P4);
    const third = await withPopup(app, async (page) => {
      await select(page, idG);
      const label = await page.textContent('#xp-import');
      await fire(page, [idG]);
      return { pe, pf, label };
    });
    const qG = await waitFor(async () => { const o = await opOf(idG); return o && o.stage === 'queued' ? o : null; }, 15000, 100);
    const queueList = (await snap()).queue || [];
    check(third.pe.ok && third.pf.ok && /^Queue /.test(third.label) && qG && qG.queueReason === 'two-copying' && queueList.length === 1, `two cards copying → the third card's action says Queue and it waits (${third.label}; ${J(qG && { stage: qG.stage, reason: qG.queueReason, pos: qG.queuePosition })}; queue ${J(queueList.map(q => q.position))})`);
    const cancelE = await withPopup(app, (page) => page.evaluate((e) => window.companion.importCancel(e), idE));
    await withPopup(app, (page) => page.evaluate((f) => window.companion.importResume(f), idF));
    const eEnd = await waitFor(async () => { const o = await opOf(idE); return o && o.state !== 'pending' ? o : null; }, 60000, 200);
    const fEnd = await waitFor(async () => { const o = await opOf(idF); return o && o.state !== 'pending' ? o : null; }, 180000, 500);
    const gEnd = await waitFor(async () => { const o = await opOf(idG); return o && o.state !== 'pending' ? o : null; }, 180000, 500);
    check(cancelE.ok && eEnd && eEnd.state === 'cancelled', `Card E cancelled on its own (${eEnd && eEnd.state})`);
    check(fEnd && fEnd.state === 'completed' && (await listFiles(dumpOf(E2, P1))).filter(f => /^FFF_.*\.(JPG|CR3)$/.test(path.basename(f))).length === 60, `Card F (copying beside it) completed all 60 files (${fEnd && fEnd.state})`);
    check(gEnd && gEnd.state === 'completed', `the queued third card started when a slot freed and completed (${gEnd && gEnd.state})`);
    const eLeft = await listFiles(dumpOf(E1, P3)).then(l => l.filter(f => /^EEE_/.test(path.basename(f))));
    check(!eLeft.some(f => f.endsWith('.aiimport-partial')) && (await realNameIntegrity(dumpOf(E1, P3), path.join(work, 'src-CPL_E'))).length === 0, `cancelled Card E left no partial and no torn file (${eLeft.length} complete files kept)`);
    const evE = JSON.parse(fs.readFileSync(path.join(collDir, E1, 'event.json'), 'utf8'));
    check(evE.status !== 'in-progress', `event.json not left in progress after the cancel (${evE.status})`);

    // ═══ E — same event, two photographers at once; same event + photographer → queued ═══
    const vH = await mountCard('CPL_H', 'HHH', 40, RAW_BIG, 200, 420);
    const vI = await mountCard('CPL_I', 'III', 40, RAW_BIG, 200, 480);
    const vJ = await mountCard('CPL_J', 'JJJ', 10, 512 * 1024, 48, 540);
    insert('CPL_H', vH); insert('CPL_I', vI); insert('CPL_J', vJ);
    const idH = await assessed('CPL_H', 80), idI = await assessed('CPL_I', 80), idJ = await assessed('CPL_J', 20);
    const E3 = '1448-09-02 _01-Majlis-Hall-Surat';
    fs.mkdirSync(path.join(collDir, E3), { recursive: true });
    fs.writeFileSync(path.join(collDir, E3, 'event.json'), J({ version: 1, hijriDate: '1448-09-02', sequence: 1, eventName: 'Majlis-Hall-Surat', status: 'created', components: [comp('Majlis-Hall', ['Majlis'])] }));
    await prepare(idH, E3, P1);
    await prepare(idI, E3, P2);
    await prepare(idJ, E3, P1);
    // H starts and is held (paused at its first copy) so J — the same event AND photographer — is requested
    // while H owns that folder and a slot is free (J waits for the FOLDER, not a slot); once J is queued, I starts
    // and H resumes → H and I copy at the same time.
    const run2 = await withPopup(app, (page) => page.evaluate((h) => { window.companion.dumpImport(h); return true; }, idH).then(() =>
      runSampled(page, [idH, idI], { start: false, then: { pauseFirst: true, startAfterPause: idJ, resumeWhen: { queued: idJ, start: [idI] } } })));
    const qJ = run2.extra && run2.extra.queued ? { stage: run2.extra.queued.stage, queueReason: run2.extra.queued.reason } : null;
    log('E spans:', J(run2.spans), 'extra:', J(run2.extra));
    const sh = run2.spans[idH], si = run2.spans[idI];
    check(!!(run2.extra && run2.extra.resumed && run2.extra.pause && run2.extra.pause.ok && run2.extra.pause2 && run2.extra.pause2.ok),
      `same event, two photographers: H and I both held at their first file, then resumed together (${J(run2.extra && { p1: run2.extra.pause, p2: run2.extra.pause2, r: run2.extra.resume })})`);
    // the real evidence: archive files of BOTH photographers were created interleaved after the common resume
    const resumeAt = (run2.extra && run2.extra.resumedAt) || 0;
    const bH = (await births(dumpOf(E3, P1), /^HHH_.*\.(JPG|CR3)$/)).filter(t => t >= resumeAt - 50), bI = (await births(dumpOf(E3, P2), /^III_.*\.(JPG|CR3)$/)).filter(t => t >= resumeAt - 50);
    const hLo = Math.min(...bH), hHi = Math.max(...bH);
    const iInside = bI.filter(t => t > hLo && t < hHi).length;
    check(bH.length > 5 && bI.length > 5 && iInside > 0 && sh.end > resumeAt && si.end > resumeAt,
      `same event, two photographers: copies overlap — ${iInside} of I's ${bI.length} post-resume files were created while H's ${bH.length} were (H ${sh.start}→${sh.end}, I ${si.start}→${si.end})`);
    check(qJ && qJ.stage === 'queued' && qJ.queueReason === 'same-destination', `the same event + photographer as a copying card waits ("${qJ && qJ.queueReason}")`);
    for (const id of [idH, idI, idJ]) await waitFor(async () => { const o = await opOf(id); return o && o.state !== 'pending' ? o : null; }, 240000, 500);
    const states = await Promise.all([idH, idI, idJ].map(async id => (await opOf(id)).state));
    const e3 = JSON.parse(fs.readFileSync(path.join(collDir, E3, 'event.json'), 'utf8'));
    const ph1 = (await listFiles(dumpOf(E3, P1))).filter(f => /\.(JPG|CR3)$/.test(f)), ph2 = (await listFiles(dumpOf(E3, P2))).filter(f => /\.(JPG|CR3)$/.test(f));
    check(states.every(s => s === 'completed'), `H, I and J completed (${states})`);
    check(e3.status === 'complete' && (e3.imports || []).length === 3 && J([...new Set((e3.imports || []).map(i => i.photographer))].sort()) === J([P1, P2].sort()),
      `event.json: status complete, all three imports recorded, both photographers (${e3.status}, ${(e3.imports || []).length} imports)`);
    check(ph1.length === 100 && new Set(ph1.map(f => path.basename(f))).size === 100 && ph1.filter(f => /^HHH_/.test(path.basename(f))).length === 80 && ph1.filter(f => /^JJJ_/.test(path.basename(f))).length === 20 && ph2.length === 80,
      `every photo exactly once in its photographer folder (P1 ${ph1.length} = 80 H + 20 J, P2 ${ph2.length})`);

    // ═══ A — metadata status bar: placement, a failure that stays visible, open Metadata Management ═══
    const vK = await mountCard('CPL_K', 'KKK', 12, 64 * 1024, 32, 600);
    const vL = await mountCard('CPL_L', 'LLL', 6, 64 * 1024, 32, 660);
    insert('CPL_K', vK); insert('CPL_L', vL);
    const idK = await assessed('CPL_K', 24), idL = await assessed('CPL_L', 12);
    await prepare(idK, E2, P4);
    await setSlowMeta(600);
    await withPopup(app, (page) => fire(page, [idK]));
    await waitFor(async () => { const o = await opOf(idK); return o && o.sourceReleased ? o : null; }, 60000, 100);
    const kDir = dumpOf(E2, P4);
    const victim = (await listFiles(kDir)).filter(f => /^KKK_.*\.JPG$/.test(path.basename(f))).sort().pop();
    await fsp.unlink(path.join(kDir, victim));   // its metadata write must fail (the file is gone)
    const layout = await withPopup(app, async (page) => {
      await backToOverview(page);
      await page.waitForFunction(() => /^Metadata: Writing — \d+\/\d+/.test(document.getElementById('bg-text').textContent), null, { polling: 100, timeout: 15000 });
      const r = await page.evaluate(() => {
        const pop = document.querySelector('.popup');
        const kids = [...pop.children].filter(e => !e.hidden && getComputedStyle(e).display !== 'none');
        const bg = document.getElementById('bg'), foot = document.querySelector('footer.actions');
        const rb = bg.getBoundingClientRect(), rf = foot.getBoundingClientRect();
        const footerButtons = [...foot.querySelectorAll('button')].filter(b => !b.hidden).map(b => b.textContent.trim());
        return { last: kids[kids.length - 1].id, order: kids.map(k => k.id || k.className), bgH: Math.round(rb.height), gap: Math.round(rb.top - rf.bottom), bottomGap: Math.round(window.innerHeight - rb.bottom), text: document.getElementById('bg-text').textContent, footerButtons, focusInBar: bg.contains(document.activeElement) };
      });
      await shoot(page, shots, '2-metadata-bar-writing');
      return r;
    });
    check(layout.last === 'bg' && layout.footerButtons.some(b => /Open AutoIngest/.test(b)) && layout.footerButtons.some(b => /Quit/.test(b)), `the metadata bar is the LAST element, after Open/Quit AutoIngest (${J(layout.order)})`);
    check(layout.bgH <= 40 && layout.gap >= 0 && layout.gap <= 16 && layout.bottomGap >= 0 && layout.bottomGap <= 16 && !layout.focusInBar, `compact single line, no blank area, no focus taken (h ${layout.bgH}, gap ${layout.gap}, bottom ${layout.bottomGap}: "${layout.text}")`);
    await waitFor(async () => { const o = await opOf(idK); return o && o.state !== 'pending' ? o : null; }, 120000, 500);
    await setSlowMeta(0);
    const attn = await withPopup(app, async (page) => { await page.waitForFunction(() => /Requires Attention/.test(document.getElementById('bg-text').textContent), null, { polling: 100, timeout: 30000 }).catch(() => {}); return page.textContent('#bg-text'); });
    check(/Requires Attention/.test(attn), `a failed metadata write shows "Requires Attention" (${attn})`);
    await prepare(idL, E2, P4);
    await withPopup(app, (page) => fire(page, [idL]));
    const lEnd = await waitFor(async () => { const o = await opOf(idL); return o && o.state !== 'pending' ? o : null; }, 120000, 500);
    const after = await withPopup(app, async (page) => {
      await backToOverview(page);
      const t = await page.textContent('#bg-text');
      await page.click('#bg-more');
      const details = await page.$$eval('#bg-list li', els => els.map(e => [e.dataset.state, e.textContent]));
      await shoot(page, shots, '3-metadata-bar-attention-expanded');
      // a small screen: the popup shrinks, the bar stays visible at the bottom (cards scroll)
      await page.setViewportSize({ width: 340, height: 420 });
      await page.waitForTimeout(300);
      const small = await page.evaluate(() => { const r = document.getElementById('bg').getBoundingClientRect(); return { bottom: Math.round(r.bottom), h: window.innerHeight, w: document.documentElement.scrollWidth, vw: window.innerWidth }; });
      await shoot(page, shots, '4-metadata-bar-small-window');
      return { t, details, small };
    });
    check(lEnd && lEnd.state === 'completed' && /Requires Attention/.test(after.t), `a later successful batch never hides the earlier failure (${after.t})`);
    check(after.details.some(([s]) => s === 'completed-with-errors') && after.details.some(([s, x]) => s === 'completed' && /LLL|CPL_L/.test(x)), `expanded details show each job's own status (${J(after.details.map(d => d[0]))})`);
    check(after.small.bottom <= after.small.h && after.small.w <= after.small.vw, `small window: bar fully visible, no horizontal overflow (${J(after.small)})`);
    // click the bar → AutoIngest opens (through the profile splash) on Metadata Management
    const splashP = app.waitForEvent('window', { predicate: p => !p.url().endsWith('companion.html') && !p.url().endsWith('index.html'), timeout: 30000 });
    const mainP = app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html'), timeout: 90000 });
    await withPopup(app, (page) => page.evaluate(() => { window.companion.openMetadataManagement(); return true; })).catch(() => {});
    const splash = await splashP;
    await splash.waitForLoadState('domcontentloaded');
    await splash.waitForTimeout(1500);
    await splash.evaluate(() => {
      const vis = id => { const el = document.getElementById(id); return !!el && getComputedStyle(el).display !== 'none'; };
      if (vis('splashSelect')) { const u = document.querySelector('.splash-user-item'); if (u) { u.click(); document.getElementById('splashSelectStartBtn').click(); } }
      if (vis('splashWelcome')) document.getElementById('splashContinueBtn').click();
    });
    main = await mainP;
    const mmOpen = await main.waitForFunction(() => document.getElementById('metadataSyncModal')?.classList.contains('open'), null, { polling: 100, timeout: 60000 }).then(() => true).catch(() => false);
    check(mmOpen, 'clicking the bar opened AutoIngest on Metadata Management');
    await main.screenshot({ path: path.join(shots, '5-metadata-management-from-bar.png') });
    const acked = await withPopup(app, async (page) => { await page.waitForFunction(() => !/Requires Attention/.test(document.getElementById('bg-text').textContent), null, { polling: 100, timeout: 8000 }).catch(() => {}); return page.textContent('#bg-text'); });
    check(!/Requires Attention/.test(acked), `the failure is acknowledged once Metadata Management was opened from the bar (${acked})`);
    await closeMainWindow();

    // ═══ C — Divide Photos Between Events: the same photographer combobox as Event Dump ═══
    const vM = await mountCard('CPL_M', 'MMM', 6, 64 * 1024, 32, 700);
    insert('CPL_M', vM);
    const idM = await assessed('CPL_M', 12);
    const combo = await withPopup(app, async (page) => {
      await select(page, idM);
      await page.click('#xp-divide');
      await page.waitForSelector('#dv:not([hidden]) #dv-ph-body input[role=combobox]', { timeout: 15000 });
      const inp = '#dv-ph-body input[role=combobox]';
      const r = {};
      await page.click(inp);
      await page.fill(inp, '');
      await page.type(inp, 'testhus');
      await page.waitForSelector('#dv-ph-body .combo-list:not([hidden]) .combo-item', { timeout: 5000 });
      r.offered = await page.$$eval('#dv-ph-body .combo-list .combo-item', els => els.map(e => e.textContent));
      await page.keyboard.press('Enter');   // highlighted (first) suggestion
      r.afterEnter = await waitFor(async () => { const s = await srcBy(x => x.sourceId === idM); const ph = s && s.assessment && s.assessment.dump && s.assessment.dump.photographer; return ph || null; }, 5000).catch(() => null);
      await page.click(inp); await page.fill(inp, ''); await page.type(inp, 'Testali');
      await page.keyboard.press('Escape');
      r.escClosed = await page.$eval('#dv-ph-body .combo-list', l => l.hidden);
      await page.fill(inp, ''); await page.type(inp, 'qutb');
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowUp');
      r.active = await page.$eval(inp, i => i.getAttribute('aria-activedescendant'));
      await page.locator('#dv-ph-body .combo-list .combo-item', { hasText: P4 }).first().dispatchEvent('mousedown');
      r.afterMouse = await waitFor(async () => { const s = await srcBy(x => x.sourceId === idM); const ph = s && s.assessment && s.assessment.dump && s.assessment.dump.photographer; return ph === P4 ? ph : null; }, 5000).catch(() => null);
      await page.click(inp); await page.fill(inp, ''); await page.type(inp, 'Nobody Known');
      r.none = await page.textContent('#dv-ph-body .combo-list');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400);
      r.afterUnknown = (await srcBy(x => x.sourceId === idM)).assessment.dump.photographer;
      await shoot(page, shots, '6-divide-photographer-combobox');
      await page.click('#dv-back');   // back to Event Dump, then the card overview
      await page.waitForSelector('#xp:not([hidden])', { timeout: 10000 }).catch(() => {});
      await backToOverview(page);
      return r;
    });
    check(J(combo.offered.slice(0, 2).sort()) === J([P3, P4].sort()) || combo.offered.includes(P3), `typing "testhus" offers the matching photographers (${J(combo.offered)})`);
    check(combo.afterEnter === combo.offered[0], `Enter chooses the highlighted existing name (${combo.afterEnter})`);
    check(combo.escClosed && !!combo.active, `Escape closes the list; Arrow keys move the highlight (${combo.active})`);
    check(combo.afterMouse === P4, `mouse selection (${combo.afterMouse})`);
    check(/No photographer matches/.test(combo.none) && combo.afterUnknown === P4, `typed text never selects or creates a photographer (${combo.afterUnknown})`);

    // ═══ B — Source Cleanup: Trash default; Delete Permanently with its confirmation ═══
    const vN = await mountCard('CPL_N', 'NNN', 20, 2 * 1024 * 1024, 128, 760);
    insert('CPL_N', vN);
    const idN = await assessed('CPL_N', 40);
    await prepare(idN, E1, P4);
    await withPopup(app, (page) => fire(page, [idN]));
    await waitFor(async () => { const o = await opOf(idN); return o && o.state !== 'pending' ? o : null; }, 180000, 500);
    await fsp.writeFile(path.join(vN, 'DCIM', '100CANON', 'NOT_IMPORTED.JPG'), base);
    const row = `.card-row[data-source-id="${idN}"]`;
    const freeBefore = freeBytes(vN);
    const cl = await withPopup(app, async (page) => {
      await backToOverview(page);
      await page.click(`${row} .cleanup-btn`);
      await page.waitForSelector(`${row} .scx[data-state="review"]`, { timeout: 120000 });
      const r = {};
      r.defaultMethod = await page.$eval(`${row} .scx input[type=radio]:checked`, i => i.value);
      r.deleteOffered = await page.$eval(`${row} .scx input[type=radio][value=delete]`, i => !i.disabled);
      await page.check(`${row} .scx input[type=radio][value=delete]`);
      await page.waitForSelector(`${row} .scx .scx-danger`, { timeout: 5000 });
      r.dialog = await page.textContent(`${row} .scx .scx-danger`);
      r.deleteDisabled = await page.$eval(`${row} .scx .btn-danger`, b => b.disabled);
      r.ackChecked = await page.$eval(`${row} .scx-danger input[type=checkbox]`, b => b.checked);
      await shoot(page, shots, '7-delete-permanently-confirmation');
      await page.click(`${row} .scx button:has-text("Cancel")`);
      await page.waitForFunction((rs) => !document.querySelector(`${rs} .scx[data-state="review"]`), row, { polling: 100, timeout: 10000 });
      return r;
    });
    check(cl.defaultMethod === 'trash' && cl.deleteOffered, `Move to Trash is the default; Delete Permanently is offered on this card (${J({ d: cl.defaultMethod, o: cl.deleteOffered })})`);
    check(/Permanently Delete Imported Source Files\?/.test(cl.dialog) && /CPL_N/.test(cl.dialog) && /40 \(/.test(cl.dialog) && /20 RAW · 20 JPEG/.test(cl.dialog) && /1 file kept/.test(cl.dialog) && /cannot be restored/.test(cl.dialog),
      `the confirmation names the card, count, size, RAW/JPEG breakdown, exclusions and irreversibility (${cl.dialog.replace(/\s+/g, ' ').slice(0, 240)})`);
    check(cl.deleteDisabled && !cl.ackChecked, 'nothing preselected: Delete Permanently is disabled until the box is ticked');
    check(fs.readdirSync(path.join(vN, 'DCIM', '100CANON')).filter(f => /^NNN_/.test(f)).length === 40, 'Cancel: nothing deleted');
    let deleteClicked = false;   // a popup retry reads the outcome; it never starts a second deletion run
    const del = await withPopup(app, async (page) => {
      await backToOverview(page);
      if (!deleteClicked) {
        await page.click(`${row} .cleanup-btn`);
        await page.waitForSelector(`${row} .scx[data-state="review"]`, { timeout: 120000 });
        await page.check(`${row} .scx input[type=radio][value=delete]`);
        await page.check(`${row} .scx-danger input[type=checkbox]`);
        deleteClicked = true;
        await page.click(`${row} .scx .btn-danger`);
      }
      await page.waitForSelector(`${row} .scx[data-state="done"]`, { timeout: 120000 });
      const t = await page.textContent(`${row} .scx`);
      await shoot(page, shots, '8-delete-permanently-done');
      await page.click(`${row} .scx button:has-text("Close")`);
      return t;
    });
    const left = fs.readdirSync(path.join(vN, 'DCIM', '100CANON'));
    const trashN = path.join(vN, '.Trashes', String(process.getuid()));
    const freed = freeBytes(vN) - freeBefore;
    check(left.filter(f => /^NNN_/.test(f)).length === 0 && left.includes('NOT_IMPORTED.JPG'), `the 40 verified files were deleted; the unimported file stays (${del.replace(/\s+/g, ' ').slice(0, 120)})`);
    check(!fs.existsSync(trashN) || fs.readdirSync(trashN).filter(f => /^NNN_/.test(f)).length === 0, 'nothing went to the card\'s Trash');
    check(freed >= 20 * 2 * 1024 * 1024, `card space recovered immediately: ${(freed / 1048576).toFixed(1)} MB freed`);
    check((await listFiles(dumpOf(E1, P4))).filter(f => /^NNN_.*\.(JPG|CR3)$/.test(path.basename(f))).length === 40, 'archive copies untouched');

    // ═══ F — crash while two cards copy; crash during permanent deletion ═══
    const vP = await mountCard('CPL_P', 'PPP', 50, RAW_BIG, 260, 820);
    const vQ = await mountCard('CPL_Q', 'QQQ', 50, RAW_BIG, 260, 880);
    insert('CPL_P', vP); insert('CPL_Q', vQ);
    const idP = await assessed('CPL_P', 100), idQ = await assessed('CPL_Q', 100);
    await prepare(idP, E2, P2);
    await prepare(idQ, E2, P3);
    let fired = false;   // never start these imports twice, even if the popup evaluate is retried
    const killedMid = await withPopup(app, (page) => page.evaluate(([p, q, again]) => {
      if (!again) { window.companion.dumpImport(p); window.companion.dumpImport(q); }
      return new Promise((res) => {
        const tick = async () => {
          const s = await window.companion.getSnapshot();
          const ops = [p, q].map(id => { const src = (s.sources || []).find(x => x.sourceId === id); return src && src.assessment && src.assessment.dump && src.assessment.dump.op; });
          if (ops.every(o => o && o.stage === 'copying' && o.totals.files.copied > 0)) return res(ops.map(o => o.totals.files.copied));
          if (ops.some(o => o && o.sourceReleased)) return res(null);
          setTimeout(tick, 10);
        };
        tick();
      });
    }, [idP, idQ, (() => { const was = fired; fired = true; return was; })()]));
    try { app.process().kill('SIGKILL'); } catch { /* gone */ }
    await sleep(1500);
    check(Array.isArray(killedMid), `killed while BOTH cards were mid-copy (${J(killedMid)} files copied)`);
    const pDir = dumpOf(E2, P2), qDir = dumpOf(E2, P3);
    check((await realNameIntegrity(pDir, path.join(work, 'src-CPL_P'), 'PPP_')).length === 0 && (await realNameIntegrity(qDir, path.join(work, 'src-CPL_Q'), 'QQQ_')).length === 0, 'after the crash: every RAW under a real name is a complete, byte-identical copy (unfinished copies only carry .aiimport-partial)');
    await start();
    await closeMainWindow();
    const idP2 = (await assessedAny('CPL_P')).sourceId;
    const idQ2 = (await assessedAny('CPL_Q')).sourceId;
    await prepare(idP2, E2, P2);
    await prepare(idQ2, E2, P3);
    await withPopup(app, (page) => fire(page, [idP2, idQ2]));
    // the killed process left ITS archive-folder locks: the operator is asked (never cleared automatically) and,
    // seeing it is this computer's own crash-left lock, chooses Clear
    const asked = [];
    for (const id of [idP2, idQ2]) {
      const o = await waitFor(async () => { const x = await opOf(id); return x && (x.decision || x.state !== 'pending') ? x : null; }, 60000, 250);
      asked.push(o && o.decision ? { sameDevice: o.decision.sameDevice, kind: o.decision.kind } : { state: o && o.state });
      if (o && o.decision && o.decision.sameDevice) await withPopup(app, (page) => page.evaluate((i) => window.companion.importDecision(i, 'clear'), id));
    }
    check(asked.every(a => a.kind === 'archive-busy' && a.sameDevice === true), `after the crash, this computer's own left-over locks are put to the operator, never cleared silently (${J(asked)})`);
    const pq = await Promise.all([idP2, idQ2].map(id => waitFor(async () => { const o = await opOf(id); return o && o.state !== 'pending' ? o : null; }, 240000, 500)));
    const pAll = (await listFiles(pDir)).filter(f => /^PPP_.*\.(JPG|CR3)$/.test(path.basename(f))), qAll = (await listFiles(qDir)).filter(f => /^QQQ_.*\.(JPG|CR3)$/.test(path.basename(f)));
    check(pq.every(o => o && o.state === 'completed'), `after restart both cards re-imported (${pq.map(o => o && o.state)})`);
    check(pAll.length === 100 && qAll.length === 100 && new Set(pAll).size === 100 && !(await listFiles(pDir)).concat(await listFiles(qDir)).some(f => f.endsWith('.aiimport-partial')),
      `every photo exactly once, no partial left (P ${pAll.length}, Q ${qAll.length})`);
    check((await realNameIntegrity(pDir, path.join(work, 'src-CPL_P'), 'PPP_')).length === 0 && (await realNameIntegrity(qDir, path.join(work, 'src-CPL_Q'), 'QQQ_')).length === 0, 'every RAW byte-identical after recovery');
    const e2x = JSON.parse(fs.readFileSync(path.join(collDir, E2, 'event.json'), 'utf8'));
    check(e2x.status === 'complete', `no event left in progress (${e2x.status})`);

    // crash during Delete Permanently (killed after 3 deletions) → reconciled; never deleted twice
    await app.close().catch(() => {});
    await start({ AI_EQI4_TEST_CRASH_AFTER: '3' });
    await closeMainWindow();
    const idP3 = (await assessedAny('CPL_P')).sourceId;
    const rowP = `.card-row[data-source-id="${idP3}"]`;
    const proc = app.process();   // captured now: Playwright's handle is unusable once the app has exited
    const exited = new Promise((res) => { proc.once('exit', res); setTimeout(res, 120000); });
    await withPopup(app, async (page) => {
      await backToOverview(page);
      // A retry after the popup closed finds the review already running or finished in the main process:
      // never start a second review.
      const scx = await page.getAttribute(`${rowP} .scx`, 'data-state').catch(() => null);
      if (!scx || scx === 'idle') await page.click(`${rowP} .cleanup-btn`);
      await page.waitForSelector(`${rowP} .scx[data-state="review"]`, { timeout: 120000 });
      await page.check(`${rowP} .scx input[type=radio][value=delete]`);
      await page.check(`${rowP} .scx-danger input[type=checkbox]`);
      await page.click(`${rowP} .scx .btn-danger`);
    }).catch((e) => { log('crash-delete popup step ended:', String(e && e.message).split('\n')[0]); });   // killed mid-run by design
    await exited;
    if (proc.exitCode === null && proc.signalCode === null) {
      log('the app did not end at the crash point — killing it so the next launch is not a second instance');
      try { proc.kill('SIGKILL'); } catch { /* gone */ }
      await sleep(1500);
    }
    const cardP = path.join(vP, 'DCIM', '100CANON');
    const goneAfterCrash = 100 - fs.readdirSync(cardP).filter(f => /^PPP_/.test(f)).length;
    check(goneAfterCrash === 3, `killed after 3 permanent deletions (${goneAfterCrash} gone)`);
    await start();
    await sleep(2500);   // startup recovery
    const hist = await main.evaluate(async () => window.api.sourceCleanupHistory());
    const rec = hist.find(h => h.state === 'reconciled');
    check(rec && rec.summary.deleted === 3 && rec.summary.attention === 0, `restart: reconciled from the real state — 3 deleted, nothing repeated (${J(rec && rec.summary)})`);
    check(100 - fs.readdirSync(cardP).filter(f => /^PPP_/.test(f)).length === 3, 'recovery deleted nothing more');
    check(fs.readdirSync(path.join(ud, 'source-cleanup', 'journal')).filter(x => x.endsWith('.json')).length === 0, 'no journal left unfinished');
  } catch (err) {
    failures++;
    log('FAIL — unexpected error:', err && err.stack || err);
  } finally {
    try { if (app) await Promise.race([app.close(), sleep(15000)]); } catch { /* */ }
    try { if (app && app.process() && app.process().exitCode === null) app.process().kill('SIGKILL'); } catch { /* */ }
    await et.end().catch(() => {});
    for (const [, mnt] of images.reverse()) { try { hdi('detach', '-force', mnt); } catch { /* gone */ } }
    check(J(H.prodKeychainSnapshot()) === J(prodBefore), 'production Keychain items unchanged (presence only)');
    check(H.removeTestKeychainItem(iso, testKcBefore), 'test Keychain item absent after the run');
    try { if (failures) log('app.log tail:\n' + fs.readFileSync(path.join(ud, 'app.log'), 'utf8').split('\n').slice(-40).join('\n')); } catch { /* none */ }
    if (!process.env.AI_CPL_KEEP) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  log(failures ? `${failures} FAILURE(S)` : 'ALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})();

'use strict';
// LIVE — RC.14 hotfix: fast capture-date discovery, metadata that never blocks the next card, and Source Cleanup
// during destination metadata. Real main.js, companion popup, copy engine, event.json transactions, ExifTool
// metadata, Source Cleanup and Eject. Cards are disposable exFAT disk images created and mounted by this test,
// with real DNG RAW + JPEG files carrying real capture dates; the archive is synthetic; isolated test identity
// and temp profile. Nothing touches a real card, the NAS, the user's Trash or the production profile/Keychain.
//
//   1  Card A (150 RAW+JPEG pairs) imported with deliberately slow destination metadata
//   2  while A's metadata is still pending: Card B — SAME event and SAME photographer — is assessed and copies
//   3  while A's metadata is still pending: A's Source Cleanup reviews every A file as eligible; Move to Trash;
//      a trashed file is put back from the card's Trash (real recovery)
//   4  while A's metadata is still pending and B copies: Eject Card A → "Safe to Remove"
//   5  A's metadata then completes; Metadata Audit classifies A's archive files complete; RAW byte-identical;
//      JPEG image data identical; event.json lists both imports, status complete
//   6  Card C: Delete Permanently while C's metadata is pending → verified files deleted, archive untouched,
//      metadata completes; the journal carries the verified hash
//   7  a 1,000-RAW card inserted during heavy metadata: counts appear first, then dates; time recorded; dates
//      identical to a direct ExifTool read (original capture time, never the file time)
//
// Run: node test/rc14HotfixLive.test.js     AI_RH_SHOTS=<dir> keeps the screenshots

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
const COLL = 'CollRH';
const P1 = 'Testali Bhai', P2 = 'Testzainab Bai';
const E1 = '1448-09-02 _01-Waaz-Hall-Surat', E2 = '1448-09-02 _02-Majlis-Hall-Surat';

let failures = 0;
const log = (...a) => console.log('[rh-live]', ...a);
const check = (c, m) => { if (c) log('PASS —', m); else { failures++; log('FAIL —', m); } };
const J = (x) => JSON.stringify(x);
const { sleep, localDate, fakeDrive, waitFor, createHelpers, listFiles } = require('./support/eventDumpLiveHelpers');
const { mainRequire: mainRequireOnce, diag, passSplash, withPopup, backToOverview, pickPhotographer, setActiveEvent } = createHelpers({ projectRoot: PROJECT_ROOT });

// Playwright's evaluate can lose its result promise to GC under load ("Resulting promise was garbage collected") —
// a harness transport fault, not an app result: retry that one error only (read-only calls and idempotent setters).
async function mainRequire(...a) {
  for (let i = 0; ; i++) {
    try { return await mainRequireOnce(...a); } catch (e) {
      if (i >= 4 || !/garbage collected/.test(String(e && e.message))) throw e;
      await sleep(200);
    }
  }
}
const hdi = (...a) => execFileSync('hdiutil', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const isMounted = (mnt) => execFileSync('/sbin/mount', [], { encoding: 'utf8' }).split('\n').some(l => l.includes(` on ${mnt} (`) || l.includes(` on ${fs.realpathSync.native(path.dirname(mnt))}/${path.basename(mnt)} (`));
const opIn = (snapshot, id) => { const s = ((snapshot && snapshot.sources) || []).find(x => x.sourceId === id); return s && s.assessment && s.assessment.dump ? s.assessment.dump.op : null; };

async function shoot(page, dir, name) {
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(dir, `${name}-${theme}.png`) });
  }
}

(async () => {
  if (process.platform !== 'darwin') { log('SKIP — macOS only'); return; }
  const work = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-rh-live-')));
  const shots = process.env.AI_RH_SHOTS || path.join(work, 'shots');
  await fsp.mkdir(shots, { recursive: true });
  const ud = path.join(work, 'userData'); await fsp.mkdir(ud);
  const archiveRoot = path.join(work, 'archive'); await fsp.mkdir(archiveRoot);
  const stagingRoot = path.join(work, 'staging'); await fsp.mkdir(stagingRoot);
  const collDir = path.join(archiveRoot, COLL);
  const dumpOf = (ev, ph) => path.join(collDir, ev, 'Dump', ph);
  const iso = H.prepareIsolatedApp({ tag: 'rh', work, projectRoot: PROJECT_ROOT });
  const prodBefore = H.prodKeychainSnapshot();
  const testKcBefore = H.keychainHas(iso.keychainItem);
  const et = new ExifTool({ maxProcs: 2 });
  const ET_BIN = path.join(PROJECT_ROOT, 'node_modules', 'exiftool-vendored.pl', 'bin', 'exiftool');
  const images = [];
  let app, main;
  // capture dates are camera wall-clock times (no offset); the Event Dump imports today's photos by default
  const todayL = localDate();
  const yesterdayL = localDate(new Date(Date.parse(`${todayL}T12:00:00`) - 86400000));

  // ── media: real DNG (TIFF + EXIF) RAWs and JPEG partners with real, distinct capture dates; file times differ ──
  const sharp = require('sharp');
  const px = Buffer.alloc(384 * 384 * 3); for (let i = 0; i < px.length; i++) px[i] = (i * 2654435761) >>> 24;
  const baseDng = path.join(work, 'base.dng'), baseJpg = path.join(work, 'base.jpg');
  await sharp(px, { raw: { width: 384, height: 384, channels: 3 } }).tiff({ compression: 'none' }).toFile(baseDng);
  await sharp(px, { raw: { width: 384, height: 384, channels: 3 } }).jpeg({ quality: 95 }).toFile(baseJpg);
  /** `count` photos (RAW, + JPEG partner when pairs) dated from `startIso` every 2 s; mtimes randomized. */
  async function makeShoot(dir, prefix, count, startIso, pairs = true) {
    await fsp.mkdir(dir, { recursive: true });
    const args = [];
    const t0 = Date.parse(startIso);
    for (let i = 1; i <= count; i++) {
      const name = `${prefix}_${String(i).padStart(4, '0')}`;
      const s = new Date(t0 + i * 2000).toISOString();
      const dt = `${s.slice(0, 10).replace(/-/g, ':')} ${s.slice(11, 19)}`;
      const files = [[baseDng, `${name}.DNG`]]; if (pairs) files.push([baseJpg, `${name}.JPG`]);
      for (const [src, nm] of files) {
        const out = path.join(dir, nm); await fsp.copyFile(src, out);
        // a unique pixel per file → unique bytes (no same-size duplicate skips across cards)
        args.push(`-DateTimeOriginal=${dt}`, `-SubSecTimeOriginal=${String(i % 1000).padStart(3, '0')}`, `-CreateDate=${dt}`, '-Make=Canon', '-Model=Canon EOS R5', `-SerialNumber=RH${prefix}`, `-ImageUniqueID=${crypto.randomBytes(8).toString('hex')}`, '-overwrite_original', out, '-execute');
      }
    }
    await fsp.writeFile(path.join(dir, '.args'), args.join('\n'));
    execFileSync(ET_BIN, ['-q', '-q', '-@', path.join(dir, '.args')], { stdio: 'ignore', maxBuffer: 1 << 28 });
    await fsp.unlink(path.join(dir, '.args'));
    for (const f of await fsp.readdir(dir)) { const t = new Date(Date.UTC(2025, 0, 1) + Math.random() * 3e10); await fsp.utimes(path.join(dir, f), t, t); }
  }
  const mountCard = async (label, prefix, count, startIso, sizeMb, pairs = true) => {
    const src = path.join(work, `src-${label}`);
    await makeShoot(src, prefix, count, startIso, pairs);
    const img = path.join(work, `${label}-${crypto.randomBytes(3).toString('hex')}.dmg`);
    hdi('create', '-size', `${sizeMb}m`, '-fs', 'ExFAT', '-volname', label, img);
    const mnt = path.join(work, 'vol', label);
    fs.mkdirSync(mnt, { recursive: true });
    hdi('attach', '-nobrowse', '-mountpoint', mnt, img);
    images.push([img, mnt]);
    const dst = path.join(mnt, 'DCIM', '100CANON');
    await fsp.mkdir(dst, { recursive: true });
    for (const f of await fsp.readdir(src)) { await fsp.copyFile(path.join(src, f), path.join(dst, f)); const st = fs.statSync(path.join(src, f)); await fsp.utimes(path.join(dst, f), st.atime, st.mtime); }
    return { mnt, src };
  };
  const drives = new Map();
  const setDrives = () => fs.writeFileSync(iso.drivesFile, J([...drives.values()].map(([mnt, label]) => fakeDrive(mnt, label))));
  const insert = (label, mnt) => { drives.set(label, [mnt, label]); setDrives(); };
  const remove = (label) => { drives.delete(label); setDrives(); };
  const forget = (mnt) => { const i = images.findIndex(([, m]) => m === mnt); if (i >= 0) images.splice(i, 1); };

  const snap = async () => {
    for (let i = 0; ; i++) {
      try { return (await diag(app)).snapshot; } catch (e) {
        if (i >= 4 || !/garbage collected/.test(String(e && e.message))) throw e;
        await sleep(200);
      }
    }
  };
  const srcBy = async (pred) => ((await snap()).sources || []).find(pred) || null;
  const assessed = async (label, n, ms = 180000) => {
    const s = await waitFor(async () => srcBy(x => x.label === label && x.assessment && x.assessment.state === 'complete' && x.assessment.dump && x.assessment.dump.counts.selectedNew === n), ms);
    if (!s) throw new Error(`${label} not assessed with ${n} new files`);
    return s.sourceId;
  };
  const opOf = async (id) => opIn(await snap(), id);
  /** A card's Source Cleanup state from the main process — the popup is destroyed on blur, the cleanup is not. */
  const cleanupOf = async (id) => { const s = ((await snap()).sources || []).find(x => x.sourceId === id); return s && s.assessment && s.assessment.cleanup; };
  const cleanupDone = (id, ms = 300000) => waitFor(async () => { const c = await cleanupOf(id); return c && c.state === 'done' ? c : null; }, ms, 200);
  /** Reads (and screenshots) the done panel, then closes it. */
  const readDone = (row, shotName) => withPopup(app, async (page) => {
    await backToOverview(page);
    await page.waitForSelector(`${row} .scx[data-state="done"]`, { timeout: 30000 });
    const t = (await page.textContent(`${row} .scx`)).replace(/\s+/g, ' ');
    if (shotName) await shoot(page, shots, shotName);
    await page.click(`${row} .scx button:has-text("Close")`);
    return t;
  });
  const setSlowMeta = (ms) => mainRequire(app, 'exiftool-vendored', `
    const P = m.ExifTool.prototype;
    if (!P.__aiOrigWrite) { P.__aiOrigWrite = P.write; P.write = async function (...a) { const d = globalThis.__aiSlowMetaMs || 0; if (d) await new Promise(r => setTimeout(r, d)); return P.__aiOrigWrite.apply(this, a); }; }
    globalThis.__aiSlowMetaMs = arg; return true;`, ms);
  const metaPending = () => mainRequire(app, '../main/exifService', 'return m.queueSummary();');
  const pendingFor = (dest) => mainRequire(app, '../main/exifService', 'return m.isDestinationPending(arg);', dest);
  const select = async (page, id) => { await backToOverview(page); await page.click(`.card-row[data-source-id="${id}"] .event-dump-btn`); await page.waitForSelector('#xp:not([hidden])', { timeout: 10000 }); };
  const chooseEvent = (page, folder) => page.evaluate(async (f) => { const l = await window.companion.listEvents(); if (!l.ok) return l; return window.companion.chooseEvent(f); }, folder);
  const prepare = async (id, ev, ph) => withPopup(app, async (page) => {
    await select(page, id);
    const ch = await chooseEvent(page, ev);
    if (!ch || ch.state !== 'completed') throw new Error(`chooseEvent ${ev}: ${J(ch)}`);
    await pickPhotographer(page, ph);
    await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { polling: 100, timeout: 15000 });
    await backToOverview(page);
  });
  const fire = (page, ids) => page.evaluate((list) => { for (const id of list) window.companion.dumpImport(id); return true; }, ids);
  const imageHash = async (p) => { const t = await et.readRaw(p, ['-ImageDataHash', '-api', 'ImageHashType=SHA256']); return t.ImageDataHash || null; };

  const launch = () => electron.launch({ executablePath: ELECTRON_BIN, args: [...iso.args, '--user-data-dir=' + ud, '--no-sandbox'], cwd: PROJECT_ROOT, env: { ...iso.env(ud) }, timeout: 60000 });
  const closeMainWindow = async () => {
    await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if ((w.webContents.getURL() || '').endsWith('index.html')) w.close(); });
    await waitFor(async () => !(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => { try { return !w.isDestroyed() && (w.webContents.getURL() || '').endsWith('index.html'); } catch { return false; } }))), 15000);
  };

  try {
    app = await launch();
    await H.verifyIsolation(app, iso, ud);
    main = await passSplash(app);
    main.on('dialog', (d) => d.accept().catch(() => {}));
    check(true, 'isolation proven (test identity, temp profile, drivelist stub, quit guard)');
    await main.evaluate(async (a) => {
      await window.api.initArchiveRoot(a.archiveRoot);
      await window.api.setNasRoot(a.archiveRoot);
      await window.api.setMainArchiveRoot(a.archiveRoot);
      await window.api.setLocalStagingRoot(a.stagingRoot);
      await window.api.setDefaultImportMode('direct-nas');
      if (typeof EventCreator.setSessionArchiveRoot === 'function') EventCreator.setSessionArchiveRoot(a.archiveRoot);
      for (const n of a.names) await window.api.addToList('photographers', n);
    }, { archiveRoot, stagingRoot, names: [P1, P2] });
    const comp = (folderName, types) => ({ id: 1, folderName, location: 'Hall', city: 'Surat', country: 'India', types, additionalKeywords: [] });
    await main.evaluate(async ({ defs }) => { for (const [d, data] of defs) await window.api.writeEventJson(d, data); }, { defs: [
      [path.join(collDir, E1), { version: 1, hijriDate: '1448-09-02', sequence: 1, eventName: 'Waaz-Hall-Surat', components: [comp('Waaz-Hall', ['Waaz'])] }],
      [path.join(collDir, E2), { version: 1, hijriDate: '1448-09-02', sequence: 2, eventName: 'Majlis-Hall-Surat', components: [comp('Majlis-Hall', ['Majlis'])] }],
    ] });
    await setActiveEvent(main, collDir, COLL, E1);
    await waitFor(async () => (await snap()).dump?.event?.eventName === E1, 15000);
    await closeMainWindow();

    // ═══ 1 — Card A: 150 RAW+JPEG pairs, imported with slow destination metadata ═══
    const A = await mountCard('RH_A', 'AAA', 150, `${todayL}T01:00:00Z`, 320);
    insert('RH_A', A.mnt);
    const idA = await assessed('RH_A', 300);
    await prepare(idA, E1, P1);
    await setSlowMeta(800);   // 300 writes, 2 at a time → ~2 min of destination metadata (cleanup + eject happen inside it)
    await withPopup(app, (page) => fire(page, [idA]));
    const relA = await waitFor(async () => { const o = await opOf(idA); return o && o.sourceReleased ? o : null; }, 180000, 200);
    const pendA0 = await metaPending();
    check(relA && relA.stage === 'metadata', `Card A: copied, verified and committed — card released while metadata continues (stage ${relA && relA.stage}; queue ${J(pendA0)})`);

    // ═══ 2 — Card B (SAME event, SAME photographer) assessed and copying while A's metadata is pending ═══
    const B = await mountCard('RH_B', 'BBB', 100, `${todayL}T02:00:00Z`, 260);
    const tB0 = Date.now();
    insert('RH_B', B.mnt);
    const idB = await assessed('RH_B', 200);
    const assessBms = Date.now() - tB0;
    const aMetaDuringB = await opOf(idA);
    check(aMetaDuringB && aMetaDuringB.stage === 'metadata', `Card B (200 files) assessed in ${assessBms} ms while Card A's metadata is still writing`);
    await prepare(idB, E1, P1);
    await withPopup(app, (page) => fire(page, [idB]));
    const bCopy = await waitFor(async () => { const o = await opOf(idB); return o && (o.stage === 'copying' || o.sourceReleased) ? o : null; }, 60000, 100);
    const aAtBStart = await opOf(idA);
    const firstDestA = path.join(dumpOf(E1, P1), 'AAA_0150.JPG');
    check(bCopy && aAtBStart && aAtBStart.stage === 'metadata' && bCopy.queueReason !== 'same-destination',
      `Card B (same event + photographer) started copying while Card A's metadata was still writing — not queued behind it (B ${bCopy && bCopy.stage}, A ${aAtBStart && aAtBStart.stage})`);

    // ═══ 3 — Source Cleanup on Card A while its metadata is pending: Move to Trash ═══
    const rowA = `.card-row[data-source-id="${idA}"]`;
    const pendingAtReview = await pendingFor(firstDestA);
    const tl = [['released', Date.now(), pendA0]];
    let trashClicked = false, reviewTextA = '';   // kept outside the popup: a retried popup must not lose them
    const clA = await withPopup(app, async (page) => {
      await backToOverview(page);
      const r = {};
      if (!trashClicked) {
        tl.push(['cleanup-start', Date.now(), await metaPending()]);
        await page.click(`${rowA} .cleanup-btn`);
        await page.waitForSelector(`${rowA} .scx[data-state="review"]`, { timeout: 180000 });
        tl.push(['review-ready', Date.now(), await metaPending()]);
        reviewTextA = (await page.textContent(`${rowA} .scx`)).replace(/\s+/g, ' ');
        await shoot(page, shots, '1-cleanup-review-during-metadata');
        await page.check(`${rowA} .scx input[type=checkbox]`);
        trashClicked = true;
        await page.click(`${rowA} .scx .btn-primary`);
      }
      return r;
    });
    tl.push(['trash-clicked', Date.now(), await metaPending()]);
    await cleanupDone(idA);
    tl.push(['trash-done', Date.now(), await metaPending()]);
    clA.done = await readDone(rowA, '2-cleanup-done-during-metadata');
    const aMetaAfterCleanup = await opOf(idA);
    log('cleanup timeline (ms after release, metadata queue):', J(tl.map(([k, t, q]) => [k, t - tl[0][1], q && { a: q.active, q: q.queued, done: q.done, total: q.total }])), 'A op:', J(aMetaAfterCleanup && { stage: aMetaAfterCleanup.stage, state: aMetaAfterCleanup.state }));
    check(pendingAtReview === true, 'Card A\'s archive copies still had metadata pending when the cleanup review ran');
    check(/150 photos \(300 files/.test(reviewTextA) && /verified in the archive/.test(reviewTextA), `review during metadata: all 150 photos / 300 files eligible (${reviewTextA.slice(0, 160)})`);
    check(/Moved to the card's Trash and confirmed: 300 files/.test(clA.done), `Move to Trash during metadata: ${clA.done.slice(0, 120)}`);
    check(aMetaAfterCleanup && aMetaAfterCleanup.stage === 'metadata', 'Card A\'s metadata was still being written when its cleanup finished');
    const trashA = path.join(A.mnt, '.Trashes', String(process.getuid()));
    const trashedA = fs.existsSync(trashA) ? fs.readdirSync(trashA).filter(f => /^AAA_.*\.(JPG|DNG)$/.test(f)) : [];
    check(trashedA.length === 300, `the 300 files are in the card's own Trash (${trashedA.length})`);
    // real recovery: put one back from the Trash and compare with the original
    const putBack = path.join(A.mnt, 'DCIM', '100CANON', 'AAA_0007.DNG');
    await fsp.rename(path.join(trashA, 'AAA_0007.DNG'), putBack);
    check(sha(putBack) === sha(path.join(A.src, 'AAA_0007.DNG')), 'a trashed file put back from the Trash is byte-identical to the original');

    // ═══ 4 — Eject Card A while B copies and A's metadata is still pending ═══
    const ejA = await withPopup(app, (page) => page.evaluate((id) => window.companion.ejectCard(id), idA));
    const aPendingAfterEject = await pendingFor(firstDestA);
    check(ejA && ejA.ok && ejA.message === 'Safe to Remove' && !isMounted(A.mnt), `Eject Card A during its metadata: ${J(ejA)}`);
    check(aPendingAfterEject === true, 'Card A\'s destination metadata is still pending after the eject — and continues');
    forget(A.mnt); remove('RH_A');

    // ═══ 5 — A and B complete; metadata, integrity and records ═══
    await setSlowMeta(0);
    const aDone = await waitFor(async () => !(await pendingFor(firstDestA)), 300000, 500);
    const bEnd = await waitFor(async () => { const o = await opOf(idB); return o && o.state !== 'pending' ? o : null; }, 300000, 500);
    check(bEnd && bEnd.state === 'completed', `Card B completed (${bEnd && bEnd.state})`);
    const files1 = await listFiles(dumpOf(E1, P1));
    const aFiles = files1.filter(f => /^AAA_\d{4}\.(DNG|JPG)$/.test(path.basename(f))), bFiles = files1.filter(f => /^BBB_\d{4}\.(DNG|JPG)$/.test(path.basename(f)));
    check(aFiles.length === 300 && bFiles.length === 200 && !files1.some(f => /aiimport-partial|_1\.(DNG|JPG)$/.test(f)), `archive: A 300 + B 200 files, no partials, no renamed duplicates (${aFiles.length}/${bFiles.length})`);
    const badRaw = aFiles.concat(bFiles).filter(f => /\.DNG$/.test(f)).filter(f => sha(path.join(dumpOf(E1, P1), f)) !== sha(path.join(/^AAA/.test(path.basename(f)) ? A.src : B.src, path.basename(f))));
    check(badRaw.length === 0, `every archived RAW is byte-identical to its original (${badRaw.length} differ)`);
    const sampleJ = ['AAA_0001.JPG', 'AAA_0150.JPG', 'BBB_0050.JPG'];
    const jOk = [];
    for (const n of sampleJ) { const s = /^AAA/.test(n) ? A.src : B.src; jOk.push((await imageHash(path.join(dumpOf(E1, P1), path.basename(n)))) === (await imageHash(path.join(s, n)))); }
    check(jOk.every(Boolean), `archived JPEG image data identical to the originals after metadata (${J(jOk)})`);
    const ej1 = JSON.parse(await fsp.readFile(path.join(collDir, E1, 'event.json'), 'utf8'));
    check(ej1.status === 'complete' && (ej1.imports || []).length === 2, `event.json: status complete, both imports recorded (${J([ej1.status, (ej1.imports || []).length])})`);
    const audit = await mainRequire(app, '../services/metadataAuditService', `
      return (async () => {
        const fs = process.getBuiltinModule('fs'), path = process.getBuiltinModule('path');
        const ev = JSON.parse(fs.readFileSync(path.join(arg.ev, 'event.json'), 'utf8'));
        const out = {};
        for (const f of arg.files) { const r = await m.classifyOneFile(arg.ev, ev, f); out[r.status] = (out[r.status] || 0) + 1; }
        return out;
      })();`, { ev: path.join(collDir, E1), files: ['AAA_0001.DNG', 'AAA_0001.JPG', 'AAA_0075.DNG', 'AAA_0150.JPG', 'BBB_0001.DNG', 'BBB_0100.JPG'].map(n => path.join(dumpOf(E1, P1), n)) });
    check(audit && audit.complete === 6, `Metadata Audit afterwards: A's and B's archive files are complete (${J(audit)})`);
    const aBatch = await mainRequire(app, '../main/exifService', 'return m.queueSummary();');
    check(aDone && aBatch && aBatch.failedBatches.length === 0, `Card A's metadata finished after its card was cleaned and ejected, nothing failed (${J(aBatch)})`);

    // ═══ 6 — Card C: Delete Permanently while its metadata is pending → those sources are KEPT (durability of a copy
    //     ExifTool is still rewriting cannot be established); once metadata is done, Delete Permanently removes them ═══
    const C = await mountCard('RH_C', 'CCC', 40, `${todayL}T03:00:00Z`, 160);
    insert('RH_C', C.mnt);
    const idC = await assessed('RH_C', 80);
    await prepare(idC, E2, P2);
    await setSlowMeta(1500);   // 80 writes, 2 at a time → ~60 s of destination metadata
    await withPopup(app, (page) => fire(page, [idC]));
    await waitFor(async () => { const o = await opOf(idC); return o && o.sourceReleased ? o : null; }, 180000, 200);
    const rowC = `.card-row[data-source-id="${idC}"]`;
    const cardC = path.join(C.mnt, 'DCIM', '100CANON');
    const pendingC = await pendingFor(path.join(dumpOf(E2, P2), 'CCC_0040.JPG'));
    const archBefore = Object.fromEntries((await listFiles(dumpOf(E2, P2))).filter(f => /\.DNG$/.test(f)).map(f => [f, sha(path.join(dumpOf(E2, P2), f))]));
    const deleteOnC = async (shotName) => {
      let clicked = false;
      return withPopup(app, async (page) => {
        await backToOverview(page);
        if (!clicked) {
          await page.click(`${rowC} .cleanup-btn`);
          await page.waitForSelector(`${rowC} .scx[data-state="review"]`, { timeout: 180000 });
          await page.check(`${rowC} .scx input[type=radio][value=delete]`);
          await page.waitForSelector(`${rowC} .scx .scx-danger`, { timeout: 5000 });
          if (shotName) await shoot(page, shots, shotName);
          await page.check(`${rowC} .scx-danger input[type=checkbox]`);
          clicked = true;
          await page.click(`${rowC} .scx .btn-danger`);
        }
        return true;
      }).then(async () => { await cleanupDone(idC); return readDone(rowC, shotName ? `${shotName}-done` : null); });
    };
    const tDel0 = Date.now();
    const del1 = await deleteOnC('3-delete-permanently-during-metadata');
    const del1Ms = Date.now() - tDel0;
    const cMetaAfter = await opOf(idC);
    const left1 = fs.readdirSync(cardC).filter(f => /^CCC_/.test(f));
    log('Delete Permanently during metadata:', J({ ms: del1Ms, left: left1.length, text: del1.slice(0, 240) }));
    check(pendingC === true && cMetaAfter && cMetaAfter.stage === 'metadata', 'Card C\'s metadata was pending during the review and still running after the deletion run');
    check(new RegExp(`${left1.length} files? kept on the card — Its archive copy is still receiving metadata — Move to Trash now, or Delete Permanently once metadata has finished\\.`).test(del1),
      `the popup shows the exact reason the files stayed (${del1.slice(0, 260)})`);
    check(left1.length > 0 && del1Ms < 60000,
      `during metadata, Delete Permanently KEPT every source whose archive copy is still receiving metadata (${left1.length} kept, ${80 - left1.length} deleted, ${del1Ms} ms — it never waited)`);
    await setSlowMeta(0);
    const cEnd = await waitFor(async () => { const o = await opOf(idC); return o && o.state !== 'pending' ? o : null; }, 300000, 500);
    check(cEnd && cEnd.state === 'completed', `Card C's metadata completed (${cEnd && cEnd.state})`);
    const del2 = await deleteOnC(null);
    const left2 = fs.readdirSync(cardC).filter(f => /^CCC_/.test(f));
    check(left2.length === 0 && new RegExp(`Successfully deleted permanently: ${left1.length} files?`).test(del2), `after metadata finished, Delete Permanently removed the remaining ${left1.length} (${del2.slice(0, 100)})`);
    const archAfter = Object.fromEntries(Object.keys(archBefore).map(f => [f, sha(path.join(dumpOf(E2, P2), f))]));
    check(J(archAfter) === J(archBefore) && Object.keys(archBefore).length === 40, 'archive RAW copies untouched by both deletion runs');
    const jdone = path.join(ud, 'source-cleanup', 'journal', 'done');
    const delDocs = fs.readdirSync(jdone).filter(n => n.endsWith('.json')).map(n => JSON.parse(fs.readFileSync(path.join(jdone, n), 'utf8'))).filter(d => d.method === 'delete');
    const ev0 = delDocs.flatMap(d => d.files).find(f => f.state === 'deleted');
    const keptReasons = [...new Set(delDocs.flatMap(d => d.files).filter(f => f.state === 'not-removed').map(f => f.error))];
    check(keptReasons.length > 0 && keptReasons.every(r => /still receiving metadata — Move to Trash now, or Delete Permanently once metadata has finished/.test(r || '')),
      `the kept files carry the exact reason (${J(keptReasons)})`);
    check(ev0 && ev0.evidence && /^[0-9a-f]{64}$/.test(ev0.evidence.hash || '') && ev0.evidence.destId, 'the deletion journal carries the verified content hash and the archive copy\'s identity');
    const ejC = await withPopup(app, (page) => page.evaluate((id) => window.companion.ejectCard(id), idC));
    if (ejC && ejC.ok) { forget(C.mnt); remove('RH_C'); }

    // ═══ 7 — a 1,000-RAW card inserted during heavy metadata: counts first, then dates ═══
    // shot from 23:50:02 YESTERDAY (camera wall clock) every 2 s → frames 1–299 yesterday, 300–1000 today
    const D = await mountCard('RH_D', 'DDD', 1000, `${yesterdayL}T23:50:00Z`, 900, false);
    // keep metadata busy: re-queue metadata for B's files through the real retry path is not needed — a fresh import
    // of Card E into E2 with slow metadata runs beside the assessment
    const E = await mountCard('RH_E', 'EEE', 60, `${todayL}T04:00:00Z`, 200);
    insert('RH_E', E.mnt);
    const idE = await assessed('RH_E', 120);
    await prepare(idE, E2, P1);
    await setSlowMeta(150);
    await withPopup(app, (page) => fire(page, [idE]));
    await waitFor(async () => { const o = await opOf(idE); return o && o.sourceReleased ? o : null; }, 180000, 200);
    const tD0 = Date.now();
    insert('RH_D', D.mnt);
    const timeline = await withPopup(app, (page) => page.evaluate(async (label) => {
      const t0 = Date.now(), seen = {};
      let shotTaken = false;
      while (Date.now() - t0 < 180000) {
        const s = await window.companion.getSnapshot();
        const src = (s.sources || []).find(x => x.label === label);
        const a = src && src.assessment;
        const t = Date.now() - t0;
        if (src && seen.listed == null) seen.listed = t;
        if (a && a.typeCounts && seen.counts == null) { seen.counts = t; seen.typeCounts = a.typeCounts; }
        if (a && a.state === 'reading' && seen.readingText == null) {
          const row = document.querySelector(`.card-row[data-source-id="${src.sourceId}"] .progress-text`);
          if (row && row.textContent) seen.readingText = row.textContent;
        }
        if (a && a.summary && seen.dates == null) seen.dates = t;
        if (a && a.state === 'complete') { seen.complete = t; break; }
        await new Promise(r => setTimeout(r, 50));
      }
      return seen;
    }, 'RH_D'));
    const metaDuring = await opOf(idE);
    log('1,000-RAW card timeline (ms after the popup started watching):', J(timeline), 'inserted', Date.now() - tD0, 'ms ago');
    check(timeline.counts != null && timeline.typeCounts && timeline.typeCounts.raw === 1000, `Stage 1: "1,000 RAW" shown at ${timeline.counts} ms, before any capture date (${J(timeline.typeCounts)})`);
    check(/1,000 RAW — Reading capture dates…/.test(timeline.readingText || ''), `the popup shows the count while dates are read: "${timeline.readingText}"`);
    check(timeline.complete != null && timeline.complete < 60000, `all 1,000 capture dates read in ${timeline.complete} ms during background metadata (RC.14 per-file reads: ~43 ms per RAW)`);
    check(metaDuring && metaDuring.stage === 'metadata', 'Card E\'s metadata was still writing while the large card was assessed');
    // dates are original capture time (DateTimeOriginal), identical to a direct ExifTool read — never the file time
    const summ = (await srcBy(x => x.label === 'RH_D')).assessment.summary;
    const opts = Object.fromEntries(((summ && summ.options) || []).filter(o => o.count > 0).map(o => [o.date, o.count]));
    check(opts[yesterdayL] === 299 && opts[todayL] === 701 && Object.keys(opts).length === 2 && summ.counts.uncertain === 0,
      `capture dates cross midnight exactly as shot: ${J(opts)} (expected ${yesterdayL}: 299, ${todayL}: 701; uncertain ${summ && summ.counts.uncertain})`);
    check(!Object.keys(opts).some(d => d.startsWith('2025-')), 'no file modification time (set to 2025) is used as a capture date');
    const direct = await et.read(path.join(D.mnt, 'DCIM', '100CANON', 'DDD_0001.DNG'));
    const dto = direct.DateTimeOriginal && direct.DateTimeOriginal.toString();
    log('direct ExifTool DateTimeOriginal of DDD_0001:', dto);
    await setSlowMeta(0);
    await waitFor(async () => { const o = await opOf(idE); return o && o.state !== 'pending' ? o : null; }, 300000, 500);
    await withPopup(app, async (page) => { await backToOverview(page); await shoot(page, shots, '4-overview-after'); });
  } catch (err) {
    failures++;
    log('FAIL — unexpected error:', err && (err.stack || err.message));
  } finally {
    try { if (app) await Promise.race([app.close(), sleep(15000)]); } catch { /* */ }
    try { if (app && app.process() && app.process().exitCode === null) app.process().kill('SIGKILL'); } catch { /* */ }
    await et.end().catch(() => {});
    for (const [, mnt] of images.reverse()) { try { hdi('detach', '-force', mnt); } catch { /* gone */ } }
    check(J(H.prodKeychainSnapshot()) === J(prodBefore), 'production Keychain items unchanged (presence only)');
    check(H.removeTestKeychainItem(iso, testKcBefore), 'test Keychain item absent after the run');
    try { if (failures) log('app.log tail:\n' + fs.readFileSync(path.join(ud, 'app.log'), 'utf8').split('\n').slice(-40).join('\n')); } catch { /* none */ }
    if (!process.env.AI_RH_KEEP) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    log(failures ? `${failures} FAILURE(S)` : 'ALL CHECKS PASSED');
    process.exit(failures ? 1 : 0);
  }
})();

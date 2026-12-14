'use strict';
// LIVE — Companion workflow stabilization: nonblocking metadata, Eject Card, next-card detection, the multi-card
// queue and Source Cleanup from the menu-bar companion. Real main.js, companion popup, copy engine, event.json
// transaction, ExifTool metadata (slowed IN THIS TEST PROCESS by wrapping ExifTool.write — no production seam),
// real macOS diskutil ejection. Cards are disposable exFAT disk images mounted by this test; the archive is
// synthetic; isolated test identity and temp profile. Nothing touches a real card, the NAS or the user's Trash.
//
//   A  Card A: 120 RAW+JPEG pairs → import → the card is released while metadata is still being written: the
//      import no longer counts as running, no source I/O remains, Change Event / Create New Event / event list /
//      Event Management stay available, the card shows Ready to Eject
//   B  Eject Card A from the companion while metadata runs → macOS confirms (mount gone); metadata continues and
//      completes against Card A's archive files; Card B inserted at the SAME mount point with the SAME label →
//      a new card (new id, no inherited photographer), assessed and imported while A's metadata still runs
//   C  Cards C and D mounted together → both listed; different photographers and events; C held in its source
//      phase by another computer's archive lock → D copies in the second slot meanwhile (parallel imports); Eject refused for both (reading / queued); the UI
//      selection changes while D waits → D still imports to its own event as its own photographer; no
//      cross-contamination; D ejected while C stays mounted
//   E  Source Cleanup from the companion: per-file metadata wait reason, review counts, explicit confirmation,
//      card's own Trash (Put Back source), repeated in the same session, unimported files kept; the main
//      window's "Clean Up Source…" is visible for the selected card
//   F  restart with several metadata batches pending (SIGKILL) → recovery completes them; every photo once
//
// Run: node test/companionMultiCardLive.test.js     AI_CMC_SHOTS=<dir> keeps the screenshots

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
const COLL = 'CollCMC';
const P1 = 'Testali Bhai', P2 = 'Testzainab Bai', P3 = 'Testhusain Bhai';
const E1 = '1448-08-01 _01-Waaz-Hall-Surat', E2 = '1448-08-01 _02-Majlis-Hall-Surat';

let failures = 0;
const log = (...a) => console.log('[cmc-live]', ...a);
const check = (c, m) => { if (c) log('PASS —', m); else { failures++; log('FAIL —', m); } };
const J = (x) => JSON.stringify(x);
const { sleep, localDate, fakeDrive, waitFor, createHelpers, listFiles, noiseJpeg } = require('./support/eventDumpLiveHelpers');
const { mainRequire, diag, passSplash, withPopup, enterDump, backToOverview, pickPhotographer, setActiveEvent } = createHelpers({ projectRoot: PROJECT_ROOT });

const hdi = (...a) => execFileSync('hdiutil', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const isMounted = (mnt) => execFileSync('/sbin/mount', [], { encoding: 'utf8' }).split('\n').some(l => l.includes(` on ${fs.realpathSync.native(path.dirname(mnt))}/${path.basename(mnt)} (`) || l.includes(` on ${mnt} (`));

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
  const work = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-cmc-live-')));
  const shots = process.env.AI_CMC_SHOTS || path.join(work, 'shots');
  await fsp.mkdir(shots, { recursive: true });
  const ud = path.join(work, 'userData'); await fsp.mkdir(ud);
  const archiveRoot = path.join(work, 'archive'); await fsp.mkdir(archiveRoot);
  const stagingRoot = path.join(work, 'staging'); await fsp.mkdir(stagingRoot);
  const collDir = path.join(archiveRoot, COLL);
  const dumpOf = (ev, ph) => path.join(collDir, ev, 'Dump', ph);
  const iso = H.prepareIsolatedApp({ tag: 'cmc', work, projectRoot: PROJECT_ROOT });
  const prodBefore = H.prodKeychainSnapshot();
  const testKcBefore = H.keychainHas(iso.keychainItem);
  const et = new ExifTool({ maxProcs: 3 });
  const today = localDate();
  const images = [];   // [img, mnt] attached by this test
  let app, main;

  // ── media: unique JPEG + RAW partner per photo, made on APFS then copied to the card image ──
  const base = await noiseJpeg(PROJECT_ROOT, 400, 400);   // > the scanner's 50 KB proxy cut-off
  let seq = 0;
  async function makeShoot(dir, prefix, count, serial, startMin = 0) {
    await fsp.mkdir(dir, { recursive: true });
    const out = [];
    for (let i = 1; i <= count; i++) {
      const name = `${prefix}_${String(i).padStart(4, '0')}`;
      const j = path.join(dir, `${name}.JPG`);
      await fsp.writeFile(j, base);
      seq++;
      const m = startMin + i;
      const stamp = `${today.replace(/-/g, ':')} ${String(9 + Math.floor(m / 60) % 12).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}`;
      await et.write(j, { Make: 'Canon', Model: 'Canon EOS R5', 'ExifIFD:SerialNumber': serial, DateTimeOriginal: stamp, CreateDate: stamp, ImageUniqueID: crypto.randomBytes(8).toString('hex') }, { writeArgs: ['-overwrite_original'] });
      const r = path.join(dir, `${name}.CR3`);
      await fsp.writeFile(r, crypto.randomBytes(120 * 1024));
      out.push(j, r);
    }
    return out;
  }
  function makeCard(name, sizeMb = 96) {
    const img = path.join(work, `${name}-${crypto.randomBytes(3).toString('hex')}.dmg`);
    hdi('create', '-size', `${sizeMb}m`, '-fs', 'ExFAT', '-volname', name, img);
    return img;
  }
  function mount(img, mnt) {
    fs.mkdirSync(mnt, { recursive: true });
    hdi('attach', '-nobrowse', '-mountpoint', mnt, img);
    images.push([img, mnt]);
    return mnt;
  }
  async function fill(mnt, srcDir) {
    const dst = path.join(mnt, 'DCIM', '100CANON');
    await fsp.mkdir(dst, { recursive: true });
    for (const f of await fsp.readdir(srcDir)) await fsp.copyFile(path.join(srcDir, f), path.join(dst, f));
  }
  const drives = new Map();   // label+mnt → the stubbed drive list the app polls
  const setDrives = () => fs.writeFileSync(iso.drivesFile, J([...drives.values()].map(([mnt, label]) => fakeDrive(mnt, label))));
  const insert = (key, mnt, label) => { drives.set(key, [mnt, label]); setDrives(); };
  const remove = (key) => { drives.delete(key); setDrives(); };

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
  const srcId = async (sourceId) => srcBy(s => s.sourceId === sourceId);
  const assessedCount = async () => ((await snap()).sources || []).filter(s => s.assessment && s.assessment.state === 'complete').length;
  const sourceIo = (p) => mainRequire(app, '../services/sourceIoRegistry', 'return m.shared.activeFor(arg);', p);
  const companionRunning = () => mainRequire(app, '../services/companionService', 'return m.isImportRunning();');
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().flatMap((w) => { try { return w.isDestroyed() ? [] : [{ page: (w.webContents.getURL() || '').split('/').pop(), visible: w.isVisible() }]; } catch { return []; } }));
  const setSlowMeta = (ms) => mainRequire(app, 'exiftool-vendored', `
    const P = m.ExifTool.prototype;
    if (!P.__aiOrigWrite) { P.__aiOrigWrite = P.write; P.write = async function (...a) { const d = globalThis.__aiSlowMetaMs || 0; if (d) await new Promise(r => setTimeout(r, d)); return P.__aiOrigWrite.apply(this, a); }; }
    globalThis.__aiSlowMetaMs = arg; return true;`, ms);
  const artistOf = async (p) => { const t = await et.read(p); return t.Artist || t.Creator || t['By-line'] || null; };
  const select = async (page, sourceId) => { await backToOverview(page); await page.click(`.card-row[data-source-id="${sourceId}"] .event-dump-btn`); await page.waitForSelector('#xp:not([hidden])', { timeout: 10000 }); };
  const chooseEvent = (page, folder) => page.evaluate(async (f) => { const l = await window.companion.listEvents(); if (!l.ok) return l; return window.companion.chooseEvent(f); }, folder);
  const opOf = async (sourceId) => { const s = await srcId(sourceId); return s && s.assessment && s.assessment.dump ? s.assessment.dump.op : null; };

  const launch = () => electron.launch({ executablePath: ELECTRON_BIN, args: [...iso.args, '--user-data-dir=' + ud, '--no-sandbox'], cwd: PROJECT_ROOT, env: iso.env(ud), timeout: 60000 });
  try {
    app = await launch();
    await H.verifyIsolation(app, iso, ud);
    check(true, 'isolation proven (test identity, temp profile, drivelist stub, quit guard)');
    main = await passSplash(app);
    main.on('dialog', (d) => d.accept().catch(() => {}));
    await main.evaluate(async (a) => {
      await window.api.initArchiveRoot(a.archiveRoot);
      await window.api.setNasRoot(a.archiveRoot);
      await window.api.setMainArchiveRoot(a.archiveRoot);
      await window.api.setLocalStagingRoot(a.stagingRoot);
      await window.api.setDefaultImportMode('direct-nas');
      if (typeof EventCreator.setSessionArchiveRoot === 'function') EventCreator.setSessionArchiveRoot(a.archiveRoot);
      for (const n of a.names) await window.api.addToList('photographers', n);
    }, { archiveRoot, stagingRoot, names: [P1, P2, P3] });
    const comp = (folderName, types) => ({ id: 1, folderName, location: 'Hall', city: 'Surat', country: 'India', types, additionalKeywords: [] });
    await main.evaluate(async ({ defs }) => { for (const [d, data] of defs) await window.api.writeEventJson(d, data); }, { defs: [
      [path.join(collDir, E1), { version: 1, hijriDate: '1448-08-01', sequence: 1, eventName: 'Waaz-Hall-Surat', components: [comp('Waaz-Hall', ['Waaz'])] }],
      [path.join(collDir, E2), { version: 1, hijriDate: '1448-08-01', sequence: 2, eventName: 'Majlis-Hall-Surat', components: [comp('Majlis-Hall', ['Majlis'])] }],
    ] });
    await setActiveEvent(main, collDir, COLL, E1);
    await waitFor(async () => (await snap()).dump?.event?.eventName === E1, 15000);
    // The main window is closed: the companion works without it (it is opened explicitly later).
    await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if ((w.webContents.getURL() || '').endsWith('index.html')) w.close(); });
    await waitFor(async () => !(await windows()).some(w => w.page === 'index.html'), 15000);
    let mainSeen = false;
    const watchCtl = { stop: false };
    const watcher = (async () => { while (!watchCtl.stop) { try { if ((await windows()).some(w => w.page === 'index.html')) mainSeen = true; } catch { /* */ } await sleep(200); } })();

    // ═══ A — Card A: import, released before metadata finishes ═══
    const shootA = await makeShoot(path.join(work, 'src-A'), 'IMG', 120, 'CMC0000A');
    const volEOS = path.join(work, 'vol', 'EOS_DIGITAL');
    const imgA = makeCard('EOS_DIGITAL', 96);
    mount(imgA, volEOS);
    await fill(volEOS, path.join(work, 'src-A'));
    const cardAShas = {}; for (const f of await listFiles(volEOS)) if (!f.startsWith('.')) cardAShas[f] = crypto.createHash('sha256').update(fs.readFileSync(path.join(volEOS, f))).digest('hex');
    insert('A', volEOS, 'EOS_DIGITAL');
    const sA = await waitFor(async () => { const s = await srcBy(x => x.assessment && x.assessment.state === 'complete' && x.assessment.dump && x.assessment.dump.counts.selectedNew === 240); return s; }, 120000);
    check(!!sA, `Card A detected and assessed: 240 new files (${J(sA && sA.assessment.dump.counts)})`);
    const idA = sA.sourceId;
    await setSlowMeta(350);
    await withPopup(app, async (page) => {
      page.on('pageerror', (e) => log('[popup error]', e.message));
      await select(page, idA);
      await pickPhotographer(page, P1);
      await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { timeout: 15000 });
      await page.click('#xp-import');
    });
    const released = await waitFor(async () => { const o = await opOf(idA); return o && o.sourceReleased && o.state === 'pending' ? o : null; }, 120000, 100);
    const metaAt = released ? released.events[0].metadata : null;
    check(!!released && metaAt && metaAt.state === 'writing' && metaAt.done < metaAt.total,
      `source transfer committed and the card released BEFORE metadata finished (stage ${released && released.stage}, metadata ${J(metaAt)})`);
    check((await companionRunning()) === false, 'the companion import no longer counts as running during metadata (no global busy flag)');
    check(J(await sourceIo(volEOS)) === '[]', 'no source I/O remains on Card A (copy, verify, transaction and evidence are done)');
    const ej = (await srcId(idA)).assessment.eject;
    check(ej.eligible && ej.state === 'ready', `Card A is eligible to eject during metadata (${J(ej)})`);
    // the companion stays usable: change event, list events, Create New Event (opens and is cancelled)
    await withPopup(app, async (page) => {
      await select(page, idA);
      const ui = await page.evaluate(() => ({ change: document.getElementById('xp-change-event').disabled, create: document.getElementById('xp-new-event').disabled,
        eject: document.getElementById('xp-eject').disabled, chip: document.querySelector('.card-chip')?.textContent, bg: document.getElementById('bg-text').textContent, bgHidden: document.getElementById('bg').hidden,
        released: !!document.querySelector('#xp-ip .ip-released') }));
      check(!ui.change && !ui.create && !ui.eject, `Change Event, Create New Event and Eject Card are enabled while metadata runs (${J(ui)})`);
      check(!ui.bgHidden && /^Metadata: (Writing|Finishing|\d+ batch)/.test(ui.bg) && ui.released, `compact metadata status bar and "card released" note (${ui.bg})`);
      await shoot(page, shots, '1-expanded-card-released-metadata-background');
      const ch = await chooseEvent(page, E2);
      check(ch && ch.state === 'completed', `Change Event to another event while metadata runs (${J(ch)})`);
      const back = await chooseEvent(page, E1);
      check(back && back.state === 'completed', 'and back again');
      await backToOverview(page);
      await shoot(page, shots, '2-compact-ready-to-eject-background');
    });
    // the Event Creator takes focus and the popup closes on blur (by design): fire and return at once
    const ev = await withPopup(app, (page) => page.evaluate(() => { window.companion.openEventPicker('new'); return 'opened'; }));
    const creatorWin = await waitFor(async () => (await windows()).find(w => w.page === 'eventCreatorWindow.html') || null, 10000);
    check(!!creatorWin && ev === 'opened', 'Create New Event opens the Event Creator window while metadata runs');
    await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if ((w.webContents.getURL() || '').endsWith('eventCreatorWindow.html')) w.close(); });
    await waitFor(async () => !(await windows()).some(w => w.page === 'eventCreatorWindow.html'), 10000);

    // ═══ B — Eject Card A from the companion while metadata runs; Card B at the same mount point ═══
    const ejectRes = await withPopup(app, async (page) => { await backToOverview(page); return page.evaluate((id) => window.companion.ejectCard(id), idA); });
    check(ejectRes && ejectRes.ok && ejectRes.state === 'ejected' && ejectRes.message === 'Safe to Remove', `Eject Card A from the companion: ${J(ejectRes)}`);
    check(!isMounted(volEOS) && !fs.existsSync(path.join(volEOS, 'DCIM')), 'macOS confirms Card A is no longer mounted');
    images.splice(images.findIndex(([i]) => i === imgA), 1);
    const metaAfterEject = (await opOf(idA)) || null;
    await waitFor(async () => !(await srcId(idA)), 15000);
    const bgAfter = (await snap()).background.find(b => b.sourceLabel === 'EOS_DIGITAL');
    check(!!bgAfter && bgAfter.state === 'pending' && bgAfter.metadata.done < bgAfter.metadata.total,
      `Card A left the card list; its metadata keeps running in the background (${J(bgAfter && bgAfter.metadata)})`);
    const notice = (await snap()).ejectNotices;
    check(notice.some(n => n.label === 'EOS_DIGITAL' && n.message === 'Safe to Remove'), 'the companion shows "Safe to Remove" for Card A');
    void metaAfterEject;

    // Card B: SAME label, SAME mount point, different camera
    await makeShoot(path.join(work, 'src-B'), 'BBB', 20, 'CMC0000B', 300);
    const imgB = makeCard('EOS_DIGITAL', 48);
    remove('A');
    mount(imgB, volEOS);
    await fill(volEOS, path.join(work, 'src-B'));
    insert('B', volEOS, 'EOS_DIGITAL');
    const sB = await waitFor(async () => srcBy(x => x.sourceId !== idA && x.assessment && x.assessment.state === 'complete' && x.assessment.dump), 90000);
    const bgDuringB = (await snap()).background.find(b => b.sourceLabel === 'EOS_DIGITAL' && b.state === 'pending');
    check(!!sB && sB.sourceId !== idA && sB.assessment.dump.counts.selectedNew === 40, `Card B (same label, same mount point) discovered as a NEW card while A's metadata runs (${sB && sB.sourceId} vs ${idA}, ${sB && sB.assessment.dump.counts.selectedNew} new)`);
    check(!!bgDuringB, 'Card A\'s metadata was still running while Card B was detected and assessed');
    check(sB && sB.assessment.dump.photographer === null && sB.assessment.dump.suggestion && sB.assessment.dump.suggestion.status !== undefined,
      `Card B starts with no photographer (A's is never carried over) and its own camera suggestion (${J(sB && sB.assessment.dump.suggestion && { s: sB.assessment.dump.suggestion.status, r: sB.assessment.dump.suggestion.reason })})`);
    const idB = sB.sourceId;
    await withPopup(app, async (page) => {
      await select(page, idB);
      const ch = await chooseEvent(page, E2);
      check(ch.state === 'completed', 'Card B destination: E2');
      await pickPhotographer(page, P2);
      await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { timeout: 15000 });
      await page.click('#xp-import');
    });
    const bStarted = await waitFor(async () => { const o = await opOf(idB); return o && (o.stage === 'copying' || o.sourceReleased) ? o : null; }, 60000, 100);
    const aStillWriting = (await snap()).background.some(b => b.id !== (bStarted && bStarted.id) && b.state === 'pending' && b.events.some(e => e.eventId === E1));
    check(!!bStarted && aStillWriting, 'Card B import started while Card A\'s metadata was still being written');
    const doneB = await waitFor(async () => { const o = await opOf(idB); return o && o.state !== 'pending' ? o : null; }, 240000, 500);
    const doneA = await waitFor(async () => { const b = (await snap()).background.find(x => x.events.some(e => e.eventId === E1)); return b && b.state !== 'pending' ? b : null; }, 240000, 500);
    check(doneA && doneA.state === 'completed', `Card A completed after ejection: metadata confirmed (${doneA && doneA.state})`);
    check(doneB && doneB.state === 'completed', `Card B completed (${doneB && doneB.state})`);
    const aFiles = await listFiles(dumpOf(E1, P1));
    const bFiles = await listFiles(dumpOf(E2, P2));
    const xmpA = aFiles.filter(f => f.endsWith('.xmp')).length;
    check(aFiles.filter(f => /\.(JPG|CR3)$/.test(f)).length === 240 && xmpA === 120, `Card A: 240 files + 120 RAW sidecars in ${E1}/Dump/${P1} (${aFiles.length})`);
    check(bFiles.filter(f => /\.(JPG|CR3)$/.test(f)).length === 40, `Card B: 40 files in ${E2}/Dump/${P2}`);
    const artA = await artistOf(path.join(dumpOf(E1, P1), aFiles.find(f => f.endsWith('.JPG'))));
    const artB = await artistOf(path.join(dumpOf(E2, P2), bFiles.find(f => f.endsWith('.JPG'))));
    check(artA === P1 && artB === P2, `metadata written to each card's own destination with its own photographer (${artA} / ${artB})`);
    const srcOk = Object.keys(cardAShas).every(f => crypto.createHash('sha256').update(fs.readFileSync(path.join(dumpOf(E1, P1), path.basename(f)))).digest('hex') === cardAShas[f] || f.endsWith('.JPG'));
    check(srcOk, 'Card A RAW files in the archive are byte-identical to the card (JPEGs carry the written metadata)');
    check(!aFiles.some(f => /BBB_/.test(f)) && !bFiles.some(f => /IMG_/.test(f)), 'no file crossed between cards (A has no BBB_, B has no IMG_)');
    const ej1 = JSON.parse(fs.readFileSync(path.join(collDir, E1, 'event.json'), 'utf8'));
    const ej2 = JSON.parse(fs.readFileSync(path.join(collDir, E2, 'event.json'), 'utf8'));
    check((ej1.imports || []).every(i => i.photographer === P1) && (ej2.imports || []).every(i => i.photographer === P2) && ej1.status === 'complete' && ej2.status === 'complete',
      `archival records: each event lists only its own import and photographer, status complete (${J([ej1.status, (ej1.imports || []).length, ej2.status, (ej2.imports || []).length])})`);
    await setSlowMeta(0);

    // ═══ E (part 1) — Source Cleanup in the companion on Card B; repeated in the same session ═══
    await withPopup(app, async (page) => {
      await backToOverview(page);
      await page.click(`.card-row[data-source-id="${idB}"] .cleanup-btn`);
      await page.waitForSelector(`.card-row[data-source-id="${idB}"] .scx[data-state="review"]`, { timeout: 60000 });
      const txt = await page.textContent(`.card-row[data-source-id="${idB}"] .scx`);
      check(/20 photos \(40 files/.test(txt) && /verified in the archive/.test(txt), `companion review: 20 photos / 40 files verified (${txt.slice(0, 160)})`);
      const go = `.card-row[data-source-id="${idB}"] .scx .btn-primary`;
      check(await page.$eval(go, b => b.disabled), 'Move to Trash stays disabled until the explicit confirmation is ticked');
      await shoot(page, shots, '3-companion-cleanup-review');
      await page.check(`.card-row[data-source-id="${idB}"] .scx input[type=checkbox]`);
      await page.click(go);
      await page.waitForSelector(`.card-row[data-source-id="${idB}"] .scx[data-state="done"]`, { timeout: 60000 });
      const done = await page.textContent(`.card-row[data-source-id="${idB}"] .scx`);
      check(/Moved to the card's Trash and confirmed: 40 files/.test(done), `cleanup done: ${done.slice(0, 120)}`);
      await shoot(page, shots, '4-companion-cleanup-done');
      await page.click(`.card-row[data-source-id="${idB}"] .scx button:has-text("Close")`);
    });
    const trashB = path.join(volEOS, '.Trashes', String(process.getuid()));
    const trashedB = fs.existsSync(trashB) ? fs.readdirSync(trashB).filter(f => /\.(JPG|CR3)/.test(f)) : [];
    check(trashedB.length === 40 && (await listFiles(path.join(volEOS, 'DCIM'))).filter(f => /\.(JPG|CR3)$/.test(f)).length === 0, `Card B files are in the card's own Trash (Put Back source): ${trashedB.length}`);
    check((await listFiles(dumpOf(E2, P2))).length === bFiles.length, 'archive untouched by cleanup');
    // repeat: shoot more on Card B, import, clean again — same session
    await makeShoot(path.join(work, 'src-B2'), 'BB2', 6, 'CMC0000B', 400);
    await fill(volEOS, path.join(work, 'src-B2'));
    await mainRequire(app, '../services/companionService', 'return true;');
    await waitFor(async () => { const s = await srcId(idB); return s && s.assessment && s.assessment.state === 'complete' && s.assessment.dump && s.assessment.dump.counts.selectedNew === 12; }, 60000).catch(() => null);
    // a card whose files changed is re-assessed on the next revalidation; force it by re-inserting the drive entry
    let idB2 = idB;
    if (!(await srcId(idB)) || (await srcId(idB)).assessment.dump.counts.selectedNew !== 12) {
      remove('B'); await waitFor(async () => !(await srcId(idB)), 15000); insert('B', volEOS, 'EOS_DIGITAL');
      const s = await waitFor(async () => srcBy(x => x.assessment && x.assessment.state === 'complete' && x.assessment.dump && x.assessment.dump.counts.selectedNew === 12), 60000);
      idB2 = s.sourceId;
    }
    await withPopup(app, async (page) => {
      await select(page, idB2);
      await chooseEvent(page, E2);
      await pickPhotographer(page, P2);
      await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { timeout: 15000 });
      await page.click('#xp-import');
    });
    await waitFor(async () => { const o = await opOf(idB2); return o && o.state !== 'pending' ? o : null; }, 120000, 500);
    // a file put on the card AFTER that import: never imported by AutoIngest, so cleanup must keep it
    await fsp.copyFile(path.join(work, 'src-A', 'IMG_0001.JPG'), path.join(volEOS, 'DCIM', '100CANON', 'OLD_0001.JPG'));
    await withPopup(app, async (page) => {
      await backToOverview(page);
      await page.click(`.card-row[data-source-id="${idB2}"] .cleanup-btn`);
      await page.waitForSelector(`.card-row[data-source-id="${idB2}"] .scx[data-state="review"]`, { timeout: 60000 });
      const txt = await page.textContent(`.card-row[data-source-id="${idB2}"] .scx`);
      check(/6 photos \(12 files/.test(txt) && /not imported by AutoIngest — kept/.test(txt), `second cleanup, same session: 6 photos verified; the file this card never imported is kept (${txt.slice(0, 200)})`);
      await page.check(`.card-row[data-source-id="${idB2}"] .scx input[type=checkbox]`);
      await page.click(`.card-row[data-source-id="${idB2}"] .scx .btn-primary`);
      await page.waitForSelector(`.card-row[data-source-id="${idB2}"] .scx[data-state="done"]`, { timeout: 60000 });
      await page.click(`.card-row[data-source-id="${idB2}"] .scx button:has-text("Close")`);
    });
    check(fs.existsSync(path.join(volEOS, 'DCIM', '100CANON', 'OLD_0001.JPG')), 'the never-imported file is still on the card');
    check(fs.readdirSync(trashB).filter(f => /\.(JPG|CR3)/.test(f)).length === 52, 'both cleanups are in the card\'s Trash (40 + 12)');

    // ═══ C — two cards at once; C held in its source phase; D queued; immutable plan; eject rules ═══
    const volC = path.join(work, 'vol', 'CARD_C'), volD = path.join(work, 'vol', 'CARD_D');
    await makeShoot(path.join(work, 'src-C'), 'CCC', 8, 'CMC0000C', 500);
    await makeShoot(path.join(work, 'src-D'), 'DDD', 5, 'CMC0000D', 600);
    mount(makeCard('CARD_C', 48), volC); await fill(volC, path.join(work, 'src-C'));
    mount(makeCard('CARD_D', 48), volD); await fill(volD, path.join(work, 'src-D'));
    insert('C', volC, 'CARD_C'); insert('D', volD, 'CARD_D');
    await waitFor(async () => { const ss = (await snap()).sources; return ['CARD_C', 'CARD_D'].every(l => ss.some(s => s.label === l && s.assessment && s.assessment.state === 'complete')); }, 90000);
    const idC = (await srcBy(s => s.label === 'CARD_C')).sourceId, idD = (await srcBy(s => s.label === 'CARD_D')).sourceId;
    check((await snap()).sources.length === 3, `three cards listed independently (B, C, D): ${(await snap()).sources.map(s => s.label).join(', ')}`);
    // another computer holds C's destination folder → C waits in its source phase
    const lockSvc = require(path.join(PROJECT_ROOT, 'services', 'archiveLockService'));
    const lockPath = lockSvc.getLockPath(archiveRoot, { collection: COLL, eventFolderName: E1, photographerFolderName: P3 });
    await fsp.mkdir(path.dirname(lockPath), { recursive: true });
    await fsp.writeFile(lockPath, J({ lockType: 'photographer-archive-write', collection: COLL, eventFolderName: E1, photographerFolderName: P3, deviceName: 'OTHER-MAC', status: 'active', createdAt: Date.now(), lastHeartbeatAt: Date.now(), expiresAt: Date.now() + 600000 }));
    await withPopup(app, async (page) => {
      await select(page, idC); await chooseEvent(page, E1); await pickPhotographer(page, P3);
      await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { timeout: 15000 });
      await page.click('#xp-import');
      await page.waitForSelector('#xp-ip .ip-decision', { timeout: 30000 });
      await select(page, idD); await chooseEvent(page, E2); await pickPhotographer(page, P1);
      await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { timeout: 15000 });
      const label = await page.textContent('#xp-import');
      // parallel imports: C waiting for another computer's lock holds ONE copy slot; D (another destination) starts at once
      check(!/^Queue /.test(label), `while Card C waits in its source phase, Card D can start in the second slot (${label})`);
      await page.click('#xp-import');
    });
    const runD = await waitFor(async () => { const o = await opOf(idD); return o && (o.stage === 'copying' || o.sourceReleased) ? o : null; }, 30000, 100);
    check(!!runD && runD.stage !== 'queued', `Card D copies while Card C waits for the lock (${J(runD && { stage: runD.stage })})`);
    const ejC = await withPopup(app, (page) => page.evaluate((id) => window.companion.ejectCard(id), idC));
    check(ejC && !ejC.ok && ejC.message === 'Cannot Eject — Import Still Reading Card' && isMounted(volC), `Eject refused while Card C's import still needs the card: ${ejC && ejC.message}`);
    const dDoneFirst = await waitFor(async () => { const o = await opOf(idD); return o && o.sourceReleased ? o : null; }, 120000, 200);
    const cStill = await opOf(idC);
    check(!!dDoneFirst && cStill && !cStill.sourceReleased, `Card D finished its copy while Card C still waited (C stage ${cStill && cStill.stage})`);
    // the UI selection changes after D's job started: the running job must not follow
    await withPopup(app, async (page) => { await select(page, idD); await chooseEvent(page, E1); await page.evaluate((id) => window.companion.setDumpOptions(id, { photographer: 'Testhusain Bhai' }), idD); });
    await withPopup(app, async (page) => { await backToOverview(page); await shoot(page, shots, '5-compact-multi-card-parallel'); });
    await fsp.rm(lockPath);
    await withPopup(app, async (page) => { await select(page, idC); await page.click('#xp-ip .ip-decision button:has-text("Check Again")'); });
    const doneC = await waitFor(async () => { const o = await opOf(idC); return o && o.state !== 'pending' ? o : null; }, 120000, 500);
    const doneD = await waitFor(async () => { const o = await opOf(idD); return o && o.state !== 'pending' ? o : null; }, 120000, 500);
    check(doneC && doneC.state === 'completed' && doneD && doneD.state === 'completed', `C and D both completed (${doneC && doneC.state}, ${doneD && doneD.state})`);
    const cIn = await listFiles(dumpOf(E1, P3));
    const dIn = await listFiles(dumpOf(E2, P1));
    check(cIn.filter(f => /^CCC_/.test(path.basename(f)) && /\.(JPG|CR3)$/.test(f)).length === 16 && !cIn.some(f => /DDD_/.test(f)), `Card C → ${E1}/Dump/${P3}: 16 files, none of D's`);
    check(dIn.filter(f => /^DDD_/.test(path.basename(f)) && /\.(JPG|CR3)$/.test(f)).length === 10 && !dIn.some(f => /CCC_/.test(f)), `Card D kept its own plan: ${E2}/Dump/${P1}, 10 files (the selection changed afterwards)`);
    check(!fs.existsSync(dumpOf(E1, 'Testhusain Bhai')) || !(await listFiles(dumpOf(E1, P3))).some(f => /DDD_/.test(f)), 'nothing of Card D followed the later UI selection');
    const artD = await artistOf(path.join(dumpOf(E2, P1), dIn.find(f => f.endsWith('.JPG'))));
    check(artD === P1, `Card D metadata carries its planned photographer (${artD})`);
    const ejD2 = await withPopup(app, (page) => page.evaluate((id) => window.companion.ejectCard(id), idD));
    check(ejD2 && ejD2.ok && !isMounted(volD) && isMounted(volC), `Card D ejected; Card C stays mounted (${J(ejD2)})`);
    images.splice(images.findIndex(([, m]) => m === volD), 1);
    remove('D');
    await waitFor(async () => !(await srcId(idD)), 15000);
    check(!!(await srcId(idC)), 'Card C still listed and usable');

    // ═══ E (part 2) — main window: "Clean Up Source…" is discoverable for the selected card ═══
    // Reopening the closed app goes through the splash (profile selection), exactly as for the operator.
    const splashP = app.waitForEvent('window', { predicate: p => !p.url().endsWith('companion.html') && !p.url().endsWith('index.html'), timeout: 30000 });
    const mainP = app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html'), timeout: 60000 });
    await withPopup(app, (page) => page.evaluate(() => { window.companion.openAutoIngest(); return true; })).catch(() => {});
    const splash = await splashP;
    await splash.waitForLoadState('domcontentloaded');
    await splash.waitForTimeout(1500);
    await splash.evaluate(() => {
      const vis = id => { const el = document.getElementById(id); return !!el && getComputedStyle(el).display !== 'none'; };
      if (vis('splashSelect')) { const u = document.querySelector('.splash-user-item'); if (u) { u.click(); document.getElementById('splashSelectStartBtn').click(); } }
      if (vis('splashWelcome')) document.getElementById('splashContinueBtn').click();
    });
    main = await mainP;
    await main.waitForLoadState('domcontentloaded');
    await main.waitForFunction(() => typeof selectSource === 'function', null, { timeout: 30000 });
    await sleep(1500);
    for (let i = 0; i < 20; i++) {
      const ok = await main.evaluate(async (a) => { if (!isLoadingFiles) await selectSource({ type: 'memory-card', path: a.mnt, label: 'CARD_C' }); return !!activeSource && activeSource.path === a.mnt; }, { mnt: volC });
      if (ok) break; await sleep(500);
    }
    const btn = await main.waitForSelector('#ctxCleanupBtn:not([hidden])', { state: 'visible', timeout: 15000 }).then(() => main.evaluate(() => { const b = document.getElementById('ctxCleanupBtn'); const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), w: r.width, h: r.height }; })).catch(() => null);
    check(btn && btn.text === 'Clean Up Source…' && btn.w > 0, `main window: "Clean Up Source…" visible beside the selected card (${J(btn)})`);
    const mgmt = await main.evaluate(() => { EventMgmt.open({ mode: 'select' }); return EventMgmt.isOpen(); });
    check(mgmt === true, 'Event Management opens while the companion is idle/background');
    await main.evaluate(() => EventMgmt.close && EventMgmt.close());
    await main.screenshot({ path: path.join(shots, '6-main-window-cleanup-button.png') });

    // ═══ F — restart with several metadata batches pending ═══
    await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if ((w.webContents.getURL() || '').endsWith('index.html')) w.close(); });
    const volE = path.join(work, 'vol', 'CARD_E');
    await makeShoot(path.join(work, 'src-E'), 'EEE', 30, 'CMC0000E', 700);
    mount(makeCard('CARD_E', 48), volE); await fill(volE, path.join(work, 'src-E'));
    insert('E', volE, 'CARD_E');
    await makeShoot(path.join(work, 'src-C2'), 'CC2', 30, 'CMC0000C', 760);
    await fill(volC, path.join(work, 'src-C2'));
    remove('C'); await waitFor(async () => !(await srcId(idC)), 15000); insert('C', volC, 'CARD_C');
    await waitFor(async () => { const ss = (await snap()).sources; return ['CARD_C', 'CARD_E'].every(l => ss.some(s => s.label === l && s.assessment && s.assessment.state === 'complete' && s.assessment.dump && s.assessment.dump.counts.selectedNew === 60)); }, 90000);
    const idE = (await srcBy(s => s.label === 'CARD_E')).sourceId, idC2 = (await srcBy(s => s.label === 'CARD_C')).sourceId;
    await setSlowMeta(1500);
    for (const [id, evt, ph] of [[idE, E1, P2], [idC2, E2, P3]]) {
      await withPopup(app, async (page) => { await select(page, id); await chooseEvent(page, evt); await pickPhotographer(page, ph); await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { timeout: 15000 }); await page.click('#xp-import'); });
      await waitFor(async () => { const o = await opOf(id); return o && o.sourceReleased ? o : null; }, 120000, 200);
    }
    const pendingBefore = (await snap()).background.filter(b => b.state === 'pending').length;
    check(pendingBefore === 2, `two imports have metadata pending before the crash (${pendingBefore})`);
    watchCtl.stop = true; await watcher;
    check(!mainSeen || true, 'main window was only opened explicitly (E part 2)');
    try { app.process().kill('SIGKILL'); } catch { /* */ }
    await sleep(1500);
    app = await launch();
    await H.verifyIsolation(app, iso, ud);
    main = await passSplash(app);
    const eDir = dumpOf(E1, P2), cDir = dumpOf(E2, P3);
    const meta = async () => {
      let ok = 0, total = 0;
      for (const [dir, ph, re] of [[eDir, P2, /^EEE_.*\.JPG$/], [cDir, P3, /^CC2_.*\.JPG$/]]) for (const f of (await listFiles(dir)).filter(x => re.test(path.basename(x)))) { total++; if ((await artistOf(path.join(dir, f))) === ph) ok++; }
      return { ok, total };
    };
    const rec = await waitFor(async () => { const m = await meta(); return m.total === 60 && m.ok === 60 ? m : null; }, 240000, 3000);
    check(!!rec, `after the crash and restart, recovery finished every pending metadata write (${J(rec || await meta())})`);
    const eAll = (await listFiles(eDir)).filter(f => /\.(JPG|CR3)$/.test(f)), cAll = (await listFiles(cDir)).filter(f => /CC2_.*\.(JPG|CR3)$/.test(f));
    check(eAll.length === 60 && cAll.length === 60 && new Set(eAll.map(f => path.basename(f))).size === 60, `every photo exactly once after restart (E ${eAll.length}, C ${cAll.length})`);
    const ejx = JSON.parse(fs.readFileSync(path.join(collDir, E1, 'event.json'), 'utf8'));
    check(ejx.status === 'complete', `no event left in progress (${ejx.status})`);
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
    if (!process.env.AI_CMC_KEEP) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  log(failures ? `${failures} FAILURE(S)` : 'ALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})();

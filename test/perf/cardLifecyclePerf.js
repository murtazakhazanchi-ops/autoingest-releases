'use strict';
// PERF AUDIT — end-to-end card lifecycle measurement (insertion → detection → assessment → import → metadata →
// Source Cleanup → eject → next card) through the real main.js + companion popup. Disposable ExFAT disk images,
// synthetic archive, isolated test identity and temp profile (same isolation as the live suites). Nothing touches
// a real card, the NAS, the user's Trash or the production profile.
//
//   PERF_SCENARIO=<name> PERF_OUT=<dir> node test/perf/cardLifecyclePerf.js
//   scenarios: single-100 single-1000 single-5000 two-card local-first-100 delete-100 cleanup-during-metadata
//              turnaround-100 turnaround-1000 turnaround-two
//              warm-cache insert-during-import

const { _electron: electron } = require('playwright-core');
const { ExifTool } = require('exiftool-vendored');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const H = require('../support/liveTestHarness');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const ELECTRON_BIN = require(path.join(PROJECT_ROOT, 'node_modules', 'electron'));
const PROBE = path.join(__dirname, 'perfProbe.js');
const COLL = 'CollPerf';
const P1 = 'Testali Bhai', P2 = 'Testzainab Bai', P3 = 'Testhusain Bhai';
const E1 = '1448-10-01 _01-Waaz-Hall-Surat', E2 = '1448-10-01 _02-Majlis-Hall-Surat';
const { sleep, localDate, fakeDrive, waitFor, createHelpers, listFiles } = require('../support/eventDumpLiveHelpers');
const { mainRequire, diag, passSplash, withPopup, backToOverview, pickPhotographer, setActiveEvent } = createHelpers({ projectRoot: PROJECT_ROOT });
const log = (...a) => console.log('[perf]', ...a);
const J = (x) => JSON.stringify(x);
const hdi = (...a) => execFileSync('hdiutil', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

const MB = 1024 * 1024;
const SCENARIOS = {
  'single-100': { cards: [{ label: 'P100', pairs: 100 }], next: true },
  'single-1000': { cards: [{ label: 'P1000', jpg: 1000 }], next: true },
  'single-5000': { cards: [{ label: 'P5000', jpg: 5000, small: true }], next: true },
  'two-card': { cards: [{ label: 'TWA', pairs: 100, ph: P1 }, { label: 'TWB', pairs: 100, ph: P2, prefix: 'BBB' }], parallel: true },
  'local-first-100': { cards: [{ label: 'LF100', pairs: 100 }], mode: 'local-first' },
  'delete-100': { cards: [{ label: 'DEL100', pairs: 100 }], cleanup: 'delete' },
  'cleanup-during-metadata': { cards: [{ label: 'CDM', pairs: 100 }], cleanupAt: 'released', slowMetaMs: 40 },
  // Source-card turnaround vs complete archive processing: the card is cleaned up and ejected as soon as its
  // transfer is released; destination metadata is only awaited afterwards.
  'turnaround-100': { cards: [{ label: 'T100', pairs: 100 }], cleanupAt: 'released', ejectEarly: true, realMount: true },
  'turnaround-1000': { cards: [{ label: 'T1000', jpg: 1000 }], cleanupAt: 'released', ejectEarly: true, realMount: true },
  // Safety gate: the recovery record cannot be saved — the operator must see it, persistently, and nothing else changes.
  'recovery-unprotected': { cards: [{ label: 'TRU', pairs: 50 }], cleanupAt: 'released', ejectEarly: true, realMount: true, failManifest: true },
  'turnaround-two': { cards: [{ label: 'TTA', pairs: 100, ph: P1 }, { label: 'TTB', pairs: 100, ph: P2, prefix: 'BBB' }], parallel: true, cleanupAt: 'released', ejectEarly: true, realMount: true },
  'warm-cache': { cards: [{ label: 'WARM', jpg: 1000 }], warm: true },
  'insert-during-import': { cards: [{ label: 'IDA', pairs: 100, ph: P1 }, { label: 'IDB', jpg: 300, ph: P2, prefix: 'BBB' }], during: true },
};

(async () => {
  const name = process.env.PERF_SCENARIO || 'single-100';
  const sc = SCENARIOS[name];
  if (!sc) throw new Error(`unknown scenario ${name}`);
  const out = process.env.PERF_OUT || path.join(os.tmpdir(), 'perf-out');
  await fsp.mkdir(out, { recursive: true });
  const work = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-perf-')));
  const ud = path.join(work, 'userData'); await fsp.mkdir(ud);
  const archiveRoot = path.join(work, 'archive'); await fsp.mkdir(archiveRoot);
  const stagingRoot = path.join(work, 'staging'); await fsp.mkdir(stagingRoot);
  const volRoot = path.join(work, 'vol'); await fsp.mkdir(volRoot);
  const collDir = path.join(archiveRoot, COLL);
  const iso = H.prepareIsolatedApp({ tag: 'perf', work, projectRoot: PROJECT_ROOT });
  const et = new ExifTool({ maxProcs: 4 });
  const today = localDate();
  const images = [];
  const result = { scenario: name, startedAt: new Date().toISOString(), cards: {}, marks: [], notes: [] };
  let app, main;

  // ── media templates: a camera-sized noise JPEG and a TIFF-structured DNG ExifTool reads (no real RAW fixture exists) ──
  const sharp = require('sharp');
  const STAMP0 = `${today.replace(/-/g, ':')} 09:00:00`;
  async function template(file, kind, w, hgt) {
    const px = crypto.randomBytes(w * hgt * 3);
    const img = sharp(px, { raw: { width: w, height: hgt, channels: 3 } });
    if (kind === 'jpg') await img.jpeg({ quality: 92 }).toFile(file); else await img.tiff({ compression: 'none' }).toFile(file);
    const tags = { Make: 'Canon', Model: 'Canon EOS R5', 'ExifIFD:SerialNumber': 'PERF0001', DateTimeOriginal: STAMP0, CreateDate: STAMP0 };
    if (kind === 'dng') tags.DNGVersion = '1.4.0.0';
    await et.write(file, tags, { writeArgs: ['-overwrite_original'] });
    return fs.readFileSync(file);
  }
  const tdir = path.join(work, 'tpl'); await fsp.mkdir(tdir);
  const TPL = {
    jpg: await template(path.join(tdir, 'a.jpg'), 'jpg', 2400, 1600),
    jpgSmall: await template(path.join(tdir, 'b.jpg'), 'jpg', 900, 700),
    dng: await template(path.join(tdir, 'c.dng'), 'dng', 2000, 1500),
  };
  result.templates = Object.fromEntries(Object.entries(TPL).map(([k, b]) => [k, b.length]));
  const stampBuf = Buffer.from(STAMP0);
  /** Unique capture time (patched in place, same length) + unique 16-byte trailer per file. */
  function variant(tpl, i) {
    const b = Buffer.from(tpl);
    const m = i % 600, hh = 9 + Math.floor(i / 3600) % 10, mm = Math.floor(m / 10) % 60, ss = (i * 7) % 60;
    const st = Buffer.from(`${today.replace(/-/g, ':')} ${String(hh).padStart(2, '0')}:${String((mm + Math.floor(i / 600)) % 60).padStart(2, '0')}:${String(ss).padStart(2, '0')}`);
    let at = 0;
    while ((at = b.indexOf(stampBuf, at)) >= 0) { st.copy(b, at); at += st.length; }
    return Buffer.concat([b, crypto.randomBytes(16)]);
  }
  const srcHashes = {};   // RAW sha256 by name (RAW is never modified by metadata)
  async function makeCard(spec) {
    const prefix = spec.prefix || 'IMG';
    const files = [];
    const n = spec.pairs || spec.jpg;
    for (let i = 1; i <= n; i++) {
      const base = `${prefix}_${String(i).padStart(4, '0')}`;
      files.push([`${base}.JPG`, variant(spec.small ? TPL.jpgSmall : TPL.jpg, i)]);
      if (spec.pairs) files.push([`${base}.DNG`, variant(TPL.dng, i)]);
    }
    const bytes = files.reduce((a, [, b]) => a + b.length, 0);
    const sizeMb = Math.ceil(bytes / MB * 1.15) + 64;
    const img = path.join(work, `${spec.label}.sparseimage`);
    hdi('create', '-size', `${sizeMb}m`, '-type', 'SPARSE', '-fs', 'ExFAT', '-volname', spec.label, img);
    const mnt = path.join(volRoot, spec.label);
    fs.mkdirSync(mnt, { recursive: true });
    hdi('attach', '-nobrowse', '-mountpoint', mnt, img);
    const dst = path.join(mnt, 'DCIM', '100CANON');
    await fsp.mkdir(dst, { recursive: true });
    for (const [f, b] of files) { await fsp.writeFile(path.join(dst, f), b); if (f.endsWith('.DNG') && Object.keys(srcHashes).length < 40) srcHashes[`${spec.label}/${f}`] = crypto.createHash('sha256').update(b).digest('hex'); }
    // drop the volume's cached pages: detach + re-attach (the backing file may still sit in the host cache — noted)
    hdi('detach', mnt);
    const sizes = Object.fromEntries(files.map(([f, b]) => [f, b.length]));
    // realMount: the card is attached under /Volumes only when it is "inserted" (a real mount event).
    if (sc.realMount) return { mnt: path.join('/Volumes', spec.label), img, real: true, files: files.length, bytes, sizes };
    hdi('attach', '-nobrowse', '-mountpoint', mnt, img);
    images.push([img, mnt]);
    return { mnt, img, files: files.length, bytes, sizes };
  }

  const drives = new Map();
  const setDrives = () => fs.writeFileSync(iso.drivesFile, J([...drives.values()].map(([mnt, label]) => fakeDrive(mnt, label))));
  const insert = (label, mnt) => { drives.set(label, [mnt, label]); setDrives(); };
  const remove = (label) => { drives.delete(label); setDrives(); };
  const snap = async () => { for (let i = 0; ; i++) { try { return (await diag(app)).snapshot; } catch (e) { if (i >= 25) throw e; await sleep(200); } } };
  const srcBy = async (pred) => ((await snap()).sources || []).find(pred) || null;
  const opOf = async (label) => { const s = await srcBy(x => x.label === label); return s && s.assessment && s.assessment.dump ? s.assessment.dump.op : null; };
  const probe = async (fn, arg) => { for (let i = 0; ; i++) { try { return await mainRequire(app, PROBE, fn, arg); } catch (e) { if (i >= 25 || !/garbage collected/.test(String(e && e.message))) throw e; await sleep(200); } } };
  const mark = async (n, stage) => { const t = await probe('return m.mark(arg[0], arg[1]);', [n, stage]); result.marks.push({ n, t }); log(`${String(t).padStart(7)} ms  ${n}`); return t; };
  const select = async (page, id) => { await backToOverview(page); await page.click(`.card-row[data-source-id="${id}"] .event-dump-btn`); await page.waitForSelector('#xp:not([hidden])', { timeout: 10000 }); };
  const prepare = async (id, ev, ph) => withPopup(app, async (page) => {
    await select(page, id);
    const ch = await page.evaluate(async (f) => { const l = await window.companion.listEvents(); if (!l.ok) return l; return window.companion.chooseEvent(f); }, ev);
    if (!ch || ch.state !== 'completed') throw new Error(`chooseEvent ${ev}: ${J(ch)}`);
    await pickPhotographer(page, ph);
    await page.waitForFunction(() => !document.getElementById('xp-import').disabled, null, { polling: 100, timeout: 15000 });
    await backToOverview(page);
  });
  const popupCall = (fn, ...args) => withPopup(app, (page) => page.evaluate(([f, a]) => window.companion[f](...a), [fn, args]));
  // Long companion actions: the popup closes on blur by design, and a retried call would find the action
  // busy — so fire once from the popup and follow the card's own cleanup state in the snapshot.
  const cleanupOf = async (label) => { const s = await srcBy(x => x.label === label); return s && s.assessment && s.assessment.cleanup; };
  const cleanupAction = async (label, fn, args, doneStates) => {
    await withPopup(app, (page) => page.evaluate(([f, a]) => { window.companion[f](...a); return true; }, [fn, args]));
    return waitFor(async () => { const v = await cleanupOf(label); return v && doneStates.includes(v.state) ? v : null; }, 1800000, 100);
  };


  try {
    app = await electron.launch({ executablePath: ELECTRON_BIN, args: [...iso.args, '--user-data-dir=' + ud, '--no-sandbox'], cwd: PROJECT_ROOT, env: { ...iso.env(ud) }, timeout: 60000 });
    await H.verifyIsolation(app, iso, ud);
    main = await passSplash(app);
    main.on('dialog', (d) => d.accept().catch(() => {}));
    await main.evaluate(async (a) => {
      await window.api.initArchiveRoot(a.archiveRoot);
      await window.api.setNasRoot(a.archiveRoot);
      await window.api.setMainArchiveRoot(a.archiveRoot);
      await window.api.setLocalStagingRoot(a.stagingRoot);
      await window.api.setDefaultImportMode(a.mode);
      if (typeof EventCreator.setSessionArchiveRoot === 'function') EventCreator.setSessionArchiveRoot(a.archiveRoot);
      for (const n of a.names) await window.api.addToList('photographers', n);
    }, { archiveRoot, stagingRoot, mode: sc.mode || 'direct-nas', names: [P1, P2, P3] });
    const comp = (folderName, types) => ({ id: 1, folderName, location: 'Hall', city: 'Surat', country: 'India', types, additionalKeywords: [] });
    await main.evaluate(async ({ defs }) => { for (const [d, data] of defs) await window.api.writeEventJson(d, data); }, { defs: [
      [path.join(collDir, E1), { version: 1, hijriDate: '1448-10-01', sequence: 1, eventName: 'Waaz-Hall-Surat', components: [comp('Waaz-Hall', ['Waaz'])] }],
      [path.join(collDir, E2), { version: 1, hijriDate: '1448-10-01', sequence: 2, eventName: 'Majlis-Hall-Surat', components: [comp('Majlis-Hall', ['Majlis'])] }],
    ] });
    await setActiveEvent(main, collDir, COLL, E1);
    await waitFor(async () => (await snap()).dump?.event?.eventName === E1, 15000);
    await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) if ((w.webContents.getURL() || '').endsWith('index.html')) w.close(); });
    await sleep(1500);
    if (sc.failManifest) {
      await mainRequire(app, 'electron', 'global.__aiDialogs = []; m.dialog.showMessageBox = async (o) => { global.__aiDialogs.push({ type: o.type, message: o.message }); return { response: 0 }; }; return true;');
      await mainRequire(app, './metadataQueueStore', "m.writeManifestOnce = async () => { const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; }; return true;");
    }
    if (sc.slowMetaMs) await mainRequire(app, 'exiftool-vendored', `const P = m.ExifTool.prototype; if (!P.__aiOrigWrite) { P.__aiOrigWrite = P.write; P.write = async function (...a) { await new Promise(r => setTimeout(r, arg)); return P.__aiOrigWrite.apply(this, a); }; } return true;`, sc.slowMetaMs);

    // ── cards (prepared before the clock starts) ──
    const cards = [];
    for (const spec of sc.cards) { const t0 = Date.now(); const c = await makeCard(spec); cards.push({ spec, ...c }); log(`card ${spec.label}: ${c.files} files, ${(c.bytes / MB).toFixed(0)} MB (built in ${Date.now() - t0} ms)`); }
    let nextCard = null;
    if (sc.next) { const t0 = Date.now(); nextCard = await makeCard({ label: 'NEXT', jpg: 10, small: true, prefix: 'NXT' }); log(`next card built in ${Date.now() - t0} ms`); }

    await mainRequire(app, PROBE, 'return m.install(arg);', { roots: { card: volRoot, archive: archiveRoot, staging: stagingRoot, userData: ud }, companionPath: path.join(PROJECT_ROOT, 'services', 'companionService.js') });

    // external sampler: CPU time + RSS of every process descended from the test app (ExifTool runs outside Electron)
    const rootPid = app.process().pid;
    const ext = [];
    const psTimer = setInterval(() => {
      try {
        const rows = execFileSync('/bin/ps', ['-Ao', 'pid=,ppid=,time=,rss=,comm='], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim().split(/\s+/));
        const kids = new Map(rows.map(r => [r[0], r]));
        const desc = new Set([String(rootPid)]);
        let grew = true;
        while (grew) { grew = false; for (const r of rows) if (desc.has(r[1]) && !desc.has(r[0])) { desc.add(r[0]); grew = true; } }
        const cpuS = (t) => { const [a, b] = t.split('.'); const parts = a.split(':').map(Number); let s = 0; for (const x of parts) s = s * 60 + x; return s + (b ? Number('0.' + b) : 0); };
        const sample = { at: Date.now(), procs: {} };
        for (const pid of desc) { const r = kids.get(pid); if (!r) continue; const k = /exiftool|perl/i.test(r.slice(4).join(' ')) ? 'exiftool' : 'electron'; const o = (sample.procs[k] = sample.procs[k] || { n: 0, cpuS: 0, rssKB: 0 }); o.n++; o.cpuS += cpuS(r[2]); o.rssKB += Number(r[3]); }
        ext.push(sample);
      } catch { /* sampling only */ }
    }, 1000);
    result.ext = ext;
    result.extStop = () => clearInterval(psTimer);

    const ids = {};
    async function detectAndAssess(card, tag = '') {
      await mark(`${card.spec.label}${tag} inserted`, 'detect');
      if (card.real) { hdi('attach', '-nobrowse', card.img); images.push([card.img, card.mnt]); }
      insert(card.spec.label, card.mnt);
      const s = await waitFor(() => srcBy(x => x.label === card.spec.label), 30000, 50);
      if (!s) throw new Error(`${card.spec.label} not detected`);
      ids[card.spec.label] = s.sourceId;
      await mark(`${card.spec.label}${tag} detected`, 'assess');
      const n = card.files;
      const a = await waitFor(() => srcBy(x => x.label === card.spec.label && x.assessment && x.assessment.state === 'complete' && x.assessment.dump && x.assessment.dump.counts && x.assessment.dump.counts.selectedNew === n), 1800000, 100);
      if (!a) { const cur = await srcBy(x => x.label === card.spec.label); throw new Error(`${card.spec.label} not assessed: ${J(cur && cur.assessment && { st: cur.assessment.state, c: cur.assessment.dump && cur.assessment.dump.counts })}`); }
      await mark(`${card.spec.label}${tag} assessed`, 'idle');
      return a;
    }
    async function ejectAndReset(card) {
      await mark(`${card.spec.label} eject requested`, 'eject');
      const r = await popupCall('ejectCard', ids[card.spec.label]);
      await mark(`${card.spec.label} eject ${r && r.ok ? 'done' : 'refused'}`, 'eject');
      result.cards[card.spec.label].eject = r && { ok: r.ok, state: r.state, code: r.code };
      remove(card.spec.label);   // what drivelist reports once the volume is gone
      const gone = await waitFor(async () => !(await srcBy(x => x.label === card.spec.label)), 30000, 50);
      await mark(`${card.spec.label} source reset${gone ? '' : ' (timeout)'}`, 'idle');
      const i = images.findIndex(([, m]) => m === card.mnt); if (i >= 0 && r && r.ok) images.splice(i, 1);
    }

    if (sc.warm) {
      const c = cards[0];
      result.cards[c.spec.label] = {};
      await detectAndAssess(c, ' (cold)');
      await ejectAndReset(c);
      hdi('attach', '-nobrowse', '-mountpoint', c.mnt, c.img); images.push([c.img, c.mnt]);
      await detectAndAssess(c, ' (warm)');
      const s = await srcBy(x => x.label === c.spec.label);
      result.cards[c.spec.label].cacheHits = s && s.assessment && s.assessment.cacheHits;
      await ejectAndReset(c);
    } else if (sc.during) {
      const [a, b] = cards;
      result.cards[a.spec.label] = {}; result.cards[b.spec.label] = {};
      await detectAndAssess(a);
      await prepare(ids[a.spec.label], E1, a.spec.ph);
      await mark(`${a.spec.label} import started`, 'import');
      await withPopup(app, (page) => page.evaluate((id) => { window.companion.dumpImport(id); return true; }, ids[a.spec.label]));
      const cp = await waitFor(async () => { const o = await opOf(a.spec.label); return o && (o.stage === 'copying' || o.sourceReleased) ? o.stage || 'released' : null; }, 60000, 50);
      await mark(`${a.spec.label} copying${cp ? '' : ' (timeout)'}`, 'import');
      await detectAndAssess(b, ' (during A copy)');
      let lastOp = '';
      const rel = await waitFor(async () => { const o = await opOf(a.spec.label); const k = J(o && { st: o.state, stage: o.stage, rel: o.sourceReleased, done: o.totals && o.totals.done, reason: o.reason }); if (k !== lastOp) { lastOp = k; log(`  IDA op ${k}`); } return o && o.sourceReleased; }, 600000, 100);
      await mark(`${a.spec.label} copy released${rel ? '' : ' (timeout)'}`, 'metadata');
      await waitFor(async () => { const o = await opOf(a.spec.label); return o && o.state !== 'pending'; }, 600000, 200);
      await mark(`${a.spec.label} imported`, 'idle');
    } else {
      for (const c of cards) { result.cards[c.spec.label] = {}; await detectAndAssess(c); }
      await mark('operator choices start', 'operator');
      for (const c of cards) await prepare(ids[c.spec.label], E1, c.spec.ph || P1);
      await mark('operator choices done', 'import');
      await withPopup(app, (page) => page.evaluate((list) => { for (const id of list) window.companion.dumpImport(id); return true; }, cards.map(c => ids[c.spec.label])));
      await mark('import started', 'import');
      const firstCopying = await waitFor(async () => { for (const c of cards) { const o = await opOf(c.spec.label); if (o && o.stage === 'copying') return c.spec.label; } return null; }, 120000, 50);
      await mark(`first copy (${firstCopying})`, 'import');
      const released = new Set(), finished = new Set();
      let cleanupStarted = false;
      for (;;) {
        for (const c of cards) {
          const o = await opOf(c.spec.label);
          if (o && o.sourceReleased && !released.has(c.spec.label)) { released.add(c.spec.label); await mark(`${c.spec.label} copy released`, released.size === cards.length ? 'metadata' : 'import'); result.cards[c.spec.label].totals = o.totals; }
          if (o && o.state && o.state !== 'pending' && !finished.has(c.spec.label)) { finished.add(c.spec.label); await mark(`${c.spec.label} import ${o.state}`, null); result.cards[c.spec.label].op = { state: o.state, metadata: o.metadata, reason: o.reason }; }
        }
        if (sc.cleanupAt === 'released' && !cleanupStarted && released.size === cards.length) { cleanupStarted = true; break; }
        if (finished.size === cards.length) break;
        await sleep(100);
      }
      for (const c of cards) {
        const id = ids[c.spec.label];
        await mark(`${c.spec.label} cleanup review start`, 'review');
        const rvc = await cleanupAction(c.spec.label, 'cleanupReview', [id], ['review', 'refused']); const rv = rvc && { ok: rvc.state === 'review', reason: rvc.state === 'refused' ? (rvc.blockers || []).join('; ') : undefined };
        await mark(`${c.spec.label} cleanup review done`, 'cleanup');
        result.cards[c.spec.label].review = rv && { ok: rv.ok, reason: rv.reason, eligible: rv.review && (rv.review.eligibleFiles || rv.review.eligible), keys: Object.keys(rv || {}) };
        const method = sc.cleanup || 'trash';
        const rnc = await cleanupAction(c.spec.label, 'cleanupRun', [id, method, method === 'delete'], ['done', 'refused']); const run = rnc && { ok: rnc.state === 'done', reason: rnc.state === 'refused' ? (rnc.blockers || []).join('; ') : undefined, summary: rnc.summary };
        await mark(`${c.spec.label} cleanup ${method} done`, 'idle');
        result.cards[c.spec.label].cleanupEntry = rnc && { state: rnc.state, elapsedMs: rnc.elapsedMs, kept: rnc.kept, failures: rnc.failures };
        result.cards[c.spec.label].cleanup = run && { ok: run.ok, reason: run.reason, summary: run.summary || (run.view && run.view.summary) || null, keys: Object.keys(run || {}) };
        if (sc.ejectEarly) await ejectAndReset(c);
        if (sc.failManifest) result.gate = { ...(result.gate || {}), barAfterEject: await withPopup(app, (page) => page.textContent('#bg-text')) };
      }
      if (sc.cleanupAt === 'released') {
        if (sc.ejectEarly) {
          // The card is gone from the snapshot after its eject: ask the metadata queue itself.
          const idle = async () => { for (let i = 0; ; i++) { try { return !(await mainRequire(app, './exifService', 'return m.hasActiveBatch();')); } catch (e) { if (i >= 25) throw e; await sleep(200); } } };
          await waitFor(idle, 1800000, 200);
          await mark('all metadata finished (archive processing complete)', 'idle');
          if (sc.failManifest) {
            await sleep(1500);
            result.gate = { ...(result.gate || {}), barAfterMetadata: await withPopup(app, (page) => page.textContent('#bg-text')),
              summary: await mainRequire(app, './exifService', 'const q = m.queueSummary(); return { unprotected: q.unprotectedBatches.length, unprotectedActive: q.unprotectedActive, failed: q.failedBatches.length };'),
              dialogs: await mainRequire(app, 'electron', 'return global.__aiDialogs;'),
              markersLeft: await mainRequire(app, './metadataQueueStore', 'return m.listUnprotected().then(l => l.length);') };
          }
        } else {
          for (const c of cards) { await waitFor(async () => { const o = await opOf(c.spec.label); return o && o.state !== 'pending'; }, 1800000, 200); await mark(`${c.spec.label} metadata finished after cleanup`, 'idle'); }
        }
      }
      await sleep(1000);
      if (!sc.ejectEarly) for (const c of cards) await ejectAndReset(c);
      if (nextCard) {
        await mark('NEXT inserted', 'detect');
        insert('NEXT', nextCard.mnt);
        await waitFor(() => srcBy(x => x.label === 'NEXT'), 30000, 50);
        await mark('NEXT detected', 'idle');
      }
    }

    await sleep(2500);   // let the sampler catch the tail (ExifTool idle shutdown etc.)
    result.probe = await probe('return m.status();');
    result.extStop(); delete result.extStop;
    result.wallStart = Date.now() - result.probe.t;
    // integrity spot checks (RAW byte-identical to the card; file counts)
    const archFiles = await listFiles(path.join(collDir, E1, 'Dump')).catch(() => []);
    result.archiveFiles = archFiles.length;
    let rawOk = 0, rawBad = 0;
    for (const [k, h] of Object.entries(srcHashes)) {
      const f = archFiles.find(x => path.basename(x) === k.split('/')[1] && x.includes(sc.cards.find(s => s.label === k.split('/')[0]).ph || P1));
      if (!f) continue;
      const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(collDir, E1, 'Dump', f))).digest('hex');
      if (got === h) rawOk++; else rawBad++;
    }
    result.integrity = { rawChecked: rawOk + rawBad, rawBad };
    result.cardInfo = Object.fromEntries(cards.map(c => [c.spec.label, { files: c.files, bytes: c.bytes, sizes: c.sizes }]));
    result.cardRoots = Object.fromEntries(cards.map(c => [c.spec.label, c.mnt]));
    log('integrity', J(result.integrity), 'archive files', result.archiveFiles);
  } catch (e) {
    result.error = String(e && e.stack || e);
    log('ERROR', result.error);
    try { result.probe = await probe('return m.status();'); } catch { /* */ }
  } finally {
    if (result.extStop) { result.extStop(); delete result.extStop; }
    fs.writeFileSync(path.join(out, `${name}.json`), J(result));
    log('wrote', path.join(out, `${name}.json`));
    try { if (app) await app.close(); } catch { /* */ }
    await et.end().catch(() => {});
    for (const [, mnt] of images) { try { hdi('detach', '-force', mnt); } catch { /* */ } }
    try { H.removeTestKeychainItem(iso, false); } catch { /* */ }
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    process.exit(result.error ? 1 : 0);
  }
})();

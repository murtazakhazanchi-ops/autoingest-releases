'use strict';

// Parallel multi-card import — the copy engine and the shared-record coordination, with REAL files in temp
// folders (no Electron, no card). Proves: each copy run owns its pause/abort (no shared state), two runs copy
// at the same moment (instrumented intervals overlap), destination names are claimed process-wide (two runs
// never write the same file), event.json status rules for concurrent transactions, and serialized Local
// First manifest appends.
// Run: node test/parallelImportEngine.test.js

const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
// fileManager logs through services/logger (Electron's userData) — silenced for this plain-Node test.
require.cache[require.resolve('../services/logger')] = { id: 'logger', filename: require.resolve('../services/logger'), loaded: true, exports: { log: () => {} } };
const { copyFileJobs, createCopyControl, setPaused, abortCopy, inflightDestinationCount } = require('../main/fileManager');
const { createEventTxCoordinator } = require('../services/eventTxCoordinator');
const localSyncManifest = require('../services/localSyncManifest');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

async function tmp(prefix) { return fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix))); }
async function cardWith(root, label, n, size, seed) {
  const dir = path.join(root, label, 'DCIM', '100CANON');
  await fsp.mkdir(dir, { recursive: true });
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = path.join(dir, `IMG_${String(i).padStart(4, '0')}.CR3`);
    const b = crypto.createHash('sha256').update(`${seed}-${i}`).digest();
    const buf = Buffer.alloc(size);
    for (let o = 0; o < size; o += b.length) b.copy(buf, o);
    await fsp.writeFile(p, buf);
    out.push(p);
  }
  return out;
}
const jobsTo = (files, destDir) => files.map(src => ({ src, dest: path.join(destDir, path.basename(src)) }));

/** Records [start, end] of every physical copy (the engine's own onCopyStart / onCopyEnd hooks). */
function recorder() {
  const spans = [];
  const open = new Map();
  return {
    spans,
    hooks: (control) => ({
      control,
      onCopyStart: (c) => open.set(c.dest, Date.now()),
      onCopyEnd: (c) => { spans.push([open.get(c.dest), Date.now()]); open.delete(c.dest); },
    }),
  };
}
const overlaps = (a, b) => a.some(([s1, e1]) => b.some(([s2, e2]) => s1 < e2 && s2 < e1));

(async () => {
  console.log('parallelImportEngine');

  await t('two runs copy AT THE SAME TIME (instrumented copy intervals overlap); both verified and complete', async () => {
    const root = await tmp('ai-par-ovl-');
    const a = await cardWith(root, 'CARD_A', 24, 2 * 1024 * 1024, 'a');
    const b = await cardWith(root, 'CARD_B', 24, 2 * 1024 * 1024, 'b');
    const ra = recorder(), rb = recorder();
    const [x, y] = await Promise.all([
      copyFileJobs(jobsTo(a, path.join(root, 'arc', 'EvA', 'Dump', 'Ali')), () => {}, ra.hooks(createCopyControl())),
      copyFileJobs(jobsTo(b, path.join(root, 'arc', 'EvB', 'Dump', 'Zainab')), () => {}, rb.hooks(createCopyControl())),
    ]);
    assert.equal(x.copied, 24); assert.equal(y.copied, 24);
    assert.ok(overlaps(ra.spans, rb.spans), 'at least one Card A copy ran while a Card B copy ran');
    for (const f of a) assert.equal(sha(f), sha(path.join(root, 'arc', 'EvA', 'Dump', 'Ali', path.basename(f))));
    assert.equal(inflightDestinationCount(), 0, 'every destination claim was released');
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('pausing Card A never pauses Card B; resume continues A to completion', async () => {
    const root = await tmp('ai-par-pause-');
    const a = await cardWith(root, 'CARD_A', 10, 256 * 1024, 'pa');
    const b = await cardWith(root, 'CARD_B', 10, 256 * 1024, 'pb');
    const ca = createCopyControl(), cb = createCopyControl();
    ca.setPaused(true);
    let aDone = 0;
    const pa = copyFileJobs(jobsTo(a, path.join(root, 'arc', 'A')), (p) => { if (p.status === 'done') aDone++; }, { control: ca });
    const rb = await copyFileJobs(jobsTo(b, path.join(root, 'arc', 'B')), () => {}, { control: cb });
    assert.equal(rb.copied, 10, 'B finished while A was paused');
    assert.equal(aDone, 0, 'A copied nothing while paused');
    // The main window's own (default) pause/abort cannot touch a menu-bar job's control.
    setPaused(false); abortCopy('user');
    assert.equal(ca.aborted, false, 'the main window\'s abort is not Card A\'s');
    ca.setPaused(false);
    const ra = await pa;
    assert.equal(ra.copied, 10); assert.equal(ra.wasAborted, false);
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('cancelling Card A never cancels Card B; A stops with no half file under a real name', async () => {
    const root = await tmp('ai-par-cancel-');
    const a = await cardWith(root, 'CARD_A', 40, 512 * 1024, 'ca');
    const b = await cardWith(root, 'CARD_B', 40, 512 * 1024, 'cb');
    const ca = createCopyControl(), cb = createCopyControl();
    let aSeen = 0;
    const destA = path.join(root, 'arc', 'A');
    const pa = copyFileJobs(jobsTo(a, destA), (p) => { if (p.status === 'done' && ++aSeen === 3) ca.abort('user'); }, { control: ca });
    const pb = copyFileJobs(jobsTo(b, path.join(root, 'arc', 'B')), () => {}, { control: cb });
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.equal(ra.wasAborted, true); assert.equal(ra.abortReason, 'user');
    assert.ok(ra.copied < 40, 'A stopped early');
    assert.equal(rb.wasAborted, false); assert.equal(rb.copied, 40, 'B copied everything');
    const names = await fsp.readdir(destA);
    assert.equal(names.filter(n => n.endsWith('.aiimport-partial')).length, 0, 'no partial left behind');
    for (const n of names) assert.equal(sha(path.join(destA, n)), sha(a.find(f => path.basename(f) === n)), `${n} is a complete verified copy`);
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('same destination folder, same names, same size from two runs at once → one copy, the other skipped (as serial); never a shared partial', async () => {
    const root = await tmp('ai-par-same-');
    const a = await cardWith(root, 'CARD_A', 12, 300 * 1024, 'same');
    const b = await cardWith(root, 'CARD_B', 12, 300 * 1024, 'same');
    const dest = path.join(root, 'arc', 'Ev', 'Dump', 'Ali');
    const [x, y] = await Promise.all([
      copyFileJobs(jobsTo(a, dest), () => {}, { control: createCopyControl() }),
      copyFileJobs(jobsTo(b, dest), () => {}, { control: createCopyControl() }),
    ]);
    assert.equal(x.errors + y.errors, 0, 'no EEXIST / collision errors');
    assert.equal(x.copied + y.copied, 12, 'each name copied exactly once');
    assert.equal(x.skipped + y.skipped, 12, 'the other run skipped it as already there');
    assert.equal((await fsp.readdir(dest)).length, 12, 'no _1 duplicates, no partials');
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('same names, DIFFERENT content and size from two runs at once → both kept intact ("_1"), nothing overwritten', async () => {
    const root = await tmp('ai-par-diff-');
    const a = await cardWith(root, 'CARD_A', 8, 200 * 1024, 'da');
    const b = await cardWith(root, 'CARD_B', 8, 210 * 1024, 'db');
    const dest = path.join(root, 'arc', 'Ev', 'Dump', 'Ali');
    const [x, y] = await Promise.all([
      copyFileJobs(jobsTo(a, dest), () => {}, { control: createCopyControl() }),
      copyFileJobs(jobsTo(b, dest), () => {}, { control: createCopyControl() }),
    ]);
    assert.equal(x.copied + y.copied, 16); assert.equal(x.errors + y.errors, 0);
    const all = [...x.copiedFiles, ...y.copiedFiles];
    assert.equal(new Set(all.map(f => f.dest)).size, 16, 'every copy has its own name');
    for (const f of all) assert.equal(sha(f.dest), sha(f.src), 'every archive file is the exact source it came from');
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('a job control caps its parallel copies (two cards share the destination)', async () => {
    const root = await tmp('ai-par-cap-');
    const a = await cardWith(root, 'CARD_A', 16, 1024 * 1024, 'cap');
    const ctl = createCopyControl(); ctl.maxConcurrency = 1;
    let live = 0, peak = 0;
    await copyFileJobs(jobsTo(a, path.join(root, 'arc')), () => {}, { control: ctl, onCopyStart: () => { live++; peak = Math.max(peak, live); }, onCopyEnd: () => { live--; } });
    assert.equal(peak, 1);
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('event transactions: rollback never restores a snapshot over a concurrent commit; the last one completes the event', () => {
    const c = createEventTxCoordinator();
    const solo = c.begin('/Arc/Coll/Ev1');
    assert.equal(c.rollbackStatus(solo), null, 'alone: the established snapshot rollback stands');
    assert.equal(c.commitStatus(solo), 'complete');
    c.end(solo);
    const a = c.begin('/Arc/Coll/Ev2'), b = c.begin('/Arc/Coll/Ev2/');
    assert.equal(c.commitStatus(a), 'in-progress', 'B still imports into the event');
    c.noteCommit(a); c.end(a);
    assert.equal(c.rollbackStatus(b), 'complete', 'B failing after A committed: status only, complete');
    assert.equal(c.commitStatus(b), 'complete');
    c.end(b);
    const p = c.begin('/Arc/Coll/Ev3'), q = c.begin('/Arc/Coll/Ev3');
    assert.equal(c.rollbackStatus(p), 'in-progress', 'Q still running');
    c.end(p);
    assert.equal(c.rollbackStatus(q), 'created', 'neither committed');
    const since = Date.now();
    c.noteCommit(q); c.end(q);
    assert.equal(c.statusAfterFailure('/Arc/Coll/Ev3', since), 'complete');
    assert.equal(c.statusAfterFailure('/Arc/Coll/Other', since), 'created');
    assert.equal(c.othersActive('/Arc/Coll/Ev3'), false);
  });

  await t('two transactions committing on one event at the same moment: each defers to the other, the LAST to end settles "complete"', () => {
    const c = createEventTxCoordinator();
    const a = c.begin('/Arc/Coll/Ev4'), b = c.begin('/Arc/Coll/Ev4');
    assert.equal(c.commitStatus(a), 'in-progress'); c.noteCommit(a);
    assert.equal(c.commitStatus(b), 'in-progress', 'A has not ended yet'); c.noteCommit(b);
    assert.equal(c.end(a), null, 'B still in flight');
    assert.equal(c.end(b), 'complete', 'the last one completes the event');
    const p = c.begin('/Arc/Coll/Ev5'), q = c.begin('/Arc/Coll/Ev5');
    assert.equal(c.rollbackStatus(p), 'in-progress'); c.end(p);
    assert.equal(c.end(q), 'created', 'neither committed (q failed without a rollback write of its own) → created');
    const solo = c.begin('/Arc/Coll/Ev6');
    assert.equal(c.commitStatus(solo), 'complete');
    assert.equal(c.end(solo), null, 'alone: nothing to settle');
  });

  await t('Local First manifest: 20 concurrent appends to one event all survive (serialized read-modify-write)', async () => {
    const root = await tmp('ai-par-lsm-');
    const ev = path.join(root, 'Coll', 'Ev');
    await fsp.mkdir(ev, { recursive: true });
    await Promise.all(Array.from({ length: 20 }, (_, i) => localSyncManifest.appendJob(ev, { importId: `imp-${i}`, files: [`Dump/Ph/IMG_${i}.CR3`], fileCount: 1 })));
    const m = await localSyncManifest.readManifest(ev);
    const ids = new Set(((m && m.jobs) || []).map(j => j.importId));
    assert.equal(ids.size, 20, 'no append was lost');
    await fsp.rm(root, { recursive: true, force: true });
  });

  await t('Local First manifest: a rename rewrite (updateManifest) racing appends never drops an appended job', async () => {
    const root = await tmp('ai-par-lsm2-');
    const ev = path.join(root, 'Coll', 'Ev');
    await fsp.mkdir(ev, { recursive: true });
    await localSyncManifest.appendJob(ev, { importId: 'imp-0', files: ['Dump/Old/IMG_0.CR3'], fileCount: 1 });
    const rename = (m) => (m ? { ...m, jobs: m.jobs.map(j => ({ ...j, files: j.files.map(f => f.replace('/Old/', '/New/')) })) } : null);
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => localSyncManifest.appendJob(ev, { importId: `imp-${i + 1}`, files: [`Dump/Old/IMG_${i + 1}.CR3`], fileCount: 1 })),
      localSyncManifest.updateManifest(ev, rename),
    ]);
    const m = await localSyncManifest.readManifest(ev);
    assert.equal(new Set(m.jobs.map(j => j.importId)).size, 11, 'every appended job survived the rewrite');
    await fsp.rm(root, { recursive: true, force: true });
  });

  console.log(`parallelImportEngine: ${passed} passed`);
})();

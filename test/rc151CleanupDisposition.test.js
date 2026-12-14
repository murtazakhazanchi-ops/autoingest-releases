// test/rc151CleanupDisposition.test.js — RC.15.1 Source Cleanup: Trash confirmation, dispositions, fast path.
// The REAL trashService confirmation logic (stat of the exact name, content fingerprint, bounded retries) runs against
// a macOS-shaped Trash folder in a temp dir; only the OS move itself (trashItem) is injected, so false negatives,
// delays, collisions, lost files and interruptions can be forced. Real volumes: test/eqi4TrashVolumes.test.js.
// Run: node test/rc151CleanupDisposition.test.js

'use strict';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const evidence = require('../services/sourceCleanupEvidence');
const eligibility = require('../services/sourceCleanupEligibility');
const T = require('../services/trashService');
const { createSourceCleanupService } = require('../services/sourceCleanupService');
const { createPreverify } = require('../services/sourceCleanupPreverify');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const sha = (p) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(p).on('data', c => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const bytes = (seed, n = 300000) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 7) % 251; return b; };

async function setup() {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-rc151-')));
  const env = { root, userData: path.join(root, 'userData'), card: path.join(root, 'CARD_A'), archive: path.join(root, 'archive'), staging: path.join(root, 'staging') };
  for (const d of [env.userData, env.card, env.archive, env.staging]) await fsp.mkdir(d, { recursive: true });
  env.trashDir = path.join(env.card, '.Trashes', '501');
  await fsp.mkdir(env.trashDir, { recursive: true });
  return env;
}
async function put(card, rel, data) { const p = path.join(card, rel); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, data); return p; }
async function importFiles(env, srcs) {
  const files = [];
  for (const src of srcs) {
    const dest = path.join(env.archive, 'Coll', 'Event', 'Dump', 'Ph', path.relative(env.card, src));
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(src, dest);
    files.push({ src, dest, size: fs.statSync(src).size });
  }
  return evidence.recordBatch(env.userData, { batchId: `imp-${Math.random().toString(36).slice(2)}`, importMode: 'direct', eventPath: path.join(env.archive, 'Coll', 'Event'), destination: 'dump', sourceRoot: env.card, files });
}

/** macOS-shaped move: rename into the Trash folder, Finder's "name hh-mm-ss-ms.ext" on a collision. */
function macMove(env, opts = {}) {
  let n = 0;
  return async (file) => {
    n++;
    if (opts.refuse && opts.refuse.test(path.basename(file))) throw new Error('simulated refusal');
    const name = path.basename(file), ext = path.extname(name);
    let dest = path.join(env.trashDir, name);
    if (fs.existsSync(dest)) dest = path.join(env.trashDir, `${name} 17-03-41-${String(100 + n)}${ext}`);
    if (opts.lose && opts.lose.test(name)) dest = path.join(env.root, 'elsewhere', name);   // left the card, not in its Trash
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    if (opts.delayMs) {
      // the OS call returns before the entry is visible in the Trash folder
      const hold = path.join(env.root, 'inflight', `${n}-${name}`);
      await fsp.mkdir(path.dirname(hold), { recursive: true });
      await fsp.rename(file, hold);
      setTimeout(() => { fs.renameSync(hold, dest); }, opts.delayMs);
      return;
    }
    await fsp.rename(file, dest);
  };
}

function service(env, { move, counters = {}, extra = {} } = {}) {
  const cap = { ok: true, platform: 'darwin', verified: true, trashDir: env.trashDir, volume: env.card, fsType: 'exfat' };
  const count = (k) => { counters[k] = (counters[k] || 0) + 1; };
  return createSourceCleanupService({
    userData: env.userData, evidence, eligibility,
    trash: {
      capability: async () => cap,
      trashFile: (f, c, _d, hooks) => { count('moves'); return T.trashFile(f, c, { trashItem: move || macMove(env) }, hooks); },
      locate: (...a) => T.locate(...a),
    },
    io: {
      realpath: (p) => fsp.realpath(p), stat: (p) => fsp.stat(p),
      sha256: async (p) => { count(p.startsWith(env.archive) ? 'archiveHash' : 'sourceHash'); return sha(p); },
      fingerprint: evidence.fingerprint, imageHash: async () => null, syncFile: async () => {},
    },
    roots: () => ({ nasRoot: env.archive, mainArchiveRoot: env.archive, stagingRoot: env.staging }),
    resolveArchiveEvent: async () => ({ ok: false }), readManifest: async () => null,
    relKey: (ev, f) => path.relative(ev, f).split(path.sep).join('/'),
    busyReason: () => null,
    listSource: async (r) => {
      const out = [];
      const walk = async (d) => { for (const e of await fsp.readdir(d, { withFileTypes: true })) { if (e.name.startsWith('.')) continue; const p = path.join(d, e.name); if (e.isDirectory()) await walk(p); else out.push({ path: p, size: fs.statSync(p).size }); } };
      await walk(r); return out;
    },
    platform: 'darwin', isSystemVolume: async () => false,
    ...extra,
  });
}

async function cardWith(env, n, prefix = 'IMG_') {
  const ps = [];
  for (let i = 1; i <= n; i++) ps.push(await put(env.card, `DCIM/100EOSR5/${prefix}${String(i).padStart(4, '0')}.CR3`, bytes(i)));
  await importFiles(env, ps);
  return ps;
}

(async () => {
  console.log('=== Trash confirmation (the RC.15 false negative) ===');
  await t('a failing Trash-folder LISTING no longer hides moved files: all confirmed by stat + content, none moved twice', async () => {
    const env = await setup();
    const ps = await cardWith(env, 12);
    const counters = {};
    const svc = service(env, { counters });
    const rv = await svc.review(env.card);
    // the RC.15 card: listing the Trash folder failed / returned nothing during the run
    const orig = fsp.readdir;
    fsp.readdir = async (d, ...a) => { if (path.resolve(String(d)) === env.trashDir) { const e = new Error('EIO'); e.code = 'EIO'; throw e; } return orig.call(fsp, d, ...a); };
    let res;
    try { res = await svc.run(rv.reviewId); } finally { fsp.readdir = orig; }
    assert.equal(res.summary.trashed, 12);
    assert.equal(res.summary.unconfirmed, 0);
    assert.equal(counters.moves, 12, 'each file moved exactly once');
    for (const p of ps) assert.equal(fs.existsSync(path.join(env.trashDir, path.basename(p))), true);
  });

  await t('an entry that appears in the Trash a moment AFTER the move returns is confirmed (bounded retry), not "needs attention"', async () => {
    const env = await setup();
    await cardWith(env, 4);
    const svc = service(env, { move: macMove(env, { delayMs: 60 }) });
    const res = await svc.run((await svc.review(env.card)).reviewId);
    assert.equal(res.summary.trashed, 4);
    assert.equal(res.summary.unconfirmed, 0);
  });

  await t('same name AND same size already in the Trash, different content: the new entry is found by content (Finder collision name)', async () => {
    const env = await setup();
    const ps = await cardWith(env, 3);
    // an older card's IMG_0001.CR3 of the same size, already in this Trash
    await fsp.writeFile(path.join(env.trashDir, 'IMG_0001.CR3'), bytes(99));
    const svc = service(env);
    const res = await svc.run((await svc.review(env.card)).reviewId);
    assert.equal(res.summary.trashed, 3);
    const one = res.files.find(f => f.rel.endsWith('IMG_0001.CR3'));
    assert.notEqual(one.trashPath, path.join(env.trashDir, 'IMG_0001.CR3'), 'not the older entry');
    assert.equal(await sha(one.trashPath), await sha(path.join(env.archive, 'Coll', 'Event', 'Dump', 'Ph', path.relative(env.card, ps[0]))));
  });

  await t('name + size alone never confirm a move: a file that left the card but is NOT in the Trash is "unconfirmed", never "trashed"', async () => {
    const env = await setup();
    await cardWith(env, 3);
    // decoy: same name, same size, different content — and the real file goes elsewhere
    await fsp.writeFile(path.join(env.trashDir, 'IMG_0002.CR3'), bytes(77));
    const counters = {};
    const svc = service(env, { counters, move: macMove(env, { lose: /IMG_0002/ }) });
    const res = await svc.run((await svc.review(env.card)).reviewId);
    const two = res.files.find(f => f.rel.endsWith('IMG_0002.CR3'));
    assert.equal(two.state, 'unconfirmed');
    assert.match(two.error, /could not confirm/);
    assert.equal(res.summary.trashed, 2);
    assert.equal(res.summary.unconfirmed, 1);
    assert.equal(counters.moves, 3, 'the unconfirmed file is not moved again');
  });

  await t('Check again: an unconfirmed file later found in the Trash becomes "trashed"; one put back on the card becomes "not removed"; nothing is moved', async () => {
    const env = await setup();
    const ps = await cardWith(env, 3);
    const counters = {};
    const svc = service(env, { counters, move: macMove(env, { lose: /IMG_000[12]/ }) });
    const res = await svc.run((await svc.review(env.card)).reviewId);
    assert.equal(res.summary.unconfirmed, 2);
    // the operator finds one in the Trash, puts the other back on the card
    await fsp.rename(path.join(env.root, 'elsewhere', 'IMG_0001.CR3'), path.join(env.trashDir, 'IMG_0001.CR3'));
    await fsp.rename(path.join(env.root, 'elsewhere', 'IMG_0002.CR3'), ps[1]);
    const again = await svc.checkAgain(res.id);
    assert.equal(again.ok, true);
    assert.equal(again.summary.trashed, 2);
    assert.equal(again.summary.unconfirmed, 0);
    assert.equal(again.summary.notRemoved, 1);
    assert.equal(counters.moves, 3);
    const hist = await svc.history();
    assert.equal(hist[0].summary.trashed, 2, 'the finished record is corrected');
  });

  await t('an RC.15 record ("needs attention" for files that were in fact in the Trash) is corrected by Check again — by content, nothing moved', async () => {
    const env = await setup();
    const ps = await cardWith(env, 4);
    const ev = await evidence.forSource(env.userData, env.card);
    for (const p of ps) await fsp.rename(p, path.join(env.trashDir, path.basename(p)));   // what RC.15 really did
    const doc = { schema: 'autoingest.sourceCleanup', version: 1, id: 'sc-rc15', state: 'done', method: 'trash', startedAt: new Date().toISOString(),
      source: { root: env.card }, capability: { platform: 'darwin', trashDir: env.trashDir },
      files: ps.map(p => ({ path: p, size: fs.statSync(path.join(env.trashDir, path.basename(p))).size, state: 'needs-attention', trashBefore: [], error: 'The file left the source but was not found in the Trash' })) };
    doc.summary = { trashed: 0, deleted: 0, notRemoved: 0, attention: 4, bytes: 0 };
    const done = path.join(env.userData, 'source-cleanup', 'journal', 'done'); await fsp.mkdir(done, { recursive: true });
    await fsp.writeFile(path.join(done, 'sc-rc15.json'), JSON.stringify(doc));
    assert.ok(ev.size === 4);
    const counters = {};
    const r = await service(env, { counters }).checkAgain('sc-rc15');
    assert.equal(r.summary.trashed, 4);
    assert.equal(r.summary.attention, 0);
    assert.equal(counters.moves || 0, 0);
  });

  await t('a refused move is "failed" (still on the card), reported apart from kept and unconfirmed files; never a fallback to deletion', async () => {
    const env = await setup();
    const ps = await cardWith(env, 3);
    const svc = service(env, { move: macMove(env, { refuse: /IMG_0003/ }) });
    const res = await svc.run((await svc.review(env.card)).reviewId);
    assert.equal(res.summary.failed, 1);
    assert.equal(res.summary.deleted, 0);
    assert.equal(fs.existsSync(ps[2]), true);
  });

  await t('an error inside one parallel worker: the others finish their current asset before the run ends (no move after the lock is released)', async () => {
    const env = await setup();
    await cardWith(env, 9);
    let calls = 0, movesAfterEnd = 0, ended = false, running = false;
    const inner = macMove(env);
    const move = async (f) => { if (ended) movesAfterEnd++; await new Promise(r => setTimeout(r, 20)); return inner(f); };
    // during the run: the 2nd asset's fast check fails and its full re-verification throws (an unexpected error)
    const elig = { ...eligibility,
      recheck: async (a) => { if (running && ++calls === 2) return { ok: false }; return eligibility.recheck(a); },
      assess: async (a) => { if (running) throw new Error('simulated assess'); return eligibility.assess(a); } };
    const svc = service(env, { move, extra: { eligibility: elig } });
    const rv = await svc.review(env.card);
    running = true;
    let err = null;
    try { await svc.run(rv.reviewId); } catch (e) { err = e; } finally { ended = true; }
    await new Promise(r => setTimeout(r, 200));
    assert.ok(err, 'the error is raised');
    assert.equal(movesAfterEnd, 0);
    assert.equal(fs.existsSync(path.join(env.userData, 'source-cleanup', 'run.lock')), false);
    const rep = await service(env).recover();
    assert.equal(rep.length, 1, 'the unfinished run is reconciled');
    assert.equal(rep[0].summary.unconfirmed, 0);
  });

  await t('fresh card without a Trash folder: the first move goes alone, so parallel moves are never refused while macOS creates it', async () => {
    const env = await setup();
    await fsp.rm(env.trashDir, { recursive: true });
    await cardWith(env, 9);
    let creating = false;
    const inner = macMove(env);
    // the macOS behaviour (measured on FAT32): a move while the Trash folder is still being created is refused
    const move = async (f) => {
      if (!fs.existsSync(env.trashDir)) {
        if (creating) throw new Error('the volume doesn\'t have one');
        creating = true; await new Promise(r => setTimeout(r, 40)); await fsp.mkdir(env.trashDir, { recursive: true }); creating = false;
      }
      return inner(f);
    };
    const svc = service(env, { move });
    const res = await svc.run((await svc.review(env.card)).reviewId);
    assert.equal(res.summary.trashed, 9, JSON.stringify(res.summary));
    assert.equal(res.summary.failed, 0);
  });

  console.log('=== journal / interruption ===');
  await t('interrupted Move to Trash: recovery finds moved files by content, leaves the rest, never repeats a move', async () => {
    const env = await setup();
    const ps = await cardWith(env, 10);
    let crashed = false;
    const counters = {};
    const svc = service(env, { counters, extra: { trashWorkers: 1, testHooks: { crashAfterTrash: (n) => { if (n === 4) { crashed = true; throw new Error('simulated crash'); } } } } });
    await svc.run((await svc.review(env.card)).reviewId).catch(() => {});
    assert.equal(crashed, true);
    // the process "died": the lock file and the open journal (plan + log) are left behind
    await fsp.unlink(path.join(env.userData, 'source-cleanup', 'run.lock')).catch(() => {});
    const jdir = path.join(env.userData, 'source-cleanup', 'journal');
    const left = fs.readdirSync(jdir).filter(n => n.endsWith('.json'));
    assert.equal(left.length, 1, 'unfinished journal left');
    const svc2 = service(env, { counters: {} });
    const rep = await svc2.recover();
    assert.equal(rep[0].summary.trashed, 4);
    assert.equal(rep[0].summary.notRemoved, 6);
    assert.equal(rep[0].summary.unconfirmed, 0);
    for (const p of ps.slice(4)) assert.equal(fs.existsSync(p), true, 'not moved after the interruption');
  });

  await t('journal: the plan is written once, outcomes appended; the finished record holds every file\'s outcome', async () => {
    const env = await setup();
    await cardWith(env, 30);
    const svc = service(env);
    const res = await svc.run((await svc.review(env.card)).reviewId);
    const done = JSON.parse(fs.readFileSync(path.join(env.userData, 'source-cleanup', 'journal', 'done', `${res.id}.json`), 'utf8'));
    assert.equal(done.version, 2);
    assert.equal(done.files.filter(f => f.state === 'trashed' && f.trashPath && f.fp).length, 30);
    assert.equal(fs.readdirSync(path.join(env.userData, 'source-cleanup', 'journal')).filter(n => n.endsWith('.log')).length, 0, 'log folded into the record');
  });

  console.log('=== fast verification ===');
  await t('archive pre-verified after import: review reads the card files only; Move to Trash does not hash again', async () => {
    const env = await setup();
    const ps = []; for (let i = 1; i <= 6; i++) ps.push(await put(env.card, `DCIM/IMG_${i}.CR3`, bytes(i)));
    const rec = await importFiles(env, ps);
    const pv = createPreverify({ userData: env.userData, evidence, sha256: sha });
    pv.enqueue(rec.file);
    while (pv.active) await new Promise(r => setTimeout(r, 10));
    assert.equal(pv.stats.hashed, 6);
    const counters = {};
    const svc = service(env, { counters });
    const rv = await svc.review(env.card);
    assert.equal(rv.counts.eligibleFiles, 6);
    assert.equal(counters.archiveHash || 0, 0, 'no archive re-read at review');
    assert.equal(counters.sourceHash, 6);
    const res = await svc.run(rv.reviewId);
    assert.equal(res.summary.trashed, 6);
    assert.equal(counters.sourceHash, 6, 'Move to Trash: fast revalidation, no second full hash');
  });

  await t('pre-verified hash is NOT trusted once the archive copy changed (identity differs) — verified in full instead', async () => {
    const env = await setup();
    const ps = [await put(env.card, 'DCIM/IMG_1.CR3', bytes(1))];
    const rec = await importFiles(env, ps);
    const pv = createPreverify({ userData: env.userData, evidence, sha256: sha });
    pv.enqueue(rec.file); while (pv.active) await new Promise(r => setTimeout(r, 10));
    const dest = path.join(env.archive, 'Coll', 'Event', 'Dump', 'Ph', 'DCIM', 'IMG_1.CR3');
    const b = bytes(1); b[150000] ^= 0xff; await fsp.writeFile(dest, b);   // damaged after it was hashed
    const counters = {};
    const svc = service(env, { counters });
    const rv = await svc.review(env.card);
    assert.equal(rv.counts.eligibleFiles, 0, 'damaged archive copy → not eligible');
    assert.ok(counters.archiveHash >= 1, 'archive copy re-read');
  });

  await t('a card file changed after the review (same name, size and time, different content) is caught by the fast revalidation', async () => {
    const env = await setup();
    const ps = await cardWith(env, 2);
    const svc = service(env);
    const rv = await svc.review(env.card);
    const st = fs.statSync(ps[0]);
    await fsp.writeFile(ps[0], bytes(55));                 // another card's file under the same name
    await fsp.utimes(ps[0], st.atime, st.mtime);
    const res = await svc.run(rv.reviewId);
    const one = res.files.find(f => f.rel.endsWith('IMG_0001.CR3'));
    assert.equal(one.state, 'not-removed');
    assert.equal(fs.existsSync(ps[0]), true);
    assert.equal(res.summary.trashed, 1);
  });

  await t('Delete Permanently keeps complete verification: both sides hashed in full again at run time, even when pre-verified', async () => {
    const env = await setup();
    const ps = []; for (let i = 1; i <= 3; i++) ps.push(await put(env.card, `DCIM/IMG_${i}.CR3`, bytes(i)));
    const rec = await importFiles(env, ps);
    const pv = createPreverify({ userData: env.userData, evidence, sha256: sha });
    pv.enqueue(rec.file); while (pv.active) await new Promise(r => setTimeout(r, 10));
    const counters = {};
    const svc = service(env, { counters });
    const rv = await svc.review(env.card);
    const before = counters.archiveHash || 0;
    const res = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(res.summary.deleted, 3);
    assert.equal((counters.archiveHash || 0) - before, 3, 'every archive copy re-read in full before deletion');
    assert.equal(fs.readdirSync(env.trashDir).length, 0, 'never the Trash');
    const done = JSON.parse(fs.readFileSync(path.join(env.userData, 'source-cleanup', 'journal', 'done', `${res.id}.json`), 'utf8'));
    assert.equal(done.files.every(f => f.state === 'deleted' && f.evidence && f.evidence.hash), true, 'intent + evidence journaled');
  });

  await t('repeat cleanup of the same card: nothing left to clean, nothing moved', async () => {
    const env = await setup();
    await cardWith(env, 3);
    const counters = {};
    const svc = service(env, { counters });
    await svc.run((await svc.review(env.card)).reviewId);
    const rv2 = await svc.review(env.card);
    assert.equal(rv2.counts.eligibleFiles, 0);
    assert.equal(counters.moves, 3);
  });

  await t('parallel Trash moves (3 at once) over 60 files: every file confirmed once, journal complete', async () => {
    const env = await setup();
    await cardWith(env, 60);
    const counters = {};
    const svc = service(env, { counters });
    const res = await svc.run((await svc.review(env.card)).reviewId);
    assert.equal(res.summary.trashed, 60);
    assert.equal(counters.moves, 60);
    assert.equal(new Set(res.files.map(f => f.trashPath)).size, 60);
  });

  console.log(`rc151CleanupDisposition: ${passed} passed${process.exitCode ? ' — FAILURES above' : ''}`);
})();

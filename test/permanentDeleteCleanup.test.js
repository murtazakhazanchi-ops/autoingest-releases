// test/permanentDeleteCleanup.test.js — Source Cleanup "Delete Permanently" (companion refinement): the
// same EQI-4 evidence + full-content verification as Move to Trash, explicit confirmation, last checks
// before every unlink, journaled intent, crash reconciliation that never repeats a deletion, and no
// automatic fallback between the two methods. Real files and real SHA-256 in temp folders; the Trash is
// simulated (rename) so a Trash failure can be forced.
// Run: node test/permanentDeleteCleanup.test.js

'use strict';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const evidence = require('../services/sourceCleanupEvidence');
const eligibility = require('../services/sourceCleanupEligibility');
const { createSourceCleanupService } = require('../services/sourceCleanupService');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const sha = (p) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(p).on('data', c => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const bytes = (seed, n = 8192) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 37 + seed) % 251; return b; };

function simTrash(state) {
  const dir = (root) => path.join(root, '.sim-trash');
  return {
    async capability(root) {
      if (state.unsupported) return { ok: false, platform: 'sim', reason: 'Recoverable Trash is not available on this volume' };
      await fsp.mkdir(dir(root), { recursive: true });
      return { ok: true, platform: 'sim', trashDir: dir(root), volume: root, fsType: 'sim' };
    },
    async trashFile(file, cap, _d, hooks) {
      if (hooks && hooks.beforeTrash) await hooks.beforeTrash([]);
      if (state.failOn && state.failOn.test(path.basename(file))) return { outcome: 'not-removed', error: 'The Trash refused it: simulated' };
      const dest = path.join(cap.trashDir, path.basename(file));
      await fsp.rename(file, dest);
      return { outcome: 'trashed', trashPath: dest };
    },
    async locate(file) { return fs.existsSync(file) ? { where: 'source' } : { where: 'unknown' }; },
  };
}

async function setup() {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-pdel-')));
  const env = { root, userData: path.join(root, 'userData'), card: path.join(root, 'CARD_A'), archive: path.join(root, 'archive'), staging: path.join(root, 'staging') };
  for (const d of [env.userData, env.card, env.archive, env.staging]) await fsp.mkdir(d, { recursive: true });
  return env;
}
async function put(card, rel, data) { const p = path.join(card, rel); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, data); return p; }
const destOf = (env, src) => path.join(env.archive, 'Coll', 'Event', 'Dump', 'Ph', path.relative(env.card, src));
async function importFiles(env, srcs) {
  const files = [];
  for (const src of srcs) { const d = destOf(env, src); await fsp.mkdir(path.dirname(d), { recursive: true }); await fsp.copyFile(src, d); files.push({ src, dest: d, size: fs.statSync(src).size }); }
  return evidence.recordBatch(env.userData, { batchId: `imp-${Math.random().toString(36).slice(2)}`, importMode: 'direct', eventPath: path.join(env.archive, 'Coll', 'Event'), destination: 'dump', sourceRoot: env.card, files });
}
function service(env, state = {}, extra = {}) {
  return createSourceCleanupService({
    userData: env.userData, evidence, eligibility, trash: simTrash(state),
    io: { realpath: (p) => fsp.realpath(p), stat: (p) => fsp.stat(p), sha256: (p) => sha(p).then(async (h) => { if (state.afterHash) await state.afterHash(p); return h; }), fingerprint: evidence.fingerprint, imageHash: async () => null, writing: (d) => !!(state.writing && state.writing(d)), pending: (d) => !!(state.pending && state.pending(d)), writeWaitMs: 200, sleep: (ms) => new Promise(r => setTimeout(r, Math.min(ms, 20))), syncFile: async (p) => { (state.synced = state.synced || []).push(p); if (state.syncHook) await state.syncHook(p); if (state.syncFail && state.syncFail.test(p)) throw Object.assign(new Error('EIO'), { code: 'EIO' }); } },
    roots: () => ({ nasRoot: env.archive, mainArchiveRoot: env.archive, stagingRoot: env.staging }),
    resolveArchiveEvent: async () => ({ ok: false }),
    readManifest: async () => null,
    relKey: (ev, f) => path.relative(ev, f).split(path.sep).join('/'),
    busyReason: () => state.busy || null,
    listSource: async (r) => {
      const out = [];
      const walk = async (d) => { for (const e of await fsp.readdir(d, { withFileTypes: true })) { if (e.name.startsWith('.')) continue; const p = path.join(d, e.name); if (e.isDirectory()) await walk(p); else out.push({ path: p, size: fs.lstatSync(p).size }); } };
      await walk(r); return out;
    },
    platform: extra.platform || 'darwin',
    // temp folders live on the startup disk: tests model a memory card unless told otherwise
    isSystemVolume: async () => !!extra.systemVolume,
    testHooks: extra.testHooks || null,
  });
}
async function cardOf(env, n) {
  const srcs = [];
  for (let i = 1; i <= n; i++) {
    srcs.push(await put(env.card, `DCIM/100/IMG_${String(i).padStart(4, '0')}.CR3`, bytes(i)));
    srcs.push(await put(env.card, `DCIM/100/IMG_${String(i).padStart(4, '0')}.JPG`, bytes(100 + i, 4096)));
  }
  return srcs;
}
const journals = async (env) => {
  const dir = path.join(env.userData, 'source-cleanup', 'journal', 'done');
  return Promise.all((await fsp.readdir(dir).catch(() => [])).map(n => fsp.readFile(path.join(dir, n), 'utf8').then(JSON.parse)));
};

(async () => {
  console.log('permanentDeleteCleanup');

  await t('verified files are permanently deleted only after explicit confirmation; unimported files, archive copies and other files stay', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 3);
    await importFiles(env, srcs);
    const stray = await put(env.card, 'DCIM/100/IMG_9999.CR3', bytes(99));
    const svc = service(env);
    const rv = await svc.review(env.card, { separateMethods: true });
    assert.equal(rv.ok, true);
    assert.equal(rv.deleteCapability.ok, true);
    assert.deepEqual(rv.breakdown, { raw: 3, jpeg: 3, xmp: 0, video: 0 });
    assert.equal(rv.counts.eligibleFiles, 6);
    assert.deepEqual(await svc.run(rv.reviewId, { method: 'delete' }), { ok: false, blockers: ['Permanent deletion needs your explicit confirmation.'] });
    assert.ok(srcs.every(p => fs.existsSync(p)), 'refused without confirmation: nothing deleted');
    const rv2 = await svc.review(env.card, { separateMethods: true });
    const r = await svc.run(rv2.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.ok, true); assert.equal(r.method, 'delete');
    assert.equal(r.summary.deleted, 6); assert.equal(r.summary.trashed, 0);
    assert.ok(srcs.every(p => !fs.existsSync(p)), 'every verified source file is gone');
    assert.ok(fs.existsSync(stray), 'the unimported file stays');
    for (const s of srcs) assert.ok(fs.existsSync(destOf(env, s)), 'its archive copy is untouched');
    assert.equal(fs.existsSync(path.join(env.card, '.sim-trash', 'IMG_0001.CR3')), false, 'nothing went through the Trash');
    assert.ok(fs.existsSync(path.join(env.card, 'DCIM', '100')), 'folders are never removed');
    const [j] = await journals(env);
    assert.equal(j.method, 'delete');
    for (const f of j.files) { assert.equal(f.state, 'deleted'); assert.ok(f.evidence && ['sha256', 'image-data'].includes(f.evidence.verified) && f.evidence.ino && f.evidence.dest, 'intent + evidence journaled'); }
  });

  await t('a file changed or replaced (same name, same size) after the review is re-verified in full and KEPT', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const svc = service(env);
    const rv = await svc.review(env.card, { separateMethods: true });
    // replaced with other content of the same size (and the old timestamp) — fingerprints of the head/tail
    // would also differ here, but the full SHA-256 against the archive copy is what refuses it.
    const st = fs.statSync(srcs[0]);
    const other = Buffer.from(fs.readFileSync(srcs[0])); other[4000] ^= 0xff;
    await fsp.writeFile(srcs[0], other); await fsp.utimes(srcs[0], st.atime, st.mtime);
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(srcs[0]), 'the changed RAW stays');
    assert.ok(fs.existsSync(srcs[1]), 'its JPEG stays with it (asset kept together)');
    assert.ok(!fs.existsSync(srcs[2]) && !fs.existsSync(srcs[3]), 'the other, unchanged asset was deleted');
  });

  await t('a file rewritten (same size) AFTER its content was hashed and BEFORE the unlink is kept — what is deleted is what was verified', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const state = {};
    const svc = service(env, state);
    const rv = await svc.review(env.card, { separateMethods: true });
    let hits = 0;
    state.afterHash = async (p) => {
      if (p !== srcs[1] || ++hits !== 1) return;        // the run's full re-verification (the review only fingerprints)
      const other = Buffer.from(fs.readFileSync(p)); other[100] ^= 0xff;
      await fsp.writeFile(p, other);                     // same size, other bytes, new modification time
      const t2 = new Date(Date.now() + 5000); await fsp.utimes(p, t2, t2);
    };
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.ok(fs.existsSync(srcs[1]), 'the rewritten JPEG stays');
    assert.match(r.files.find(f => f.rel.endsWith('IMG_0001.JPG')).error, /Changed on the card since it was verified/);
    assert.ok(!fs.existsSync(srcs[2]) && !fs.existsSync(srcs[3]), 'the untouched asset was deleted');
  });

  await t('a symbolic link (even to identical bytes inside the card) is never deleted', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 1);
    await importFiles(env, srcs);
    const svc = service(env);
    const rv = await svc.review(env.card, { separateMethods: true });
    const twin = path.join(env.card, 'DCIM', 'twin.bin');
    const st = fs.statSync(srcs[0]);
    await fsp.copyFile(srcs[0], twin); await fsp.utimes(twin, st.atime, st.mtime);
    await fsp.unlink(srcs[0]); await fsp.symlink(twin, srcs[0]);
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.summary.deleted, 0);
    assert.ok(fs.lstatSync(srcs[0]).isSymbolicLink() && fs.existsSync(twin), 'link and its target untouched');
    assert.match(r.files.find(f => f.rel.endsWith('IMG_0001.CR3')).error, /regular file/);
  });

  await t('RC.14 hotfix: pending destination metadata never holds back review or Move to Trash (a copy being written is not waited on)', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 3);
    await importFiles(env, srcs);
    const writingCalls = [];
    const state = { pending: () => true, writing: (d) => { writingCalls.push(d); return true; } };
    const svc = service(env, state);
    const t0 = Date.now();
    const rv = await svc.review(env.card, { separateMethods: true });
    assert.equal(rv.counts.eligibleFiles, 6, 'every file verified although all metadata is pending and "being written"');
    const r = await svc.run(rv.reviewId, { method: 'trash' });
    assert.equal(r.summary.trashed, 6);
    assert.equal(writingCalls.length, 0, 'verification never even asks whether a copy is being written');
    assert.ok(Date.now() - t0 < 5000, 'nothing waited');
  });

  await t('RC.14 hotfix: Delete Permanently puts an asset whose archive copy still has metadata pending back in line, deletes it once that metadata is done, and KEEPS it (with the reason) if it is still pending at its last turn; a gone archive copy is kept', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 4);
    await importFiles(env, srcs);
    // asset 1: metadata finishes after two looks; asset 2: pending throughout; asset 4: archive copy gone
    let looks1 = 0;
    const state = { pending: (d) => (d === destOf(env, srcs[0]) ? looks1++ < 2 : d === destOf(env, srcs[2])) };
    const svc = service(env, state);
    const rv = await svc.review(env.card, { separateMethods: true });
    assert.equal(rv.counts.eligibleFiles, 8, 'the review is not affected by pending metadata');
    await fsp.unlink(destOf(env, srcs[6]));
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.summary.deleted, 4, 'assets 1 (after its metadata finished) and 3 deleted');
    assert.ok(!fs.existsSync(srcs[0]) && !fs.existsSync(srcs[1]) && !fs.existsSync(srcs[4]) && !fs.existsSync(srcs[5]));
    assert.ok(fs.existsSync(srcs[2]) && fs.existsSync(srcs[3]), 'the asset whose copy is still receiving metadata stays');
    assert.ok(fs.existsSync(srcs[6]) && fs.existsSync(srcs[7]), 'the asset whose archive copy is gone stays');
    const kept = r.files.find(f => f.rel.endsWith('IMG_0002.CR3'));
    assert.match(kept.error, /still receiving metadata — Move to Trash now, or Delete Permanently once metadata has finished/);
  });

  await t('RC.14 hotfix: an archive copy replaced (e.g. by a metadata write) after it was verified is never relied on — that source is kept', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 1);
    await importFiles(env, srcs);
    // AFTER the run re-verified the asset (while its RAW copy is being flushed), that copy is replaced — same bytes,
    // new file, as a metadata rewrite would — before anything is unlinked
    const dR = destOf(env, srcs[0]);
    let replaced = false;
    const syncHook = async (p) => { if (p === dR && !replaced) { replaced = true; const b = await fsp.readFile(dR); await fsp.unlink(dR); await fsp.writeFile(dR, b); } };
    const svc = service(env, { syncHook });
    const rv = await svc.review(env.card, { separateMethods: true });
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.ok(replaced);
    assert.equal(r.summary.deleted, 0, 'the last check before the unlink sees a different copy than the one verified — nothing deleted');
    assert.match(r.files.find(f => f.rel.endsWith('IMG_0001.CR3')).error, /archive copy changed since it was verified/);
    assert.ok(srcs.every(p => fs.existsSync(p)));
  });

  await t('RC.14 hotfix: each verified archive copy is flushed to stable storage before its source is deleted; a copy that cannot be flushed keeps the whole asset', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const state = { syncFail: /IMG_0002\.JPG$/ };
    const svc = service(env, state);
    const rv = await svc.review(env.card, { separateMethods: true });
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.summary.deleted, 2, 'asset 0 deleted; asset 1 kept');
    assert.ok(!fs.existsSync(srcs[0]) && !fs.existsSync(srcs[1]));
    assert.ok(fs.existsSync(srcs[2]) && fs.existsSync(srcs[3]), 'both files of the asset whose copy could not be flushed stay');
    for (const p of [srcs[0], srcs[1]]) assert.ok(state.synced.includes(destOf(env, p)), 'its archive copy was flushed first');
    const kept = r.files.find(f => f.rel.endsWith("IMG_0002.JPG"));
    assert.match(kept.error, /Could not confirm its archive copy is safely stored/);
    const [j] = await journals(env);
    const del = j.files.find(f => f.path === srcs[0]);
    assert.equal(del.state, 'deleted');
    assert.ok(del.evidence && /^[0-9a-f]{64}$/.test(del.evidence.hash) && del.evidence.verified === 'sha256' && del.evidence.destId, 'the verified content hash and archive-copy identity are journaled');
  });

  await t('RC.14 hotfix: Delete Permanently is not offered where the journal cannot be made durable; Trash still is', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 1);
    await importFiles(env, srcs);
    // the journal directory cannot be created (a file sits where it should be)
    await fsp.mkdir(path.join(env.userData, 'source-cleanup'), { recursive: true });
    await fsp.writeFile(path.join(env.userData, 'source-cleanup', 'journal'), 'not a directory');
    const svc = service(env);
    const rv = await svc.review(env.card, { separateMethods: true });
    assert.equal(rv.deleteCapability.ok, false);
    assert.match(rv.deleteCapability.reason, /journal is written durably/);
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.ok, false);
    assert.ok(srcs.every(p => fs.existsSync(p)), 'nothing deleted');
  });

  await t('RC.14 hotfix: recovery never assumes — a file journaled as not yet started that is gone from the card needs attention', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const svc = service(env, {}, { testHooks: { crashAfterDelete: (n) => { if (n >= 1) throw new Error('simulated crash'); } } });
    const rv = await svc.review(env.card, { separateMethods: true });
    await assert.rejects(svc.run(rv.reviewId, { method: 'delete', confirmDelete: true }), /simulated crash/);
    await fsp.unlink(srcs[3]);   // gone without any record (e.g. removed elsewhere while AutoIngest was down)
    await service(env).recover();
    const [j] = await journals(env);
    const byPath = new Map(j.files.map(f => [f.path, f]));
    assert.equal(byPath.get(srcs[0]).state, 'deleted');
    assert.equal(byPath.get(srcs[2]).state, 'not-removed', 'present and never started → not removed');
    assert.equal(byPath.get(srcs[3]).state, 'needs-attention', 'missing but never recorded as removed → attention, never "not removed"');
  });

  await t('Delete Permanently is refused on the startup disk and on an operating system where it is not validated; Trash is unaffected', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 1);
    await importFiles(env, srcs);
    for (const extra of [{ systemVolume: true }, { platform: 'win32' }]) {
      const svc = service(env, {}, extra);
      const rv = await svc.review(env.card, { separateMethods: true });
      assert.equal(rv.deleteCapability.ok, false);
      const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
      assert.equal(r.ok, false);
      assert.ok(srcs.every(p => fs.existsSync(p)));
    }
  });

  await t('a failed Trash move never falls back to deletion; Trash unavailable leaves Delete Permanently as a separate, explicit choice', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const svc = service(env, { failOn: /IMG_0001\.CR3/ });
    const rv = await svc.review(env.card, { separateMethods: true });
    const r = await svc.run(rv.reviewId, { method: 'trash' });
    assert.equal(r.summary.deleted, 0);
    assert.ok(fs.existsSync(srcs[0]) && fs.existsSync(srcs[1]), 'refused by the Trash → kept on the card, never deleted');
    const env2 = await setup();
    const s2 = await cardOf(env2, 1);
    await importFiles(env2, s2);
    const svc2 = service(env2, { unsupported: true });
    const rv2 = await svc2.review(env2.card, { separateMethods: true });
    assert.deepEqual(rv2.blockers, [], 'the review itself is usable');
    assert.equal(rv2.capability.ok, false); assert.equal(rv2.deleteCapability.ok, true);
    assert.equal((await svc2.run(rv2.reviewId, { method: 'trash' })).ok, false, 'Move to Trash refused');
    assert.ok(s2.every(p => fs.existsSync(p)), 'and nothing was deleted instead');
    // the main window's review (no separateMethods) still shows the Trash limitation as a blocker
    const rvMain = await svc2.review(env2.card);
    assert.equal(rvMain.blockers.length, 1);
  });

  await t('crash mid-deletion: reconciled from the real state, NEVER deleted again; a missing file is not assumed deleted', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const svc = service(env, {}, { testHooks: { crashAfterDelete: (n) => { if (n >= 1) throw new Error('simulated crash'); } } });
    const rv = await svc.review(env.card, { separateMethods: true });
    await assert.rejects(svc.run(rv.reviewId, { method: 'delete', confirmDelete: true }), /simulated crash/);
    const jdir = path.join(env.userData, 'source-cleanup', 'journal');
    const name = (await fsp.readdir(jdir)).find(n => n.endsWith('.json'));
    const doc = JSON.parse(await fsp.readFile(path.join(jdir, name), 'utf8'));
    // Model the two crash windows: intent journaled but unlink not reached (file present), and unlink done
    // but outcome not journaled (file gone).
    const present = doc.files.find(f => f.state === 'planned' && f.path === srcs[2]);
    const st = fs.lstatSync(present.path);
    present.state = 'deleting'; present.evidence = { ino: st.ino, size: st.size };
    const goneEntry = doc.files.find(f => f.path === srcs[3]);
    goneEntry.state = 'deleting'; goneEntry.dest = destOf(env, srcs[3]); goneEntry.evidence = { ino: 1, size: 1 };
    await fsp.unlink(srcs[3]);
    await fsp.writeFile(path.join(jdir, name), JSON.stringify(doc));
    const rep = await service(env).recover();
    assert.equal(rep.length, 1);
    const [j] = await journals(env);
    const byPath = new Map(j.files.map(f => [f.path, f]));
    assert.equal(byPath.get(srcs[0]).state, 'deleted');
    assert.equal(byPath.get(srcs[2]).state, 'not-removed');
    assert.ok(fs.existsSync(srcs[2]), 'the interrupted file is still there — never deleted again');
    assert.equal(byPath.get(srcs[3]).state, 'needs-attention');
    assert.match(byPath.get(srcs[3]).error, /may have completed.*archive copy is present.*cannot restore/);
  });

  await t('a source inside the archive (wrong selection) is refused before anything is read', async () => {
    const env = await setup();
    const svc = service(env);
    const r = await svc.review(path.join(env.archive, 'Coll'), { separateMethods: true });
    assert.equal(r.ok, false);
    assert.match(r.blockers[0], /inside the archive/);
  });

  await t('RC.16 safety gate: without durable import evidence (never recorded, or lost) nothing is eligible and Delete Permanently deletes nothing', async () => {
    // never recorded: the copies exist in the archive, but the import's evidence write failed
    const env = await setup();
    const srcs = await cardOf(env, 2);
    for (const src of srcs) { const d = destOf(env, src); await fsp.mkdir(path.dirname(d), { recursive: true }); await fsp.copyFile(src, d); }
    const svc = service(env);
    const rv = await svc.review(env.card, { separateMethods: true });
    assert.equal((rv.counts || {}).eligibleFiles || 0, 0, 'nothing eligible without evidence');
    const r = rv.reviewId ? await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true }) : { ok: false };
    assert.ok(!r.summary || !r.summary.deleted, 'nothing deleted');
    assert.ok(srcs.every(p => fs.existsSync(p)), 'every source file stays');
    // lost: evidence was recorded, then removed before cleanup
    const env2 = await setup();
    const srcs2 = await cardOf(env2, 2);
    await importFiles(env2, srcs2);
    await fsp.rm(evidence.evidenceDir(env2.userData), { recursive: true, force: true });
    const svc2 = service(env2);
    const rv2 = await svc2.review(env2.card, { separateMethods: true });
    assert.equal((rv2.counts || {}).eligibleFiles || 0, 0, 'nothing eligible once the evidence is gone');
    const r2 = rv2.reviewId ? await svc2.run(rv2.reviewId, { method: 'delete', confirmDelete: true }) : { ok: false };
    assert.ok(!r2.summary || !r2.summary.deleted, 'nothing deleted');
    assert.ok(srcs2.every(p => fs.existsSync(p)), 'every source file stays');
  });

  // RC.17 negative control for the import-time hash fast path (services/sourceCleanupEligibility.assess). A card file
  // whose MIDDLE changes after the import while its size, modification time and first/last 64 KB stay the same has
  // the same identity and fingerprint, so the Trash review trusts its import-time SHA-256 (known limitation: the card
  // file itself is not re-read for a recoverable Trash move; the archive copy that is kept is the verified original).
  // Delete Permanently never uses that hash: it re-reads both sides in full and KEEPS the file.
  await t('RC.17: a mid-file change that keeps size, time and the first/last 64 KB can never authorize Delete Permanently; the Trash fast path is the documented limitation', async () => {
    const env = await setup();
    const N = 512 * 1024;   // the change at N/2 is far outside both 64 KB fingerprint windows
    const raw = await put(env.card, 'DCIM/100/IMG_0001.CR3', bytes(1, N));
    const jpg = await put(env.card, 'DCIM/100/IMG_0001.JPG', bytes(101, N));
    const other = await put(env.card, 'DCIM/100/IMG_0002.CR3', bytes(2, N));
    const files = [];
    for (const src of [raw, jpg, other]) {
      const d = destOf(env, src); await fsp.mkdir(path.dirname(d), { recursive: true }); await fsp.copyFile(src, d);
      files.push({ src, dest: d, size: fs.statSync(src).size, srcHash: await evidence.hashForEvidence(src) });
    }
    const rec = await evidence.recordBatch(env.userData, { batchId: 'imp-mid', importMode: 'direct', eventPath: path.join(env.archive, 'Coll', 'Event'), destination: 'dump', sourceRoot: env.card, files });
    assert.equal(rec.ok, true);
    const ev = await evidence.forSource(env.userData, env.card);
    assert.ok(typeof ev.get(raw).src_sha256 === 'string', 'the import recorded the card file\'s SHA-256');
    const fpBefore = await evidence.fingerprint(raw);
    const st = fs.statSync(raw);
    const buf = Buffer.from(fs.readFileSync(raw)); buf[N / 2] ^= 0xff;
    await fsp.writeFile(raw, buf); await fsp.utimes(raw, st.atime, st.mtime);
    const st2 = fs.statSync(raw);
    assert.equal(st2.size, st.size); assert.equal(Math.round(st2.mtimeMs), Math.round(st.mtimeMs));
    assert.equal(await evidence.fingerprint(raw), fpBefore, 'same first/last 64 KB fingerprint');
    assert.notEqual(await sha(raw), ev.get(raw).src_sha256, 'but different content');

    // Delete Permanently: full re-verification at review AND right before the unlink → the changed RAW (and its JPEG) stay
    const svc = service(env);
    const rvd = await svc.review(env.card, { separateMethods: true });
    const r = await svc.run(rvd.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(raw), 'the changed RAW is NOT permanently deleted');
    assert.ok(fs.existsSync(jpg), 'its JPEG stays with it (asset kept together)');
    assert.ok(!fs.existsSync(other), 'the unchanged asset is deleted (control)');
    assert.equal(r.summary.trashed, 0, 'Delete Permanently never falls back to the Trash');
    assert.equal(fs.readFileSync(destOf(env, raw)).equals(bytes(1, N)), true, 'archive copy untouched');

    // Move to Trash (recoverable): the fast path accepts it on the import hash — the limitation, made explicit
    const io = { realpath: (p) => fsp.realpath(p), stat: (p) => fsp.stat(p), fingerprint: evidence.fingerprint, sha256: sha, imageHash: async () => null, canonicalOf: async (e) => ({ path: e.dest }) };
    const ft = await eligibility.assess({ sourceRoot: env.card, files: [{ path: raw, size: N }], evidence: ev, io: { ...io, full: false } });
    assert.equal(ft.files[0].eligible, true);
    assert.match(ft.files[0].via, /^import-hash/, 'Trash review: decided by the import-time hash (card not re-read)');
    const fd = await eligibility.assess({ sourceRoot: env.card, files: [{ path: raw, size: N }], evidence: ev, io: { ...io, full: true } });
    assert.equal(fd.files[0].eligible, false, 'the same file under io.full (Delete Permanently) is refused');
  });

  console.log(`permanentDeleteCleanup: ${passed} passed`);
})();

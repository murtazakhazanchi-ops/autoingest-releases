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
    io: { realpath: (p) => fsp.realpath(p), stat: (p) => fsp.stat(p), sha256: (p) => sha(p).then(async (h) => { if (state.afterHash) await state.afterHash(p); return h; }), fingerprint: evidence.fingerprint, imageHash: async () => null, pendingWrite: (d) => !!(state.pending && state.pending.has(d)) },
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

  await t('metadata still pending for an archive copy, or the archive copy gone → that file is excluded and kept', async () => {
    const env = await setup();
    const srcs = await cardOf(env, 2);
    await importFiles(env, srcs);
    const state = { pending: new Set([destOf(env, srcs[0])]) };
    const svc = service(env, state);
    const rv = await svc.review(env.card, { separateMethods: true });
    assert.equal(rv.counts.eligibleFiles, 2, 'asset 1 excluded while its metadata is pending');
    await fsp.unlink(destOf(env, srcs[2]));
    const r = await svc.run(rv.reviewId, { method: 'delete', confirmDelete: true });
    assert.equal(r.summary.deleted, 0, 'the remaining asset lost its archive copy → kept');
    assert.ok(srcs.every(p => fs.existsSync(p)));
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

  console.log(`permanentDeleteCleanup: ${passed} passed`);
})();

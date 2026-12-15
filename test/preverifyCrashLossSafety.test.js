'use strict';

// The time-based evidence flush (MIN_FLUSH_INTERVAL_MS) means a crash can lose up to one interval of
// background archive hashes. Proven here with the REAL evidence store, pre-verifier and cleanup
// eligibility on real files: a crash that loses hashes changes only HOW a file is verified, never
// WHETHER it is eligible.
//   • Hashes recorded before the crash are trusted only while the archive copy keeps its identity.
//   • Hashes lost in the crash leave no record: those files are verified in full (card vs. archive).
//   • A copy damaged after the crash is never eligible, whether its hash was recorded, lost or never taken.
//   • Delete Permanently ignores recorded hashes entirely.
//   • After a restart, resume() hashes exactly the files with no recorded hash, each once, so no
//     evidence goes missing.
//   • The pre-verifier never touches metadata, so it cannot cause duplicate metadata writes.
//
// Run: node test/preverifyCrashLossSafety.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const evidence = require('../services/sourceCleanupEvidence');
const { createPreverify, MIN_FLUSH_INTERVAL_MS } = require('../services/sourceCleanupPreverify');
const { assess } = require('../services/sourceCleanupEligibility');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const sha = async (p) => crypto.createHash('sha256').update(await fsp.readFile(p)).digest('hex');
const idle = async (pv) => { while (pv.active) await new Promise(r => setTimeout(r, 5)); };
const N = 30, CRASH_AFTER = 20;

async function setup() {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-pvcrash-')));
  const card = path.join(root, 'CARD', 'DCIM'), arch = path.join(root, 'ARCH', 'Event', 'Dump', 'P');
  const userData = path.join(root, 'ud');
  await fsp.mkdir(card, { recursive: true }); await fsp.mkdir(arch, { recursive: true });
  const files = [];
  for (let i = 0; i < N; i++) {
    const name = `IMG_${String(i).padStart(3, '0')}.CR3`;
    const bytes = crypto.randomBytes(4096 + i);
    await fsp.writeFile(path.join(card, name), bytes);
    await fsp.writeFile(path.join(arch, name), bytes);
    files.push({ src: path.join(card, name), dest: path.join(arch, name), size: bytes.length });
  }
  const rec = await evidence.recordBatch(userData, { batchId: 'b1', importMode: 'direct', eventPath: path.dirname(path.dirname(arch)), destination: 'dump',
    sourceRoot: path.join(root, 'CARD'), sourceLabel: 'CARD', sourceType: 'memory-card', files });
  assert.equal(rec.recorded, N);
  return { root, cardRoot: path.join(root, 'CARD'), userData, files, evFile: rec.file };
}

/** Same bytes length, different content, a later modification time: what damage after the import looks like. */
async function damage(p) {
  const st = await fsp.stat(p);
  await fsp.writeFile(p, crypto.randomBytes(st.size));
  const later = new Date(st.mtimeMs + 5000);
  await fsp.utimes(p, later, later);
}

const ioFor = (full = false) => ({ realpath: fsp.realpath, stat: fsp.stat, sha256: sha, imageHash: async () => null, fingerprint: evidence.fingerprint,
  canonicalOf: async (ev) => ({ path: ev.dest }), ...(full ? { full: true } : {}) });

async function review(env, full = false) {
  const ev = await evidence.forSource(env.userData, env.cardRoot);
  const res = await assess({ sourceRoot: env.cardRoot, files: env.files.map(f => ({ path: f.src, size: f.size })), evidence: ev, io: ioFor(full) });
  return new Map(res.files.map(r => [path.basename(r.path), r]));
}

(async () => {
  console.log('preverifyCrashLossSafety');
  const env = await setup();

  // ── crash: pre-verification dies after CRASH_AFTER hashes; the clock makes it flush part-way ──
  let calls = 0, clock = 0;
  const hashed = [];
  const pv1 = createPreverify({ userData: env.userData, evidence, now: () => clock,
    sha256: async (p) => { if (++calls > CRASH_AFTER) return new Promise(() => {}); clock += MIN_FLUSH_INTERVAL_MS * 0.4; hashed.push(path.basename(p)); return sha(p); } });
  pv1.enqueue(env.evFile);
  for (let i = 0; i < 400 && calls <= CRASH_AFTER; i++) await new Promise(r => setTimeout(r, 5));
  await new Promise(r => setTimeout(r, 100));   // let an in-progress flush land; then the process is "gone"

  const doc = JSON.parse(await fsp.readFile(env.evFile, 'utf8'));
  const recorded = new Set(doc.files.filter(f => f.dest_verified).map(f => path.basename(f.dest)));
  const lost = hashed.filter(n => !recorded.has(n));
  const never = env.files.map(f => path.basename(f.dest)).filter(n => !hashed.includes(n));

  await t('the crash left some hashes recorded and lost the rest of the last interval (the case under test)', () => {
    assert.ok(recorded.size > 0, 'some hashes were flushed before the crash');
    assert.ok(lost.length > 0 && lost.length <= Math.ceil(1 / 0.4), `lost ≤ one interval of hashes (${lost.length})`);
    assert.ok(never.length > 0);
  });

  const dmgRecorded = [...recorded][0], dmgLost = lost[0], dmgNever = never[0];
  for (const n of [dmgRecorded, dmgLost, dmgNever]) await damage(path.join(path.dirname(env.files[0].dest), n));
  const damaged = new Set([dmgRecorded, dmgLost, dmgNever]);

  await t('Move to Trash review after the crash: eligibility exact; recorded hashes used only for undamaged copies', async () => {
    const r = await review(env);
    for (const [name, x] of r) {
      if (damaged.has(name)) { assert.equal(x.eligible, false, `${name} damaged → never eligible`); assert.match(x.reason, /differs/); continue; }
      assert.equal(x.eligible, true, `${name} eligible (${x.reason})`);
      assert.equal(x.via === 'archive-preverified', recorded.has(name), `${name}: recorded hash used iff it was flushed`);
      assert.equal(x.verified, 'sha256');
    }
  });

  await t('Delete Permanently review ignores recorded hashes: every file read in full, same eligibility', async () => {
    const r = await review(env, true);
    for (const [name, x] of r) {
      assert.equal(x.eligible, !damaged.has(name), name);
      assert.notEqual(x.via, 'archive-preverified', `${name} re-read in full`);
    }
  });

  await t('restart: resume() hashes exactly the files with no recorded hash, once each; no evidence left missing', async () => {
    const again = [];
    const pv2 = createPreverify({ userData: env.userData, evidence, sha256: async (p) => { again.push(path.basename(p)); return sha(p); } });
    assert.equal(await pv2.resume(), 1, 'the interrupted evidence file is picked up');
    await idle(pv2);
    const expected = env.files.map(f => path.basename(f.dest)).filter(n => !recorded.has(n));
    assert.deepEqual([...again].sort(), expected.sort(), 'only the unrecorded files, each once');
    const after = JSON.parse(await fsp.readFile(env.evFile, 'utf8'));
    assert.ok(after.files.every(f => f.dest_verified), 'every archive copy now has a recorded hash');
    const r = await review(env);
    for (const [name, x] of r) assert.equal(x.eligible, !damaged.has(name), `${name} after resume`);
  });

  await t('the pre-verifier has no metadata path (cannot cause duplicate metadata writes)', async () => {
    const src = await fsp.readFile(path.join(__dirname, '..', 'services', 'sourceCleanupPreverify.js'), 'utf8');
    assert.ok(!/exifService|applyBatch|metadata(Queue|Repair)/.test(src.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')));
  });

  console.log(`preverifyCrashLossSafety: ${passed} passed`);
  await fsp.rm(env.root, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode || 0);
})();

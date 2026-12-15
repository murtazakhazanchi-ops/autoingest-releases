'use strict';

// Card lifecycle performance audit — background archive pre-verification wrote its evidence file
// (read + full rewrite + fsync) after every 20 hashes. The file holds every file of the import, so
// the work grew with the square of the import: measured 34 MB written for 1,000 files and 844 MB
// (with ~250 fsyncs) for 5,000. Flushing is now time-bounded: a rewrite once MIN_FLUSH_INTERVAL_MS
// has passed (and one at the end) — rewrites proportional to elapsed time, not to the file count,
// and a quit or crash loses at most one interval of hashes (the recorded hashes are a cache; Source
// Cleanup re-verifies in full whatever is not recorded). What is recorded is unchanged.
//
// Run: node test/preverifyFlushThrottle.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPreverify, MIN_FLUSH_INTERVAL_MS } = require('../services/sourceCleanupPreverify');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

async function setup(n) {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-pvflush-')));
  const files = [];
  for (let i = 0; i < n; i++) {
    const dest = path.join(root, `IMG_${i}.CR3`);
    await fsp.writeFile(dest, `content-${i}`);
    files.push({ dest, size: (await fsp.stat(dest)).size });
  }
  const evFile = path.join(root, 'evidence.json');
  await fsp.writeFile(evFile, JSON.stringify({ schema: 1, files }));
  return { root, evFile, files };
}

function run(env, { now }) {
  const flushes = [];
  const evidence = { markArchiveVerified: async (file, byDest) => { flushes.push(byDest.size); return true; }, evidenceDir: () => env.root };
  const pv = createPreverify({ userData: env.root, evidence, sha256: async (p) => `h:${path.basename(p)}`, now });
  pv.enqueue(env.evFile);
  return { pv, flushes };
}
const idle = async (pv) => { while (pv.active) await new Promise(r => setTimeout(r, 5)); };

(async () => {
  await t('a fast run over many files rewrites the evidence once, at the end, with every hash', async () => {
    const env = await setup(200);
    const { pv, flushes } = run(env, { now: () => 1000 });      // clock never advances: all within one interval
    await idle(pv);
    assert.deepEqual(flushes, [200]);
    assert.equal(pv.stats.hashed, 200);
  });

  await t('a slow run records each hash as soon as an interval has passed (a quit loses at most one interval)', async () => {
    const env = await setup(65);
    let clock = 0;
    const { pv, flushes } = run(env, { now: () => (clock += MIN_FLUSH_INTERVAL_MS) });   // each hash "takes" a full interval
    await idle(pv);
    assert.equal(flushes.reduce((a, b) => a + b, 0), 65, 'every hash recorded exactly once');
    assert.ok(flushes.every(n => n === 1), `nothing waited past an interval (${flushes.slice(0, 5)}…)`);
  });

  await t('a medium run groups the hashes of each interval into one rewrite', async () => {
    const env = await setup(100);
    let clock = 0;
    const { pv, flushes } = run(env, { now: () => (clock += MIN_FLUSH_INTERVAL_MS / 10) });
    await idle(pv);
    assert.equal(flushes.reduce((a, b) => a + b, 0), 100);
    assert.ok(flushes.length >= 9 && flushes.length <= 12, `${flushes.length} rewrites`);
  });

  await t('rewrites stay bounded by elapsed time, not by the file count', async () => {
    const env = await setup(1000);
    let clock = 0;
    const { pv, flushes } = run(env, { now: () => (clock += 10) });   // 10 ms per hash → 10 s in all
    await idle(pv);
    assert.equal(flushes.reduce((a, b) => a + b, 0), 1000);
    assert.ok(flushes.length <= Math.ceil(10000 / MIN_FLUSH_INTERVAL_MS) + 2, `${flushes.length} rewrites (was 50)`);
  });

  console.log(`\n${passed} passed${process.exitCode ? ' — FAILURES above' : ''}`);
})();

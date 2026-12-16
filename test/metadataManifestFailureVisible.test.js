'use strict';

// A crash-recovery manifest that cannot be saved must never be only a log line: without it a crash
// mid-batch leaves that import's metadata unrecoverable. One transient failure is retried; a persistent
// one raises the registered recovery-failure handler once, emits a 'recovery_unprotected' progress event
// and marks batch_complete — and metadata writing itself still proceeds.
//
// Run with the real Electron binary (exifService needs app.getPath through logger/settings):
//   node_modules/.bin/electron --no-sandbox --user-data-dir=<tmp> test/metadataManifestFailureVisible.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

process.env.AUTOINGEST_METADATA_QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-mq-fail-queue-'));

const queueStore = require('../main/metadataQueueStore');
const exifService = require('../main/exifService');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const ctx = () => ({ photographer: 'Testali Bhai', hijriDate: '1448-02-10', eventDescription: 'Waaz Mubarak', groups: [],
  diskComponents: [{ location: 'Hall B', city: 'Surat', country: 'India', types: ['Majlis'], folderName: null }] });

async function files(dir, n) {
  await fsp.mkdir(dir, { recursive: true });
  const out = [];
  for (let i = 1; i <= n; i++) {
    const p = path.join(dir, `F_${i}.cr2`);
    await fsp.writeFile(p, Buffer.from(`raw-${i}`));
    out.push({ src: p, dest: p });
  }
  return out;
}

function run(batchId, list) {
  const events = [];
  return new Promise((resolve) => {
    exifService.applyBatch(batchId, list, ctx(), (p) => { events.push(p); if (p.event === 'batch_complete') resolve(events); });
  });
}

(async () => {
  console.log('metadataManifestFailureVisible');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-mq-fail-'));
  const orig = queueStore.writeManifestOnce;
  const alerts = [];
  exifService.setRecoveryFailureHandler((info) => alerts.push(info));

  await t('a persistent manifest failure is surfaced (handler + event + batch_complete flag); metadata still written', async () => {
    let calls = 0;
    queueStore.writeManifestOnce = async () => { calls++; const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; };
    const id = `fail-${Date.now()}`;
    const events = await run(id, await files(path.join(root, 'a'), 3));
    assert.equal(calls, 2, 'retried once before giving up');
    assert.equal(alerts.length, 1, 'handler raised exactly once');
    assert.equal(alerts[0].batchId, id);
    assert.equal(alerts[0].code, 'ENOSPC');
    assert.ok(!JSON.stringify(alerts[0]).includes(root), 'alert carries no file paths');
    assert.ok(events.some(e => e.event === 'recovery_unprotected' && e.batchId === id), 'progress event emitted');
    const done = events.find(e => e.event === 'batch_complete');
    assert.equal(done.recoveryUnprotected, true);
    assert.equal(done.done, 3, 'metadata writing proceeds');
    // Persistent: the queue summary (the companion's metadata status bar) keeps naming this batch after it finishes.
    const q = exifService.queueSummary();
    assert.ok(q.unprotectedBatches.includes(id), 'finished unprotected batch still reported');
    assert.equal(q.unprotectedActive, 0, 'no longer writing');
    // Durable marker: written when the record fails, removed once the batch has finished.
    await exifService._unprotectedMarkerSettled(id);
    assert.deepEqual((await queueStore.listUnprotected()).map(m => m.batchId), [], 'marker removed after the batch finished');
  });

  await t('an unprotected batch interrupted by a quit/crash is reported at the next launch until explicitly dismissed', async () => {
    alerts.length = 0;
    queueStore.writeManifestOnce = orig;
    // what a crash leaves behind: the marker of a batch that never finished
    await queueStore.markUnprotected('crashed-1', { total: 40, eventId: '1448-02-10 Waaz', at: '2026-12-15T10:00:00Z' });
    const found = await exifService.loadInterruptedUnprotected();
    assert.equal(found, 1);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].interrupted, true);
    assert.equal(alerts[0].count, 1);
    let q = exifService.queueSummary();
    assert.deepEqual(q.interruptedUnprotected, [{ batchId: 'crashed-1', eventId: '1448-02-10 Waaz', total: 40, outcome: 'interrupted', failed: 0 }]);
    // a later successful batch does not clear it
    await run(`after-${Date.now()}`, await files(path.join(root, 'd'), 1));
    assert.equal(exifService.queueSummary().interruptedUnprotected.length, 1, 'still reported after another batch succeeded');
    // loading twice never duplicates
    await exifService.loadInterruptedUnprotected();
    assert.equal(exifService.queueSummary().interruptedUnprotected.length, 1);
    assert.equal(await exifService.dismissInterruptedUnprotected('crashed-1'), true);
    q = exifService.queueSummary();
    assert.equal(q.interruptedUnprotected.length, 0);
    assert.deepEqual(await queueStore.listUnprotected(), [], 'dismissal removes the marker');
    assert.equal(await exifService.dismissInterruptedUnprotected('../../etc'), false, 'unknown ids are refused');
  });

  await t('an unprotected batch that finishes with failed files keeps its marker (outcome "failed") for the next launch', async () => {
    alerts.length = 0;
    queueStore.writeManifestOnce = async () => { const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; };
    const dir = path.join(root, 'ro');
    const list = await files(dir, 2);
    await fsp.chmod(dir, 0o555); // the RAW files' XMP sidecars cannot be created → those files fail
    const id = `failfiles-${Date.now()}`;
    let done;
    try { done = (await run(id, list)).find(e => e.event === 'batch_complete'); } finally { await fsp.chmod(dir, 0o755); }
    assert.ok(done.failed > 0, `files failed (${done.failed})`);
    await exifService._unprotectedMarkerSettled(id);
    const m = (await queueStore.listUnprotected()).find(x => x.batchId === id);
    assert.ok(m, 'marker kept');
    assert.equal(m.outcome, 'failed');
    assert.equal(m.failed, done.failed);
    // what the next launch sees
    queueStore.writeManifestOnce = orig;
    const before = exifService.queueSummary().interruptedUnprotected.length;
    await exifService.loadInterruptedUnprotected();
    assert.equal(exifService.queueSummary().interruptedUnprotected.length, before, 'not reported again in the session that still holds the batch');
    await queueStore.clearUnprotected(id);
  });

  await t('if even the restart marker cannot be saved, the warning still shows and the batch is listed as not persisted', async () => {
    alerts.length = 0;
    queueStore.writeManifestOnce = async () => { const e = new Error('no space left on device'); e.code = 'ENOSPC'; throw e; };
    const origMark = queueStore.markUnprotected;
    queueStore.markUnprotected = async () => { const e = new Error('read-only file system'); e.code = 'EROFS'; throw e; };
    const id = `nomarker-${Date.now()}`;
    try {
      const events = await run(id, await files(path.join(root, 'nm'), 2));
      assert.equal(alerts.length, 1, 'operator warning still raised');
      assert.ok(events.some(e => e.event === 'recovery_unprotected'));
      await exifService._unprotectedMarkerSettled(id);
      const q = exifService.queueSummary();
      assert.ok(q.unprotectedBatches.includes(id), 'still reported as without recovery record');
      const nm = q.markerNotSaved.find(x => x.batchId === id);
      assert.ok(nm, 'listed as restart notice not saved');
      assert.equal(nm.finished, true);
    } finally { queueStore.markUnprotected = origMark; queueStore.writeManifestOnce = orig; }
  });

  await t('one transient failure is retried silently and the manifest lands', async () => {
    alerts.length = 0;
    let calls = 0;
    queueStore.writeManifestOnce = async (...a) => { calls++; if (calls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return orig(...a); };
    const id = `transient-${Date.now()}`;
    const events = await run(id, await files(path.join(root, 'b'), 2));
    assert.equal(alerts.length, 0);
    assert.ok(!events.some(e => e.event === 'recovery_unprotected'));
    assert.notEqual(events.find(e => e.event === 'batch_complete').recoveryUnprotected, true);
    const m = await queueStore.readManifest(id);
    assert.ok(m && m.files.length === 2, 'manifest on disk after the retry');
  });

  await t('a healthy batch raises nothing', async () => {
    alerts.length = 0;
    queueStore.writeManifestOnce = orig;
    const events = await run(`ok-${Date.now()}`, await files(path.join(root, 'c'), 2));
    assert.equal(alerts.length, 0);
    assert.ok(!events.some(e => e.event === 'recovery_unprotected'));
    assert.equal(exifService.queueSummary().unprotectedBatches.filter(b => !/^(fail-|failfiles-|nomarker-)/.test(b)).length, 0, 'healthy and retried batches are never reported');
  });

  queueStore.writeManifestOnce = orig;
  console.log(`${passed} passed`);
  await exifService.shutdown().catch(() => {});
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(process.env.AUTOINGEST_METADATA_QUEUE_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode || 0);
})();

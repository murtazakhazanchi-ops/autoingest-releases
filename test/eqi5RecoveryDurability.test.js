'use strict';

// EQI-5 Phase 2 — metadata recovery-record durability and visibility, and Metadata Sync's event.json writes.
//   1. writeManifestOnce flushes the manifest before the rename and the queue folder after it.
//   2. A manifest that is unreadable, or a journal left without a manifest, is REPORTED (durable unprotected-batch
//      notice → Metadata Audit) and moved aside — never skipped in silence on every launch.
//   3. A journal whose manifest is already in compacted/ (interrupted compaction of a FINISHED batch) is completed,
//      never reported; a live batch is never touched.
//   4. resumeInterruptedBatches reports such a batch at startup (summary.unusable + the launch notice).
//   5. Metadata Sync's event.json update goes through the shared per-event writer: an update committed by another
//      writer while sync runs is kept, and no shared event.json.tmp is left behind.
//
// Run with the real Electron binary (exifService needs Electron's app.getPath):
//   node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --no-sandbox \
//     --user-data-dir=<isolated tmp dir> test/eqi5RecoveryDurability.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const QDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-eqi5-recovery-queue-'));
process.env.AUTOINGEST_METADATA_QUEUE_DIR = QDIR;

const queueStore = require('../main/metadataQueueStore');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

async function reset() {
  for (const n of await fsp.readdir(QDIR)) await fsp.rm(path.join(QDIR, n), { recursive: true, force: true });
}
const manifest = (batchId) => ({ batchId, eventJsonPath: null, files: [{ dest: `/tmp/${batchId}/a.jpg`, isRaw: false, expectation: null }] });

(async () => {
  await t('writeManifestOnce flushes the manifest file before the rename and the queue folder after it', async () => {
    await reset();
    const realOpen = fsp.open;
    const syncs = [];
    fsp.open = async (p, flags) => {
      const fh = await realOpen.call(fsp, p, flags);
      const realSync = fh.sync.bind(fh);
      fh.sync = async () => { syncs.push({ p: String(p), exists: fs.existsSync(path.join(QDIR, 'b1.manifest.json')) }); return realSync(); };
      return fh;
    };
    try { await queueStore.writeManifestOnce('b1', manifest('b1')); }
    finally { fsp.open = realOpen; }
    const fileSync = syncs.find(s => s.p.endsWith('b1.manifest.json.tmp'));
    const dirSync = syncs.find(s => s.p === QDIR);
    assert.ok(fileSync, 'the temporary manifest is flushed');
    assert.equal(fileSync.exists, false, 'flushed BEFORE it is renamed into place');
    assert.ok(dirSync, 'the queue folder is flushed');
    assert.equal(dirSync.exists, true, 'folder flushed AFTER the rename');
    assert.deepEqual(await queueStore.readManifest('b1'), manifest('b1'));
    assert.equal(fs.existsSync(path.join(QDIR, 'b1.manifest.json.tmp')), false);
  });

  await t('an unreadable manifest and a journal without a manifest are listed as unusable; valid, live and compacted ones are not', async () => {
    await reset();
    await queueStore.writeManifestOnce('good', manifest('good'));
    await fsp.writeFile(path.join(QDIR, 'zero.manifest.json'), '');                 // power loss: empty file
    await fsp.writeFile(path.join(QDIR, 'junk.manifest.json'), '{"files": 3');      // truncated JSON
    await queueStore.appendJournalEntry('zero', { dest: '/x/1.jpg', status: 'writing' });
    await queueStore.appendJournalEntry('zero', { dest: '/x/2.jpg', status: 'complete' });
    await queueStore.appendJournalEntry('orphan', { dest: '/x/3.jpg', status: 'writing' });
    await queueStore.appendJournalEntry('live', { dest: '/x/4.jpg', status: 'writing' });
    await fsp.writeFile(path.join(QDIR, 'liveman.manifest.json'), '');               // live batch never touched
    // A finished batch whose compaction stopped between the two renames.
    await fsp.mkdir(path.join(QDIR, 'compacted'), { recursive: true });
    await fsp.writeFile(path.join(QDIR, 'compacted', 'done.manifest.json'), JSON.stringify(manifest('done')));
    await queueStore.appendJournalEntry('done', { dest: '/x/5.jpg', status: 'complete' });

    const list = await queueStore.listUnusableBatches({ isLive: (id) => id === 'live' || id === 'liveman' });
    const byId = Object.fromEntries(list.map(u => [u.batchId, u]));
    assert.deepEqual(Object.keys(byId).sort(), ['junk', 'orphan', 'zero']);
    assert.equal(byId.zero.kind, 'manifest-unreadable');
    assert.equal(byId.zero.total, 2, 'total = distinct files in the journal');
    assert.equal(byId.junk.kind, 'manifest-unreadable');
    assert.equal(byId.orphan.kind, 'manifest-missing');
    assert.equal(fs.existsSync(path.join(QDIR, 'done.journal.jsonl')), false, 'interrupted compaction completed');
    assert.equal(fs.existsSync(path.join(QDIR, 'compacted', 'done.journal.jsonl')), true);
    assert.equal(fs.existsSync(path.join(QDIR, 'live.journal.jsonl')), true, 'live batch untouched');
  });

  await t('quarantineUnusableBatch writes the durable notice first and moves the files aside (kept for diagnosis)', async () => {
    await reset();
    await fsp.writeFile(path.join(QDIR, 'zero.manifest.json'), '');
    await queueStore.appendJournalEntry('zero', { dest: '/x/1.jpg', status: 'writing' });
    await queueStore.quarantineUnusableBatch('zero', { kind: 'manifest-unreadable', total: 1 });
    const markers = await queueStore.listUnprotected();
    assert.equal(markers.length, 1);
    assert.equal(markers[0].batchId, 'zero');
    assert.equal(markers[0].outcome, 'unusable');
    assert.equal(markers[0].total, 1);
    assert.equal(fs.existsSync(path.join(QDIR, 'zero.manifest.json')), false);
    assert.equal(fs.existsSync(path.join(QDIR, 'unusable', 'zero.manifest.json')), true);
    assert.equal(fs.existsSync(path.join(QDIR, 'unusable', 'zero.journal.jsonl')), true);
    assert.deepEqual(await queueStore.listUnusableBatches(), [], 'not reported again on the next launch');
  });

  await t('resumeInterruptedBatches reports an unusable recovery record at startup and raises the launch notice', async () => {
    await reset();
    const exifService = require('../main/exifService');
    const raised = [];
    exifService.setRecoveryFailureHandler((info) => raised.push(info));
    const { resumeInterruptedBatches } = require('../main/metadataQueueRecovery');
    await fsp.writeFile(path.join(QDIR, 'crash.manifest.json'), '');
    await queueStore.appendJournalEntry('crash', { dest: '/x/1.jpg', status: 'writing' });
    const summary = await resumeInterruptedBatches();
    assert.equal(summary.unusable, 1);
    assert.equal(summary.batchesScanned, 0, 'the unusable batch is no longer an active batch');
    const q = exifService.queueSummary();
    const notice = (q.interruptedUnprotected || []).find(v => v.batchId === 'crash');
    assert.ok(notice, 'reported in the queue summary (companion + launch warning)');
    assert.equal(notice.outcome, 'interrupted');
    assert.ok(raised.some(r => r.interrupted), 'the recovery-failure handler is raised');
    const again = await resumeInterruptedBatches();
    assert.equal(again.unusable, 0, 'reported once, not on every launch');
  });

  await t('Metadata Sync keeps an event.json update committed by another writer while it runs (shared per-event writer)', async () => {
    const { updateEventJsonAtomic } = require('../main/eventJsonStore');
    const src = await fsp.readFile(path.join(__dirname, '..', 'main', 'metadataSyncService.js'), 'utf8');
    const step2 = src.slice(src.indexOf('// Step 2: update event.json'), src.indexOf('function _migrateFileMetaInDoc'));
    assert.match(step2, /updateEventJsonAtomic\(jsonPath/, 'Step 2 goes through updateEventJsonAtomic');
    assert.doesNotMatch(step2, /jsonPath \+ '\.tmp'/, 'no private event.json.tmp');
    const errPath = src.slice(src.indexOf('Sync failed for'), src.indexOf('Sync failed for') + 900);
    assert.match(errPath, /updateEventJsonAtomic\(jsonPath/, 'the error record goes through the same writer');

    // Behaviour: a background writer's update queued on the same chain survives a Metadata Sync write.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-eqi5-msync-'));
    const jsonPath = path.join(dir, 'event.json');
    await fsp.writeFile(jsonPath, JSON.stringify({ version: 1, eventName: 'Synthetic', components: [{ id: 1 }], fileMeta: { a: {} }, lastMetadataSyncError: { message: 'old' } }));
    const svc = require('../main/metadataSyncService');
    const write = svc._test && svc._test.writeMetadataAndEventJson;
    assert.equal(typeof write, 'function', 'test seam exposed');
    const metaDoc = { summary: { filesIndexed: 2, externalKeywordCount: 0, unknownKeywordCount: 0, driftCount: 0 } };
    const background = updateEventJsonAtomic(jsonPath, () => ({ metadataStatus: { state: 'complete', at: 1 } }));
    await Promise.all([write(dir, metaDoc, 12345), background]);
    const doc = JSON.parse(await fsp.readFile(jsonPath, 'utf8'));
    assert.deepEqual(doc.metadataStatus, { state: 'complete', at: 1 }, 'background update kept');
    assert.equal(doc.lastMetadataSync, 12345);
    assert.equal(doc.metadataIndex.filesIndexed, 2);
    assert.equal('fileMeta' in doc, false, 'legacy fileMeta removed');
    assert.equal('lastMetadataSyncError' in doc, false, 'old error cleared');
    assert.equal(fs.existsSync(jsonPath + '.tmp'), false);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  try { await require('../main/exifService').shutdown(); } catch { /* not started */ }
  await fsp.rm(QDIR, { recursive: true, force: true });
  console.log(`${passed} passed`);
  process.exit(process.exitCode || 0);
})();

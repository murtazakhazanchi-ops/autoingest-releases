'use strict';

// A metadata batch whose crash-recovery record could not be saved is shown on the companion's import
// (beside the metadata state), whether the warning arrives before or after the batch is known to the op,
// and is kept on the final outcome. Pure Node with fakes (same rig as eqi21CompanionImport).
// Run: node test/companionRecoveryUnprotected.test.js

const assert = require('node:assert/strict');
const { createCompanionImportService } = require('../services/companionImportService');
const { createTransferTracker } = require('../services/transferStats');
const { componentsFromEventJson, labelsOf } = require('../services/eventComponents');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const tick = () => new Promise(r => setTimeout(r, 0));
const until = async (fn, ms = 2000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };

const COLL = '/Arc/Coll';
const EA = '1448-05-01 _01-Waaz-Hall', EB = '1448-05-01 _02-Majlis-Ziyafat';
const eventJson = {
  [EA]: { components: [{ id: 1, folderName: 'Waaz-Hall', types: ['Waaz'], location: 'Hall', city: 'Surat', country: 'India', additionalKeywords: ['Urs'] }] },
  [EB]: { components: [{ id: 1, types: ['Majlis'], city: 'Surat' }, { id: 2, types: ['Ziyafat'], city: 'Surat' }] },
};

function rig(over = {}) {
  const calls = { commit: [], mirror: [], update: [], sync: [], locks: 0, cleared: [] };
  let pushes = 0;
  const commits = [];   // control the transaction from the test
  const deps = {
    commit: (params, hooks) => new Promise((resolve, reject) => { calls.commit.push(params); commits.push({ params, hooks, resolve, reject }); }),
    readEventJson: async (p) => eventJson[p.split('/').pop()] || null,
    ensureLocalMirror: async (params) => { calls.mirror.push(params); return { ok: true, localEventPath: `/Staging/Coll/${params.eventName}` }; },
    updateEventJson: async (p, patch) => { calls.update.push([p, patch.status]); },
    checkLocks: async () => { calls.locks++; return { blocked: [] }; },
    clearSelfStaleLock: async (a) => { calls.cleared.push(a.lockPath); return { ok: true }; },
    archiveStatus: async () => ({ status: 'ready', defaultImportMode: 'direct-nas', nasRoot: '/Arc', localStagingRoot: '/Staging' }),
    appendSyncJob: async (a) => { calls.sync.push(a); return { ok: true }; },
    activeUser: () => ({ id: 'u1', name: 'Operator' }),
    dirExists: async () => true,
    statSize: async () => null,
    onChange: () => { pushes++; },
    ...over,
  };
  const svc = createCompanionImportService(deps);
  return { svc, calls, commits, pushes: () => pushes };
}
const plan = (over = {}) => ({
  sourceId: 'src-1', kind: 'multi', source: { label: 'CARD', path: '/Volumes/CARD' }, localFirstEvent: false, collectionName: 'Coll',
  batches: [
    { eventId: EA, eventPath: `${COLL}/${EA}`, photographer: 'Ali Bhai', files: [{ path: '/Volumes/CARD/A1.JPG', size: 4000 }, { path: '/Volumes/CARD/A2.CR3', size: 6000 }] },
    { eventId: EB, eventPath: `${COLL}/${EB}`, photographer: 'Ali Bhai', files: [{ path: '/Volumes/CARD/B1.JPG', size: 5000 }] },
  ],
  ...over,
});
const summaryOf = (params, { copied = null, errors = 0, batch = 'b' } = {}) => {
  const jobs = params.fileJobs;
  const ok = copied === null ? jobs : jobs.slice(0, copied);
  return { copied: ok.length, skipped: 0, errors, copiedFiles: ok.map(j => ({ src: j.src, dest: j.dest, size: 1000 })), skippedFiles: [], metadataBatchId: batch };
};

(async () => {
  console.log('companionRecoveryUnprotected');

  await t('warning after the commit returned: shown while writing and kept on the outcome', async () => {
    const { svc, commits } = rig();
    const done = svc.run(plan({ kind: 'single', batches: [plan().batches[0]] }));
    await until(() => commits.length === 1);
    commits[0].resolve(summaryOf(commits[0].params, { batch: 'bA' }));
    await until(() => svc.view('src-1').stage === 'metadata');
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'recovery_unprotected', code: 'ENOSPC', total: 2 });
    assert.equal(svc.view('src-1').events[0].metadata.recovery, 'unprotected');
    assert.equal(svc.view('src-1').events[0].metadata.state, 'writing');
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2, recoveryUnprotected: true });
    await done;
    assert.deepEqual([svc.view('src-1').events[0].metadata.state, svc.view('src-1').events[0].metadata.recovery], ['complete', 'unprotected']);
  });

  await t('warning before the commit returned (batch not yet known to the op) is not lost', async () => {
    const { svc, commits } = rig();
    const done = svc.run(plan({ kind: 'single', batches: [plan().batches[0]] }));
    await until(() => commits.length === 1);
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'recovery_unprotected', code: 'ENOSPC', total: 2 });
    commits[0].resolve(summaryOf(commits[0].params, { batch: 'bA' }));
    await until(() => svc.view('src-1').stage === 'metadata');
    assert.equal(svc.view('src-1').events[0].metadata.recovery, 'unprotected');
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2, recoveryUnprotected: true });
    await done;
  });

  await t('a healthy batch carries no recovery flag', async () => {
    const { svc, commits } = rig();
    const done = svc.run(plan({ kind: 'single', batches: [plan().batches[0]] }));
    await until(() => commits.length === 1);
    commits[0].resolve(summaryOf(commits[0].params, { batch: 'bA' }));
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    await done;
    assert.equal(svc.view('src-1').events[0].metadata.recovery, undefined);
  });

  console.log(`companionRecoveryUnprotected: ${passed} passed`);
})();

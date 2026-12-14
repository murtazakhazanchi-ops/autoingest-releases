'use strict';

// Companion workflow stabilization — nonblocking metadata, the source-transfer boundary, the multi-card
// import queue, the source-I/O registry and safe Eject Card. Pure Node with fakes; no Electron, no card.
// Run: node test/companionStabilization.test.js

const assert = require('node:assert/strict');
const { createCompanionImportService } = require('../services/companionImportService');
const { createSourceIoRegistry } = require('../services/sourceIoRegistry');
const { createVolumeEjectService, parsePlistDict, mountsOnDisk, dissenterName } = require('../services/volumeEjectService');
const { createAttachmentTracker } = require('../services/sourceMonitorService');
const { assess } = require('../services/sourceCleanupEligibility');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };

const COLL = '/Arc/Coll';
const EA = '1448-05-01 _01-Waaz-Hall', EB = '1448-05-01 _02-Majlis-Ziyafat';
const eventJson = { [EA]: { components: [{ id: 1, types: ['Waaz'], city: 'Surat' }] }, [EB]: { components: [{ id: 1, types: ['Majlis'], city: 'Surat' }] } };

function rig(over = {}) {
  const io = createSourceIoRegistry();
  const commits = [];
  const deps = {
    commit: (params, hooks) => new Promise((resolve, reject) => { commits.push({ params, hooks, resolve, reject }); }),
    readEventJson: async (p) => eventJson[p.split('/').pop()] || null,
    ensureLocalMirror: async () => ({ ok: true, localEventPath: '/Staging/x' }),
    updateEventJson: async () => {},
    checkLocks: async () => ({ blocked: [] }),
    clearSelfStaleLock: async () => ({ ok: true }),
    archiveStatus: async () => ({ status: 'ready', defaultImportMode: 'direct-nas', nasRoot: '/Arc', localStagingRoot: '/Staging' }),
    appendSyncJob: async () => ({ ok: true }),
    activeUser: () => null,
    dirExists: async () => true,
    statSize: async () => null,
    onChange: () => {},
    sourceIo: io,
    ...over,
  };
  return { svc: createCompanionImportService(deps), commits, io };
}
const planFor = (sourceId, card, event, photographer, n = 2) => ({
  sourceId, kind: 'single', source: { label: card, path: `/Volumes/${card}` }, localFirstEvent: false, collectionName: 'Coll',
  batches: [{ eventId: event, eventPath: `${COLL}/${event}`, photographer, files: Array.from({ length: n }, (_, i) => ({ path: `/Volumes/${card}/DCIM/IMG_${i}.CR3`, size: 1000 })) }],
});
const summaryOf = (params, batch) => ({ copied: params.fileJobs.length, skipped: 0, errors: 0,
  copiedFiles: params.fileJobs.map(j => ({ src: j.src, dest: j.dest, size: 1000 })), skippedFiles: [], metadataBatchId: batch });

(async () => {
  console.log('companionStabilization');

  await t('source boundary: once the transaction is committed the card is released and the import is no longer "running"; metadata continues and decides the final state', async () => {
    const { svc, commits, io } = rig();
    const done = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    assert.deepEqual(io.activeFor('/Volumes/CARD_A'), ['import'], 'the card is in use while copying');
    assert.equal(svc.isRunning(), true);
    commits[0].hooks.onMetadata({ batchId: 'b1', event: 'batch_start', total: 2 });
    commits[0].resolve(summaryOf(commits[0].params, 'b1'));
    await until(() => svc.view('src-1').stage === 'metadata');
    const v = svc.view('src-1');
    assert.equal(v.state, 'pending', 'not complete: metadata is still being written');
    assert.equal(v.sourceReleased, true);
    assert.deepEqual(io.activeFor('/Volumes/CARD_A'), [], 'no source I/O remains — the card may be ejected');
    assert.equal(svc.isRunning(), false, 'metadata in the background never counts as a running import');
    assert.equal(svc.hasSourceWork('src-1'), false);
    assert.equal(svc.backgroundView().length, 1);
    assert.equal(svc.backgroundView()[0].state, 'pending');
    commits[0].hooks.onMetadata({ batchId: 'b1', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.equal((await done).state, 'completed', 'completed only after metadata confirmed');
    assert.equal(svc.backgroundView()[0].state, 'completed');
  });

  await t('a card removed after its source transfer keeps its metadata running (never cancelled, never redirected)', async () => {
    const { svc, commits } = rig();
    const done = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    commits[0].resolve(summaryOf(commits[0].params, 'b1'));
    await until(() => svc.view('src-1') && svc.view('src-1').stage === 'metadata');
    svc.forget('src-1');                                  // card ejected / removed
    assert.equal(svc.view('src-1'), null, 'the card is gone from the active list');
    assert.equal(svc.backgroundView().length, 1, 'its metadata is still shown in the background list');
    commits[0].hooks.onMetadata({ batchId: 'b1', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.equal((await done).state, 'completed');
  });

  await t('Card B imports while Card A\'s metadata is still being written', async () => {
    const { svc, commits } = rig();
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    await until(() => svc.view('src-1').stage === 'metadata');
    const b = svc.run(planFor('src-2', 'CARD_B', EB, 'Zainab Bai'));
    await until(() => commits.length === 2);
    assert.equal(svc.view('src-2').stage, 'copying', 'B did not wait for A\'s metadata');
    assert.equal(commits[1].params.photographer, 'Zainab Bai', 'B keeps its own photographer');
    assert.match(commits[1].params.eventJsonPath, /Majlis/, 'B keeps its own event');
    commits[1].resolve(summaryOf(commits[1].params, 'bB'));
    commits[1].hooks.onMetadata({ batchId: 'bB', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.deepEqual([(await a).state, (await b).state], ['completed', 'completed']);
  });

  // Parallel imports (replaces the RC.13 serial-only rule): two cards copy AT ONCE; a third card — or a card
  // writing the same event + photographer folder as a copying card — waits in the queue.
  await t('two cards copy at the same time; a THIRD card is queued, its plan is an immutable snapshot, and it starts when a slot frees', async () => {
    const { svc, commits, io } = rig();
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    const b = svc.run(planFor('src-2', 'CARD_B', EB, 'Zainab Bai'));
    await until(() => commits.length === 2);
    assert.deepEqual(io.activeFor('/Volumes/CARD_A'), ['import']);
    assert.deepEqual(io.activeFor('/Volumes/CARD_B'), ['import']);
    assert.deepEqual(svc.runningSourceIds().sort(), ['src-1', 'src-2'], 'both cards are copying');
    assert.equal(svc.wouldQueue(), true, 'both copy slots are taken');
    const pc = planFor('src-3', 'CARD_C', EA, 'Husain Bhai');
    const c = svc.run(pc);
    await until(() => svc.view('src-3') && svc.view('src-3').stage === 'queued');
    assert.equal(svc.view('src-3').queuePosition, 1);
    assert.equal(svc.view('src-3').queueReason, 'two-copying');
    assert.deepEqual(io.activeFor('/Volumes/CARD_C'), ['queued'], 'a queued card may not be ejected');
    assert.deepEqual(await svc.run(planFor('src-3', 'CARD_C', EA, 'X')), { state: 'refused', reason: 'busy' }, 'one job per card');
    // The UI changes its selection while C waits: the queued job must not follow.
    pc.batches[0].photographer = 'Someone Else'; pc.batches[0].eventPath = `${COLL}/${EB}`; pc.batches[0].eventId = EB;
    await new Promise(r => setTimeout(r, 20));
    assert.equal(commits.length, 2, 'never more than two source transfers at once');
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    await until(() => commits.length === 3);
    assert.equal(commits[2].params.photographer, 'Husain Bhai', 'queued photographer unchanged');
    assert.match(commits[2].params.eventJsonPath, /Waaz-Hall$/, 'queued destination unchanged');
    assert.ok(commits[2].params.fileJobs.every(j => j.src.startsWith('/Volumes/CARD_C/')), 'only Card C files');
    commits[1].resolve(summaryOf(commits[1].params, 'bB'));
    commits[2].resolve(summaryOf(commits[2].params, 'bC'));
    for (const [cm, id] of [[commits[0], 'bA'], [commits[1], 'bB'], [commits[2], 'bC']]) cm.hooks.onMetadata({ batchId: id, event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.deepEqual([(await a).state, (await b).state, (await c).state], ['completed', 'completed', 'completed']);
  });

  await t('SAME event + photographer: waits only while the other card is still COPYING; once that card is released (metadata only) the next card starts at once — unless it carries .xmp sidecars; a different photographer copies in parallel', async () => {
    const { svc, commits } = rig();
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    const b = svc.run(planFor('src-2', 'CARD_B', EA, 'Ali Bhai'));
    await until(() => svc.view('src-2') && svc.view('src-2').stage === 'queued');
    assert.equal(svc.view('src-2').queueReason, 'same-destination', 'two copies into ONE folder never overlap');
    const c = svc.run(planFor('src-3', 'CARD_C', EA, 'Zainab Bai'));
    await until(() => commits.length === 2);
    assert.equal(commits[1].params.photographer, 'Zainab Bai', 'same event, other photographer: copying in parallel');
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_start', total: 2 });
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    await until(() => svc.view('src-1').stage === 'metadata');
    // A's card is released; only its destination metadata remains → B starts while A's metadata is still writing
    await until(() => commits.length === 3);
    assert.equal(commits[2].params.photographer, 'Ali Bhai', 'B starts while A still writes metadata');
    assert.equal(svc.view('src-1').stage, 'metadata', 'A\'s metadata is still running');
    // a card that carries .xmp sidecars still waits for A's metadata (metadata creates sidecars in that folder)
    const xmpPlan = planFor('src-4', 'CARD_D', EA, 'Ali Bhai');
    xmpPlan.batches[0].files.push({ path: '/Volumes/CARD_D/DCIM/IMG_0.XMP', size: 2000 });
    const d = svc.run(xmpPlan);
    await until(() => svc.view('src-4') && svc.view('src-4').stage === 'queued');
    commits[2].resolve(summaryOf(commits[2].params, 'bB'));
    commits[2].hooks.onMetadata({ batchId: 'bB', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    await new Promise(r => setTimeout(r, 1200));   // > the queue poll
    assert.equal(commits.length, 3, 'the sidecar-carrying card still waits while A\'s metadata runs');
    assert.equal(svc.view('src-4').queueReason, 'same-destination');
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    await until(() => commits.length === 4);
    commits[1].resolve(summaryOf(commits[1].params, 'bC'));
    commits[1].hooks.onMetadata({ batchId: 'bC', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    commits[3].resolve(summaryOf(commits[3].params, 'bD'));
    commits[3].hooks.onMetadata({ batchId: 'bD', event: 'batch_complete', done: 3, failed: 0, total: 3 });
    assert.deepEqual([(await a).state, (await b).state, (await c).state, (await d).state], ['completed', 'completed', 'completed', 'completed']);
  });

  await t('a queued card that is removed is cancelled (never imported from whatever is mounted next)', async () => {
    const { svc, commits, io } = rig();
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    const a2 = svc.run(planFor('src-9', 'CARD_Z', EB, 'Zainab Bai'));
    await until(() => commits.length === 2);
    const b = svc.run(planFor('src-2', 'CARD_B', EB, 'Husain Bhai'));
    await until(() => svc.view('src-2') && svc.view('src-2').stage === 'queued');
    svc.forget('src-2');
    assert.deepEqual(await b, { state: 'refused', reason: 'source-detached' });
    assert.deepEqual(io.activeFor('/Volumes/CARD_B'), []);
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    commits[1].resolve(summaryOf(commits[1].params, 'bZ'));
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    commits[1].hooks.onMetadata({ batchId: 'bZ', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    await a; await a2;
    assert.equal(commits.length, 2, 'Card B was never imported');
  });

  await t('per-card controls: pause / resume / cancel reach ONLY that card\'s copy control; a cancel ends as "cancelled", the other card completes', async () => {
    const controls = [];
    const { createCopyControl } = require('../main/fileManager');
    const failed = [];
    const { svc, commits } = rig({
      createControl: () => { const c = createCopyControl(); controls.push(c); return c; },
      updateEventJson: async (p, patch) => { if (patch.status !== 'in-progress') failed.push(patch.status); },
      statusAfterFailure: (_p, since) => { assert.ok(since > 0, 'the failed event passes when it started'); return 'complete'; },
    });
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    const b = svc.run(planFor('src-2', 'CARD_B', EA, 'Zainab Bai'));
    await until(() => commits.length === 2);
    const ctlOf = (i) => commits[i].hooks.control;
    assert.ok(ctlOf(0) && ctlOf(1) && ctlOf(0) !== ctlOf(1), 'each job copies with its own control');
    assert.equal(ctlOf(0).maxConcurrency, 2, 'two cards copying share the destination (capped)');
    const ia = commits[0].params.fileJobs[0].src.includes('CARD_A') ? 0 : 1, ib = 1 - ia;
    await until(() => svc.view('src-1').stage === 'copying');
    assert.deepEqual(svc.pause('src-1'), { ok: true });
    assert.equal(ctlOf(ia).paused, true); assert.equal(ctlOf(ib).paused, false, 'B is not paused');
    assert.equal(svc.view('src-1').paused, true);
    assert.deepEqual(svc.resume('src-1'), { ok: true });
    assert.equal(ctlOf(ia).paused, false);
    assert.deepEqual(svc.cancel('src-2'), { ok: true });
    assert.equal(ctlOf(ib).aborted, true); assert.equal(ctlOf(ia).aborted, false, 'A is not cancelled');
    // the engine reports the stop of B's copy as an aborted transaction
    commits[ib].reject(Object.assign(new Error('Import stopped: cancelled'), { code: 'ABORTED' }));
    const rb = await b;
    assert.equal(rb.state, 'cancelled');
    assert.deepEqual(failed, ['complete'], 'the failed event\'s status comes from the coordinator (never a blind "created")');
    assert.equal(ctlOf(ia).maxConcurrency, null, 'A alone again: the adaptive engine default');
    commits[ia].resolve(summaryOf(commits[ia].params, 'bA'));
    commits[ia].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.equal((await a).state, 'completed');
  });

  await t('a failed or cancelled import into an event that ALREADY had completed imports leaves it complete (never "created")', async () => {
    const updates = [];
    const { svc, commits } = rig({
      readEventJson: async (p) => ({ ...(eventJson[p.split('/').pop()] || {}), status: 'complete' }),
      updateEventJson: async (p, patch) => { updates.push(patch.status); },
      statusAfterFailure: () => 'created',
    });
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    commits[0].reject(Object.assign(new Error('Import stopped: cancelled'), { code: 'ABORTED' }));
    await a;
    assert.deepEqual(updates, ['in-progress', 'complete'], 'restored to the status it had before this import');
  });

  await t('a queued job whose card changed identity is refused before any copy (verifySource)', async () => {
    const { svc, commits } = rig({ verifySource: async (p) => (p.sourceId === 'src-2' ? 'source-changed' : null) });
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    const b = svc.run(planFor('src-2', 'CARD_B', EA, 'Ali Bhai'));   // same folder → queued behind A
    await until(() => svc.view('src-2') && svc.view('src-2').stage === 'queued');
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });   // A finished → B's turn
    assert.deepEqual(await b, { state: 'refused', reason: 'source-changed' });
    assert.equal(commits.length, 1);
    await a;
  });

  await t('other AutoIngest work (a main-window import, sync, transfer) makes a new card wait in the queue instead of failing', async () => {
    let busy = true;
    const { svc, commits } = rig({ canStart: () => !busy });
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => svc.view('src-1') && svc.view('src-1').stage === 'queued');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(commits.length, 0);
    busy = false;
    await until(() => commits.length === 1, 3000);
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.equal((await a).state, 'completed');
  });

  await t('metadata failure on Card A while Card B imports: A needs attention, B is unaffected', async () => {
    const { svc, commits } = rig();
    const a = svc.run(planFor('src-1', 'CARD_A', EA, 'Ali Bhai'));
    await until(() => commits.length === 1);
    commits[0].resolve(summaryOf(commits[0].params, 'bA'));
    await until(() => svc.view('src-1').stage === 'metadata');
    const b = svc.run(planFor('src-2', 'CARD_B', EB, 'Zainab Bai'));
    await until(() => commits.length === 2);
    commits[0].hooks.onMetadata({ batchId: 'bA', event: 'batch_complete', done: 1, failed: 1, total: 2 });
    assert.equal((await a).state, 'completed-with-errors');
    commits[1].resolve(summaryOf(commits[1].params, 'bB'));
    commits[1].hooks.onMetadata({ batchId: 'bB', event: 'batch_complete', done: 2, failed: 0, total: 2 });
    assert.equal((await b).state, 'completed');
  });

  await t('source I/O registry: prefix overlap both ways, unknown kinds rejected, track() releases on error', async () => {
    const io = createSourceIoRegistry();
    const tok = io.begin('import', '/Volumes/CARD/DCIM/100CANON');
    assert.deepEqual(io.activeFor('/Volumes/CARD'), ['import'], 'a folder of the card blocks the card');
    assert.deepEqual(io.activeFor('/Volumes/CARD2'), [], 'a similar name does not');
    assert.deepEqual(io.activeFor('/Volumes/CARD/DCIM/100CANON/IMG_1.CR3'), ['import']);
    io.end(tok);
    assert.deepEqual(io.activeFor('/Volumes/CARD'), []);
    assert.throws(() => io.begin('metadata', '/x'));
    await assert.rejects(io.track('cleanup', '/Volumes/CARD', async () => { assert.deepEqual(io.activeFor('/Volumes/CARD'), ['cleanup']); throw new Error('boom'); }));
    assert.deepEqual(io.activeFor('/Volumes/CARD'), []);
  });

  await t('attachment tracker: another card at the same mount point (same label) is a NEW attachment', async () => {
    const tr = createAttachmentTracker();
    const [a] = tr.update([{ mountpoint: '/Volumes/EOS_DIGITAL', label: 'EOS_DIGITAL', volumeDev: 100 }]);
    const [a2] = tr.update([{ mountpoint: '/Volumes/EOS_DIGITAL', label: 'EOS_DIGITAL', volumeDev: 100 }]);
    const [b] = tr.update([{ mountpoint: '/Volumes/EOS_DIGITAL', label: 'EOS_DIGITAL', volumeDev: 101 }]);
    assert.equal(a.sourceId, a2.sourceId);
    assert.notEqual(b.sourceId, a.sourceId, 'Card B never inherits Card A\'s id (photographer, plan, cleanup review)');
  });

  // ── Eject ──
  const PLIST = (o) => `<?xml version="1.0"?><plist version="1.0"><dict>${Object.entries(o).map(([k, v]) => `<key>${k}</key>${v === true ? '<true/>' : v === false ? '<false/>' : typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${v}</string>`}`).join('')}<key>Arr</key><array><string>x</string></array></dict></plist>`;
  function ejectRig({ info = {}, mounts = '', fail = null, after = null, busy = [] } = {}) {
    const calls = [];
    let mounted = true;
    const io = { activeFor: () => busy };
    const svc = createVolumeEjectService({
      platform: 'darwin',
      execFile: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'diskutil' && args[0] === 'info') return { stdout: PLIST({ DeviceIdentifier: 'disk9s1', ParentWholeDisk: 'disk9', Internal: false, Ejectable: true, RemovableMediaOrExternalDevice: true, MountPoint: '/Volumes/CARD', ...info }), stderr: '' };
        if (cmd === '/sbin/mount') return { stdout: mounts || '/dev/disk9s1 on /Volumes/CARD (exfat, local)\n/dev/disk1s1 on / (apfs)\n', stderr: '' };
        if (fail) { const e = new Error('exit 1'); e.stderr = fail; throw e; }
        mounted = false;
        return { stdout: 'Disk disk9 ejected', stderr: '' };
      },
      statMount: async () => (mounted ? { dev: 77 } : after),
      sourceIo: io,
      protectedRoots: () => ['/Volumes/NAS/Archive', '/Users/x/Staging'],
    });
    return { svc, calls };
  }

  await t('eject: the whole card is ejected with diskutil (array args, never force) and success is confirmed by the system', async () => {
    const { svc, calls } = ejectRig();
    const r = await svc.eject({ mountpoint: '/Volumes/CARD', volumeDev: 77 });
    assert.deepEqual([r.ok, r.state, r.message], [true, 'ejected', 'Safe to Remove']);
    const ej = calls.find(c => c[0] === 'diskutil' && c[1] !== 'info');
    assert.deepEqual(ej, ['diskutil', 'eject', 'disk9']);
    assert.ok(!calls.flat().some(a => /force/i.test(a)), 'never forced');
  });

  await t('eject refuses while an import reads the card, an import is queued for it, or cleanup runs — nothing is ejected', async () => {
    for (const [kind, text] of [['import', 'Import Still Reading Card'], ['queued', 'queued'], ['cleanup', 'Cleanup in Progress']]) {
      const { svc, calls } = ejectRig({ busy: [kind] });
      const r = await svc.eject({ mountpoint: '/Volumes/CARD', volumeDev: 77 });
      assert.equal(r.ok, false);
      assert.match(r.message, new RegExp(text));
      assert.equal(calls.length, 0, 'no system call at all');
    }
  });

  await t('eject refuses a different card at the same mount point, and a volume holding the archive or staging', async () => {
    let { svc, calls } = ejectRig();
    let r = await svc.eject({ mountpoint: '/Volumes/CARD', volumeDev: 12 });
    assert.equal(r.code, 'identity-changed'); assert.equal(calls.length, 0);
    ({ svc, calls } = ejectRig());
    r = await svc.eject({ mountpoint: '/Volumes/NAS', volumeDev: 77 });
    assert.equal(r.code, 'protected'); assert.equal(calls.length, 0);
  });

  await t('eject: a busy volume is reported with the real reason (process name only) and the card stays mounted', async () => {
    const { svc } = ejectRig({ fail: 'Unmount of disk9 failed: at least one volume could not be unmounted\nUnmount was dissented by PID 22402 (/Applications/Some App.app/Contents/MacOS/Viewer)\n' });
    const r = await svc.eject({ mountpoint: '/Volumes/CARD', volumeDev: 77 });
    assert.deepEqual([r.ok, r.state, r.code], [false, 'failed', 'volume-busy']);
    assert.equal(r.message, 'Ejection Failed — Volume Busy (in use by Viewer)');
    assert.ok(!r.message.includes('/'), 'no path in the message');
  });

  await t('eject: another mounted volume on the same device → only the selected volume is unmounted; internal disks are refused', async () => {
    let { svc, calls } = ejectRig({ mounts: '/dev/disk9s1 on /Volumes/CARD (exfat)\n/dev/disk9s2 on /Volumes/OTHER (hfs)\n' });
    let r = await svc.eject({ mountpoint: '/Volumes/CARD', volumeDev: 77 });
    assert.equal(r.state, 'unmounted');
    assert.deepEqual(calls.find(c => c[0] === 'diskutil' && c[1] !== 'info'), ['diskutil', 'unmount', '/Volumes/CARD']);
    ({ svc, calls } = ejectRig({ info: { Internal: true, Ejectable: false } }));
    r = await svc.eject({ mountpoint: '/Volumes/CARD', volumeDev: 77 });
    assert.equal(r.code, 'internal');
    assert.equal(calls.filter(c => c[1] === 'eject' || c[1] === 'unmount').length, 0);
  });

  await t('eject: a success exit with the volume still mounted is NOT reported as success; Windows is unsupported', async () => {
    const { svc } = ejectRig({ after: { dev: 77 } });
    // simulate diskutil exiting 0 but the same volume still mounted
    const svc2 = createVolumeEjectService({ platform: 'darwin', execFile: async (cmd, args) => (args[0] === 'info'
      ? { stdout: PLIST({ DeviceIdentifier: 'disk9s1', ParentWholeDisk: 'disk9', Internal: false, Ejectable: true, MountPoint: '/Volumes/CARD' }) }
      : { stdout: cmd === '/sbin/mount' ? '/dev/disk9s1 on /Volumes/CARD (exfat)\n' : '' }),
      statMount: async () => ({ dev: 77 }), sourceIo: { activeFor: () => [] }, protectedRoots: () => [] });
    const r = await svc2.eject({ mountpoint: '/Volumes/CARD', volumeDev: 77 });
    assert.deepEqual([r.ok, r.code], [false, 'still-mounted']);
    void svc;
    const win = createVolumeEjectService({ platform: 'win32', execFile: async () => { throw new Error('never'); }, statMount: async () => ({ dev: 1 }), sourceIo: { activeFor: () => [] }, protectedRoots: () => [] });
    assert.equal(win.supported(), false);
    assert.equal((await win.eject({ mountpoint: 'E:\\', volumeDev: 1 })).code, 'unsupported');
  });

  await t('plist/mount/dissenter parsing helpers', async () => {
    assert.deepEqual(parsePlistDict(PLIST({ A: 'x &amp; y', B: 3, C: true, D: false })), { A: 'x & y', B: 3, C: true, D: false, Arr: null });
    assert.deepEqual(mountsOnDisk('/dev/disk4s1 on /Volumes/A (x)\n/dev/disk41s1 on /Volumes/B (x)\n/dev/disk4 on /Volumes/C (x)\n', 'disk4'), ['/Volumes/A', '/Volumes/C']);
    assert.equal(dissenterName('dissented by PID 1 (/usr/bin/mdworker_shared)'), 'mdworker_shared');
    assert.equal(dissenterName('nothing'), null);
  });

  // ── Cleanup (RC.14 hotfix): destination metadata never keeps a file on the card by itself ──
  await t('cleanup eligibility: queued metadata does not exclude; a write in flight on that copy is waited out; a copy that changes while it is hashed is never trusted', async () => {
    const files = [{ path: '/C/DCIM/A.CR3', size: 10 }, { path: '/C/DCIM/B.CR3', size: 10 }, { path: '/C/DCIM/C.JPG', size: 10 }, { path: '/C/DCIM/D.JPG', size: 10 }];
    const ev = new Map(files.map(f => [f.path, { size: 10, src_id: { mtimeMs: 1 }, src_fp: 'fp', dest: f.path.replace('/C/', '/Arc/') }]));
    const st = (dev, ino, mtimeMs = 1) => ({ isFile: () => true, size: 10, mtimeMs, dev, ino });
    let aWriting = 3;                                   // A: a metadata write in flight for 3 polls, then done
    let dStats = 0;                                     // D: its archive copy is replaced on every look (never stable)
    const io = {
      realpath: async (p) => p,
      stat: async (p) => (p === '/Arc/DCIM/D.JPG' ? st(2, 900 + (dStats++), dStats) : p.startsWith('/Arc') ? st(2, p.length) : st(1, p.length + 100)),
      sha256: async () => 'same', imageHash: async () => 'same', fingerprint: async () => 'fp',
      canonicalOf: async (e) => ({ path: e.dest }),
      writing: (dest) => (dest.endsWith('A.CR3') ? aWriting-- > 0 : false),
      sleep: async () => {},
    };
    const r = await assess({ sourceRoot: '/C', files, evidence: ev, io });
    assert.deepEqual(r.files.map(f => [f.name, f.eligible, f.reason]), [
      ['A.CR3', true, null],
      ['B.CR3', true, null],
      ['C.JPG', true, null],
      ['D.JPG', false, 'Its archive copy kept changing while it was verified — try again in a moment']]);
    // a write that never ends within the wait is excluded with that exact reason (never hashed mid-write)
    const r2 = await assess({ sourceRoot: '/C', files: files.slice(0, 1), evidence: ev, io: { ...io, writing: () => true, writeWaitMs: 50, sleep: (ms) => new Promise(res => setTimeout(res, Math.min(ms, 10))) } }).catch(e => e);
    assert.ok(r2.files ? r2.files[0].reason === 'Its archive copy is being written right now — try again in a moment' : false, String(r2 && r2.message));
  });

  console.log(`companionStabilization: ${passed} passed`);
})();

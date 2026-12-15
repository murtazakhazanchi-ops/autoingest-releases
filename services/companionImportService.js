/**
 * companionImportService.js — Event Dump imports run by the menu-bar companion WITHOUT the main
 * application window (AI-FEAT-064 EQI-2.1). Main process only.
 *
 * Before EQI-2.1 the companion handed every Dump import to the main window's renderer
 * (workspaceHandoff → renderer/eventDumpImport.js), because that renderer held the orchestration:
 * event data (EventCreator), the per-event runner, the Local First mirror step, the busy-archive
 * dialog and — after metadata — the Local First sync job. So an import needed (and showed) the
 * main window.
 *
 * Now the same orchestration runs here, over the SAME engine pieces — nothing is re-implemented:
 *   ImportRouter.buildDumpFileJobs (Dump routing)  →  ImportSessionRunner (per-event isolation,
 *   source-wide stop)  →  per event: localMirror.ensureLocalMirror + remap (Local First, as
 *   _sessPrepareEvent)  →  main.js _commitImportTransaction (copy + verify, locks, atomic
 *   event.json, import index, Dump re-import guard, metadata batch)  →  the Local First sync job
 *   (as the renderer's _writeLocalFirstManifest) once that event's metadata batch has finished.
 * The main window's own Import Workspace is untouched and keeps its own path.
 *
 * Operator decisions (a busy archive folder) are asked in the companion popup and wait for the
 * operator; nothing is cleared or bypassed automatically. Progress is byte-level (transferStats.js).
 * An import is "complete" only after every event's transaction AND metadata batch have finished.
 */

'use strict';

const path = require('path');
const ImportRouter = require('../renderer/importRouter.js');
const ImportSessionRunner = require('../renderer/importSessionRunner.js');
const { componentsFromEventJson } = require('./eventComponents');
const { createTransferTracker, SAMPLE_MS } = require('./transferStats');

const PUSH_MS = 250;
const META_SILENCE_MS = 10 * 60 * 1000;
const QUEUE_POLL_MS = 500;
/** A finished import stays in the background list this long (so its outcome is visible after the card is gone). */
const BACKGROUND_KEEP_MS = 10 * 60 * 1000;
const NO_SOURCE_IO = { begin: () => 0, end: () => {} };
/** Card imports that may COPY at the same time (each card's own reader; the destination is shared). */
const SELF_LOCK_RECHECKS = 20;        // × SELF_LOCK_RECHECK_MS: this computer's own just-finished import releasing its lock
const SELF_LOCK_RECHECK_MS = 250;
const MAX_ACTIVE = 2;
/** Parallel file copies per job while another card is copying too (alone: the engine's adaptive 2–4). */
const SHARED_COPY_CONCURRENCY = 2;
/** Operator-activity kind of a menu-bar import's source phase (other menu-bar jobs do not wait for it). */
const TRACK_KIND = 'companion-import';
/** A stand-in control for tests that inject no engine factory. */
function _localControl() {
  let paused = false, aborted = false, reason = null, waiters = [];
  const wake = () => { const w = waiters; waiters = []; w.forEach(f => f()); };
  return {
    get paused() { return paused; }, get aborted() { return aborted; }, get reason() { return reason; }, maxConcurrency: null,
    setPaused(v) { const was = paused; paused = !!v; if (was && !paused) wake(); },
    waitIfPaused() { return paused ? new Promise(r => waiters.push(r)) : Promise.resolve(); },
    abort(why = 'user') { if (!aborted) reason = why; aborted = true; paused = false; wake(); },
    reset() { paused = false; aborted = false; reason = null; wake(); },
  };
}
const SAFE_NAME = (n) => typeof n === 'string' && n.length > 0 && !/[\\/]/.test(n) && n !== '.' && n !== '..';

/**
 * @param {object} deps
 * @param {(params: object, hooks: object) => Promise<object>} deps.commit   _commitImportTransaction, tracked as an import
 * @param {(eventPath: string) => Promise<object|null>} deps.readEventJson
 * @param {(params: object) => Promise<object>} deps.ensureLocalMirror
 * @param {(eventPath: string, patch: object) => Promise<any>} deps.updateEventJson
 * @param {(args: object) => Promise<object>} deps.checkLocks
 * @param {(args: object) => Promise<object>} deps.clearSelfStaleLock
 * @param {() => Promise<object>} deps.archiveStatus
 * @param {(args: object) => Promise<object>} deps.appendSyncJob
 * @param {() => object|null} deps.activeUser
 * @param {(p: string) => Promise<boolean>} deps.dirExists
 * @param {(p: string) => Promise<number|null>} deps.statSize
 * @param {(kind: string, fn: Function) => Function} [deps.track]   operatorActivity.wrap
 * @param {() => void} deps.onChange
 * @param {(msg: string) => void} [deps.log]
 * @param {{ begin: Function, end: Function }} [deps.sourceIo]  sourceIoRegistry (which operations still need a card)
 * @param {() => boolean} [deps.canStart]   no other AutoIngest import/sync/transfer/checksum in flight
 * @param {(plan: object) => Promise<string|null>|string|null} [deps.verifySource]  null when the card is still the
 *        planned one; otherwise the refusal reason ('source-detached' / 'source-changed')
 * @param {() => object} [deps.createControl]  fileManager.createCopyControl — this job's own pause/resume/abort
 * @param {(eventPath: string, sinceMs: number) => string} [deps.statusAfterFailure]  eventTxCoordinator rule: the
 *        status a failed event may set without overriding another job importing into the same event
 */
function createCompanionImportService(deps0) {
  const deps = { sourceIo: NO_SOURCE_IO, ...deps0 };
  const log = deps.log || (() => {});
  const track = deps.track || ((kind, fn) => fn);
  const canStart = deps.canStart || (() => true);
  const createControl = deps.createControl || _localControl;
  /** queued source transfers, in order: { op, queuedToken, start, cancel } */
  const _queue = [];
  const _holding = new Set();   // started, not yet finished (copy, verify, transaction AND metadata); see _conflictsWithActive
  /** every op until it has finished and aged out (background metadata list) */
  const _all = new Set();
  let _seq = 0;
  let _pumpTimer = null;
  let _tracking = 0;
  /** sourceId → operation (kept after it ends, so a reopened popup still shows the outcome) */
  const _ops = new Map();
  /** ops whose SOURCE phase is running (at most MAX_ACTIVE), in start order */
  const _active = new Set();
  /** Local First mirror setup per event, one at a time (two jobs may target one event) */
  const _eventLocks = new Map();
  let _pushTimer = null;
  const _recoveryEarly = new Set(); // metadata batchIds whose recovery record failed before the op knew the batch
  const _lfPending = new Map();     // metadata batchId → pending Local First manifest
  const _metaEarly = new Map();     // batchId → terminal outcome that arrived before the commit returned

  function _push() {
    if (_pushTimer) return;
    _pushTimer = setTimeout(() => { _pushTimer = null; try { deps.onChange(); } catch { /* observer */ } }, PUSH_MS);
  }

  /** Path-free view of one card's latest companion import. */
  function view(sourceId) {
    const op = _ops.get(sourceId);
    if (!op) return null;
    const copying = op.stage === 'copying';
    const stats = op.tracker.view(copying);
    return {
      id: op.id, sourceId: op.sourceId, kind: op.kind, state: op.state, stage: op.stage, reason: op.reason, detail: op.detail,
      mode: op.mode, decision: op.decision ? { ...op.decision, folders: [...op.decision.folders] } : null,
      startedAt: op.startedAt, finishedAt: op.finishedAt, current: op.current,
      sourceReleased: op.sourceReleased, queuePosition: op.stage === 'queued' ? _queue.findIndex(q => q.op === op) + 1 : 0,
      queueReason: op.stage === 'queued' ? op.queueReason || null : null,
      paused: !!(op.control && op.control.paused && !op.sourceReleased), cancelling: !!op.cancelRequested,
      canPause: !op.sourceReleased && op.stage === 'copying' && !op.cancelRequested,
      canCancel: !op.sourceReleased && !op.finishedAt && !op.cancelRequested && op.stage !== 'finalizing',
      sourceLabel: op.sourceLabel,
      totals: { totalBytes: stats.totalBytes, transferredBytes: stats.transferredBytes, processedBytes: stats.processedBytes,
        copiedBytes: stats.copiedBytes, skippedBytes: stats.skippedBytes, failedBytes: stats.failedBytes, files: stats.files },
      speedBps: stats.speedBps, etaSec: stats.etaSec, calculating: stats.calculating, stalled: stats.stalled,
      // The established Event Dump result shape (EQI-1 views and tests), from the same verified totals.
      result: { requested: stats.files.total, copied: stats.files.copied, skipped: stats.files.skipped, errors: stats.files.failed, importMode: op.mode },
      metadata: op.kind === 'single' && op.events[0] ? (op.events[0].metadata ? { ...op.events[0].metadata } : null) : null,
      events: op.events.map((e, i) => ({
        eventId: e.eventId, photographer: e.photographer, status: e.status, error: e.error,
        bytes: stats.events[i], metadata: e.metadata ? { ...e.metadata } : null, sync: e.sync,
      })),
    };
  }

  /** True while a SOURCE transfer runs or one is queued (metadata writing in the background does not count). */
  const isRunning = () => _active.size > 0 || _queue.length > 0;
  const runningSourceIds = () => [..._active].map(op => op.sourceId);
  const runningSourceId = () => runningSourceIds()[0] || null;
  /** A new job would wait (both copy slots taken, a job already queued, or other AutoIngest work). */
  const wouldQueue = () => _queue.length > 0 || _active.size >= MAX_ACTIVE || !canStart();
  /** True while THIS card has an import copying from it or queued for it. */
  const hasSourceWork = (sourceId) => [..._active].some(op => op.sourceId === sourceId) || _queue.some(q => q.op.sourceId === sourceId);
  /** True while this service holds an operator-activity (a source phase of its own). */
  const isTracking = () => _tracking > 0;

  /** Every running job's copy shares the destination: two at once each copy fewer files in parallel. */
  function _rebalance() {
    const cap = _active.size > 1 ? SHARED_COPY_CONCURRENCY : null;
    for (const op of _active) if (op.control) op.control.maxConcurrency = cap;
  }

  /** (event, photographer) destinations of a job: two jobs writing the SAME photographer folder never overlap. */
  const _scopes = (op) => new Set((op.scopes || []));
  function _conflictsWithActive(op) {
    const mine = _scopes(op);
    for (const a of _active) {
      if (a.sourceId === op.sourceId) return 'same-card';
      for (const k of _scopes(a)) if (mine.has(k)) return 'same-destination';
    }
    // An import that has released its card (copy, verification and commit done) has only background metadata left.
    // RC.14 hotfix: that never holds back the next card — a direct-NAS import's archive lock, held through its
    // metadata, is joined by the next import from this computer (main.js _joinImportLease). Only a job that
    // carries .xmp sidecars still waits: metadata creates sidecars in that folder meanwhile.
    for (const a of _holding) {
      if (a === op || _active.has(a)) continue;
      if (a.sourceReleased && !op.carriesSidecars) continue;
      for (const k of _scopes(a)) if (mine.has(k)) return 'same-destination';
    }
    return null;
  }
  /** Why this op cannot start now (null = it may start). */
  function _blockReason(op) {
    if (_active.size >= MAX_ACTIVE) return 'two-copying';
    const c = _conflictsWithActive(op);
    if (c) return c;
    if (!canStart()) return 'other-work';
    return null;
  }

  /** Pause / resume this card's copy only (between files — a file being copied finishes first). */
  function pause(sourceId) {
    const op = [..._active].find(o => o.sourceId === sourceId);
    if (!op || !op.control || op.stage !== 'copying' || op.cancelRequested) return { ok: false, reason: 'not-copying' };
    op.control.setPaused(true); op.pausedAt = Date.now();
    log('[companion-import] paused by the operator');
    _push();
    return { ok: true };
  }
  function resume(sourceId) {
    const op = [..._active].find(o => o.sourceId === sourceId);
    if (!op || !op.control || !op.control.paused) return { ok: false, reason: 'not-paused' };
    op.control.setPaused(false); op.pausedAt = null;
    log('[companion-import] resumed by the operator');
    _push();
    return { ok: true };
  }
  /**
   * Cancels this card's import only. Queued: removed before any copy. Copying: this job's copy stops after
   * the files in flight (each is verified or discarded — never a half file under its name); the event's
   * transaction is rolled back as for any stopped import (event.json is never committed for it). Other
   * cards' imports are not touched.
   */
  function cancel(sourceId) {
    if (_queue.some(q => q.op.sourceId === sourceId)) return cancelQueued(sourceId, 'cancelled');
    const op = [..._active].find(o => o.sourceId === sourceId);
    if (!op) return { ok: false, reason: 'not-running' };
    if (op.stage === 'finalizing') return { ok: false, reason: 'finalizing' };
    op.cancelRequested = true;
    if (op._resolveDecision) { const r = op._resolveDecision; op._resolveDecision = null; r('cancel'); }
    if (op.control) op.control.abort('user');
    log('[companion-import] cancel requested by the operator');
    _push();
    return { ok: true };
  }

  /** The operator's answer to a pending decision (popup). */
  function decide(sourceId, choice) {
    const op = _ops.get(sourceId);
    if (!op || !op.decision || typeof op._resolveDecision !== 'function') return { ok: false, reason: 'no-decision' };
    const allowed = op.decision.sameDevice ? ['recheck', 'clear', 'cancel'] : ['recheck', 'cancel'];
    if (!allowed.includes(choice)) return { ok: false, reason: 'invalid' };
    const r = op._resolveDecision; op._resolveDecision = null;
    r(choice);
    return { ok: true };
  }

  function _waitDecision(op, decision) {
    op.decision = decision;
    op.stage = 'waiting-decision';
    _push();
    return new Promise((resolve) => { op._resolveDecision = (c) => { op.decision = null; resolve(c); }; });
  }

  /** Deep copy, deep-frozen: a queued job can never be changed by later UI selections. */
  function _snapshotPlan(plan) {
    const copy = JSON.parse(JSON.stringify(plan));
    const freeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
    return freeze(copy);
  }

  /** Starts every queued job that may start now, in order (a blocked job does not hold back a later one). */
  function _pump() {
    if (_pumpTimer) return;
    let waiting = false;
    for (let i = 0; i < _queue.length;) {
      const q = _queue[i];
      const why = _blockReason(q.op);
      if (why) { if (q.op.queueReason !== why) { q.op.queueReason = why; _push(); } waiting = true; i++; continue; }
      _queue.splice(i, 1);
      deps.sourceIo.end(q.queuedToken);
      _active.add(q.op);
      _holding.add(q.op);          // claimed synchronously: nothing else can take this slot in between
      _rebalance();
      q.start();
    }
    if (waiting && _queue.length) _pumpTimer = setTimeout(() => { _pumpTimer = null; _pump(); }, QUEUE_POLL_MS);
  }

  /** Cancels a queued (not yet started) import for this card. */
  function cancelQueued(sourceId, reason = 'cancelled') {
    const i = _queue.findIndex(q => q.op.sourceId === sourceId);
    if (i < 0) return { ok: false, reason: 'not-queued' };
    const [q] = _queue.splice(i, 1);
    deps.sourceIo.end(q.queuedToken);
    q.cancel(reason);
    _push();
    return { ok: true };
  }

  /**
   * Imports a plan: one batch per (event, photographer). The plan is snapshotted (immutable) when it is
   * accepted. When another card's SOURCE transfer runs, it waits in the queue. The card is released as
   * soon as its source-dependent phase (copy, verify, durable transaction, cleanup evidence) has ended;
   * metadata then continues in the background. Resolves once the import is FINISHED (every transaction
   * and metadata batch), with the terminal state.
   * @param {{ sourceId: string, kind: 'single'|'multi', source: {label:string,path:string,volumeDev?:number},
   *           localFirstEvent: boolean, collectionName: string,
   *           batches: Array<{ eventId: string, eventPath: string, photographer: string, files: Array<{path:string,size:number}> }> }} plan
   */
  async function run(planIn) {
    if (!planIn || hasSourceWork(planIn.sourceId)) return { state: 'refused', reason: 'busy' };
    const plan = _snapshotPlan(planIn);
    const op = {
      id: `ci-${Date.now().toString(36)}-${(++_seq).toString(36)}`, kind: plan.kind, sourceId: plan.sourceId, state: 'pending', stage: 'preparing',
      reason: null, detail: null, mode: null, decision: null, startedAt: Date.now(), finishedAt: null, current: -1,
      sourceLabel: (plan.source && plan.source.label) || 'Memory card', sourceReleased: false, sourceReleasedAt: null,
      tracker: createTransferTracker({ statSize: deps.statSize }),
      control: createControl(), cancelRequested: false, queueReason: null,
      // folded like the filesystem: "Ali" and "ali" are one photographer folder on macOS
      scopes: plan.batches.map(b => `${path.resolve(b.eventPath)}\u0000${b.photographer}`.normalize('NFC').toLowerCase()),
      carriesSidecars: plan.batches.some(b => (b.files || []).some(f => /\.xmp$/i.test(String((f && (f.path || f.name)) || f || '')))),
      events: plan.batches.map(b => ({ eventId: b.eventId, photographer: b.photographer, status: 'waiting', error: null, metadata: null, batchId: null, sync: null })),
    };
    const sizeBySrc = new Map();
    for (const b of plan.batches) {
      op.tracker.addEvent({ totalBytes: b.files.reduce((n, f) => n + (Number(f.size) || 0), 0), totalFiles: b.files.length });
      for (const f of b.files) sizeBySrc.set(f.path, Number(f.size) || 0);
    }
    _ops.set(plan.sourceId, op);
    _all.add(op);
    let sampler = null;
    let sourceToken = 0;
    const releaseSource = () => {
      if (_active.delete(op)) _rebalance();
      if (op.control && op.control.paused) op.control.setPaused(false);
      if (sourceToken) { deps.sourceIo.end(sourceToken); sourceToken = 0; }
      if (!op.sourceReleased) { op.sourceReleased = true; op.sourceReleasedAt = Date.now(); }
      setImmediate(_pump);
    };
    const finish = (state, reason = null, detail = null) => {
      op.state = state; op.reason = reason; op.detail = detail; op.finishedAt = Date.now();
      _holding.delete(op);
      if (state === 'refused' || state === 'failed') op.stage = state;
      if (sampler) { clearInterval(sampler); sampler = null; }
      releaseSource();
      _push();
      return { state, reason };
    };

    // ── wait for this card's turn (another card's source transfer, or other AutoIngest work) ──
    const blocked = _queue.length ? 'queue' : _blockReason(op);
    if (blocked) {
      op.stage = 'queued';
      op.queueReason = blocked === 'queue' ? 'two-copying' : blocked;
      _push();
      const turn = await new Promise((resolve) => {
        _queue.push({ op, queuedToken: deps.sourceIo.begin('queued', plan.source && plan.source.path), start: () => resolve('go'), cancel: (why) => resolve(why) });
        _pump();
      });
      if (turn !== 'go') return finish('refused', turn);
      op.stage = 'preparing';
      op.queueReason = null;
    } else {
      _active.add(op);
      _holding.add(op);
      _rebalance();
    }
    if (op.cancelRequested) return finish('refused', 'cancelled');
    // The card must still be the card this job was planned for (attached, same volume identity).
    if (deps.verifySource) {
      const why = await Promise.resolve(deps.verifySource(plan)).catch(() => 'source-detached');
      if (why) return finish('refused', why);
    }
    sourceToken = deps.sourceIo.begin('import', plan.source && plan.source.path);
    _push();
    let phase;
    try {
      _tracking++;
      phase = await track(TRACK_KIND, () => _sourcePhase(plan, op, sizeBySrc, finish, (s) => { sampler = s; }))();
    } catch (err) {
      log(`[companion-import] failed: ${(err && (err.code || err.name)) || 'error'}`);   // never the message: it can carry paths
      return finish('failed', 'error', ImportSessionRunner.cleanMessage(err).slice(0, 200));
    } finally {
      _tracking--;
    }
    if (phase.terminal) return phase.terminal;
    // ── Phase A is over: no source reads remain for this import. Release the card; metadata continues. ──
    if (sampler) { clearInterval(sampler); sampler = null; }
    op.current = -1;
    op.stage = 'metadata';
    releaseSource();
    log('[companion-import] source transfer finished — card released; metadata continues in the background');
    _push();
    try {
      return await _metadataPhase(op, phase.result, phase.items, finish);
    } catch (err) {
      log(`[companion-import] metadata phase failed: ${(err && (err.code || err.name)) || 'error'}`);
      return finish('completed-with-errors', 'metadata-unconfirmed');
    }
  }

  /** Phase B: destination metadata only (never the source). */
  async function _metadataPhase(op, result, items, finish) {
    await _waitMetadata(op);
    const statuses = result.events.map(e => e.status);
    op.events.forEach((ev, i) => { ev.status = (result.events.find(x => x.eventKey === items[i].eventKey) || { status: 'not-started' }).status; });
    // Never "completed" unless metadata is confirmed: a failed or unconfirmed batch is an issue to review.
    const metaFailed = op.events.some(ev => ev.metadata && (ev.metadata.state === 'some-failed' || ev.metadata.state === 'unconfirmed'));
    const state = result.status === 'aborted' ? (statuses.some(s => s === 'completed' || s === 'completed-with-errors') ? 'partial' : 'failed')
      : statuses.every(s => s === 'completed') ? (metaFailed ? 'completed-with-errors' : 'completed')
      : statuses.every(s => s === 'completed' || s === 'completed-with-errors') ? 'completed-with-errors'
      : statuses.some(s => s === 'completed' || s === 'completed-with-errors') ? 'partial' : 'failed';
    op.stage = 'done';
    // The operator's own cancel is reported as such (never as a failure of the card or the archive).
    const final = op.cancelRequested && state === 'failed' ? 'cancelled' : state;
    log(`[companion-import] ${final}: ${statuses.join(',')}`);
    return finish(final, op.cancelRequested ? 'cancelled' : (result.fatal || null));
  }

  /** Phase A: everything that needs the source card — pre-flight, copy, verify, durable transaction. */
  async function _sourcePhase(plan, op, sizeBySrc, finishIn, setSampler) {
    const finish = (...a) => ({ terminal: finishIn(...a) });
    // ── pre-flight (same rules as the workspace's Event Dump import) ──
    for (const b of plan.batches) {
      if (!SAFE_NAME(b.eventId) || path.basename(b.eventPath) !== b.eventId) return finish('refused', 'invalid');
      if (typeof b.photographer !== 'string' || !b.photographer.trim() || b.photographer !== b.photographer.trim()) return finish('refused', 'no-photographer');
      if (!b.files.length) return finish('refused', 'nothing-selected');
    }
    let archSt = {};
    try { archSt = (await deps.archiveStatus()) || {}; } catch { archSt = {}; }
    const importMode = plan.localFirstEvent ? 'local-first' : (archSt.defaultImportMode || 'direct-nas');
    op.mode = importMode;
    if (importMode === 'local-first' && !archSt.localStagingRoot) return finish('refused', 'staging-not-configured');
    if (importMode === 'direct-nas' && (archSt.status === 'nas-disconnected' || archSt.status === 'invalid-nas')) return finish('refused', 'archive-offline');

    // every destination read from its OWN event.json, right now
    const items = [];
    for (const b of plan.batches) {
      let json = null;
      try { json = await deps.readEventJson(b.eventPath); } catch { json = null; }
      const comps = componentsFromEventJson(json);
      if (!comps) return finish('refused', 'event-unreadable', b.eventId);
      const collectionPath = path.dirname(b.eventPath);
      const routing = { coll: { name: plan.collectionName || path.basename(collectionPath) }, event: { name: b.eventId, components: comps }, collectionPath, eventPath: b.eventPath };
      const files = b.files.map(f => f.path);
      const { fileJobs } = ImportRouter.buildDumpFileJobs({ eventData: routing, photographer: b.photographer, files });
      if (fileJobs.length !== files.length) return finish('refused', 'routing-failed');
      const isMulti = comps.length > 1;
      items.push({
        eventKey: `${b.eventPath}\u0000${b.photographer}`, ordinal: items.length + 1, name: b.eventId,
        eventPath: b.eventPath, collectionPath, routingEventData: routing, fileJobs, photographer: b.photographer,
        // Dump media belongs to no component yet (as the workspace's Event Dump import).
        group: { id: isMulti ? -1 : 0, subEventId: null, metadataTags: isMulti ? [] : null, files: [...files], fileTagRefinements: null },
      });
    }

    // busy archive folder: the operator decides in the companion (never cleared automatically)
    if (importMode === 'direct-nas' && archSt.nasRoot) {
      let selfRechecks = 0;
      for (;;) {
        const lc = await deps.checkLocks({ fileJobs: items.flatMap(i => i.fileJobs) });
        const blocked = (lc && lc.blocked) || [];
        if (!blocked.length) break;
        const sameDevice = !!lc.currentDeviceName && blocked.every(x => x.lockedBy === lc.currentDeviceName);
        // Parallel imports: a job queued behind another card writing the SAME folder starts the moment that card
        // is released — its archive lock is being released at that moment. Re-check briefly before asking the
        // operator; a lock that stays (e.g. left by a crash) is still never cleared automatically.
        if (sameDevice && selfRechecks < SELF_LOCK_RECHECKS) { selfRechecks++; await new Promise(r => setTimeout(r, SELF_LOCK_RECHECK_MS)); continue; }
        const choice = await _waitDecision(op, {
          kind: 'archive-busy', sameDevice, device: sameDevice ? lc.currentDeviceName : (blocked[0].lockedBy || null),
          folders: [...new Set(blocked.map(x => x.photographerFolderName).filter(Boolean))].slice(0, 12),
        });
        if (choice === 'cancel') return finish('refused', 'archive-busy');
        if (choice === 'clear' && sameDevice) {
          const failures = [];
          for (const x of blocked) {
            if (!x.lockPath) continue;
            try { const r = await deps.clearSelfStaleLock({ lockPath: x.lockPath, force: true }); if (!r || !r.ok) failures.push(r && r.reason); }
            catch { failures.push('unexpected-error'); }
          }
          if (failures.length) { op.detail = failures[0] === 'may-still-active' ? 'lock-still-active' : 'lock-not-cleared'; }
        }
        op.stage = 'preparing';
      }
    }

    // ── run: the existing per-event runner over the existing transaction ──
    const sourceMeta = { type: 'memory-card', label: (plan.source && plan.source.label) || 'Memory card', path: (plan.source && plan.source.path) || '' };
    const user = deps.activeUser ? deps.activeUser() : null;
    const importedBy = user && user.id ? { id: user.id, name: user.name } : null;
    const stagingNorm = (archSt.localStagingRoot || '').replace(/\\/g, '/').replace(/\/$/, '');
    setSampler(setInterval(() => { op.tracker.sample().then(_push, () => {}); }, SAMPLE_MS));
    const indexOf = (it) => items.indexOf(it);
    const result = await ImportSessionRunner.run({ events: items, hasBlocking: false }, {
      shouldStop: async () => (op.cancelRequested ? 'cancelled'
        : sourceMeta.path && !(await deps.dirExists(sourceMeta.path)) ? 'source-disconnected' : null),
      isSourceAlive: async () => (sourceMeta.path ? !!(await deps.dirExists(sourceMeta.path)) : true),
      prepareEvent: (it) => _withEventLock(it.eventPath, () => _prepareEvent(it, importMode, archSt)),
      markInProgress: async (it, prepared) => {
        it._startedAt = Date.now();
        // the status to restore if this import fails: what the event was before it (an event with earlier
        // imports stays complete) — never a transient 'in-progress' left by another job
        const before = await Promise.resolve(deps.readEventJson(prepared.txEventPath)).catch(() => null);
        it._prevStatus = before && before.status && before.status !== 'in-progress' ? before.status : 'created';
        await deps.updateEventJson(prepared.txEventPath, { status: 'in-progress' });
      },
      // Never 'created' over another job that is importing into (or just completed) the same event.
      onEventFailed: async (it, prepared) => {
        if (!prepared) return;
        if (deps.writeStatusAfterFailure) { await deps.writeStatusAfterFailure(prepared.txEventPath, it._startedAt || 0, it._prevStatus || 'created'); return; }
        const s = deps.statusAfterFailure ? deps.statusAfterFailure(prepared.txEventPath, it._startedAt || 0) : 'created';
        const status = s === 'created' ? (it._prevStatus || 'created') : s;
        await deps.updateEventJson(prepared.txEventPath, { status });
      },
      onEventStart: (it) => {
        const i = indexOf(it);
        op.current = i; op.stage = 'copying';
        op.events[i].status = 'copying';
        op.tracker.setCurrent(i);
        _push();
      },
      onEventEnd: (e) => {
        const i = items.findIndex(it => it.eventKey === e.eventKey);
        const ev = op.events[i];
        if (!ev) return;
        if (e.summary) op.tracker.reconcile(i, e.summary, sizeBySrc); else op.tracker.abandon(i);
        // completed / completed-with-errors / failed / not-started; metadata is shown beside it.
        ev.status = e.status;
        ev.error = e.error ? String(e.error).slice(0, 200) : (e.status === 'not-started' ? (e.reason || 'not-started') : null);
        _push();
      },
      commit: async (it, prepared, ctx) => {
        const i = indexOf(it);
        const ed = it.routingEventData;
        const archiveEventPath = importMode === 'local-first' && stagingNorm
          && !it.eventPath.replace(/\\/g, '/').startsWith(stagingNorm + '/') ? it.eventPath : null;
        const hooks = {
          onProgress: (p) => op.tracker.onFile(p),
          onCopyStart: (c) => op.tracker.onCopyStart(c),
          onCopyEnd: (c) => op.tracker.onCopyEnd(c),
          onMetadata: (p) => _onMetadata(op, i, p),
          control: op.control,   // THIS job's pause / resume / cancel — never another card's
        };
        const summary = await deps.commit({
          fileJobs: prepared.txFileJobs, eventJsonPath: prepared.txEventPath,
          collName: ed.coll && ed.coll.name, photographer: it.photographer, subEventNames: [], liveComps: ed.event.components,
          groups: [it.group], source: sourceMeta, importedBy, importMode, destination: 'dump',
          ...(items.length > 1 ? { progressEventPath: it.eventPath, importSessionId: ctx.importSessionId } : {}),
          ...(archiveEventPath ? { archiveEventPath } : {}),
        }, hooks);
        const ev = op.events[i];
        ev.batchId = summary && summary.metadataBatchId ? summary.metadataBatchId : null;
        if (ev.batchId && !ev.metadata) ev.metadata = { state: 'writing', done: 0, total: (summary.copiedFiles || []).length, failed: 0 };
        if (ev.batchId && ev.metadata && _recoveryEarly.delete(ev.batchId)) ev.metadata = { ...ev.metadata, recovery: 'unprotected' };
        if (ev.batchId && _metaEarly.has(ev.batchId)) { ev.metadata = _metaEarly.get(ev.batchId); _metaEarly.delete(ev.batchId); }
        if (!ev.batchId) ev.metadata = (Number(summary && summary.copied) || 0) > 0 ? { state: 'not-run' } : null;
        if (importMode === 'local-first') _registerLocalFirst(op, i, it, prepared, summary);
        op.stage = 'finalizing';
        _push();
        return summary;
      },
    });
    return { result, items };
  }

  /** Runs fn for one event at a time (Local First mirror setup of two jobs into the same event). */
  function _withEventLock(eventPath, fn) {
    const key = path.resolve(eventPath);
    const prev = _eventLocks.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    _eventLocks.set(key, tail);
    tail.then(() => { if (_eventLocks.get(key) === tail) _eventLocks.delete(key); });
    return run;
  }

  /** Local First mirror + destination remap — the workspace's _sessPrepareEvent rule. */
  async function _prepareEvent(item, importMode, archSt) {
    const norm = (p) => (p || '').replace(/\\/g, '/').replace(/\/$/, '');
    if (importMode !== 'local-first') return { ok: true, prepared: { txEventPath: item.eventPath, txFileJobs: item.fileJobs } };
    const normColl = norm(item.collectionPath);
    const normStaging = norm(archSt.localStagingRoot);
    const collectionName = normColl.split('/').filter(Boolean).pop() || '';
    const mirror = await deps.ensureLocalMirror({
      collectionName, eventName: item.routingEventData.event.name || '', eventPath: item.eventPath, eventJsonPath: `${norm(item.eventPath)}/event.json`,
    });
    if (!mirror || !mirror.ok) return { ok: false, error: `Local staging setup failed: ${(mirror && mirror.reason) || 'unknown error'}` };
    const txFileJobs = item.fileJobs.map(job => {
      const nd = job.dest.replace(/\\/g, '/');
      return nd.startsWith(normColl + '/') ? { ...job, dest: `${normStaging}/${collectionName}${nd.slice(normColl.length)}` } : job;
    });
    return { ok: true, prepared: { txEventPath: mirror.localEventPath, txFileJobs } };
  }

  /** One pending sync job per event — the workspace's _sessRegisterLocalFirst / _writeLocalFirstManifest. */
  function _registerLocalFirst(op, i, item, prepared, summary) {
    const norm = (p) => (p || '').replace(/\\/g, '/').replace(/\/$/, '');
    const collectionName = norm(item.collectionPath).split('/').filter(Boolean).pop() || '';
    const prefix = `${norm(prepared.txEventPath)}/`;
    const relFiles = (summary.copiedFiles || []).map(cf => { const d = (cf.dest || '').replace(/\\/g, '/'); return d.startsWith(prefix) ? d.slice(prefix.length) : null; }).filter(Boolean);
    const importedAt = Date.now();
    const manifest = {
      importId: summary.metadataBatchId || importedAt.toString(36), batchId: summary.metadataBatchId || null,
      eventName: item.routingEventData.event.name || '', collectionName, photographer: item.photographer || '',
      fileCount: summary.copied || 0, files: relFiles.length ? relFiles : null, importedAt, localEventPath: prepared.txEventPath,
    };
    const ev = op.events[i];
    if (!manifest.fileCount) return;   // nothing new staged → nothing to sync (as the workspace)
    if (summary.metadataBatchId) {
      const early = ev.metadata && ev.metadata.state !== 'writing' ? ev.metadata : null;
      if (early) _appendSync(op, i, manifest, early); else _lfPending.set(summary.metadataBatchId, { op, i, manifest });
    } else {
      _appendSyncRaw(op, i, manifest, { metadataStatus: 'skipped-disabled', readyForSync: false, needsAttention: true, reason: 'auto-metadata-disabled' });
    }
  }

  function _appendSync(op, i, manifest, outcome) {
    const failed = outcome.state === 'some-failed';
    _appendSyncRaw(op, i, manifest, { metadataStatus: failed ? 'failed' : 'complete', readyForSync: true, needsAttention: failed || outcome.state === 'needs-review' });
  }

  function _appendSyncRaw(op, i, manifest, extra) {
    const job = { importId: manifest.importId, batchId: manifest.batchId, eventName: manifest.eventName, collectionName: manifest.collectionName,
      photographer: manifest.photographer, fileCount: manifest.fileCount, files: manifest.files, importedAt: manifest.importedAt, ...extra };
    op.events[i].sync = 'queuing';
    Promise.resolve(deps.appendSyncJob({ localEventPath: manifest.localEventPath, job }))
      .then((r) => { op.events[i].sync = r && r.ok === false ? 'failed' : (extra.readyForSync ? 'queued' : 'needs-attention'); _push(); },
            () => { op.events[i].sync = 'failed'; _push(); });
  }

  function _onMetadata(op, i, p) {
    if (!p || !p.batchId) return;
    const ev = op.events[i];
    if (p.event === 'file_done' && ev && ev.metadata && ev.metadata.state === 'writing') {
      ev.metadata = { ...ev.metadata, done: Number(p.done) || 0, failed: Number(p.failed) || 0, total: Number(p.total) || ev.metadata.total };
      if (op._metaWaiter) op._metaWaiter();
      _push();
      return;
    }
    if (p.event === 'recovery_unprotected') {
      // Shown beside the import (main.js also alerts the operator): a crash now would not resume this batch.
      if (ev && ev.batchId === p.batchId && ev.metadata) { ev.metadata = { ...ev.metadata, recovery: 'unprotected' }; _push(); }
      else _recoveryEarly.add(p.batchId);
      return;
    }
    if (p.event !== 'batch_complete') return;
    const failed = Number(p.failed) || 0;
    const partial = (Number(p.partial) || 0) + (Number(p.ambiguous) || 0);
    const outcome = { state: failed > 0 ? 'some-failed' : partial > 0 ? 'needs-review' : 'complete', done: Number(p.done) || 0, failed, total: Number(p.total) || 0,
      ...(p.recoveryUnprotected ? { recovery: 'unprotected' } : {}) };
    _recoveryEarly.delete(p.batchId);
    if (ev && ev.batchId === p.batchId) ev.metadata = outcome; else _metaEarly.set(p.batchId, outcome);
    const pend = _lfPending.get(p.batchId);
    if (pend) { _lfPending.delete(p.batchId); _appendSync(pend.op, pend.i, pend.manifest, outcome); }
    if (op._metaWaiter) op._metaWaiter();
    _push();
  }

  /**
   * Waits for every committed event's metadata batch. A batch that stops reporting for
   * META_SILENCE_MS is marked "unconfirmed" (it may still finish in the background — Metadata Audit
   * shows the truth), so a silent batch can never keep the companion busy forever.
   */
  function _waitMetadata(op) {
    const pending = () => op.events.some(ev => ev.metadata && ev.metadata.state === 'writing');
    if (!pending()) return Promise.resolve();
    return new Promise((resolve) => {
      let last = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - last < META_SILENCE_MS) return;
        for (const ev of op.events) if (ev.metadata && ev.metadata.state === 'writing') ev.metadata = { ...ev.metadata, state: 'unconfirmed' };
        log('[companion-import] a metadata batch stopped reporting — marked unconfirmed');
        op._metaWaiter();
      }, 5000);
      op._metaWaiter = () => {
        last = Date.now();
        if (!pending()) { clearInterval(watchdog); op._metaWaiter = null; resolve(); }
      };
    });
  }

  /**
   * A card was removed. A queued import for it is cancelled (it would read a card that is gone); a running
   * source transfer keeps its op (the runner's own source-disconnected stop reports it); an import whose card
   * was already released keeps running in the background list — its metadata is never cancelled.
   */
  function forget(sourceId) {
    if (_queue.some(q => q.op.sourceId === sourceId)) cancelQueued(sourceId, 'source-detached');
    if ([..._active].some(op => op.sourceId === sourceId)) return;
    _ops.delete(sourceId);
  }

  /**
   * Path-free list of imports whose card was released and whose destination metadata is still being written
   * (or finished within BACKGROUND_KEEP_MS) — independent of which card is selected or still attached.
   */
  function backgroundView() {
    const now = Date.now();
    const out = [];
    for (const op of _all) {
      if (op.finishedAt && now - op.finishedAt > BACKGROUND_KEEP_MS) { _all.delete(op); continue; }
      if (!op.sourceReleased || op.state === 'refused') continue;
      let done = 0, total = 0, failed = 0, writing = 0;
      for (const e of op.events) if (e.metadata) { done += e.metadata.done || 0; total += e.metadata.total || 0; failed += e.metadata.failed || 0; if (e.metadata.state === 'writing') writing++; }
      out.push({
        id: op.id, sourceLabel: op.sourceLabel, state: op.state, stage: op.stage, finishedAt: op.finishedAt,
        metadata: { done, total, failed, writing },
        // Metadata completion and crash-recovery protection are separate facts: shown separately.
        recoveryUnprotected: op.events.some(e => e.metadata && e.metadata.recovery === 'unprotected'),
        events: op.events.map(e => ({ eventId: e.eventId, photographer: e.photographer, status: e.status, metadata: e.metadata ? e.metadata.state : null })),
      });
    }
    return out.sort((a, b) => (a.finishedAt ? 1 : 0) - (b.finishedAt ? 1 : 0));
  }

  /** Path-free queue (in order) — card label and event names only. */
  function queueView() { return _queue.map((q, i) => ({ position: i + 1, sourceId: q.op.sourceId, sourceLabel: q.op.sourceLabel, reason: q.op.queueReason || null, events: q.op.events.map(e => e.eventId) })); }

  /** Path-free list of every card whose import is copying right now (independent progress for each). */
  function activeView() { return [..._active].map(op => view(op.sourceId)).filter(Boolean); }

  return { run, view, decide, isRunning, wouldQueue, runningSourceId, runningSourceIds, hasSourceWork, isTracking, cancelQueued, cancel, pause, resume,
    forget, backgroundView, queueView, activeView, MAX_ACTIVE, TRACK_KIND };
}

module.exports = { createCompanionImportService };

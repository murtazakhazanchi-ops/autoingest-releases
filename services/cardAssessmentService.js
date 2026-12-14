/**
 * cardAssessmentService.js — background capture-date (Q2) and camera-identity (Q3)
 * assessment of connected camera cards (AI-FEAT-061). Read-only: it lists media and
 * reads metadata, nothing else.
 *
 * One job per card attachment (the sourceMonitorService sourceId):
 *   - a card stays assessed while it stays attached; repeated polls never rescan it;
 *   - removal cancels its job and drops its result; reinsertion is a new attachment
 *     and a fresh assessment, so another card's result can never be shown;
 *   - the mount's device identity is recorded at the start and re-checked, so a card
 *     swapped at the same mountpoint between two polls is assessed again, not reused.
 *
 * Bounded work: at most MAX_PARALLEL_JOBS cards at a time (FIFO), `concurrency` chunks in flight per card;
 * with deps.readTagsBatch each chunk of READ_CHUNK files is ONE batched ExifTool task (the shared pool keeps
 * 4 processes), so ExifTool's per-task overhead (~40 ms) is paid per chunk, not per photo. Reads pause while
 * an import, sync, transfer or checksum is running. Counts by type are published as soon as the card is listed
 * (before any date is read); dates are published only when every file's date is final. The main thread
 * only walks directories asynchronously and interprets small tag objects.
 *
 * Two phases per card (Q3):
 *   1. reading     — one read per file gives both capture date and identity tags;
 *   2. identifying — photos read by exifr whose maker keeps body identifiers in maker
 *      notes get one ExifTool identity read, unless their reliable RAW/JPEG partner
 *      already identified the body (the pair inherits it instead).
 * Then files are grouped by camera (cameraAssessmentModel). Identifiers stay in main.
 *
 * Electron-free; every side effect is injected (unit-testable without a card).
 */

'use strict';

const { captureEvidence } = require('./captureDateEvidence');
const { resolvePairs } = require('./dateAssessmentModel');
const { fileIdentity, needsMakerNoteRead } = require('./cameraIdentityEvidence');
const { assessCameras } = require('./cameraAssessmentModel');

const DEFAULT_CONCURRENCY = 3;
/** Cards assessed at the same time: a large card never holds back the discovery of the next one. */
const MAX_PARALLEL_JOBS = 2;
/** Files per batched read (deps.readTagsBatch): ONE ExifTool task each instead of one task per file. */
const READ_CHUNK = 100;
const PAUSE_POLL_MS = 500;
const READ_RETRY_DELAYS_MS = [300, 1000];
const PROGRESS_THROTTLE_MS = 250;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * @param {object} deps
 * @param {(mountpoint: string) => Promise<Array<{path: string, name: string, type: string, size: number}>>} deps.listMedia
 *   the workspace's own discovery rules (fileBrowser.scanMediaRecursive)
 * @param {(filePath: string, type: string) => Promise<object>} deps.readTags  captureDateReader.readCaptureMetadata
 *   ({ tags, id, makerNotesRead }); a plain date-tag object is also accepted (no identity)
 * @param {(filePath: string) => Promise<object>} [deps.readIdentity]  captureDateReader.readIdentityTags
 * @param {(mountpoint: string) => Promise<{dev: number, ino: number}|null>} deps.statMount
 * @param {() => boolean} [deps.isPaused]
 * @param {() => void} [deps.onChange]  progress/state changed (throttled)
 * @param {(msg: string) => void} [deps.log]
 * @param {number} [deps.concurrency]
 */
function createCardAssessor({ listMedia, readTags, readIdentity = null, readTagsBatch = null, readIdentityBatch = null, cache = null, volumeKey = null, statMount, isPaused = () => false, onChange = () => {}, log = () => {}, concurrency = DEFAULT_CONCURRENCY }) {
  /** @type {Map<string, object>} sourceId -> job */
  const _jobs = new Map();
  const _queue = [];
  const _running = new Set();   // jobs being assessed (≤ MAX_PARALLEL_JOBS)
  let _stopped = false;
  let _lastEmit = 0;
  let _emitTimer = null;
  let _jobsStarted = 0;
  let _identityReads = 0;

  function _emit(force = false) {
    if (_stopped) return;
    const now = Date.now();
    if (force || now - _lastEmit >= PROGRESS_THROTTLE_MS) {
      if (_emitTimer) { clearTimeout(_emitTimer); _emitTimer = null; }
      _lastEmit = now;
      try { onChange(); } catch (err) { log(`[assessment] onChange error: ${err.message}`); }
      return;
    }
    if (!_emitTimer) _emitTimer = setTimeout(() => { _emitTimer = null; _emit(true); }, PROGRESS_THROTTLE_MS);
  }

  function _newJob(card) {
    return {
      sourceId: card.sourceId, mountpoint: card.mountpoint, label: card.label,
      identity: null, state: 'pending', done: 0, total: 0, records: null, error: null,
      idDone: 0, idTotal: 0, cameras: null, datesReady: false, typeCounts: null, cacheHits: 0, volume: null,
      cancelled: false, startedAt: null, finishedAt: null,
    };
  }

  function _enqueue(job) {
    _jobs.set(job.sourceId, job);
    _queue.push(job);
    _pump();
  }

  function _cancel(job, why) {
    job.cancelled = true;
    if (job.state !== 'complete' && job.state !== 'error') job.state = 'cancelled';
    const i = _queue.indexOf(job);
    if (i >= 0) _queue.splice(i, 1);
    log(`[assessment] ${job.sourceId} cancelled (${why})`);
  }

  /** Retries a read briefly (the shared pool is restarted when the main window closes). */
  async function _withRetry(job, file, fn) {
    for (let attempt = 0; ; attempt++) {
      if (job.cancelled) return null;
      try {
        return await fn();
      } catch (err) {
        if (attempt >= READ_RETRY_DELAYS_MS.length) {
          log(`[assessment] read failed ${file.name}: ${err && err.message}`);
          return undefined;
        }
        await sleep(READ_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  function _interpret(file, res) {
    if (res === undefined) return { evidence: captureEvidence(null, file.type), id: null, makerNotesRead: true };
    const meta = res && typeof res === 'object' && 'tags' in res && 'id' in res ? res : { tags: res, id: null, makerNotesRead: true };
    return { evidence: captureEvidence(meta.tags, file.type), id: meta.id, makerNotesRead: meta.makerNotesRead !== false, meta };
  }

  async function _readOne(job, file) {
    const res = await _withRetry(job, file, () => readTags(file.path, file.type));
    if (res === null) return null; // cancelled
    return _interpret(file, res);
  }

  /**
   * One chunk of files: cached reads first (same volume, same file — never another card's), then ONE batched
   * read for the rest; any file the batch could not read is read on its own with the usual retries.
   */
  async function _readChunk(job, files) {
    const out = new Array(files.length);
    const miss = [];
    for (let k = 0; k < files.length; k++) {
      const hit = cache && job.volume ? await cache.get(job.volume, files[k]) : null;
      if (hit) { out[k] = _interpret(files[k], hit); job.cacheHits++; } else miss.push(k);
    }
    if (!miss.length || job.cancelled) return out;
    let batch = null;
    if (readTagsBatch) {
      try { batch = await readTagsBatch(miss.map(k => ({ path: files[k].path, type: files[k].type }))); } catch { batch = null; }
    }
    for (let m = 0; m < miss.length; m++) {
      if (job.cancelled) return out;
      const k = miss[m];
      const b = batch && batch[m];
      out[k] = b && b.ok ? _interpret(files[k], b.value) : await _readOne(job, files[k]);
      if (out[k] && out[k].meta && cache && job.volume) await cache.set(job.volume, files[k], out[k].meta, out[k].evidence);
    }
    return out;
  }

  async function _waitWhilePaused(job) {
    let resumeTo = null;
    while (!job.cancelled && isPaused()) {
      if (job.state !== 'paused') { resumeTo = job.state; job.state = 'paused'; _emit(true); }
      await sleep(PAUSE_POLL_MS);
    }
    if (!job.cancelled && job.state === 'paused') { job.state = resumeTo || 'reading'; _emit(true); }
  }

  /** Runs fn over items with `concurrency` workers, honouring pause and cancellation. */
  async function _bounded(job, items, fn) {
    let next = 0;
    const worker = async () => {
      while (!job.cancelled) {
        await _waitWhilePaused(job);
        const i = next++;
        if (i >= items.length || job.cancelled) return;
        await fn(items[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  }

  async function _run(job) {
    _jobsStarted++;
    job.startedAt = Date.now();
    job.state = 'scanning';
    _emit(true);
    job.identity = await statMount(job.mountpoint);
    if (!job.identity) throw new Error('card not readable');
    const files = await listMedia(job.mountpoint);
    if (job.cancelled) return;
    job.total = files.length;
    // Stage 1 (immediate): what is on the card, by type — before any capture date is read.
    job.typeCounts = files.reduce((c, f) => { c[f.type] = (c[f.type] || 0) + 1; return c; }, {});
    job.listedAt = Date.now();
    job.state = 'reading';
    _emit(true);
    if (volumeKey && cache) { try { job.volume = await volumeKey(job.mountpoint); } catch { job.volume = null; } }

    // Stage 2: capture dates, read in batches (ONE ExifTool task per chunk), progress after every chunk.
    const reads = new Array(files.length);
    if (readTagsBatch || cache) {
      const chunks = [];
      for (let i = 0; i < files.length; i += READ_CHUNK) chunks.push(i);
      await _bounded(job, chunks, async (start) => {
        const part = files.slice(start, start + READ_CHUNK);
        const got = await _readChunk(job, part);
        for (let k = 0; k < part.length; k++) reads[start + k] = got[k];
        job.done += part.length;
        _emit();
      });
    } else {
      // no batch reader injected: one bounded read per file (`concurrency` in flight), as before
      await _bounded(job, files.map((f, i) => i), async (i) => {
        reads[i] = await _readOne(job, files[i]);
        job.done++;
        _emit();
      });
    }
    if (job.cancelled) return;

    // Q2 date classification and RAW/JPEG pairing (unchanged). Dates are final now, so they
    // are published before camera identification — but never from a partial listing.
    const mid = await statMount(job.mountpoint);
    if (!mid || mid.dev !== job.identity.dev || mid.ino !== job.identity.ino) throw new Error('card removed during assessment');
    const dated = resolvePairs(files.map((f, i) => ({ path: f.path, name: f.name, type: f.type, size: f.size, evidence: reads[i].evidence })));
    job.records = dated;
    job.datesReady = true;
    _emit(true);

    const ids = reads.map(r => r.id || {});
    const level = (i) => fileIdentity(ids[i]).level;
    const partnerIdentified = new Map();
    dated.forEach((r, i) => {
      if (r.pairKey && r.evidence.reason !== 'pair-inconsistent' && level(i) === 'body') partnerIdentified.set(r.pairKey, true);
    });
    const followUp = readIdentity ? dated.map((r, i) => i).filter(i =>
      needsMakerNoteRead(fileIdentity(ids[i]), reads[i].makerNotesRead) && !partnerIdentified.get(dated[i].pairKey)) : [];
    if (followUp.length) {
      job.idTotal = followUp.length;
      job.state = 'identifying';
      _emit(true);
      const idChunks = [];
      for (let c = 0; c < followUp.length; c += READ_CHUNK) idChunks.push(followUp.slice(c, c + READ_CHUNK));
      await _bounded(job, idChunks, async (part) => {
        let batch = null;
        if (readIdentityBatch) { try { batch = await readIdentityBatch(part.map(i => files[i].path)); } catch { batch = null; } }
        for (let k = 0; k < part.length; k++) {
          if (job.cancelled) return;
          const i = part[k];
          const extra = batch && batch[k] && batch[k].ok ? batch[k].value : await _withRetry(job, files[i], () => readIdentity(files[i].path));
          if (extra) ids[i] = { ...ids[i], ...extra }; // a failed read keeps what exifr found; never invented
          _identityReads++;
          job.idDone++;
        }
        _emit();
      });
      if (job.cancelled) return;
    }

    // A card pulled mid-scan leaves a partial listing; never present that as a result.
    const after = await statMount(job.mountpoint);
    if (!after || after.dev !== job.identity.dev || after.ino !== job.identity.ino) throw new Error('card removed during assessment');

    job.records = dated.map((r, i) => ({ ...r, identity: fileIdentity(ids[i]) }));
    job.cameras = assessCameras(job.records);
    job.state = 'complete';
    job.finishedAt = Date.now();
    log(`[assessment] ${job.sourceId} complete: ${files.length} file(s) in ${job.finishedAt - job.startedAt} ms`);
  }

  function _pump() {
    if (_stopped) return;
    while (_running.size < MAX_PARALLEL_JOBS && _queue.length) _start(_queue.shift());
  }

  function _start(job) {
    _running.add(job);
    _run(job)
      .catch((err) => {
        if (job.cancelled) return;
        job.state = 'error';
        job.error = 'The card could not be read.';
        log(`[assessment] ${job.sourceId} error: ${err && err.message}`);
      })
      .finally(() => {
        _running.delete(job);
        _emit(true);
        _pump();
      });
  }

  /**
   * Reconciles jobs with the current poll. Idempotent: an attached card keeps its job.
   * @param {Array<{sourceId: string, mountpoint: string, label: string}>} cards
   */
  function sync(cards) {
    if (_stopped) return;
    const present = new Map((cards || []).filter(c => c && c.sourceId && c.mountpoint).map(c => [c.sourceId, c]));
    let changed = false;
    for (const [id, job] of _jobs) {
      const card = present.get(id);
      if (!card || card.mountpoint !== job.mountpoint) {
        _cancel(job, 'card removed');
        _jobs.delete(id);
        changed = true;
      }
    }
    for (const card of present.values()) {
      if (!_jobs.has(card.sourceId)) { _enqueue(_newJob(card)); changed = true; }
    }
    if (changed) _emit(true);
    revalidate();
  }

  /** Re-checks finished jobs' mount identity; a different volume is assessed afresh. */
  function revalidate() {
    for (const job of _jobs.values()) {
      if (job.state !== 'complete' || !job.identity) continue;
      statMount(job.mountpoint).then((now) => {
        if (_jobs.get(job.sourceId) !== job) return;
        if (now && now.dev === job.identity.dev && now.ino === job.identity.ino) return;
        _cancel(job, 'volume changed');
        _jobs.delete(job.sourceId);
        _enqueue(_newJob(job));
        _emit(true);
      }).catch(() => {});
    }
  }

  /** @returns {object|null} the job for an attached card (records are main-only data) */
  function get(sourceId) { return _jobs.get(sourceId) || null; }

  /** Confirms the job's dates are final and its volume is still the one that was assessed. */
  async function verify(sourceId) {
    const job = _jobs.get(sourceId);
    if (!job || !job.datesReady) return null; // dates are final before camera identification ends
    const now = await statMount(job.mountpoint);
    if (!now || now.dev !== job.identity.dev || now.ino !== job.identity.ino) return null;
    return _jobs.get(sourceId) === job ? job : null;
  }

  /**
   * Before ejecting a card: stops this card's own read-only assessment (if it is still reading) and waits
   * until no read is in flight on it. A complete job reads nothing and is left alone.
   * @returns {Promise<{ stopped: boolean, idle: boolean }>}
   */
  async function quiesce(sourceId, timeoutMs = 10000) {
    const job = _jobs.get(sourceId);
    if (!job || job.state === 'complete' || job.state === 'error') return { stopped: false, idle: true };
    _cancel(job, 'eject requested');
    const until = Date.now() + timeoutMs;
    while (_running.has(job) && Date.now() < until) await sleep(50);
    return { stopped: true, idle: !_running.has(job) };
  }

  /**
   * RC.15.1: after Source Cleanup the card's contents changed — it is listed (assessed) afresh, so the card shows
   * what is on it now. No-op for a card that is not attached.
   */
  function refresh(sourceId) {
    const job = _jobs.get(sourceId);
    if (!job) return false;
    _cancel(job, 'source changed (cleanup)');
    _jobs.delete(sourceId);
    _enqueue(_newJob(job));
    _emit(true);
    return true;
  }

  /** After a refused/failed eject: a card whose assessment was stopped is assessed afresh. */
  function resume(card) {
    const job = card && _jobs.get(card.sourceId);
    if (!job || !job.cancelled) return;
    _jobs.delete(card.sourceId);
    _enqueue(_newJob(card));
    _emit(true);
  }

  function shutdown() {
    _stopped = true;
    if (_emitTimer) { clearTimeout(_emitTimer); _emitTimer = null; }
    for (const job of _jobs.values()) _cancel(job, 'shutdown');
    _jobs.clear();
    _queue.length = 0;
  }

  function getDiagnostics() {
    return {
      jobsStarted: _jobsStarted,
      identityReads: _identityReads,
      running: _running.size ? [..._running][0].sourceId : null,   // first running card (compatible shape)
      runningAll: [..._running].map(j => j.sourceId),
      queued: _queue.map(j => j.sourceId),
      jobs: [..._jobs.values()].map(j => ({
        sourceId: j.sourceId, state: j.state, done: j.done, total: j.total, idDone: j.idDone, idTotal: j.idTotal, cacheHits: j.cacheHits,
        listedMs: j.listedAt && j.startedAt ? j.listedAt - j.startedAt : null,
        durationMs: j.finishedAt && j.startedAt ? j.finishedAt - j.startedAt : null,
      })),
    };
  }

  return { sync, revalidate, get, verify, quiesce, resume, refresh, shutdown, getDiagnostics };
}

module.exports = { createCardAssessor, DEFAULT_CONCURRENCY, MAX_PARALLEL_JOBS, READ_CHUNK };

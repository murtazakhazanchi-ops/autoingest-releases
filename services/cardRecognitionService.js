'use strict';

/**
 * cardRecognitionService.js — EQI-5 Phase 4: the ONE card-recognition service (capture dates + camera identity of
 * attached cards, cardAssessmentService), owned by the main process and independent of the menu-bar companion's
 * enabled/disabled state.
 *
 * Before EQI-5 the assessor was created inside companionService.init(), so with the companion turned off nothing read
 * the cards: the Import Workspace's photographer suggestion (RC.17 Part E) and photographer learning's assessed-record
 * reuse (Q4c) silently had nothing to work with.
 *
 * Modes (chosen by main.js from the companion setting; never a second scan, never a second matcher):
 *   'all'       — companion on: every attached card is assessed as it appears (exactly the pre-EQI-5 behaviour; the
 *                 companion's card list and Event Dump need it).
 *   'on-demand' — companion off: nothing is read until the main window asks for a specific card (the Import
 *                 Workspace's photographer suggestion), and then only that card. No background card reads for
 *                 operators who turned the companion off.
 *
 * The companion consumes this service's assessor; it no longer creates one. Suggestions keep their rule: only a
 * confirmed, single-camera association is ever preselected — uncertain identities need the operator.
 */

const fs = require('fs');
const path = require('path');
const { createCardAssessor } = require('./cardAssessmentService');

const MONITOR_CONSUMER = 'card-recognition';

let _monitor = null;
let _assessor = null;
let _mode = null;
let _unsubscribe = null;
let _log = () => {};
let _registryForSuggestions = null;
let _listPhotographers = () => [];
const _wanted = new Set();
const _listeners = new Set();

let _capCache = null;
function _captureCache() {
  if (!_capCache) _capCache = require('./captureMetadataCache').createCaptureMetadataCache();
  return _capCache;
}

/**
 * The card volume's own identity for the capture-date cache: macOS VolumeUUID (FAT/exFAT: from the volume
 * serial written at format time). Never the label. null when unknown — then nothing is cached for the card.
 */
function _volumeKey(mountpoint) {
  if (process.platform !== 'darwin' || !mountpoint) return Promise.resolve(null);
  return new Promise((resolve) => {
    require('child_process').execFile('/usr/sbin/diskutil', ['info', '-plist', mountpoint], { timeout: 5000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = /<key>VolumeUUID<\/key>\s*<string>([0-9A-Fa-f-]{8,64})<\/string>/.exec(String(stdout));
      resolve(m ? { id: m[1].toUpperCase(), mountpoint } : null);
    });
  });
}

function _statMount(mountpoint) {
  return fs.promises.stat(mountpoint).then(st => ({ dev: st.dev, ino: st.ino }), () => null);
}

function _notify() {
  for (const fn of [..._listeners]) { try { fn(); } catch { /* a listener never stops the others */ } }
}

function _cards() {
  const latest = _monitor ? _monitor.getLatest() : null;
  return (latest && latest.cards) || [];
}

function _sync() {
  if (!_assessor) return;
  const cards = _cards();
  if (_mode === 'all') { _assessor.sync(cards); return; }
  const present = new Set(cards.map(c => c.sourceId));
  for (const id of [..._wanted]) if (!present.has(id)) _wanted.delete(id);   // a removed card is forgotten
  _assessor.sync(cards.filter(c => _wanted.has(c.sourceId)));
}

/**
 * @param {{ monitor: object, mode?: 'all'|'on-demand', isPaused?: () => boolean, log?: Function,
 *           registryForSuggestions?: Function, listPhotographers?: Function, assessorFactory?: Function }} opts
 */
function start({ monitor, mode = 'all', isPaused = () => false, log = null, registryForSuggestions = null, listPhotographers = null, assessorFactory = createCardAssessor }) {
  if (_assessor) return;
  _monitor = monitor;
  _mode = mode === 'on-demand' ? 'on-demand' : 'all';
  if (log) _log = log;
  _registryForSuggestions = registryForSuggestions;
  if (typeof listPhotographers === 'function') _listPhotographers = listPhotographers;
  _assessor = assessorFactory({
    // The workspace's own discovery rules; exifr / the shared ExifTool pool (read-only).
    listMedia: (mountpoint) => require('../main/fileBrowser').scanMediaRecursive(mountpoint),
    // One read per file for date + camera identity; maker-note follow-up only when needed.
    readTags: (filePath, type) => require('./captureDateReader').readCaptureMetadata(filePath, type),
    readIdentity: (filePath) => require('./captureDateReader').readIdentityTags(filePath),
    // RC.14 hotfix: chunks of files in ONE ExifTool task each (per-file tasks cost ~40 ms of overhead apiece).
    readTagsBatch: (files) => require('./captureDateReader').readCaptureMetadataBatch(files),
    readIdentityBatch: (paths) => require('./captureDateReader').readIdentityTagsBatch(paths),
    // A re-inserted card (same volume serial, same unchanged files) is not read again.
    cache: _captureCache(),
    volumeKey: _volumeKey,
    statMount: _statMount,
    isPaused,
    onChange: _notify,
    log: (m) => _log(m),
  });
  _unsubscribe = monitor.subscribe(() => _sync());
  // Companion on: keep polling for cards even with no window open (the pre-EQI-5 companion consumer did this).
  // On demand: the main window's own polling (it is open whenever the Import Workspace asks) is enough.
  if (_mode === 'all') monitor.acquire(MONITOR_CONSUMER);
  _sync();
  _log(`[card-recognition] started (${_mode})`);
}

function getAssessor() { return _assessor; }
function getMode() { return _mode; }

/** @returns {() => void} unsubscribe */
function onChange(fn) {
  if (typeof fn !== 'function') return () => {};
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

function _cardForSource(sourceRoot) {
  const norm = (p) => path.resolve(p);
  const root = norm(sourceRoot);
  return _cards().find(c => c && c.mountpoint && (root === norm(c.mountpoint) || root.startsWith(norm(c.mountpoint) + path.sep))) || null;
}

/**
 * The camera-based photographer suggestion for one card — companion's EQI-1.2/CAM-001 rules
 * (companionPhotographerSuggestion.suggestForCard over the card's own assessment), cached on the job so the menu bar
 * and the workspace never compute it twice. Never throws.
 */
function suggestionForJob(job) {
  if (!job || job.state !== 'complete' || !job.cameras) return { status: 'unknown', reason: 'assessing', candidates: [] };
  let registry;
  try { registry = _registryForSuggestions ? _registryForSuggestions() : { ok: false, reason: 'registry-not-open' }; }
  catch { registry = { ok: false, reason: 'registry-unavailable' }; }
  let listNames = [];
  try { listNames = _listPhotographers() || []; } catch { /* none */ }
  const key = `${registry.ok ? registry.revision : registry.reason}|${listNames.length}`;
  if (job.photographerSuggestion && job.photographerSuggestion.key === key) return job.photographerSuggestion.value;
  let value;
  try { value = require('./companionPhotographerSuggestion').suggestForCard({ records: job.records, assessed: job.cameras, registry, listNames }); }
  catch { value = { status: 'unknown', reason: 'suggestion-failed', candidates: [] }; }
  job.photographerSuggestion = { key, value };
  return value;
}

/**
 * RC.16 correction (Part E), EQI-5 independent of the companion: the suggestion for the main window's Import
 * Workspace. `sourceRoot` is the folder the workspace imports from; it matches the attached card whose mountpoint
 * contains it. In on-demand mode the first request starts reading THAT card (state 'assessing' until done).
 * `preselect` only for a confirmed, single-camera card (importWorkspaceView). Names only. Never throws.
 */
function photographerSuggestionForSource(sourceRoot) {
  const none = (reason) => ({ state: 'none', status: 'unknown', reason, candidates: [], preselect: null, cameras: 0, unidentified: 0, progress: null });
  try {
    if (typeof sourceRoot !== 'string' || !sourceRoot) return none('no-source');
    if (!_assessor) return none('card-recognition-off');
    const card = _cardForSource(sourceRoot);
    if (!card) return none('not-a-card');
    if (_mode === 'on-demand' && !_wanted.has(card.sourceId)) { _wanted.add(card.sourceId); _sync(); }
    const job = _assessor.get(card.sourceId);
    if (!job) return { ...none('assessing'), state: 'assessing' };
    if (job.state !== 'complete' || !job.cameras) {
      return { ...none('assessing'), state: 'assessing', progress: { done: (job.done || 0) + (job.idDone || 0), total: (job.total || 0) + (job.idTotal || 0) } };
    }
    return require('./companionPhotographerSuggestion').importWorkspaceView(suggestionForJob(job), job.cameras);
  } catch {
    return none('suggestion-failed');
  }
}

/**
 * AI-FEAT-063 Q4c: completed assessment records for committed import files. A record is returned only when its job
 * is complete, the volume identity (dev/ino) still matches the one assessed, and the recorded size equals the
 * committed size — a path alone is never trusted.
 * @param {Array<{src: string, size: number}>} files
 * @returns {Promise<Map<string, object>>} src → record (main-process only; never sent to a renderer)
 */
async function findAssessedRecords(files) {
  const out = new Map();
  if (!_assessor || !Array.isArray(files) || !files.length) return out;
  for (const { sourceId } of _assessor.getDiagnostics().jobs) {
    const job = await _assessor.verify(sourceId);
    if (!job || job.state !== 'complete' || !Array.isArray(job.records)) continue;
    const byPath = new Map(job.records.map(r => [r.path, r]));
    for (const f of files) {
      const r = byPath.get(f.src);
      if (r && r.identity && Number.isFinite(f.size) && r.size === f.size) out.set(f.src, r);
    }
  }
  return out;
}

/** Idempotent; safe from will-quit. */
function shutdown() {
  if (_unsubscribe) { _unsubscribe(); _unsubscribe = null; }
  if (_assessor) { _assessor.shutdown(); _assessor = null; }
  if (_monitor && _mode === 'all') _monitor.release(MONITOR_CONSUMER);
  _monitor = null;
  _mode = null;
  _wanted.clear();
  _listeners.clear();
}

function getDiagnostics() {
  return { mode: _mode, wanted: _wanted.size, assessment: _assessor ? _assessor.getDiagnostics() : null };
}

module.exports = { start, shutdown, getAssessor, getMode, onChange, suggestionForJob, photographerSuggestionForSource, findAssessedRecords, getDiagnostics, MONITOR_CONSUMER };

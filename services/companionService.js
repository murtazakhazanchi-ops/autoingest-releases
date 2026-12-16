/**
 * companionService.js — macOS menu-bar / Windows system-tray companion (AI-FEAT-061 Q1).
 *
 * A presentation/control layer only. It owns:
 *   - the Tray icon (and, on Windows, its right-click native menu),
 *   - the popup window — created on demand and DESTROYED when hidden (see
 *     docs/product/features/AI-FEAT-061_QUICK_INGEST_DESKTOP_COMPANION.md
 *     § Popup lifecycle decision for the measured comparison),
 *   - the companion:* IPC surface, reachable only from the popup's own webContents,
 *   - the automatic popup when a camera card is newly connected (see _maybeAutoOpen),
 *   - Q2: the read-only capture-date assessment of each connected card
 *     (cardAssessmentService), the operator's chosen shoot date per card, and the
 *     "Review" handoffs into the existing workspace (workspaceHandoff),
 *   - Q3: the camera summary of each card (which cameras, how many files, whether each
 *     body is identified). It never assigns a photographer and stores nothing.
 *   - AI-FEAT-064 EQI-1: Event Dump Quick Import (eventDumpCompanion.js) — the operator's
 *     explicit choice of photographer, the card's NEW photos, the main window's active event;
 *     the import itself is run by the main window's existing import machinery.
 *
 * It never copies or writes anything itself; a Dump import is a request to the workspace. Card data comes
 * from the single shared poller (sourceMonitorService) as a 'companion' consumer; the
 * popup receives only the path-free snapshot from companionModel.buildSnapshot().
 *
 * "Open AutoIngest" goes through the same function main.js uses for dock activation /
 * second-instance focus; the Review actions use the approved non-visual handoff.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen } = require('electron');
const windowRegistry = require('./windowRegistry');
const operatorActivity = require('./operatorActivity');
const {
  buildSnapshot, computePopupPosition, computePopupSize, resolveTrayAnchor, createAutoOpenTracker, handoffStatusText, localDateString,
} = require('./companionModel');
const { suggestForCard } = require('./companionPhotographerSuggestion');
const { createCardAssessor } = require('./cardAssessmentService');
const { summarize, filesForSelection, normalizeSelection } = require('./dateAssessmentModel');
const { summarizeCameras } = require('./cameraAssessmentModel');
const { createWorkspaceHandoff } = require('./workspaceHandoff');
const { createEventDumpController } = require('./eventDumpCompanion');
const { createDivideController } = require('./eventDumpDivide');
const divideSupport = require('./eventDumpDivideSupport');
const { createCompanionImportService } = require('./companionImportService');
const { createEventCreatorWindow } = require('./eventCreatorWindow');
const { classify } = require('./dateAssessmentModel');

const MONITOR_CONSUMER = 'companion';
const TOOLTIP = 'AutoIngest';
/**
 * On macOS, clicking the tray icon while the popup is open first blurs (and so
 * destroys) the popup, then delivers the click. A click this soon after a
 * blur-close is treated as "close", not "reopen".
 */
const BLUR_TOGGLE_GUARD_MS = 300;
/**
 * An automatically opened popup is shown WITHOUT taking focus, so it cannot close on
 * blur. If the operator does not interact with it, it hides itself after this long.
 */
const AUTO_POPUP_DISMISS_MS = 15000;
/** A finished Review handoff's outcome stays visible in the popup for this long. */
const NOTICE_TTL_MS = 60000;
const SOURCE_ID_RE = /^src-\d+$/;
/** operatorActivity kind of a menu-bar import's copy phase (companionImportService TRACK_KIND). */
const MENU_BAR_IMPORT = 'companion-import';

const IPC_HANDLE_CHANNELS = [
  'companion:getSnapshot', 'companion:openAutoIngest', 'companion:quit', 'companion:hide',
  'companion:selectDate', 'companion:reviewSelected', 'companion:reviewEarlier',
  'companion:setDumpOptions', 'companion:dumpImport', 'companion:openEventPicker',
  'companion:setView', 'companion:listEvents', 'companion:chooseEvent',
  'companion:divideCommand', 'companion:divideEvents', 'companion:divideAssets', 'companion:divideThumbs',
  'companion:divideReview', 'companion:divideImport', 'companion:importDecision',
  'companion:ejectCard', 'companion:cleanupReview', 'companion:cleanupRun', 'companion:cleanupClose', 'companion:cleanupCheckAgain', 'companion:cancelQueued',
  'companion:importPause', 'companion:importResume', 'companion:importCancel', 'companion:openMetadataManagement',
  'companion:dismissRecoveryNotice',
];

const ASSETS_DIR = path.join(__dirname, '..', 'assets');
const RENDERER_HTML = path.join(__dirname, '..', 'renderer', 'companion', 'companion.html');
const PRELOAD = path.join(__dirname, '..', 'main', 'companionPreload.js');

let _tray = null;
let _popup = null;
let _monitor = null;
let _unsubscribe = null;
let _openApp = null;
/** Opens the main window's Metadata Management (the metadata status bar's click target). */
let _openMetadata = null;
/** exifService.queueSummary (the one metadata queue) and the failed batches the operator has looked at. */
let _metadataSummary = null;
let _dismissRecovery = null;     // exifService.dismissInterruptedUnprotected
const _metaAcked = new Set();
let _metaPoll = null;
const META_POLL_MS = 1500;

/**
 * Compact metadata status for the bottom bar. A failed batch keeps the bar at "Requires Attention" until the
 * operator opens Metadata Management — a later successful batch never replaces it.
 */
/** Batches the status bar keeps as "Requires Attention": failed ones and those whose recovery record was not saved. */
function _attentionIds(q) {
  return new Set([...(q.failedBatches || []), ...(q.unprotectedBatches || [])]);
}
// Batches of an earlier session interrupted without a recovery record are never acknowledged by opening
// Metadata Management: they stay until the operator dismisses each one after checking it (Metadata Audit).
function _viewOf(q, acked) {
  if (!q) return null;
  const interrupted = Array.isArray(q.interruptedUnprotected) ? q.interruptedUnprotected.map(v => ({ ...v })) : [];
  const attention = [..._attentionIds(q)].filter(id => !acked.has(id)).length + interrupted.length;
  // Batches whose restart notice itself could not be saved: listed for the session, never acknowledged away.
  const markerNotSaved = Array.isArray(q.markerNotSaved) ? q.markerNotSaved.map(v => ({ ...v })) : [];
  return { active: q.active || 0, queued: q.queued || 0, done: q.done || 0, total: q.total || 0, attention,
    unprotected: q.unprotectedActive || 0, interrupted, markerNotSaved, ran: (q.batches || 0) > 0 || interrupted.length > 0 };
}
function _acknowledge(q, acked) {
  if (q) for (const id of _attentionIds(q)) acked.add(id);
}
function _metadataView() {
  if (!_metadataSummary) return null;
  let q;
  try { q = _metadataSummary(); } catch { return null; }
  return _viewOf(q, _metaAcked);
}
/** EQI-1.2: the photographer list and the already-open identity registry (never opened here). */
let _listPhotographers = () => [];
let _registryForSuggestions = null;
let _log = () => {};
let _lastBlurCloseAt = 0;
let _ipcRegistered = false;
let _popupOpenCount = 0;
let _autoOpen = null;            // createAutoOpenTracker() while the companion runs
let _autoDismissTimer = null;
let _autoOpenCount = 0;
let _autoOpenSuppressedCount = 0;
let _assessor = null;
let _handoff = null;
let _dump = null;                // EQI-1 Event Dump controller (eventDumpCompanion.js)
let _divide = null;              // EQI-2 Divide Photos Between Events (eventDumpDivide.js)
let _imports = null;             // EQI-2.1 imports in the main process, no main window (companionImportService.js)
let _creator = null;             // EQI-2.1 the companion's own Event Creator window (eventCreatorWindow.js)
let _sourceIo = null;            // sourceIoRegistry: which operations still need a card
let _ejector = null;             // volumeEjectService
let _cleanup = null;             // EQI-4 Source Cleanup service (review / run) — the same engine as the main window
/** sourceId → { state: 'ejecting'|'refused'|'failed', message, at } (a successful eject is a notice: the card is gone) */
const _ejects = new Map();
/** Recent successful ejections, shown after the card has left the list: { label, state, message, at } */
let _ejectNotices = [];
/**
 * sourceId → companion Source Cleanup state: { state: 'reviewing'|'review'|'running'|'done'|'refused', mountpoint, volumeDev,
 * reviewId, counts, reasons, blockers, progress, summary, at }. Bound to ONE attachment (sourceId + volume device id).
 */
const _cleanups = new Map();
const EJECT_NOTICE_MS = 60000;
/**
 * EQI-1.1 adaptive popup: 'compact' card overview, or 'expanded' Event Dump for one card. Kept in
 * main, so closing and reopening the popup (or a resize) restores the working context.
 */
let _view = { mode: 'compact', sourceId: null };
/**
 * Camera keys in the popup are HMACs under a secret that lives only for this process:
 * they let the popup tell cameras apart, reveal nothing about serials, and are useless
 * outside this run — never a registry identity (AI-FEAT-063 defines that, Q4+).
 */
const _sessionKeySecret = crypto.randomBytes(32);
const _cameraKey = (ref) => crypto.createHmac('sha256', _sessionKeySecret).update(ref).digest('hex').slice(0, 16);
/** sourceId -> the operator's chosen { date, untilTime }; absent = today. */
const _selections = new Map();
/** sourceId -> the latest Review handoff operation for that card ({ state, reason, selected, at, ... }). */
const _ops = new Map();
/** True from a Review click until its handoff operation exists (blocks double clicks during the awaits). */
let _reviewStarting = false;
/** Popup windows currently inside a native show/focus call (see _nativeShow). */
const _inNativeShow = new Set();

function _trayImage() {
  if (process.platform === 'darwin') {
    // Template images are monochrome; macOS tints them for light/dark menu bars.
    const img = nativeImage.createFromPath(path.join(ASSETS_DIR, 'tray', 'trayTemplate.png'));
    img.setTemplateImage(true);
    return img;
  }
  if (process.platform === 'win32') {
    // Full-colour emblem drawn for the notification area: 16/20/24/32/40/48 px
    // (100–300 % scaling); Windows picks the size for the current DPI.
    return nativeImage.createFromPath(path.join(ASSETS_DIR, 'tray', 'tray.ico'));
  }
  return nativeImage.createFromPath(path.join(ASSETS_DIR, 'icon.png')).resize({ width: 16, height: 16, quality: 'best' });
}

function _isFromPopup(event) {
  return !!_popup && !_popup.isDestroyed() && event.sender === _popup.webContents;
}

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

/** Path-free assessment view of one card for the popup (null before Q2 starts). */
function _assessmentView(sourceId) {
  if (!_assessor) return null;
  const job = _assessor.get(sourceId);
  if (!job) return null;
  const op = _ops.get(sourceId);
  const showOp = op && (op.state === 'pending' || Date.now() - op.at < NOTICE_TTL_MS);
  const view = {
    state: job.state,
    progress: { done: job.done, total: job.total },
    // Stage 1: what is on the card, by type, as soon as it is listed — before any capture date is read.
    typeCounts: job.typeCounts ? { raw: job.typeCounts.raw || 0, photo: job.typeCounts.photo || 0, video: job.typeCounts.video || 0 } : null,
    identifyProgress: { done: job.idDone, total: job.idTotal },
    error: job.error,
    handoff: showOp ? { state: op.state, message: handoffStatusText(op), at: op.at } : null,
    // One handoff at a time: while any is pending, every card's Review actions wait.
    handoffPending: _reviewStarting || !!(_handoff && _handoff.getActive()),
    summary: null,
    cameras: null,
  };
  if (job.datesReady) {
    // Dates are final before camera identification finishes (Q3 phase 2).
    view.summary = summarize(job.records, { today: localDateString(new Date()), selection: _selections.get(sourceId) });
  }
  if (job.state === 'complete') {
    if (job.cameras) {
      if (!job.cameraSummary) job.cameraSummary = summarizeCameras(job.records, job.cameras, _cameraKey);
      view.cameras = job.cameraSummary; // names, counts, opaque keys — never identifiers
    }
  }
  view.dump = _dump ? _dump.cardView(sourceId, job) : null;   // EQI-1: names and counts only
  if (view.dump) view.dump.suggestion = _photographerSuggestion(job);   // EQI-1.2: names only
  // EQI-2: the division of THIS card's photos, only while it is the card on screen (names/times/counts).
  view.divide = _divide && _view.mode === 'divide' && _view.sourceId === sourceId ? _divide.view(sourceId) : null;
  view.divideRunning = !!(_divide && _divide.isRunning(sourceId));
  view.sourceBusy = !!(_imports && _imports.hasSourceWork(sourceId));
  // Parallel imports: this card's own copy (Event Dump or Divide) while it still reads the card — every
  // copying card shows its own progress and Pause / Resume / Cancel in the card list.
  const own = _imports ? _imports.view(sourceId) : null;
  view.importOp = own && own.state === 'pending' && !own.sourceReleased ? own : null;
  view.eject = _ejectView(sourceId);
  view.cleanup = _cleanupView(sourceId);
  return view;
}

/**
 * Path-free eject eligibility for one card, from real source I/O (never from the Import button's state).
 * The full check (volume identity, protected roots, macOS device facts) runs again when Eject is pressed.
 */
function _ejectView(sourceId) {
  const card = _attachedCard(sourceId);
  const cur = _ejects.get(sourceId);
  if (cur && cur.state === 'ejecting') return { supported: true, eligible: false, state: 'ejecting', message: 'Ejecting…' };
  if (!_ejector || !_ejector.supported()) return { supported: false, eligible: false, state: 'unsupported', message: 'Use the operating system\'s Safely Remove Hardware to remove this card' };
  if (!card) return { supported: true, eligible: false, state: 'gone', message: '' };
  const kinds = _sourceIo ? _sourceIo.activeFor(card.mountpoint) : [];
  const busy = kinds.includes('import') ? 'Cannot Eject — Import Still Reading Card'
    : kinds.includes('queued') ? 'Cannot Eject — an import for this card is queued'
    : kinds.includes('cleanup') ? 'Cannot Eject — Cleanup in Progress'
    : kinds.includes('identify') ? 'Cannot Eject — AutoIngest is still reading camera details from the card' : null;
  if (busy) return { supported: true, eligible: false, state: 'busy', message: busy };
  if (cur && Date.now() - cur.at < NOTICE_TTL_MS) return { supported: true, eligible: true, state: cur.state, message: cur.message };
  return { supported: true, eligible: true, state: 'ready', message: 'Ready to Eject' };
}

function _cleanupView(sourceId) {
  const c = _cleanups.get(sourceId);
  if (!c) return _cleanup ? { state: 'idle' } : null;
  return { state: c.state, counts: c.counts || null, reasons: c.reasons || [], blockers: c.blockers || [], progress: c.progress || null,
    summary: c.summary || null, kept: c.kept || [], failures: c.failures || [], elapsedMs: c.elapsedMs || null, canCheckAgain: !!(c.runId && c.summary && c.summary.unconfirmed > 0 && c.state === 'done'),
    checking: !!c.checking, verified: c.verified || null, fsType: c.fsType || null,
    breakdown: c.breakdown || null, trash: c.trash || null, remove: c.remove || null, method: c.method || null,
    reviewKey: c.state === 'review' ? String(c.at) : null,
    label: c.label || null };
}

/**
 * EQI-1.2 / CAM-001: camera-based photographer suggestion for one card
 * (companionPhotographerSuggestion.js over the card's own Q3 assessment). The registry is opened at
 * launch by photographerLearningRuntime.startRegistryForSuggestions() — the menu bar itself never
 * opens it and never touches the Keychain. Recomputed when the registry, its readiness or the
 * photographer list changes; a new card is a new job, so nothing carries over between cards.
 * Never throws.
 */
function _photographerSuggestion(job) {
  if (job.state !== 'complete' || !job.cameras) return { status: 'unknown', reason: 'assessing', candidates: [] };
  let registry;
  try { registry = _registryForSuggestions ? _registryForSuggestions() : { ok: false, reason: 'registry-not-open' }; }
  catch { registry = { ok: false, reason: 'registry-unavailable' }; }
  let listNames = [];
  try { listNames = _listPhotographers() || []; } catch { /* none */ }
  const key = `${registry.ok ? registry.revision : registry.reason}|${listNames.length}`;
  if (job.photographerSuggestion && job.photographerSuggestion.key === key) return job.photographerSuggestion.value;
  let value;
  try { value = suggestForCard({ records: job.records, assessed: job.cameras, registry, listNames }); }
  catch { value = { status: 'unknown', reason: 'suggestion-failed', candidates: [] }; }
  job.photographerSuggestion = { key, value };
  return value;
}

/**
 * RC.16 correction (Part E) — the camera-based photographer suggestion for the MAIN window's Import Workspace, from
 * the very same card assessment and suggestion rules as the menu-bar Event Dump (no second matcher, no extra scan).
 * `sourceRoot` is the folder the workspace imports from; it matches the attached card whose mountpoint contains it.
 * `preselect` names a photographer the workspace may put into its photographer field for the operator to confirm —
 * ONLY when the association is confirmed AND the card's photos all come from that one identified camera (no second
 * camera, no unidentified or conflicting files). Anything else is shown, never selected. Names only; no identifier,
 * path or serial leaves this function. Never throws.
 * @param {string} sourceRoot
 * @returns {{ state: 'assessing'|'ready'|'none', status: string, reason: string|null,
 *             candidates: Array<{ name: string, basis: string }>, preselect: string|null,
 *             cameras: number, unidentified: number, progress: { done: number, total: number }|null }}
 */
function photographerSuggestionForSource(sourceRoot) {
  const none = (reason) => ({ state: 'none', status: 'unknown', reason, candidates: [], preselect: null, cameras: 0, unidentified: 0, progress: null });
  try {
    if (typeof sourceRoot !== 'string' || !sourceRoot) return none('no-source');
    if (!_assessor) return none('card-assessment-off');
    const latest = _monitor ? _monitor.getLatest() : null;
    const norm = (p) => require('path').resolve(p);
    const root = norm(sourceRoot);
    const card = ((latest && latest.cards) || []).find(c => c && c.mountpoint && (root === norm(c.mountpoint) || root.startsWith(norm(c.mountpoint) + require('path').sep)));
    if (!card) return none('not-a-card');
    const job = _assessor.get(card.sourceId);
    if (!job) return { ...none('assessing'), state: 'assessing' };
    if (job.state !== 'complete' || !job.cameras) {
      return { ...none('assessing'), state: 'assessing', progress: { done: (job.done || 0) + (job.idDone || 0), total: (job.total || 0) + (job.idTotal || 0) } };
    }
    return require('./companionPhotographerSuggestion').importWorkspaceView(_photographerSuggestion(job), job.cameras);
  } catch {
    return none('suggestion-failed');
  }
}

function _snapshot() {
  const snap = buildSnapshot(_monitor ? _monitor.getLatest() : null, new Date(), _assessmentView);
  _ejectNotices = _ejectNotices.filter(n => Date.now() - n.at < EJECT_NOTICE_MS);
  return {
    ...snap, dump: _dump ? _dump.globalView() : null, view: { ..._view },
    // Background destination metadata (released cards) and the source-transfer queue — never tied to the selected card.
    background: _imports ? _imports.backgroundView() : [],
    queue: _imports ? _imports.queueView() : [],
    copying: _imports ? _imports.activeView() : [],
    metadata: _metadataView(),
    maxCopying: _imports ? _imports.MAX_ACTIVE : 1,
    ejectNotices: _ejectNotices.map(n => ({ label: n.label, state: n.state, message: n.message, at: n.at })),
  };
}

function _pushSnapshot() {
  if (_popup && !_popup.isDestroyed() && !_popup.webContents.isDestroyed()) {
    _popup.webContents.send('companion:snapshot', _snapshot());
  }
}

function _registerIpc() {
  if (_ipcRegistered) return;
  _ipcRegistered = true;
  // Every handler rejects callers other than the popup; none accepts a payload.
  ipcMain.handle('companion:getSnapshot', (event) => (_isFromPopup(event) ? _snapshot() : null));
  ipcMain.handle('companion:openAutoIngest', (event) => {
    if (!_isFromPopup(event)) return { ok: false };
    hidePopup();
    if (_openApp) _openApp();
    return { ok: true };
  });
  ipcMain.handle('companion:hide', (event) => {
    if (!_isFromPopup(event)) return { ok: false };
    hidePopup();
    return { ok: true };
  });
  ipcMain.handle('companion:selectDate', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false };
    return _selectDate(payload);
  });
  ipcMain.handle('companion:reviewSelected', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false };
    return _review(payload, 'selected');
  });
  ipcMain.handle('companion:reviewEarlier', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false };
    return _review(payload, 'card');
  });
  // EQI-1 Event Dump Quick Import.
  ipcMain.handle('companion:setDumpOptions', (event, payload) => {
    if (!_isFromPopup(event) || !_dump) return { ok: false };
    return _dump.setOptions(payload);
  });
  ipcMain.handle('companion:dumpImport', (event, payload) => {
    if (!_isFromPopup(event) || !_dump) return { state: 'refused', reason: 'invalid' };
    return _dump.startImport(payload);
  });
  ipcMain.handle('companion:openEventPicker', (event, payload) => {
    if (!_isFromPopup(event) || !_dump) return { state: 'refused', reason: 'invalid' };
    return _dump.openPicker(payload);
  });
  ipcMain.on('companion:workspaceEvent', _onWorkspaceEvent);
  ipcMain.on('companion:attention', _onAttention);
  // EQI-1.1 adaptive popup and one-click event change.
  ipcMain.handle('companion:setView', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false };
    return _setView(payload);
  });
  ipcMain.handle('companion:listEvents', (event) => {
    if (!_isFromPopup(event) || !_dump) return { ok: false, reason: 'invalid' };
    return _dump.listEvents();
  });
  ipcMain.handle('companion:chooseEvent', (event, payload) => {
    if (!_isFromPopup(event) || !_dump) return { state: 'refused', reason: 'invalid' };
    return _dump.chooseEvent(payload);
  });
  // EQI-2 Divide Photos Between Events (every payload validated by eventDumpDivide.js).
  ipcMain.handle('companion:divideCommand', (event, payload) => {
    if (!_isFromPopup(event) || !_divide) return { ok: false, reason: 'invalid' };
    return _divide.command(payload);
  });
  ipcMain.handle('companion:divideEvents', (event, payload) => {
    if (!_isFromPopup(event) || !_divide) return { ok: false, reason: 'invalid' };
    return _divide.events(payload);
  });
  ipcMain.handle('companion:divideAssets', (event, payload) => {
    if (!_isFromPopup(event) || !_divide) return { ok: false, reason: 'invalid' };
    return _divide.assetsOf(payload);
  });
  ipcMain.handle('companion:divideThumbs', (event, payload) => {
    if (!_isFromPopup(event) || !_divide) return { ok: false, reason: 'invalid' };
    return _divide.thumbs(payload);
  });
  ipcMain.handle('companion:divideReview', (event, payload) => {
    if (!_isFromPopup(event) || !_divide) return { ok: false, reason: 'invalid' };
    return _divide.review(payload);
  });
  ipcMain.handle('companion:divideImport', (event, payload) => {
    if (!_isFromPopup(event) || !_divide) return { state: 'refused', reason: 'invalid' };
    return _divide.startImport(payload);
  });
  // EQI-2.1: the operator's answer to an import decision (e.g. a busy archive folder) — popup only.
  ipcMain.handle('companion:importDecision', (event, payload) => {
    if (!_isFromPopup(event) || !_imports) return { ok: false, reason: 'invalid' };
    const p = payload && typeof payload === 'object' ? payload : {};
    if (Object.keys(p).some(k => !['sourceId', 'choice'].includes(k)) || typeof p.sourceId !== 'string' || !SOURCE_ID_RE.test(p.sourceId) || typeof p.choice !== 'string') return { ok: false, reason: 'invalid' };
    return _imports.decide(p.sourceId, p.choice);
  });
  // Eject Card / Source Cleanup / queue — every payload is { sourceId } (plus confirm for cleanup).
  ipcMain.handle('companion:ejectCard', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false, reason: 'invalid' };
    return _ejectCard(payload);
  });
  ipcMain.handle('companion:cleanupReview', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false, reason: 'invalid' };
    return _cleanupReview(payload);
  });
  ipcMain.handle('companion:cleanupRun', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false, reason: 'invalid' };
    return _cleanupRun(payload);
  });
  ipcMain.handle('companion:cleanupCheckAgain', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false, reason: 'invalid' };
    return _cleanupCheckAgain(payload);
  });
  ipcMain.handle('companion:cleanupClose', (event, payload) => {
    if (!_isFromPopup(event)) return { ok: false, reason: 'invalid' };
    const id = _sourceIdOf(payload);
    if (!id) return { ok: false, reason: 'invalid' };
    const c = _cleanups.get(id);
    if (c && c.state === 'running') return { ok: false, reason: 'running' };
    _cleanups.delete(id);
    _pushSnapshot();
    return { ok: true };
  });
  // Parallel imports: pause / resume / cancel ONE card's import — never another card's.
  for (const [channel, fn] of [['companion:importPause', 'pause'], ['companion:importResume', 'resume'], ['companion:importCancel', 'cancel']]) {
    ipcMain.handle(channel, (event, payload) => {
      if (!_isFromPopup(event) || !_imports) return { ok: false, reason: 'invalid' };
      const id = _sourceIdOf(payload);
      return id ? _imports[fn](id) : { ok: false, reason: 'invalid' };
    });
  }
  // The metadata status bar opens the existing Metadata Management (main window) — only when clicked.
  ipcMain.handle('companion:openMetadataManagement', (event) => {
    if (!_isFromPopup(event)) return { ok: false, reason: 'invalid' };
    hidePopup();
    try { _acknowledge(_metadataSummary && _metadataSummary(), _metaAcked); } catch { /* none */ }
    if (_openMetadata) { try { _openMetadata(); } catch { /* the app opens; the operator navigates */ } }
    else if (_openApp) _openApp();
    return { ok: true };
  });
  // An earlier session's batch interrupted without a recovery record: dismissed only by this explicit action.
  ipcMain.handle('companion:dismissRecoveryNotice', async (event, payload) => {
    if (!_isFromPopup(event) || !_dismissRecovery) return { ok: false, reason: 'invalid' };
    const batchId = payload && typeof payload.batchId === 'string' ? payload.batchId : null;
    if (!batchId) return { ok: false, reason: 'invalid' };
    let ok = false;
    try { ok = await _dismissRecovery(batchId); } catch (err) { _log(`[companion] recovery notice not dismissed (${err.code || 'error'})`); }
    _pushSnapshot();
    return { ok };
  });
  ipcMain.handle('companion:cancelQueued', (event, payload) => {
    if (!_isFromPopup(event) || !_imports) return { ok: false, reason: 'invalid' };
    const id = _sourceIdOf(payload);
    return id ? _imports.cancelQueued(id, 'cancelled') : { ok: false, reason: 'invalid' };
  });
  ipcMain.handle('companion:quit', (event) => {
    if (!_isFromPopup(event)) return { ok: false };
    hidePopup();
    // Normal quit path: main.js's before-quit guard and will-quit cleanup still run.
    setImmediate(() => app.quit());
    return { ok: true };
  });
}

function _sourceIdOf(payload, extra = []) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (Object.keys(p).some(k => !['sourceId', ...extra].includes(k))) return null;
  return typeof p.sourceId === 'string' && SOURCE_ID_RE.test(p.sourceId) ? p.sourceId : null;
}

/** The volume identity of a card as it was selected/assessed (device id), or now if it was never assessed. */
async function _volumeDevOf(card) {
  const job = _assessor ? _assessor.get(card.sourceId) : null;
  if (job && job.identity && Number.isFinite(job.identity.dev)) return job.identity.dev;
  const st = await _statMount(card.mountpoint);
  return st ? st.dev : null;
}

/**
 * Eject Card: ONLY the selected attachment (sourceId → its mount point and volume identity). The card's
 * read-only assessment is stopped first; imports, queued imports and cleanup refuse (sourceIoRegistry).
 * Background metadata for the card's earlier imports never blocks ejection and is never cancelled.
 */
async function _ejectCard(payload) {
  const sourceId = _sourceIdOf(payload);
  if (!sourceId) return { ok: false, state: 'refused', code: 'invalid' };
  const card = _attachedCard(sourceId);
  if (!card) return { ok: false, state: 'refused', code: 'not-mounted', message: 'The card is no longer mounted' };
  if (!_ejector) return { ok: false, state: 'refused', code: 'unsupported' };
  const cur = _ejects.get(sourceId);
  if (cur && cur.state === 'ejecting') return { ok: false, state: 'refused', code: 'in-progress', message: 'Ejecting…' };
  const c = _cleanups.get(sourceId);
  if (c && c.state === 'running') return _ejectResult(sourceId, card, { ok: false, state: 'refused', code: 'cleanup-running', message: 'Cannot Eject — Cleanup in Progress' });
  const volumeDev = await _volumeDevOf(card);
  const pre = await _ejector.check({ mountpoint: card.mountpoint, volumeDev });
  if (!pre.ok) return _ejectResult(sourceId, card, { ok: false, state: 'refused', code: pre.code, message: pre.message });
  _ejects.set(sourceId, { state: 'ejecting', message: 'Ejecting…', at: Date.now() });
  _pushSnapshot();
  if (_assessor) await _assessor.quiesce(sourceId);
  const res = await _ejector.eject({ mountpoint: card.mountpoint, volumeDev });
  _log(`[companion] eject ${res.ok ? res.state : `${res.state}:${res.code}`}`);
  if (!res.ok && _assessor) _assessor.resume(card);
  return _ejectResult(sourceId, card, res);
}

function _ejectResult(sourceId, card, res) {
  if (res.ok) {
    _ejects.delete(sourceId);
    _cleanups.delete(sourceId);
    _ejectNotices = [..._ejectNotices.filter(n => Date.now() - n.at < EJECT_NOTICE_MS), { label: card.label, state: res.state, message: res.message || 'Safe to Remove', at: Date.now() }].slice(-6);
    if (_monitor && typeof _monitor.pollNow === 'function') _monitor.pollNow();   // the card leaves the list now, not at the next poll
  } else {
    _ejects.set(sourceId, { state: res.state, message: res.message || 'Ejection Failed', at: Date.now() });
  }
  _pushSnapshot();
  return res;
}

/** Path-free review shape for the popup: counts and excluded reasons (grouped), never file paths. */
function _groupReasons(list) {
  const m = new Map();
  for (const f of list || []) m.set(f.reason, (m.get(f.reason) || 0) + 1);
  return [...m.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 8);
}

/**
 * Companion Source Cleanup — review. The SAME EQI-4 engine as the main window (evidence, per-asset
 * verification against the archive copy, recoverable Trash, journal). Scoped to this one attachment.
 */
async function _cleanupReview(payload) {
  const sourceId = _sourceIdOf(payload);
  if (!sourceId || !_cleanup) return { ok: false, reason: 'invalid' };
  const card = _attachedCard(sourceId);
  if (!card) return { ok: false, reason: 'source-detached' };
  const cur = _cleanups.get(sourceId);
  if (cur && (cur.state === 'reviewing' || cur.state === 'running')) return { ok: false, reason: 'busy' };
  const volumeDev = await _volumeDevOf(card);
  const entry = { state: 'reviewing', mountpoint: card.mountpoint, volumeDev, progress: null, at: Date.now(), label: card.label || 'Memory card' };
  _cleanups.set(sourceId, entry);
  _pushSnapshot();
  let r;
  try {
    r = await _cleanup.review(card.mountpoint, { sourceLabel: card.label, separateMethods: true, onProgress: (p) => { entry.progress = { done: p.done, total: p.total }; _pushSnapshot(); } });
  } catch {
    r = { ok: false, blockers: ['The card could not be reviewed.'] };
  }
  if (_cleanups.get(sourceId) !== entry) return { ok: false, reason: 'source-detached' };
  if (!r || !r.ok) {
    Object.assign(entry, { state: 'refused', blockers: (r && r.blockers) || ['The card could not be reviewed.'], counts: null });
  } else {
    Object.assign(entry, {
      state: 'review', reviewId: r.reviewId, blockers: r.blockers || [], counts: r.counts, fsType: r.source && r.source.fsType,
      reasons: _groupReasons(r.excluded), verified: { bytes: r.counts.verifiedBytes, image: r.counts.verifiedImage },
      breakdown: r.breakdown || null,
      trash: { ok: !!(r.capability && r.capability.ok), reason: (r.capability && r.capability.reason) || null },
      remove: { ok: !!(r.deleteCapability && r.deleteCapability.ok), reason: (r.deleteCapability && r.deleteCapability.reason) || null },
    });
  }
  entry.progress = null;
  _pushSnapshot();
  return { ok: !!(r && r.ok) };
}

/** Companion Source Cleanup — run, only with the operator's explicit confirmation, on the reviewed attachment. */
async function _cleanupRun(payload) {
  const sourceId = _sourceIdOf(payload, ['confirm', 'method', 'confirmDelete']);
  if (!sourceId || !_cleanup || !payload || payload.confirm !== true) return { ok: false, reason: 'invalid' };
  // Move to Trash unless the operator chose — and confirmed — Delete Permanently. Never a fallback.
  const method = payload.method === undefined ? 'trash' : payload.method;
  if (method !== 'trash' && method !== 'delete') return { ok: false, reason: 'invalid' };
  if (method === 'delete' && payload.confirmDelete !== true) return { ok: false, reason: 'invalid' };
  const entry = _cleanups.get(sourceId);
  if (!entry || entry.state !== 'review' || !entry.reviewId) return { ok: false, reason: 'no-review' };
  const card = _attachedCard(sourceId);
  if (!card || card.mountpoint !== entry.mountpoint) return { ok: false, reason: 'source-detached' };
  if ((await _volumeDevOf(card)) !== entry.volumeDev) return { ok: false, reason: 'source-changed' };
  if (entry.blockers && entry.blockers.length) return { ok: false, reason: 'blocked' };
  if (method === 'trash' && entry.trash && !entry.trash.ok) return { ok: false, reason: 'blocked' };
  if (method === 'delete' && !(entry.remove && entry.remove.ok)) return { ok: false, reason: 'blocked' };
  entry.state = 'running';
  entry.method = method;
  entry.progress = { done: 0, total: entry.counts ? entry.counts.eligibleFiles : 0 };
  _pushSnapshot();
  let r;
  try {
    r = await _cleanup.run(entry.reviewId, { method, confirmDelete: method === 'delete' && payload.confirmDelete === true, onProgress: (p) => {
      entry.progress = { done: p.done, total: p.total, trashed: p.trashed, removed: p.removed, bytes: p.bytes, bytesTotal: p.bytesTotal,
        kept: p.kept, failed: p.failed, unconfirmed: p.unconfirmed, elapsedMs: p.elapsedMs, status: p.status, method: p.method };
      _pushSnapshot();
    } });
  } catch {
    r = { ok: false, blockers: ['Cleanup stopped unexpectedly — review the card again.'] };
  }
  entry.reviewId = null;
  if (r && r.ok) Object.assign(entry, { state: 'done', runId: r.id, summary: r.summary, elapsedMs: r.elapsedMs || null, kept: _keptReasons(r.files), failures: _keptReasons(r.files, 'failed'), progress: null });
  else Object.assign(entry, { state: 'refused', blockers: (r && r.blockers) || ['Cleanup did not run.'], progress: null });
  // The card's contents changed: list it afresh now (not at the next card change).
  if (r && r.ok && _assessor && typeof _assessor.refresh === 'function') { try { _assessor.refresh(sourceId); } catch { /* next poll */ } }
  _pushSnapshot();
  return { ok: !!(r && r.ok), summary: r && r.summary };
}

/** "Check again": looks for this card's unconfirmed Trash moves once more (by content). Never moves anything. */
async function _cleanupCheckAgain(payload) {
  const sourceId = _sourceIdOf(payload);
  if (!sourceId || !_cleanup || typeof _cleanup.checkAgain !== 'function') return { ok: false, reason: 'invalid' };
  const entry = _cleanups.get(sourceId);
  if (!entry || entry.state !== 'done' || !entry.runId || entry.checking) return { ok: false, reason: 'no-run' };
  entry.checking = true; _pushSnapshot();
  let r;
  try { r = await _cleanup.checkAgain(entry.runId); } catch { r = { ok: false }; }
  entry.checking = false;
  if (r && r.ok && _cleanups.get(sourceId) === entry) entry.summary = r.summary;
  _pushSnapshot();
  return { ok: !!(r && r.ok), summary: r && r.summary };
}

/**
 * Why files stayed on the card, grouped: [{ reason, count }] (reason text only — never a path), most frequent first.
 * @param {Array<{ state: string, error: string|null }>} files
 * @param {string} [state]  'not-removed' (kept) or 'failed' (the move / deletion was refused)
 */
function _keptReasons(files, state = 'not-removed') {
  const by = new Map();
  for (const f of files || []) {
    if (!f || f.state !== state) continue;
    const reason = String(f.error || 'Not verified at cleanup time').replace(/^Not verified at cleanup time: /, '');
    by.set(reason, (by.get(reason) || 0) + 1);
  }
  return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count }));
}

/** The main window's active-event report — accepted only from the main window itself. */
function _onWorkspaceEvent(event, info) {
  const main = windowRegistry.getMainWindow();
  if (!_dump || !main || main.isDestroyed() || event.sender !== main.webContents) return;
  _dump.onWorkspaceEvent(info);
}

/**
 * A Dump import running in the (hidden) main window needs the operator — e.g. the existing
 * busy-archive dialog. Bring AutoIngest forward so that dialog is never hidden behind other apps.
 * Accepted only from the main window.
 */
function _onAttention(event) {
  const main = windowRegistry.getMainWindow();
  if (!main || main.isDestroyed() || event.sender !== main.webContents) return;
  hidePopup();
  if (_openApp) _openApp();
}

/** @param {unknown} payload  { mode: 'compact'|'expanded', sourceId? } from the popup */
function _setView(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (Object.keys(p).some(k => !['mode', 'sourceId'].includes(k))) return { ok: false, reason: 'invalid' };
  if (p.mode === 'compact') {
    _view = { mode: 'compact', sourceId: null };
  } else if (p.mode === 'expanded' && typeof p.sourceId === 'string' && SOURCE_ID_RE.test(p.sourceId) && _attachedCard(p.sourceId)) {
    _view = { mode: 'expanded', sourceId: p.sourceId };
    if (_dump) _dump.setOptions({ sourceId: p.sourceId, mode: 'dump' });
  } else if (p.mode === 'divide' && typeof p.sourceId === 'string' && SOURCE_ID_RE.test(p.sourceId) && _attachedCard(p.sourceId) && _divide) {
    // EQI-2: only on the operator's explicit "Divide Photos Between Events" (never automatic).
    const opened = _divide.open(p.sourceId);
    if (!opened.ok) return opened;
    _view = { mode: 'divide', sourceId: p.sourceId };
  } else {
    return { ok: false, reason: 'invalid' };
  }
  _resizePopup();
  _pushSnapshot();
  return { ok: true };
}

function _unregisterIpc() {
  if (!_ipcRegistered) return;
  for (const ch of IPC_HANDLE_CHANNELS) ipcMain.removeHandler(ch);
  ipcMain.removeListener('companion:workspaceEvent', _onWorkspaceEvent);
  ipcMain.removeListener('companion:attention', _onAttention);
  _ipcRegistered = false;
}

function _createPopup() {
  const { width, height } = _popupGeometry();
  const win = new BrowserWindow({
    width,
    height,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // An automatically shown popup is not focused; let the first click act on it (macOS).
    acceptFirstMouse: true,
    backgroundColor: '#0b0f1a',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  windowRegistry.registerAuxiliary(win);
  win.setMenu(null);
  // The popup only ever shows its own bundled page.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Once the operator interacts with an automatically shown popup it behaves like a
  // clicked-open one: it stays until dismissed or blurred.
  win.on('focus', () => { if (_popup === win) _clearAutoDismiss(); });
  win.on('blur', () => {
    // A popup already closing (destroy pending) must not close its successor.
    if (_popup !== win) return;
    _lastBlurCloseAt = Date.now();
    hidePopup();
  });
  win.on('closed', () => { if (_popup === win) _popup = null; });
  win.loadFile(RENDERER_HTML);
  return win;
}

/**
 * Size and position for the current presentation, anchored under the menu-bar icon (above the
 * taskbar icon on Windows) on the display that holds it, fitted to that display's work area.
 */
function _popupGeometry() {
  const fallback = computePopupSize(_view.mode, { width: 1440, height: 900 });
  if (!_tray) return { ...fallback, x: undefined, y: undefined };
  const trayBounds = resolveTrayAnchor({
    trayBounds: _tray.getBounds(),
    displays: screen.getAllDisplays(),
    primary: screen.getPrimaryDisplay(),
    platform: process.platform,
  });
  const { workArea } = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y });
  const { width, height } = computePopupSize(_view.mode, workArea);
  const { x, y } = computePopupPosition({ trayBounds, workArea, platform: process.platform, width, height });
  return { x, y, width, height };
}

function _positionPopup(win) {
  if (!_tray) return;
  const { x, y, width, height } = _popupGeometry();
  win.setBounds({ x, y, width, height }, false);
}

/** Re-fits the open popup to the current presentation (compact ↔ expanded) or a display change. */
function _resizePopup() {
  if (_popup && !_popup.isDestroyed()) _positionPopup(_popup);
}

/**
 * Runs a native show/focus call on the popup. On macOS those calls can pump a nested
 * run loop, so hidePopup() (tray click, blur, IPC) may run INSIDE them. The window is
 * marked as "in a native call" so a hide requested meanwhile only detaches it; the
 * destroy happens after the native call has returned (see _destroyPopupLater).
 */
function _nativeShow(win, fn) {
  _inNativeShow.add(win);
  try {
    fn();
  } catch (err) {
    _log(`[companion] popup show failed: ${err && err.message}`);
  } finally {
    _inNativeShow.delete(win);
  }
  if (_popup !== win) _destroyPopupLater(win); // hidden while the native call ran
}

/**
 * Never destroy the popup synchronously: destroying an NSWindow while AppKit is still
 * ordering or focusing it crashed the main process (SIGTRAP) under stress, and the
 * pending JS continuation then threw "Object has been destroyed".
 */
function _destroyPopupLater(win) {
  setImmediate(() => {
    if (win.isDestroyed() || _inNativeShow.has(win)) return; // _nativeShow retries on return
    win.destroy();
  });
}

/**
 * @param {{ inactive?: boolean }} [opts]  inactive: show without taking focus (automatic
 *   popup) and hide again after AUTO_POPUP_DISMISS_MS unless the operator interacts.
 */
function showPopup({ inactive = false } = {}) {
  if (_popup && !_popup.isDestroyed()) {
    if (inactive) return; // already open: it updates in place, never steals focus
    const existing = _popup;
    _clearAutoDismiss();
    _nativeShow(existing, () => existing.focus());
    return;
  }
  _popup = _createPopup();
  _popupOpenCount++;
  const win = _popup;
  win.once('ready-to-show', () => {
    if (_popup !== win || win.isDestroyed()) return;
    _positionPopup(win);
    _nativeShow(win, () => {
      if (inactive) {
        win.showInactive();
        if (_popup === win && !win.isDestroyed()) _startAutoDismiss(win);
        return;
      }
      win.show();
      if (_popup === win && !win.isDestroyed()) win.focus();
    });
  });
}

function _startAutoDismiss(win) {
  _clearAutoDismiss();
  _autoDismissTimer = setTimeout(() => {
    _autoDismissTimer = null;
    if (_popup === win && !win.isDestroyed() && !win.isFocused()) hidePopup();
  }, AUTO_POPUP_DISMISS_MS);
}

function _clearAutoDismiss() {
  if (_autoDismissTimer) { clearTimeout(_autoDismissTimer); _autoDismissTimer = null; }
}

function _attachedCard(sourceId) {
  const latest = _monitor ? _monitor.getLatest() : null;
  return ((latest && latest.cards) || []).find(c => c.sourceId === sourceId) || null;
}

/** @param {unknown} payload  { sourceId, date, untilTime? } from the popup (untrusted) */
function _selectDate(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const keys = Object.keys(p);
  if (keys.some(k => !['sourceId', 'date', 'untilTime'].includes(k))) return { ok: false, reason: 'invalid' };
  if (typeof p.sourceId !== 'string' || !SOURCE_ID_RE.test(p.sourceId)) return { ok: false, reason: 'invalid' };
  const view = _assessmentView(p.sourceId);
  if (!view || !view.summary) return { ok: false, reason: 'assessment-unavailable' };
  if (!view.summary.options.some(o => o.date === p.date)) return { ok: false, reason: 'invalid' };
  if (p.untilTime != null && !view.summary.afterMidnightOptions.includes(p.untilTime)) return { ok: false, reason: 'invalid' };
  _selections.set(p.sourceId, normalizeSelection({ date: p.date, untilTime: p.untilTime }, view.summary.today));
  if (_ops.get(p.sourceId) && _ops.get(p.sourceId).state !== 'pending') _ops.delete(p.sourceId);
  _pushSnapshot();
  return { ok: true };
}

function _recordOp(op) {
  _ops.set(op.sourceId, { ...op, at: Date.now() });
  _pushSnapshot();
}

/**
 * Review in the existing workspace. 'selected': open the card with the chosen date's
 * files selected; 'card': open the whole card (earlier files included), no selection.
 * One handoff at a time: a click while one is pending (or still starting) is answered
 * with the pending operation and starts nothing.
 * @param {unknown} payload  { sourceId } from the popup (untrusted)
 * @param {'selected'|'card'} mode
 * @returns {Promise<object>} the operation's terminal state (or the pending one)
 */
async function _review(payload, mode) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (Object.keys(p).some(k => k !== 'sourceId') || typeof p.sourceId !== 'string' || !SOURCE_ID_RE.test(p.sourceId)) {
    return { state: 'refused', reason: 'invalid' };
  }
  const active = _handoff && _handoff.getActive();
  if (_reviewStarting || active) return active || { state: 'pending', reason: 'handoff-in-progress' };
  const { sourceId } = p;
  const refuse = (reason) => {
    const op = { sourceId, state: 'refused', reason, selected: 0 };
    _recordOp(op);
    return op;
  };
  _reviewStarting = true;
  _pushSnapshot();
  let started;
  try {
    const card = _attachedCard(sourceId);
    if (!card) return refuse('source-detached');
    if (operatorActivity.isBusy()) return refuse('busy');
    let selectPaths = null;
    if (mode === 'selected') {
      const job = _assessor ? await _assessor.verify(sourceId) : null;
      if (!job || !_attachedCard(sourceId)) return refuse('assessment-unavailable');
      selectPaths = filesForSelection(job.records, normalizeSelection(_selections.get(sourceId), localDateString(new Date())));
      if (selectPaths.length === 0) return refuse('nothing-selected');
    }
    hidePopup(); // the main window is about to take focus
    started = _handoff.openSource({ sourceId, mountpoint: card.mountpoint, label: card.label, selectPaths });
  } finally {
    _reviewStarting = false;
  }
  _recordOp(started.operation);
  const final = await started.done;
  // Explain anything but success where the operator asked (the main window has focus).
  if (final.state !== 'completed' && _tray && _attachedCard(sourceId)) showPopup({ inactive: true });
  return final;
}

function _statMount(mountpoint) {
  return fs.promises.stat(mountpoint).then(st => ({ dev: st.dev, ino: st.ino }), () => null);
}

/** Every card id seen this session (EQI-2.1: a removed card is cleaned up even if it only ever used Event Dump or Divide). */
const _seenSourceIds = new Set();

function _onPoll(latest) {
  const ids = new Set(((latest && latest.cards) || []).map(c => c.sourceId));
  for (const id of ids) _seenSourceIds.add(id);
  for (const id of new Set([..._selections.keys(), ..._ops.keys(), ..._seenSourceIds])) {
    if (ids.has(id)) continue;
    // A removed card ends any handoff still opening it; its state is forgotten.
    if (_handoff) _handoff.cancelForSource(id, 'source-detached');
    _selections.delete(id);
    _ops.delete(id);
    if (_dump) _dump.forget(id);
    if (_divide) _divide.forget(id);
    if (!(_cleanups.get(id) && _cleanups.get(id).state === 'running')) _cleanups.delete(id);
    _ejects.delete(id);
    if (_view.sourceId === id) { _view = { mode: 'compact', sourceId: null }; _resizePopup(); }
    _seenSourceIds.delete(id);
  }
  if (_assessor) _assessor.sync(latest && latest.cards);
  _pushSnapshot();
  _maybeAutoOpen(latest);
}

/** True while an import/sync/transfer/checksum or a native dialog is in flight, or an AutoIngest window has focus. */
function _isOperatorBusy() {
  if (operatorActivity.isBusy()) return true;
  const focused = BrowserWindow.getFocusedWindow();
  return !!focused && !focused.isDestroyed() && !windowRegistry.isAuxiliary(focused);
}

/**
 * Opens the popup once per genuine new camera-card connection (a new attachment
 * sourceId). Repeated polls of the same card, cards present at startup, and cards seen
 * while the operator is busy never open it; a dismissed popup is not reopened until a
 * further card is connected.
 */
function _maybeAutoOpen(latest) {
  if (!_autoOpen) return;
  const fresh = _autoOpen.observe(latest && latest.cards);
  if (fresh.length === 0) return;
  if (_popup && !_popup.isDestroyed()) return; // already showing; the snapshot push updates it
  if (_isOperatorBusy()) {
    _autoOpenSuppressedCount++;
    _log(`[companion] card connected; automatic popup suppressed (operator busy: ${operatorActivity.activeKinds().join(',') || 'app window focused'})`);
    return;
  }
  _autoOpenCount++;
  _log(`[companion] card connected; showing popup (${fresh.length} new)`);
  showPopup({ inactive: true });
}

/**
 * Closes the popup (on-demand lifecycle: a hidden popup holds no renderer). The popup
 * is detached at once — it stops counting as open and its IPC is rejected — and is
 * destroyed on the next turn of the event loop.
 */
function hidePopup() {
  _clearAutoDismiss();
  const win = _popup;
  _popup = null;
  if (win && !win.isDestroyed()) _destroyPopupLater(win);
}

function togglePopup() {
  if (_popup && !_popup.isDestroyed()) { hidePopup(); return; }
  if (Date.now() - _lastBlurCloseAt < BLUR_TOGGLE_GUARD_MS) return;
  showPopup();
}

function _contextMenu() {
  return Menu.buildFromTemplate([
    { label: 'Open AutoIngest', click: () => { hidePopup(); if (_openApp) _openApp(); } },
    { type: 'separator' },
    { label: 'Quit AutoIngest', click: () => { hidePopup(); app.quit(); } },
  ]);
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./sourceMonitorService').createSourceMonitor>} opts.monitor
 * @param {() => void} opts.openApp  focus/restore the main window or reopen it via splash
 * @param {(msg: string) => void} [opts.log]
 */
/**
 * @param {object} [opts.importDeps]  EQI-2.1 main-process import pieces from main.js: commit, readEventJson,
 *        ensureLocalMirror, updateEventJson, checkLocks, clearSelfStaleLock, appendSyncJob, activeUser,
 *        resolveEvent, persistLastEvent, lastEvent
 */
function init({ monitor, openApp, openMetadata = null, metadataSummary = null, dismissRecoveryNotice = null, log, isImported = () => false, listPhotographers = () => [], scanEvents = null, registryForSuggestions = null, onRegistryChange = null, archiveStatus = null, journalDir = null, importDeps = null, sourceIo = null, ejector = null, cleanup = null }) {
  if (_tray) return;
  _monitor = monitor;
  _sourceIo = sourceIo;
  _ejector = ejector;
  _cleanup = cleanup;
  if (_sourceIo && _sourceIo.onChange) _sourceIo.onChange(() => _pushSnapshot());
  _listPhotographers = listPhotographers;
  _registryForSuggestions = registryForSuggestions;
  // CAM-001: the registry becoming ready (or failing) re-renders every card's suggestion at once.
  if (onRegistryChange) { try { onRegistryChange(() => _pushSnapshot()); } catch { /* suggestions stay on the poll */ } }
  _openApp = openApp;
  _openMetadata = openMetadata;
  _metadataSummary = metadataSummary;
  _dismissRecovery = typeof dismissRecoveryNotice === 'function' ? dismissRecoveryNotice : null;
  // The bar follows the queue while metadata is written, even when no menu-bar import reports progress.
  if (_metadataSummary && !_metaPoll) {
    let last = '';
    _metaPoll = setInterval(() => {
      if (!_popup || _popup.isDestroyed() || !_popup.isVisible()) return;
      const v = JSON.stringify(_metadataView());
      if (v !== last) { last = v; _pushSnapshot(); }
    }, META_POLL_MS);
    if (_metaPoll.unref) _metaPoll.unref();
  }
  if (log) _log = log;

  _registerIpc();
  _tray = new Tray(_trayImage());
  _tray.setToolTip(TOOLTIP);
  _tray.on('click', () => togglePopup());
  if (process.platform !== 'darwin') {
    _tray.on('right-click', () => { hidePopup(); _tray.popUpContextMenu(_contextMenu()); });
  }

  _autoOpen = createAutoOpenTracker();
  _assessor = createCardAssessor({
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
    // RC.14 hotfix: card discovery continues while another card imports (menu bar or main window) and while a
    // Local First sync runs — reads are batched now (one ExifTool task per 100 files) and read-only. Only bulk
    // archive work (a transfer export/import, a checksum run) still pauses it.
    isPaused: () => operatorActivity.activeKinds().some(k => k === 'transfer' || k === 'checksum'),
    onChange: _pushSnapshot,
    log: _log,
  });
  _handoff = createWorkspaceHandoff({
    ipcMain,
    getMainWindow: () => windowRegistry.getMainWindow(),
    openApp: () => { if (_openApp) _openApp(); },
    isBusy: () => operatorActivity.isBusy(),
    onChange: _recordOp,
    log: _log,
  });
  _handoff.register();
  const imp = importDeps || {};
  const statSize = (p) => fs.promises.stat(p).then(st => (st.isFile() ? st.size : null), () => null);
  _imports = createCompanionImportService({
    commit: imp.commit,
    readEventJson: imp.readEventJson,
    ensureLocalMirror: imp.ensureLocalMirror,
    updateEventJson: imp.updateEventJson,
    checkLocks: imp.checkLocks,
    clearSelfStaleLock: imp.clearSelfStaleLock,
    archiveStatus: archiveStatus || (async () => ({})),
    appendSyncJob: imp.appendSyncJob,
    activeUser: imp.activeUser || (() => null),
    dirExists: (p) => fs.promises.stat(p).then(st => st.isDirectory(), () => false),
    statSize,
    track: (kind, fn) => operatorActivity.wrap(kind, fn),
    createControl: imp.createControl,
    statusAfterFailure: imp.statusAfterFailure,
    writeStatusAfterFailure: imp.writeStatusAfterFailure,
    onChange: _pushSnapshot,
    log: _log,
    sourceIo: _sourceIo || undefined,
    // A queued card starts when no other import/sync/transfer/checksum is in flight (dialogs do not count).
    // Other menu-bar imports do not count: up to two cards copy at once (the service's own limit).
    canStart: () => !operatorActivity.activeKinds().some(k => k !== 'dialog' && k !== MENU_BAR_IMPORT),
    // The queued job's card must still be the planned attachment, with the same volume identity.
    verifySource: async (plan) => {
      const card = _attachedCard(plan.sourceId);
      if (!card || !plan.source || card.mountpoint !== plan.source.path) return 'source-detached';
      // Never read a card while Source Cleanup is moving its files to the Trash.
      if (_sourceIo && _sourceIo.activeFor(card.mountpoint).includes('cleanup')) return 'cleanup-running';
      if (Number.isFinite(plan.source.volumeDev)) {
        const st = await _statMount(card.mountpoint);
        if (!st || st.dev !== plan.source.volumeDev) return 'source-changed';
      }
      return null;
    },
  });
  _creator = createEventCreatorWindow({ BrowserWindow, ipcMain, windowRegistry, log: _log });
  _creator.register();
  _dump = createEventDumpController({
    importService: _imports,
    resolveEvent: imp.resolveEvent || (async () => null),
    persistLastEvent: imp.persistLastEvent || null,
    openEventCreator: () => {
      hidePopup();
      return _creator.open();
    },
    getCard: _attachedCard,
    verifyJob: (sourceId) => (_assessor ? _assessor.verify(sourceId) : null),
    classify: (evidence, selection) => classify(evidence, selection),
    selectionFor: (sourceId) => normalizeSelection(_selections.get(sourceId), localDateString(new Date())),
    isImported,
    listPhotographers,
    scanEvents,
    isBusy: () => operatorActivity.isBusy(),
    pushSnapshot: _pushSnapshot,
    showPopup: (opts) => { if (_tray) showPopup(opts); },
    hidePopup: () => hidePopup(),
    log: _log,
    onActiveEvent: (ev, pickerClosed) => { if (_divide) _divide.onActiveEvent(ev, pickerClosed); },
  });
  _divide = createDivideController({
    importService: _imports,
    getCard: _attachedCard,
    peekJob: (sourceId) => (_assessor ? _assessor.get(sourceId) : null),
    verifyJob: (sourceId) => (_assessor ? _assessor.verify(sourceId) : null),
    isImported,
    listPhotographers,
    scanEvents: scanEvents || (async () => []),
    cameras: (job) => divideSupport.cameraGrouping(job, _cameraKey),
    selectedDate: (sourceId) => normalizeSelection(_selections.get(sourceId), localDateString(new Date())).date,
    getActiveEvent: () => (_dump ? _dump.activeEvent() : null),
    cardPhotographer: (sourceId) => (_dump ? _dump.photographerOf(sourceId) : null),
    openPicker: (mode) => (_dump ? _dump.openPicker({ mode }) : Promise.resolve({ state: 'refused', reason: 'unavailable' })),
    archiveStatus,
    statSize,
    makeThumb: divideSupport.thumbnail,
    journal: journalDir ? divideSupport.journalWriter(journalDir, (m) => _log(m)) : null,
    isBusy: () => operatorActivity.isBusy(),
    pushSnapshot: _pushSnapshot,
    showPopup: (opts) => { if (_tray) showPopup(opts); },
    log: _log,
  });
  // EQI-2.1: with no main window yet, the destination starts at AutoIngest's last event.
  if (imp.lastEvent) { Promise.resolve().then(() => imp.lastEvent()).then((ref) => _dump && _dump.seed(ref)).catch(() => {}); }
  _unsubscribe = _monitor.subscribe(_onPoll);
  _monitor.acquire(MONITOR_CONSUMER);
  // Display added/removed/resized (external monitor, resolution change): keep the open popup
  // inside the work area under the menu-bar icon.
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, _resizePopup);
  _log('[companion] tray started');
}

/**
 * AI-FEAT-063 Q4c: completed Q2/Q3 assessment records for committed import files. A record is
 * returned only when its job is complete, the volume identity (dev/ino) still matches the one
 * assessed, and the recorded size equals the committed size — a path alone is never trusted.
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

/** Idempotent; safe to call from will-quit. */
function shutdown() {
  hidePopup();
  if (_unsubscribe) { _unsubscribe(); _unsubscribe = null; }
  _autoOpen = null;
  if (_assessor) { _assessor.shutdown(); _assessor = null; }
  if (_handoff) { _handoff.unregister(); _handoff = null; }
  _dump = null;
  _divide = null;
  _imports = null;
  if (_creator) { _creator.unregister(); _creator = null; }
  _view = { mode: 'compact', sourceId: null };
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.removeListener(ev, _resizePopup);
  _selections.clear();
  _ops.clear();
  _ejects.clear();
  _cleanups.clear();
  _ejectNotices = [];
  _sourceIo = null; _ejector = null; _cleanup = null;
  if (_metaPoll) { clearInterval(_metaPoll); _metaPoll = null; }
  _metadataSummary = null; _dismissRecovery = null; _metaAcked.clear();
  _reviewStarting = false;
  if (_monitor) { _monitor.release(MONITOR_CONSUMER); _monitor = null; }
  _unregisterIpc();
  if (_tray) {
    if (!_tray.isDestroyed()) _tray.destroy();
    _tray = null;
    _log('[companion] tray stopped');
  }
}

/** Test/diagnostic view of the companion's own state (no paths). */
function getDiagnostics() {
  return {
    trayActive: !!_tray && !_tray.isDestroyed(),
    trayBounds: _tray && !_tray.isDestroyed() ? _tray.getBounds() : null,
    popupOpen: !!_popup && !_popup.isDestroyed(),
    popupOpenCount: _popupOpenCount,
    popupFocused: !!_popup && !_popup.isDestroyed() && _popup.isFocused(),
    autoOpenCount: _autoOpenCount,
    autoOpenSuppressedCount: _autoOpenSuppressedCount,
    autoDismissPending: !!_autoDismissTimer,
    ipcRegistered: _ipcRegistered,
    monitor: _monitor ? _monitor.getDiagnostics() : null,
    assessment: _assessor ? _assessor.getDiagnostics() : null,
    handoff: _handoff ? _handoff.getDiagnostics() : null,
    snapshot: _monitor ? _snapshot() : null,
  };
}

/** EQI-2.1: true while a companion Event Dump import runs (main.js refuses a concurrent workspace import). */
function isImportRunning() { return !!(_imports && _imports.isRunning()); }
/** Copy progress tap (main.js importFileJobs). The companion's own imports observe the engine through
 *  their transaction hooks; this stays as a stable observation point and does nothing itself. */
function notifyImportProgress(progress) { void progress; }

module.exports = { init, shutdown, showPopup, hidePopup, togglePopup, getDiagnostics, findAssessedRecords, isImportRunning, notifyImportProgress, photographerSuggestionForSource,
  _test: { metadataView: _viewOf, acknowledge: _acknowledge } };

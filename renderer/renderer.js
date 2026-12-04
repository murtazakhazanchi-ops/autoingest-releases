/**
 * renderer.js — UI logic only.
 * Uses window.api (contextBridge). No require(), no Node, no Electron.
 *
 * Performance architecture (this update):
 *  - tileMap: Map<path, HTMLElement> built once per render, used for all O(1) lookups
 *  - Event delegation: ALL tile clicks/changes handled by ONE delegated listener on #fileGrid
 *  - No re-render on: selection toggle, dest change (only class sync), post-import (only class sync)
 *  - Full re-render ONLY on: folder change, sort change, view mode change, initial load
 *  - Scroll listener gates thumbnail work; selection/import stay scroll-independent
 *  - loading="lazy" on all <img> thumbnails
 *  - contain: content on tiles to isolate paint/layout
 */

'use strict';

// ── Platform detection (frameless window) ─────────────────────────────────────
if (navigator.platform.startsWith('Mac')) document.body.classList.add('is-mac');

// ════════════════════════════════════════════════════════════════
// THEME SYSTEM
// ════════════════════════════════════════════════════════════════

function getEffectiveTheme() {
  const pref = localStorage.getItem('theme') || 'auto';
  if (pref === 'auto') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return pref;
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', getEffectiveTheme());
}

function setThemePref(pref) {
  localStorage.setItem('theme', pref);
  applyTheme();
  document.querySelectorAll('.settings-theme-radio').forEach(r => {
    r.checked = r.value === pref;
  });
}

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if ((localStorage.getItem('theme') || 'auto') === 'auto') applyTheme();
});

// ── Update channel (Part 9) — Stable/Preview opt-in ─────────────────────────
// Deliberately its own class (.settings-channel-radio), not
// .settings-theme-radio: the generic theme-radio selectors below sweep up
// every element sharing that class and would otherwise misinterpret this
// group's "stable"/"preview" values as a theme preference.
async function _loadUpdateChannelSetting() {
  let channel = 'stable';
  try { channel = (await window.api.getUpdateChannel?.()) || 'stable'; } catch {}
  document.querySelectorAll('.settings-channel-radio').forEach(r => { r.checked = r.value === channel; });
}

document.querySelectorAll('.settings-channel-radio').forEach(r => {
  r.addEventListener('change', () => {
    window.api.setUpdateChannel?.(r.value).catch(() => {});
  });
});

// Settings modal open
document.getElementById('settingsBtn')?.addEventListener('click', () => {
  const pref = localStorage.getItem('theme') || 'auto';
  document.querySelectorAll('.settings-theme-radio').forEach(r => { r.checked = r.value === pref; });
  document.getElementById('settingsModal').classList.add('visible');
  _rtLoadSettings();
  _loadUpdateChannelSetting();
});

// Settings modal close
document.getElementById('settingsClose')?.addEventListener('click', () => {
  _rtSaveSettings();
  document.getElementById('settingsModal').classList.remove('visible');
});

// Radio changes (theme only — checkbox for rtEnabled handled separately)
document.querySelectorAll('.settings-theme-radio').forEach(r => {
  if (r.type === 'radio') r.addEventListener('change', () => setThemePref(r.value));
});

// Click-outside dismiss
document.getElementById('settingsModal')?.addEventListener('click', e => {
  if (e.target === e.currentTarget) {
    _rtSaveSettings();
    e.currentTarget.classList.remove('visible');
  }
});

// ── Realtime Server settings ──────────────────────────────────────────────────

async function _rtLoadSettings() {
  const [s, identity, activeUser] = await Promise.all([
    window.api?.getRealtimeSettings?.()?.catch(() => null)  ?? null,
    window.api?.getDeviceIdentity?.()?.catch(() => null)    ?? null,
    window.api?.getActiveUser?.()?.catch(() => null)        ?? null,
  ]);

  if (s) {
    const el = document.getElementById('rtEnabled');
    if (el) el.checked = Boolean(s.enabled);
    const urlEl = document.getElementById('rtServerUrl');
    if (urlEl) urlEl.value = s.serverUrl || '';
    const keyEl = document.getElementById('rtServerKey');
    if (keyEl) keyEl.value = s.serverKey || '';
  }

  const hostname = identity?.deviceName || null;
  const userName = activeUser?.name     || null;
  const infoEl   = document.getElementById('rtInfoLine');
  if (infoEl) {
    infoEl.innerHTML = '';
    const rows = [];
    if (hostname) rows.push(['Device', hostname]);
    if (userName) rows.push(['User',   userName]);
    for (const [label, value] of rows) {
      const row  = document.createElement('div');
      row.className = 'settings-rt-info-row';
      const lEl = document.createElement('span');
      lEl.className   = 'settings-rt-info-label';
      lEl.textContent = label;
      const vEl = document.createElement('span');
      vEl.className   = 'settings-rt-info-value';
      vEl.textContent = value;
      row.appendChild(lEl);
      row.appendChild(vEl);
      infoEl.appendChild(row);
    }
  }

  if (window.api?.getRealtimeStatus) {
    window.api.getRealtimeStatus().then(st => _rtUpdateSettingsStatus(st)).catch(() => {});
  }
}

function _rtUpdateSettingsStatus({ status } = {}) {
  const dot  = document.getElementById('rtSettingsDot');
  const text = document.getElementById('rtSettingsStatus');
  if (!dot || !text) return;
  const enabled = document.getElementById('rtEnabled')?.checked;
  const url     = (document.getElementById('rtServerUrl')?.value || '').trim();
  if (!enabled) {
    dot.className = 'settings-rt-dot';
    text.textContent = 'Disabled';
    return;
  }
  if (!url) {
    dot.className = 'settings-rt-dot';
    text.textContent = 'Not configured';
    return;
  }
  const s = status || 'offline';
  dot.className = 'settings-rt-dot'
    + (s === 'connected'    ? ' settings-rt-dot--connected'
    :  s === 'connecting'   ? ' settings-rt-dot--connecting'
    :  s === 'reconnecting' ? ' settings-rt-dot--reconnecting'
    :  s === 'auth-failed'  ? ' settings-rt-dot--offline'
    :  s === 'offline'      ? ' settings-rt-dot--offline'
    :  '');
  text.textContent = s === 'connected'    ? 'Connected'
                   : s === 'connecting'   ? 'Connecting…'
                   : s === 'reconnecting' ? 'Reconnecting…'
                   : s === 'auth-failed'  ? 'Authentication failed — check server key.'
                   : 'Disconnected';
}

async function _rtSaveSettings() {
  if (!window.api?.configureRealtime) return;
  const enabled   = document.getElementById('rtEnabled')?.checked ?? false;
  const rawUrl    = (document.getElementById('rtServerUrl')?.value || '').trim();
  const serverUrl = (rawUrl && (rawUrl.startsWith('http://') || rawUrl.startsWith('https://'))) ? rawUrl : null;
  const serverKey = (document.getElementById('rtServerKey')?.value || '').trim() || null;
  const result = await window.api.configureRealtime({ enabled, serverUrl, serverKey }).catch(() => null);
  if (result?.status) _rtUpdateSettingsStatus(result.status);
}

document.getElementById('rtEnabled')?.addEventListener('change', _rtSaveSettings);
document.getElementById('rtServerUrl')?.addEventListener('change', _rtSaveSettings);
document.getElementById('rtServerKey')?.addEventListener('change', _rtSaveSettings);

document.getElementById('rtTestBtn')?.addEventListener('click', async () => {
  // Save settings before testing — ensures persistent socket is started with
  // the current URL/key, not just the temporary Test Connection socket.
  _rtSaveSettings();
  const btn = document.getElementById('rtTestBtn');
  const url = (document.getElementById('rtServerUrl')?.value || '').trim();
  const key = (document.getElementById('rtServerKey')?.value || '').trim();
  if (!url || !window.api?.testRealtimeConnection) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Testing…'; }
  const result = await window.api.testRealtimeConnection(url, key).catch(() => ({ ok: false }));
  if (btn) {
    btn.disabled = false;
    btn.textContent = result.ok             ? 'Connected'
                    : result.reason === 'auth-failed' ? 'Auth failed — check key'
                    : 'Cannot connect';
    setTimeout(() => { if (btn) btn.textContent = 'Test Connection'; }, 3500);
  }
});

// ════════════════════════════════════════════════════════════════
// USER FEEDBACK — non-blocking status bar messages
// Replaces alert() for all user-facing notifications.
// ════════════════════════════════════════════════════════════════
let _msgTimer = null;

function showMessage(msg, durationMs = 4000) {
  const el = document.getElementById('statusMessage');
  if (!el) return;
  el.textContent = msg;
  if (_msgTimer) clearTimeout(_msgTimer);
  _msgTimer = setTimeout(() => {
    el.textContent = '';
    _msgTimer = null;
  }, durationMs);
}

// Non-blocking archive notice — like showMessage but optionally clickable.
// Clicking the status bar message opens the relevant modal (e.g. Sync & Activity).
// The click handler and clickable styling auto-clear after durationMs.
let _archiveNoticeClickOff = null;
let _archiveNoticeTid      = null;  // stored at module scope so rapid calls can cancel the stale timer

function _archiveNotice(msg, onClickFn, durationMs = 7000) {
  const el = document.getElementById('statusMessage');
  // Cancel stale timer and click binding from any prior in-flight notice
  if (_archiveNoticeTid)      { clearTimeout(_archiveNoticeTid); _archiveNoticeTid = null; }
  if (_archiveNoticeClickOff) { _archiveNoticeClickOff(); _archiveNoticeClickOff = null; }
  showMessage(msg, durationMs);
  if (!el || !onClickFn) return;
  el.classList.add('sm--clickable');
  const handler = () => { onClickFn(); teardown(); };
  el.addEventListener('click', handler);
  _archiveNoticeTid = setTimeout(teardown, durationMs);
  function teardown() {
    clearTimeout(_archiveNoticeTid);
    _archiveNoticeTid = null;
    el.removeEventListener('click', handler);
    el.classList.remove('sm--clickable');
    _archiveNoticeClickOff = null;
  }
  _archiveNoticeClickOff = teardown;
}

// Priority-based status bar messages: higher priority wins.
// 3 = importing (highest), 2 = selection, 1 = info/filter, 0 = default
const _statusMessages = {};
function setStatusBarMessage(key, text, priority = 1) {
  if (text == null || text === '') {
    delete _statusMessages[key];
  } else {
    _statusMessages[key] = { text, priority };
  }
  const top = Object.values(_statusMessages).sort((a, b) => b.priority - a.priority)[0];
  const el = document.getElementById('statusMessage');
  if (el) el.textContent = top ? top.text : '';
}

/**
 * Show a one-time inline hint banner inside a container element.
 * Guarded by localStorage so it only appears once per key.
 * Auto-fades via CSS animation after ~4.5 s, then removes itself.
 *
 * @param {string} containerId  ID of the element to prepend the hint into
 * @param {string} message      Hint text
 * @param {string} storageKey   localStorage key — set to '1' on first show
 */
function showInlineHint(containerId, message, storageKey) {
  if (localStorage.getItem(storageKey)) return;
  const container = document.getElementById(containerId);
  if (!container) return;
  localStorage.setItem(storageKey, '1');

  const hint = document.createElement('div');
  hint.className = 'inline-hint';
  hint.innerHTML = `<span class="hint-icon-wrap" aria-hidden="true">${SVG.info}</span><span>${message}</span>`;
  container.insertAdjacentElement('afterbegin', hint);

  // Remove from DOM after CSS fade animation completes (5 s total)
  setTimeout(() => { if (hint.parentNode) hint.remove(); }, 5000);
}

// ════════════════════════════════════════════════════════════════
// STATE
// ════════════════════════════════════════════════════════════════
let activeDrive      = null;
let activeFolderPath = null;
let activeSource     = null; // { type: 'memory-card'|'external-drive'|'local-folder', name, path }
let _prevDriveKeys   = null; // diff key for drive list; null = never rendered
let _prevExtKeys     = null; // diff key for external drive list
let quickImportDest  = localStorage.getItem('quickImportDest') || null;
let _currentMemCardMountpoints = new Set(); // mountpoints of DCIM cards, for ext-drive filtering

/** Sidebar expansion state — persists across folder navigation, cleared on drive change */
let expandedFolders   = new Set();
let dcimChildrenCache = [];   // DCIM's immediate subfolders (cached so they stay visible)
let cachedDcimPath    = null; // DCIM root path, null until first drive load

// Commit 6 (v0.6.0): folder tree object from files:get. Nested node.
// Batches do NOT mutate this. Populated only on final browseFolder result.
let currentFolderTree = null;

// Commit 7 (v0.6.0): view-mode state. Toggles between the original flat
// media view and the upcoming folder-tree browse view. UI toggle wired in
// Commit 8; rendering dispatch in Commit 9. Default 'media' preserves
// existing behaviour for every pre-Commit-8 code path.
let viewModeType = 'media';  // 'media' | 'folder'

// Controls sidebar folder-click behaviour.
// 'tree'  — memory-card mode: click uses pre-built tree in-memory (enterFolderView).
// 'scan'  — external-drive/local-folder mode: click triggers non-recursive direct listing (browseFolderDirect).
let _folderNavMode = 'tree';

// Tracks what the folder view is currently showing. Populated in Commits 9-11.
// isRoot=true means the folder view should render top-level folder cards;
// isRoot=false means we are inside a specific folder and should render its files.
let currentFolderContext = {
  path:   null,
  files:  [],
  isRoot: true,
  isLeaf: false,
};
let selectedFiles    = new Set();   // absolute source paths — selection truth
let currentFiles     = [];          // flat list of all files in current folder
let sortKey          = 'date';
// Default ascending (oldest capture first) — "AutoIngest — RC.4 Operator Bug Fixes" Part B.
// Only the default direction changed; the operator's own explicit sort-direction choice
// (toggled via the sort button, see the click handler below) is still fully preserved.
let sortDir          = 'asc';
let destPath         = '';
let importRunning         = false;
let _postImportSucceeded  = false; // true only after error-free import; gates the post-success chooser
let _pendingSourcePath    = null;  // set during selectSource(); lets polling renders show the right card
let viewMode         = 'icon';
let importMode       = 'event'; // 'event' | 'quick'
let lastClickedPath  = null;
let _selectionAnchor = null;       // last explicitly import-selected path (shift-click range anchor)
let _prevFocusPath   = null;       // previous pv-focused tile path for O(1) class swap
let fileLoadRequestId = 0;
let _draggedPaths    = [];          // paths being dragged from the file grid
let _csqEligibleFiles = null;       // [{src,dest,size}] — set after successful import
let _csqSourceRoot    = null;       // source root path for path-containment validation
let _qmzOpen          = false;      // true while QMZ sequence manager overlay is visible
let _qmzRoot          = null;       // qmzRoot path for the active manager session
let _qmzData          = null;       // last scanRoot result { sequences, unsequenced, other }
let _qmzEventContext  = null;       // { component, isMulti } for metadata tagging
let _qmzActivePg      = null;       // photographer selected in left panel
let _qmzActiveLocation = null;      // 'unsequenced' or sequence code (e.g. '01Q')
let _qmzSelectedFiles  = new Set(); // file paths selected in center panel
// QMZ workspace — deliberately separate from the import screen's currentFiles/selectedFiles/
// tileMap/viewMode/sortKey/renderSessionId/thumbObserver. Kept isolated so nothing here can
// ever mutate import state, even while QMZ sits on top of it as a full-screen overlay.
let _qmzViewMode        = 'icon';   // 'icon' | 'list' — persists across QMZ opens, like import's viewMode
let _qmzSortKey         = 'date';   // 'date' | 'name' | 'size'
// Default ascending (oldest capture first) — "AutoIngest — RC.4 Operator Bug Fixes" Part B.
let _qmzSortDir         = 'asc';
let _qmzTileMap         = new Map(); // path → tile element, scoped to #qmzFileGrid only
let _qmzThumbObserver   = null;      // QMZ's own IntersectionObserver instance
let _qmzLastClickedPath = null;
let _qmzSelectionAnchor = null;
let _qmzPrevFocusPath   = null; // previously focused path — for O(1) pv-focused class swap
let _qmzViewScope       = 'unsequenced'; // 'unsequenced' | 'sequence' — see _qmzGetActiveFiles()
let _qmzHiddenEventMgmt = false; // true if openQMZManager() visually hid an open Event Creator modal
let _qmzLastNonTimelineViewMode = 'icon'; // 'icon' | 'list' — restored when the Timeline toggle turns off

// ── QMZ PDF Program Review — Stage 3 of "PDF-Assisted QMZ Workspace Folder Generation" ────
// Entirely ephemeral, read-only review state — never written to qmz-sequences.json, never
// touches the archive. Reset on every close (Cancel/Done/X) and whenever the QMZ workspace
// itself closes (_closeQMZManager), so no review state can ever outlive the workspace it was
// prepared against or leak into a different one. See qmzProgramPdfParser.js's own header
// comment for the parser's exact output contract this state is built from.
let _qprOpen         = false;
let _qprGeneration    = 0;     // incremented on every import click — guards stale IPC responses
let _qprParsed        = null;  // the raw parser result: { source, sections, warnings, fatal }
let _qprActiveSectionId = null;
let _qprSuggestedSectionId = null; // the one confidently city-matched section, if any
// Per-section, keyed by section.id — switching sections never merges or clears these.
let _qprSelections   = new Map(); // sectionId -> Set<entryKey>  ("p{page}:r{row}")
let _qprCorrections  = new Map(); // sectionId -> Map<entryKey, {number, letter, suffix, code, error}>
// "QMZ Included Aqeeqa" — the parser now reconstructs each printed Sr's own MERGED visit
// before this UI ever sees it (see main/qmzProgramPdfParser.js's own AQ-grouping comment), so
// confirmation is keyed per ENTRY (one visit = one row = one question), never across several
// entries sharing the same marker text — a visit's own `sourceMarkers` array already lists
// every marker THAT visit carries. sectionId -> Map<entryKey, 'confirmed'|'declined'>.
let _qprAqDecisions  = new Map();
// "Ask whether each On Chance visit took place" — independent of (and orthogonal to) the AQ
// decision above: a declined-Aqeeqa visit may still be created under its base code, but a
// declined (skipped) On-Chance visit is never created at all, regardless of its AQ state.
// sectionId -> Map<entryKey, 'took-place'|'skipped'>.
let _qprOcDecisions  = new Map();
// "Standing rule: automatic folder name only for an explicit Q/M/Z primary" — a visit with no
// default primary (entry.needsFolderNameChoice) needs the operator's own explicit choice among
// entry.folderNameOptions before it has a folder name at all. Independent of (and orthogonal
// to) the AQ/On-Chance decisions above — see _qprIsGated's own comment for how the three
// combine. sectionId -> Map<entryKey, chosen option key (e.g. 'MZ'/'N'/'MZ-N')>.
let _qprNameChoices  = new Map();
// "Add an optional, free-typing Folder label field" — a per-visit, operator-typed suffix
// appended to the resolved sequence code with one hyphen (e.g. "02Q" + "Maghrib Isha Namaz" ->
// "02Q-Maghrib Isha Namaz"). Entirely separate from the sequence code / Sharaf choice / AQ /
// On-Chance decisions above — see _qprFolderLabelFor's own comment for why it is never allowed
// to satisfy any of those. sectionId -> Map<entryKey, raw typed string (untrimmed, so the
// field can be re-rendered with the operator's own in-progress whitespace intact)>.
let _qprFolderLabels = new Map();
let _qprWorkspaceCityAtOpen = null; // _qmzEventContext.component.city, captured at import time
// Stage 4 ("PDF-Assisted QMZ Workspace Folder Generation") — the Enroute checkbox is
// deliberately GLOBAL, not per-section: Phase 6's own instruction is explicit that it
// represents creation in the ACTIVE QMZ WORKSPACE, never tied to any one PDF city section, so
// switching sections must never change it and must never create more than one Enroute.
let _qprEnrouteChecked   = true;  // defaults to checked for a new import
let _qprPreviewOpen      = false; // true while the creation-preview panel is shown in place of the Create/Cancel buttons
let _qprMismatchAck      = false; // operator's explicit acknowledgment of a city mismatch, required before confirming
let _qprCreating         = false; // true only for the duration of the real qmz:createReviewedSequences IPC call
let _previewOpen      = false;      // true while preview overlay is visible
let _previewPath      = null;       // path of currently previewed file
let _previewOrder     = [];         // snapshot of getRenderedPathOrder() at open time
let _pvRawImg         = null;       // reused <img> node for RAW preview renders
let _pvObjUrls        = [];         // object URLs to revoke on close
let showThumbnails    = true;
let isScrolling       = false;
let isShuttingDown    = false;  // true while eject is in progress — blocks all new thumb I/O
let scrollIdleTimer   = null;
let thumbDrainTimer   = null;
let lastThumbDispatch = 0;

/** Dest file cache: lowercase-filename → size */
let destFileCache = new Map();

function getFileKey(file) {
  return file.name.toLowerCase() + '_' + file.size;
}

function isAlreadyImported(file) {
  // EQI-3 Sort Dump: every Dump photo was imported once already — in that workspace the question
  // is "sorted yet?", answered by the photo still being in Dump, not by the import history.
  if (window.DumpSortMode && DumpSortMode.isActive()) return false;
  const key = getFileKey(file);

  // Check destination cache (current folder)
  if (destFileCache && destFileCache.has(key)) {
    return true;
  }

  // Check global index (all previous imports)
  if (globalImportIndex && globalImportIndex[key]) {
    return true;
  }

  return false;
}

/** Collapse state per group — persists across folder navigations, resets on drive change */
let collapsedGroups = { raw: false, photo: false, video: false };

/** True only after the user has explicitly clicked a drive card — gates the loading state. */
let hasSelectedDrive = false;

/** True while a file-fetch IPC call is in-flight for a user-selected folder. */
let isLoadingFiles = false;

/** The folder path currently shown in the file area. null = no folder selected yet. */
let currentFolder = null;

/** Global cross-session import index: lowercaseFilename → sizeBytes */
let globalImportIndex = {};

/**
 * "Imports This Session" counter — number of files successfully imported during THIS app
 * runtime. Starts at 0 every launch and is NEVER seeded from importIndex, settings, telemetry,
 * archive totals, or any persisted source. Incremented only by showProgressSummary (the import
 * completion handler); Transfer Export/Import never touch it.
 */
let _importsThisSession = 0;

/**
 * PERF — tileMap: path → DOM element (div.file-tile or tr.file-tile).
 * Built once in renderFileArea(). Used for all single-tile updates.
 * Never iterate querySelectorAll for individual lookups.
 * @type {Map<string, HTMLElement>}
 */
let tileMap = new Map();

// ── View organisation state ────────────────────────────────────────────────────
let pairingEnabled = false;   // Smart Pairing: reorder JPG+RAW pairs adjacent
let timelineMode   = false;   // Timeline: group by date+hour instead of type sections
let cachedPaired   = null;    // sorted (+ optionally paired) flat file array
let cachedTimeline = null;    // Array<[key, files[]]> from groupByTime
let cacheKey       = null;    // generateCacheKey result; null forces rebuild
let _syncingToggles = false;  // re-entrancy guard for syncViewToggles()

/**
 * Single IntersectionObserver for viewport-based image loading.
 * Disconnected and recreated on each renderFileArea() call.
 * Never more than one instance alive at a time.
 * @type {IntersectionObserver|null}
 */
let thumbObserver = null;

// ── Thumbnail load-control state ──────────────────────────────────────────────
// Tracks how many getThumb IPC calls are currently awaiting resolution.
// If at MAX_ACTIVE_LOADS, visible/selected requests are deferred into pendingThumbQueue.
// The queue drains automatically each time a load completes.
const MAX_ACTIVE_LOADS = 2;  // max simultaneous in-flight IPC requests
const THUMB_DISPATCH_GAP_MS = 12;
const SCROLL_IDLE_MS = 120;
const THUMB_MAX_RETRIES = 2;    // max retry attempts per image before fallback SVG
const THUMB_RETRY_DELAY_MS = 100;

let activeLoads       = 0;           // current in-flight getThumb calls
let pendingThumbQueue = [];          // Array<() => void> — deferred load starters

/**
 * Monotonically-increasing counter incremented at the top of every
 * renderFileArea() call. Each thumbnail startLoad() closure captures the
 * session value at the moment it was created; the post-await check compares
 * against the current value so any response that arrives after a folder
 * change (new render) is silently discarded instead of writing into the
 * wrong tile or a detached DOM node.
 */
let renderSessionId = 0;

/**
 * Resets thumbnail load-control state.
 * Called at the start of each renderFileArea() so a fresh folder never
 * inherits queued work from the previous one.
 */
function resetThumbLoadState() {
  pendingThumbQueue = [];
  isScrolling = false;
  if (scrollIdleTimer) {
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = null;
  }
  if (thumbDrainTimer) {
    clearTimeout(thumbDrainTimer);
    thumbDrainTimer = null;
  }
}

/**
 * Drains the next pending thumbnail load if a slot is available.
 * Called in the .finally() of every completed getThumb IPC call.
 * Runs synchronously — no timer, no microtask delay.
 */
function drainThumbQueue() {
  // Hard stop during eject — no new file I/O while the drive is being released.
  if (isShuttingDown) return;
  // Only hard-block the queue if we're scrolling AND there's already work in flight.
  // When activeLoads === 0 (nothing loading), allow one load to start even while
  // scrolling so tiles don't stay permanently blank on slow scroll.
  if (isScrolling && activeLoads >= 1) return;
  if (pendingThumbQueue.length === 0) return;
  if (activeLoads >= MAX_ACTIVE_LOADS) return;

  const elapsed = Date.now() - lastThumbDispatch;
  if (elapsed < THUMB_DISPATCH_GAP_MS) {
    scheduleThumbDrain(THUMB_DISPATCH_GAP_MS - elapsed);
    return;
  }

  const next = pendingThumbQueue.shift();
  lastThumbDispatch = Date.now();
  next();   // starts the deferred load immediately, or drops stale work

  if (pendingThumbQueue.length > 0 && activeLoads < MAX_ACTIVE_LOADS) {
    scheduleThumbDrain(THUMB_DISPATCH_GAP_MS);
  }
}

function scheduleThumbDrain(delay = THUMB_DISPATCH_GAP_MS) {
  if (thumbDrainTimer) return;
  thumbDrainTimer = setTimeout(() => {
    thumbDrainTimer = null;
    drainThumbQueue();
  }, delay);
}

// ════════════════════════════════════════════════════════════════
// PAIRING + TIMELINE — display-reordering helpers
// All operations O(n). No DOM access. No nested structures.
// ════════════════════════════════════════════════════════════════
function generateCacheKey(files) {
  return files.length + '-' + (files[0]?.path || '');
}

function resetViewCache() {
  cachedPaired = null;
  cachedTimeline = null;
  cacheKey = null;
}

function pairFiles(files) {
  const map = new Map();
  for (const file of files) {
    const base = file.name.replace(/\.[^/.]+$/, '');
    if (!map.has(base)) map.set(base, { jpg: null, raw: null, others: [] });
    const entry = map.get(base);
    const ext = file.name.split('.').pop().toUpperCase();
    if (ext === 'JPG' || ext === 'JPEG') entry.jpg = file;
    else if (entry.raw === null && (
      ext === 'CR2' || ext === 'CR3' || ext === 'NEF' || ext === 'NRW' ||
      ext === 'ARW' || ext === 'SR2' || ext === 'SRF' || ext === 'DNG' ||
      ext === 'RAF' || ext === 'ORF' || ext === 'RW2' || ext === 'PEF' || ext === 'X3F'
    )) entry.raw = file;
    else entry.others.push(file);
  }
  const result = [];
  for (const entry of map.values()) {
    if (entry.jpg) result.push(entry.jpg);
    if (entry.raw) result.push(entry.raw);
    result.push(...entry.others);
  }
  return result;
}

// EQI-3.2 hotfix: grouped by the ORIGINAL CAPTURE time (renderer/captureTime.js), never the
// filesystem modification time; files without one get their own "Capture date unavailable" group.
function groupByTime(files) {
  const groups = new Map();
  for (const file of files) {
    const key = CaptureTime.groupKey(file);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  return Array.from(groups.entries());
}

function isSamePair(a, b) {
  return a.name.replace(/\.[^/.]+$/, '') === b.name.replace(/\.[^/.]+$/, '');
}

/** Sorted + paired flat list, or timeline groups. Cached per folder load. */
function prepareDisplayData(files) {
  const key = generateCacheKey(files);
  if (key !== cacheKey) {
    cacheKey = key;
    const sorted   = sortGroup(files);
    _lastSortSig   = _captureSortSig(sorted);
    cachedPaired   = pairingEnabled ? pairFiles(sorted) : sorted;
    cachedTimeline = groupByTime(cachedPaired);
  }
  return timelineMode ? cachedTimeline : cachedPaired;
}

// ════════════════════════════════════════════════════════════════
// CONSTANTS
// ════════════════════════════════════════════════════════════════
const THUMB_EXT_SET = new Set(['.jpg','.jpeg','.png']);

function fileExt(filename) {
  const i = filename.lastIndexOf('.');
  return i >= 0 ? filename.slice(i).toLowerCase() : '';
}

// ════════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════════
function escapeHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function normalizeImportDisplayEntry(entry) {
  const timestamp = typeof entry?.timestamp === 'string' ? entry.timestamp : '';
  const timeMs = Date.parse(timestamp);
  if (!Number.isFinite(timeMs)) return null;

  const photographer  = typeof entry?.photographer  === 'string' ? entry.photographer.trim()  : '';
  const componentName = typeof entry?.componentName === 'string' ? entry.componentName.trim() : '';

  const photos = Math.max(0, parseInt(entry?.counts?.photos, 10) || 0);
  const videos = Math.max(0, parseInt(entry?.counts?.videos, 10) || 0);

  const skipped    = Math.max(0, parseInt(entry?.skipped,    10) || 0);
  const duplicates = Math.max(0, parseInt(entry?.duplicates, 10) || 0);
  const source     = entry?.source || null;
  const importedBy = (entry?.importedBy && typeof entry.importedBy === 'object')
    ? entry.importedBy
    : null;

  return {
    photographer:  photographer  || '—',
    componentName: componentName || '—',
    timestamp,
    timeMs,
    seq:       parseInt(entry?.seq, 10) || 0,
    photos,
    videos,
    skipped,
    duplicates,
    source,
    importedBy,
  };
}

function getEventImportSummary(event) {
  const imports = Array.isArray(event?.imports) ? event.imports : [];
  const entries = imports
    .map(normalizeImportDisplayEntry)
    .filter(Boolean)
    .sort((a, b) => {
      const t = b.timeMs - a.timeMs;
      if (t !== 0) return t;
      return (b.seq || 0) - (a.seq || 0);
    });

  if (entries.length === 0) return null;

  let totalPhotos = 0;
  let totalVideos = 0;

  for (const entry of entries) {
    totalPhotos += entry.photos;
    totalVideos += entry.videos;
  }

  return {
    totalPhotos,
    totalVideos,
    lastImport: entries[0],
    entries,
  };
}

// ── Inline SVG icon strings ───────────────────────────────────────────────────
// Convention: viewBox 0 0 24 24, fill none, stroke currentColor, stroke-width 1.6
const SVG = (() => {
  const i = (path, w = 14) =>
    `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  return {
    check:        i('<polyline points="20 6 9 17 4 12"/>'),
    checkCircle:  i('<path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>', 36),
    warn:         i('<path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>'),
    warnCircle:   i('<path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>', 36),
    block:        i('<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>', 36),
    skip:         i('<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 00-4-4H4"/>'),
    clock:        i('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
    loader:       i('<path d="M21 12a9 9 0 11-6.22-8.56"/>'),
    download:     i('<polyline points="8 17 12 21 16 17"/><line x1="12" y1="3" x2="12" y2="21"/>'),
    pause:        i('<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>'),
    play:         i('<polygon points="5 3 19 12 5 21 5 3"/>'),
    chevronRight: i('<polyline points="9 18 15 12 9 6"/>', 10),
    chevronDown:  i('<polyline points="6 9 12 15 18 9"/>', 10),
    folder:       i('<path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>'),
    folderLg:     i('<path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>', 36),
    flag:         i('<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>'),
    info:         i('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
    camera:       i('<path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/>', 48),
    layers:       i('<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>', 48),
    save:         i('<path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>', 48),
    sparkles:     i('<path d="M12 3l1.09 3.26L16 7.27l-2.91.67L12 11l-1.09-3.06L8 7.27l2.91-.01z"/><path d="M5 13l.73 2.18L8 16.09l-2.27.73L5 19l-.73-2.18L2 16.09l2.27-.73z"/><path d="M18 1l.73 2.18L21 4.09l-2.27.73L18 7l-.73-2.18L15 4.09l2.27-.73z"/>', 48),
  };
})();

function formatSize(b) {
  if (b == null) return '—';
  if (b < 1024)     return `${b} B`;
  if (b < 1024**2)  return `${(b/1024).toFixed(1)} KB`;
  if (b < 1024**3)  return `${(b/1024**2).toFixed(1)} MB`;
  return `${(b/1024**3).toFixed(2)} GB`;
}
function formatDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, {
    day:'2-digit', month:'short', year:'numeric',
    hour:'2-digit', minute:'2-digit'
  });
}

function mediaCountLabel(photos, videos) {
  const photoCount = parseInt(photos, 10) || 0;
  const videoCount = parseInt(videos, 10) || 0;
  const parts = [`${photoCount} photo${photoCount === 1 ? '' : 's'}`];
  if (videoCount > 0) parts.push(`${videoCount} video${videoCount === 1 ? '' : 's'}`);
  return parts.join(' • ');
}

function LastImportArea(summary) {
  const lastImport = summary?.lastImport;
  if (!lastImport) return '';

  const lastTimestamp = formatDate(lastImport.timestamp);
  const totalMedia = mediaCountLabel(lastImport.photos, lastImport.videos);

  return `
    <div class="last-import-area" aria-label="Last import">
      <div class="last-import-summary">
        <span class="last-import-icon">${SVG.clock}</span>
        <span class="last-import-title">Last Import</span>
        <span class="last-import-separator">·</span>
        <span class="last-import-meta">${escapeHtml(lastImport.photographer)} · ${escapeHtml(lastTimestamp)}</span>
        <span class="last-import-total">${escapeHtml(totalMedia)}</span>
      </div>
    </div>
  `;
}

// ════════════════════════════════════════════════════════════════
// IN-MEMORY LRU THUMBNAIL CACHE
//
// Prevents redundant IPC round-trips to the main process when the
// user scrolls back to already-seen files or switches folders.
//
// Key:   filePath + "|" + fileSize + "|" + lastModified
// Value: the URL string returned by window.api.getThumb()
//
// LRU eviction: a Map preserves insertion order; re-inserting an
// existing key moves it to the end (most-recently-used). When the
// map exceeds MAX_ENTRIES we delete the first (oldest) entry.
// All operations are O(1) — Map.keys().next() for oldest entry.
//
// Sizing: 500 × ~200-char URL ≈ 100 KB worst case. Safe for the
// renderer process even in long sessions with large cards.
// ════════════════════════════════════════════════════════════════
const THUMB_CACHE_MAX = 500;

class LRUThumbCache {
  constructor(maxSize) {
    this._max  = maxSize;
    this._map  = new Map();   // key → url, insertion-order = LRU order
  }

  /** Build the cache key from a file's identity. */
  static key(filePath, fileSize, lastModified) {
    return `${filePath}|${fileSize}|${lastModified}`;
  }

  /**
   * Return the cached URL, or undefined on a miss.
   * A hit promotes the entry to most-recently-used.
   */
  get(k) {
    if (!this._map.has(k)) return undefined;
    const url = this._map.get(k);
    // Promote: delete + re-insert moves the entry to the Map's tail
    this._map.delete(k);
    this._map.set(k, url);
    return url;
  }

  /**
   * Store a URL. Evicts the LRU entry when the cache is full.
   */
  set(k, url) {
    if (this._map.has(k)) this._map.delete(k);   // re-insert at tail
    this._map.set(k, url);
    if (this._map.size > this._max) {
      // Map iterator returns entries in insertion order; first = oldest
      this._map.delete(this._map.keys().next().value);
    }
  }

  /** Return cached URL without promoting to MRU (Patch 47). */
  peek(k) {
    return this._map.get(k);
  }

  /** Current number of cached entries (for debugging). */
  get size() { return this._map.size; }
}

// Module-level singleton — lives for the entire renderer session
const thumbCache = new LRUThumbCache(THUMB_CACHE_MAX);

// Guard: only allow data:image/* and file:// URLs as img.src values.
// Prevents stray non-URL strings from reaching the DOM (defense-in-depth).
function safeSetImageSrc(img, src) {
  if (!src) return;
  if (src.startsWith('data:image/') || src.startsWith('file://')) {
    img.src = src;
    return;
  }
  console.warn('[INVALID IMG SRC]', src);
}

// ════════════════════════════════════════════════════════════════
// THUMBNAIL BUILDER
// Single element inside .file-thumb — no overlapping layers.
// ════════════════════════════════════════════════════════════════
const SVG_FALLBACK_PHOTO = `<svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3" y="9" width="34" height="26" rx="3" fill="currentColor" fill-opacity="0.13" stroke="currentColor" stroke-width="1.5"/><rect x="14" y="4" width="12" height="6" rx="2" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.2"/><circle cx="20" cy="23" r="7" stroke="currentColor" stroke-width="1.5"/><circle cx="20" cy="23" r="3.5" stroke="currentColor" stroke-width="1.2"/><circle cx="20" cy="23" r="1.2" fill="currentColor"/></svg>`;

function thumbHtml(file) {
  const ext   = fileExt(file.name);
  const extUp = ext.slice(1).toUpperCase();

  // Thumbnail-supported files
  if (showThumbnails && (file.type === 'raw' || THUMB_EXT_SET.has(ext))) {

    const cacheKey = LRUThumbCache.key(
      file.path,
      file.size || '',
      file.modifiedAt || ''
    );

    // Patch 48: use peek (no LRU promotion) for read-only access in thumbHtml
    const cachedUrl = thumbCache.peek ? thumbCache.peek(cacheKey) : thumbCache.get(cacheKey);

    return `<img
      class="thumb-img ${cachedUrl ? 'thumb-loaded' : 'lazy-thumb'}"
      data-src="${escapeHtml(file.path)}"
      data-file="${escapeHtml(file.path)}"
      data-size="${file.size}"
      data-modified="${escapeHtml(file.modifiedAt)}"
      ${cachedUrl ? `src="${cachedUrl}" data-loaded="true"` : ''}
      alt="" decoding="async"
    />`;
  }

  // RAW fallback
  if (file.type === 'raw') {
    return `<div>${extUp}</div>`;
  }

  // VIDEO — lazy thumbnail with play badge when thumbnails are enabled
  if (file.type === 'video') {
    if (showThumbnails) {
      return `<div class="video-thumb-container"><img
          class="thumb-img video-thumb lazy-thumb"
          data-thumb-type="video"
          data-src="${escapeHtml(file.path)}"
          data-file="${escapeHtml(file.path)}"
          data-size="${file.size}"
          data-modified="${escapeHtml(file.modifiedAt)}"
          alt="" decoding="async"
        /><span class="video-play-badge" aria-hidden="true"><svg viewBox="0 0 24 24" fill="white" xmlns="http://www.w3.org/2000/svg" width="18" height="18"><path d="M8 5v14l11-7z"/></svg></span></div>`;
    }
    return `<div>VIDEO</div>`;
  }

  // Default fallback
  return SVG_FALLBACK_PHOTO;
}

function shouldLoadThumb(img) {
  const state = img && img.dataset.loaded;
  // Block if already loading or successfully loaded; allow retry/unset
  if (state === 'loading' || state === 'true' || img.src) return false;
  return showThumbnails &&
    img &&
    img.isConnected &&
    !isScrolling &&
    (img.dataset.visible === 'true' || selectedFiles.has(img.dataset.file));
}

function requestThumbForImage(img, priority = false, session = renderSessionId) {
  if (!img || !showThumbnails) return;
  if (isShuttingDown) return;  // eject in progress — no new file I/O
  // Allow retry state — only skip if truly loaded or already loading
  const loadedState = img.dataset.loaded;
  if (loadedState === 'loading' || loadedState === 'true') return;
  if (img.dataset.queued || img.dataset.loaded === 'true') return;
  if (isScrolling && !selectedFiles.has(img.dataset.file)) return;

  // Pre-enqueue identity capture: snapshot the file path NOW, before any async
  // work or queue insertion. startLoad() re-reads this same attribute; if the
  // DOM node has been reused by the time startLoad() runs, the post-await
  // stale-check 3 will catch it. But capturing here also lets us bail out
  // before even setting dataset.queued when the element is already stale.
  const srcPathAtEnqueue = img.dataset.file;
  if (!srcPathAtEnqueue) return;  // disconnected or incomplete element — skip
  // ── EARLY CACHE HIT (PREVENT QUEUEING) ──
  const cacheKey = LRUThumbCache.key(
  img.dataset.file,
  img.dataset.size || '',
  img.dataset.modified || ''
);

  const cachedUrl = thumbCache.get(cacheKey);
if (cachedUrl) {
  safeSetImageSrc(img, cachedUrl);
  img.dataset.loaded = 'true';
  img.classList.add('thumb-loaded');
  return; // 🚀 STOP — do NOT queue
}
  img.dataset.queued = 'true';

  const retryCount = parseInt(img.dataset.retries || '0', 10);

  const startLoad = () => {
    delete img.dataset.queued;
    if (!img.isConnected) return;
    if (img.dataset.loaded === 'loading' || img.dataset.loaded === 'true') return;
    // Pre-execution identity check: if data-file changed between enqueue and
    // execution (DOM node reused while task sat in pendingThumbQueue), bail out
    // before doing any work — no IPC call, no state mutation.
    if (img.dataset.file !== srcPathAtEnqueue) return;
    if (!shouldLoadThumb(img)) return;

    img.dataset.loaded = 'loading';
    if (thumbObserver) thumbObserver.unobserve(img);

    const srcPath        = img.dataset.file;
    const expectedSrc    = img.dataset.src;
    const sessionAtStart = session;  // captured at queue time, checked post-await

    // ── LRU cache check ───────────────────────────────────────────
    // Build the key from the three identity fields stamped on the img
    // by thumbHtml(). A cache hit skips the IPC round-trip entirely.
    const cacheKey = LRUThumbCache.key(
      srcPath,
      img.dataset.size     || '',
      img.dataset.modified || ''
    );
    const cachedUrl = thumbCache.get(cacheKey);
    if (cachedUrl) {
      safeSetImageSrc(img, cachedUrl);
      const done = img.decode ? img.decode().catch(() => {}) : Promise.resolve();
      done.then(() => {
        img.dataset.loaded = 'true';
        img.classList.add('thumb-loaded');
      });
      // Cache hit: activeLoads was not incremented, so do not decrement.
      // Still drain the queue so the next pending request gets a slot.
      drainThumbQueue();
      return;
    }

    activeLoads++;
    const _thumbFn = (img.dataset.thumbType === 'video' && window.api.getVideoThumb)
      ? window.api.getVideoThumb
      : window.api.getThumb;
    _thumbFn(srcPath)
      .then(url => {
        // Stale-check 1: render session — a new folder was opened while this
        // request was in-flight; discard the result entirely.
        if (sessionAtStart !== renderSessionId) return;
        // Stale-check 2: img identity — tile data-src changed within the session.
        if (img.dataset.src !== expectedSrc) return;
        // Stale-check 3: file identity — data-file was mutated (DOM node reuse);
        // the element now represents a different file, so discard this result.
        if (img.dataset.file !== srcPath) return;
        if (!url) throw new Error('no thumbnail');
        // Store in LRU cache before applying to DOM (Patch 24: skip SVG placeholders)
        if (url && !url.includes('svg+xml')) {
          thumbCache.set(cacheKey, url);
        }
        safeSetImageSrc(img, url);
        const done = img.decode ? img.decode().catch(() => {}) : Promise.resolve();
        return done.then(() => {
          img.dataset.loaded = 'true';
          img.classList.add('thumb-loaded');
        });
      })
      .catch(() => {
        if (!img.isConnected) return;
        // Session guard in catch: don't mutate state for a dead render.
        if (sessionAtStart !== renderSessionId) return;
        if (img.dataset.src !== expectedSrc) return;
        const attempts = parseInt(img.dataset.retries || '0', 10);
        if (attempts < THUMB_MAX_RETRIES) {
          img.dataset.retries = String(attempts + 1);
          img.dataset.loaded = 'retry';
          // Schedule a retry after a short delay
          setTimeout(() => {
            // DOM containment check first — isConnected can be true for nodes
            // attached to a detached subtree; body.contains confirms the element
            // is still reachable in the live document.
            if (!document.body.contains(img)) return;
            if (!img.isConnected) return;
            if (isShuttingDown) return;          // eject started while retry was pending
            if (sessionAtStart !== renderSessionId) return;  // folder changed
            delete img.dataset.queued;
            img.dataset.loaded = 'retry';
            requestThumbForImage(img, priority, session);
          }, THUMB_RETRY_DELAY_MS);
        } else {
          img.dataset.loaded = 'error';
          img.classList.add('thumb-error');
          const accentHex = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#89b4fa';
          img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG_FALLBACK_PHOTO.replace(/currentColor/g, accentHex))}`;
        }
      })
      .finally(() => {
        activeLoads--;
        drainThumbQueue();
      });
  };

  if (activeLoads < MAX_ACTIVE_LOADS) {
    if (priority) pendingThumbQueue.unshift(startLoad);
    else pendingThumbQueue.push(startLoad);
    drainThumbQueue();
  } else {
    if (priority) pendingThumbQueue.unshift(startLoad);
    else pendingThumbQueue.push(startLoad);
    scheduleThumbDrain();
  }
}

function requestThumbForPath(filePath, priority = true) {
  const tile = tileMap.get(filePath);
  const img = tile ? tile.querySelector('img.thumb-img[data-file]') : null;
  requestThumbForImage(img, priority);
  drainThumbQueue();
}

function requestThumbsForPaths(filePaths) {
  if (!showThumbnails) return;
  filePaths.forEach(path => requestThumbForPath(path, true));
}

function requestVisibleAndSelectedThumbs() {
  if (!showThumbnails || isScrolling) return;

  for (const [filePath, tile] of tileMap) {
    const img = tile.querySelector('img.thumb-img[data-file]');
    if (!img) continue;
    if (img.dataset.visible === 'true' || selectedFiles.has(filePath)) {
      requestThumbForImage(img, selectedFiles.has(filePath));
    }
  }

  drainThumbQueue();
}

function handleFileGridScroll() {
  isScrolling = true;
  if (scrollIdleTimer) clearTimeout(scrollIdleTimer);

  scrollIdleTimer = setTimeout(() => {
    isScrolling = false;
    // Idle recovery: retry any stuck thumbnails before requesting visible ones
    recoverStuckThumbs();
    requestVisibleAndSelectedThumbs();
  }, SCROLL_IDLE_MS);
}

let lastRecoveryAt = 0;
const RECOVERY_COOLDOWN_MS = 1500;

/**
 * Scan tileMap for stuck thumbnails. Cooldown prevents over-triggering.
 * Only processes visible or selected tiles (Patch 16).
 */
function recoverStuckThumbs() {
  if (!showThumbnails) return;
  const now = Date.now();
  if (now - lastRecoveryAt < RECOVERY_COOLDOWN_MS) return;
  lastRecoveryAt = now;

  let recovered = 0;
  const MAX_RECOVERIES_PER_PASS = 20;

  for (const [filePath, tile] of tileMap) {
    if (recovered >= MAX_RECOVERIES_PER_PASS) break;
    const img = tile.querySelector('img.thumb-img[data-file]');
    if (!img) continue;
    if (img.dataset.visible !== 'true' && !selectedFiles.has(filePath)) continue;
    const state = img.dataset.loaded;
    if (!state || state === 'retry') {
      delete img.dataset.queued;
      requestThumbForImage(img, false);
      recovered++;
    }
  }
}

// ════════════════════════════════════════════════════════════════
// DESTINATION FILE CACHE
// ════════════════════════════════════════════════════════════════
async function refreshDestCache() {
  if (!destPath) { 
    destFileCache = new Map(); 
    return; 
  }

  try {
    const raw = await window.api.scanDest(destPath);

    destFileCache = new Map(
      Object.entries(raw).map(([n, s]) => {
        const key = getFileKey({ name: n, size: s });
        return [key, true];
      })
    );

  } catch {
    destFileCache = new Map();
  }
}

// ════════════════════════════════════════════════════════════════
// STEP RAIL
// ════════════════════════════════════════════════════════════════

// 'card' = import-from-card path  |  'event' = event-creation path
let railMode = 'card';

const RAIL_LABELS = {
  card:  ['Select Memory Card', 'Browse &amp; Select Files', 'Import'],
  event: ['Create Collection',  'Create Event',              'Import'],
};

function setRailMode(mode) {
  if (railMode === mode) return;
  railMode = mode;
}

function updateSteps() {
  if (railMode === 'event') {
    // Rail highlight managed per-step by EventCreator.syncRail()
    EventCreator.syncRail();
    return;
  }
  // card path
  const hasDrive = activeSource !== null;
  const hasSel   = selectedFiles.size > 0;
  setStep('step1Indicator', !hasDrive ? 'active' : 'done');
  setStep('step2Indicator', !hasDrive ? '' : (!hasSel ? 'active' : 'done'));
  setStep('step3Indicator', hasSel ? 'active' : '');
}
function setStep(id, state) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('active','done');
  if (state) el.classList.add(state);
}

// ════════════════════════════════════════════════════════════════
// M8: CONTEXT BAR — breadcrumb + mode indicator
// ════════════════════════════════════════════════════════════════

function _updateContextBar() {
  const bar = document.getElementById('contextBar');
  if (!bar) return;

  if (EventMgmt.isOpen()) { bar.classList.remove('visible'); return; }
  if (!activeSource)      { bar.classList.remove('visible'); return; }

  const srcValEl    = document.getElementById('ctxSourceVal');
  const srcTypeEl   = document.getElementById('ctxSourceType');
  const line2Event  = document.getElementById('ctxLine2Event');
  const line2Quick  = document.getElementById('ctxLine2Quick');
  const ejectBtn    = document.getElementById('ejectBtn');

  if (srcValEl) srcValEl.textContent = activeSource.name;

  if (srcTypeEl) {
    const typeLabels = { 'memory-card': 'CARD', 'external-drive': 'DRIVE', 'local-folder': 'LOCAL' };
    const label = typeLabels[activeSource.type] || '';
    srcTypeEl.textContent    = label;
    srcTypeEl.style.display  = label ? '' : 'none';
  }

  const isEjectable = activeSource.type === 'memory-card' || activeSource.type === 'external-drive';
  if (ejectBtn) ejectBtn.style.display = isEjectable ? 'inline-flex' : 'none';

  const eventData = EventCreator.getActiveEventData();
  const master    = EventCreator.getActiveMaster();

  if (importMode === 'event' && eventData) {
    const masterValEl = document.getElementById('ctxMasterVal');
    const eventValEl  = document.getElementById('ctxEventVal');
    const compTagEl   = document.getElementById('ctxCompTag');
    if (masterValEl) masterValEl.textContent = master?.name || eventData.coll.name || '';
    if (eventValEl)  eventValEl.textContent  = eventData.event.displayName || eventData.event.name || '';
    if (compTagEl) {
      const _heroComps = Array.isArray(eventData.event.components) ? eventData.event.components : [];
      compTagEl.textContent = _heroComps.length > 1 ? 'MULTI' : 'SINGLE';
    }
    if (line2Event) line2Event.style.display = '';
    if (line2Quick) line2Quick.style.display = 'none';
  } else {
    if (line2Event) line2Event.style.display = 'none';
    if (line2Quick) line2Quick.style.display = '';
  }

  bar.classList.add('visible');
}

// ════════════════════════════════════════════════════════════════
// EVENT CREATOR NAVIGATION
// ════════════════════════════════════════════════════════════════

function _ecPanelOpen() {
  setRailMode('event');
  updateSteps();
  EventMgmt.open({ mode: 'select' });
  _updateContextBar();
}

function showEventCreator() {
  // Entering event creator from the landing screen invalidates any existing group→sub-event
  // mappings (there is no open Import workspace to return to) — a true session boundary.
  _clearHeroLastImportArea();
  ImportSession.reset();
  renderGroupPanel();
  _ecPanelOpen();
  EventCreator.start();
}

function showEventCreatorResume() {
  // Changing the event from the LANDING screen also invalidates existing group mappings.
  // (From inside an open Import workspace use openEventPickerFromWorkspace(), which keeps
  // every event's assignments — see importSessionUI.js.)
  _clearHeroLastImportArea();
  ImportSession.reset();
  renderGroupPanel();
  _ecPanelOpen();
  EventCreator.resetToList();
}

function showLanding() {
  // Render home first so the hero reflects the new event state before the modal fade begins.
  document.getElementById('workspace').classList.remove('visible');
  document.getElementById('step1Panel').style.display = '';
  setRailMode('card');
  updateSteps();
  _updateContextBar();
  renderHome();
  // Close modal after hero is updated so the user sees the correct state through the fade.
  EventMgmt.close();
}

// Clears event/source/group context when the user explicitly returns to landing
// (e.g. "Change Source" from workspace). NOT called from event-creator back navigation,
// which must preserve event state.
function resetWorkspaceState() {
  activeSource = null;
  activeDrive  = null;
  ImportSession.reset();   // source session over — every event's assignments go with it; resets
                           // every workspace's GroupManager AND TagRefinementManager instances
  _healRefinementChrome();
  setRailMode('card');
}

function resetEntireSession() {
  resetWorkspaceState();
  EventCreator.resetSelection();
}

function _typeLabelFor(type) {
  return type === 'memory-card'   ? 'Memory Card'
       : type === 'external-drive' ? 'External Drive'
       : 'Local Folder';
}

/**
 * Set the active import source and sync all UI that depends on it:
 *   - highlights the owning source card
 *   - updates hero source label, readiness, and Continue button
 *     via targeted DOM update (preserves CSS transitions on the button)
 */
function _setActiveSource(source) {
  activeSource = source;

  // 1. Source card highlight
  ['srcMemCard', 'srcExtDrive', 'srcLocalFolder'].forEach(id =>
    document.getElementById(id)?.classList.remove('active-source'));
  if (source) {
    const cardId = source.type === 'memory-card'   ? 'srcMemCard'
                 : source.type === 'external-drive' ? 'srcExtDrive'
                 : 'srcLocalFolder';
    document.getElementById(cardId)?.classList.add('active-source');
  }

  const onLanding = document.getElementById('step1Panel')?.style.display !== 'none';
  if (!onLanding) return;

  _syncQiImportBtn();

  const heroCard = document.getElementById('heroCard');
  const srcReady = source !== null;

  if (heroCard?.classList.contains('has-event')) {
    // 2. Targeted hero update — no innerHTML rebuild, so transitions fire cleanly
    const srcVal = heroCard.querySelector('.hero-src-val');
    const readiness = heroCard.querySelector('.hero-readiness');
    const continueBtn = document.getElementById('heroPrimaryBtn');

    if (srcVal) {
      srcVal.innerHTML = srcReady
        ? `${_esc(source.name)}<span class="hero-src-type">(${_typeLabelFor(source.type)})</span>`
        : '—';
    }
    if (readiness) {
      readiness.className = `hero-readiness${srcReady ? ' ready' : ''}`;
      readiness.innerHTML = `<span class="hero-readiness-dot"></span>${srcReady ? 'Ready to import' : 'Select a source to continue'}`;
    }
    if (continueBtn) {
      const wasDisabled = continueBtn.disabled;
      continueBtn.disabled = !srcReady;
      if (wasDisabled && srcReady) {
        continueBtn.classList.add('just-enabled');
        continueBtn.addEventListener('animationend', () => continueBtn.classList.remove('just-enabled'), { once: true });
      }
    }
  } else {
    // No-event state: full rebuild (no source row rendered there anyway)
    _renderLandingEventCard();
  }
}

// ── Simple HTML escaper for landing card dynamic content ──────────────────
function _esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _midTruncPath(full, maxLen) {
  if (typeof maxLen !== 'number') maxLen = 60;
  if (!full || full.length <= maxLen) return full;
  const trailing   = (full.endsWith('/') || full.endsWith('\\')) ? '/' : '';
  const normalised = full.replace(/\\/g, '/').replace(/\/$/, '');
  const lastSlash  = normalised.lastIndexOf('/');
  const tail       = lastSlash >= 0 ? normalised.slice(lastSlash + 1) : normalised;
  const headFull   = lastSlash >= 0 ? normalised.slice(0, lastSlash) : '';
  const sep        = '/…/';
  const rootEnd    = headFull.indexOf('/', headFull.startsWith('/') ? 1 : 0);
  const rootSeg    = rootEnd >= 0 ? headFull.slice(0, rootEnd) : headFull;
  const budget     = maxLen - sep.length - tail.length - trailing.length;
  if (budget <= rootSeg.length) return rootSeg + sep + tail + trailing;
  const head       = normalised.slice(0, budget).replace(/\/$/, '');
  return head + sep + tail + trailing;
}

function _renderLandingEventCard() {
  const card = document.getElementById('heroCard');
  if (!card) return;

  const data = EventCreator.getActiveEventData();
  const activeClass = card.classList.contains('card-active') || importMode === 'event' ? ' card-active' : '';

  if (!data) {
    card.className = `event-context-section event-context-section--hero${activeClass}`;
    card.innerHTML = `
      <div class="hero-icon-wrap">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
          <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
          <line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
      </div>
      <div class="hero-body">
        <div class="hero-pretitle">Create or Select Event</div>
        <div class="hero-event-name">Set up a new event or select an existing one before importing files.</div>
      </div>
      <div class="hero-actions">
        <button id="heroPrimaryBtn" class="hero-btn-primary">Continue →</button>
      </div>`;
    document.getElementById('heroPrimaryBtn')
      ?.addEventListener('click', showEventCreator);
    return;
  }

  // Event confirmed — show summary in hero
  const { coll, event, idx: activeIdx } = data;
  const components = Array.isArray(event?.components) ? event.components : [];
  const isMulti    = components.length > 1;
  const modeLabel  = isMulti ? 'Multi-component' : 'Single component';
  const events    = coll.events;

  const eventDisplay = `<div class="hero-event-name">${_esc(event.displayName || event.name)}</div>`;

  const srcReady = activeSource !== null;

  card.className = `event-context-section event-context-section--hero has-event${activeClass}`;
  card.innerHTML = `
    <div class="hero-icon-wrap">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
        <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
        <line x1="3" y1="10" x2="21" y2="10"/>
        <path d="M9 14l2 2 4-4"/>
      </svg>
    </div>
    <div class="hero-body">
      <div class="hero-pretitle">Current Event${EventCreator.isPendingSync() ? '<span class="hero-offline-badge">Local staging copy · Pending sync</span>' : EventCreator.isOfflineLocalCopy() ? '<span class="hero-offline-badge">Archive offline · Local staging copy</span>' : ''}</div>
      ${eventDisplay}
      <div class="hero-collection">
        <span class="hero-coll-label">Collection</span>${_esc(coll.name)}
      </div>
      <span class="hero-mode-badge ${isMulti ? 'multi' : 'single'}">${_esc(modeLabel)}</span>
      <div class="hero-source-row">
        <span class="hero-src-lbl">Source</span>
        <span class="hero-src-val">${srcReady ? `${_esc(activeSource.name)}<span class="hero-src-type">(${_typeLabelFor(activeSource.type)})</span>` : '—'}</span>
      </div>
      <div class="hero-readiness${srcReady ? ' ready' : ''}">
        <span class="hero-readiness-dot"></span>
        ${srcReady ? 'Ready to import' : 'Select a source to continue'}
      </div>
    </div>
    <div class="hero-actions">
      <button id="heroPrimaryBtn" class="hero-btn-primary green"${srcReady ? '' : ' disabled'}>Continue →</button>
      <button id="heroSecondaryBtn" class="hero-btn-secondary"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>Change Event</button>
    </div>`;

  document.getElementById('heroPrimaryBtn')
    ?.addEventListener('click', async () => {
      if (!activeSource) { showMessage('Select a source to continue'); return; }
      const btn = document.getElementById('heroPrimaryBtn');
      const { type: srcType, path: srcPath, name: srcName } = activeSource;
      showSourceScanState(srcName);
      if (btn) btn.disabled = true;
      try {
        await selectSource({ type: srcType, path: srcPath, label: srcName });
      } finally {
        hideSourceScanState();
        const b = document.getElementById('heroPrimaryBtn');
        if (b) b.disabled = !activeSource;
      }
    });
  document.getElementById('heroSecondaryBtn')
    ?.addEventListener('click', showEventCreatorResume);
}

let lastImportRenderSeq = 0;

function _removeHeroLastImportArea() {
  document.querySelectorAll('.last-import-area').forEach(el => el.remove());
}

function _clearHeroLastImportArea() {
  lastImportRenderSeq++;
  _removeHeroLastImportArea();
}

async function _renderHeroLastImportArea() {
  const renderSeq = ++lastImportRenderSeq;

  _removeHeroLastImportArea();

  const activeData = EventCreator.getActiveEventData();
  const eventJsonPath = activeData?.eventPath;
  if (importMode !== 'event') return;
  if (!eventJsonPath) return;

  let currentEvent = null;
  try {
    currentEvent = await window.api.readEventJson(eventJsonPath);
  } catch {
    return;
  }

  if (renderSeq !== lastImportRenderSeq) return;
  if (importMode !== 'event') return;
  if (EventCreator.getActiveEventData()?.eventPath !== eventJsonPath) return;

  const summary = getEventImportSummary(currentEvent);
  if (!summary) return;

  const heroCard = document.getElementById('heroCard');
  const heroBody = heroCard?.querySelector('.hero-body');
  if (!heroCard?.classList.contains('has-event') || !heroBody) return;

  heroBody.insertAdjacentHTML('beforeend', LastImportArea(summary));
}

function _renderHomeContextBar() {
  const archiveRoot = EventCreator.getSessionArchiveRoot();
  const archiveEl   = document.getElementById('archivePath');
  if (archiveEl) {
    archiveEl.textContent = archiveRoot
      ? (archiveRoot.length > 52 ? '…' + archiveRoot.slice(-49) : archiveRoot)
      : 'No archive set';
  }
}

// ── Activity Log Modal ────────────────────────────────────────────────────────

let _alEventList        = null;
let _alMasterPath       = null;
let _alCurrentEventPath = null;
let _alActiveMode       = 'local'; // 'local' | 'team'

// ── Team Live advisory state (never written to disk) ─────────────────────────
const _teamDevices      = new Map(); // deviceId → latest activity
const _teamDeviceHealth = new Map(); // deviceId → health snapshot
const TL_MAX_ACTIVITY   = 100;
let   _teamActivity     = [];        // bounded, newest first
const TL_STALE_MS       = 2 * 60 * 1000; // 2 min → Inactive
const TL_VERY_STALE_MS  = 5 * 60 * 1000; // 5 min → Recently Seen section
let   _tlRefreshTimer   = null;
let   _tlSlotStatus     = null;      // last known sync slot status from server
let   _tlInnerTab       = 'activity'; // 'activity' | 'sync' | 'readiness' | 'devices'
let   _realtimeStatus   = null;       // last known realtime connection status string
const _slotWaiting      = new Map(); // jobId → { position } — renderer slot wait state

function _alClose() {
  _stopTeamLiveTimer();
  const overlay = document.getElementById('activityLogModal');
  if (overlay) overlay.classList.remove('open');
  document.body.style.overflow = '';
  _alEventList        = null;
  _alMasterPath       = null;
  _alCurrentEventPath = null;
  _alActiveMode       = 'local';
  _tlInnerTab         = 'activity';
  const pickerRow = document.getElementById('alPickerRow');
  if (pickerRow) { pickerRow.innerHTML = ''; pickerRow.style.display = ''; }
  document.getElementById('ovActivityLog')?.focus();
}

function _wireAlModeTabs() {
  const body = document.getElementById('alBody');
  if (!body) return;
  body.querySelectorAll('.al-mode-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (_alActiveMode === mode) return;
      _alActiveMode = mode;
      body.querySelectorAll('.al-mode-tab').forEach(b => {
        const active = b.dataset.mode === mode;
        b.classList.toggle('al-mode-tab--active', active);
        b.setAttribute('aria-selected', String(active));
      });
      const localPanel = document.getElementById('alLocalPanel');
      const teamPanel  = document.getElementById('alTeamPanel');
      if (localPanel) localPanel.hidden = mode !== 'local';
      if (teamPanel)  teamPanel.hidden  = mode !== 'team';
      const pickerRow = document.getElementById('alPickerRow');
      if (pickerRow) pickerRow.style.display = mode === 'local' ? '' : 'none';
      if (mode === 'team') { _refreshTeamLivePanel(); _startTeamLiveTimer(); }
      else                 { _stopTeamLiveTimer(); }
    });
  });
}

function _refreshTeamLivePanel() {
  const panel = document.getElementById('alTeamPanel');
  if (!panel) return;
  panel.innerHTML = _renderTeamLiveBody();
  _wireTeamLiveInnerTabs();
}

function _startTeamLiveTimer() {
  if (_tlRefreshTimer) return;
  _tlRefreshTimer = setInterval(_refreshTeamLivePanel, 30_000);
}

function _stopTeamLiveTimer() {
  if (_tlRefreshTimer) { clearInterval(_tlRefreshTimer); _tlRefreshTimer = null; }
}

function _tlModeLabel(mode) {
  switch (mode) {
    case 'importing':  return 'Importing';
    case 'syncing':    return 'Syncing';
    case 'viewing':    return 'Viewing event';
    case 'preparing':  return 'Preparing';
    default:           return 'Idle';
  }
}

function _tlInitials(name) {
  if (!name) return '??';
  return name.split(/\s+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase() || '??';
}

function _tlNormVer(v) { return typeof v === 'string' ? v.replace(/^v/, '').trim() : null; }
function _tlVerIsOlder(remote, local) {
  const r = (_tlNormVer(remote) || '').split('.').map(Number);
  const l = (_tlNormVer(local)  || '').split('.').map(Number);
  if (!_tlNormVer(remote) || !_tlNormVer(local)) return false;
  for (let i = 0; i < 3; i++) {
    if ((r[i] || 0) < (l[i] || 0)) return true;
    if ((r[i] || 0) > (l[i] || 0)) return false;
  }
  return false;
}

function _tlNormalizeDevice(raw) {
  const deviceName = raw.deviceName || raw.deviceDisplayName || raw.hostname || raw.name || null;
  const userName   = raw.operatorName || raw.userName || raw.activeUserName || null;
  const ts         = raw.ts || raw.timestamp || raw.updatedAt || new Date().toISOString();
  return {
    deviceId:        raw.deviceId        || null,
    deviceName,
    userName,
    photographer:    raw.photographer    || null,
    mode:            raw.mode            || 'idle',
    collectionName:  raw.collectionName  || null,
    eventFolderName: raw.eventFolderName || null,
    status:          raw.status          || null,
    progressCurrent: typeof raw.progressCurrent === 'number' ? raw.progressCurrent : null,
    progressTotal:   typeof raw.progressTotal   === 'number' ? raw.progressTotal   : null,
    appVersion:      raw.appVersion      || raw.version      || null,
    ts,
    updatedAt: ts,
  };
}

function _tlRelativeTime(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60000)    return 'just now';
  if (diff < 3600000)  return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

function _tlActivityLabel(item) {
  const name = item.eventFolderName ? escapeHtml(item.eventFolderName) : null;
  switch (item.mode) {
    case 'importing':  return name ? `importing into ${name}` : 'importing';
    case 'syncing':    return name ? `syncing ${name}` : 'syncing';
    case 'viewing':    return name ? `viewing ${name}` : 'viewing event';
    case 'preparing':  return 'preparing event';
    default:           return item.status ? escapeHtml(item.status) : 'idle';
  }
}

function _tlDeviceCard(d, stale) {
  const initials = _tlInitials(d.userName || d.deviceName || '');
  const now      = Date.now();
  const age      = now - new Date(d.updatedAt || 0).getTime();
  const isStale  = stale || age >= TL_STALE_MS;
  const health   = _teamDeviceHealth.get(d.deviceId);

  // Mapped status label: Online / Viewing / Importing / Syncing / Issue / Idle / Offline
  // All entries in _teamDevices are connected — device:offline removes them from the map.
  // "Offline" is therefore never appropriate for a card rendered from _teamDevices.
  // Use "Idle" for any stale entry (age >= TL_STALE_MS); "Offline" only appears in
  // historical/activity contexts where the device is absent from live presence.
  let modeLabel;
  if (isStale) {
    modeLabel = 'Idle';
  } else if (health?.failedSyncCount > 0) {
    modeLabel = 'Issue';
  } else {
    switch (d.mode) {
      case 'importing': modeLabel = 'Importing'; break;
      case 'syncing':   modeLabel = 'Syncing';   break;
      case 'viewing':   modeLabel = 'Viewing';   break;
      case 'preparing': modeLabel = 'Preparing'; break;
      default:          modeLabel = 'Online';    break;
    }
  }

  const dotMode    = isStale ? 'idle' : escapeHtml(d.mode || 'idle');
  const collLabel  = d.collectionName  ? escapeHtml(d.collectionName)  : null;
  const eventLabel = d.eventFolderName ? escapeHtml(d.eventFolderName) : null;
  const photoLabel = d.photographer    ? escapeHtml(d.photographer)    : null;

  const hasProgress = !isStale && (d.mode === 'importing' || d.mode === 'syncing')
    && typeof d.progressTotal === 'number' && d.progressTotal > 0;
  const pct = hasProgress
    ? Math.round(Math.min(100, ((d.progressCurrent || 0) / d.progressTotal) * 100))
    : 0;
  const progressHTML = hasProgress ? `
    <div class="tl-progress">
      <div class="tl-progress-bar${d.mode === 'syncing' ? ' tl-progress-bar--syncing' : ''}"
           style="width:${pct}%"></div>
    </div>
    <p class="tl-progress-text">${d.progressCurrent || 0} / ${d.progressTotal} files</p>` : '';

  // Health line — compact, single advisory row
  const healthParts = [];
  if (!isStale && health) {
    const localVer = window._tlLocalAppVersion || null;
    if (_tlVerIsOlder(health.appVersion, localVer)) healthParts.push('Update recommended');
    if (!health.nasConnected)           healthParts.push('Main Archive disconnected');
    if (health.failedSyncCount > 0)     healthParts.push(`Sync issue: ${health.failedSyncCount}`);
    else if (health.pendingSyncCount > 0) healthParts.push(`Pending sync: ${health.pendingSyncCount}`);
  }
  const healthHTML = healthParts.length > 0
    ? `<p class="tl-device-health">${escapeHtml(healthParts.join(' · '))}</p>` : '';

  // Same-event advisory — compare remote device's event with local active event
  let sameEventHTML = '';
  if (!isStale && d.collectionName && d.eventFolderName) {
    const _activeData = (typeof EventCreator !== 'undefined' && EventCreator.getActiveEventData)
      ? EventCreator.getActiveEventData() : null;
    const _lColl  = _activeData?.coll?.name  || null;
    const _lEvent = _activeData?.event?.name || null;
    if (_lColl && _lEvent && d.collectionName === _lColl && d.eventFolderName === _lEvent) {
      const _who = d.userName ? `${escapeHtml(d.userName)} · ` : '';
      sameEventHTML = `<p class="tl-same-event">${_who}${escapeHtml(d.deviceName || 'Another device')} is also active in this event.</p>`;
    }
  }

  const primaryName   = d.userName || d.deviceName || 'Device';
  const secondaryName = d.userName && d.deviceName && d.deviceName !== d.userName ? d.deviceName : null;

  return `
    <div class="tl-device-card${isStale ? ' tl-device-card--stale' : ''}">
      <div class="tl-device-avatar">${escapeHtml(initials)}</div>
      <div class="tl-device-info">
        <p class="tl-device-name">${escapeHtml(primaryName)}</p>
        ${secondaryName ? `<p class="tl-device-operator">${escapeHtml(secondaryName)}</p>` : ''}
        <div class="tl-device-status">
          <span class="tl-status-dot tl-status-dot--${dotMode}"></span>
          <span class="tl-status-label">${modeLabel}</span>
          ${!isStale && collLabel ? `<span class="tl-status-sep">·</span><span class="tl-status-ctx" title="${collLabel}">${collLabel}</span>` : ''}
        </div>
        ${!isStale && eventLabel ? `<p class="tl-device-event" title="${eventLabel}">${eventLabel}</p>` : ''}
        ${!isStale && photoLabel ? `<p class="tl-device-photographer">${photoLabel}</p>` : ''}
        ${progressHTML}
        ${healthHTML}
        ${sameEventHTML}
      </div>
      <div class="tl-device-time">${_tlRelativeTime(d.updatedAt)}</div>
    </div>`;
}

function _renderTeamLiveInnerTabs() {
  const tabs = [
    { id: 'activity',  label: 'Team Activity' },
    { id: 'sync',      label: 'Sync Queue' },
    { id: 'readiness', label: 'Event Readiness' },
    { id: 'devices',   label: 'Devices' },
  ];
  return `
    <div class="tl-inner-tabs" role="tablist" aria-label="Team Live sections">
      ${tabs.map(t => `<button class="tl-inner-tab${_tlInnerTab === t.id ? ' tl-inner-tab--active' : ''}"
        data-tl-tab="${t.id}" role="tab" aria-selected="${_tlInnerTab === t.id}">${t.label}</button>`).join('')}
    </div>`;
}

function _wireTeamLiveInnerTabs() {
  const panel = document.getElementById('alTeamPanel');
  if (!panel) return;
  panel.querySelectorAll('.tl-inner-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tlTab;
      if (!tab || _tlInnerTab === tab) return;
      _tlInnerTab = tab;
      _refreshTeamLivePanel();
    });
  });
}

function _renderTlSummaryBar() {
  const now      = Date.now();
  const devices  = Array.from(_teamDevices.values());
  const active   = devices.filter(d => (now - new Date(d.updatedAt || 0).getTime()) < TL_STALE_MS);
  const syncing  = active.filter(d => d.mode === 'syncing').length;
  const waiting  = _tlSlotStatus?.queue?.length || 0;
  const localVer = window._tlLocalAppVersion || null;
  const versionMismatch = !!localVer && Array.from(_teamDeviceHealth.values()).some(h => _tlVerIsOlder(h.appVersion, localVer));

  if (devices.length === 0) return '';

  const parts = [`Online: ${active.length}`];
  if (syncing > 0) parts.push(`Syncing: ${syncing}`);
  if (waiting > 0) parts.push(`Waiting: ${waiting}`);

  return `
    <div class="tl-summary-bar">
      <span class="tl-summary-info">${escapeHtml(parts.join(' · '))}</span>
      ${versionMismatch ? `<span class="tl-version-warn">Update recommended</span>` : ''}
    </div>`;
}

function _renderTeamActivityTab() {
  // State-specific messages — tabs are always visible; content reflects realtime state
  if (!_realtimeStatus || _realtimeStatus === 'disabled') {
    return `<div class="tl-tab-empty">Realtime is disabled.<br><span>Enable Team Live &amp; Online Registry in Settings.</span></div>`;
  }
  if (_realtimeStatus === 'not-configured') {
    return `<div class="tl-tab-empty">Realtime is not configured.<br><span>Add a server URL in Settings.</span></div>`;
  }
  if ((_realtimeStatus === 'offline' || _realtimeStatus === 'connecting' || _realtimeStatus === 'reconnecting')
      && _teamDevices.size === 0) {
    return `<div class="tl-tab-empty">Team Live unavailable.<br><span>AutoIngest will continue working normally.</span></div>`;
  }

  const now     = Date.now();
  const devices = Array.from(_teamDevices.values());

  if (devices.length === 0) {
    return `<div class="tl-tab-empty">No team activity yet.<br><span>Connected devices will appear here.</span></div>`;
  }

  const active    = devices.filter(d => (now - new Date(d.updatedAt || 0).getTime()) < TL_STALE_MS);
  const stale     = devices.filter(d => { const age = now - new Date(d.updatedAt || 0).getTime(); return age >= TL_STALE_MS && age < TL_VERY_STALE_MS; });
  const veryStale = devices.filter(d => (now - new Date(d.updatedAt || 0).getTime()) >= TL_VERY_STALE_MS);

  const activeHTML = `
    <p class="tl-section-label">Active Now</p>
    ${active.length > 0
      ? `<div class="tl-device-list">${active.map(d => _tlDeviceCard(d, false)).join('')}</div>`
      : `<p class="tl-empty-sub" style="padding:8px 0 14px">No active devices right now.</p>`}`;

  const staleHTML = stale.length > 0
    ? `<div class="tl-device-list">${stale.map(d => _tlDeviceCard(d, true)).join('')}</div>` : '';

  const veryStaleHTML = veryStale.length > 0 ? `
    <div class="tl-recently-seen">
      <p class="tl-recently-seen-label">Recently Seen</p>
      <div class="tl-device-list">${veryStale.map(d => _tlDeviceCard(d, true)).join('')}</div>
    </div>` : '';

  const recentItems = _teamActivity.slice(0, 15);
  const feedHTML = recentItems.length > 0 ? `
    <div class="tl-feed">
      <p class="tl-feed-label">Recent Team Activity</p>
      ${recentItems.map(item => {
        const who  = item.userName || item.deviceName || 'Device';
        const verb = _tlModeLabel(item.mode);
        const ev   = item.eventFolderName ? escapeHtml(item.eventFolderName) : '';
        return `
        <div class="tl-feed-item">
          <div class="tl-feed-left">
            ${ev ? `<div class="tl-feed-event" title="${ev}">${ev}</div>` : ''}
            <div class="tl-feed-meta">${escapeHtml(verb)} · ${escapeHtml(who)}</div>
          </div>
          <span class="tl-feed-time">${_tlRelativeTime(item.ts)}</span>
        </div>`;
      }).join('')}
    </div>` : '';

  return activeHTML + staleHTML + veryStaleHTML + feedHTML;
}

function _renderSyncQueueTab() {
  const now     = Date.now();
  const devices = Array.from(_teamDevices.values());
  const slots   = _tlSlotStatus?.slots        || [];
  const queue   = _tlSlotStatus?.queue        || [];
  const maxC    = _tlSlotStatus?.maxConcurrent || 1;

  const syncing = devices.filter(d =>
    (now - new Date(d.updatedAt || 0).getTime()) < TL_STALE_MS && d.mode === 'syncing'
  );

  const withWork = Array.from(_teamDeviceHealth.values()).filter(h => {
    const dev = _teamDevices.get(h.deviceId);
    const activelySyncing = dev && dev.mode === 'syncing'
      && (now - new Date(dev.updatedAt || 0).getTime()) < TL_STALE_MS;
    return !activelySyncing && (h.pendingSyncCount > 0 || h.failedSyncCount > 0);
  });

  if (syncing.length === 0 && queue.length === 0 && withWork.length === 0) {
    return `<div class="tl-tab-empty">No pending sync work.</div>`;
  }

  let html = '';

  if (syncing.length > 0) {
    html += `<p class="tl-section-label">Currently Syncing</p><div class="tl-sync-list">`;
    for (const d of syncing) {
      const name        = d.deviceName || d.userName || 'Device';
      const hasProgress = typeof d.progressTotal === 'number' && d.progressTotal > 0;
      const detail      = hasProgress ? `${d.progressCurrent || 0} / ${d.progressTotal} files` : '';
      html += `<div class="tl-sync-row">
        <span class="tl-sync-name">${escapeHtml(name)}</span>
        ${detail ? `<span class="tl-sync-detail">${escapeHtml(detail)}</span>` : ''}
        <span class="tl-sync-status tl-sync-status--syncing">Syncing</span>
      </div>`;
    }
    html += `</div>`;
  }

  if (queue.length > 0) {
    html += `<p class="tl-section-label">Waiting for Slot</p><div class="tl-sync-list">`;
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      const name  = entry.deviceName || 'Device';
      html += `<div class="tl-sync-row">
        <span class="tl-sync-pos">${i + 1}</span>
        <span class="tl-sync-name">${escapeHtml(name)}</span>
        <span class="tl-sync-status tl-sync-status--waiting">Waiting</span>
      </div>`;
    }
    html += `</div>`;
  }

  const failed  = withWork.filter(h => h.failedSyncCount > 0);
  const pending = withWork.filter(h => h.failedSyncCount === 0);

  if (failed.length > 0) {
    html += `<p class="tl-section-label">Sync Issues</p><div class="tl-sync-list">`;
    for (const h of failed) {
      const dev  = _teamDevices.get(h.deviceId);
      const name = dev?.deviceName || dev?.userName || 'Device';
      html += `<div class="tl-sync-row">
        <span class="tl-sync-name">${escapeHtml(name)}</span>
        <span class="tl-sync-detail">${h.failedSyncCount} failed</span>
        <span class="tl-sync-status tl-sync-status--issue">Issue</span>
      </div>`;
    }
    html += `</div>`;
  }

  if (pending.length > 0) {
    html += `<p class="tl-section-label">Pending Sync</p><div class="tl-sync-list">`;
    for (const h of pending) {
      const dev  = _teamDevices.get(h.deviceId);
      const name = dev?.deviceName || dev?.userName || 'Device';
      html += `<div class="tl-sync-row">
        <span class="tl-sync-name">${escapeHtml(name)}</span>
        <span class="tl-sync-detail">${h.pendingSyncCount} pending</span>
        <span class="tl-sync-status tl-sync-status--pending">Pending</span>
      </div>`;
    }
    html += `</div>`;
  }

  if (_tlSlotStatus) {
    html += `<p class="tl-sync-note">Sync scheduling · max ${maxC} concurrent · ${slots.length} active · ${queue.length} queued</p>`;
  }

  return html;
}

function _renderEventReadinessTab() {
  const activeData = (typeof EventCreator !== 'undefined' && EventCreator.getActiveEventData)
    ? EventCreator.getActiveEventData() : null;

  if (!activeData?.event?.name) {
    return `<div class="tl-tab-empty">No active event selected.<br><span>Select an event to see readiness across devices.</span></div>`;
  }

  const localColl  = activeData.coll?.name  || null;
  const localEvent = activeData.event?.name || null;
  const now        = Date.now();

  const inEvent = Array.from(_teamDevices.values()).filter(d =>
    d.collectionName === localColl && d.eventFolderName === localEvent
  );

  if (inEvent.length === 0) {
    return `
      <p class="tl-section-label">Event: ${escapeHtml(localEvent)}</p>
      <div class="tl-tab-empty">No other devices active in this event.</div>`;
  }

  let pendingN = 0, issueN = 0, unknownN = 0;

  const rows = inEvent.map(d => {
    const age     = now - new Date(d.updatedAt || 0).getTime();
    const isStale = age >= TL_VERY_STALE_MS;
    const health  = _teamDeviceHealth.get(d.deviceId);
    const name    = [d.userName, d.deviceName].filter(Boolean).join(' · ') || 'Device';

    let readiness, cls;
    if (isStale)                            { readiness = 'Offline';             cls = 'tl-ready--offline';  unknownN++; }
    else if (health?.failedSyncCount > 0)   { readiness = 'Sync issue';          cls = 'tl-ready--pending';  issueN++; }
    else if (health?.pendingSyncCount > 0)  { readiness = `Pending: ${health.pendingSyncCount}`; cls = 'tl-ready--pending'; pendingN++; }
    else if (d.mode === 'syncing')          { readiness = 'Syncing';             cls = 'tl-ready--pending';  pendingN++; }
    else if (d.mode === 'importing')        { readiness = 'Importing';           cls = 'tl-ready--pending';  pendingN++; }
    else if (!health)                       { readiness = 'Unknown';             cls = 'tl-ready--unknown';  unknownN++; }
    else                                    { readiness = 'Complete';            cls = 'tl-ready--ok'; }

    return `<div class="tl-readiness-row">
      <span class="tl-ready-device">${escapeHtml(name)}</span>
      <span class="tl-ready-status ${cls}">${escapeHtml(readiness)}</span>
    </div>`;
  }).join('');

  const summaryParts = [];
  if (pendingN > 0) summaryParts.push(`Pending on ${pendingN}`);
  if (issueN   > 0) summaryParts.push(`Issues on ${issueN}`);
  if (unknownN > 0) summaryParts.push(`Unknown on ${unknownN}`);
  const summaryNote = summaryParts.length > 0
    ? `<p class="tl-readiness-summary">${escapeHtml(summaryParts.join(' · '))}</p>` : '';

  return `
    <p class="tl-section-label">Event: ${escapeHtml(localEvent)}</p>
    ${summaryNote}
    <div class="tl-readiness-rows">${rows}</div>
    <p class="tl-ready-advisory">Advisory only — does not write to event.json.</p>`;
}

function _renderDevicesTab() {
  const now      = Date.now();
  const devices  = Array.from(_teamDevices.values());
  const localVer = window._tlLocalAppVersion || null;

  if (devices.length === 0) {
    return `<div class="tl-tab-empty">No other devices online.</div>`;
  }

  const rows = devices.map(d => {
    const age     = now - new Date(d.updatedAt || 0).getTime();
    const isIdle  = age >= TL_STALE_MS;  // connected but no recent activity
    const health  = _teamDeviceHealth.get(d.deviceId);
    const _primary  = d.userName || d.deviceName || 'Device';
    const _secondary = d.userName && d.deviceName && d.deviceName !== d.userName ? d.deviceName : null;
    const name      = _primary;
    const op        = _secondary;
    const ver       = health?.appVersion || null;
    const verMismatch = _tlVerIsOlder(ver, localVer);

    const healthParts = [];
    if (health) {
      if (health.failedSyncCount  > 0) healthParts.push(`${health.failedSyncCount} sync failed`);
      else if (health.pendingSyncCount > 0) healthParts.push(`${health.pendingSyncCount} pending`);
      if (!health.nasConnected)        healthParts.push('Archive disconnected');
    }

    return `<div class="tl-device-card${isIdle ? ' tl-device-card--stale' : ''}">
      <div class="tl-device-avatar">${escapeHtml(_tlInitials(name))}</div>
      <div class="tl-device-info">
        <p class="tl-device-name">${escapeHtml(name)}</p>
        ${op ? `<p class="tl-device-operator">${escapeHtml(op)}</p>` : ''}
        <div class="tl-device-status">
          <span class="tl-status-dot tl-status-dot--${isIdle ? 'idle' : 'viewing'}"></span>
          <span class="tl-status-label">${isIdle ? 'Idle' : 'Online'}</span>
          ${ver ? `<span class="tl-status-sep">·</span><span class="tl-status-label">v${escapeHtml(ver)}</span>` : ''}
          ${verMismatch ? `<span class="tl-version-warn tl-version-warn--inline">Update recommended</span>` : ''}
        </div>
        ${healthParts.length > 0 ? `<p class="tl-device-health">${escapeHtml(healthParts.join(' · '))}</p>` : ''}
      </div>
      <div class="tl-device-time">${_tlRelativeTime(d.updatedAt)}</div>
    </div>`;
  }).join('');

  return `<div class="tl-device-list">${rows}</div>`;
}

function _renderTeamLiveBody() {
  const summaryBar = _renderTlSummaryBar();
  const innerTabs  = _renderTeamLiveInnerTabs();

  let content;
  switch (_tlInnerTab) {
    case 'sync':       content = _renderSyncQueueTab();      break;
    case 'readiness':  content = _renderEventReadinessTab(); break;
    case 'devices':    content = _renderDevicesTab();        break;
    default:           content = _renderTeamActivityTab();   break;
  }

  return `
    <div class="tl-wrap">
      ${summaryBar}
      ${innerTabs}
      <div class="tl-inner-content">${content}</div>
    </div>`;
}

function _onTeamUpdate(data) {
  if (!data || typeof data !== 'object') return;

  if (data.type === 'device:activity') {
    const norm = _tlNormalizeDevice(data);
    if (!norm.deviceId) return;
    _teamDevices.set(norm.deviceId, norm);
    // Only add to feed on meaningful state changes, not throttled progress ticks.
    const prev = _teamActivity[0];
    const isSameMode = prev?.deviceId === norm.deviceId && prev?.mode === norm.mode && prev?.eventFolderName === norm.eventFolderName;
    if (!isSameMode) {
      _teamActivity = [norm, ..._teamActivity].slice(0, TL_MAX_ACTIVITY);
    }
  } else if (data.type === 'device:activity:snapshot') {
    const activities = Array.isArray(data.activities) ? data.activities : [];
    // Use current time as updatedAt for snapshot entries: the snapshot is the server
    // confirming these devices are online now. Their stored activity ts may be stale.
    const snapshotTs = new Date().toISOString();
    for (const act of activities) {
      if (act?.deviceId && !_teamDevices.has(act.deviceId)) {
        const norm = _tlNormalizeDevice(act);
        norm.updatedAt = snapshotTs;
        _teamDevices.set(act.deviceId, norm);
      }
    }
  } else if (data.type === 'device:offline') {
    if (data.deviceId) {
      _teamDevices.delete(data.deviceId);
      _teamDeviceHealth.delete(data.deviceId);
    }
  } else if (data.type === 'device:health') {
    if (data.deviceId) {
      _teamDeviceHealth.set(data.deviceId, {
        deviceId:         data.deviceId,
        appVersion:       data.appVersion       || null,
        nasConnected:     !!data.nasConnected,
        stagingAvailable: !!data.stagingAvailable,
        pendingSyncCount: typeof data.pendingSyncCount === 'number' ? data.pendingSyncCount : 0,
        failedSyncCount:  typeof data.failedSyncCount  === 'number' ? data.failedSyncCount  : 0,
        ts:               data.ts || new Date().toISOString(),
      });
    }
  }

  if (_alActiveMode === 'team' && document.getElementById('activityLogModal')?.classList.contains('open')) {
    _refreshTeamLivePanel();
  }
}

function _onSyncSlotGranted(data) {
  const jobId = data?.jobId;
  if (!jobId || !_slotWaiting.has(jobId)) return;
  _slotWaiting.delete(jobId);
  // The renderer was waiting for this slot — proceed with the sync.
  _sqDoSync(jobId).catch(() => {});
}

function _onSyncSlotUpdate(data) {
  if (!data || typeof data !== 'object') return;
  _tlSlotStatus = {
    slots:         Array.isArray(data.slots) ? data.slots : [],
    queue:         Array.isArray(data.queue) ? data.queue : [],
    maxConcurrent: typeof data.maxConcurrent === 'number' ? data.maxConcurrent : 1,
  };
  if (_alActiveMode === 'team' && document.getElementById('activityLogModal')?.classList.contains('open')) {
    _refreshTeamLivePanel();
  }
}

async function _loadDurableMetaRun(eventPath) {
  if (!eventPath) { _metaDurableRun = null; _metaDurableRunPath = null; return; }
  try {
    const run = await window.api.getMetadataLastRun(eventPath);
    _metaDurableRun = run || null;
    _metaDurableRunPath = run ? eventPath : null;
  } catch {
    _metaDurableRun = null;
    _metaDurableRunPath = null;
  }
}

// eventPath: explicit scope (title bar passes active event); null → uses _alCurrentEventPath (AL).
// When _metaBatchEventPath is falsy the batch is treated as unscoped (backward compat).
function _computeMetaStatus(eventPath) {
  const scope = eventPath ?? _alCurrentEventPath;

  // Running — only for the event this batch was started for.
  if (_metaBatchId && (!_metaBatchEventPath || _metaBatchEventPath === scope)) {
    const processed = _metaBatchDone + _metaBatchFailed + _metaBatchSkipped;
    if (processed < _metaBatchTotal) return 'running';
  }
  // Outdated overrides applied/partial/failed, scoped to the viewed/active event.
  if (_metaOutdatedPath && scope === _metaOutdatedPath) return 'outdated';
  // Fall back to durable disk state when no live batch or batch is for a different event.
  const hasDurable = _metaDurableRun && _metaDurableRunPath === scope;
  if (!_metaBatchId) return hasDurable ? _metaDurableRun.status : 'idle';
  // Batch result is only meaningful when the batch ran for the scoped event.
  if (_metaBatchEventPath && _metaBatchEventPath !== scope) return hasDurable ? _metaDurableRun.status : 'idle';
  if (_metaBatchFailed === 0) return 'applied';
  if (_metaBatchDone === 0 && _metaBatchSkipped === 0) return 'failed';
  return 'partial';
}

function _buildImportSection(summary, issueCount) {
  if (!summary) {
    return `
      <div class="al-empty">
        <div class="al-empty-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        </div>
        <div class="al-empty-title">No imports recorded yet</div>
        <p>Imports will appear here after the first ingest.</p>
      </div>`;
  }

  const mediaParts = [`${summary.totalPhotos} photo${summary.totalPhotos === 1 ? '' : 's'}`];
  if (summary.totalVideos > 0) mediaParts.push(`${summary.totalVideos} video${summary.totalVideos === 1 ? '' : 's'}`);
  const sessionCount = summary.entries.length;
  const sessionLabel = `${sessionCount} import${sessionCount === 1 ? '' : 's'}`;
  const lastOrWarn   = issueCount > 0
    ? `<span class="al-summary-stat al-summary-warn">Check Imports</span>`
    : (summary.lastImport
        ? `<span class="al-summary-stat">${SVG.clock} Last by ${escapeHtml(summary.lastImport.photographer)} &middot; ${escapeHtml(formatDate(summary.lastImport.timestamp))}</span>`
        : '');
  const summaryHTML = `
    <div class="al-summary-row">
      <span class="al-summary-stat">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
        ${mediaParts.join(' &bull; ')}
      </span>
      <span class="al-summary-stat">${escapeHtml(sessionLabel)}</span>
      ${lastOrWarn}
    </div>`;

  const groups    = _groupEntriesByDate(summary.entries);
  const groupsHTML = groups.map(({ date, entries }) => {
    const entriesHTML = entries.map(entry => {
      const counts    = mediaCountLabel(entry.photos, entry.videos);
      const badgeHTML = _hasEntryIssue(entry)
        ? `<span class="al-entry-badge al-entry-badge--warn">Check</span>`
        : '';
      const qParts = [];
      if (entry.skipped    > 0) qParts.push(`${entry.skipped} skipped`);
      if (entry.duplicates > 0) qParts.push(`${entry.duplicates} duplicate${entry.duplicates === 1 ? '' : 's'}`);
      const qualityHTML = qParts.length > 0
        ? `<div class="al-entry-quality">${escapeHtml(qParts.join(' • '))}</div>`
        : '';
      const sourceHTML     = `<div class="al-entry-source">Source: ${_formatImportSource(entry.source)}</div>`;
      const importedByName = (entry.importedBy?.name && typeof entry.importedBy.name === 'string')
        ? escapeHtml(entry.importedBy.name)
        : 'Not recorded';
      const importedByHTML = `<div class="al-entry-source">Imported by: ${importedByName}</div>`;
      return `
        <div class="al-entry">
          <div class="al-entry-header">
            <span class="al-entry-photographer">${escapeHtml(entry.photographer)}</span>
            <span class="al-entry-time">${escapeHtml(formatDate(entry.timestamp))}</span>
          </div>
          <div class="al-entry-meta">
            <span class="al-entry-component">${escapeHtml(entry.componentName)}</span>
            ${badgeHTML}
            <span class="al-entry-counts">${escapeHtml(counts)}</span>
          </div>
          ${qualityHTML}
          ${sourceHTML}
          ${importedByHTML}
        </div>`;
    }).join('');
    return `
      <div class="al-date-group">
        <div class="al-date-label">${escapeHtml(date)}</div>
        <div class="al-date-entries">${entriesHTML}</div>
      </div>`;
  }).join('');

  return `
    ${summaryHTML}
    <div class="al-divider"></div>
    <p class="al-section-label">Import History</p>
    ${groupsHTML}
    <div class="al-verify-area">
      <button class="al-verify-btn" id="alVerifyBtn" type="button">Verify Integrity</button>
      <div id="alVerifyResult"></div>
    </div>`;
}

function _buildMetadataSection(idPrefix = 'al', eventPath = _alCurrentEventPath, importEntries = _alLastImportEntries) {
  const hasImports  = importEntries.length > 0;
  const reapplyArea = hasImports
    ? `<div class="al-reapply-area" id="${idPrefix}ReapplyArea"><button class="al-reapply-btn" id="${idPrefix}ReapplyMetaBtn" type="button"${eventPath ? '' : ' disabled'}>Reapply Metadata</button></div>`
    : '';

  const status = _computeMetaStatus();

  if (status === 'idle') {
    return `<p class="al-inline-empty">No metadata activity yet.</p>${reapplyArea}`;
  }

  // Whether we're showing data from the durable disk record vs. the live session batch.
  const scope = eventPath;
  const isLiveBatch = !!_metaBatchId && (!_metaBatchEventPath || _metaBatchEventPath === scope);
  const useDurable = !isLiveBatch && _metaDurableRun && _metaDurableRunPath === scope;

  // ── Status card ────────────────────────────────────────────────────────────
  let statusCard;
  if (status === 'running') {
    const processed = _metaBatchDone + _metaBatchFailed + _metaBatchSkipped;
    statusCard = `
      <div class="al-summary-row al-meta-status-card">
        <span class="al-status-dot al-status-dot--running"></span>
        <span class="al-status-label">Running</span>
        <span class="al-summary-stat">${processed} / ${_metaBatchTotal} processed</span>
      </div>`;
  } else {
    const dotMod   = { applied: 'al-status-dot--applied', partial: 'al-status-dot--partial', failed: 'al-status-dot--failed', outdated: 'al-status-dot--outdated' }[status] || 'al-status-dot--failed';
    const labelTxt = { applied: 'Applied', partial: 'Partial', failed: 'Failed', outdated: 'Outdated' }[status] || 'Unknown';
    let tsText, totalFiles, failedCount;
    if (useDurable) {
      tsText     = _metaDurableRun.timestamp ? new Date(_metaDurableRun.timestamp).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null;
      totalFiles = (_metaDurableRun.processed || 0) + (_metaDurableRun.skipped || 0);
      failedCount = _metaDurableRun.failed || 0;
    } else {
      tsText     = _metaBatchTimestamp ? new Date(_metaBatchTimestamp).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null;
      totalFiles  = _metaBatchTotal;
      failedCount = _metaBatchFailed;
    }
    const hintHtml = status === 'outdated'
      ? `<p class="al-outdated-hint">Event details changed after last metadata run. Reapply metadata to update archived files.</p>`
      : '';
    statusCard = `
      <div class="al-summary-row al-meta-status-card">
        <span class="al-status-dot ${dotMod}"></span>
        <span class="al-status-label">${escapeHtml(labelTxt)}</span>
        ${tsText ? `<span class="al-summary-stat">Last run: <strong>${escapeHtml(tsText)}</strong></span>` : ''}
        ${status !== 'outdated' ? `<span class="al-summary-stat">Files: <strong>${totalFiles}</strong> <span class="al-summary-muted">(incl. videos)</span></span>` : ''}
        ${status !== 'outdated' ? `<span class="al-summary-stat${failedCount > 0 ? ' al-summary-warn' : ''}">Failed: <strong>${failedCount}</strong></span>` : ''}
      </div>
      ${hintHtml}`;
  }

  // ── Metadata grouping breakdown ───────────────────────────────────────────
  let breakdownHtml = '';
  if (useDurable && _metaDurableRun.metadataSummary) {
    breakdownHtml = `<p class="al-section-sublabel">Metadata applied using grouping</p>
       <div class="al-breakdown">
         ${_metaDurableRun.metadataSummary.map(row =>
           `<div class="al-breakdown-row">
             <span class="al-breakdown-tag">${escapeHtml(row.tag)}</span>
             <span class="al-breakdown-count">${row.fileCount} file${row.fileCount !== 1 ? 's' : ''}</span>
           </div>`).join('')}
       </div>`;
  } else if (_metaBatchGroupsSnapshot) {
    breakdownHtml = `<p class="al-section-sublabel">Metadata applied using grouping</p>
       <div class="al-breakdown">
         ${_metaBatchGroupsSnapshot.map(row => {
           const tagLabel = row.metadataTags === null
             ? '(default)'
             : row.metadataTags.length === 0
               ? 'No event keyword'
               : escapeHtml(row.metadataTags.join(' + '));
           return `<div class="al-breakdown-row">
             <span class="al-breakdown-tag">${escapeHtml(row.label)}: ${tagLabel}</span>
             <span class="al-breakdown-count">${row.fileCount} file${row.fileCount !== 1 ? 's' : ''}</span>
           </div>`;
         }).join('')}
       </div>`;
  }

  // ── Failed file list — suppressed when outdated or showing durable (no per-file error detail stored) ──
  const MAX_ERROR_ROWS = 20;
  let failedRows = '';
  if (!useDurable && status !== 'outdated') {
    if (_metaBatchErrors.length > 0) {
      const visible  = _metaBatchErrors.slice(0, MAX_ERROR_ROWS);
      const overflow = _metaBatchErrors.length - visible.length;
      failedRows = visible.map(e =>
        `<div class="al-entry al-entry--error">
          <div class="al-entry-header">
            <span class="al-entry-photographer">${escapeHtml(e.file)}</span>
            <span class="al-entry-badge al-entry-badge--warn">Failed</span>
          </div>
          <div class="al-entry-source">${escapeHtml(e.error || 'Unknown error')}</div>
        </div>`).join('');
      if (overflow > 0) failedRows += `<p class="al-inline-empty">…and ${overflow} more failed file${overflow === 1 ? '' : 's'}.</p>`;
    } else if (_metaBatchFailed > 0) {
      failedRows = `<p class="al-inline-empty">${_metaBatchFailed} file${_metaBatchFailed === 1 ? '' : 's'} failed — error detail unavailable.</p>`;
    }
  }

  const retryBtnHtml = (!useDurable && status !== 'outdated' && _metaBatchId && _metaBatchFailed > 0)
    ? `<button class="al-retry-btn" id="${idPrefix}RetryMetaBtn" type="button">Retry Failed</button>`
    : '';

  return `
    ${statusCard}
    ${breakdownHtml}
    ${failedRows}
    ${retryBtnHtml}
    ${reapplyArea}`;
}

function _buildSourceCleanupSection() {
  if (!_scLastBatch) return '<p class="al-inline-empty">No source cleanup activity this session.</p>';
  const { deleted, failed, timestamp, errors } = _scLastBatch;
  const statusText = failed > 0
    ? `Completed with ${failed} error${failed === 1 ? '' : 's'}`
    : `Completed — ${deleted} file${deleted === 1 ? '' : 's'} removed`;
  const failedRows = errors.length > 0
    ? errors.map(e =>
        `<div class="al-entry al-entry--error">
          <div class="al-entry-header">
            <span class="al-entry-photographer">${escapeHtml(e.file)}</span>
            <span class="al-entry-badge al-entry-badge--warn">Failed</span>
          </div>
          <div class="al-entry-source">${escapeHtml(e.error)}</div>
        </div>`).join('')
    : (failed > 0 ? `<p class="al-inline-empty">${failed} file${failed === 1 ? '' : 's'} failed — error detail unavailable.</p>` : '');
  return `
    <div class="al-meta-summary">
      <span class="al-summary-stat">Removed: <strong>${deleted}</strong></span>
      <span class="al-summary-stat${failed > 0 ? ' al-summary-warn' : ''}">Failed: <strong>${failed}</strong></span>
      <span class="al-summary-stat">${SVG.clock} ${escapeHtml(formatDate(new Date(timestamp).toISOString()))}</span>
    </div>
    <div class="al-meta-status${failed > 0 ? ' al-meta-status--error' : ' al-meta-status--ok'}">${escapeHtml(statusText)}</div>
    ${failedRows}`;
}

function _buildErrorsSection(importEntries) {
  const importErrors  = (importEntries || []).filter(_hasEntryIssue);
  const cleanupFailed = _scLastBatch?.failed || 0;
  if (importErrors.length === 0 && _metaBatchFailed === 0 && cleanupFailed === 0) {
    return '<p class="al-inline-empty">No errors recorded.</p>';
  }
  let html = '';
  if (importErrors.length > 0) {
    const rows = importErrors.map(entry => `
      <div class="al-entry al-entry--error">
        <div class="al-entry-header">
          <span class="al-entry-photographer">${escapeHtml(entry.photographer)}</span>
          <span class="al-entry-time">${escapeHtml(formatDate(entry.timestamp))}</span>
        </div>
        <div class="al-entry-meta">
          <span class="al-entry-component">${escapeHtml(entry.componentName)}</span>
          <span class="al-entry-badge al-entry-badge--warn">Check</span>
          <span class="al-entry-counts">${escapeHtml(mediaCountLabel(entry.photos, entry.videos))}</span>
        </div>
      </div>`).join('');
    html += `<p class="al-section-sublabel">Import Issues</p>${rows}`;
  }
  if (_metaBatchFailed > 0) {
    const rows = _metaBatchErrors.length > 0
      ? _metaBatchErrors.map(e =>
          `<div class="al-entry al-entry--error">
            <div class="al-entry-header">
              <span class="al-entry-photographer">${escapeHtml(e.file)}</span>
              <span class="al-entry-badge al-entry-badge--warn">Failed</span>
            </div>
            <div class="al-entry-source">${escapeHtml(e.error || 'Unknown error')}</div>
          </div>`).join('')
      : `<p class="al-inline-empty">${_metaBatchFailed} file${_metaBatchFailed === 1 ? '' : 's'} failed — error detail unavailable.</p>`;
    html += `<p class="al-section-sublabel">Metadata Failures</p>${rows}`;
  }
  if (cleanupFailed > 0) {
    const rows = (_scLastBatch?.errors || []).length > 0
      ? _scLastBatch.errors.map(e =>
          `<div class="al-entry al-entry--error">
            <div class="al-entry-header">
              <span class="al-entry-photographer">${escapeHtml(e.file)}</span>
              <span class="al-entry-badge al-entry-badge--warn">Failed</span>
            </div>
            <div class="al-entry-source">${escapeHtml(e.error)}</div>
          </div>`).join('')
      : `<p class="al-inline-empty">${cleanupFailed} file${cleanupFailed === 1 ? '' : 's'} failed — error detail unavailable.</p>`;
    html += `<p class="al-section-sublabel">Source Cleanup Failures</p>${rows}`;
  }
  return html;
}

function _wireAlTabs() {
  const tabs = document.getElementById('alBody')?.querySelector('.al-tabs');
  if (!tabs) return;
  tabs.querySelectorAll('.al-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      tabs.querySelectorAll('.al-tab-btn').forEach(b => b.classList.remove('al-tab-btn--active'));
      btn.classList.add('al-tab-btn--active');
      tabs.dataset.active = btn.dataset.tab;
    });
  });
}

// Dispatches to the correct live-refresh function for a given control-set namespace.
// 'al' = Activity Log's own copy (renderer.js _refreshAlMetadataPanel).
// 'ms' = Metadata Management modal's copy (_refreshMsApplyStatusPanel).
function _refreshMetaApplyPanel(idPrefix) {
  if (idPrefix === 'ms') { _refreshMsApplyStatusPanel(); }
  else { _refreshAlMetadataPanel(); }
}

function _wireAlRetryBtn(idPrefix = 'al') {
  const btn = document.getElementById(`${idPrefix}RetryMetaBtn`);
  if (!btn) return;
  btn.addEventListener('click', async () => {
    if (!_metaBatchId || btn.disabled) return;
    btn.disabled      = true;
    btn.textContent   = 'Retrying…';
    _metaRetryPending = true;
    try {
      await window.api.retryMetadata(_metaBatchId);
    } catch {
      _metaRetryPending = false;
      btn.disabled    = false;
      btn.textContent = 'Retry Failed';
    }
  });
}

function _wireAlReapplyBtn(idPrefix = 'al', eventPath = _alCurrentEventPath, importEntries = _alLastImportEntries) {
  const btn = document.getElementById(`${idPrefix}ReapplyMetaBtn`);
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (!eventPath || btn.disabled) return;
    const estimatedFiles = importEntries.reduce(
      (sum, e) => sum + (e.photos || 0) + (e.videos || 0), 0
    );
    if (estimatedFiles > REAPPLY_CONFIRM_THRESHOLD) {
      _showReapplyConfirm(estimatedFiles, idPrefix, eventPath);
    } else {
      _doReapply(idPrefix, eventPath);
    }
  });
}

function _showReapplyConfirm(estimatedFiles, idPrefix = 'al', eventPath = _alCurrentEventPath) {
  const area = document.getElementById(`${idPrefix}ReapplyArea`);
  if (!area) return;
  area.innerHTML = `
    <p class="al-reapply-confirm-msg">Reapply metadata to ${estimatedFiles} file${estimatedFiles === 1 ? '' : 's'}? This will overwrite existing metadata fields managed by AutoIngest.</p>
    <div class="al-reapply-confirm-btns">
      <button class="al-reapply-confirm-cancel" id="${idPrefix}ReapplyCancel" type="button">Cancel</button>
      <button class="al-reapply-confirm-go" id="${idPrefix}ReapplyConfirmGo" type="button">Reapply</button>
    </div>`;
  document.getElementById(`${idPrefix}ReapplyCancel`)?.addEventListener('click', () => _refreshMetaApplyPanel(idPrefix));
  document.getElementById(`${idPrefix}ReapplyConfirmGo`)?.addEventListener('click', () => _doReapply(idPrefix, eventPath));
}

async function _doReapply(idPrefix = 'al', eventPath = _alCurrentEventPath) {
  if (!eventPath) return;
  _metaReapplyPending = true;
  const btn = document.getElementById(`${idPrefix}ReapplyMetaBtn`);
  if (btn) { btn.disabled = true; btn.textContent = 'Applying…'; }
  let res;
  try {
    res = await window.api.reapplyEventMetadata(eventPath);
  } catch {
    _metaReapplyPending = false;
    _refreshMetaApplyPanel(idPrefix);
    showMessage('Reapply failed — could not reach main process', 6000);
    return;
  }
  if (!res?.ok) {
    _metaReapplyPending = false;
    _refreshMetaApplyPanel(idPrefix);
    showMessage(`Reapply failed — ${res?.error || 'unknown error'}`, 6000);
  }
  // On success: leave pending; batch_complete/_refreshAlMetadataPanel or
  // _refreshMsApplyStatusPanel (per idPrefix) resets the panel.
}

function _refreshAlMetadataPanel() {
  if (!document.getElementById('activityLogModal')?.classList.contains('open')) return;
  const panel = document.getElementById('alBody')?.querySelector('.al-panel--section[data-tabs~="metadata"]');
  if (!panel) return;
  panel.innerHTML = `<p class="al-section-label">Metadata</p>${_buildMetadataSection('al', _alCurrentEventPath, _alLastImportEntries)}`;
  _wireAlRetryBtn('al');
  _wireAlReapplyBtn('al', _alCurrentEventPath, _alLastImportEntries);
}

// Metadata Management modal's own copy of the Apply/Status/Retry/Reapply surface —
// independently sourced from _msCurrentEventPath/_msLastImportEntries (see their
// declaration above). Never reads _alCurrentEventPath/_alLastImportEntries, so it
// cannot show or act on whatever event Activity Log happens to have open.
function _refreshMsApplyStatusPanel() {
  if (!document.getElementById('metadataSyncModal')?.classList.contains('open')) return;
  const metadataPanel = document.getElementById('msTabMetadata');
  if (!metadataPanel || metadataPanel.style.display === 'none') return;

  const contextRow = document.getElementById('msCurrentEventRow');
  if (contextRow) {
    contextRow.textContent = _msCurrentEventPath
      ? `Current Event: ${_msCurrentEventName || _msCurrentEventPath}`
      : 'Current Event: No event selected';
  }

  const panel = document.getElementById('msApplyStatusPanel');
  if (!panel) return;
  panel.innerHTML = _buildMetadataSection('ms', _msCurrentEventPath, _msLastImportEntries);
  _wireAlRetryBtn('ms');
  _wireAlReapplyBtn('ms', _msCurrentEventPath, _msLastImportEntries);
}

// Header status strip's "AutoIngest Metadata" value — the durable per-event state
// (same source as the completion-screen #sumMetadataStatusRow), never the Bridge/XMP
// pending-sync count. Kept honestly separate from "External Updates" (see
// _refreshMetadataSyncCard) so the strip never implies one direction of sync is the
// other. Runs regardless of which tab is active — a header strip, not tab content.
async function _msRefreshStripAutoIngestValue() {
  const el = document.getElementById('msStripAutoIngestVal');
  if (!el) return;
  if (!document.getElementById('metadataSyncModal')?.classList.contains('open')) return;
  if (!_msCurrentEventPath) { el.textContent = 'No event selected'; return; }
  if (!window.api?.getMetadataEventState) { el.textContent = 'Unavailable'; return; }
  try {
    const metadataState = await window.api.getMetadataEventState(_msCurrentEventPath);
    const info = metadataState?.state ? METADATA_STATE_LABELS[metadataState.state] : null;
    el.textContent = info ? info.label : (metadataState?.state || 'Unknown');
  } catch {
    el.textContent = 'Unavailable';
  }
}

function _refreshAlErrorBadge() {
  const body = document.getElementById('alBody');
  if (!body) return;
  const btn = body.querySelector('.al-tab-btn[data-tab="errors"]');
  if (!btn) return;
  const issueCount = _getEventIssueCount(_alLastImportEntries);
  const errorCount = issueCount + _metaBatchFailed + (_scLastBatch?.failed || 0);
  const existing   = btn.querySelector('.al-tab-badge');
  if (errorCount > 0) {
    if (existing) {
      existing.textContent = String(errorCount);
    } else {
      btn.insertAdjacentHTML('beforeend', ` <span class="al-tab-badge">${errorCount}</span>`);
    }
  } else {
    existing?.remove();
  }
}

function _refreshAlErrorsPanel() {
  if (!document.getElementById('activityLogModal')?.classList.contains('open')) return;
  const panel = document.getElementById('alBody')?.querySelector('.al-panel--section[data-tabs~="errors"]');
  if (!panel) return;
  panel.innerHTML = `<p class="al-section-label">Errors</p>${_buildErrorsSection(_alLastImportEntries)}`;
  _refreshAlErrorBadge();
}

function _buildImportSourceMeta() {
  if (!activeSource) {
    return { type: 'unknown', label: 'Unknown source', path: '' };
  }
  return {
    type:  activeSource.type || 'unknown',
    label: activeSource.name || 'Unknown source',
    path:  activeSource.path || '',
  };
}

function _formatImportSource(source) {
  if (!source || typeof source !== 'object') return 'Not recorded';
  const label = typeof source.label === 'string' ? source.label.trim() : '';
  const p     = typeof source.path  === 'string' ? source.path.trim()  : '';
  if (!label) return 'Not recorded';
  if (p && p !== label) return `${escapeHtml(label)} &middot; ${escapeHtml(p)}`;
  return escapeHtml(label);
}

function _wireAlVerifyBtn() {
  document.getElementById('alVerifyBtn')
    ?.addEventListener('click', _runAlVerify);
}

async function _runAlVerify() {
  const btn    = document.getElementById('alVerifyBtn');
  const result = document.getElementById('alVerifyResult');
  if (!btn || !result || !_alCurrentEventPath) return;

  btn.disabled    = true;
  btn.textContent = 'Verifying…';
  result.innerHTML = '';

  let res;
  try {
    res = await window.api.verifyEventIntegrity(_alCurrentEventPath);
  } catch {
    res = { ok: false, error: 'Verification failed' };
  }

  btn.disabled    = false;
  btn.textContent = 'Verify Integrity';

  if (!res.ok) {
    result.innerHTML = `<div class="al-verify-result al-verify-result--error">${SVG.warn} ${escapeHtml(res.error || 'Verification error')}</div>`;
    return;
  }

  if (res.match) {
    result.innerHTML = `<div class="al-verify-result al-verify-result--ok">${SVG.check} Audit Verified &middot; ${res.actualTotal} file${res.actualTotal === 1 ? '' : 's'} on disk</div>`;
  } else {
    const delta = res.actualTotal - res.expectedTotal;
    const sign  = delta > 0 ? '+' : '';
    result.innerHTML = `<div class="al-verify-result al-verify-result--warn">${SVG.warn} Mismatch &middot; Expected: ${res.expectedTotal} &middot; Found: ${res.actualTotal} (${sign}${delta})</div>`;
  }
}

function _hasEntryIssue(entry) {
  if (!Number.isFinite(entry.timeMs))  return true;
  if (entry.photographer === '—')      return true;
  if (entry.componentName === '—')     return true;
  if (entry.photos <= 0 && entry.videos <= 0) return true;
  return false;
}

function _getEventIssueCount(entries) {
  let count = 0;
  for (const entry of entries) {
    if (_hasEntryIssue(entry)) count++;
  }
  return count;
}

function _groupEntriesByDate(entries) {
  const groups = [];
  let currentDateStr = null;
  let currentGroup   = null;
  for (const entry of entries) {
    const dateStr = new Date(entry.timeMs).toLocaleDateString(undefined, {
      day: 'numeric', month: 'long', year: 'numeric',
    });
    if (dateStr !== currentDateStr) {
      currentDateStr = dateStr;
      currentGroup = { date: dateStr, entries: [] };
      groups.push(currentGroup);
    }
    currentGroup.entries.push(entry);
  }
  return groups;
}

function _renderActivityLogBody(ev, activeData, folderName) {
  const eventName = folderName || ev?.name || ev?.folderName || activeData?.event?.name || '—';
  const collName  = activeData?.coll?.name || null;

  const collRow = collName
    ? `<p class="al-coll-name">${escapeHtml(collName)}</p>`
    : '';
  const headerPanel = `
    <div class="al-panel" data-tabs="all import metadata cleanup errors">
      <div class="al-event-header">
        <p class="al-event-name">${escapeHtml(eventName)}</p>
        ${collRow}
      </div>
    </div>`;

  const summary    = getEventImportSummary(ev);
  const issueCount = summary ? _getEventIssueCount(summary.entries) : 0;
  const errorCount = issueCount + _metaBatchFailed + (_scLastBatch?.failed || 0);
  const errorBadge = errorCount > 0
    ? ` <span class="al-tab-badge">${errorCount}</span>`
    : '';

  // ── Tab nav ────────────────────────────────────────────────────────────────
  const tabNav = `
    <nav class="al-tab-nav" role="tablist" aria-label="Activity filter">
      <button class="al-tab-btn al-tab-btn--active" data-tab="all"      type="button" role="tab">All</button>
      <button class="al-tab-btn"                    data-tab="import"   type="button" role="tab">Import</button>
      <button class="al-tab-btn"                    data-tab="metadata" type="button" role="tab">Metadata</button>
      <button class="al-tab-btn"                    data-tab="cleanup"  type="button" role="tab">Source Cleanup</button>
      <button class="al-tab-btn"                    data-tab="errors"   type="button" role="tab">Errors${errorBadge}</button>
    </nav>`;

  const entriesForErrors = summary?.entries || [];
  _alLastImportEntries   = entriesForErrors;

  return `<div class="al-tabs" data-active="all">
    ${tabNav}
    ${headerPanel}
    <div class="al-panel" data-tabs="all import">
      ${_buildImportSection(summary, issueCount)}
    </div>
    <div class="al-panel al-panel--section" data-tabs="all metadata">
      <p class="al-section-label">Metadata</p>
      ${_buildMetadataSection('al', _alCurrentEventPath, _alLastImportEntries)}
    </div>
    <div class="al-panel al-panel--section" data-tabs="all cleanup">
      <p class="al-section-label">Source Cleanup</p>
      ${_buildSourceCleanupSection()}
    </div>
    <div class="al-panel al-panel--section" data-tabs="all errors">
      <p class="al-section-label">Errors</p>
      ${_buildErrorsSection(entriesForErrors)}
    </div>
  </div>`;
}

function _renderAlPicker(events, activeFolder) {
  const options = events.map(ev => {
    const folder = ev.folderName || '';
    const sel = folder === activeFolder ? ' selected' : '';
    return `<option value="${escapeHtml(folder)}"${sel}>${escapeHtml(folder)}</option>`;
  }).join('');
  return `<span class="al-picker-label">Event</span>
    <select class="al-picker-select" id="alPickerSelect" aria-label="Select event to view">${options}</select>`;
}

async function _onAlPickerChange(e) {
  const folderName  = e.target.value;
  const activeData  = EventCreator.getActiveEventData();
  const localPanel  = document.getElementById('alLocalPanel');
  if (!localPanel || !folderName || !_alMasterPath) return;
  localPanel.innerHTML = '';

  let ev = null;
  try {
    ev = await window.api.readEventJson(_alMasterPath + '/' + folderName);
  } catch { ev = null; }

  const ctx = folderName === (activeData?.event?.name || '')
    ? activeData
    : { coll: activeData?.coll, event: { name: folderName } };
  localPanel.innerHTML = _renderActivityLogBody(ev, ctx, folderName);
  _alCurrentEventPath  = _alMasterPath ? (_alMasterPath + '/' + folderName) : null;
  _wireAlVerifyBtn();
  _wireAlTabs();
  _wireAlRetryBtn('al');
  _wireAlReapplyBtn('al', _alCurrentEventPath, _alLastImportEntries);

  if (_alCurrentEventPath) {
    _loadDurableMetaRun(_alCurrentEventPath).then(() => _refreshAlMetadataPanel());
  }
}

async function openActivityLogModal(opts = {}) {
  const overlay   = document.getElementById('activityLogModal');
  const body      = document.getElementById('alBody');
  const pickerRow = document.getElementById('alPickerRow');
  if (!overlay || !body) return;

  overlay.classList.add('open');
  document.body.style.overflow = 'hidden';
  _alActiveMode = 'local';
  body.innerHTML = '';
  if (pickerRow) { pickerRow.innerHTML = ''; pickerRow.style.display = ''; }
  setTimeout(() => document.getElementById('alCloseFooterBtn')?.focus(), 200);

  // Build shell with mode tabs and two panels — Team Live is always accessible.
  body.innerHTML = `
    <div class="al-mode-tabs" role="tablist" aria-label="Activity view">
      <button class="al-mode-tab al-mode-tab--active" data-mode="local" role="tab" aria-selected="true">Local Activity</button>
      <button class="al-mode-tab" data-mode="team" role="tab" aria-selected="false">Team Live</button>
    </div>
    <div id="alLocalPanel" class="al-mode-panel"></div>
    <div id="alTeamPanel"  class="al-mode-panel" hidden></div>`;

  _wireAlModeTabs();
  document.getElementById('alTeamPanel').innerHTML = _renderTeamLiveBody();
  _wireTeamLiveInnerTabs();

  const localPanel = document.getElementById('alLocalPanel');

  if (importMode !== 'event') {
    localPanel.innerHTML = `
      <div class="al-empty">
        <div class="al-empty-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
        </div>
        <div class="al-empty-title">Event mode only</div>
        <p>Activity Log shows import history for events.<br>Switch to Event mode and select an event to view history.</p>
      </div>`;
    return;
  }

  const master     = EventCreator.getActiveMaster();
  const activeData = EventCreator.getActiveEventData();

  if (!activeData?.eventPath) {
    localPanel.innerHTML = `
      <div class="al-empty">
        <div class="al-empty-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
        </div>
        <div class="al-empty-title">No event selected</div>
        <p>Select an event to view its import history.</p>
      </div>`;
    return;
  }

  // Emit advisory "viewing" signal to team (non-blocking, fire-and-forget).
  if (window.api.reportTeamActivity) {
    window.api.reportTeamActivity({
      mode:            'viewing',
      collectionName:  activeData.coll?.name || null,
      eventFolderName: activeData.event?.name || null,
      status:          'viewing',
    }).catch(() => {});
  }

  // Load active event immediately while scan runs in parallel.
  let currentEvent = null;
  try {
    currentEvent = await window.api.readEventJson(activeData.eventPath);
  } catch {
    localPanel.innerHTML = `
      <div class="al-empty">
        <div class="al-empty-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        </div>
        <div class="al-empty-title">Could not load event data</div>
        <p>The event file could not be read.</p>
      </div>`;
    return;
  }

  if (!currentEvent) {
    localPanel.innerHTML = `
      <div class="al-empty">
        <div class="al-empty-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
        </div>
        <div class="al-empty-title">Event not found</div>
        <p>The event file could not be found on disk.</p>
      </div>`;
    return;
  }

  const activeFolder = activeData.event?.name || '';
  localPanel.innerHTML = _renderActivityLogBody(currentEvent, activeData, activeFolder);
  _alCurrentEventPath = activeData.eventPath || null;
  _wireAlVerifyBtn();
  _wireAlTabs();
  _wireAlRetryBtn('al');
  _wireAlReapplyBtn('al', _alCurrentEventPath, _alLastImportEntries);

  // Load durable metadata state from event.json and refresh the panel once loaded.
  if (_alCurrentEventPath) {
    _loadDurableMetaRun(_alCurrentEventPath).then(() => _refreshAlMetadataPanel());
  }

  // If caller requested a specific inner tab, activate it programmatically.
  if (opts.tab) {
    const tabsEl = body.querySelector('.al-tabs');
    const targetBtn = tabsEl?.querySelector(`.al-tab-btn[data-tab="${opts.tab}"]`);
    if (tabsEl && targetBtn) {
      tabsEl.querySelectorAll('.al-tab-btn').forEach(b => b.classList.remove('al-tab-btn--active'));
      targetBtn.classList.add('al-tab-btn--active');
      tabsEl.dataset.active = opts.tab;
    }
  }

  // Scan master for all events to populate picker.
  if (!master?.path) return;
  _alMasterPath = master.path;
  let rawList = [];
  try {
    const scanResult = await window.api.scanMasterEvents(master.path);
    if (scanResult && scanResult.ok === false) {
      // A read failure is not the same as "this collection has zero events" —
      // never silently treat it as one, even for this secondary picker.
      console.warn('[ActivityLog] scanMasterEvents failed, not a genuinely empty collection:', scanResult.errorReason);
    }
    rawList = scanResult?.events || [];
  } catch (invokeErr) {
    // BUG-011 IPC-boundary investigation: this previously discarded a rejected
    // invoke() silently (e.g. an IPC/structured-clone failure) with no log at
    // all — the exact anti-pattern the fix for this same function's ok:false
    // path already addressed above. Logging only; the [] fallback is unchanged.
    console.error('[ActivityLog] scanMasterEvents invoke rejected:', invokeErr?.message || invokeErr);
    window.api.diagLog?.(`phase=RENDERER_SCAN_INVOKE_ERROR source=ActivityLog error=${JSON.stringify(invokeErr?.message || String(invokeErr))}`);
    rawList = [];
  }

  // Strip _eventJson immediately — store only lightweight picker data to prevent OOM.
  // Full event.json is loaded on demand per-event when the picker selection changes.
  _alEventList = (rawList || [])
    .filter(e => e.isParseable && !e.isCorrupt)
    .map(({ folderName, hijriDate, sequence, isLegacy }) => ({
      folderName,
      hijriDate:  hijriDate  || '',
      sequence:   sequence   || '',
      isLegacy:   isLegacy   || false,
    }));

  if (pickerRow && _alEventList.length > 1) {
    pickerRow.innerHTML = _renderAlPicker(_alEventList, activeFolder);
    document.getElementById('alPickerSelect')
      ?.addEventListener('change', _onAlPickerChange);
  }
}

function _renderInsightsBar() {
  // "Imports This Session" = session-scoped counter (0 on fresh launch), NOT the lifetime
  // importIndex. Always shows a real number, including 0.
  const impEl = document.getElementById('ovImportsVal');
  if (impEl) impEl.textContent = String(_importsThisSession);
  _refreshMetadataSyncCard();
  _msScanBackground();        // async, non-blocking — pending metadata count
  _refreshEventsThisWeek();   // async, throttled — populates "Events This Week"
}

// "Events This Week" — count of managed events created/modified in the last 7 days under the
// effective archive root. Shows a real number (including 0) when the archive is available; "—"
// only for true loading/unavailable/error. Throttled to avoid rescanning on every home render.
let _ewLastAt = 0;
let _ewBusy   = false;
const _EW_MIN_MS = 30_000;
async function _refreshEventsThisWeek({ force = false } = {}) {
  if (_ewBusy) return;
  if (!force && Date.now() - _ewLastAt < _EW_MIN_MS) return;
  _ewBusy = true;
  try {
    const r  = await window.api.countEventsThisWeek();
    const el = document.getElementById('ovEventsVal');
    if (el) el.textContent = (r && r.ok) ? String(r.count) : '—';
    if (r && r.ok) _ewLastAt = Date.now();  // only throttle after a successful read
  } catch {
    const el = document.getElementById('ovEventsVal');
    if (el) el.textContent = '—';
  } finally {
    _ewBusy = false;
  }
}

function _switchModeCard(toMode) {
  document.getElementById('heroCard')?.classList.toggle('card-active', toMode === 'event');
  document.getElementById('quickImportCard')?.classList.toggle('card-active', toMode === 'quick');
}

function _getEffectiveQuickDest() {
  return quickImportDest || EventCreator.getSessionArchiveRoot() || '';
}

function _syncQiImportBtn() {
  const btn = document.getElementById('qiImportBtn');
  if (btn) btn.disabled = !(activeSource && _getEffectiveQuickDest());
}

function _renderQuickImportCard() {
  const dest = _getEffectiveQuickDest();
  const el   = document.getElementById('qiDestPath');
  if (el) el.textContent = dest
    ? (dest.length > 60 ? '…' + dest.slice(-57) : dest)
    : 'Select a destination to continue';
  _syncQiImportBtn();
}

function _applyImportMode(mode) {
  importMode = mode;
  document.getElementById('modeEventBtn')?.classList.toggle('active', mode === 'event');
  document.getElementById('modeQuickBtn')?.classList.toggle('active', mode === 'quick');
  const srcLocal = document.getElementById('srcLocalFolder');
  if (srcLocal) srcLocal.classList.toggle('hidden', mode === 'quick');
  _switchModeCard(mode);
  if (mode === 'quick') {
    _clearHeroLastImportArea();
    _renderQuickImportCard();
  }
}

function renderHome() {
  _renderHomeContextBar();
  _renderLandingEventCard();
  _renderInsightsBar();
  _applyImportMode(importMode);
  _renderHeroLastImportArea();
}

function _updateMemCardBadge(count) {
  const badge = document.getElementById('srcMemCardBadge');
  if (badge) {
    badge.textContent = String(count);
    badge.classList.toggle('visible', count > 0);
  }
  document.getElementById('srcMemCard')?.classList.toggle('highlighted', count > 0);

  const statusEl = document.getElementById('srcMemCardStatus');
  if (statusEl) {
    statusEl.textContent = count > 0
      ? `${count} card${count > 1 ? 's' : ''} detected`
      : 'No memory cards detected';
    const dot = statusEl.previousElementSibling;
    if (dot) dot.className = count > 0 ? 'src-h-dot src-h-dot--active' : 'src-h-dot';
  }

}

async function chooseSourceFolder() {
  return await window.api.chooseDest();
}

async function selectExternalDrive() {
  const chosen = await chooseSourceFolder();
  if (!chosen) return;
  const label = chosen.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'External Drive';
  _setActiveSource({ type: 'external-drive', name: label, path: chosen });
}

async function selectLocalFolder() {
  const chosen = await chooseSourceFolder();
  if (!chosen) return;
  const label = chosen.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'Local Folder';
  _setActiveSource({ type: 'local-folder', name: label, path: chosen });
}

document.getElementById('ecBackBtn')?.addEventListener('click', () => {
  if (!EventCreator.navigateBack()) {
    if (window.CrossEventMove && CrossEventMove.cancelCreator()) return;   // EQI-3.2: back to the same Sort Dump
    if (_ecReturnsToWorkspace()) _returnToWorkspaceFromPicker(true);
    else showLanding();
  }
});
document.getElementById('emmBackBtn')?.addEventListener('click', () => EventMgmt.handleBack());
document.getElementById('emmContinueBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('emmContinueBtn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    const ok = await EventCreator.adoptSelectedEvent();
    if (!ok) console.warn('[emmContinueBtn] adoptSelectedEvent returned false — check _selectedListFolder and _scannedEvents');
    // On success, eventcreator:done fires → showLanding → modal closes. No re-enable needed.
  } finally {
    // Re-enable only if the modal is still open (adoptSelectedEvent failed silently).
    if (EventMgmt.isOpen()) btn.disabled = false;
  }
});
document.getElementById('emmCreateBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('emmCreateBtn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    await EventCreator.tryCreateEvent();
    // On success, eventcreator:done fires → showLanding → modal closes. No re-enable needed.
  } finally {
    // Re-enable only if the modal is still open (validation failed or exception thrown).
    if (EventMgmt.isOpen()) btn.disabled = false;
  }
});
document.getElementById('emmEditBtn')?.addEventListener('click', async () => {
  // Point 4: setMode first so the footer updates before the form renders.
  EventMgmt.setMode('edit');
  const ok = await EventCreator.editSelectedEvent();
  if (!ok) EventMgmt.setMode('select');
});
document.getElementById('emmSeqFoldersBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('emmSeqFoldersBtn');
  if (btn) btn.disabled = true;
  try {
    await EventCreator.openSeqModal();
  } finally {
    if (EventMgmt.isOpen() && btn) btn.disabled = false;
  }
});
document.getElementById('emmSaveBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('emmSaveBtn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    await EventCreator.saveEditedEvent();
    // On success, eventcreator:done fires → showLanding. No re-enable needed.
  } finally {
    if (EventMgmt.isOpen()) btn.disabled = false;
  }
});
document.getElementById('emmRepairBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('emmRepairBtn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    await EventCreator.tryRepairEvent();
    // On success, returns to event list with preselected event. No re-enable needed.
  } finally {
    if (EventMgmt.isOpen()) btn.disabled = false;
  }
});
document.addEventListener('eventcreator:listSelect', () => {
  const cont = document.getElementById('emmContinueBtn');
  if (cont) cont.disabled = false;
  const edit = document.getElementById('emmEditBtn');
  if (edit) edit.style.display = '';
  const seq = document.getElementById('emmSeqFoldersBtn');
  if (seq) seq.style.display = '';
});
// Point 8: deselect — restore disabled/hidden state on Continue + Edit + Sequence Folders.
document.addEventListener('eventcreator:listDeselect', () => {
  const cont = document.getElementById('emmContinueBtn');
  if (cont) cont.disabled = true;
  const edit = document.getElementById('emmEditBtn');
  if (edit) edit.style.display = 'none';
  const seq = document.getElementById('emmSeqFoldersBtn');
  if (seq) seq.style.display = 'none';
});
document.addEventListener('eventmgmt:requestClose', () => {
  if (window.CrossEventMove && CrossEventMove.cancelCreator()) return;   // EQI-3.2: back to the same Sort Dump
  // Picker opened from the Import workspace → dismissing it returns to that same workspace.
  if (_ecReturnsToWorkspace()) { _returnToWorkspaceFromPicker(true); return; }
  showLanding();
});
document.addEventListener('eventcreator:openArchiveLocations', () => _alocOpen());
document.addEventListener('eventcreator:done', () => {
  // EQI-3.2: Create New Event for a Sort Dump transfer destination — the new event becomes the transfer's
  // destination and the Sort Dump workspace returns on its own (source) event; nothing else changes.
  if (window.CrossEventMove && CrossEventMove.takeCreatorResult()) return;
  if (EventCreator.consumeMetaOutdated()) {
    const _savedEventPath = EventCreator.getActiveEventData()?.eventPath || null;
    if (_savedEventPath) _metaOutdatedPath = _savedEventPath;
  }
  if (_ecReturnsToWorkspace()) {
    // Opened from the Import workspace: keep every event's assignments, switch the Current
    // Event, and return to the SAME source workspace (no landing screen, no rescan).
    _returnToWorkspaceFromPicker(false).then(() => _renderMetaTitleIndicator());
    return;
  }
  ImportSession.reset();
  renderGroupPanel();
  showLanding();
  _renderMetaTitleIndicator();
});
document.getElementById('srcExtDriveBtn')?.addEventListener('click', selectExternalDrive);
document.getElementById('srcLocalFolderBtn')?.addEventListener('click', selectLocalFolder);
document.getElementById('modeEventBtn')?.addEventListener('click', () => {
  _applyImportMode('event');
  _renderHeroLastImportArea();
});
document.getElementById('modeQuickBtn')?.addEventListener('click', () => {
  _applyImportMode('quick');
  _renderHeroLastImportArea();
});

document.getElementById('qiChangeDestBtn')?.addEventListener('click', async () => {
  const chosen = await window.api.chooseDest();
  if (chosen) {
    quickImportDest = chosen;
    localStorage.setItem('quickImportDest', chosen);
    _renderQuickImportCard();
  }
});

document.getElementById('qiImportBtn')?.addEventListener('click', async () => {
  const dest = _getEffectiveQuickDest();
  if (!activeSource || !dest) return;
  const btn = document.getElementById('qiImportBtn');
  showSourceScanState(activeSource.name);
  if (btn) btn.disabled = true;
  try {
    await setDestPath(dest);
    const { type: srcType, path: srcPath, name: srcName } = activeSource;
    await selectSource({ type: srcType, path: srcPath, label: srcName });
  } finally {
    hideSourceScanState();
    const b = document.getElementById('qiImportBtn');
    if (b) b.disabled = false;
  }
});

document.addEventListener('keydown', (e) => {
  // Guard: while QMZ sits on top of a hidden Event Creator (see openQMZManager's
  // _qmzHiddenEventMgmt handling), Escape must close QMZ, not tear down the
  // Event Creator modal underneath it — EventMgmt.isOpen() stays true the whole
  // time since only its CSS visibility was toggled, not its internal state.
  if (e.key === 'Escape' && EventMgmt.isOpen() && !_qmzOpen) EventMgmt.requestClose();
  if (e.key === 'Escape' && document.getElementById('activityLogModal')?.classList.contains('open')) _alClose();
});

document.getElementById('ovActivityLog')?.addEventListener('click', openActivityLogModal);
document.getElementById('ovActivityLog')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openActivityLogModal(); }
});
document.getElementById('metaTitleIndicator')?.addEventListener('click', () => openActivityLogModal({ tab: 'metadata' }));
document.getElementById('alCloseFooterBtn')?.addEventListener('click', _alClose);

// ════════════════════════════════════════════════════════════════
// ARCHIVE LOCATIONS MODAL
// ════════════════════════════════════════════════════════════════

// Pending edits accumulated while the modal is open
let _alocPendingNasRoot      = undefined; // undefined = no change pending
let _alocPendingStagingRoot  = undefined;
let _alocPendingImportMode   = undefined;
let _alocPendingMainNasRoot  = undefined;

function _alocClose() {
  document.getElementById('archiveLocationsModal')?.classList.remove('open');
  document.body.style.overflow = '';
  _alocPendingNasRoot     = undefined;
  _alocPendingStagingRoot = undefined;
  _alocPendingImportMode  = undefined;
  _alocPendingMainNasRoot = undefined;
}

async function _alocOpen() {
  const overlay = document.getElementById('archiveLocationsModal');
  if (!overlay || overlay.classList.contains('open')) return;

  // Fetch current state
  const [status, identity, transferRoot] = await Promise.all([
    window.api.getArchiveOperationsStatus(),
    window.api.getDeviceIdentity(),
    window.api.getTransferRoot(),
  ]);

  _alocPendingNasRoot     = undefined;
  _alocPendingStagingRoot = undefined;
  _alocPendingImportMode  = undefined;
  _alocPendingMainNasRoot = undefined;

  // Populate NAS path.
  // For 'main': show the auto-resolved main path (effectiveNasRoot).
  // For all other sources: show the persisted nasRoot so the override (or lack
  // thereof) is always what's visible, never masked by effectiveNasRoot.
  const effSource = status?.effectiveSource;
  const nasEl = document.getElementById('alocNasPath');
  if (nasEl) {
    const displayPath = effSource === 'main'
      ? (status.effectiveNasRoot || status.mainArchiveRoot)
      : status.nasRoot;
    if (displayPath) {
      nasEl.textContent = displayPath;
      nasEl.classList.remove('aloc-unset');
    } else {
      nasEl.textContent = 'Not set';
      nasEl.classList.add('aloc-unset');
    }
  }

  // Populate Main Archive Root path
  const mainNasEl = document.getElementById('alocMainNasPath');
  if (mainNasEl) {
    if (status.mainArchiveRoot) {
      mainNasEl.textContent = status.mainArchiveRoot;
      mainNasEl.classList.remove('aloc-unset');
    } else {
      mainNasEl.textContent = 'Not set';
      mainNasEl.classList.add('aloc-unset');
    }
  }

  // Populate staging path
  const stagingEl = document.getElementById('alocStagingPath');
  if (stagingEl) {
    if (status.localStagingRoot) {
      stagingEl.textContent = status.localStagingRoot;
      stagingEl.classList.remove('aloc-unset');
    } else {
      stagingEl.textContent = 'Not set';
      stagingEl.classList.add('aloc-unset');
    }
  }

  // Populate Transfer Drive Root path
  const transferEl = document.getElementById('alocTransferPath');
  if (transferEl) {
    if (transferRoot) {
      transferEl.textContent = transferRoot;
      transferEl.classList.remove('aloc-unset');
    } else {
      transferEl.textContent = 'Not set';
      transferEl.classList.add('aloc-unset');
    }
  }

  // Validation hints
  const alocNasVal      = document.getElementById('alocNasValidation');
  const alocStagingVal  = document.getElementById('alocStagingValidation');
  const alocMainNasVal  = document.getElementById('alocMainNasValidation');
  const alocTransferVal = document.getElementById('alocTransferValidation');
  if (alocNasVal)      alocNasVal.textContent      = '';
  if (alocStagingVal)  alocStagingVal.textContent  = '';
  if (alocMainNasVal)  alocMainNasVal.textContent  = '';
  if (alocTransferVal) alocTransferVal.textContent = '';
  document.getElementById('alocNasInitBtn')?.setAttribute('hidden', '');
  document.getElementById('alocMainNasInitBtn')?.setAttribute('hidden', '');

  // Show contextual status for the Active Archive Root row based on effective source.
  // Choose is always enabled; user can always pick a temporary working location.
  if (alocNasVal) {
    if (effSource === 'main') {
      alocNasVal.textContent = 'Auto: Using Main Archive Root';
      alocNasVal.className = 'aloc-validation ok';
    } else if (effSource === 'override') {
      alocNasVal.textContent = 'Temporary override — using Active Archive Root';
      alocNasVal.className = 'aloc-validation ok';
    } else if (status?.mainArchiveRoot && !status?.mainAvailable) {
      alocNasVal.textContent = 'Main Archive Root unavailable — using Active Archive Root';
      alocNasVal.className = 'aloc-validation warn';
    }
  }

  // Validate main archive root on open if path is saved (fire-and-forget).
  // If the saved Main Archive Root is offline but the active archive root is a
  // valid, online AutoIngest archive, surface the mismatch and reveal an "Adopt"
  // affordance so the user can promote the active root to Main Archive Root.
  const alocMainAdoptBtn = document.getElementById('alocMainNasAdoptBtn');
  alocMainAdoptBtn?.setAttribute('hidden', '');
  if (status.mainArchiveRoot) {
    window.api.validateMainArchiveRoot(status.mainArchiveRoot).then(async result => {
      _alocShowMainNasValidation('alocMainNasValidation', result);
      if (!result?.valid) {
        const activeRoot = status?.effectiveNasRoot || status?.nasRoot || null;
        if (alocMainAdoptBtn && activeRoot && activeRoot !== status.mainArchiveRoot) {
          const activeRes = await window.api.validateMainArchiveRoot(activeRoot).catch(() => null);
          if (activeRes?.valid && alocMainNasVal) {
            alocMainNasVal.textContent = 'Saved Main Archive Root is offline, but the active archive root is online and valid.';
            alocMainNasVal.className   = 'aloc-validation warn';
            alocMainAdoptBtn.dataset.adoptPath = activeRoot;
            alocMainAdoptBtn.removeAttribute('hidden');
          }
        }
      }
    }).catch(() => {});
  }

  // Validate transfer root on open if path is set (fire-and-forget)
  if (transferRoot) {
    window.api.validateTransferRoot(transferRoot).then(result => {
      _alocShowTransferValidation('alocTransferValidation', result);
    }).catch(() => {});
  }

  // Import mode buttons
  const mode = status.defaultImportMode || 'direct-nas';
  document.getElementById('alocModeDirectNas')?.classList.toggle('active', mode === 'direct-nas');
  document.getElementById('alocModeLocalFirst')?.classList.toggle('active', mode === 'local-first');

  // Device name
  const devEl = document.getElementById('alocDeviceName');
  if (devEl) devEl.textContent = identity?.deviceName || '—';

  overlay.classList.add('open');
  document.body.style.overflow = 'hidden';
}

// Helper: display validation result in a validation element
function _alocShowValidation(elId, result) {
  const el = document.getElementById(elId);
  if (!el) return;
  const initBtn = document.getElementById('alocNasInitBtn');
  if (!result) {
    el.textContent = ''; el.className = 'aloc-validation';
    initBtn?.setAttribute('hidden', '');
    return;
  }
  if (result.valid) {
    const stagingLabel = elId === 'alocStagingValidation' ? '✓ Valid staging folder' : '✓ Valid archive root';
    el.textContent = result.archiveName ? `✓ ${result.archiveName}` : stagingLabel;
    el.className = 'aloc-validation ok';
    initBtn?.setAttribute('hidden', '');
  } else if (result.reason === 'no-marker') {
    el.textContent = 'This folder is not set up as an AutoIngest archive yet.';
    el.className = 'aloc-validation warn';
    initBtn?.removeAttribute('hidden');
  } else if (result.reason === 'wrong-marker-type') {
    el.textContent = 'This folder is already set up for a different AutoIngest purpose and cannot be used as an archive root.';
    el.className = 'aloc-validation err';
    initBtn?.setAttribute('hidden', '');
  } else if (result.reason === 'no-path') {
    el.textContent = ''; el.className = 'aloc-validation';
    initBtn?.setAttribute('hidden', '');
  } else {
    el.textContent = 'Folder is offline or cannot be accessed.';
    el.className = 'aloc-validation err';
    initBtn?.setAttribute('hidden', '');
  }
}

// Helper: display Main Archive Root validation with status-string labels
function _alocShowMainNasValidation(elId, result) {
  const el = document.getElementById(elId);
  if (!el) return;
  const initBtn = document.getElementById('alocMainNasInitBtn');
  if (!result) {
    el.textContent = ''; el.className = 'aloc-validation';
    initBtn?.setAttribute('hidden', '');
    return;
  }
  if (result.valid) {
    el.textContent = result.archiveName ? `Connected — ${result.archiveName}` : 'Valid archive root';
    el.className = 'aloc-validation ok';
    initBtn?.setAttribute('hidden', '');
  } else if (result.reason === 'no-marker') {
    el.textContent = 'This folder is not set up as an AutoIngest archive yet.';
    el.className = 'aloc-validation warn';
    initBtn?.removeAttribute('hidden');
  } else if (result.reason === 'wrong-marker-type') {
    el.textContent = 'This folder is already set up for a different AutoIngest purpose and cannot be used as an archive root.';
    el.className = 'aloc-validation err';
    initBtn?.setAttribute('hidden', '');
  } else if (result.reason === 'no-path') {
    el.textContent = ''; el.className = 'aloc-validation';
    initBtn?.setAttribute('hidden', '');
  } else {
    el.textContent = 'Folder is offline or cannot be accessed.';
    el.className = 'aloc-validation err';
    initBtn?.setAttribute('hidden', '');
  }
}

// Helper: display Transfer Drive Root validation
function _alocShowTransferValidation(elId, result) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (!result) { el.textContent = ''; el.className = 'aloc-validation'; return; }
  if (result.valid) {
    if (result.initialized) {
      el.textContent = result.deviceName ? `Ready — ${result.deviceName}` : 'Ready';
      el.className = 'aloc-validation ok';
    } else {
      el.textContent = 'Uninitialized — export will initialize';
      el.className = 'aloc-validation warn';
    }
  } else {
    const msgs = {
      'not-set':          'No path set',
      'offline':          'Drive offline',
      'not-directory':    'Path is not a directory',
      'no-access':        'Permission denied',
      'metadata-invalid': 'Invalid transfer metadata',
    };
    el.textContent = msgs[result.reason] || 'Invalid';
    el.className = 'aloc-validation err';
  }
}

// Normalizes folder picker results across IPC handlers with inconsistent return shapes.
// Returns a path string, or null on cancel / empty / invalid result.
function normalizePickedPath(result) {
  if (!result) return null;
  if (typeof result === 'string') return result || null;
  if (result.canceled) return null;
  if (typeof result.path === 'string') return result.path || null;
  if (typeof result.filePath === 'string') return result.filePath || null;
  if (Array.isArray(result.filePaths) && result.filePaths.length > 0) return result.filePaths[0] || null;
  return null;
}

// Transfer Drive Root choose
document.getElementById('alocTransferChooseBtn')?.addEventListener('click', async () => {
  const chosen = normalizePickedPath(await window.api.chooseTransferRoot());
  if (!chosen) return;
  const transferEl = document.getElementById('alocTransferPath');
  if (transferEl) { transferEl.textContent = chosen; transferEl.classList.remove('aloc-unset'); }
  const result = await window.api.validateTransferRoot(chosen);
  _alocShowTransferValidation('alocTransferValidation', result);
});

// NAS choose
document.getElementById('alocNasChooseBtn')?.addEventListener('click', async () => {
  const chosen = normalizePickedPath(await window.api.chooseArchiveRoot());
  if (!chosen) return;
  const nasEl = document.getElementById('alocNasPath');
  if (nasEl) { nasEl.textContent = chosen; nasEl.classList.remove('aloc-unset'); }
  _alocPendingNasRoot = chosen;
  const result = await window.api.validateNasRoot(chosen);
  _alocShowValidation('alocNasValidation', result);
});

// NAS clear
document.getElementById('alocNasClearBtn')?.addEventListener('click', () => {
  const nasEl = document.getElementById('alocNasPath');
  if (nasEl) { nasEl.textContent = 'Not set'; nasEl.classList.add('aloc-unset'); }
  _alocPendingNasRoot = null;
  document.getElementById('alocNasValidation').textContent = '';
  document.getElementById('alocNasValidation').className   = 'aloc-validation';
  document.getElementById('alocNasInitBtn')?.setAttribute('hidden', '');
});

// Staging choose
document.getElementById('alocStagingChooseBtn')?.addEventListener('click', async () => {
  const chosen = normalizePickedPath(await window.api.chooseArchiveRoot());
  if (!chosen) return;
  const stagingEl = document.getElementById('alocStagingPath');
  if (stagingEl) { stagingEl.textContent = chosen; stagingEl.classList.remove('aloc-unset'); }
  _alocPendingStagingRoot = chosen;
  const result = await window.api.validateLocalStagingRoot(chosen);
  _alocShowValidation('alocStagingValidation', result);
});

// Staging clear
document.getElementById('alocStagingClearBtn')?.addEventListener('click', () => {
  const stagingEl = document.getElementById('alocStagingPath');
  if (stagingEl) { stagingEl.textContent = 'Not set'; stagingEl.classList.add('aloc-unset'); }
  _alocPendingStagingRoot = null;
  document.getElementById('alocStagingValidation').textContent = '';
  document.getElementById('alocStagingValidation').className   = 'aloc-validation';
});

// Main Archive Root choose
document.getElementById('alocMainNasChooseBtn')?.addEventListener('click', async () => {
  const chosen = normalizePickedPath(await window.api.chooseArchiveRoot());
  if (!chosen) return;
  const mainNasEl = document.getElementById('alocMainNasPath');
  if (mainNasEl) { mainNasEl.textContent = chosen; mainNasEl.classList.remove('aloc-unset'); }
  _alocPendingMainNasRoot = chosen;
  const result = await window.api.validateMainArchiveRoot(chosen);
  _alocShowMainNasValidation('alocMainNasValidation', result);
});

// Main Archive Root clear
document.getElementById('alocMainNasClearBtn')?.addEventListener('click', () => {
  const mainNasEl = document.getElementById('alocMainNasPath');
  if (mainNasEl) { mainNasEl.textContent = 'Not set'; mainNasEl.classList.add('aloc-unset'); }
  _alocPendingMainNasRoot = null;
  document.getElementById('alocMainNasValidation').textContent = '';
  document.getElementById('alocMainNasValidation').className   = 'aloc-validation';
  document.getElementById('alocMainNasInitBtn')?.setAttribute('hidden', '');
  document.getElementById('alocMainNasAdoptBtn')?.setAttribute('hidden', '');
});

// Main Archive Root adopt — promote the online active archive root to Main Archive Root.
// Stages the change as a pending value; the user confirms with Save (reuses setMainArchiveRoot).
document.getElementById('alocMainNasAdoptBtn')?.addEventListener('click', async () => {
  const btn  = document.getElementById('alocMainNasAdoptBtn');
  const path = btn?.dataset.adoptPath;
  if (!path) return;
  const mainNasEl = document.getElementById('alocMainNasPath');
  if (mainNasEl) { mainNasEl.textContent = path; mainNasEl.classList.remove('aloc-unset'); }
  _alocPendingMainNasRoot = path;
  btn.setAttribute('hidden', '');
  const result = await window.api.validateMainArchiveRoot(path);
  _alocShowMainNasValidation('alocMainNasValidation', result);
});

// Import mode toggle
document.getElementById('alocModeDirectNas')?.addEventListener('click', () => {
  document.getElementById('alocModeDirectNas')?.classList.add('active');
  document.getElementById('alocModeLocalFirst')?.classList.remove('active');
  _alocPendingImportMode = 'direct-nas';
});
document.getElementById('alocModeLocalFirst')?.addEventListener('click', () => {
  document.getElementById('alocModeLocalFirst')?.classList.add('active');
  document.getElementById('alocModeDirectNas')?.classList.remove('active');
  _alocPendingImportMode = 'local-first';
});

// Save
document.getElementById('alocSaveBtn')?.addEventListener('click', async () => {
  const saves = [];
  const nasRootChanged = _alocPendingNasRoot !== undefined;
  if (_alocPendingNasRoot !== undefined)     saves.push(window.api.setNasRoot(_alocPendingNasRoot));
  if (_alocPendingStagingRoot !== undefined) saves.push(window.api.setLocalStagingRoot(_alocPendingStagingRoot));
  if (_alocPendingImportMode !== undefined)  saves.push(window.api.setDefaultImportMode(_alocPendingImportMode));
  if (_alocPendingMainNasRoot !== undefined) saves.push(window.api.setMainArchiveRoot(_alocPendingMainNasRoot));
  if (saves.length > 0) {
    try {
      await Promise.all(saves);
    } catch (_err) {
      const saveBtn = document.getElementById('alocSaveBtn');
      if (saveBtn) {
        const origText = saveBtn.textContent;
        saveBtn.textContent = 'Save failed — try again';
        saveBtn.disabled = false;
        setTimeout(() => { if (saveBtn) saveBtn.textContent = origText; }, 3000);
      }
      return;
    }
  }
  // Capture before _alocClose() clears the pending values
  const committedNasRoot = _alocPendingNasRoot;
  _alocClose();
  _updateSystemStatus();
  if (nasRootChanged) {
    await window.api.clearNasEventCache();
    _refreshNasEventsCard(false);
    const syncRoot = (typeof committedNasRoot === 'string') ? committedNasRoot : null;
    if (syncRoot !== null) {
      // User saved a new working root — use it directly.
      EventCreator.setSessionArchiveRoot(syncRoot);
      window.api.setArchiveRootSetting(syncRoot)
        .catch(err => console.error('[aloc] archiveRoot sync failed:', err));
    } else {
      // nasRoot cleared — re-resolve in case mainArchiveRoot now auto-applies.
      try {
        const newStatus = await window.api.getArchiveOperationsStatus();
        EventCreator.setSessionArchiveRoot(newStatus?.effectiveNasRoot || null);
      } catch (_e) {
        EventCreator.setSessionArchiveRoot(null);
      }
      window.api.setArchiveRootSetting('')
        .catch(err => console.error('[aloc] archiveRoot sync failed:', err));
    }
    _renderHomeContextBar();
  }
});

// Set Up Archive Root — Active Archive Root
document.getElementById('alocNasInitBtn')?.addEventListener('click', async () => {
  const folderPath = document.getElementById('alocNasPath')?.textContent;
  if (!folderPath || folderPath === 'Not set') return;
  const btn = document.getElementById('alocNasInitBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up…'; }
  const initResult = await window.api.initArchiveRoot(folderPath);
  if (btn) { btn.disabled = false; btn.textContent = 'Set Up Archive Root'; }
  if (initResult.ok) {
    btn?.setAttribute('hidden', '');
    const validation = await window.api.validateNasRoot(folderPath);
    _alocShowValidation('alocNasValidation', validation);
    _alocPendingNasRoot = folderPath;
  } else {
    const errMsgs = {
      'already-initialized': 'Already initialized.',
      'incompatible-type':   'This folder is configured for a different archive type.',
      'not-found':           'Folder not found.',
      'not-directory':       'Path is not a folder.',
      'no-access':           'Cannot write to this folder.',
    };
    const valEl = document.getElementById('alocNasValidation');
    if (valEl) { valEl.textContent = errMsgs[initResult.reason] || 'Setup failed.'; valEl.className = 'aloc-validation err'; }
    btn?.setAttribute('hidden', '');
  }
});

// Set Up Archive Root — Main Archive Root
document.getElementById('alocMainNasInitBtn')?.addEventListener('click', async () => {
  const folderPath = document.getElementById('alocMainNasPath')?.textContent;
  if (!folderPath || folderPath === 'Not set') return;
  const btn = document.getElementById('alocMainNasInitBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up…'; }
  const initResult = await window.api.initArchiveRoot(folderPath);
  if (btn) { btn.disabled = false; btn.textContent = 'Set Up Archive Root'; }
  if (initResult.ok) {
    btn?.setAttribute('hidden', '');
    const validation = await window.api.validateMainArchiveRoot(folderPath);
    _alocShowMainNasValidation('alocMainNasValidation', validation);
    _alocPendingMainNasRoot = folderPath;
  } else {
    const errMsgs = {
      'already-initialized': 'Already initialized.',
      'incompatible-type':   'This folder is configured for a different archive type.',
      'not-found':           'Folder not found.',
      'not-directory':       'Path is not a folder.',
      'no-access':           'Cannot write to this folder.',
    };
    const valEl = document.getElementById('alocMainNasValidation');
    if (valEl) { valEl.textContent = errMsgs[initResult.reason] || 'Setup failed.'; valEl.className = 'aloc-validation err'; }
    btn?.setAttribute('hidden', '');
  }
});

// Cancel / close buttons
document.getElementById('alocCancelBtn')?.addEventListener('click', _alocClose);
// Recheck Status — re-scans archive and updates System Overview card
document.getElementById('alocRecheckBtn')?.addEventListener('click', async () => {
  if (_nasRefreshBusy) return;
  const btn = document.getElementById('alocRecheckBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  await _refreshNasEventsCard(false).catch(() => {});
  if (btn) { btn.disabled = false; btn.textContent = 'Recheck Status'; }
});
document.getElementById('archiveLocationsModal')?.addEventListener('click', (e) => {
  if (e.target === document.getElementById('archiveLocationsModal')) _alocClose();
});

// Header archive section click → open modal
document.querySelector('.header-section.archive')?.addEventListener('click', _alocOpen);

// Escape key
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('archiveLocationsModal')?.classList.contains('open')) _alocClose();
});

// Update header status dot and text from archive operations status
async function _updateSystemStatus() {
  const dot  = document.querySelector('.status-dot');
  const text = document.querySelector('.status-text');
  if (!dot || !text) return;

  let status;
  try { status = await window.api.getArchiveOperationsStatus(); } catch { return; }

  const map = {
    'ready':                 { cls: '',                   label: 'Ready' },
    'nas-not-set':           { cls: 'status-dot--warn',  label: 'Archive not set' },
    'nas-disconnected':      { cls: 'status-dot--error', label: 'Archive offline' },
    'invalid-nas':           { cls: 'status-dot--error', label: 'Invalid archive' },
    'local-staging-missing': { cls: 'status-dot--warn',  label: 'Staging missing' },
  };
  const entry = map[status.status] || { cls: 'status-dot--warn', label: status.status };

  dot.className    = 'status-dot' + (entry.cls ? ' ' + entry.cls : '');
  text.textContent = entry.label;
}

// Run on startup
_updateSystemStatus();

// ────────────────────────────────────────────────────────────────
// ARCHIVE RECONNECT DETECTION
// Hooks into the existing 5-second drive poll to detect archive
// offline → online transitions. Refreshes UI and notifies the
// operator when staged Local First imports are ready to sync.
// ────────────────────────────────────────────────────────────────

let _lastKnownArchiveStatus = null;  // null = not yet primed

async function _checkArchiveStatusTransition() {
  let status;
  try { status = await window.api.getArchiveOperationsStatus(); } catch { return; }
  const curr = status.status;
  const prev = _lastKnownArchiveStatus;
  _lastKnownArchiveStatus = curr;

  if (prev === null) return;  // First call — prime state only, no notification
  if (prev === curr) return;  // No change

  _updateSystemStatus();  // Refresh header dot on any transition

  const wasOffline = prev === 'nas-disconnected' || prev === 'invalid-nas';
  const nowOnline  = curr === 'ready';
  if (!wasOffline || !nowOnline) return;

  // Archive came back online — refresh sync queue and NAS events tile.
  await _refreshSyncQueueCard(false).catch(() => {});
  _refreshNasEventsCard(false).catch(() => {});
  _refreshEventsThisWeek({ force: true }).catch(() => {});  // archive now available → refresh dashboard count

  // If the current event was restored from local staging while offline,
  // re-verify the archive event path now and clear the offline badge if valid.
  const offlineResolved = await EventCreator.resolveOfflineLocalCopyToArchive().catch(() => false);
  if (offlineResolved) _renderLandingEventCard();

  // Notify if staged Local First imports are waiting to sync.
  try {
    const summary = await window.api.getSyncQueueSummary();
    const pending  = (summary?.ready || 0) + (summary?.needsAttention || 0) + (summary?.failed || 0);
    if (pending > 0) {
      _archiveNotice(
        `Archive reconnected — ${pending} event${pending !== 1 ? 's' : ''} ready to sync.`,
        () => _sqOpen(),
        8000
      );
    }
    // No staged work — silent status update only (no noisy notification)
  } catch { /* non-critical */ }

  // Advisory: check for provisional local collections that need a NAS match before sync.
  try {
    if (window.api.listProvisionalCollections) {
      const provResult = await window.api.listProvisionalCollections();
      const n = provResult?.collections?.length || 0;
      if (n > 0) {
        _archiveNotice(
          `${n} local collection${n !== 1 ? 's' : ''} ${n !== 1 ? 'need' : 'needs'} a NAS match before syncing.`,
          null,
          10000
        );
      }
    }
  } catch { /* non-critical */ }
}

// ────────────────────────────────────────────────────────────────
// NAS EVENTS OVERVIEW TILE
// ────────────────────────────────────────────────────────────────

// Only aggregate counts are kept in renderer memory — never full event objects.
// Per-event data is loaded lazily on demand (future phase).
let _nasEventStats = null; // { totalEvents, totalCollections, source, refreshedAt } | null

function _applyNasEventsCard(result, archiveOffline = false, hasLocalCopy = false) {
  const badgeEl = document.getElementById('ovNasCachedBadge');
  const tileEl  = document.getElementById('ovNasEvents');
  if (badgeEl) badgeEl.hidden = true;
  tileEl?.classList.remove('ov-tile--warn');

  if (!result || result.status === 'nas-not-set' ||
      result.status === 'nas-disconnected' || result.status === 'invalid-nas' ||
      result.status === 'no-cache') {
    return;
  }

  const totalEvents      = (result.collections || []).reduce((n, c) => n + (c.events?.length || 0), 0);
  const totalCollections = (result.collections || []).length;
  _nasEventStats = {
    totalEvents,
    totalCollections,
    source:      result.source,
    refreshedAt: result.refreshedAt || result.cachedAt || null,
  };
}

let _nasRefreshBusy = false;

async function _refreshNasEventsCard(fromCache = false) {
  if (_nasRefreshBusy) return;
  _nasRefreshBusy = true;

  try {
    let result;
    let archiveOffline = false;

    if (fromCache) {
      // Load cache and check archive status in parallel so the tile shows the
      // correct offline state immediately on startup.
      const [cached, opsStatus] = await Promise.all([
        window.api.getCachedNasEvents(),
        window.api.getArchiveOperationsStatus().catch(() => null),
      ]);
      result = cached;
      archiveOffline = opsStatus?.status === 'nas-disconnected' || opsStatus?.status === 'invalid-nas';
    } else {
      result = await window.api.scanNasEvents();
      // If NAS is unreachable, fall back to cache for display
      if (result.status !== 'ready') {
        archiveOffline = true;
        const cached = await window.api.getCachedNasEvents();
        if (cached.status === 'ready') result = cached;
      }
    }
    _applyNasEventsCard(result, archiveOffline, EventCreator.isOfflineLocalCopy());
  } catch {
    // Non-critical — leave tile as-is
  } finally {
    _nasRefreshBusy = false;
  }
}

// Archive tile — open Archive Locations modal
document.getElementById('ovNasEvents')?.addEventListener('click', () => _alocOpen());
document.getElementById('ovNasEvents')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); _alocOpen(); }
});

// Startup: show cached data instantly, then fire background NAS scan without awaiting it.
// The live scan must not block startup or first render.
_refreshNasEventsCard(true).then(() => {
  // _nasRefreshBusy is clear by now — fire-and-forget, swallow any rejection
  _refreshNasEventsCard(false).catch(() => {});
}).catch(() => {
  _refreshNasEventsCard(false).catch(() => {});
});

// ════════════════════════════════════════════════════════════════
// SYNC QUEUE OVERVIEW TILE
// ════════════════════════════════════════════════════════════════

function _applySyncQueueTile(summary, archiveOffline = false) {
  const valEl   = document.getElementById('ovUnsyncedVal');
  const labelEl = document.getElementById('ovUnsyncedLabel');
  const tileEl  = document.getElementById('ovUnsynced');
  if (!valEl) return;

  const ready     = summary?.ready          || 0;
  const attention = summary?.needsAttention || 0;
  const failed    = summary?.failed         || 0;
  const syncing   = summary?.syncing        || 0;

  const unsynced = ready + syncing + attention + failed;
  valEl.textContent = String(unsynced);

  if (labelEl) {
    if (unsynced === 0) {
      labelEl.textContent = 'Unsynced Events';
    } else if (archiveOffline) {
      labelEl.textContent = `${unsynced} staged · archive offline`;
    } else {
      const parts = [];
      if (syncing > 0)   parts.push(`${syncing} syncing`);
      if (ready > 0)     parts.push(`${ready} ready`);
      if (attention > 0) parts.push(`${attention} needs attention`);
      if (failed > 0)    parts.push(`${failed} failed`);
      labelEl.textContent = parts.length ? parts.join(' · ') : 'Unsynced Events';
    }
  }

  tileEl?.classList.toggle('ov-tile--warn', attention > 0 || failed > 0 || (archiveOffline && unsynced > 0));
}

let _sqRefreshBusy = false;
// In-memory per-job progress; survives modal close/reopen during active sync.
const _sqJobProgress = new Map();

async function _refreshSyncQueueCard(fromCache = false) {
  if (_sqRefreshBusy) return;
  _sqRefreshBusy = true;
  try {
    if (!fromCache) await window.api.refreshSyncQueue().catch(() => {});
    const [summary, opsStatus] = await Promise.all([
      window.api.getSyncQueueSummary(),
      window.api.getArchiveOperationsStatus().catch(() => null),
    ]);
    const archiveOffline = opsStatus?.status === 'nas-disconnected' || opsStatus?.status === 'invalid-nas';
    _applySyncQueueTile(summary, archiveOffline);
  } catch {
    // Non-critical
  } finally {
    _sqRefreshBusy = false;
  }
}

// Startup: load cache first, then refresh in background.
_refreshSyncQueueCard(true).then(() => {
  _refreshSyncQueueCard(false).catch(() => {});
}).catch(() => {
  _refreshSyncQueueCard(false).catch(() => {});
});

// ════════════════════════════════════════════════════════════════
// SYNC ACTIVITY MODAL
// ════════════════════════════════════════════════════════════════

function _sqClose() {
  document.getElementById('syncActivityModal')?.classList.remove('open');
  document.body.style.overflow = '';
}

async function _sqOpen() {
  const overlay = document.getElementById('syncActivityModal');
  if (!overlay || overlay.classList.contains('open')) return;
  overlay.classList.add('open');
  document.body.style.overflow = 'hidden';
  await _sqLoadQueue();
}

async function _sqLoadQueue() {
  const listEl    = document.getElementById('sqJobList');
  const summaryEl = document.getElementById('sqSummaryText');
  const syncAllBtn = document.getElementById('sqSyncAllBtn');
  if (listEl) listEl.innerHTML = '<div class="sq-empty">Loading…</div>';
  try {
    const [data, reviews, opsStatus] = await Promise.all([
      window.api.getSyncQueue(),
      window.api.getSyncIssueReviews().catch(() => ({})),
      window.api.getArchiveOperationsStatus().catch(() => null),
    ]);
    const archiveOffline = opsStatus?.status === 'nas-disconnected' || opsStatus?.status === 'invalid-nas';
    const jobs    = data.jobs || [];
    const ready   = jobs.filter(j => j.status === 'ready-for-sync').length;
    const attn    = jobs.filter(j => j.status === 'needs-attention' && !reviews[j.jobId]).length;
    const failed  = jobs.filter(j => j.status === 'sync-failed').length;
    const syncing = jobs.filter(j => j.status === 'syncing').length;
    const paused  = jobs.filter(j => j.status === 'paused').length;
    if (summaryEl) {
      if (jobs.length === 0) {
        summaryEl.textContent = archiveOffline ? 'Archive offline' : 'Queue empty';
      } else {
        const hasPerImport = jobs.some(j => !j.isLegacy);
        const unit = hasPerImport ? 'import' : 'event';
        const parts = [`${jobs.length} ${unit}${jobs.length !== 1 ? 's' : ''}`];
        if (archiveOffline) parts.push('archive offline');
        else {
          if (syncing > 0) parts.push(`${syncing} syncing`);
          if (ready > 0)   parts.push(`${ready} ready`);
          if (paused > 0)  parts.push(`${paused} paused`);
          if (attn > 0)    parts.push(`${attn} needs attention`);
          if (failed > 0)  parts.push(`${failed} failed`);
        }
        summaryEl.textContent = parts.join(' · ');
      }
    }
    if (syncAllBtn) syncAllBtn.style.display = (ready > 0 && !archiveOffline) ? 'block' : 'none';
    _sqRenderJobs(jobs, reviews, archiveOffline);
    _applySyncQueueTile({ total: jobs.length, ready, needsAttention: attn, failed, syncing, paused }, archiveOffline);
  } catch {
    if (listEl) listEl.innerHTML = '<div class="sq-empty">Failed to load queue.</div>';
  }
}

function _sqEsc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _sqMidTrunc(s, max) {
  s = String(s || '');
  if (s.length <= max) return s;
  const half = Math.floor((max - 1) / 2);
  return s.slice(0, half) + '…' + s.slice(s.length - half);
}

function _sqFmtTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (Date.now() - ts < 22 * 60 * 60 * 1000) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch { return ''; }
}

function _sqJobRow(job, reviewEntry, archiveOffline) {
  const statusLabel = {
    'ready-for-sync':   'Pending',
    'needs-attention':  'Partial',
    'blocked':          'Blocked',
    'synced':           'Synced',
    'syncing':          'Syncing',
    'paused':           'Paused',
    'waiting-for-lock': 'Waiting',
    'sync-failed':      'Failed',
    'failed':           'Failed',
  }[job.status] || job.status;

  // Per-import jobs have a single photographer; legacy event-level jobs have an array.
  const photographers = job.photographer
    ? [job.photographer]
    : (Array.isArray(job.photographers) ? job.photographers : []);
  const importedText  = job.importedAt ? _sqFmtTime(job.importedAt) : '';
  const syncedText    = job.syncedAt   ? _sqFmtTime(job.syncedAt)   : '';

  let actionHtml = '';
  if (_slotWaiting.has(job.jobId)) {
    const _pos = _slotWaiting.get(job.jobId)?.position || '?';
    actionHtml = `<button type="button" class="sq-action-btn sq-cancel-slot-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Cancel waiting for sync slot">Waiting (${_sqEsc(String(_pos))})… Cancel</button>`;
  } else if (job.status === 'ready-for-sync') {
    if (archiveOffline) {
      actionHtml = `<button type="button" class="sq-action-btn" disabled title="Reconnect archive to sync">Reconnect to sync</button>`;
    } else {
      actionHtml = `<button type="button" class="sq-action-btn sq-sync-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Sync now">Sync Now</button>`;
    }
  } else if (job.status === 'sync-failed' || job.status === 'waiting-for-lock') {
    actionHtml = `<button type="button" class="sq-action-btn sq-retry-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Retry sync">Retry</button>`;
  } else if (job.status === 'syncing') {
    actionHtml = `<button type="button" class="sq-action-btn sq-pause-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Pause sync">Pause</button>`;
  } else if (job.status === 'paused') {
    if (archiveOffline) {
      actionHtml = `<button type="button" class="sq-action-btn" disabled title="Reconnect archive to resume">Reconnect to resume</button>`;
    } else {
      actionHtml = `<button type="button" class="sq-action-btn sq-resume-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Resume sync">Resume</button>`;
    }
  } else if (job.status === 'needs-attention') {
    if (_slotWaiting.has(job.jobId)) {
      const _pos2 = _slotWaiting.get(job.jobId)?.position || '?';
      actionHtml = `<button type="button" class="sq-action-btn sq-cancel-slot-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Cancel waiting for sync slot">Waiting (${_sqEsc(String(_pos2))})… Cancel</button>`;
    } else if (archiveOffline) {
      actionHtml = `<button type="button" class="sq-action-btn" disabled title="Reconnect archive to sync">Reconnect to sync</button>`;
    } else {
      // Sync Now is the primary action — metadata failure must not block archive file copy.
      actionHtml = `<button type="button" class="sq-action-btn sq-sync-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Sync now">Sync Now</button>`;
      if (!reviewEntry) {
        actionHtml += `<button type="button" class="sq-action-btn sq-review-btn" data-jobid="${_sqEsc(job.jobId)}" data-manifestpath="${_sqEsc(job.manifestPath || '')}" data-batchid="${_sqEsc(job.batchId || '')}" aria-label="Mark reviewed">Mark reviewed</button>`;
      }
      if (job.checksumStatus !== 'running') {
        actionHtml += `<button type="button" class="sq-action-btn sq-verify-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Verify checksum">Verify</button>`;
      }
    }
  } else if (job.status === 'synced') {
    if (job.checksumStatus !== 'running') {
      actionHtml = `<button type="button" class="sq-action-btn sq-verify-btn" data-jobid="${_sqEsc(job.jobId)}" aria-label="Verify checksum">Verify checksum</button>`;
    }
  }

  const isReviewed   = (job.status === 'needs-attention' && !!reviewEntry);
  const statusClass  = isReviewed ? 'sq-status--reviewed' : `sq-status--${_sqEsc(job.status)}`;
  const displayLabel = isReviewed ? 'Reviewed' : statusLabel;
  const eventDisplay = _sqMidTrunc(job.event || '', 70);

  let metaHtml = `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Collection</span><span class="sq-card-meta-val">${_sqEsc(job.collection)}</span></div>`;
  if (job.fileCount != null) {
    const _sr = job.syncResult;
    const _totalSyncItems = _sr ? ((_sr.copiedToArchive || 0) + (_sr.skippedDuplicates || 0)) : 0;
    const _filesVal = _totalSyncItems > job.fileCount
      ? `${job.fileCount} media · ${_totalSyncItems} items`
      : job.fileCount;
    metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Files</span><span class="sq-card-meta-val">${_sqEsc(_filesVal)}</span></div>`;
  }
  if (importedText) {
    metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Imported</span><span class="sq-card-meta-val">${_sqEsc(importedText)}</span></div>`;
  }
  if (syncedText) {
    metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Synced</span><span class="sq-card-meta-val">${_sqEsc(syncedText)}</span></div>`;
  }
  const reasonNote = job.reason === 'auto-metadata-disabled' ? 'Metadata disabled' : (job.reason || '');
  if (reasonNote && !importedText && !syncedText) {
    metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Note</span><span class="sq-card-meta-val">${_sqEsc(reasonNote)}</span></div>`;
  }
  // Sync failure reason — covers both exception path (syncError) and per-file error path (syncResult.errors)
  if (job.status === 'sync-failed' || job.status === 'needs-attention') {
    const syncErrList = Array.isArray(job.syncResult?.errors) ? job.syncResult.errors : [];
    const firstErr    = (job.syncError || syncErrList[0] || '').slice(0, 160);
    if (firstErr) {
      const moreCount = syncErrList.length > 1 ? ` (+${syncErrList.length - 1} more)` : '';
      const allErrs   = syncErrList.length ? syncErrList.join('\n') : (job.syncError || '');
      metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Reason</span><span class="sq-card-meta-val sq-meta-fail" title="${_sqEsc(allErrs)}">${_sqEsc(firstErr)}${_sqEsc(moreCount)}</span></div>`;
    }
    // Partial sync counts (needs-attention from partial copy)
    const sr = job.syncResult;
    if (sr && typeof sr.copiedToArchive === 'number') {
      const parts = [`${sr.copiedToArchive} copied`];
      if ((sr.skippedDuplicates || 0) > 0) parts.push(`${sr.skippedDuplicates} skipped`);
      if (syncErrList.length          > 0) parts.push(`${syncErrList.length} failed`);
      metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Sync</span><span class="sq-card-meta-val">${parts.join(' · ')}</span></div>`;
    }
  }
  // Show metadata status separately so archive-sync state and metadata state are visually distinct.
  if (job.metadataStatus && job.metadataStatus !== 'complete' && job.metadataStatus !== 'skipped-disabled') {
    const metaNote = job.metadataStatus === 'failed'  ? 'Metadata: failed'
                   : job.metadataStatus === 'partial' ? 'Metadata: partial'
                   : `Metadata: ${job.metadataStatus}`;
    metaHtml += `<div class="sq-card-meta-pair"><span class="sq-card-meta-label">Metadata</span><span class="sq-card-meta-val sq-meta-warn">${_sqEsc(metaNote)}</span></div>`;
  }

  // Progress bar — shown when syncing or when in-memory progress data exists for this job
  let progressHtml = '';
  const progress = _sqJobProgress.get(job.jobId);
  if (job.status === 'syncing' || progress) {
    const p          = progress || {};
    const _completed = p.completedFiles || 0;
    const _dTotal    = Math.max(p.totalFiles || 0, _completed);
    const pct        = _dTotal > 0 ? Math.min(100, Math.round((_completed / _dTotal) * 100)) : 0;
    const fileText   = _dTotal > 0
      ? `${_completed} / ${_dTotal} items`
      : `${_completed} items`;
    const nameText = p.currentFile ? ` · ${_sqEsc(p.currentFile)}` : '';
    const widthStyle = (p.completedFiles > 0 || pct > 0) ? `width:${pct}%` : 'width:0%';
    progressHtml = `<div class="sq-card-progress"><div class="sq-progress-bar"><div class="sq-progress-fill" style="${widthStyle}"></div></div><div class="sq-progress-text">${fileText}${nameText}</div></div>`;
  }

  // Checksum status line
  let checksumHtml = '';
  if (job.checksumStatus && job.checksumStatus !== 'not-run') {
    const csLabel = {
      'running':  'Verifying…',
      'verified': 'Verified',
      'failed':   'Failed',
      'partial':  'Partial',
      'error':    'Error',
    }[job.checksumStatus] || job.checksumStatus;
    const csClass = job.checksumStatus === 'verified' ? 'sq-checksum--ok'
                  : job.checksumStatus === 'failed'   ? 'sq-checksum--fail'
                  : job.checksumStatus === 'partial'  ? 'sq-checksum--warn'
                  : '';
    let csDetail = '';
    const cr = job.checksumResult;
    if (cr && typeof cr.verifiedCount === 'number') {
      csDetail = ` ${cr.verifiedCount} items`;
      if (cr.failedCount  > 0) csDetail += ` · ${cr.failedCount} failed`;
      if (cr.missingCount > 0) csDetail += ` · ${cr.missingCount} missing`;
    }
    checksumHtml = `<div class="sq-card-checksum ${csClass}">Checksum: ${_sqEsc(csLabel)}${_sqEsc(csDetail)}</div>`;
  }

  let phHtml = '';
  if (photographers.length > 0) {
    const chips = photographers.map(p => `<span class="sq-card-ph-chip">${_sqEsc(p)}</span>`).join('');
    phHtml = `<div class="sq-card-ph"><span class="sq-card-ph-label">Photographers</span><div class="sq-card-ph-chips">${chips}</div></div>`;
  }

  return `<div class="sq-card" data-jobid="${_sqEsc(job.jobId)}">
  <div class="sq-card-top">
    <div class="sq-card-event" title="${_sqEsc(job.event || '')}">${_sqEsc(eventDisplay)}</div>
    <div class="sq-status ${statusClass}">${_sqEsc(displayLabel)}</div>
    ${actionHtml}
  </div>
  <div class="sq-card-meta">${metaHtml}</div>
  ${progressHtml}
  ${checksumHtml}
  ${phHtml}
  <div class="sq-card-path">Local Staging → Active Archive</div>
</div>`;
}

const _SQ_KNOWN_STATUSES = new Set(['syncing', 'ready-for-sync', 'sync-failed', 'waiting-for-lock', 'failed', 'needs-attention', 'synced', 'paused']);

function _sqRenderJobs(jobs, reviews, archiveOffline) {
  reviews = reviews || {};
  const listEl = document.getElementById('sqJobList');
  if (!listEl) return;

  if (jobs.length === 0) {
    listEl.innerHTML = '<div class="sq-empty">No Local First imports found in staging root.</div>';
    return;
  }
  const syncing    = jobs.filter(j => j.status === 'syncing');
  const ready      = jobs.filter(j => j.status === 'ready-for-sync');
  const paused     = jobs.filter(j => j.status === 'paused');
  const failed     = jobs.filter(j => j.status === 'sync-failed' || j.status === 'waiting-for-lock' || j.status === 'failed');
  const attnAll    = jobs.filter(j => j.status === 'needs-attention');
  const attn       = attnAll.filter(j => !reviews[j.jobId]);
  const reviewed   = attnAll.filter(j =>  reviews[j.jobId]);
  const synced     = jobs.filter(j => j.status === 'synced')
    .sort((a, b) => (b.syncedAt || b.importedAt || 0) - (a.syncedAt || a.importedAt || 0));
  const other      = jobs.filter(j => !_SQ_KNOWN_STATUSES.has(j.status));

  let html = '';
  if (syncing.length) {
    html += '<div class="sq-section-title">Syncing</div>';
    html += syncing.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }
  if (ready.length) {
    html += '<div class="sq-section-title">Ready for Sync</div>';
    html += ready.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }
  if (paused.length) {
    html += '<div class="sq-section-title sq-section-title--paused">Paused</div>';
    html += paused.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }
  if (failed.length) {
    html += '<div class="sq-section-title sq-section-title--err">Failed · Waiting</div>';
    html += failed.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }
  if (attn.length) {
    html += '<div class="sq-section-title sq-section-title--warn">Needs Attention</div>';
    html += attn.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }
  if (reviewed.length) {
    html += '<div class="sq-section-title sq-section-title--reviewed">Reviewed</div>';
    html += reviewed.map(j => _sqJobRow(j, reviews[j.jobId], archiveOffline)).join('');
  }
  if (synced.length) {
    html += '<div class="sq-section-title">Synced</div>';
    html += synced.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }
  if (other.length) {
    html += '<div class="sq-section-title">Other</div>';
    html += other.map(j => _sqJobRow(j, null, archiveOffline)).join('');
  }

  listEl.innerHTML = html;
}

// Click handler — tile opens modal
document.getElementById('ovUnsynced')?.addEventListener('click', _sqOpen);
document.getElementById('ovUnsynced')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); _sqOpen(); }
});

// Modal controls
document.getElementById('sqCloseBtn')?.addEventListener('click', _sqClose);
document.getElementById('sqDoneBtn')?.addEventListener('click', _sqClose);
document.getElementById('syncActivityModal')?.addEventListener('click', (e) => {
  if (e.target === document.getElementById('syncActivityModal')) _sqClose();
});

// ── Sync helper: run syncJobNow and handle result, then release slot ──────────
async function _sqDoSync(jobId) {
  try {
    const result = await window.api.syncJobNow(jobId);
    const _pr = await EventCreator.resolvePendingLocalCopyToArchive().catch(() => false);
    if (_pr) _renderLandingEventCard();
    if (result?.ok === false) {
      showMessage('Sync failed. Review needed.', 7000);
    } else {
      const sr    = result?.syncResult;
      const parts = [];
      if (sr?.copiedToArchive  > 0) parts.push(`${sr.copiedToArchive} copied`);
      if (sr?.skippedDuplicates > 0) parts.push(`${sr.skippedDuplicates} skipped`);
      if (sr?.renamedConflicts  > 0) parts.push(`${sr.renamedConflicts} renamed`);
      if (sr?.errors?.length    > 0) parts.push(`${sr.errors.length} error${sr.errors.length !== 1 ? 's' : ''}`);
      showMessage(`Sync complete — ${parts.length > 0 ? parts.join(' · ') : 'Already up to date'}`, 7000);
    }
  } catch {
    showMessage('Sync failed. Review needed.', 7000);
  } finally {
    _slotWaiting.delete(jobId);
    if (window.api.releaseSyncSlot) window.api.releaseSyncSlot(jobId).catch(() => {});
    await _sqLoadQueue().catch(() => {});
  }
}

// Delegated click handler for Sync Now / Retry buttons
document.getElementById('sqJobList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.sq-sync-btn, .sq-retry-btn');
  if (!btn || btn.disabled) return;
  const jobId = btn.dataset.jobid;
  if (!jobId) return;
  btn.disabled = true;
  btn.textContent = 'Starting…';

  // Advisory sync slot request — falls back immediately if realtime is unavailable.
  try {
    if (window.api.requestSyncSlot) {
      const slotResult = await window.api.requestSyncSlot(jobId);
      if (slotResult.queued && !slotResult.granted && !slotResult.fallback) {
        // Queued — show waiting state; _onSyncSlotGranted will call _sqDoSync when ready.
        _slotWaiting.set(jobId, { position: slotResult.position || '?' });
        await _sqLoadQueue().catch(() => {});
        return;
      }
    }
  } catch { /* non-fatal — proceed */ }

  await _sqDoSync(jobId);
});

// Delegated click handler for Cancel slot wait button
document.getElementById('sqJobList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.sq-cancel-slot-btn');
  if (!btn || btn.disabled) return;
  const jobId = btn.dataset.jobid;
  if (!jobId) return;
  _slotWaiting.delete(jobId);
  if (window.api.cancelSyncSlot) window.api.cancelSyncSlot(jobId).catch(() => {});
  await _sqLoadQueue().catch(() => {});
});

// Delegated click handler for Mark Reviewed buttons
document.getElementById('sqJobList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.sq-review-btn');
  if (!btn || btn.disabled) return;
  const jobId        = btn.dataset.jobid;
  const manifestPath = btn.dataset.manifestpath;
  const batchId      = btn.dataset.batchid || null;
  if (!jobId) return;
  btn.disabled    = true;
  btn.textContent = 'Saving…';
  try {
    const result = await window.api.markSyncIssueReviewed({ jobId, batchId, manifestPath });
    if (result?.ok === false) {
      btn.disabled    = false;
      btn.textContent = 'Mark reviewed';
      showMessage('Could not save review.', 5000);
      return;
    }
    await _sqLoadQueue();
  } catch {
    btn.disabled    = false;
    btn.textContent = 'Mark reviewed';
    showMessage('Could not save review.', 5000);
  }
});

// Sync All Ready button
document.getElementById('sqSyncAllBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('sqSyncAllBtn');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Syncing…';
  try {
    const result = await window.api.syncAllReadyJobs();
    await _sqLoadQueue();
    const _pendingResolved = await EventCreator.resolvePendingLocalCopyToArchive().catch(() => false);
    if (_pendingResolved) _renderLandingEventCard();
    const anyFailed = result?.results?.some(r => r.status === 'sync-failed');
    if (anyFailed) {
      showMessage('Sync failed. Review needed.', 7000);
    } else if (result?.processed > 0) {
      const t     = result?.totals || {};
      const parts = [];
      if (t.copiedToArchive  > 0) parts.push(`${t.copiedToArchive} copied`);
      if (t.skippedDuplicates > 0) parts.push(`${t.skippedDuplicates} skipped`);
      if (t.renamedConflicts  > 0) parts.push(`${t.renamedConflicts} renamed`);
      if (t.errors            > 0) parts.push(`${t.errors} error${t.errors !== 1 ? 's' : ''}`);
      const summary = parts.length > 0 ? parts.join(' · ') : 'Already up to date';
      showMessage(`Sync complete — ${summary}`, 7000);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sync All Ready';
  }
});

// Refresh button inside modal
document.getElementById('sqRefreshBtn')?.addEventListener('click', async () => {
  if (_sqRefreshBusy) return;
  const btn = document.getElementById('sqRefreshBtn');
  if (btn) btn.classList.add('spinning');
  _sqRefreshBusy = true;
  try {
    await window.api.refreshSyncQueue().catch(() => {});
    await _sqLoadQueue();
  } catch { /* non-critical */ } finally {
    _sqRefreshBusy = false;
    if (btn) btn.classList.remove('spinning');
  }
});

// Dismiss modal on Escape
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('syncActivityModal')?.classList.contains('open')) _sqClose();
});

// ── Pause / Resume click handler ─────────────────────────────────────────────
document.getElementById('sqJobList')?.addEventListener('click', async (e) => {
  const pauseBtn = e.target.closest('.sq-pause-btn');
  if (pauseBtn && !pauseBtn.disabled) {
    const jobId = pauseBtn.dataset.jobid;
    if (!jobId) return;
    pauseBtn.disabled    = true;
    pauseBtn.textContent = 'Pausing…';
    await window.api.pauseJob(jobId).catch(() => {});
    return;
  }

  const resumeBtn = e.target.closest('.sq-resume-btn');
  if (resumeBtn && !resumeBtn.disabled) {
    const jobId = resumeBtn.dataset.jobid;
    if (!jobId) return;
    resumeBtn.disabled    = true;
    resumeBtn.textContent = 'Resuming…';

    // Advisory slot request for resume, same as Sync Now.
    try {
      if (window.api.requestSyncSlot) {
        const slotResult = await window.api.requestSyncSlot(jobId);
        if (slotResult.queued && !slotResult.granted && !slotResult.fallback) {
          _slotWaiting.set(jobId, { position: slotResult.position || '?' });
          await _sqLoadQueue().catch(() => {});
          return;
        }
      }
    } catch { /* non-fatal — proceed */ }

    await _sqDoSync(jobId);
  }
});

// ── Verify checksum click handler ────────────────────────────────────────────
document.getElementById('sqJobList')?.addEventListener('click', async (e) => {
  const verifyBtn = e.target.closest('.sq-verify-btn');
  if (!verifyBtn || verifyBtn.disabled) return;
  const jobId = verifyBtn.dataset.jobid;
  if (!jobId) return;
  verifyBtn.disabled    = true;
  verifyBtn.textContent = 'Verifying…';

  // Optimistic checksum status update
  const card = document.querySelector(`.sq-card[data-jobid="${jobId}"]`);
  if (card) {
    let csEl = card.querySelector('.sq-card-checksum');
    if (!csEl) {
      csEl = document.createElement('div');
      csEl.className = 'sq-card-checksum';
      const pathEl = card.querySelector('.sq-card-path');
      if (pathEl) pathEl.before(csEl); else card.appendChild(csEl);
    }
    csEl.className   = 'sq-card-checksum';
    csEl.textContent = 'Checksum: Verifying…';
  }

  try {
    const result = await window.api.verifyJobChecksum(jobId);
    await _sqLoadQueue();
    const r = result?.result;
    if (r?.status === 'verified') {
      showMessage(`Checksum verified — all ${r.verifiedCount} files match.`, 6000);
    } else if (r?.status === 'partial') {
      showMessage(`Checksum partial — ${r.failedCount} failed, ${r.missingCount} missing.`, 8000);
    } else if (r?.status === 'failed') {
      showMessage(`Checksum failed — ${r.failedCount} mismatches, ${r.missingCount} missing.`, 8000);
    } else {
      showMessage('Verification complete.', 5000);
    }
  } catch {
    verifyBtn.disabled    = false;
    verifyBtn.textContent = 'Verify checksum';
    showMessage('Verification failed.', 5000);
  }
});

// ── Live progress push from main process ─────────────────────────────────────
window.api.onSyncJobProgress((data) => {
  const { jobId, completedFiles, totalFiles, currentFile, copiedFiles, skippedFiles, failedFiles } = data;
  _sqJobProgress.set(jobId, { completedFiles, totalFiles, currentFile, copiedFiles, skippedFiles, failedFiles });

  // Update card DOM in-place if it is currently visible
  const card = document.querySelector(`.sq-card[data-jobid="${jobId}"]`);
  if (!card) return;

  // Ensure progress bar section exists
  let progressEl = card.querySelector('.sq-card-progress');
  if (!progressEl) {
    progressEl = document.createElement('div');
    progressEl.className = 'sq-card-progress';
    progressEl.innerHTML = '<div class="sq-progress-bar"><div class="sq-progress-fill"></div></div><div class="sq-progress-text"></div>';
    const anchor = card.querySelector('.sq-card-checksum') || card.querySelector('.sq-card-ph') || card.querySelector('.sq-card-path');
    if (anchor) anchor.before(progressEl); else card.appendChild(progressEl);
  }
  const _liveTotal = Math.max(totalFiles || 0, completedFiles);
  const pct    = _liveTotal > 0 ? Math.min(100, Math.round((completedFiles / _liveTotal) * 100)) : 0;
  const fillEl = progressEl.querySelector('.sq-progress-fill');
  if (fillEl) fillEl.style.width = `${pct}%`;
  const textEl = progressEl.querySelector('.sq-progress-text');
  if (textEl) {
    const fileText = _liveTotal > 0 ? `${completedFiles} / ${_liveTotal} items` : `${completedFiles} items`;
    textEl.textContent = currentFile ? `${fileText} · ${currentFile}` : fileText;
  }
});

window.api.onSyncChecksumProgress((data) => {
  const { jobId, completedFiles, totalFiles, currentFile } = data;
  const card = document.querySelector(`.sq-card[data-jobid="${jobId}"]`);
  if (!card) return;
  const csEl = card.querySelector('.sq-card-checksum');
  if (!csEl) return;
  const pct = (totalFiles > 0) ? Math.round((completedFiles / totalFiles) * 100) : 0;
  csEl.textContent = `Checksum: Verifying… ${completedFiles}/${totalFiles} (${pct}%)`;
});

// ════════════════════════════════════════════════════════════════
// METADATA SYNC MODAL
// ════════════════════════════════════════════════════════════════

let _msSyncRunning      = new Set();  // eventFolderPaths currently syncing
let _msScanBgBusy       = false;       // guard: one background scan at a time
let _msLastBgScanAt     = 0;           // timestamp of last completed background scan
const _MS_BG_SCAN_MIN_MS = 90_000;    // minimum interval between automatic background scans
let _msScopeEvents      = [];          // cached event list for "Select Event…" picker
let _msScopeSelected    = null;        // currently selected event folder in picker
let _msScanCounter      = 0;           // incremented on each user-triggered scan; guards against stale async results
let _msScanPollTimer    = null;        // setInterval handle for background collection-scan status polling

// AutoIngest Metadata sub-section (Metadata tab) — independent of Activity Log's
// own _alCurrentEventPath/_alLastImportEntries so the two surfaces never bleed
// into each other's event context. Set on modal open, cleared on close.
let _msCurrentEventPath = null;        // event this modal's Apply & Status section targets
let _msCurrentEventName = null;        // that event's display name, for the context row
let _msLastImportEntries = [];         // that event's imports[], fetched once per open

// Stale-result guard for _refreshMetadataSyncCard(). During an active metadata batch
// this function is now called from up to 4 rapid-succession trigger points
// (batch_start, batch_complete x2, batch_error), each awaiting a getMetadataEventState
// IPC round-trip (fsp.readFile + JSON.parse in the main process). ipcRenderer.invoke
// preserves message order, not response latency — an earlier call's disk read can
// resolve after a later call's, so without this guard a stale "Processing" write
// could land after and overwrite a correct "Complete" write. Same pattern as the
// existing _msScanCounter (see _msScanAndRender).
let _metaHealthRefreshCounter = 0;

// Data-prep helper — reads the existing Bridge/XMP external-sync source of truth
// (_msSyncRunning / the data-pending attribute _msScanBackground already maintains)
// and returns both the priority-helper input shape and the pre-existing strip text.
// Read-only DOM access (one attribute read); no writes.
function _resolveExternalSyncStatus(valEl) {
  if (_msSyncRunning.size > 0) {
    return { status: 'syncing', stripText: METADATA_HEALTH_CARD_TEXT.externalSyncing };
  }
  const pending = parseInt(valEl.getAttribute('data-pending') || '0', 10);
  return {
    status: pending > 0 ? { pending } : 'upToDate',
    stripText: pending > 0 ? `${pending} event${pending !== 1 ? 's' : ''} need sync` : METADATA_HEALTH_CARD_TEXT.externalUpToDate,
  };
}

// Data-prep helper — resolves the active event and its durable metadata state via
// the existing getMetadataEventState IPC (no new channel). Owns the stale-result
// check for this specific await (see _metaHealthRefreshCounter above): returns
// `null` if a newer _refreshMetadataSyncCard() call started while this one was
// in flight, so the caller can discard the result instead of writing stale DOM.
async function _getActiveEventMetadataContext(thisRefresh) {
  const activeData = EventCreator.getActiveEventData();
  const eventPath  = activeData?.eventPath || null;
  const eventName  = activeData?.event?.name || null;
  if (!eventPath) return { eventPath: null, eventName: null, durableState: null, durableUpdatedAt: null, durableCounts: null };

  try {
    const metadataState = await window.api.getMetadataEventState(eventPath);
    if (thisRefresh !== _metaHealthRefreshCounter) return null; // stale — a newer refresh already ran
    return {
      eventPath, eventName,
      durableState: metadataState?.state || null,
      durableUpdatedAt: metadataState?.updatedAt || null,
      durableCounts: metadataState?.counts || null,
    };
  } catch {
    if (thisRefresh !== _metaHealthRefreshCounter) return null;
    return { eventPath, eventName, durableState: null, durableUpdatedAt: null, durableCounts: null };
  }
}

// Pure helper — builds the tile's tooltip text. Surfaces only information already
// present in the durable metadataState.counts (no new IPC): complete/failed/
// verification-required/queued counts, when available and non-zero — formatted as
// labelled "Label: N" values (one per line) for faster scanning than a run-on phrase.
function _buildMetadataHealthTooltip({ eventName, primaryLabel, durableUpdatedAt, durableCounts }) {
  const lines = [
    eventName || METADATA_HEALTH_CARD_TEXT.noEventSelected,
    primaryLabel,
    `Last update: ${durableUpdatedAt ? new Date(durableUpdatedAt).toLocaleString() : 'never'}`,
  ];
  if (durableCounts) {
    if (durableCounts.complete)             lines.push(`Completed: ${durableCounts.complete}`);
    if (durableCounts.failed)               lines.push(`Failed: ${durableCounts.failed}`);
    if (durableCounts.verificationRequired) lines.push(`Verification Required: ${durableCounts.verificationRequired}`);
    if (durableCounts.queued)               lines.push(`Queued: ${durableCounts.queued}`);
  }
  return lines.join('\n');
}

// Sole owner of the dashboard Metadata Health tile (#ovMetadataSync) — the only
// function that writes #ovMetadataSyncVal/#ovMetadataSyncLabel/its tile-variant
// class/its tooltip. Data preparation is delegated to the 3 focused helpers above;
// this function only orchestrates them and performs the actual IPC/DOM/CSS work —
// deriveMetadataHealthCardState() (further above) only returns presentation data.
async function _refreshMetadataSyncCard() {
  const thisRefresh = ++_metaHealthRefreshCounter;

  const valEl   = document.getElementById('ovMetadataSyncVal');
  const labelEl = document.getElementById('ovMetadataSyncLabel');
  const tileEl  = document.getElementById('ovMetadataSync');
  // Metadata Management modal's header status strip mirrors this same external-sync
  // data — updated alongside the dashboard tile so the two never show different values.
  const stripEl = document.getElementById('msStripExternalVal');
  if (!valEl || !labelEl) return;

  const { status: externalStatus, stripText: externalStripText } = _resolveExternalSyncStatus(valEl);
  if (stripEl) stripEl.textContent = externalStripText;

  const ctx = await _getActiveEventMetadataContext(thisRefresh);
  if (!ctx) return; // stale — a newer refresh already ran and already wrote the DOM

  const { eventPath, eventName, durableState, durableUpdatedAt, durableCounts } = ctx;
  const isLiveBatchRunning = eventPath ? (_computeMetaStatus(eventPath) === 'running') : false;
  const liveRelevant = isLiveBatchRunning && _metaBatchEventPath === eventPath;

  const result = deriveMetadataHealthCardState({
    hasActiveEvent: !!eventPath,
    durableState,
    isLiveBatchRunning,
    liveBatchDone: liveRelevant ? _metaBatchDone : null,
    liveBatchTotal: liveRelevant ? _metaBatchTotal : null,
    externalStatus,
  });

  valEl.textContent   = result.primaryLabel;
  labelEl.textContent = result.secondaryLabel;
  labelEl.classList.add('ov-label--sentence');
  valEl.classList.toggle('ov-value--ok', result.cardVariant === 'ok');
  tileEl?.classList.toggle('ov-tile--pending', result.cardVariant === 'warn');
  tileEl?.classList.toggle('ov-tile--error',   result.cardVariant === 'error');

  if (tileEl) {
    tileEl.title = _buildMetadataHealthTooltip({ eventName, primaryLabel: result.primaryLabel, durableUpdatedAt, durableCounts });
  }
}

/**
 * Fire-and-forget background scan that updates the Metadata Sync card pending count.
 * Called from _renderInsightsBar on every home render.
 *
 * Throttled to at most once per _MS_BG_SCAN_MIN_MS to avoid repeated archive
 * stat walks on large event sets. Pass { force: true } to bypass the throttle
 * (not currently used — modal open goes directly through _msScanAndRender).
 *
 * Stores only a count integer — no event.json content cached (Renderer Memory Safety).
 */
async function _msScanBackground({ force = false } = {}) {
  if (_msScanBgBusy) return;
  if (!force && Date.now() - _msLastBgScanAt < _MS_BG_SCAN_MIN_MS) return;
  _msScanBgBusy = true;
  try {
    const masterPath = EventCreator.getActiveMaster()?.path;
    if (!masterPath) return;
    // count-only: this background scan only needs pending.length for the card badge.
    // Skipping changedSubfolders avoids hundreds of per-file ExifTool reads over the NAS.
    const pending = await window.api.metadataSyncScanPending(masterPath, { countOnly: true });
    _msLastBgScanAt = Date.now();  // only update on success — failed scans don't block retry
    const valEl = document.getElementById('ovMetadataSyncVal');
    if (valEl) valEl.setAttribute('data-pending', String(pending.length));
    _refreshMetadataSyncCard();
  } catch (err) {
    console.error('[MetadataSync] Background scan failed:', err.message);
    // Card remains in its current state — safe fallback, no crash
  } finally {
    _msScanBgBusy = false;
  }
}

function _reasonLabel(reason, lastSyncError) {
  if (reason === 'sync-error')               return lastSyncError ? `Sync error: ${lastSyncError}` : 'Previous sync failed';
  if (reason === 'xmp-changed')              return 'New metadata available';
  if (reason === 'migration-needed')         return 'Migration needed';
  if (reason === 'metadata-index-missing')   return 'First sync required';
  if (reason === 'metadata-index-mismatch')  return 'Index mismatch — review needed';
  return 'Not yet synced';
}

function _msBuildResultHtml(result) {
  const ok = result.ok || result.success;
  if (!ok) {
    return `<div class="ms-result-title ms-result-title--error">Metadata Sync Failed</div>
      <div class="ms-result-detail">${escapeHtml(result.error || 'An unknown error occurred.')}</div>`;
  }

  const xmpCount      = result.scannedXmp      ?? result.scannedFiles ?? 0;
  const embeddedCount = result.scannedEmbedded ?? 0;
  const updated    = result.updatedFiles ?? result.filesUpdated ?? 0;
  const extAdded   = result.externalKeywordsAdded ?? 0;
  const unknownKws = result.unknownKeywordsFound  ?? 0;
  const conflicts  = result.skippedConflicts      ?? 0;
  const removedKws = result.removedInExternalTool ?? 0;
  const metaJsonOk = result.eventMetadataJsonUpdated !== false;
  const evJsonOk   = result.eventJsonUpdated        !== false;
  const elapsed    = typeof result.elapsedMs === 'number' ? ` (${result.elapsedMs}ms)` : '';

  if (xmpCount === 0 && embeddedCount === 0 && extAdded === 0 && unknownKws === 0 && removedKws === 0) {
    return `<div class="ms-result-title">Metadata Sync Complete</div>
      <div class="ms-result-detail">No new metadata changes found${elapsed}.</div>`;
  }

  const lines = [];
  if (xmpCount > 0)      lines.push(`${xmpCount} XMP sidecar${xmpCount !== 1 ? 's' : ''} scanned`);
  if (embeddedCount > 0) lines.push(`${embeddedCount} embedded image${embeddedCount !== 1 ? 's' : ''} scanned`);
  if (updated > 0)     lines.push(`${updated} file${updated !== 1 ? 's' : ''} updated`);
  if (extAdded > 0)    lines.push(`${extAdded} external keyword${extAdded !== 1 ? 's' : ''} added`);
  if (removedKws > 0)  lines.push(`${removedKws} keyword${removedKws !== 1 ? 's' : ''} removed/changed`);
  if (unknownKws > 0)  lines.push(`${unknownKws} unknown keyword${unknownKws !== 1 ? 's' : ''} found`);
  if (conflicts > 0)   lines.push(`${conflicts} conflict${conflicts !== 1 ? 's' : ''} skipped`);

  const statusParts = [];
  if (metaJsonOk) statusParts.push('event.metadata.json updated');
  if (evJsonOk)   statusParts.push('event.json metadataIndex updated');

  const kwChips = Array.isArray(result.addedKeywords) && result.addedKeywords.length > 0
    ? `<div class="ms-result-kw-list">${result.addedKeywords.map(k => `<span class="ms-result-kw-chip">${escapeHtml(k.label)}</span>`).join('')}</div>`
    : '';

  return `<div class="ms-result-title">Metadata Sync Complete</div>
    <div class="ms-result-detail">${escapeHtml(lines.join('. '))}${elapsed}.</div>
    ${statusParts.length ? `<div class="ms-result-status">${escapeHtml(statusParts.join(' · '))}</div>` : ''}
    ${kwChips}`;
}

function _msScanStopPoll() {
  if (_msScanPollTimer) { clearInterval(_msScanPollTimer); _msScanPollTimer = null; }
}

async function _msScanAndRender(masterPath) {
  const thisScan = ++_msScanCounter;
  const listEl   = document.getElementById('msEventList');
  if (!listEl) return;
  _msScanStopPoll();
  listEl.innerHTML = '<div class="ms-loading"><div class="ms-loading-title">Scanning metadata status…</div><div class="ms-loading-sub">Checking events in the selected archive. Large collections may take a few minutes.</div></div>';

  // Ask the main process to start a background scan job — returns immediately with a jobId.
  let startResult;
  try { startResult = await window.api.metadataSyncStartScanPending(masterPath); } catch {
    if (thisScan !== _msScanCounter) return;
    listEl.innerHTML = '<p class="ms-empty">Metadata scan failed. Please try again.</p>';
    return;
  }

  if (thisScan !== _msScanCounter) return;

  if (!startResult?.ok) {
    const msg = startResult?.errorType === 'archive_unavailable'
      ? 'Archive root is not available. Reconnect the archive and try again.'
      : startResult?.errorType === 'service_busy'
      ? 'Another metadata scan is already running. Please wait for it to finish.'
      : 'Metadata scan failed. Please try again.';
    listEl.innerHTML = `<p class="ms-empty">${escapeHtml(msg)}</p>`;
    return;
  }

  const jobId = startResult.jobId;

  // Poll job status every 1.5 s. The scan runs entirely in the main process — no renderer timeout needed.
  _msScanPollTimer = setInterval(async () => {
    if (thisScan !== _msScanCounter) { _msScanStopPoll(); return; }

    let status;
    try { status = await window.api.metadataSyncGetScanPendingStatus(jobId); } catch { return; }

    if (!status || status.state === 'running') return;

    _msScanStopPoll();
    if (thisScan !== _msScanCounter) return;
    if (status.state === 'not_found') {
      listEl.innerHTML = '<p class="ms-empty">Metadata scan was interrupted. Please start the scan again.</p>';
      return;
    }

    if (status.state === 'complete') {
      const pending = status.result || [];
      const valEl = document.getElementById('ovMetadataSyncVal');
      if (valEl) valEl.setAttribute('data-pending', String(pending.length));
      _refreshMetadataSyncCard();
      if (pending.length === 0) {
        listEl.innerHTML = '<p class="ms-empty">All events are up to date. No metadata sync needed.</p>';
      } else {
        _msRenderPendingList(pending, listEl);
      }
    } else {
      const msg = status.errorType === 'archive_unavailable'
        ? 'Archive root is not available. Reconnect the archive and try again.'
        : 'Metadata scan failed. Please try again.';
      listEl.innerHTML = `<p class="ms-empty">${escapeHtml(msg)}</p>`;
    }
  }, 1_500);
}

async function _msRunSync(eventFolderPath, folderName) {
  if (_msSyncRunning.has(eventFolderPath)) return;
  _msSyncRunning.add(eventFolderPath);
  _refreshMetadataSyncCard();

  const rowEl    = document.getElementById(`ms-row-${CSS.escape(folderName)}`);
  const statusEl = document.getElementById(`ms-status-${CSS.escape(folderName)}`);
  const btn = document.querySelector(`.ms-sync-btn[data-event-path="${CSS.escape(eventFolderPath)}"]`);

  if (statusEl) { statusEl.textContent = 'Syncing…'; statusEl.className = 'ms-event-status ms-event-status--running'; }
  if (btn) { btn.textContent = 'Syncing…'; btn.disabled = true; }

  // Remove any previous result panel from a prior attempt
  rowEl?.nextElementSibling?.classList.contains('ms-result-panel') &&
    rowEl.nextElementSibling.remove();

  try {
    const result = await window.api.metadataSyncSyncEvent(eventFolderPath);
    const ok = result.ok || result.success;

    if (ok) {
      if (statusEl) { statusEl.textContent = 'Metadata Sync Complete'; statusEl.className = 'ms-event-status ms-event-status--done'; }
      if (btn) { btn.textContent = 'Updated ✓'; btn.disabled = true; }

      if (rowEl) {
        const panel = document.createElement('div');
        panel.className = 'ms-result-panel ms-result-panel--ok';
        panel.innerHTML = _msBuildResultHtml(result);
        rowEl.after(panel);
      }

      const valEl = document.getElementById('ovMetadataSyncVal');
      if (valEl) {
        const cur = parseInt(valEl.getAttribute('data-pending') || '0', 10);
        valEl.setAttribute('data-pending', String(Math.max(0, cur - 1)));
      }
    } else {
      if (statusEl) { statusEl.textContent = `Failed — ${result.error || 'Unknown error'}`; statusEl.className = 'ms-event-status ms-event-status--error'; }
      if (btn) { btn.textContent = 'Retry'; btn.disabled = false; }

      if (rowEl) {
        const panel = document.createElement('div');
        panel.className = 'ms-result-panel ms-result-panel--error';
        panel.innerHTML = _msBuildResultHtml(result);
        rowEl.after(panel);
      }
    }
  } catch (err) {
    if (statusEl) { statusEl.textContent = `Error: ${escapeHtml(err.message)}`; statusEl.className = 'ms-event-status ms-event-status--error'; }
    if (btn) { btn.textContent = 'Retry'; btn.disabled = false; }
  } finally {
    _msSyncRunning.delete(eventFolderPath);
    _msLastBgScanAt = 0;
    _refreshMetadataSyncCard();
  }
}

// ── Metadata Change Preview modal ─────────────────────────────────────────────

function _msEnsurePreviewModal() {
  if (document.getElementById('msPvOverlay')) return;
  const overlay = document.createElement('div');
  overlay.id = 'msPvOverlay';
  overlay.className = 'ms-pv-overlay';
  overlay.style.display = 'none';
  overlay.innerHTML = `
    <div class="ms-pv-box" role="dialog" aria-modal="true" aria-labelledby="msPvTitle">
      <div class="ms-pv-header">
        <div class="ms-pv-header-text">
          <div class="ms-pv-title" id="msPvTitle">Metadata Change Preview</div>
          <div class="ms-pv-subtitle" id="msPvSubtitle"></div>
        </div>
      </div>
      <div class="ms-pv-body" id="msPvBody"><div class="ms-pv-loading">Loading…</div></div>
      <div class="ms-pv-footer">
        <button class="ms-pv-cancel-btn" id="msPvCancelBtn">Cancel</button>
        <button class="ms-pv-update-btn" id="msPvUpdateBtn">Update Metadata</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => { if (e.target === overlay) _msClosePreview(); });
  document.getElementById('msPvCancelBtn').addEventListener('click', _msClosePreview);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay.style.display !== 'none') _msClosePreview();
  }, { passive: true });
}

function _msClosePreview() {
  const overlay = document.getElementById('msPvOverlay');
  if (overlay) overlay.style.display = 'none';
}

async function _msOpenPreview(ev) {
  _msEnsurePreviewModal();
  const overlay   = document.getElementById('msPvOverlay');
  const titleEl   = document.getElementById('msPvTitle');
  const subtitleEl = document.getElementById('msPvSubtitle');
  const bodyEl    = document.getElementById('msPvBody');
  const updateBtn = document.getElementById('msPvUpdateBtn');

  titleEl.textContent    = ev.folderName || 'Metadata Change Preview';
  subtitleEl.textContent = ev.masterFolderName ? `Collection: ${ev.masterFolderName}` : '';
  bodyEl.innerHTML = '<div class="ms-pv-loading">Loading preview…</div>';
  updateBtn.disabled = true;
  updateBtn.textContent = 'Update Metadata';
  overlay.style.display = 'flex';

  // Wire update button (replace any prior handler by cloning)
  const newBtn = updateBtn.cloneNode(true);
  updateBtn.parentNode.replaceChild(newBtn, updateBtn);
  newBtn.disabled = true;
  newBtn.textContent = 'Update Metadata';

  let result;
  try {
    result = await window.api.metadataSyncPreviewEvent(ev.eventFolderPath);
  } catch (err) {
    bodyEl.innerHTML = `<div class="ms-pv-error">Preview failed: ${escapeHtml(err.message)}</div>`;
    return;
  }

  if (!result.ok) {
    bodyEl.innerHTML = `<div class="ms-pv-error">${escapeHtml(result.error || 'Preview failed')}</div>`;
    return;
  }

  bodyEl.innerHTML = _msBuildPreviewHtml(result, ev.masterFolderName, ev.pendingReason);

  // Sync row chips to match preview actionable groups exactly.
  // The pending scan may have broader changedSubfolders (e.g. mtime-triggered folders
  // whose keywords are already indexed). After classification, we know the true set.
  _msUpdateRowChips(ev.folderName, result.files || []);

  // Wire expand/collapse toggles for group file lists
  bodyEl.querySelectorAll('.ms-pv-files-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const list = document.getElementById(btn.dataset.target);
      if (!list) return;
      const nowExpanded = list.hidden;
      list.hidden = !nowExpanded;
      btn.textContent = nowExpanded ? 'Hide files' : 'View files';
      btn.setAttribute('aria-expanded', String(nowExpanded));
    });
  });

  newBtn.disabled = false;
  newBtn.addEventListener('click', () => _msRunSyncFromPreview(ev.eventFolderPath, ev.folderName, newBtn));
}

function _msUpdateRowChips(folderName, files) {
  const rowEl = document.getElementById(`ms-row-${folderName}`);
  if (!rowEl) return;

  const actionableFolders = [...new Set(
    files.map(f => {
      const parts = (f.relPath || '').replace(/\\/g, '/').split('/');
      return parts.length > 1 ? parts[0] : '';
    }).filter(Boolean)
  )];

  const infoEl = rowEl.querySelector('.ms-event-info');
  if (!infoEl) return;
  const existing = infoEl.querySelector('.ms-event-subfolders');

  if (actionableFolders.length === 0) {
    if (existing) existing.remove();
    return;
  }

  const MAX_SUB      = 4;
  const moreCount    = Math.max(0, actionableFolders.length - MAX_SUB);
  const moreHtml     = moreCount > 0 ? `<span class="ms-event-subfolder ms-event-subfolder--more">+${moreCount} more</span>` : '';
  const chipsHtml    = actionableFolders.slice(0, MAX_SUB).map(s => `<span class="ms-event-subfolder">${escapeHtml(s)}</span>`).join('');
  const newSubHtml   = `<div class="ms-event-subfolders">${chipsHtml}${moreHtml}</div>`;

  if (existing) {
    existing.outerHTML = newSubHtml;
  } else {
    infoEl.insertAdjacentHTML('beforeend', newSubHtml);
  }
}

function _msGroupFiles(files) {
  const groupMap = new Map();
  for (const f of files) {
    const parts    = f.relPath.replace(/\\/g, '/').split('/');
    const folder   = parts.length > 1 ? parts[0] : '';
    const fileName = parts[parts.length - 1];

    // Compute removed: bridge-sourced keywords stored in event.metadata.json
    // but no longer present in the current Bridge metadata for this file.
    const bridgeDetectedLabels = new Set(
      (f.detectedBridgeKeywords || []).map(k => (k.label || '').toLowerCase())
    );
    const removedKeywords = (f.existingIndexedKeywords || [])
      .filter(k => k.source === 'bridge' && !bridgeDetectedLabels.has((k.label || '').toLowerCase()))
      .map(k => ({ label: k.label || '' }));

    // Build deduplicated existing-metadata list from the full existingIndexedKeywords
    // (includes auto-event identity, auto-assigned, and already-stored Bridge keywords).
    const seenExisting = new Set();
    const existingForDisplay = (f.existingIndexedKeywords || [])
      .filter(k => {
        const lo = (k.label || '').toLowerCase();
        if (seenExisting.has(lo)) return false;
        seenExisting.add(lo);
        return true;
      })
      .map(k => ({ label: k.label || '' }));

    const sig = [
      f.type,
      folder,
      existingForDisplay.map(k => k.label).sort().join('\0'),
      (f.willAdd         || []).map(k => k.label).sort().join('\0'),
      (f.unknownKeywords || []).map(k => k.label).sort().join('\0'),
      removedKeywords.map(k => k.label).sort().join('\0'),
    ].join('::');

    if (!groupMap.has(sig)) {
      groupMap.set(sig, {
        type:           f.type,
        folder,
        filesTotal:     0,
        filesPreview:   [],
        existing:       existingForDisplay,
        additions:      f.willAdd         || [],
        unknown:        f.unknownKeywords || [],
        removedKeywords,
      });
    }
    const g = groupMap.get(sig);
    g.filesTotal++;
    if (g.filesPreview.length < 20) g.filesPreview.push(fileName);
  }
  return [...groupMap.values()];
}

function _msBuildGroupCard(g, idx) {
  const typeLabel  = g.type === 'embedded' ? 'JPEG' : 'XMP';
  const typeCls    = g.type === 'embedded' ? 'ms-pv-file-type--embedded' : 'ms-pv-file-type--xmp';
  const folderText = g.folder || 'Event Folder';
  const countText  = `${g.filesTotal} file${g.filesTotal !== 1 ? 's' : ''}`;
  const removed    = g.removedKeywords || [];

  const sections = [];
  if (g.existing.length > 0) {
    sections.push(`<div class="ms-pv-kw-group">
      <div class="ms-pv-kw-label">Existing Metadata</div>
      <div class="ms-pv-kw-chips">${g.existing.map(k => `<span class="ms-pv-kw-chip ms-pv-kw-chip--present">${escapeHtml(k.label)}</span>`).join('')}</div>
    </div>`);
  }
  if (g.additions.length > 0) {
    sections.push(`<div class="ms-pv-kw-group">
      <div class="ms-pv-kw-label">New Additions</div>
      <div class="ms-pv-kw-chips">${g.additions.map(k => `<span class="ms-pv-kw-chip ms-pv-kw-chip--add">${escapeHtml(k.label)}</span>`).join('')}</div>
    </div>`);
  }
  if (removed.length > 0) {
    sections.push(`<div class="ms-pv-kw-group">
      <div class="ms-pv-kw-label">Changed / Removed</div>
      <div class="ms-pv-kw-chips">${removed.map(k => `<span class="ms-pv-kw-chip ms-pv-kw-chip--skip">${escapeHtml(k.label)}</span>`).join('')}</div>
    </div>`);
  }
  if (g.unknown.length > 0) {
    sections.push(`<div class="ms-pv-kw-group">
      <div class="ms-pv-kw-label">Needs Review</div>
      <div class="ms-pv-kw-chips">${g.unknown.map(k => `<span class="ms-pv-kw-chip ms-pv-kw-chip--unknown">${escapeHtml(k.label)}</span>`).join('')}</div>
    </div>`);
  }

  const listId   = `ms-pv-files-${idx}`;
  const moreHtml = g.filesTotal > 20
    ? ` <span class="ms-pv-files-more">+${g.filesTotal - 20} more</span>`
    : '';
  const filesSection = `<div class="ms-pv-group-files">
    <button class="ms-pv-files-toggle" data-target="${listId}" aria-expanded="false">View files</button>
    <div class="ms-pv-files-list" id="${listId}" hidden>${g.filesPreview.map(n => escapeHtml(n)).join(', ')}${moreHtml}</div>
  </div>`;

  return `<div class="ms-pv-group-card">
    <div class="ms-pv-group-header">
      <span class="ms-pv-file-type ${typeCls}">${escapeHtml(typeLabel)}</span>
      <span class="ms-pv-group-folder">${escapeHtml(folderText)}</span>
      <span class="ms-pv-group-count">${escapeHtml(countText)}</span>
    </div>
    <div class="ms-pv-group-body">
      ${sections.join('')}
      ${filesSection}
    </div>
  </div>`;
}

function _msBuildPreviewHtml(result, masterFolderName, pendingReason) {
  const s = result.summary || {};

  if (!Array.isArray(result.files) || result.files.length === 0) {
    const filesChanged = s.filesChanged ?? 0;
    const emptySummary = `<div class="ms-pv-summary"><span class="ms-pv-summary-chip ms-pv-summary-chip--present">${filesChanged} file${filesChanged !== 1 ? 's' : ''}</span></div>`;
    return `${emptySummary}<div class="ms-pv-empty">No keyword changes detected.</div>`;
  }

  const groups      = _msGroupFiles(result.files);
  const shownGroups = groups.slice(0, 50);
  const groupCards  = shownGroups.map((g, i) => _msBuildGroupCard(g, i)).join('');

  // Summary counts derived from group data so removed keywords are included
  const filesChanged  = s.filesChanged ?? result.files.length;
  const totalExisting = groups.reduce((n, g) => n + g.existing.length,                  0);
  const totalAdded    = groups.reduce((n, g) => n + g.additions.length,                 0);
  const totalRemoved  = groups.reduce((n, g) => n + (g.removedKeywords || []).length,   0);
  const totalUnknown  = groups.reduce((n, g) => n + g.unknown.length,                   0);

  const chips = [];
  chips.push(`<span class="ms-pv-summary-chip ms-pv-summary-chip--present">${filesChanged} file${filesChanged !== 1 ? 's' : ''}</span>`);
  if (totalExisting > 0) chips.push(`<span class="ms-pv-summary-chip ms-pv-summary-chip--present">${totalExisting} existing</span>`);
  if (totalAdded    > 0) chips.push(`<span class="ms-pv-summary-chip ms-pv-summary-chip--add">${totalAdded} new addition${totalAdded !== 1 ? 's' : ''}</span>`);
  if (totalRemoved  > 0) chips.push(`<span class="ms-pv-summary-chip ms-pv-summary-chip--skip">${totalRemoved} changed/removed</span>`);
  if (totalUnknown  > 0) chips.push(`<span class="ms-pv-summary-chip ms-pv-summary-chip--unknown">${totalUnknown} need${totalUnknown !== 1 ? '' : 's'} review</span>`);
  const summaryHtml = `<div class="ms-pv-summary">${chips.join('')}</div>`;

  const truncatedHtml = groups.length > 50
    ? `<div class="ms-pv-truncated">${groups.length - 50} more groups not shown</div>`
    : '';
  const scannedNote = result.truncated
    ? `<div class="ms-pv-truncated">Preview limited to first 200 metadata files. Update Metadata will still process the full event.</div>`
    : '';

  return `${summaryHtml}${groupCards}${truncatedHtml}${scannedNote}`;
}

async function _msRunSyncFromPreview(eventFolderPath, folderName, updateBtn) {
  if (_msSyncRunning.has(eventFolderPath)) return;

  const bodyEl = document.getElementById('msPvBody');
  updateBtn.disabled = true;
  updateBtn.textContent = 'Syncing…';
  if (bodyEl) bodyEl.innerHTML = '<div class="ms-pv-loading">Syncing…</div>';

  await _msRunSync(eventFolderPath, folderName);
  _msClosePreview();
}

function _msSetTab(tabId) {
  ['msTabMetadata', 'msTabAudit', 'msTabRegistry', 'msTabPhotographers'].forEach(id => {
    const panel = document.getElementById(id);
    const btn   = document.querySelector(`[data-ms-tab="${id}"]`);
    const active = id === tabId;
    if (panel) panel.style.display = active ? '' : 'none';
    if (btn) {
      btn.classList.toggle('ms-tab-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  });
  // Audit tab's own poll (window._maStopPoll's owner) keeps running/writing to its
  // DOM regardless of visibility — nothing to (re)start here. The Metadata tab's
  // Apply & Status sub-section, however, needs an explicit refresh on every switch
  // into it, since _msCurrentEventPath is only set once per modal open.
  if (tabId === 'msTabMetadata') _refreshMsApplyStatusPanel();
  // Photographer Registry (Q5c): read-only, loads lazily each time the tab is shown.
  if (tabId === 'msTabPhotographers') window.PhotographerRegistryUI?.onShow();
}

async function _msRefreshRegistryStatus() {
  const statusEl = document.getElementById('msRegistryStatus');
  const warnEl   = document.getElementById('msRegistryWarning');
  try {
    const reg   = await window.api.keywordsLoadRegistry();
    const total = ((reg?.base?.keywords) || []).length + ((reg?.overrides) || []).length;
    if (statusEl) {
      statusEl.innerHTML = total === 0
        ? '<span>No keywords loaded yet.</span>'
        : `<span class="ms-registry-count">${total}</span>&nbsp;<span>keyword${total !== 1 ? 's' : ''} in registry</span>`;
    }
    if (warnEl) warnEl.style.display = total === 0 ? 'block' : 'none';
  } catch {
    if (statusEl) statusEl.innerHTML = '<span>Registry status unavailable.</span>';
    if (warnEl) warnEl.style.display = 'none';
  }
}

async function openMetadataSyncModal(opts = {}) {
  const overlay = document.getElementById('metadataSyncModal');
  if (!overlay) return;
  overlay.classList.add('open');

  const targetTab = opts.tab || 'msTabMetadata';

  // AutoIngest Metadata sub-section (Metadata tab) — independent event context,
  // sourced the same way Activity Log sources its own (EventCreator.getActiveEventData()).
  // Never read from or written to _alCurrentEventPath/_alLastImportEntries, and
  // vice versa, so the two surfaces cannot leak each other's event selection.
  const activeData = EventCreator.getActiveEventData();
  _msCurrentEventPath  = activeData?.eventPath || null;
  _msCurrentEventName  = activeData?.event?.name || null;
  _msLastImportEntries = [];
  if (_msCurrentEventPath) {
    try {
      const ev = await window.api.readEventJson(_msCurrentEventPath);
      _msLastImportEntries = ev?.imports || [];
    } catch { _msLastImportEntries = []; }
  }

  _msSetTab(targetTab);
  setTimeout(() => document.querySelector(`[data-ms-tab="${targetTab}"]`)?.focus(), 150);

  // Header status strip — External Updates mirrors the dashboard tile's already-
  // computed value; AutoIngest Metadata reads this modal's own event context above.
  _refreshMetadataSyncCard();
  _msRefreshStripAutoIngestValue();

  // Load registry status (populates warning + registry tab count)
  _msRefreshRegistryStatus();

  // Reset scope selector to default
  const scopeSelect = document.getElementById('msScopeSelect');
  if (scopeSelect) scopeSelect.value = 'collection';
  document.getElementById('msScopePicker')?.style?.setProperty('display', 'none');
  const _msResultLabelEl = document.getElementById('msScopeResultLabel');
  if (_msResultLabelEl) _msResultLabelEl.style.display = 'none';
  _msScopeEvents   = [];
  _msScopeSelected = null;

  const masterPath = EventCreator.getActiveMaster()?.path;
  if (masterPath) {
    await _msScanAndRender(masterPath);
  } else {
    const listEl = document.getElementById('msEventList');
    if (listEl) listEl.innerHTML = '<p class="ms-empty">No master folder selected. Open or create a master folder first.</p>';
  }
}

function _msClose() {
  document.getElementById('metadataSyncModal')?.classList.remove('open');
  _msScanStopPoll();
  _msScanCounter++;   // invalidate any in-flight startScan await so stale results are not rendered
  window._maStopPoll?.();   // stop an in-flight audit poll regardless of which tab was active
  _msCurrentEventPath  = null;
  _msCurrentEventName  = null;
  _msLastImportEntries = [];
}

// Backdrop-click/Escape close for the Metadata Management modal — routed through
// one guard so an accidental click/Escape can't discard an in-progress repair
// preview, a pending reapply, or an in-flight Bridge/XMP sync. Active audit
// *scanning* is deliberately not guarded here: closing while an audit runs
// already only stops polling (see _msClose above) without cancelling the
// backend job, matching the former standalone audit modal's existing behavior.
function _msRequestClose() {
  const repairPreviewVisible = !document.getElementById('maRepairSection')?.hidden;
  if (repairPreviewVisible || _metaReapplyPending || _msSyncRunning.size > 0) return;
  _msClose();
}

// ── Scope selector logic ──────────────────────────────────────────────────────

function _msRenderScopeEventList(filter) {
  const listEl = document.getElementById('msScopeEventList');
  if (!listEl) return;
  const q = (filter || '').toLowerCase().trim();
  const items = q
    ? _msScopeEvents.filter(ev =>
        ev.folderName.toLowerCase().includes(q) || ev.eventName.toLowerCase().includes(q))
    : _msScopeEvents;

  listEl.innerHTML = items.map(ev => {
    const isActive    = ev.eventFolderPath === _msScopeSelected;
    const collLine    = ev.masterFolderName
      ? `<div class="ms-scope-event-collection">${escapeHtml(ev.masterFolderName)}</div>`
      : '';
    return `<div class="ms-scope-event-item${isActive ? ' ms-scope-event-item--active' : ''}"
                 role="option" aria-selected="${isActive}"
                 data-event-path="${escapeHtml(ev.eventFolderPath)}"
                 data-folder-name="${escapeHtml(ev.folderName)}">
              <div class="ms-scope-event-name">${escapeHtml(ev.eventName || ev.folderName)}</div>
              ${collLine}
            </div>`;
  }).join('') || '<p class="ms-empty" style="margin:6px 10px">No events found.</p>';

  listEl.querySelectorAll('.ms-scope-event-item').forEach(item => {
    item.addEventListener('click', async () => {
      _msScopeSelected = item.dataset.eventPath;
      _msRenderScopeEventList(document.getElementById('msScopeSearch')?.value);
      await _msScanForScope('select', EventCreator.getActiveMaster()?.path, _msScopeSelected);
    });
  });
}

async function _msScanForScope(scope, masterPath, eventFolderPath) {
  const listEl = document.getElementById('msEventList');
  if (!listEl) return;

  if (scope === 'collection') {
    if (!masterPath) {
      listEl.innerHTML = '<p class="ms-empty">No collection open. Open or create a master folder first.</p>';
      return;
    }
    // _msScanAndRender manages its own scanId — no separate counter increment here
    await _msScanAndRender(masterPath);
    return;
  }

  // For all non-collection scopes, capture a scan token before the first await.
  // This ensures results from a previous scope's scan cannot overwrite a newer one.
  const thisScan = ++_msScanCounter;

  if (scope === 'current') {
    const currentEventPath = EventCreator.getActiveEventData()?.eventPath;
    if (!currentEventPath) {
      listEl.innerHTML = '<p class="ms-empty">No active event. Select an event first or choose a different scope.</p>';
      return;
    }
    listEl.innerHTML = '<div class="ms-loading">Scanning event…</div>';
    try {
      const pending = await window.api.metadataSyncScanEventFolder(currentEventPath);
      if (thisScan !== _msScanCounter) return;
      _msRenderPendingList(pending, listEl);
    } catch (err) {
      if (thisScan !== _msScanCounter) return;
      listEl.innerHTML = `<p class="ms-empty">Could not scan event: ${escapeHtml(err.message)}</p>`;
    }
    return;
  }

  if (scope === 'select' && eventFolderPath) {
    listEl.innerHTML = '<div class="ms-loading">Scanning event…</div>';
    try {
      const pending = await window.api.metadataSyncScanEventFolder(eventFolderPath);
      if (thisScan !== _msScanCounter) return;
      const resultLabel = document.getElementById('msScopeResultLabel');
      if (resultLabel) {
        const match  = _msScopeEvents.find(ev => ev.eventFolderPath === eventFolderPath);
        const evName = match?.eventName || match?.folderName || eventFolderPath.split('/').pop();
        resultLabel.textContent = `Results for: ${evName}`;
        resultLabel.style.display = '';
      }
      _msRenderPendingList(pending, listEl);
    } catch (err) {
      if (thisScan !== _msScanCounter) return;
      listEl.innerHTML = `<p class="ms-empty">Could not scan event: ${escapeHtml(err.message)}</p>`;
    }
    return;
  }

  if (scope === 'folder') {
    const chosen = await window.api.metadataSyncChooseEventFolder();
    if (!chosen) {
      const scopeSelect = document.getElementById('msScopeSelect');
      if (scopeSelect) scopeSelect.value = 'collection';
      await _msScanAndRender(masterPath);
      return;
    }
    listEl.innerHTML = '<div class="ms-loading">Scanning event…</div>';
    try {
      const pending = await window.api.metadataSyncScanEventFolder(chosen);
      if (thisScan !== _msScanCounter) return;
      _msRenderPendingList(pending, listEl);
    } catch (err) {
      if (thisScan !== _msScanCounter) return;
      listEl.innerHTML = `<p class="ms-empty">Could not scan folder: ${escapeHtml(err.message)}</p>`;
    }
    return;
  }

  listEl.innerHTML = '<p class="ms-empty">Select a scope to begin.</p>';
}

function _msRenderPendingList(pending, listEl) {
  // Update card badge only when scanning full collection (avoid lowering count for single-event scans)
  if (pending.length === 0) {
    listEl.innerHTML = '<p class="ms-empty">No pending metadata changes for this event.</p>';
    return;
  }

  listEl.innerHTML = pending.map(ev => {
    const reasonText  = _reasonLabel(ev.pendingReason, ev.lastSyncError);
    const reasonClass = ev.pendingReason === 'sync-error'             ? 'ms-event-status--reason-error'
                      : ev.pendingReason === 'xmp-changed'            ? 'ms-event-status--reason-changed'
                      : ev.pendingReason === 'migration-needed'       ? 'ms-event-status--reason-changed'
                      : ev.pendingReason === 'metadata-index-mismatch'? 'ms-event-status--reason-changed'
                      : '';
    const subChips = Array.isArray(ev.changedSubfolders) ? ev.changedSubfolders.filter(s => s !== '.') : [];
    const MAX_SUB  = 4;
    const moreSubCount = Math.max(0, subChips.length - MAX_SUB);
    const moreSubHtml  = moreSubCount > 0 ? `<span class="ms-event-subfolder ms-event-subfolder--more">+${moreSubCount} more</span>` : '';
    const subfolderHtml = subChips.length > 0
      ? `<div class="ms-event-subfolders">${subChips.slice(0, MAX_SUB).map(s => `<span class="ms-event-subfolder">${escapeHtml(s)}</span>`).join('')}${moreSubHtml}</div>`
      : '';
    const masterHtml = ev.masterFolderName
      ? `<div class="ms-event-master" title="Collection: ${escapeHtml(ev.masterFolderName)}">${escapeHtml(ev.masterFolderName)}</div>`
      : '';
    return `
    <div class="ms-event-row ms-event-row--clickable" id="ms-row-${escapeHtml(ev.folderName)}"
         data-event-path="${escapeHtml(ev.eventFolderPath)}"
         data-folder-name="${escapeHtml(ev.folderName)}"
         data-master-name="${escapeHtml(ev.masterFolderName || '')}"
         data-pending-reason="${escapeHtml(ev.pendingReason)}">
      <div class="ms-event-info">
        ${masterHtml}
        <div class="ms-event-name" title="${escapeHtml(ev.eventFolderPath)}">${escapeHtml(ev.eventName || ev.folderName)}</div>
        <div class="ms-event-status ${reasonClass}" id="ms-status-${escapeHtml(ev.folderName)}">${escapeHtml(reasonText)}</div>
        ${subfolderHtml}
      </div>
      <button class="ms-sync-btn" data-event-path="${escapeHtml(ev.eventFolderPath)}" data-folder-name="${escapeHtml(ev.folderName)}">Update Metadata</button>
    </div>`;
  }).join('');

  listEl.querySelectorAll('.ms-sync-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      _msRunSync(btn.dataset.eventPath, btn.dataset.folderName);
    });
  });

  listEl.querySelectorAll('.ms-event-row--clickable').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.ms-sync-btn')) return;
      _msOpenPreview({
        eventFolderPath: row.dataset.eventPath,
        folderName:      row.dataset.folderName,
        masterFolderName: row.dataset.masterName,
        pendingReason:   row.dataset.pendingReason,
      });
    });
  });
}

document.getElementById('msScopeSelect')?.addEventListener('change', async (e) => {
  const scope      = e.target.value;
  const masterPath = EventCreator.getActiveMaster()?.path;
  const pickerEl   = document.getElementById('msScopePicker');

  if (scope === 'select') {
    if (pickerEl) pickerEl.style.display = '';
    _msScopeSelected = null;
    document.getElementById('msEventList').innerHTML = '<p class="ms-empty">Choose an event from the list above.</p>';

    if (_msScopeEvents.length === 0 && masterPath) {
      document.getElementById('msScopeEventList').innerHTML = '<p class="ms-empty" style="margin:6px 10px">Loading…</p>';
      try {
        const masterFolderName = masterPath.split('/').pop() || '';
        const raw = await window.api.metadataSyncListEventsInMaster(masterPath);
        _msScopeEvents = raw.map(ev => ({ ...ev, masterFolderName }));
      } catch {
        _msScopeEvents = [];
      }
    }
    _msRenderScopeEventList('');
  } else {
    if (pickerEl) pickerEl.style.display = 'none';
    _msScopeSelected = null;
    const resultLabel = document.getElementById('msScopeResultLabel');
    if (resultLabel) resultLabel.style.display = 'none';
    await _msScanForScope(scope, masterPath, null);
  }
});

document.getElementById('msScopeSearch')?.addEventListener('input', (e) => {
  _msRenderScopeEventList(e.target.value);
});

// ── Bridge TXT keyword import ─────────────────────────────────────────────────

document.getElementById('msBridgeImportBtn')?.addEventListener('click', async () => {
  const previewBox = document.getElementById('msBridgePreview');
  const btn        = document.getElementById('msBridgeImportBtn');
  if (!previewBox || !btn) return;

  btn.disabled    = true;
  previewBox.style.display = 'none';

  try {
    const filePath = await window.api.keywordsChooseBridgeTxt();
    if (!filePath) { btn.disabled = false; return; }

    const result = await window.api.keywordsUpdateFromBridgeTxt(filePath, false);
    if (!result.ok) {
      previewBox.style.display = 'block';
      previewBox.innerHTML = `<div class="ms-preview-box"><p class="ms-preview-row" style="color:#dc2626">Error: ${escapeHtml(result.error || 'Unknown error')}</p></div>`;
      btn.disabled = false;
      return;
    }

    const { newKeywords, unchangedCount, possibleMoves, possibleSpellingUpdates = [], idCollisions = [] } = result;

    const collisionHtml = idCollisions.length > 0 ? `
      <div class="ms-collision-section">
        <div class="ms-collision-title">Duplicate keyword IDs detected — imports are blocked until these collisions are resolved (${idCollisions.length})</div>
        ${idCollisions.map(c => `
          <div class="ms-collision-row">
            <strong>ID:</strong> ${escapeHtml(c.id)}<br>
            <strong>A:</strong> ${escapeHtml(c.labelA)} &mdash; <em>${escapeHtml(c.pathA)}</em><br>
            <strong>B:</strong> ${escapeHtml(c.labelB)} &mdash; <em>${escapeHtml(c.pathB)}</em>
          </div>`).join('')}
      </div>` : '';

    const spellingDetailHtml = possibleSpellingUpdates.length > 0 ? `
      <div class="ms-spelling-section">
        <div class="ms-spelling-section-title">Possible spelling/name updates — not applied (${possibleSpellingUpdates.length})</div>
        <p class="ms-preview-row" style="color:var(--text-muted);font-size:11px;margin-bottom:8px">These were detected but not applied. Review before deciding whether to update the existing keyword, add it as a new keyword, or ignore.</p>
        ${possibleSpellingUpdates.map(u => `
          <div class="ms-spelling-detail-row">
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">Existing:</span><strong>${escapeHtml(u.existingLabel)}</strong></div>
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">ID:</span><span>${escapeHtml(u.existingId)}</span></div>
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">Existing path:</span><span>${escapeHtml(u.existingPath)}</span></div>
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">Candidate:</span><strong>${escapeHtml(u.candidateLabel)}</strong></div>
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">Candidate path:</span><span>${escapeHtml(u.candidatePath)}</span></div>
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">Parent path:</span><span>${escapeHtml(u.parentPath || '—')}</span></div>
            <div class="ms-spelling-field"><span class="ms-spelling-field-label">Reason:</span><span>${escapeHtml(u.reason || '—')}</span></div>
          </div>`).join('')}
      </div>` : '';

    const previewHtml = `
      <div class="ms-preview-box">
        <p class="ms-preview-row"><strong>Preview</strong></p>
        <p class="ms-preview-row ms-preview-new">${newKeywords.length} new keyword${newKeywords.length !== 1 ? 's' : ''} found</p>
        <p class="ms-preview-row">${unchangedCount} keyword${unchangedCount !== 1 ? 's' : ''} already in registry</p>
        ${possibleSpellingUpdates.length > 0
          ? `<p class="ms-preview-row ms-preview-spelling">${possibleSpellingUpdates.length} possible spelling/name update${possibleSpellingUpdates.length !== 1 ? 's' : ''} require review</p>`
          : ''}
        ${possibleMoves.length > 0
          ? `<p class="ms-preview-row ms-preview-move">${possibleMoves.length} possible renamed/moved keyword${possibleMoves.length !== 1 ? 's' : ''} (will not be auto-merged)</p>`
          : ''}
        ${idCollisions.length > 0
          ? `<p class="ms-preview-row ms-preview-collision">${idCollisions.length} ID collision${idCollisions.length !== 1 ? 's' : ''} detected — apply blocked</p>`
          : ''}
        ${idCollisions.length === 0 && newKeywords.length > 0
          ? `<button class="ms-preview-apply-btn" id="msApplyKeywordsBtn">Add ${newKeywords.length} Keyword${newKeywords.length !== 1 ? 's' : ''}</button>`
          : idCollisions.length === 0
            ? '<p class="ms-preview-row" style="color:var(--text-muted);margin-top:6px">Nothing new to add.</p>'
            : ''}
        <p class="ms-preview-row" style="color:var(--text-muted);margin-top:8px;font-size:11px">New keywords are added safely. Existing keywords are never deleted. Possible spelling or naming changes require review.</p>
        ${collisionHtml}
        ${spellingDetailHtml}
      </div>
    `;
    previewBox.innerHTML = previewHtml;
    previewBox.style.display = 'block';

    document.getElementById('msApplyKeywordsBtn')?.addEventListener('click', async () => {
      const applyBtn = document.getElementById('msApplyKeywordsBtn');
      if (applyBtn) applyBtn.disabled = true;
      const applyResult = await window.api.keywordsUpdateFromBridgeTxt(filePath, true);
      if (applyResult.ok) {
        previewBox.innerHTML = `<div class="ms-preview-box"><p class="ms-preview-row ms-preview-new">${applyResult.newKeywords.length} keyword${applyResult.newKeywords.length !== 1 ? 's' : ''} added to registry.</p></div>`;
        _msRefreshRegistryStatus();
      } else {
        if (applyBtn) applyBtn.disabled = false;
        previewBox.innerHTML += `<p class="ms-preview-row" style="color:#dc2626">Error: ${escapeHtml(applyResult.error || 'Write failed')}</p>`;
      }
    });

  } catch (err) {
    previewBox.style.display = 'block';
    previewBox.innerHTML = `<div class="ms-preview-box"><p class="ms-preview-row" style="color:#dc2626">Error: ${escapeHtml(err.message)}</p></div>`;
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('msRepairIdsBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('msRepairIdsBtn');
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = 'Regenerating…';
  try {
    const result = await window.api.keywordsRepairIds();
    if (result.ok) {
      btn.textContent = result.repairedCount > 0
        ? `Done — ${result.repairedCount} ID${result.repairedCount !== 1 ? 's' : ''} regenerated`
        : 'Done — no IDs needed repair';
      _msRefreshRegistryStatus();
    } else {
      btn.textContent = 'Regenerate IDs from Stored Paths';
      btn.disabled = false;
      alert(`Repair failed: ${result.error || 'Unknown error'}`);
    }
  } catch (err) {
    btn.textContent = 'Regenerate IDs from Stored Paths';
    btn.disabled = false;
    alert(`Repair failed: ${err.message}`);
  }
});

document.getElementById('msCloseFooterBtn')?.addEventListener('click', _msClose);
document.getElementById('metadataSyncModal')?.addEventListener('click', e => {
  if (e.target === document.getElementById('metadataSyncModal')) _msRequestClose();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('metadataSyncModal')?.classList.contains('open')) _msRequestClose();
});
document.querySelectorAll('[data-ms-tab]').forEach(btn => {
  btn.addEventListener('click', () => _msSetTab(btn.dataset.msTab));
});
document.getElementById('msOpenRegistryTabBtn')?.addEventListener('click', () => _msSetTab('msTabRegistry'));
document.getElementById('ovMetadataSync')?.addEventListener('click', openMetadataSyncModal);
document.getElementById('ovMetadataSync')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMetadataSyncModal(); }
});

// ════════════════════════════════════════════════════════════════
// DRIVE METADATA HELPERS
// ════════════════════════════════════════════════════════════════

function formatDriveCapacity(bytes) {
  if (!bytes || bytes <= 0) return '';
  const tb = bytes / (1024 ** 4);
  if (tb >= 1) return `${+tb.toFixed(1)} TB`;
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${Math.round(gb)} GB`;
  const mb = bytes / (1024 ** 2);
  return `${Math.round(mb)} MB`;
}

// ════════════════════════════════════════════════════════════════
// DRIVE SELECTION
// ════════════════════════════════════════════════════════════════
function renderDrives(cards) {
  document.getElementById('statusDrives').textContent =
    `Drives scanned: ${new Date().toLocaleTimeString()}`;
  _updateMemCardBadge(cards.length);
  _currentMemCardMountpoints = new Set(cards.map(c => c.mountpoint));

  // ── Disconnect detection: active workspace drive removed ───────
  // Only check DCIM presence when the active source IS a memory card.
  // Local folder and external drive paths never appear in the DCIM card list.
  if (activeDrive && activeSource?.type === 'memory-card') {
    const stillPresent = cards.some(c => c.mountpoint === activeDrive.mountpoint);
    if (!stillPresent) {
      window.api.abortCopy('source-disconnected');
      _multiImportAbort = true;   // a multi-event run must not start its next event
      importRunning = false;
      _notifyCommandLayer();
      document.getElementById('progressOverlay').classList.remove('visible');
      showMessage('Card disconnected. Import stopped.');
      resetAppState({ preserveEvent: true });
      return;
    }
  }

  // ── Disconnect detection: selected source card removed ─────────
  if (activeSource && activeSource.type === 'memory-card') {
    const stillPresent = cards.some(c => c.mountpoint === activeSource.path);
    if (!stillPresent) {
      activeSource = null;
      _renderLandingEventCard();
    }
  }

  // ── Render drive list inside the Memory Card source card ───────
  const list = document.getElementById('srcMemCardList');
  if (!list) return;

  const newKey = cards.map(c => c.mountpoint).join('|');

  if (newKey === _prevDriveKeys) {
    // List unchanged — sync selection highlights only (prevents DOM-rebuild flicker)
    const selectedPath = _pendingSourcePath ?? (activeSource?.type === 'memory-card' ? activeSource.path : null);
    list.querySelectorAll('.src-device-item').forEach(item => {
      const sel = item.dataset.mountpoint === selectedPath;
      item.classList.toggle('selected', sel);
      const chk = item.querySelector('.src-device-check');
      if (chk) chk.innerHTML = sel ? SVG.check : '';
    });
    return;
  }
  _prevDriveKeys = newKey;

  if (!cards.length) {
    list.innerHTML = `<div class="src-device-empty-row"><span class="empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2h11v20H4V8z"/></svg></span><span>No memory cards detected</span><span class="empty-sub">Connect a camera card to continue</span></div>`;
    return;
  }

  const selectedPath = _pendingSourcePath ?? (activeSource?.type === 'memory-card' ? activeSource.path : null);
  list.innerHTML = cards.map(c => {
    const isSel = c.mountpoint === selectedPath;
    return `<div class="src-device-item${isSel ? ' selected' : ''}"
         data-mountpoint="${escapeHtml(c.mountpoint)}"
         data-label="${escapeHtml(c.label)}">
      <svg class="device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2h11v20H4V8z"/><path d="M9 14v5M12 14v5M15 14v5"/></svg>
      <div style="flex:1;min-width:0">
        <div class="src-device-item-name">${escapeHtml(c.label)}</div>
        ${formatDriveCapacity(c.size) ? `<div class="src-device-item-meta">${escapeHtml(formatDriveCapacity(c.size))}</div>` : ''}
      </div>
      <div class="src-device-check">${isSel ? SVG.check : ''}</div>
    </div>`;
  }).join('');

  list.querySelectorAll('.src-device-item').forEach(el => {
    el.addEventListener('click', () => {
      _setActiveSource({ type: 'memory-card', name: el.dataset.label, path: el.dataset.mountpoint });
      // Sync selection visuals immediately (no full re-render of list)
      list.querySelectorAll('.src-device-item').forEach(item => {
        const sel = item.dataset.mountpoint === el.dataset.mountpoint;
        item.classList.toggle('selected', sel);
        const chk = item.querySelector('.src-device-check');
        if (chk) chk.innerHTML = sel ? SVG.check : '';
      });
      // Clear any ext-drive selection so both lists never show selected simultaneously
      document.getElementById('srcExtDriveList')?.querySelectorAll('.src-device-item').forEach(item => {
        item.classList.remove('selected');
        const chk = item.querySelector('.src-device-check');
        if (chk) chk.innerHTML = '';
      });
      // Confirmation pulse
      el.classList.add('just-selected');
      el.addEventListener('animationend', () => el.classList.remove('just-selected'), { once: true });
    });
  });
}

function renderExtDrives(cards) {
  const list = document.getElementById('srcExtDriveList');
  if (!list) return;

  const filtered = cards.filter(c => c.mountpoint && !_currentMemCardMountpoints.has(c.mountpoint));

  // Disconnect detection: selected ext drive removed
  if (activeSource && activeSource.type === 'external-drive') {
    const stillPresent = filtered.some(c => c.mountpoint === activeSource.path);
    if (!stillPresent) {
      activeSource = null;
      _renderLandingEventCard();
    }
  }
  const newKey   = filtered.map(c => c.mountpoint).join('|');

  if (newKey === _prevExtKeys) {
    // List unchanged — sync selection highlights only
    const selectedPath = _pendingSourcePath ?? (activeSource?.type === 'external-drive' ? activeSource.path : null);
    list.querySelectorAll('.src-device-item').forEach(item => {
      const sel = item.dataset.mountpoint === selectedPath;
      item.classList.toggle('selected', sel);
      const chk = item.querySelector('.src-device-check');
      if (chk) chk.innerHTML = sel ? SVG.check : '';
    });
    return;
  }
  _prevExtKeys = newKey;

  if (!filtered.length) {
    list.innerHTML = `<div class="src-device-empty-row"><span class="empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="17" cy="12" r="1.5"/><path d="M6 12h6"/></svg></span><span>No external drives detected</span><span class="empty-sub">Connect a drive to continue</span></div>`;
    return;
  }

  const selectedPath = _pendingSourcePath ?? (activeSource?.type === 'external-drive' ? activeSource.path : null);
  list.innerHTML = filtered.map(d => {
    const name = d.label || d.device || d.mountpoint;
    const isSel = d.mountpoint === selectedPath;
    return `<div class="src-device-item${isSel ? ' selected' : ''}"
         data-mountpoint="${escapeHtml(d.mountpoint)}"
         data-label="${escapeHtml(name)}">
      <svg class="device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="17" cy="12" r="1.5"/><path d="M6 12h6"/></svg>
      <div style="flex:1;min-width:0">
        <div class="src-device-item-name">${escapeHtml(name)}</div>
        ${formatDriveCapacity(d.size) ? `<div class="src-device-item-meta">${escapeHtml(formatDriveCapacity(d.size))}</div>` : ''}
      </div>
      <div class="src-device-check">${isSel ? SVG.check : ''}</div>
    </div>`;
  }).join('');

  list.querySelectorAll('.src-device-item').forEach(el => {
    el.addEventListener('click', () => {
      _setActiveSource({ type: 'external-drive', name: el.dataset.label, path: el.dataset.mountpoint });
      list.querySelectorAll('.src-device-item').forEach(item => {
        const sel = item.dataset.mountpoint === el.dataset.mountpoint;
        item.classList.toggle('selected', sel);
        const chk = item.querySelector('.src-device-check');
        if (chk) chk.innerHTML = sel ? SVG.check : '';
      });
      // Clear any memory-card selection so both lists never show selected simultaneously
      document.getElementById('srcMemCardList')?.querySelectorAll('.src-device-item').forEach(item => {
        item.classList.remove('selected');
        const chk = item.querySelector('.src-device-check');
        if (chk) chk.innerHTML = '';
      });
      el.classList.add('just-selected');
      el.addEventListener('animationend', () => el.classList.remove('just-selected'), { once: true });
    });
  });
}

async function selectSource({ type, path, label = null, driveObj = null }) {
  if (!type || !path) {
    console.error('selectSource: invalid source', { type, path });
    return;
  }
  if (isShuttingDown) return; // Patch 13: block during eject
  // Reject concurrent calls — a second click while loading would create a stale
  // browseFolder race. The first call's own ++fileLoadRequestId inside browseFolder
  // makes subsequent calls supersede it; guard here so only one proceeds at a time.
  if (isLoadingFiles) return;
  if (window.DumpSortMode) DumpSortMode.onSourceChanged(path);   // EQI-3: leaving the Dump source ends Sort Dump

  _pendingSourcePath = path;
  try {

  const parts = path.split(/[\\/]/);
  const name  = label || parts[parts.length - 1] || path;

  hasSelectedDrive = true;
  isLoadingFiles   = false;
  currentFolder    = null;

  activeSource     = { type, path, name };
  activeDrive      = (type === 'memory-card' || type === 'external-drive') ? (driveObj || { mountpoint: path, label: name }) : null;
  activeFolderPath = null;

  expandedFolders.clear(); dcimChildrenCache = []; cachedDcimPath = null;
  currentFolderTree = null;
  currentFolderContext = { path: null, files: [], isRoot: true, isLeaf: false };
  selectedFiles.clear(); currentFiles = []; lastClickedPath = null; _selectionAnchor = null; _prevFocusPath = null; tileMap = new Map();
  resetViewCache();
  ImportSession.reset();   // new/changed source → previous source's assignments must not carry over
  renderGroupPanel();

  // ── External Drive / Local Folder: instant workspace, scan only on folder selection ──
  // Large sources (2 TB SSDs, deep folder trees) can take minutes to fully scan.
  // Show workspace immediately in Folder view so the UI is responsive from the start.
  // The sidebar loads a shallow directory tree; media scans fire only when the user
  // picks a specific folder, keeping IPC payloads small.
  if (type === 'external-drive' || type === 'local-folder') {
    _folderNavMode = 'scan';
    isLoadingFiles = false;
    if (viewModeType !== 'folder') {
      viewModeType = 'folder';
      document.getElementById('viewFolderBtn')?.classList.add('view-active');
      document.getElementById('viewMediaBtn')?.classList.remove('view-active');
      syncViewToggles();
    }
    document.getElementById('step1Panel').style.display = 'none';
    document.getElementById('workspace').classList.add('visible');
    updateSteps(); updateSelectionBar();
    _updateContextBar();
    _loadSourceFolderTree(path);
    return;
  }

  // ── Memory Card: scan before workspace (unchanged) ───────────────────────────
  _folderNavMode = 'tree';
  // Prepare workspace while still hidden — DOM updates on hidden elements are safe
  document.getElementById('folderList').innerHTML =
    `<div class="sidebar-empty">Loading folders…</div>`;

  // Load files BEFORE transitioning the UI (requirement 7: never render before files exist)
  isLoadingFiles = true;
  const loaded = await browseFolder(path, null);

  // browseFolder returns undefined when a newer request superseded this one.
  // Distinguish that from false (genuine IPC/render failure) before the
  // activeSource path guard — a double-click keeps activeSource.path the same,
  // so the path guard alone can't detect the superseded case.
  if (loaded === undefined) { isLoadingFiles = false; return; }

  // Abort if another selectSource() call changed the active source mid-load.
  if (activeSource?.path !== path) { isLoadingFiles = false; return; }

  // Abort if IPC failed — browseFolder already rendered the error into the workspace.
  if (!loaded) {
    isLoadingFiles = false;
    console.error('selectSource: file load failed — aborting workspace transition');
    return;
  }

  isLoadingFiles = false;

  // Files ready — reveal workspace; tiles already rendered by browseFolder
  document.getElementById('step1Panel').style.display = 'none';
  document.getElementById('workspace').classList.add('visible');
  updateSteps(); updateSelectionBar();
  _updateContextBar();

  } finally {
    _pendingSourcePath = null;
  }
}

// ════════════════════════════════════════════════════════════════
// COMPANION HANDOFF (AI-FEAT-061 Q2/Q4 — approved non-visual listener)
// The menu-bar/tray companion's "Review" actions ask the workspace to open a
// camera card, optionally with a set of files selected. Nothing new is drawn:
// the card opens through selectSource() exactly as choosing it and pressing
// Continue does, and the selection uses the same selectedFiles set the Select
// All buttons use. Nothing is imported — event, grouping, metadata and Confirm
// Event Import stay the operator's steps. Fails closed (refuses, changes
// nothing) whenever the workspace is busy or already holds work in progress.
// ════════════════════════════════════════════════════════════════
const COMPANION_MAX_SELECT_PATHS = 50000;
const COMPANION_HEARTBEAT_MS = 2000;
let _companionHandoffRunning = false;

// Why the workspace cannot take a handoff right now (null = it can). The workspace's
// own blocking-overlay check first; then any other modal scrim. Scrims stay in the DOM
// and show via an .open / .visible class (opacity + pointer-events), so "open" is judged
// from the computed state, not presence. The returned detail is for the log only.
function _companionBusyReason() {
  if (isShuttingDown) return 'ejecting';
  if (importRunning) return 'import-running';
  if (isLoadingFiles) return 'loading-files';
  if (_qmzOpen) return 'qmz-open';
  if (_isAnyBlockingOverlayOpen()) return 'blocking-overlay';
  const candidates = document.querySelectorAll('[class*="overlay"], [class*="modal"], [id$="Overlay"], [id$="Modal"], [role="dialog"], [aria-modal="true"]');
  const open = [...candidates].find(el => {
    const cs = getComputedStyle(el);
    return cs.position === 'fixed' && cs.display !== 'none' && cs.visibility !== 'hidden' &&
      cs.pointerEvents !== 'none' && Number(cs.opacity) > 0.01 && el.getClientRects().length > 0;
  });
  return open ? `modal:${open.id || open.className}` : null;
}

// Every media file of the open source, whatever folder is showing. In card folder view
// enterFolderView() narrows currentFiles to the visible folder but keeps selectedFiles,
// so the selection may span folders; the whole card lives in currentFolderTree.
function _companionSourceFiles() {
  return (_folderNavMode === 'tree' && currentFolderTree) ? collectFilesRecursive(currentFolderTree) : currentFiles;
}

async function _companionOpenSource(req) {
  if (!req || req.type !== 'memory-card' || typeof req.path !== 'string' || !req.path) return { ok: false, reason: 'invalid' };
  const label = typeof req.label === 'string' && req.label ? req.label : null;
  const selectPaths = Array.isArray(req.selectPaths)
    ? req.selectPaths.filter(p => typeof p === 'string').slice(0, COMPANION_MAX_SELECT_PATHS)
    : null;

  const busy = _companionBusyReason();
  if (busy) return { ok: false, reason: 'busy', detail: busy };
  // Never discard the operator's grouping/assignments.
  if (ImportSession.hasAssignments()) return { ok: false, reason: 'workspace-in-use' };
  const workspaceVisible = document.getElementById('workspace')?.classList.contains('visible');
  const sameSourceOpen = workspaceVisible && activeSource?.path === req.path;
  if (!sameSourceOpen && workspaceVisible && selectedFiles.size > 0) return { ok: false, reason: 'workspace-in-use' };

  if (!sameSourceOpen) {
    _setActiveSource({ type: 'memory-card', name: label || req.path, path: req.path });
    await selectSource({ type: 'memory-card', path: req.path, label });
    const opened = activeSource?.path === req.path && document.getElementById('workspace')?.classList.contains('visible');
    if (!opened) return { ok: false, reason: 'open-failed' };
  }

  if (!selectPaths) return { ok: true, selected: 0 };
  const wanted = new Set(selectPaths);
  const paths = _companionSourceFiles().map(f => f.path).filter(p => wanted.has(p));
  // An existing selection is the operator's work in progress: never replace it silently.
  // (Asking again for exactly the same files is not a change.)
  if (selectedFiles.size > 0) {
    const same = selectedFiles.size === paths.length && paths.every(p => selectedFiles.has(p));
    return same ? { ok: true, selected: paths.length } : { ok: false, reason: 'workspace-in-use' };
  }
  _selectionAnchor = null;
  paths.forEach(p => selectedFiles.add(p));
  syncAllTiles();
  requestThumbsForPaths(paths);
  updateSelectionBar();
  updateSteps();
  return { ok: true, selected: paths.length };
}

function _registerCompanionHandoff() {
  if (!window.api.onCompanionOpenSource) return;
  window.api.onCompanionOpenSource(async (req) => {
    const requestId = req && req.requestId;
    // One handoff at a time, even if main ever sent a second request.
    if (_companionHandoffRunning) {
      window.api.companionOpenSourceResult(requestId, { ok: false, reason: 'handoff-in-progress' });
      return;
    }
    _companionHandoffRunning = true;
    // Acknowledge now and keep a heartbeat while the card is opening, so main can tell
    // a slow scan (still pending) from a workspace that stopped responding.
    window.api.companionOpenSourceProgress(requestId);
    const heartbeat = setInterval(() => window.api.companionOpenSourceProgress(requestId), COMPANION_HEARTBEAT_MS);
    let result;
    try {
      result = await _companionOpenSource(req);
    } catch (err) {
      console.error('[companion handoff] failed:', err);
      result = { ok: false, reason: 'error' };
    } finally {
      clearInterval(heartbeat);
      _companionHandoffRunning = false;
    }
    window.api.companionOpenSourceResult(requestId, result);
  });
  // AI-FEAT-064 EQI-1: Event Dump imports / event picker requests from the companion, and the
  // active-event report it shows.
  if (typeof EventDumpImport !== 'undefined') EventDumpImport.init();
  window.api.companionWorkspaceReady();
}

document.getElementById('changeDriveBtn').addEventListener('click', () => {
  if (window.DumpSortMode && DumpSortMode.busy) { showMessage('A Sort Dump move is running. Wait for it to finish.', 6000); return; }
  hideSourceScanState();
  resetWorkspaceState();
  hasSelectedDrive = false;
  isLoadingFiles   = false;
  currentFolder    = null;
  _folderNavMode   = 'tree';
  fileLoadRequestId++;
  activeDrive = null; activeFolderPath = null; activeSource = null;
  expandedFolders.clear(); dcimChildrenCache = []; cachedDcimPath = null;
  selectedFiles.clear(); currentFiles = []; lastClickedPath = null; _selectionAnchor = null; _prevFocusPath = null; tileMap = new Map();
  resetViewCache();
  document.getElementById('workspace').classList.remove('visible');
  document.getElementById('step1Panel').style.display = '';
  updateSteps(); updateSelectionBar();
  _updateContextBar();
  renderHome();
});

function showSourceScanState(label) {
  const el  = document.getElementById('sourceScanState');
  const sub = document.getElementById('scanSubtitle');
  if (!el) return;
  if (sub) sub.textContent = label ? `Scanning ${label}` : 'Preparing media list';
  el.classList.remove('hidden');
}

function hideSourceScanState() {
  const el = document.getElementById('sourceScanState');
  if (el) el.classList.add('hidden');
}

/**
 * resetAppState — called after eject or device disconnect.
 * Clears all drive/file state and returns UI to the landing screen.
 * Pass { preserveEvent: true } to keep the active event selection intact
 * (used after post-import eject and unexpected disconnect).
 */
function resetAppState({ preserveEvent = false } = {}) {
  hideSourceScanState();
  closePreview();
  _csqEligibleFiles = null;
  _csqSourceRoot    = null;
  hasSelectedDrive  = false;
  isLoadingFiles    = false;
  currentFolder     = null;
  _folderNavMode    = 'tree';
  fileLoadRequestId++;   // invalidate any in-flight file loads

  activeDrive      = null;
  activeFolderPath = null;
  activeSource     = null;
  lastClickedPath  = null;
  _selectionAnchor = null;
  _prevFocusPath   = null;
  importRunning    = false;
  _notifyCommandLayer();
  isShuttingDown   = false;  // cleared last — safe to accept a new card
  expandedFolders.clear(); dcimChildrenCache = []; cachedDcimPath = null;

  selectedFiles.clear();
  currentFiles = [];
  destFileCache = new Map();
  resetViewCache();
  ImportSession.reset();   // eject / disconnect / reset — the source session ends here
  renderGroupPanel();

  // Clear tileMap and disconnect observer
  tileMap = new Map();
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }
  resetThumbLoadState();

  // Clear DOM
  const fileGrid = document.getElementById('fileGrid');
  fileGrid.onscroll = null;
  fileGrid.className = '';
  fileGrid.innerHTML = '';

  document.getElementById('folderList').innerHTML = '';
  const _bc0 = document.getElementById('breadcrumb'); if (_bc0) _bc0.textContent = '';

  // Hide workspace + event modal, show landing screen
  document.getElementById('workspace').classList.remove('visible');
  EventMgmt.close();
  if (!preserveEvent) EventCreator.resetSelection();
  document.getElementById('step1Panel').style.display = '';
  setRailMode('card');

  updateSteps();
  updateSelectionBar();
  _updateContextBar();
  renderHome();
}

/**
 * _performEject(mountpoint) — shared eject mechanism.
 * Stops all thumbnail I/O, waits for file handles to flush, calls the OS
 * unmount, shows the confirmation modal, and resolves after the user clicks OK.
 * The caller is responsible for resetting UI state after this resolves.
 */
async function _performEject(mountpoint) {
  // ── Phase 1: stop all thumbnail I/O immediately ───────────────
  // Set the flag first so drainThumbQueue and requestThumbForImage
  // both return early from this point forward.
  isShuttingDown = true;

  // Disconnect the observer — no more intersection callbacks
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }

  // Drain pending queue and freeze active-load counter.
  // In-flight IPC calls will resolve/reject naturally but their
  // .finally() drainThumbQueue() is now gated and will no-op.
  pendingThumbQueue = [];
  activeLoads = 0;

  // Clear any scheduled drain timers
  if (thumbDrainTimer) { clearTimeout(thumbDrainTimer); thumbDrainTimer = null; }
  if (scrollIdleTimer)  { clearTimeout(scrollIdleTimer);  scrollIdleTimer = null; }

  // ── Phase 2: wait for OS to flush any open file handles ───────
  // 300 ms is enough for in-flight sharp/exifr operations to
  // finish and close their descriptors before the unmount call.
  await new Promise(resolve => setTimeout(resolve, 300));

  // ── Phase 3: eject ────────────────────────────────────────────
  let ejected = false;
  try {
    await window.api.ejectDrive(mountpoint);
    ejected = true;
  } catch {
    ejected = false;
  }

  // ── Phase 4: show confirmation modal, wait for user to dismiss ─
  // Show a confirmation modal before resetting UI. Previously a 4-second
  // toast in the footer was routinely missed because the UI jumped back to
  // the drive-list screen at the same moment. Reset only AFTER the user
  // clicks OK.
  const overlay = document.getElementById('ejectOverlay');
  const modal   = document.getElementById('ejectModal');
  const icon    = document.getElementById('ejectIcon');
  const title   = document.getElementById('ejectTitle');
  const msg     = document.getElementById('ejectMessage');
  const okBtn   = document.getElementById('ejectOkBtn');

  if (modal) modal.classList.toggle('eject-failure', !ejected);
  if (icon)  icon.innerHTML    = ejected ? SVG.checkCircle : SVG.warnCircle;
  if (title) title.textContent = ejected ? 'Card safely ejected' : 'Eject failed';
  if (msg)   msg.textContent   = ejected
    ? 'You can now safely remove the card from your computer.'
    : 'The card could not be unmounted. Please close any open files and try again, or remove it manually.';

  await new Promise(resolve => {
    const done = () => {
      if (overlay) overlay.classList.remove('visible');
      if (okBtn)   okBtn.removeEventListener('click', done);
      document.removeEventListener('keydown', onKey);
      resolve();
    };
    const onKey = (e) => { if (e.key === 'Enter' || e.key === 'Escape') done(); };
    if (okBtn)   okBtn.addEventListener('click', done);
    document.addEventListener('keydown', onKey);
    if (overlay) overlay.classList.add('visible');
    if (okBtn)   okBtn.focus();
  });
}

document.getElementById('ejectBtn').addEventListener('click', async () => {
  if (!activeDrive || isShuttingDown) return;
  const mountpoint = activeDrive.mountpoint;
  await _performEject(mountpoint);
  resetAppState();  // clears isShuttingDown as its last step
  try { await window.api.getDrives(); } catch {}
});

// ════════════════════════════════════════════════════════════════
// FOLDER SIDEBAR
// ════════════════════════════════════════════════════════════════

// Sidebar SVG icon constants — 14×14px, stroke-based, currentColor, matches toolbar system
const _SVG_CHEVRON_DOWN  = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
const _SVG_CHEVRON_RIGHT = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`;
const _SVG_FOLDER        = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
const _SVG_SD_CARD       = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7 2h11v20H4V8z"/><path d="M9 14v5M12 14v5M15 14v5"/></svg>`;
const _SVG_HDD           = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="17" cy="12" r="1.5"/></svg>`;
const _SVG_LEAF_DOT      = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>`;
const _SVG_FOLDER_LG     = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
const _SVG_SEARCH_LG     = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;
const _SVG_CLOCK_SM      = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`;
const _SVG_CHECK_XS      = `<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><polyline points="1.5 6 4.5 9 10.5 3"/></svg>`;
const _SVG_SECT_RAW      = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 23v-3M15 23v-3M1 9h3M1 15h3M23 9h-3M23 15h-3"/></svg>`;
const _SVG_SECT_PHOTO    = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`;
const _SVG_SECT_VIDEO    = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;

// Returns the source-type-specific icon for root nodes.
function getSourceIcon(sourceType) {
  switch (sourceType) {
    case 'memory-card':    return _SVG_SD_CARD;
    case 'external-drive': return _SVG_HDD;
    case 'local-folder':   return _SVG_FOLDER;
    default:               return _SVG_FOLDER;
  }
}

// Node-aware icon: root reflects source type, every child node is always a folder.
function getNodeIcon(node, sourceType) {
  return node.isRoot ? getSourceIcon(sourceType) : _SVG_FOLDER;
}

function renderFolders(folders, dcimPath) {
  const list = document.getElementById('folderList');

  // --- Path A: legacy flat-array shape (pre-Commit-6 callers) ---
  // Kept for backward compat in case any pre-tree code path reaches here.
  if (Array.isArray(folders)) {
    if (!cachedDcimPath || activeFolderPath === dcimPath) {
      if (!cachedDcimPath) expandedFolders.add(dcimPath);
      dcimChildrenCache = folders;
      cachedDcimPath    = dcimPath;
    }
    const isExpanded = expandedFolders.has(dcimPath);
    const childrenHtml = isExpanded
      ? dcimChildrenCache.map(f => `
          <div class="folder-item folder-child${activeFolderPath === f.path ? ' active' : ''}"
               data-path="${escapeHtml(f.path)}">
            <span class="fi-toggle" style="opacity:0;pointer-events:none">${_SVG_LEAF_DOT}</span>
            <span class="fi-icon">${_SVG_FOLDER}</span>
            <span class="fi-name">${escapeHtml(f.name)}</span>
          </div>`).join('')
      : '';
    list.innerHTML = `
      <div class="folder-item folder-root${activeFolderPath === dcimPath ? ' active' : ''}"
           data-path="${escapeHtml(dcimPath)}">
        <span class="fi-toggle">${isExpanded ? _SVG_CHEVRON_DOWN : _SVG_CHEVRON_RIGHT}</span>
        <span class="fi-icon">${getNodeIcon({ isRoot: true }, activeSource?.type)}</span>
        <span class="fi-name">${escapeHtml(cardDisplayName(dcimPath))}</span>
      </div>
      ${childrenHtml}`;
    wireFolderListClicks(list, { treeMode: false, dcimPath });
    return;
  }

  // --- Path B: tree-mode (Commit 11b) ---
  // folders is the currentFolderTree object {name, path, children, files}.
  const tree = folders;
  if (!tree || typeof tree !== 'object') {
    list.innerHTML = '';
    return;
  }
  // Auto-expand root on first render.
  if (!expandedFolders.has(tree.path)) expandedFolders.add(tree.path);

  const rootName = cardDisplayName(tree.path) || tree.name || 'Card';
  const active   = (currentFolderContext && currentFolderContext.path) || null;

  const rootHtml = `
    <div class="folder-item folder-root${active === tree.path || currentFolderContext.isRoot ? ' active' : ''}"
         data-path="${escapeHtml(tree.path)}">
      <span class="fi-toggle">${expandedFolders.has(tree.path) ? _SVG_CHEVRON_DOWN : _SVG_CHEVRON_RIGHT}</span>
      <span class="fi-icon">${getNodeIcon({ isRoot: true }, activeSource?.type)}</span>
      <span class="fi-name">${escapeHtml(rootName)}</span>
    </div>`;

  const childrenHtml = expandedFolders.has(tree.path)
    ? tree.children.map(c => renderTreeNodeRecursive(c, 1, active)).join('')
    : '';

  list.innerHTML = rootHtml + childrenHtml;
  wireFolderListClicks(list, { treeMode: true, dcimPath: tree.path });

  requestAnimationFrame(() => {
    const activeEl = list.querySelector('.folder-item.active');
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

// Recursively render one tree node and its expanded descendants.
function renderTreeNodeRecursive(node, depth, activePath) {
  const hasChildren = node.children && node.children.length > 0;
  const isExpanded  = expandedFolders.has(node.path);
  const isActive    = activePath === node.path;
  const indent     = 8 + depth * 14;
  const toggleSvg  = hasChildren ? (isExpanded ? _SVG_CHEVRON_DOWN : _SVG_CHEVRON_RIGHT) : _SVG_LEAF_DOT;
  const toggleAttr = hasChildren ? '' : ' style="opacity:0;pointer-events:none"';
  const html = `
    <div class="folder-item folder-child${isActive ? ' active' : ''}"
         data-path="${escapeHtml(node.path)}"
         style="padding-left:${indent}px">
      <span class="fi-toggle"${toggleAttr}>${toggleSvg}</span>
      <span class="fi-icon">${_SVG_FOLDER}</span>
      <span class="fi-name">${escapeHtml(node.name)}</span>
    </div>`;
  const kids = (hasChildren && isExpanded)
    ? node.children.map(c => renderTreeNodeRecursive(c, depth + 1, activePath)).join('')
    : '';
  return html + kids;
}

// Derive a human-friendly name for the drive root from its path.
// /Volumes/EOS_DIGITAL -> EOS_DIGITAL
// C:\ -> C:
function cardDisplayName(p) {
  if (!p) return '';
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

// Shared click wiring for the sidebar. Called after every innerHTML rewrite.
function wireFolderListClicks(list, opts) {
  // Toggle chevrons (expand/collapse) without navigating.
  list.querySelectorAll('.fi-toggle').forEach(t => {
    t.addEventListener('click', e => {
      e.stopPropagation();
      const item = t.closest('.folder-item');
      if (!item) return;
      const p = item.dataset.path;
      if (!p) return;
      if (expandedFolders.has(p)) expandedFolders.delete(p);
      else                         expandedFolders.add(p);
      // Re-render the sidebar. In tree mode we pass the tree; in flat mode the cached array.
      if (opts.treeMode) renderFolders(currentFolderTree, opts.dcimPath);
      else               renderFolders(dcimChildrenCache, opts.dcimPath);
    });
  });

  // Row clicks navigate.
  list.querySelectorAll('.folder-item').forEach(item => {
    item.addEventListener('click', () => {
      if (!activeSource) return;
      const p = item.dataset.path;
      if (!p) return;
      if (opts.treeMode) {
        if (p === opts.dcimPath) {
          // Root click.
          if (_folderNavMode === 'scan') {
            if (activeSource?.type === 'local-folder') {
              // Local folder: re-show root's direct media when root label clicked.
              browseFolderDirect(p);
            } else {
              // External drive: return to "Select a folder" prompt.
              currentFolderContext = { path: null, files: [], isRoot: true, isLeaf: false };
              currentFiles = [];
              const sidebar = document.getElementById('sidebar');
              if (sidebar) sidebar.style.display = '';
              renderCurrentView();
            }
          } else {
            exitToFolderRoot();
          }
        } else if (_folderNavMode === 'scan') {
          if (viewModeType === 'media') {
            // Media view active: recursively load the newly selected folder.
            // _startMediaScan handles sidebar highlight, breadcrumb, context, and loading state.
            _startMediaScan(p);
          } else {
            // Folder view: NON-RECURSIVE direct listing of selected folder.
            // browseFolderDirect uses files:getDirect (readDirectory) — immediate children only.
            browseFolderDirect(p);
          }
        } else {
          // Memory card: pure in-memory navigation from pre-built tree.
          enterFolderView(p);
        }
      } else {
        // Legacy flat-list mode: IPC rescan.
        browseFolder(activeSource.path, p);
      }
    });
  });
}

// ════════════════════════════════════════════════════════════════
// SORT
// ════════════════════════════════════════════════════════════════
// Missing/invalid modifiedAt must never reach Date subtraction as NaN — a NaN-returning
// comparator has unspecified/unstable behavior per spec, scattering files unpredictably
// instead of just placing them consistently. Treat it as epoch 0 (sorts oldest/first in
// ascending order), the same fallback QMZ's own _qmzGroupByTime already uses for capturedAt.
function _validTimeOrEpoch(v) {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isFinite(t) ? t : 0;
}
function sortGroup(files) {
  const copy = [...files];
  copy.sort((a, b) => {
    let cmp = 0;
    if (sortKey === 'date') {
      // EQI-3.2 hotfix: capture chronology (EXIF DateTimeOriginal …), never the filesystem
      // modification time. Files without a capture date sort after the dated ones in either
      // direction; ties break on the name. The comparator applies the direction itself.
      return CaptureTime.compare(a, b, sortDir);
    }
    else if (sortKey === 'size') cmp = (a.size ?? 0) - (b.size ?? 0);
    else                         cmp = a.name.localeCompare(b.name, undefined, { sensitivity:'base' });
    return sortDir === 'asc' ? cmp : -cmp;
  });
  return copy;
}

function updateSortButtons() {
  document.querySelectorAll('.sort-btn').forEach(btn => {
    const active = btn.dataset.sort === sortKey;
    btn.classList.toggle('sort-active', active);
    const arrow = btn.querySelector('.sort-arrow');
    if (arrow) arrow.textContent = active ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
  });
}

document.querySelectorAll('.sort-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.sort;
    if (sortKey === key) {
      sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      sortKey = key;
      // "name" sorts A→Z by default; "date" defaults to ascending too (oldest capture
      // first — Part B); "size" is unchanged (largest first by default).
      sortDir = (key === 'name' || key === 'date') ? 'asc' : 'desc';
    }
    updateSortButtons();
    resetViewCache();
    if (currentFiles.length) renderFileArea(currentFiles);  // legitimate re-render
  });
});

// ════════════════════════════════════════════════════════════════

// ????????????????????????????????????????????????????????????????
// MEDIA / FOLDER VIEW TOGGLE  (Commit 8/14)
// ????????????????????????????????????????????????????????????????
// Flips between the flat media list and the folder-tree view.
// Calls renderCurrentView() which dispatches based on viewModeType.
// In Commit 8 this function is a stub that falls back to renderFileArea;
// Commit 9 implements real dispatch; Commits 10-11 add folder view content.

// Folder-nav chrome (back-bar + sidebar) as dictated by the current view mode. Extracted
// verbatim from renderCurrentView() so Tag Refinement can restore it without a full render.
function _syncNavChrome() {
  // Commit 11 (v0.6.0): show folder-view back-bar only when inside a folder.
  const backBar = document.getElementById('folderBackBar');
  const insideFolder = (viewModeType === 'folder') && !currentFolderContext.isRoot;
  if (backBar) {
    backBar.style.display = insideFolder ? 'flex' : 'none';
    if (insideFolder) {
      const pathEl = document.getElementById('folderBackPath');
      if (pathEl) pathEl.textContent = currentFolderContext.path || '';
    }
  }

  // Commit 11b: sidebar is only useful in Folder view. Hide it in Media view
  // so users understand the flat list is the whole card. Show it in Folder view
  // as the primary navigation surface.
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.style.display = (viewModeType === 'folder') ? '' : 'none';
}

// True while the refinement chrome (hidden sidebar/back-bar, banner) is on screen.
let _refinementChromeApplied = false;

/**
 * Refinement mode hides the folder-nav chrome and shows a banner. When the mode is torn
 * down by TagRefinementManager.reset() (source / drive / event / workspace change) rather
 * than by Done, nothing re-renders the normal chrome — so the banner would linger and the
 * sidebar stay hidden. Called wherever reset() is followed by a re-render of the panel, and
 * from resetWorkspaceState(); each of those paths re-renders the file area itself, so only
 * the chrome needs restoring here (no grid re-render).
 */
function _healRefinementChrome() {
  if (!_refinementChromeApplied || TagRefinementManager.isActive()) return;
  _refinementChromeApplied = false;
  _updateRefinementBanner();
  _syncNavChrome();
}

function renderCurrentView() {
  // Always in sync with TagRefinementManager.isActive() — shows/hides/updates itself,
  // so every renderCurrentView() call path (enter, exit, validity-guard force-exit)
  // gets the banner right without needing a separate call at each of those sites.
  _updateRefinementBanner();

  // Tag Refinement mode: bypass the folder/media dispatch entirely and always show a
  // flat, group-filtered grid — hide folder-nav chrome so it can't be used to escape
  // the filter while refining (edge case: view/sort/folder changes must never reveal
  // another group's files during refinement).
  if (TagRefinementManager.isActive()) {
    _refinementChromeApplied = true;
    const backBarEl = document.getElementById('folderBackBar');
    if (backBarEl) backBarEl.style.display = 'none';
    const sidebarEl = document.getElementById('sidebar');
    if (sidebarEl) sidebarEl.style.display = 'none';
    renderFileArea(getVisibleFiles());
    return;
  }

  _refinementChromeApplied = false;
  _syncNavChrome();

  // Commit 9 (v0.6.0): dispatch based on viewModeType.
  if (viewModeType === 'media') {
    renderFileArea(currentFiles);
    return;
  }

  // Folder view.
  if (currentFolderContext.isRoot) {
    renderFolderOnly();
    return;
  }

  // Commit 11d: strict leaf-only render. Intermediate folders (with subfolders)
  // show the same instruction panel; only leaves show files. This forces the
  // sidebar drill-down so users always know which specific folder the media
  // lives in.
  if (!currentFolderContext.isLeaf) {
    renderFolderOnly();
    return;
  }

  // Leaf folder: render its files through the existing pipeline.
  // In scan-mode, show the folder-specific empty message rather than the generic
  // renderFileArea one so it matches the message shown by browseFolderDirect.
  if (_folderNavMode === 'scan' && currentFolderContext.files.length === 0) {
    const _a = document.getElementById('fileGrid');
    if (_a) {
      _a.onscroll = null;
      _a.className = '';
      _a.innerHTML =
          `<div class="panel-state">`
        + `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
        + `<span>No media directly in this folder. Select a subfolder.</span>`
        + `</div>`;
    }
    updateSelectionBar();
    return;
  }
  renderFileArea(currentFolderContext.files);
}

// Commit 11 (v0.6.0): navigate into a folder node from the pre-built tree.
// Pure in-memory nav; no file I/O, no IPC, no re-scan.
// The node argument can be a folder node from currentFolderTree, or a path string
// that will be looked up inside currentFolderTree.
function enterFolderView(folderPath) {
  if (!currentFolderTree) return;

  // Locate the node by path (DFS over the cached tree).
  const target = findNodeByPath(currentFolderTree, folderPath);
  if (!target) return;

  // Gather every file under this node, sorted newest-first to match Media View ordering.
  const files = collectFilesRecursive(target);
  files.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));

  const isLeaf = !target.children || target.children.length === 0;
  currentFolderContext = {
    path:   target.path,
    files:  files,
    isRoot: false,
    isLeaf: isLeaf,
  };
  // Ensure renderFileArea's empty-state check passes.
  currentFolder = target.path;
  currentFiles  = files;
  // Clear any cached pairing/timeline view so sort applies cleanly to new scope.
  resetViewCache();
  // Reset scroll and re-render through the dispatcher.
  const area = document.getElementById('fileGrid');
  if (area) area.scrollTop = 0;
  // Commit 12b: refresh sidebar so the newly-active folder row gets the blue highlight.
  if (currentFolderTree) renderFolders(currentFolderTree, currentFolderTree.path);
  renderCurrentView();
  updateSteps();
}

function exitToFolderRoot() {
  currentFolderContext = { path: null, files: [], isRoot: true, isLeaf: false };
  // When returning to folder root, currentFiles must NOT stay scoped to the
  // subfolder. Restore the whole-card file list from... wait, we don't keep
  // that separately. Recompute from the tree.
  if (currentFolderTree) {
    currentFiles = collectFilesRecursive(currentFolderTree);
    currentFiles.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
  }
  currentFolder = currentFolderTree ? currentFolderTree.path : null;
  resetViewCache();
  // Commit 12b: refresh sidebar so active-row highlight is cleared.
  if (currentFolderTree) renderFolders(currentFolderTree, currentFolderTree.path);
  renderCurrentView();
  updateSteps();
}

// Pure helper: DFS the tree looking for a node whose path matches.
function findNodeByPath(node, targetPath) {
  if (!node) return null;
  if (node.path === targetPath) return node;
  if (!node.children) return null;
  for (const c of node.children) {
    const found = findNodeByPath(c, targetPath);
    if (found) return found;
  }
  return null;
}

// Pure helper: flatten all files in a subtree.
function collectFilesRecursive(node) {
  const out = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (n.files) out.push(...n.files);
    if (n.children) {
      for (const c of n.children) stack.push(c);
    }
  }
  return out;
}

// Commit 10 (v0.6.0): recursively count files (with type breakdown) under a tree node.
// Pure function; no DOM, no I/O. Used for the folder-tile summary labels.
function folderCounts(node) {
  if (!node) return { total: 0, raw: 0, photo: 0, video: 0 };
  let total = 0, raw = 0, photo = 0, video = 0;
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (n.files) {
      for (const f of n.files) {
        total++;
        if      (f.type === 'raw')   raw++;
        else if (f.type === 'photo') photo++;
        else if (f.type === 'video') video++;
      }
    }
    if (n.children) {
      for (const c of n.children) stack.push(c);
    }
  }
  return { total, raw, photo, video };
}

// Commit 11c (v0.6.0): folder-view root state.
// Navigation happens exclusively through the sidebar tree; the right side
// never shows clickable folder cards. When no folder is selected, show an
// instruction panel pointing users to the sidebar.
function renderFolderOnly() {
  const area = document.getElementById('fileGrid');
  if (!area) return;
  area.onscroll = null;
  area.className = '';

  if (!currentFolderTree) {
    area.innerHTML = `<div class="panel-state"><span class="state-icon">${_SVG_FOLDER_LG}</span><span>No card loaded</span></div>`;
    updateSelectionBar();
    return;
  }

  area.innerHTML =
      `<div class="panel-state">`
    +   `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
    +   `<span>Pick a folder from the left to view its files</span>`
    +   `<span style="font-size:0.75rem;opacity:0.55;margin-top:4px">Drill into a folder to see its media</span>`
    + `</div>`;
  updateSelectionBar();
}

document.getElementById('viewMediaBtn').addEventListener('click', () => {
  if (viewModeType === 'media') return;
  viewModeType = 'media';
  document.getElementById('viewMediaBtn').classList.add('view-active');
  document.getElementById('viewFolderBtn').classList.remove('view-active');
  // Commit 14: reset scroll on view toggle so the user doesn't land mid-list.
  const fg = document.getElementById('fileGrid');
  if (fg) fg.scrollTop = 0;
  if (_folderNavMode === 'scan') {
    // Scan mode: recursively aggregate media from the selected folder.
    _startMediaScan(currentFolderContext.path);
  } else {
    renderCurrentView();
  }
  syncViewToggles();
});

document.getElementById('viewFolderBtn').addEventListener('click', () => {
  if (viewModeType === 'folder') return;
  viewModeType = 'folder';
  document.getElementById('viewFolderBtn').classList.add('view-active');
  document.getElementById('viewMediaBtn').classList.remove('view-active');
  // Commit 14: reset scroll on view toggle so the user doesn't land mid-list.
  const fg = document.getElementById('fileGrid');
  if (fg) fg.scrollTop = 0;
  if (_folderNavMode === 'scan') {
    // Invalidate any in-flight _startMediaScan so it cannot overwrite Folder view
    // even if the view guard races (belt-and-suspenders alongside the view guard).
    fileLoadRequestId++;
    // Restore direct-listing state so sort/selection operates on direct files.
    currentFiles = currentFolderContext.files || [];
    // Clear stale selection from Media view — selected paths may not exist in the
    // direct-only listing that Folder view is about to render.
    selectedFiles.clear(); lastClickedPath = null; _selectionAnchor = null; _prevFocusPath = null;
  }
  renderCurrentView();
  syncViewToggles();
});
// Commit 11 (v0.6.0): back-button for folder-view drill-down.
(function wireFolderBackButton() {
  const btn = document.getElementById('folderBackBtn');
  if (btn) btn.addEventListener('click', () => exitToFolderRoot());
})();


// VIEW MODE TOGGLE
// ════════════════════════════════════════════════════════════════
document.getElementById('viewIconBtn').addEventListener('click', () => {
  if (viewMode === 'icon') return;  // no-op if already in icon mode
  viewMode = 'icon';
  document.getElementById('viewIconBtn').classList.add('view-active');
  document.getElementById('viewListBtn').classList.remove('view-active');
  if (currentFiles.length) renderFileArea(currentFiles);  // legitimate re-render
  syncViewToggles();
});
document.getElementById('viewListBtn').addEventListener('click', () => {
  if (viewMode === 'list') return;  // no-op if already in list mode
  viewMode = 'list';
  document.getElementById('viewListBtn').classList.add('view-active');
  document.getElementById('viewIconBtn').classList.remove('view-active');
  if (currentFiles.length) renderFileArea(currentFiles);  // legitimate re-render
  syncViewToggles();
});


document.getElementById('timelineViewBtn').addEventListener('click', () => {
  timelineMode = !timelineMode;
  document.getElementById('timelineViewBtn').classList.toggle('view-active', timelineMode);
  resetViewCache();
  if (currentFiles.length) renderFileArea(currentFiles);
  syncViewToggles();
});

document.getElementById('pairToggle').addEventListener('change', e => {
  pairingEnabled = e.target.checked;
  resetViewCache();
  if (currentFiles.length) renderFileArea(currentFiles);
});

// Media/Folder toggle: unchecked = Media (left/default), checked = Folder (right)
document.getElementById('mediaFolderSwitch').addEventListener('change', e => {
  if (_syncingToggles) return;
  if (e.target.checked) document.getElementById('viewFolderBtn').click();
  else document.getElementById('viewMediaBtn').click();
});

// Grid/List toggle: unchecked = Grid (left/default), checked = List (right)
// Inlined directly — avoids relying on hidden button .click() dispatch.
document.getElementById('gridListSwitch').addEventListener('change', e => {
  if (_syncingToggles) return;
  const next = e.target.checked ? 'list' : 'icon';
  if (viewMode === next) return;
  viewMode = next;
  if (currentFiles.length) renderFileArea(currentFiles);
  syncViewToggles();
});

// Timeline toggle switch — proxies to the hidden timelineViewBtn
document.getElementById('timelineSwitch').addEventListener('change', () => {
  if (_syncingToggles) return;
  document.getElementById('timelineViewBtn').click();
});

// Syncs toggle switch checked states to match current JS state variables.
// Called after any programmatic view change so UI never drifts.
// Convention: unchecked = left option, checked = right option.
function syncViewToggles() {
  _syncingToggles = true;
  const mf = document.getElementById('mediaFolderSwitch');
  const gl = document.getElementById('gridListSwitch');
  const tl = document.getElementById('timelineSwitch');
  if (mf) mf.checked = (viewModeType === 'folder');
  if (gl) gl.checked = (viewMode === 'list');
  if (tl) tl.checked = timelineMode;
  _syncingToggles = false;
}

// ════════════════════════════════════════════════════════════════
// RENDER FILE AREA
// Called ONLY on: folder change, sort change, view change, initial load.
// NEVER called on: scroll, selection toggle, dest change, post-import.
// ════════════════════════════════════════════════════════════════
// EQI-3.2 hotfix: once the capture times of the shown files are read, a date sort / timeline is rebuilt
// once — only while that same file list is still on screen, and never clearing a status-bar message
// (the re-render refreshes the selection count, which would otherwise blank e.g. "Sort Dump was closed").
let _lastSortSig = null;
function _captureSortSig(sorted) {
  return sorted.map(f => timelineMode ? `${f.path}|${CaptureTime.groupKey(f)}` : f.path).join('\n');
}
function _resortAfterCaptureTimes(files) {
  if (files !== currentFiles || (sortKey !== 'date' && !timelineMode)) return;
  const ws = document.getElementById('workspace');
  if (!ws || !ws.classList.contains('visible')) return;
  // Labels are already updated in place; rebuild only when the order or timeline grouping changed.
  if (_lastSortSig !== null && _captureSortSig(sortGroup(files)) === _lastSortSig) return;
  const area = document.getElementById('fileGrid');
  const status = document.getElementById('statusMessage');
  const msg = status ? status.textContent : '';
  const top = area ? area.scrollTop : 0;
  resetViewCache();
  renderCurrentView();
  if (area) area.scrollTop = top;
  if (status && msg && !status.textContent) status.textContent = msg;
}

function renderFileArea(files) {
  if (!currentFiles) {
    console.error('renderFileArea called without files — aborting');
    return;
  }
  // Flush the pending queue FIRST — before the session counter advances and
  // before resetThumbLoadState() runs. Truncating in-place (length = 0) rather
  // than replacing the reference means any drainThumbQueue() call that fires
  // synchronously on this turn of the event loop sees an empty queue immediately.
  pendingThumbQueue.length = 0;

  // Advance the session counter FIRST. Any thumbnail closure that captured an
  // older value will see the mismatch after its await and silently exit.
  renderSessionId++;
  const currentSession = renderSessionId;

  // EQI-3.2 hotfix: read the original capture times in the background (labels update in place);
  // once all are read, a date sort or timeline is rebuilt once, keeping the scroll position.
  CaptureTime.ensure(currentFiles, _resortAfterCaptureTimes);

  const area = document.getElementById('fileGrid');
  area.onscroll = null;

  // Always clear tileMap before rebuilding
  tileMap = new Map();

  // Disconnect previous observer — ensures never more than one instance alive
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }

  // Reset queued thumbnail work — in-flight IPCs remain counted until they finish
  resetThumbLoadState();

  if (currentFolder === null) {
    area.className = '';
    area.innerHTML = `<div class="panel-state"><span class="state-icon">${_SVG_FOLDER_LG}</span><span>Select a folder to begin</span><span style="font-size:0.75rem;opacity:0.6">Choose DCIM or a subfolder from the left panel</span></div>`;
    updateSelectionBar();
    return;
  }
  if (!files.length) {
    area.className = '';
    area.innerHTML = `<div class="panel-state"><span class="state-icon">${_SVG_SEARCH_LG}</span><span>No supported media files found in this folder</span></div>`;
    updateSelectionBar();
    return;
  }

  // Build HTML — all <img> have data-src, no src yet
  area.className = viewMode === 'list' ? 'file-area-list' : '';

  if (timelineMode) {
    area.innerHTML = buildTimelineHtml(prepareDisplayData(files));
  } else if (pairingEnabled) {
    area.innerHTML = buildFlatHtml(prepareDisplayData(files));
  } else {
    const sections = [
      { key:'raw',   label:'RAW Files',   icon:_SVG_SECT_RAW,   files: files.filter(f => f.type === 'raw')   },
      { key:'photo', label:'Image Files', icon:_SVG_SECT_PHOTO, files: files.filter(f => f.type === 'photo') },
      { key:'video', label:'Video Files', icon:_SVG_SECT_VIDEO, files: files.filter(f => f.type === 'video') },
    ].filter(s => s.files.length > 0);
    area.innerHTML = sections.map(s => buildSectionHtml(s)).join('');
  }

  // Patch 27: create observer BEFORE building tileMap, then do one combined pass

  // Create ONE IntersectionObserver scoped to #fileGrid.
  // root: area          — observe within the scroll container, not the full viewport
  // rootMargin: "200px" — preload near-visible images only
  // threshold: 0        — trigger on the first visible pixel
  thumbObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      entry.target.dataset.visible = entry.isIntersecting ? 'true' : 'false';
    });

    const visible = entries
      .filter(entry => entry.isIntersecting)
      .sort((a, b) => Math.abs(a.boundingClientRect.top) - Math.abs(b.boundingClientRect.top));

    if (visible.length && !isScrolling) {
      setTimeout(() => {
        if (isScrolling) return;
        visible.forEach(entry => requestThumbForImage(entry.target, false, currentSession));
      }, 0);
    }
  }, {
    root:       area,
    rootMargin: '200px',
    threshold:  0,
  });

  // Build tileMap + observe imgs in one combined pass (Patch 27)
  area.querySelectorAll('.file-tile').forEach(tile => {
    if (tile.dataset.path) tileMap.set(tile.dataset.path, tile);
    const img = tile.querySelector('img.thumb-img[data-file]');
    if (img && !img.dataset.observed) {
      img.dataset.observed = 'true';
      thumbObserver.observe(img);
    }
    if (img && selectedFiles.has(img.dataset.file)) requestThumbForImage(img, true, currentSession);
  });

  // Restore preview-focus ring after render (pv-focused not baked into HTML)
  if (lastClickedPath) {
    tileMap.get(lastClickedPath)?.classList.add('pv-focused');
    _prevFocusPath = lastClickedPath;
  }

  area.onscroll = handleFileGridScroll;

  // Note: NO per-tile addEventListener here.
  // ALL tile interaction is handled by the delegated listener below.

  // Patch 31: delegated error listener for image load failures
  area.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('thumb-img')) return;
    if (img.dataset.loaded === 'error') return;
    const accentHex = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#89b4fa';
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG_FALLBACK_PHOTO.replace(/currentColor/g, accentHex))}`;
    img.dataset.loaded = 'error';
    img.classList.add('thumb-error');
  }, true);

  updateSelectionBar();

  // ── Post-render thumbnail recovery ──────────────────────────────────────────
  // Two-pass approach to ensure no visible tile stays blank:
  //
  // Pass 1 (100 ms): IntersectionObserver fires its initial callbacks ~1 frame
  // after observe() is called, but drainThumbQueue may have been blocked by a
  // stale isScrolling flag carried from the previous folder navigation. Running
  // requestVisibleAndSelectedThumbs() here picks up everything the observer
  // flagged as visible before the first user interaction.
  //
  // Pass 2 (400 ms): By now the concurrency queue has had time to drain its
  // first batch. recoverStuckThumbs() rescans for tiles still in no-state or
  // 'retry' — catches anything that lost a race in pass 1 or was queued but
  // dropped due to a transient isScrolling block.
  setTimeout(() => {
    requestVisibleAndSelectedThumbs();
  }, 100);

  setTimeout(() => {
    recoverStuckThumbs();
    requestVisibleAndSelectedThumbs();
  }, 400);
}

// ════════════════════════════════════════════════════════════════
// SECTION + TILE HTML BUILDERS
// Pure string functions — no DOM queries, no listeners.
// ════════════════════════════════════════════════════════════════
function buildSectionHtml({ key, label, icon, files }) {
  const sorted    = sortGroup(files);
  const count     = sorted.length;
  const tilesHtml = viewMode === 'list' ? buildListRowsHtml(sorted) : buildIconTilesHtml(sorted);
  const collapsed = collapsedGroups[key];

  return `<div class="file-section" data-group="${key}">
    <div class="section-header" data-group="${key}">
      <span class="section-toggle" data-group="${key}">${collapsed ? SVG.chevronRight : SVG.chevronDown}</span>
      <span class="section-icon">${icon}</span>
      <span class="section-label">${label}</span>
      <span class="section-count">${count} file${count !== 1 ? 's' : ''}</span>
      <button class="sel-group-btn" data-group="${key}">Select All</button>
      <button class="desel-group-btn" data-group="${key}">Deselect All</button>
    </div>
    <div class="section-body${collapsed ? ' collapsed' : ''}">
      ${viewMode === 'list'
        ? `<table class="list-table"><thead><tr>
             <th class="lt-check"></th><th class="lt-thumb"></th>
             <th class="lt-name">Name</th><th class="lt-type">Type</th>
             <th class="lt-size">Size</th><th class="lt-date">Date</th>
           </tr></thead><tbody>${tilesHtml}</tbody></table>`
        : `<div class="icon-grid">${tilesHtml}</div>`}
    </div>
  </div>`;
}

// Tag Refinement — per-file badge state: null (default/inherited), 'refined'
// (explicit subset), or 'none' (explicitly no refinable tags). Mirrors the
// group-badge lookup pattern (GroupManager.getGroupForFile) so both the initial
// tile-template render and the incremental syncRefinementBadge() stay consistent.
// GroupManager/TagRefinementManager here are the FACADES — always the currently
// bound (Current Event) workspace's instances, which is correct: this is called
// only for files rendered in the current workspace's visible grid.
function _refinementBadgeState(filePath) {
  // Group-scoped override (multi-component) wins; otherwise the event-scoped one
  // (single-component, where files are not necessarily in any group). Two O(1) Map
  // lookups — never a DOM read.
  const g = GroupManager.getGroupForFile(filePath);
  const override = (g && TagRefinementManager.getOverride(g.uid, filePath))
    || TagRefinementManager.getOverride(TagRefinementManager.EVENT_SCOPE, filePath);
  if (!override) return null;
  return (override.eventTypes.length === 0 && override.additionalKeywords.length === 0) ? 'none' : 'refined';
}

function buildIconTilesHtml(files, enablePairing = false) {
  const _evCtx = _eventBadgeCtx();
  return files.map((file, i) => {
    const checked  = selectedFiles.has(file.path);
    const imported = isAlreadyImported(file);
    const ext      = fileExt(file.name);
    const extUp    = ext.slice(1).toUpperCase();
    const badgeCls = file.type === 'video' ? 'ext-video' : file.type === 'raw' ? 'ext-raw' : 'ext-photo';
    const base     = file.name.replace(/\.[^/.]+$/, '');
    let pairCls = '';
    if (enablePairing) {
      if (files[i + 1] && isSamePair(file, files[i + 1])) pairCls += ' pair-start';
      if (i > 0 && isSamePair(file, files[i - 1]))        pairCls += ' pair-linked';
    }
    const dumpNote     = window.DumpSortMode ? DumpSortMode.tileNote(file.path) : null;   // EQI-3: stayed in Dump
    const tileCls      = 'file-tile' + (checked ? ' selected' : '') + (imported ? ' already-imported' : '') + (dumpNote ? ' dump-refused' : '') + pairCls;
    const importedLabel = imported ? `<div class="file-imported-label">${_SVG_CHECK_XS}Imported</div>`
      : dumpNote ? `<div class="file-imported-label dump-refused-label" title="${escapeHtml(dumpNote)}">Stayed in Dump</div>` : '';
    const grp           = GroupManager.getGroupForFile(file.path);
    const grpBadge      = grp
      ? `<div class="file-group-badge" style="--group-color:${GroupManager.getGroupColor(GroupManager.getGroupIndex(grp.id))}">${grp.label}</div>`
      : '';
    const evBadge   = _eventBadgeHtmlIcon(file.path, _evCtx);

    return `<div class="${tileCls}" data-path="${escapeHtml(file.path)}" data-size="${file.size}" data-base="${escapeHtml(base)}" draggable="true">
      <input type="checkbox" ${checked ? 'checked' : ''} data-path="${escapeHtml(file.path)}" />
      ${importedLabel}
      <div class="file-thumb">${thumbHtml(file)}</div>
      <div class="file-meta">
        <div class="file-meta-row">
          <div class="file-meta-left">
            <div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
            <div class="file-details">
              <span class="file-ext-badge ${badgeCls}">${extUp}</span>
              <span class="file-size">${formatSize(file.size)}</span>
            </div>
            ${_captureDateHtml(file, 'div', 'file-date')}
          </div>
          <div class="file-meta-right">${evBadge}${grpBadge}</div>
        </div>
      </div>
    </div>`;
  }).join('');
}

function buildListRowsHtml(files, enablePairing = false) {
  const _evCtx = _eventBadgeCtx();
  return files.map((file, i) => {
    const checked  = selectedFiles.has(file.path);
    const imported = isAlreadyImported(file);
    const ext      = fileExt(file.name);
    const extUp    = ext.slice(1).toUpperCase();
    const badgeCls = file.type === 'video' ? 'ext-video' : file.type === 'raw' ? 'ext-raw' : 'ext-photo';
    const base     = file.name.replace(/\.[^/.]+$/, '');
    let pairCls = '';
    if (enablePairing) {
      if (files[i + 1] && isSamePair(file, files[i + 1])) pairCls += ' pair-start';
      if (i > 0 && isSamePair(file, files[i - 1]))        pairCls += ' pair-linked';
    }
    const rowCls   = 'file-tile' + (checked ? ' selected' : '') + (imported ? ' already-imported' : '') + pairCls;
    const dupLabel = imported ? `<span class="dup-list-badge">Imported</span>` : '';
    const grpR     = GroupManager.getGroupForFile(file.path);
    const grpLabel = grpR
      ? `<span class="grp-badge-list" style="--group-color:${GroupManager.getGroupColor(GroupManager.getGroupIndex(grpR.id))}">${grpR.label}</span>`
      : '';
    const evLabel  = _eventBadgeHtmlList(file.path, _evCtx);

    return `<tr class="${rowCls}" data-path="${escapeHtml(file.path)}" data-size="${file.size}" data-base="${escapeHtml(base)}" draggable="true">
      <td class="lt-check"><input type="checkbox" ${checked ? 'checked' : ''} data-path="${escapeHtml(file.path)}" /></td>
      <td class="lt-thumb"><div class="list-thumb">${thumbHtml(file)}</div></td>
      <td class="lt-name"><span class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>${dupLabel}${evLabel}${grpLabel}</td>
      <td class="lt-type"><span class="file-ext-badge ${badgeCls}">${extUp}</span></td>
      <td class="lt-size">${formatSize(file.size)}</td>
      ${_captureDateHtml(file, 'td', 'lt-date')}
    </tr>`;
  }).join('');
}

/** EQI-3.2 hotfix: the tile/list date cell — the original capture time, patched in place once read. */
function _captureDateHtml(file, tag, cls) {
  const c = CaptureTime.cellHtml(file, escapeHtml);
  return `<${tag} class="${cls}${c.cls}" data-capture-for="${escapeHtml(file.path)}" title="${c.title}">${c.text}</${tag}>`;
}

/** Flat list of all files — no section headers. Used when pairingEnabled. */
function buildFlatHtml(files) {
  const tilesHtml = viewMode === 'list'
    ? buildListRowsHtml(files, true)
    : buildIconTilesHtml(files, true);
  return viewMode === 'list'
    ? `<table class="list-table"><thead><tr>
         <th class="lt-check"></th><th class="lt-thumb"></th>
         <th class="lt-name">Name</th><th class="lt-type">Type</th>
         <th class="lt-size">Size</th><th class="lt-date">Date</th>
       </tr></thead><tbody>${tilesHtml}</tbody></table>`
    : `<div class="icon-grid">${tilesHtml}</div>`;
}

/** Timeline view — groups of date+hour with sticky headers. */
function buildTimelineHtml(groups) {
  if (!groups.length) return '';
  return groups.map(([key, files]) => {
    const lastDash = key.lastIndexOf('-');
    const datePart = key.slice(0, lastDash);
    const hour     = parseInt(key.slice(lastDash + 1), 10);
    const label    = CaptureTime.groupLabel(key) || `${datePart}  ·  ${String(hour).padStart(2, '0')}:00`;
    const tilesHtml = viewMode === 'list'
      ? buildListRowsHtml(files, pairingEnabled)
      : buildIconTilesHtml(files, pairingEnabled);
    return `<div class="timeline-group">
      <div class="timeline-header">
        <span class="timeline-icon">${_SVG_CLOCK_SM}</span>
        <span class="timeline-label">${escapeHtml(label)}</span>
        <span class="section-count">${files.length} file${files.length !== 1 ? 's' : ''}</span>
      </div>
      ${viewMode === 'list'
        ? `<table class="list-table"><thead><tr>
             <th class="lt-check"></th><th class="lt-thumb"></th>
             <th class="lt-name">Name</th><th class="lt-type">Type</th>
             <th class="lt-size">Size</th><th class="lt-date">Date</th>
           </tr></thead><tbody>${tilesHtml}</tbody></table>`
        : `<div class="icon-grid">${tilesHtml}</div>`}
    </div>`;
  }).join('');
}

// ════════════════════════════════════════════════════════════════
// EVENT DELEGATION — ONE listener for ALL tile interactions
//
// This replaces attaching individual listeners to every tile.
// The listener lives on #fileGrid and never needs to be re-attached.
// It handles: tile click, checkbox change, group select-all button.
// ════════════════════════════════════════════════════════════════
document.getElementById('fileGrid').addEventListener('click', e => {
  // ── Section collapse toggle ────────────────────────────────────
  const toggle = e.target.closest('.section-toggle');
  if (toggle) {
    const group   = toggle.dataset.group;
    collapsedGroups[group] = !collapsedGroups[group];
    const section = toggle.closest('.file-section');
    const body    = section.querySelector('.section-body');
    body.classList.toggle('collapsed', collapsedGroups[group]);
    toggle.innerHTML = collapsedGroups[group] ? SVG.chevronRight : SVG.chevronDown;
    return;
  }

  // ── Group "Select All" button ──────────────────────────────────
  const groupBtn = e.target.closest('.sel-group-btn');
  if (groupBtn) {
    const group = groupBtn.dataset.group;
    const paths = currentFiles.filter(f => f.type === group).map(f => f.path);
    paths.forEach(path => selectedFiles.add(path));
    syncAllTiles();
    requestThumbsForPaths(paths);
    updateSelectionBar();
    updateSteps();
    return;
  }

  // ── Group "Deselect All" button ────────────────────────────────
  const deselBtn = e.target.closest('.desel-group-btn');
  if (deselBtn) {
    const group = deselBtn.dataset.group;
    currentFiles.filter(f => f.type === group).forEach(f => selectedFiles.delete(f.path));
    syncAllTiles();
    updateSelectionBar();
    updateSteps();
    return;
  }

  // ── Checkbox click — handled by the change event below, skip here ──
  // Returning early prevents the click from also reaching handleTileClick,
  // avoiding a double-trigger (click + change both calling handleTileClick).
  if (e.target.type === 'checkbox') return;

  // ?? Folder-tile click (Commit 11) ?????????????????????????????
  const folderTile = e.target.closest('.folder-tile');
  if (folderTile && folderTile.dataset.path) {
    enterFolderView(folderTile.dataset.path);
    return;
  }

  // ── Tile click (anywhere on tile except checkbox) ──────────────
  const tile = e.target.closest('.file-tile');
  if (!tile || !tile.dataset.path) return;
  handleTileClick(tile.dataset.path, e.shiftKey, e.metaKey || e.ctrlKey);
});

// Separate delegated listener for checkbox change events
document.getElementById('fileGrid').addEventListener('change', e => {
  if (e.target.type !== 'checkbox') return;
  const path = e.target.dataset.path;
  if (!path) return;
  handleTileClick(path, false, true);  // checkbox = explicit import selection (always ctrlKey semantics)
  // Restore checkbox visual state to match selectedFiles (handleTileClick already syncs)
});

// ── Drag-and-drop: source (file grid) ────────────────────────────────────────
// Tiles are made draggable via draggable="true" in buildIconTilesHtml /
// buildListRowsHtml. Drag all currently-selected files when the dragged tile
// is inside the selection; otherwise drag only the single tile.

function _buildDragGhost(paths) {
  const ghost = document.createElement('div');
  ghost.className = 'drag-ghost';

  // Try to reuse the thumbnail from the first tile in tileMap
  const firstTile = tileMap.get(paths[0]);
  const firstImg  = firstTile?.querySelector('img');
  const thumbHtml = (firstImg && firstImg.src && firstImg.src.startsWith('file://'))
    ? `<div class="drag-ghost-thumb"><img src="${firstImg.src}" alt="" draggable="false"></div>`
    : `<div class="drag-ghost-thumb"><svg width="12" height="14" viewBox="0 0 12 14" fill="none">
        <rect x="1" y="1" width="10" height="12" rx="2" stroke="currentColor" stroke-width="1.5"/>
        <line x1="3" y1="5" x2="9" y2="5" stroke="currentColor" stroke-width="1"/>
        <line x1="3" y1="7.5" x2="9" y2="7.5" stroke="currentColor" stroke-width="1"/>
        <line x1="3" y1="10" x2="7" y2="10" stroke="currentColor" stroke-width="1"/>
      </svg></div>`;

  const label     = paths.length === 1 ? '1 file' : `${paths.length} files`;
  const badgeHtml = paths.length > 1
    ? `<span class="drag-ghost-badge">${paths.length}</span>`
    : '';

  ghost.innerHTML = `${thumbHtml}<span>${label}</span>${badgeHtml}`;
  ghost.style.cssText = 'position:fixed;top:-1000px;left:-1000px;pointer-events:none;z-index:9999;';
  document.body.appendChild(ghost);
  return ghost;
}

document.getElementById('fileGrid').addEventListener('dragstart', e => {
  const tile = e.target.closest('.file-tile[data-path]');
  if (!tile) { e.preventDefault(); return; }
  const path = tile.dataset.path;
  _draggedPaths = selectedFiles.has(path) ? [...selectedFiles] : [path];
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(_draggedPaths.length));

  // Custom drag image — ghost offset (0,0) puts top-left at cursor, ghost appears below-right
  const ghost = _buildDragGhost(_draggedPaths);
  e.dataTransfer.setDragImage(ghost, 0, 0);
  setTimeout(() => { ghost.parentNode?.removeChild(ghost); }, 0);

  for (const p of _draggedPaths) tileMap.get(p)?.classList.add('dragging');
});

document.getElementById('fileGrid').addEventListener('dragend', () => {
  for (const p of _draggedPaths) tileMap.get(p)?.classList.remove('dragging');
  _draggedPaths = [];
  const panel = document.getElementById('groupPanel');
  panel.classList.remove('gp-drop-over');
  panel.querySelectorAll('.gp-tab').forEach(t => t.classList.remove('gp-drop-tab'));
  const hint = document.getElementById('gpDragHint');
  if (hint) hint.classList.remove('visible');
});

// ════════════════════════════════════════════════════════════════
// SELECTION — O(1) tile updates via tileMap
// ════════════════════════════════════════════════════════════════

/**
 * Returns file paths in rendered order — matches the visual layout.
 * Used for shift-click range calculation. Pure computation, no DOM.
 */
function getRenderedPathOrder() {
  if (timelineMode || pairingEnabled) {
    const data = prepareDisplayData(currentFiles);
    if (timelineMode) {
      // data is Array<[key, files[]]>
      return data.flatMap(([, files]) => files.map(f => f.path));
    }
    // pairingEnabled: data is flat paired array
    return data.map(f => f.path);
  }
  // Existing section order (RAW → Photo → Video, sorted within each)
  return ['raw','photo','video'].flatMap(type =>
    sortGroup(currentFiles.filter(f => f.type === type)).map(f => f.path)
  );
}

/**
 * O(1) — swaps pv-focused class from the old focused tile to the new one.
 * Always updates lastClickedPath.
 */
function _setPreviewFocus(path) {
  if (_prevFocusPath) tileMap.get(_prevFocusPath)?.classList.remove('pv-focused');
  if (path) tileMap.get(path)?.classList.add('pv-focused');
  _prevFocusPath  = path;
  lastClickedPath = path;
  _notifyCommandLayer();
}

/**
 * Returns the target path for arrow-key focus navigation, or null if already at boundary.
 *
 * Left/Right : ±1 in flat rendered order (both grid and list).
 * Up/Down    : ±1 in list view; visual-row navigation in grid view via getBoundingClientRect.
 *
 * @param {string}   key    — ArrowLeft | ArrowRight | ArrowUp | ArrowDown
 * @param {string[]} order  — getRenderedPathOrder() snapshot
 */
function _arrowFocusTarget(key, order) {
  const curIdx = lastClickedPath ? order.indexOf(lastClickedPath) : -1;

  if (key === 'ArrowLeft') {
    if (curIdx === -1) return order[0];
    return curIdx > 0 ? order[curIdx - 1] : null;
  }
  if (key === 'ArrowRight') {
    if (curIdx === -1) return order[0];
    return curIdx < order.length - 1 ? order[curIdx + 1] : null;
  }

  // Up/Down in list mode: ±1 (single-column layout)
  if (viewMode === 'list') {
    if (curIdx === -1) return order[0];
    const next = curIdx + (key === 'ArrowDown' ? 1 : -1);
    return (next >= 0 && next < order.length) ? order[next] : null;
  }

  // Up/Down in grid/icon mode: find tile in same visual column of next/prev row
  if (curIdx === -1) return order[0];
  const curTile = tileMap.get(lastClickedPath);
  if (!curTile) return null;

  const curRect = curTile.getBoundingClientRect();
  const TOL     = 4; // px — same-row tolerance
  const goDown  = key === 'ArrowDown';

  // 1. Find the y-coordinate of the adjacent row
  let targetY = null;
  for (const t of tileMap.values()) {
    const ty = t.getBoundingClientRect().top;
    if (goDown) {
      if (ty > curRect.top + TOL && (targetY === null || ty < targetY)) targetY = ty;
    } else {
      if (ty < curRect.top - TOL && (targetY === null || ty > targetY)) targetY = ty;
    }
  }
  if (targetY === null) return null;  // already at top/bottom row

  // 2. Find tile in that row whose horizontal centre is closest to ours
  const curCX = curRect.left + curRect.width / 2;
  let best = null, bestD = Infinity;
  for (const [path, t] of tileMap) {
    const r = t.getBoundingClientRect();
    if (Math.abs(r.top - targetY) <= TOL) {
      const d = Math.abs((r.left + r.width / 2) - curCX);
      if (d < bestD) { bestD = d; best = path; }
    }
  }
  return best;
}

/**
 * @param {string}  filePath
 * @param {boolean} shiftKey  — extend import selection range from anchor
 * @param {boolean} ctrlKey   — toggle import selection for this file
 *
 * Normal click (shiftKey=false, ctrlKey=false): sets preview focus only.
 * Cmd/Ctrl-click: toggles import selection + sets anchor + preview focus.
 * Shift-click: range-selects from _selectionAnchor to filePath + preview focus.
 */
function handleTileClick(filePath, shiftKey, ctrlKey = false) {
  // Preview focus always follows the clicked file
  _setPreviewFocus(filePath);

  // Guard: if anchor left currentFiles (sort/filter/folder change), reset it
  if (_selectionAnchor && !currentFiles.some(f => f.path === _selectionAnchor)) {
    _selectionAnchor = null;
  }

  if (shiftKey && _selectionAnchor && _selectionAnchor !== filePath) {
    const order = getRenderedPathOrder();
    const a = order.indexOf(_selectionAnchor);
    const b = order.indexOf(filePath);
    if (a !== -1 && b !== -1) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const paths = order.slice(lo, hi + 1);
      paths.forEach(path => selectedFiles.add(path));
      syncAllTiles();
      requestThumbsForPaths(paths);
      updateSelectionBar();
      updateSteps();
      return;
    }
  }

  if (shiftKey && !_selectionAnchor) {
    // Shift with no anchor: add this one file to import selection, set anchor
    selectedFiles.add(filePath);
    _selectionAnchor = filePath;
    requestThumbForPath(filePath, true);
    syncOneTile(filePath);
    updateSelectionBar();
    updateSteps();
    return;
  }

  if (ctrlKey) {
    // Cmd/Ctrl-click: toggle import selection, update anchor
    if (selectedFiles.has(filePath)) {
      selectedFiles.delete(filePath);
    } else {
      selectedFiles.add(filePath);
      requestThumbForPath(filePath, true);
    }
    _selectionAnchor = filePath;
    syncOneTile(filePath);
    updateSelectionBar();
    updateSteps();
    return;
  }

  // Normal click: preview focus only — no selection change
}

/**
 * PERF — O(1) single-tile update via tileMap.
 * No DOM scan. No querySelectorAll.
 */
function syncOneTile(filePath) {
  const tile = tileMap.get(filePath);
  if (!tile) return;
  const checked = selectedFiles.has(filePath);
  tile.classList.toggle('selected', checked);
  const cb = tile.querySelector('input[type="checkbox"]');
  if (cb) cb.checked = checked;
  syncPairLinks();
  _notifyCommandLayer();
}

/**
 * PERF — Bulk sync using tileMap.values() instead of querySelectorAll.
 * Used for Select All, Clear, Cmd+A, shift-range, group select.
 */
function syncAllTiles() {
  for (const [path, tile] of tileMap) {
    const checked = selectedFiles.has(path);
    tile.classList.toggle('selected', checked);
    tile.classList.toggle('pv-focused', path === lastClickedPath);
    const cb = tile.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = checked;
  }
  _prevFocusPath = lastClickedPath;
  syncPairLinks();
  _notifyCommandLayer();
}

/**
 * Update selected-linked highlight on paired tiles.
 * O(n) — two passes over tileMap. Called after any selection change
 * when pairingEnabled. No-op when pairing is off.
 */
function syncPairLinks() {
  if (!pairingEnabled) return;
  // Pass 1: which base names have at least one selected tile?
  const baseSelected = new Map();
  for (const [path, tile] of tileMap) {
    const base = tile.dataset.base;
    if (!base) continue;
    if (selectedFiles.has(path)) baseSelected.set(base, true);
    else if (!baseSelected.has(base)) baseSelected.set(base, false);
  }
  // Pass 2: mark unselected tiles whose pair IS selected
  for (const [path, tile] of tileMap) {
    const base = tile.dataset.base;
    if (!base) continue;
    tile.classList.toggle('selected-linked',
      !selectedFiles.has(path) && baseSelected.get(base) === true
    );
  }
}

// ════════════════════════════════════════════════════════════════
// VISIBLE FILE SCOPE
// Returns only the files currently rendered in the grid.
// Media mode → all currentFiles; folder-leaf mode → leaf files only;
// folder-root/non-leaf → [] (instruction panel, no tiles rendered).
// ════════════════════════════════════════════════════════════════
function getVisibleFiles() {
  // Tag Refinement mode: the grid is filtered to the refinement scope regardless of the
  // underlying folder/media view — ignore viewModeType entirely so switching folders
  // or sort while refining can never leak another group's files into scope.
  //   • group scope (multi-component)   → that group's files
  //   • event scope (single-component)  → the normal visible/importable set, unfiltered
  //     (there are no groups; the one component is already the destination)
  if (TagRefinementManager.isActive()) {
    const scope = _refinementScope();
    if (!scope) return [];
    return scope.isEvent ? _getNormalVisibleFiles() : (currentFiles || []).filter(f => scope.has(f.path));
  }
  return _getNormalVisibleFiles();
}

// The view-mode-driven visible set, independent of Tag Refinement. Also the source of
// truth for the single-component refinement scope — one list, never a parallel copy.
function _getNormalVisibleFiles() {
  if (viewModeType === 'folder') {
    return (currentFolderContext.isLeaf && !currentFolderContext.isRoot)
      ? currentFolderContext.files
      : [];
  }
  return currentFiles || [];
}

// ════════════════════════════════════════════════════════════════
// GLOBAL SELECT ALL / CLEAR
// _selectAllVisible()/_clearSelection() are the shared, context-aware
// (QMZ vs normal screen) primitives — reused by the button handlers below,
// the Cmd/Ctrl+A / Cmd/Ctrl+D shortcuts, and renderer/commandManager.js's
// selection.selectAll / selection.clear commands. See the "ACTIVE-FILE
// RESOLUTION + COMMAND-LAYER PRIMITIVES" section (near navigatePreview) for
// the sibling navigation/preview/toggle primitives.
// ════════════════════════════════════════════════════════════════

/** Selects (or, if already all selected, deselects) every visible file.
 * Mirrors the Select All button / Cmd/Ctrl+A for whichever screen is
 * active. Always returns true — callers gate on button-disabled state. */
function _selectAllVisible() {
  if (_qmzOpen) {
    const order = _qmzGetRenderedPathOrder();
    const allSelected = order.length > 0 && order.every(p => _qmzSelectedFiles.has(p));
    if (allSelected) order.forEach(p => _qmzSelectedFiles.delete(p));
    else             order.forEach(p => _qmzSelectedFiles.add(p));
    _qmzSyncAllTiles();
    _qmzUpdateActions();
    return true;
  }
  const visiblePaths = getVisibleFiles().map(f => f.path);
  const allVisibleSelected = visiblePaths.length > 0 &&
    visiblePaths.every(p => selectedFiles.has(p));
  if (allVisibleSelected) {
    visiblePaths.forEach(p => selectedFiles.delete(p));
    _selectionAnchor = null;
  } else {
    visiblePaths.forEach(p => selectedFiles.add(p));
    requestThumbsForPaths(visiblePaths);
  }
  syncAllTiles();
  updateSelectionBar();
  updateSteps();
  return true;
}

/** Clears the current selection. Mirrors the Clear button / Cmd/Ctrl+D for
 * whichever screen is active. Always returns true. */
function _clearSelection() {
  if (_qmzOpen) {
    _qmzSelectedFiles.clear();
    _qmzSyncAllTiles();
    _qmzUpdateActions();
    return true;
  }
  selectedFiles.clear();
  _selectionAnchor = null;
  syncAllTiles();
  updateSelectionBar();
  updateSteps();
  return true;
}

document.getElementById('selectAllBtn').addEventListener('click', () => {
  _selectAllVisible();
});

document.getElementById('clearSelBtn').addEventListener('click', () => {
  _clearSelection();
});

// ════════════════════════════════════════════════════════════════
// Cmd/Ctrl+A keyboard shortcut — mirrors Select All visible scope
// ════════════════════════════════════════════════════════════════
document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.key !== 'a') return;
  const tag = document.activeElement.tagName;
  if (_qmzOpen) {
    // QMZ's own Select-All — operates only on _qmzSelectedFiles, never on
    // the hidden import screen's selectedFiles.
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!_qmzGetRenderedPathOrder().length) return;
    e.preventDefault();
    _selectAllVisible();
    return;
  }
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (!getVisibleFiles().length) return;
  e.preventDefault();
  _selectAllVisible();
});

// ════════════════════════════════════════════════════════════════
// Cmd/Ctrl+D — deselect all import selection, preserve preview focus
// ════════════════════════════════════════════════════════════════
document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.key !== 'd') return;
  const tag = document.activeElement.tagName;
  if (_qmzOpen) {
    // QMZ's own Clear — operates only on _qmzSelectedFiles.
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!_qmzSelectedFiles.size) return;
    e.preventDefault();
    _clearSelection();
    return;
  }
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (!getVisibleFiles().length) return;
  e.preventDefault();
  _clearSelection();
});

// ════════════════════════════════════════════════════════════════
// SELECTION BAR STATE
// ════════════════════════════════════════════════════════════════
function updateSelectionBar() {
  const n            = selectedFiles.size;
  const visible      = getVisibleFiles();
  const visiblePaths = visible.map(f => f.path);
  const allVisibleSelected = visiblePaths.length > 0 &&
    visiblePaths.every(p => selectedFiles.has(p));

  document.getElementById('toolbar').classList.toggle('has-selection', n > 0);
  document.body.classList.toggle('has-import-selection', n > 0);  // CSS: focus ring strength
  document.getElementById('selCount').textContent = `${n} selected`;
  setStatusBarMessage('selection', n > 0 ? `${n} file${n === 1 ? '' : 's'} selected` : null, 2);

  const selectAllBtn = document.getElementById('selectAllBtn');
  selectAllBtn.textContent = allVisibleSelected ? 'Deselect All' : 'Select All';
  selectAllBtn.disabled = visiblePaths.length === 0;
  document.getElementById('clearSelBtn').disabled = n === 0;

  const importBtn = document.getElementById('importBtn');
  // Show "Import Groups" when an event is active and groups exist — regardless of railMode.
  const hasGroupedFiles = EventCreator.getActiveEventData() !== null && GroupManager.hasGroups();
  // While single-component Tag Refinement is open the grid selection is repurposed as the
  // refinement selection — importing then would import that, not the operator's pending
  // import selection (restored on Done). Refinement prepares the import; it never runs it.
  const refiningEvent = TagRefinementManager.isEventScopeActive();
  const canImport = (n > 0 || hasGroupedFiles) && !refiningEvent;
  importBtn.classList.toggle('visible', canImport);
  importBtn.disabled = !canImport || importRunning;
  importBtn.innerHTML = hasGroupedFiles
    ? `${SVG.download} Import Groups`
    : `${SVG.download} Import Selected`;

  _syncSessionSelectionUI();   // Assign/Unassign buttons, session strip, "Import N Assigned Files"
  if (window.DumpSortMode && DumpSortMode.isActive()) DumpSortMode.decorateImportButton(importBtn);   // EQI-3
  _syncRefinementSelectedCount();
  _syncEventRefineControl();
}

/**
 * Cheap DOM update for the refinement panel's "Selected: N files" readout AND its
 * per-tag checkbox states — called from the one universal selection-changed hook
 * (updateSelectionBar) instead of a full renderRefinementPanel() re-render, which
 * would tear down and rebuild the whole panel on every tile click.
 *
 * Chip states are recomputed from TagRefinementManager.getSelectionState() every time
 * the selection changes, so they always reflect the truth for whatever is currently
 * selected (uniform state shown as-is, mixed shown as indeterminate) — this is a
 * read-only projection, it never writes to TagRefinementManager on its own. The
 * operator can still edit checkboxes after this runs; those edits only take effect
 * when they click one of the apply buttons.
 */
function _syncRefinementSelectedCount() {
  const scope = _refinementScope();
  if (!scope) return;

  const selPaths = [...selectedFiles].filter(p => scope.has(p));
  const n = selPaths.length;

  const { eventTypes: eventTypeLabels, additionalKeywords: additionalKeywordLabels } = RefinableTags.availableTags(scope.comp);
  const selState = TagRefinementManager.getSelectionState(scope.scopeId, selPaths, eventTypeLabels, additionalKeywordLabels, _makeDefaultsResolver(scope));
  const statusLabel = _rpStatusLabel(selState);

  // The selection just changed — any not-yet-applied chip edits are for the previous
  // selection and no longer apply. Discard that intent and recompute from truth.
  _rpDirty = false;

  const el = document.getElementById('rpSelectedCount');
  if (el) {
    el.innerHTML = `Selected: ${n} file${n === 1 ? '' : 's'}${statusLabel ? ` <span class="rp-status rp-status-${selState.status}" id="rpSelectionStatus">${_esc(statusLabel)}</span>` : ''}`;
  }
  ['rpAllBtn', 'rpNoneBtn', 'rpResetBtn'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = n === 0;
  });
  const applyBtn = document.getElementById('rpApplyBtn');
  if (applyBtn) applyBtn.disabled = _rpApplyBlocked(n, selState);
  const hint = document.getElementById('rpMixedHint');
  if (hint) hint.hidden = !(n > 0 && selState.status === 'mixed' && !_rpDirty);

  const panel = document.getElementById('groupPanel');
  if (panel) _applyChipStates(panel, selState);
}

// ════════════════════════════════════════════════════════════════
// BROWSE
// ════════════════════════════════════════════════════════════════
function updateFileStatus(files, processed = null, total = null) {
  // Commit 6: folder count comes from currentFolderTree (top-level children).
  const folderCount = (currentFolderTree && Array.isArray(currentFolderTree.children))
    ? currentFolderTree.children.length : 0;
  const raw   = files.filter(f => f.type === 'raw').length;
  const photo = files.filter(f => f.type === 'photo').length;
  const video = files.filter(f => f.type === 'video').length;
  const loading = total !== null && processed !== null && processed < total;

  document.getElementById('statusFiles').textContent =
    files.length + ' files' +
    (raw   ? ' \u00b7 ' + raw + ' RAW'   : '') +
    (photo ? ' \u00b7 ' + photo + ' img' : '') +
    (video ? ' \u00b7 ' + video + ' vid' : '') +
    ' \u00b7 ' + folderCount + ' folder' + (folderCount !== 1 ? 's' : '') +
    (loading ? ' \u00b7 loading ' + processed + '/' + total : '');
}

function applyFileBatch(batch) {
  if (batch.requestId !== fileLoadRequestId) return;
  // In scan-mode, batch events come from recursive scans triggered by _startMediaScan.
  // Discard if the user has switched to Folder view to prevent overwriting direct-listing state.
  if (_folderNavMode === 'scan' && viewModeType !== 'media') return;

  const _bc1 = document.getElementById('breadcrumb'); if (_bc1) _bc1.textContent = batch.folderPath;
  activeFolderPath = batch.folderPath;
  // Commit 6 (+11b): batches pass folders=null. Sidebar renders from currentFolderTree
  // when it exists, falling back to the batch payload for the very first render.
  if (batch.folders !== null && batch.folders !== undefined) {
    renderFolders(currentFolderTree || batch.folders, batch.dcimPath);
  }

  const seen = new Set(currentFiles.map(f => f.path));
  batch.files.forEach(file => {
    if (!seen.has(file.path)) {
      seen.add(file.path);
      currentFiles.push(file);
    }
  });

  renderFileArea(currentFiles);
  updateSelectionBar();
  updateSortButtons();
  updateSteps();
  updateFileStatus(currentFiles, batch.processed, batch.total);
}

async function browseFolder(drivePath, folderPath) {
  const requestId = ++fileLoadRequestId;
  activeFolderPath = folderPath;
  selectedFiles.clear(); currentFiles = []; lastClickedPath = null; _selectionAnchor = null; _prevFocusPath = null;
  resetViewCache();

  // Commit 3 (v0.6.0): folderPath === null is a valid user-visible browse.
  // Every browseFolder call is treated as user-facing; the resulting list must be rendered.
  const isUserFolderSelection = true;
  currentFolder = folderPath || drivePath;

  updateSelectionBar(); updateSteps();

  try {
    const result = await window.api.getFiles(drivePath, folderPath, requestId);
    if (requestId !== fileLoadRequestId) return;

    const _bc2 = document.getElementById('breadcrumb'); if (_bc2) _bc2.textContent = result.folderPath;
    activeFolderPath = result.folderPath;
    // Commit 6b: preserve root tree across subfolder browses.
    // Only overwrite currentFolderTree on a root browse (folderPath === null).
    // Subfolder browses return a scoped tree we intentionally ignore here so the
    // sidebar + folder-count remain anchored to the whole-card view.
    if (folderPath === null) {
      currentFolderTree = (result.folders && typeof result.folders === 'object' && !Array.isArray(result.folders))
        ? result.folders : null;
    }
    // Commit 11b: sidebar renders the full nested tree (when available).
    renderFolders(currentFolderTree || (Array.isArray(result.folders) ? result.folders : []), result.dcimPath);
    document.querySelectorAll('.folder-item').forEach(item =>
      item.classList.toggle('active', item.dataset.path === result.folderPath));

    if (isUserFolderSelection) {
      currentFolder = result.folderPath;
    }

    const progressiveComplete =
      currentFiles.length === result.files.length &&
      result.files.every(file => tileMap.has(file.path));

    currentFiles = result.files;
    await refreshDestCache();
    if (progressiveComplete) {
      syncImportedBadges();
    } else if (isUserFolderSelection) {
      renderFileArea(currentFiles);
    }
    updateSelectionBar(); updateSortButtons(); updateSteps();
    updateFileStatus(currentFiles);
    return true;

  } catch (err) {
    console.error('[browseFolder] exception during file load:', err);
    if (requestId !== fileLoadRequestId) return;
    const msg = (err && err.message) ? err.message : String(err);
    document.getElementById('folderList').innerHTML =
      `<div class="sidebar-empty">${escapeHtml(msg)}</div>`;
    document.getElementById('fileGrid').innerHTML =
      `<div class="panel-state"><span class="state-icon">${SVG.warn}</span><span>${escapeHtml(msg)}</span></div>`;
    return false;
  }
}

// ════════════════════════════════════════════════════════════════
// FOLDER TREE LOADER (external-drive / local-folder entry)
// Fetches a shallow directory tree without scanning any media files.
// Called AFTER the workspace is already visible so the UI stays responsive
// while the directory walk runs in the main process.
// For flat sources (no subfolders), triggers a bounded media scan of the root.
// ════════════════════════════════════════════════════════════════
async function _loadSourceFolderTree(drivePath) {
  const loadPath = drivePath;
  const sourceType = activeSource?.type;

  document.getElementById('folderList').innerHTML =
    `<div class="sidebar-empty">Loading folders…</div>`;

  const area = document.getElementById('fileGrid');
  if (area) {
    area.className = '';
    area.innerHTML =
        `<div class="panel-state">`
      + `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
      + `<span>Select a folder to view its media.</span>`
      + `</div>`;
  }

  let tree;
  try {
    tree = await window.api.getFolders(drivePath);
  } catch {
    if (activeSource?.path !== loadPath) return;
    document.getElementById('folderList').innerHTML =
      `<div class="sidebar-empty">Could not read folders</div>`;
    return;
  }

  if (activeSource?.path !== loadPath) return;

  const hasTree = tree && typeof tree === 'object' && !Array.isArray(tree);
  currentFolderTree = hasTree ? tree : null;

  const sidebar = document.getElementById('sidebar');

  if (currentFolderTree && currentFolderTree.children && currentFolderTree.children.length > 0) {
    // Source has subfolders: render sidebar tree and make it visible immediately.
    // Bug #1 fix: renderFolders populates folderList content but does NOT show the
    // sidebar element itself — that is only done by renderCurrentView(). We set it
    // explicitly here so the sidebar appears without requiring a view toggle.
    expandedFolders.add(currentFolderTree.path);
    renderFolders(currentFolderTree, currentFolderTree.path);
    if (sidebar) sidebar.style.display = '';

    if (sourceType === 'local-folder') {
      // Local folder: auto-load direct (non-recursive) media of root immediately.
      // The user sees the folder tree on the left and root media on the right.
      await browseFolderDirect(drivePath);
    }
    // External drive: leave "Select a folder" prompt in the main panel.
  } else {
    // Flat source (no subfolders): show folder as sidebar label and load direct media.
    // Non-recursive: readDirectory only stats the single flat folder, no descent.
    const parts = drivePath.replace(/[\\/]+$/, '').split(/[\\/]/);
    const basename = parts[parts.length - 1] || drivePath;
    document.getElementById('folderList').innerHTML =
      `<div class="sidebar-empty">${escapeHtml(basename)}</div>`;
    if (sidebar) sidebar.style.display = '';
    if (area) {
      area.innerHTML =
          `<div class="panel-state">`
        + `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
        + `<span>Scanning selected folder…</span>`
        + `</div>`;
    }
    await browseFolderDirect(drivePath);
  }
}

// Non-recursive direct-folder listing for external-drive / local-folder scan mode.
// Fetches only the IMMEDIATE children of folderPath (direct media + direct subfolders).
// Never calls scanMediaRecursive — prevents renderer overload on large nested trees.
async function browseFolderDirect(folderPath) {
  const requestId = ++fileLoadRequestId;
  activeFolderPath = folderPath;
  selectedFiles.clear(); currentFiles = []; lastClickedPath = null;
  _selectionAnchor = null; _prevFocusPath = null;
  resetViewCache();
  currentFolder = folderPath;
  updateSelectionBar(); updateSteps();

  try {
    const result = await window.api.getFilesDirect(folderPath);
    if (requestId !== fileLoadRequestId) return;

    // result: { files: [direct media], folders: [direct subfolders] }
    currentFiles = result.files || [];
    activeFolderPath = folderPath;

    currentFolderContext = {
      path:   folderPath,
      files:  currentFiles,
      isRoot: false,
      isLeaf: true,  // scan-mode: always render direct content regardless of subfolders
    };

    const bc = document.getElementById('breadcrumb');
    if (bc) bc.textContent = folderPath;

    // Highlight the active sidebar row.
    document.querySelectorAll('.folder-item').forEach(item =>
      item.classList.toggle('active', item.dataset.path === folderPath));

    await refreshDestCache();

    if (currentFiles.length === 0) {
      const area = document.getElementById('fileGrid');
      if (area) {
        area.onscroll = null;
        area.className = '';
        area.innerHTML =
            `<div class="panel-state">`
          + `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
          + `<span>No media directly in this folder. Select a subfolder.</span>`
          + `</div>`;
      }
    } else {
      renderFileArea(currentFiles);
    }

    updateSelectionBar(); updateSortButtons(); updateSteps();
    updateFileStatus(currentFiles);
    return true;

  } catch (err) {
    if (requestId !== fileLoadRequestId) return;
    const msg = err?.message || String(err);
    const area = document.getElementById('fileGrid');
    if (area) {
      area.onscroll = null;
      area.className = '';
      area.innerHTML =
          `<div class="panel-state">`
        + `<span class="state-icon">${SVG.warn}</span>`
        + `<span>${escapeHtml(msg)}</span>`
        + `</div>`;
    }
    return false;
  }
}

// Recursive media aggregation for scan-mode Media view (external-drive / local-folder).
// Scans scanPath recursively via files:get — never the whole drive root unless the user
// explicitly selected the root.  Stale-guarded by fileLoadRequestId.
// View-guarded: discards result if user switched back to Folder view during the scan.
// Also fetches the direct listing in parallel so currentFolderContext.files stays accurate
// for clean Folder view restore regardless of which call site triggered this function
// (viewMediaBtn toggle or folder-click while Media view is active).
async function _startMediaScan(scanPath) {
  if (!scanPath) {
    const area = document.getElementById('fileGrid');
    if (area) {
      area.onscroll = null;
      area.className = '';
      area.innerHTML =
          `<div class="panel-state">`
        + `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
        + `<span>Select a folder to view its media.</span>`
        + `</div>`;
    }
    return;
  }

  const requestId = ++fileLoadRequestId;

  // Update folder identity synchronously so sidebar and breadcrumb reflect the
  // new path immediately — important when called from a folder-click in Media view.
  currentFolder = scanPath;
  activeFolderPath = scanPath;
  selectedFiles.clear(); currentFiles = []; lastClickedPath = null;
  _selectionAnchor = null; _prevFocusPath = null;
  resetViewCache();
  document.querySelectorAll('.folder-item').forEach(item =>
    item.classList.toggle('active', item.dataset.path === scanPath));
  const _bc = document.getElementById('breadcrumb');
  if (_bc) _bc.textContent = scanPath;

  // Show loading state before the async IPC calls so the UI is never frozen-blank.
  const area = document.getElementById('fileGrid');
  if (area) {
    area.onscroll = null;
    area.className = '';
    area.innerHTML =
        `<div class="panel-state">`
      + `<span>Scanning media in this folder…</span>`
      + `</div>`;
  }
  updateSelectionBar(); updateSteps();

  try {
    // Run direct listing and recursive scan in parallel.
    // Direct listing (fast) populates currentFolderContext.files so that when the user
    // switches back to Folder view the correct direct-only state is restored immediately.
    const [directResult, result] = await Promise.all([
      window.api.getFilesDirect(scanPath).catch(() => ({ files: [] })),
      window.api.getFiles(activeSource.path, scanPath, requestId),
    ]);

    if (requestId !== fileLoadRequestId) return;   // stale: folder or source changed
    if (viewModeType !== 'media') return;           // user switched back to Folder view

    // Update context with direct files so Folder view restore is always clean.
    currentFolderContext = {
      path:   scanPath,
      files:  directResult.files || [],
      isRoot: false,
      isLeaf: true,
    };
    const bc2 = document.getElementById('breadcrumb');
    if (bc2) bc2.textContent = scanPath;

    currentFiles = result.files || [];
    await refreshDestCache();
    if (requestId !== fileLoadRequestId) return;
    if (viewModeType !== 'media') return;

    if (currentFiles.length === 0) {
      const a = document.getElementById('fileGrid');
      if (a) {
        a.onscroll = null;
        a.className = '';
        a.innerHTML =
            `<div class="panel-state">`
          + `<span class="state-icon">${_SVG_FOLDER_LG}</span>`
          + `<span>No supported media files found in this folder tree.</span>`
          + `</div>`;
      }
    } else {
      renderFileArea(currentFiles);
    }
    updateSelectionBar(); updateSortButtons(); updateSteps();
    updateFileStatus(currentFiles);
  } catch (err) {
    if (requestId !== fileLoadRequestId) return;
    if (viewModeType !== 'media') return;
    console.error('[_startMediaScan] error:', err);
    const a = document.getElementById('fileGrid');
    if (a) {
      a.onscroll = null;
      a.className = '';
      a.innerHTML =
          `<div class="panel-state">`
        + `<span class="state-icon">${SVG.warn}</span>`
        + `<span>${escapeHtml(err?.message || String(err))}</span>`
        + `</div>`;
    }
  }
}

// ════════════════════════════════════════════════════════════════
// DESTINATION
// Dest change: refresh cache, then sync imported badges in-place.
// NO full re-render. Scroll position preserved.
// ════════════════════════════════════════════════════════════════
async function setDestPath(p) {
  destPath = p;
  await refreshDestCache();
  try { globalImportIndex = await window.api.getImportIndex() || {}; } catch { /* non-critical */ }

  // Re-render files so badges update correctly
  renderFileArea(currentFiles);
}

/**
 * Update .already-imported classes and dup badges in-place.
 * Uses tileMap for O(1) tile access. No DOM scan. No scroll reset.
 */
function syncImportedBadges() {
  // Build O(1) lookup from path → file object once, not inside the loop
  const fileByPath = new Map(currentFiles.map(f => [f.path, f]));

  for (const [path, tile] of tileMap) {
    const file = fileByPath.get(path);
    if (!file) continue;
    const imported = isAlreadyImported(file);
    tile.classList.toggle('already-imported', imported);

    // Update or add/remove the imported label (icon view)
    if (viewMode === 'icon') {
      let label = tile.querySelector('.file-imported-label');
      if (imported && !label) {
        label = document.createElement('div');
        label.className = 'file-imported-label';
        label.innerHTML = _SVG_CHECK_XS + 'Imported';
        // Insert after checkbox (first child)
        const cb = tile.querySelector('input[type="checkbox"]');
        if (cb) cb.after(label);
        else tile.insertBefore(label, tile.firstChild);
      } else if (!imported && label) {
        label.remove();
      }
    }

    // Update dup-list-badge (list view)
    if (viewMode === 'list') {
      const nameCell = tile.querySelector('.lt-name');
      if (!nameCell) continue;
      let badge = nameCell.querySelector('.dup-list-badge');
      if (imported && !badge) {
        badge = document.createElement('span');
        badge.className = 'dup-list-badge';
        badge.textContent = 'Imported';
        nameCell.appendChild(badge);
      } else if (!imported && badge) {
        badge.remove();
      }
    }
  }
}

// Dest path is now initialised inside initApp() after the import index loads.

// Populate version span in global title bar
try {
  const ver = window.api.getVersion();
  const el  = document.getElementById('appVersion');
  if (el) el.textContent = `v${ver}`;
} catch { /* non-critical — version label is informational only */ }


// ════════════════════════════════════════════════════════════════
// PRE-IMPORT DUPLICATE DETECTION
// ════════════════════════════════════════════════════════════════
function detectDuplicates(filePaths) {
  const sizeMap    = new Map(currentFiles.map(f => [f.path, f.size]));
  const duplicates = [], clean = [];
  for (const p of filePaths) {
    const filename = p.replace(/\\/g,'/').split('/').pop();
    const size     = sizeMap.get(p);
    if (size !== undefined && destFileCache.has(filename.toLowerCase() + '_' + size)) {
      duplicates.push(p);
    } else {
      clean.push(p);
    }
  }
  return { duplicates, clean };
}

function showDupWarning(duplicates, total) {
  return new Promise(resolve => {
    const overlay = document.getElementById('dupWarningOverlay');
    document.getElementById('dupCount').textContent = duplicates.length;
    document.getElementById('dupTotal').textContent = total;
    const preview = duplicates.slice(0,5).map(p => p.replace(/\\/g,'/').split('/').pop());
    const el = document.getElementById('dupFileList');
    el.innerHTML = preview.map(n => `<div class="dup-file-row">${SVG.skip} ${escapeHtml(n)}</div>`).join('');
    if (duplicates.length > 5)
      el.innerHTML += `<div class="dup-file-row dup-more">…and ${duplicates.length-5} more</div>`;
    overlay.classList.add('visible');

    function close(r) {
      overlay.classList.remove('visible');
      document.getElementById('dupSkipBtn').removeEventListener('click', onSkip);
      document.getElementById('dupImportAllBtn').removeEventListener('click', onAll);
      document.getElementById('dupCancelBtn').removeEventListener('click', onCancel);
      resolve(r);
    }
    const onSkip   = () => close('skip');
    const onAll    = () => close('import-all');
    const onCancel = () => close('cancel');
    document.getElementById('dupSkipBtn').addEventListener('click', onSkip, { once: true });
    document.getElementById('dupImportAllBtn').addEventListener('click', onAll, { once: true });
    document.getElementById('dupCancelBtn').addEventListener('click', onCancel, { once: true });
  });
}

// ════════════════════════════════════════════════════════════════
// IMPORT
// ════════════════════════════════════════════════════════════════
function formatETA(seconds) {
  if (seconds === null || seconds === undefined || !isFinite(seconds) || seconds < 0) return 'Calculating…';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (mins === 0) return `${secs}s remaining`;
  return `${mins}m ${secs}s remaining`;
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '';
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m === 0 ? `${r}s` : `${m}m ${r}s`;
}

function formatSpeed(bps) {
  if (!bps || bps <= 0) return '';
  const mbps = bps / (1024 * 1024);
  return mbps >= 1 ? `${mbps.toFixed(1)} MB/s` : `${(bps / 1024).toFixed(0)} KB/s`;
}

function showProgress() {
  // Clean up any leftover post-import panel from a prior session
  _postImportSucceeded = false;
  const _pm = document.getElementById('progressModal');
  if (_pm) {
    _pm.querySelector('#postImportActions')?.remove();
    const _pa = _pm.querySelector('.im-actions');
    if (_pa) _pa.style.display = '';
  }
  document.getElementById('progressOverlay').classList.add('visible');
  const _pel = document.getElementById('progressEventLabel');
  if (_pel) _pel.style.display = 'none';   // only multi-event runs show "Event 2 of 3"
  // Per-event artefacts of a previous multi-event run must never leak into the next import's modal.
  document.querySelectorAll('#progressSummary .sess-run-list, #progressSummary .sess-run-note, #progressModal [id^="qmzSortBtn-"]')
    .forEach(el => el.remove());
  document.getElementById('progressSummary').classList.remove('visible');
  document.getElementById('progressDoneBtn').classList.remove('visible');
  document.getElementById('progressFill').style.width = '0%';
  document.getElementById('progressFill').classList.remove('done');
  document.getElementById('progressCount').textContent = '0 / 0';
  document.getElementById('progressFilename').textContent = 'Preparing…';
  document.getElementById('progressEta').textContent = '';
  document.getElementById('progressSkipDetails').innerHTML = '';
  document.getElementById('progressSkipDetails').style.display = 'none';
  // Reset pause/resume buttons
  document.getElementById('progressPauseBtn').style.display = '';
  document.getElementById('progressResumeBtn').style.display = 'none';
}

function updateProgress({ total, index, completedCount, filename, status, skipReason, error, eta, speedBps }) {
  // Use completedCount for the bar when available (concurrent mode); fall back to index
  const done = (completedCount !== undefined) ? completedCount : index;
  const pct  = total > 0 ? Math.round((done / total) * 100) : 0;
  document.getElementById('progressFill').style.width  = `${pct}%`;
  document.getElementById('progressCount').textContent = `${done} / ${total}`;

  if (eta !== undefined && eta !== null && status !== 'copying') {
    const etaStr   = formatETA(eta);
    const speedStr = speedBps ? formatSpeed(speedBps) : '';
    document.getElementById('progressEta').textContent = speedStr ? `${etaStr} · ${speedStr}` : etaStr;
  }

  const fn = escapeHtml(filename);
  let labelHtml;
  if      (status === 'copying') labelHtml = `${SVG.loader} Copying: ${fn}`;
  else if (status === 'done')    labelHtml = `${SVG.check} Copied: ${fn}`;
  else if (status === 'renamed') labelHtml = `${SVG.check} Copied (renamed): ${fn} — ${escapeHtml(skipReason || '')}`;
  else if (status === 'skipped') labelHtml = `${SVG.skip} Skipped: ${fn} — ${escapeHtml(skipReason || '')}`;
  else if (status === 'error')   labelHtml = `${SVG.warn} Error: ${fn} — ${escapeHtml(error || '')}`;
  else                           labelHtml = fn;
  document.getElementById('progressFilename').innerHTML = labelHtml;
}

// Single canonical per-state UI definition. `label`/`cls` are consumed by the Metadata
// Management modal header strip and the completion-screen status row — unchanged.
// `cardLabel`/`cardVariant`/`severity`/`cardSecondary` are consumed by the dashboard
// Metadata Health card (deriveMetadataHealthCardState, below) — additive, does not
// affect the first two. `cardLabel` strings favor being self-explanatory in isolation
// ("Metadata Complete", not bare "Complete") over being maximally short — measured
// against the tile's real rendered width, these wrap to 2 lines at the app's minWidth
// (1100px) and at a typical 1400px window, and fit on one line once maximized
// (~1920px). Verified via live screenshots at all three widths that wrapping stays
// contained (no overflow, no truncation) and every Overview tile in the row stays
// exactly the same height as its siblings — deliberately accepted in favor of keeping
// labels self-explanatory rather than shrinking the font (see design-system.md: this
// tile intentionally does not use a smaller font-size than the rest of the row).
const METADATA_STATE_LABELS = {
  'metadata-not-required':          { label: 'Not required',      cls: 'meta-state-neutral', cardLabel: 'No Metadata Required', cardVariant: 'neutral', severity: 6, cardSecondary: 'No metadata-eligible files' },
  'metadata-interrupted':           { label: 'Interrupted — will resume', cls: 'meta-state-warn', cardLabel: 'Attention Required', cardVariant: 'warn', severity: 2 },
  'metadata-in-progress':           { label: 'Applying…',          cls: 'meta-state-neutral', cardLabel: 'Metadata Processing', cardVariant: 'active', severity: 1 },
  'metadata-complete':              { label: 'Complete',           cls: 'meta-state-ok',      cardLabel: 'Metadata Complete',   cardVariant: 'ok',      severity: 4 },
  'metadata-partial':               { label: 'Partial — see details', cls: 'meta-state-warn', cardLabel: 'Attention Required', cardVariant: 'warn', severity: 2 },
  'metadata-failed':                { label: 'Failed',             cls: 'meta-state-error',   cardLabel: 'Attention Required', cardVariant: 'error', severity: 2 },
  'metadata-verification-required': { label: 'Verification required', cls: 'meta-state-warn', cardLabel: 'Verification Required', cardVariant: 'warn', severity: 3 },
  'metadata-queued':                { label: 'Queued',             cls: 'meta-state-neutral', cardLabel: 'Metadata Queued',     cardVariant: 'warn',    severity: 3 },
  'metadata-not-attempted':         { label: 'Not yet applied',    cls: 'meta-state-neutral', cardLabel: 'Metadata Pending',    cardVariant: 'neutral', severity: 5, cardSecondary: 'Ready to apply' },
};

// Centralized dashboard-card presentation strings that aren't keyed by a single
// durable state (METADATA_STATE_LABELS above owns everything that is). Kept
// separate so METADATA_STATE_LABELS stays scoped to "per-durable-state UI text"
// rather than becoming a catch-all for unrelated card copy — one canonical home
// per concern, both centralized, neither a new file.
const METADATA_HEALTH_CARD_TEXT = {
  processing:       'Metadata Processing',
  applyingMetadata: 'Applying metadata…',
  noEventSelected:  'No Event Selected',
  externalPrefix:   'External Updates',
  externalSyncing:  'Syncing…',
  externalUpToDate: 'Up to date',
};

// Pure UI-presentation helper for the dashboard Metadata Health card. Never infers
// metadata state — only combines already-known, already-resolved inputs (durable
// state, live in-session batch state, external Bridge/XMP sync state) into display
// text, sourced entirely from METADATA_STATE_LABELS/METADATA_HEALTH_CARD_TEXT above —
// no string literals live in this function's logic. External sync status never
// becomes the primary label — only ever secondary context — except for the
// Processing tier (needs live progress numbers instead) and the two not-applicable
// tiers (need their own explanatory text instead, via each entry's `cardSecondary`).
// No DOM access, no IPC — _refreshMetadataSyncCard() is the sole caller and sole
// owner of IPC/DOM/CSS-class/tooltip/accessibility responsibilities.
function deriveMetadataHealthCardState({ hasActiveEvent, durableState, isLiveBatchRunning, liveBatchDone, liveBatchTotal, externalStatus }) {
  const T = METADATA_HEALTH_CARD_TEXT;
  const externalLabel = externalStatus === 'syncing' ? T.externalSyncing
    : externalStatus === 'upToDate' ? T.externalUpToDate
    : `${externalStatus?.pending ?? 0} pending`;
  const externalSecondary = `${T.externalPrefix}: ${externalLabel}`;

  if (isLiveBatchRunning || durableState === 'metadata-in-progress') {
    return {
      primaryLabel: T.processing,
      secondaryLabel: (liveBatchTotal != null) ? `${liveBatchDone} / ${liveBatchTotal} files` : T.applyingMetadata,
      cardVariant: 'active',
    };
  }
  if (!hasActiveEvent) {
    return { primaryLabel: T.noEventSelected, secondaryLabel: externalSecondary, cardVariant: 'neutral' };
  }
  const info = METADATA_STATE_LABELS[durableState];
  if (!info) {
    const fallback = METADATA_STATE_LABELS['metadata-not-attempted'];
    return { primaryLabel: fallback.cardLabel, secondaryLabel: fallback.cardSecondary, cardVariant: fallback.cardVariant };
  }
  return { primaryLabel: info.cardLabel, secondaryLabel: info.cardSecondary || externalSecondary, cardVariant: info.cardVariant };
}

let _psMetadataPollTimer = null;

// Polls event.json's durable metadataState directly rather than trying to stitch
// together multiple concurrent batchIds (the main copy batch plus any background
// Transfer/same-size-skip verification batch) through the existing badge's
// single-batchId progress stream — the durable state is the source of truth and is
// always safe to re-read, per the same "recompute, never trust a stale flag"
// principle the rest of this system uses.
function _pollProgressSummaryMetadataState(eventFolderPath, attemptsLeft = 10) {
  if (_psMetadataPollTimer) { clearTimeout(_psMetadataPollTimer); _psMetadataPollTimer = null; }
  if (!eventFolderPath || !window.api?.getMetadataEventState) return;

  window.api.getMetadataEventState(eventFolderPath).then(metadataState => {
    const row    = document.getElementById('sumMetadataStatusRow');
    const statusEl = document.getElementById('sumMetadataStatus');
    if (!row || !statusEl) return;

    if (!metadataState || !metadataState.state) {
      // Nothing durable yet — metadata work may still be starting. Retry a few times
      // since verification/queueing happens asynchronously after this modal opens.
      if (attemptsLeft > 0) _psMetadataPollTimer = setTimeout(() => _pollProgressSummaryMetadataState(eventFolderPath, attemptsLeft - 1), 2000);
      return;
    }

    const info = METADATA_STATE_LABELS[metadataState.state] || { label: metadataState.state, cls: 'meta-state-neutral' };
    row.style.display = 'flex';
    statusEl.className = info.cls;
    statusEl.textContent = info.label;

    const actLeft = document.getElementById('progressModal')?.querySelector('.im-actions-left');
    document.getElementById('verifyMetadataBtn')?.remove();
    if (actLeft && metadataState.state === 'metadata-verification-required') {
      const verifyBtn = document.createElement('button');
      verifyBtn.id        = 'verifyMetadataBtn';
      verifyBtn.className = 'im-btn-secondary';
      verifyBtn.textContent = 'Verify Metadata';
      verifyBtn.title       = 'Re-check and re-queue any files still missing metadata';
      verifyBtn.addEventListener('click', async () => {
        verifyBtn.disabled = true;
        verifyBtn.textContent = 'Checking…';
        await window.api.reapplyEventMetadata(eventFolderPath).catch(() => {});
        _pollProgressSummaryMetadataState(eventFolderPath, 5);
      });
      actLeft.appendChild(verifyBtn);
    }

    // Still settling — keep polling so the row reflects the eventual outcome without
    // the user needing to reopen anything. metadata-verification-required is included
    // because "Verify Metadata" re-arms this poll immediately after firing a fire-
    // and-forget reapply IPC call (main.js never awaits exifService.applyBatch) — the
    // very first poll can easily still see the pre-click state before the backend
    // batch has finished and persisted, and without this the poll would stop after
    // that single stale check, leaving the button's own outcome permanently invisible
    // even though the write completes correctly moments later.
    const settling = ['metadata-in-progress', 'metadata-queued', 'metadata-interrupted', 'metadata-verification-required'].includes(metadataState.state);
    if (settling && attemptsLeft > 0) {
      _psMetadataPollTimer = setTimeout(() => _pollProgressSummaryMetadataState(eventFolderPath, attemptsLeft - 1), 2000);
    }
  }).catch(() => {});
}

function showProgressSummary({ copied, skipped, errors, skippedReasons, failedFiles, duration, integrity, copiedFiles }, importCleanupRoot = null, eventFolderPath = null, opts = {}) {
  // "Imports This Session": count files actually copied in this import run. This is the only
  // place the session counter grows — Transfer Export/Import never reach here.
  _importsThisSession += (Number(copied) || 0);
  const _impEl = document.getElementById('ovImportsVal');
  if (_impEl) _impEl.textContent = String(_importsThisSession);
  _postImportSucceeded = (errors === 0); // gates the post-success chooser in the Done handler
  document.getElementById('progressFilename').textContent = errors > 0 ? 'Import completed with issues.' : 'Import complete.';
  document.getElementById('sumCopied').textContent  = copied;
  document.getElementById('sumSkipped').textContent = skipped;
  document.getElementById('sumErrors').textContent  = errors;

  // Metadata status row — durable state, polled from event.json (see
  // _pollProgressSummaryMetadataState). Reset per call so a Quick Import (which
  // never tags metadata and passes no eventFolderPath) shows nothing stale.
  if (_psMetadataPollTimer) { clearTimeout(_psMetadataPollTimer); _psMetadataPollTimer = null; }
  document.getElementById('verifyMetadataBtn')?.remove();
  const _metaStatusRow = document.getElementById('sumMetadataStatusRow');
  if (_metaStatusRow) _metaStatusRow.style.display = 'none';
  if (eventFolderPath) _pollProgressSummaryMetadataState(eventFolderPath);

  // Duration row
  const durEl = document.getElementById('sumDuration');
  const durRow = document.getElementById('sumDurationRow');
  if (duration && durEl && durRow) {
    durEl.textContent = formatDuration(duration);
    durRow.style.display = 'flex';
  }

  // Detail rows: failed files (after retry) first, then skip/rename notices
  const rows = [];
  if (failedFiles && failedFiles.length) {
    failedFiles.forEach(f =>
      rows.push(`<div class="skip-reason-row skip-reason-failed">${SVG.warn} Failed: ${escapeHtml(f.filename)} — ${escapeHtml(f.reason)}</div>`)
    );
  }
  if (skippedReasons && skippedReasons.length) {
    skippedReasons.forEach(r =>
      rows.push(`<div class="skip-reason-row">${escapeHtml(r)}</div>`)
    );
  }
  const el = document.getElementById('progressSkipDetails');
  if (rows.length) {
    el.style.display = 'block';
    el.innerHTML = rows.join('');
  } else {
    el.style.display = 'none';
  }
  document.getElementById('progressSummary').classList.add('visible');
  document.getElementById('progressDoneBtn').classList.add('visible');
  document.getElementById('progressFill').classList.add('done');
  // Hide pause/resume once import finishes
  document.getElementById('progressPauseBtn').style.display  = 'none';
  document.getElementById('progressResumeBtn').style.display = 'none';
  // Hint 4: show once after first import completes
  showInlineHint('progressModal', 'Review the Copied / Skipped / Failed summary above', 'hint_import_done');

  // ── File integrity indicator (always shown when integrity is confirmed) ───────
  const summaryEl = document.getElementById('progressSummary');
  if (summaryEl && !summaryEl.querySelector('#sumIntegrity') && integrity === 'verified') {
    const row = document.createElement('div');
    row.id        = 'sumIntegrity';
    row.className = 'sum-row';
    row.style.cssText = 'color:var(--green);font-size:0.78rem;margin-top:2px;opacity:1;';
    row.innerHTML = `${SVG.check} File Integrity Verified (Size Check)`;
    summaryEl.appendChild(row);
  }

  // ── Deep Verify (Checksum) button — user-triggered, runs in background ────────
  const modal = document.getElementById('progressModal');
  const actLeft = modal && modal.querySelector('.im-actions-left');
  if (actLeft && !modal.querySelector('#runChecksumBtn') && integrity === 'verified') {
    const checksumBtn = document.createElement('button');
    checksumBtn.id        = 'runChecksumBtn';
    checksumBtn.className = 'im-btn-secondary';
    checksumBtn.textContent = 'Deep Verify';
    checksumBtn.title       = 'Deep Verify (Checksum)';
    checksumBtn.addEventListener('click', async () => {
      checksumBtn.disabled    = true;
      checksumBtn.textContent = 'Verifying... 0%';
      await window.api.runChecksumVerification();
    });
    actLeft.appendChild(checksumBtn);
  }

  // ── Clean Up Source button — only when files were copied ───────────────────
  const _cleanupRoot = importCleanupRoot || activeSource?.path || null;
  if (window._DEBUG_SOURCE_CLEANUP) {
    console.log('[CSQ DEBUG] showProgressSummary:', { importCleanupRoot, activeSourcePath: activeSource?.path ?? null, resolved: _cleanupRoot, copiedCount: copiedFiles?.length ?? 0 });
  }
  // Always refresh eligible files when a new batch of copied files is available —
  // decouple from button-creation so a second import in the same session also updates the list.
  if (copiedFiles && copiedFiles.length > 0 && _cleanupRoot) {
    _csqEligibleFiles = copiedFiles;
    _csqSourceRoot    = _cleanupRoot;
  }
  if (actLeft && !modal.querySelector('#scqOpenBtn') && _csqEligibleFiles && _csqEligibleFiles.length > 0) {
    const cleanBtn = document.createElement('button');
    cleanBtn.id        = 'scqOpenBtn';
    cleanBtn.className = 'im-btn-secondary';
    cleanBtn.textContent = 'Clean Up Imported Source Files';
    cleanBtn.title       = 'Review which imported files are verified in the archive and can be moved to the Trash';
    cleanBtn.addEventListener('click', () => openSourceCleanup());
    actLeft.appendChild(cleanBtn);
  }

  // ── Sort QMZ Photos button — only when the active event has a QMZ component ─
  // Multi-event runs pass opts.skipQmz and add one button PER EVENT via _appendQmzSortButton,
  // because the active event is not necessarily the event a file was imported into.
  if (!opts.skipQmz) {
    _appendQmzSortButton(actLeft, modal, (typeof EventCreator !== 'undefined') ? EventCreator.getActiveEventData() : null, copiedFiles, 'qmzSortBtn', 'Sort QMZ Photos');
  }
}

/**
 * Adds a "Sort QMZ Photos" button to the import summary for the event `eData` when it has a QMZ
 * component. `eData` is passed explicitly (unlike the old inline block, which read the ACTIVE event).
 */
function _appendQmzSortButton(actLeft, modal, eData, copiedFiles, btnId, label) {
  if (actLeft && modal && !modal.querySelector('#' + btnId) && copiedFiles && copiedFiles.length > 0) {
    const components = eData?.event?.components || [];
    const qmzComp    = components.find(c => c.eventTypes?.some(t => t.label === 'QMZ'));
    if (qmzComp) {
      const sep = (eData?.eventPath || copiedFiles[0]?.dest || '').includes('/') ? '/' : '\\';
      let derivedRoot;
      if (eData?.eventPath) {
        const eventFolder = eData.eventPath.split(sep).slice(0, -1).join(sep);
        derivedRoot = (components.length > 1 && qmzComp.folderName)
          ? eventFolder + sep + qmzComp.folderName
          : eventFolder;
      } else {
        // Fallback: find a copiedFile belonging to the QMZ component by folder name
        const qmzFile = (components.length > 1 && qmzComp.folderName)
          ? copiedFiles.find(f => f.dest.includes(sep + qmzComp.folderName + sep))
          : null;
        const dest0 = (qmzFile || copiedFiles[0])?.dest || '';
        derivedRoot = dest0.split(sep).slice(0, -2).join(sep);
      }
      const eventTitle = eData?.event?.eventName || eData?.event?._eventJson?.eventName || eData?.event?.name || null;
      const hijriDate  = eData?.event?.hijriDate || eData?.event?._eventJson?.hijriDate || null;
      const evtCtx  = {
        component: { location: qmzComp.location || '', city: qmzComp.city || '', country: qmzComp.country || '' },
        isMulti: components.length > 1,
        eventTitle,
        hijriDate,
        eventJsonPath: eData?.eventPath || null,
        componentTitle: (components.length > 1 && qmzComp.folderName) ? qmzComp.folderName : null,
      };
      const qmzBtn = document.createElement('button');
      qmzBtn.id          = btnId;
      qmzBtn.className   = 'im-btn-secondary';
      qmzBtn.textContent = label;
      qmzBtn.addEventListener('click', () => openQMZManager(derivedRoot, evtCtx));
      actLeft.appendChild(qmzBtn);
    }
  }
}

window.api.onImportProgress(updateProgress);

// ── Metadata progress ─────────────────────────────────────────────────────────
// Tracks the active metadata batch so the progress badge stays accurate.
let _metaBatchId        = null;
let _metaBatchTotal     = 0;
let _metaBatchDone      = 0;
let _metaBatchFailed    = 0;
let _metaBatchSkipped   = 0;
let _metaBatchErrors    = [];   // [{file, error}] from last batch_error
let _metaBatchTimestamp = null; // epoch ms — set on batch_complete, cleared on batch_start
let _metaRetryPending   = false;  // true between retry click and its batch_complete/batch_error
let _metaReapplyPending = false;  // true between reapply click and its batch_complete/batch_error
let _metaOutdatedPath      = null;  // event path whose metadata is stale after an edit; null = not outdated
let _metaBatchEventPath    = null;  // event path captured at batch_start; scopes status to that event
let _autoMetadataEnabled   = true;  // fetched once at init; mirrors settings:getAutoMetadataEnabled
let _mtiShowingCompleted   = false; // true for 4s after a fully-successful batch_complete

// Prompt for confirmation when reapplying metadata to large events.
const REAPPLY_CONFIRM_THRESHOLD = 50;

let _scLastBatch             = null; // {deleted,failed,timestamp,errors:[{file,error}]} — set by cleanup handler
let _alLastImportEntries     = [];   // cached on each AL render; used for errors-panel live refresh
let _metaBatchGroupsSnapshot = null; // [{label, metadataTags, fileCount}] captured at batch_start for AL breakdown
let _metaDurableRun          = null; // lastMetadataRun loaded from event.json {status,processed,failed,skipped,timestamp,metadataSummary}
let _metaDurableRunPath      = null; // event path that _metaDurableRun was loaded for
// Per-batch metadata bookkeeping. A multi-event import runs one metadata batch PER EVENT and they
// overlap, so anything batch-specific (which event a batch belongs to, its pending Local First
// sync manifest) is keyed by batchId here rather than held in single slots. The scalar `_metaBatch*`
// globals above remain a mirror of the most recently STARTED batch, which every existing status
// consumer already scopes by `_metaBatchEventPath`.
const _metaTracker = MetadataBatchTracker.create();

/** Register a Local First sync manifest for its own batch; written when THAT batch finishes. */
function _lfRegisterManifest(manifest) {
  const { writeNow } = _metaTracker.registerManifest(manifest);
  // Metadata for this batch already finished before the import reply was processed: write now
  // instead of silently dropping the manifest.
  if (writeNow) _writeLocalFirstManifest(manifest.batchId, writeNow.status, manifest);
}

async function _writeLocalFirstManifest(batchId, metadataStatus, preTaken = null) {
  const pending = preTaken || _metaTracker.takeManifest(batchId);
  if (!pending) return;
  // Files are always ready for archive copy after a local import, regardless of metadata
  // result. needsAttention flags the metadata issue separately so the operator is informed
  // but is not blocked from syncing files to the archive.
  const metadataComplete = metadataStatus === 'complete';
  try {
    await window.api.appendSyncJob(pending.localEventPath, {
      importId:       pending.importId,
      batchId:        pending.batchId,
      eventName:      pending.eventName,
      collectionName: pending.collectionName,
      photographer:   pending.photographer,
      fileCount:      pending.fileCount,
      files:          pending.files ?? null,
      importedAt:     pending.importedAt,
      metadataStatus,
      readyForSync:   true,
      needsAttention: !metadataComplete,
    });
    _refreshSyncQueueCard(false).catch(() => {});
    if (metadataStatus === 'complete') {
      _archiveNotice('Local import complete. Ready for sync.', () => _sqOpen(), 8000);
    }
  } catch (e) {
    console.error('[LF] Failed to append sync job:', e);
  }
}

window.api.onMetadataProgress((progress) => {
  if (!progress || !progress.batchId) return;

  if (progress.event === 'batch_start') {
    _metaBatchId        = progress.batchId;
    _metaBatchTotal     = progress.total || 0;
    _metaBatchDone      = 0;
    _metaBatchFailed    = 0;
    _metaBatchSkipped   = 0;
    _metaBatchErrors    = [];
    _metaBatchTimestamp = null; // clear until batch_complete
    _mtiShowingCompleted = false;
    // The batch's OWN event: the payload carries it for multi-event imports (main echoes the identity
    // the renderer supplied); only when absent (single-event import, retry/reapply) does this fall back
    // to the active event, exactly as before. Never infer it from Current Event UI state otherwise.
    const _startedRec = _metaTracker.start(progress, EventCreator.getActiveEventData()?.eventPath || null);
    _metaBatchEventPath  = _startedRec.eventPath;
    // Snapshot groups for AL breakdown before group state can change — from THIS batch's event.
    _metaBatchGroupsSnapshot = _metaGroupsSnapshotFor(progress.eventPath);
    _renderMetadataBadge();
    _renderMetaTitleIndicator();
    _refreshMetadataSyncCard();
    return;
  }

  const _applied = _metaTracker.apply(progress);
  if (!_applied) return;                       // unknown batch — ignored, as before
  if (progress.batchId !== _metaBatchId) {     // an earlier batch (another event) still finishing
    _onBackgroundMetadataBatch(progress, _applied);
    return;
  }

  if (progress.event === 'file_done') {
    _metaBatchDone    = progress.done    || 0;
    _metaBatchFailed  = progress.failed  || 0;
    _metaBatchSkipped = progress.skipped || 0;
    _renderMetadataBadge();
    _renderMetaTitleIndicator();
    return;
  }

  if (progress.event === 'batch_complete') {
    _metaBatchDone      = progress.done    || 0;
    _metaBatchFailed    = progress.failed  || 0;
    _metaBatchSkipped   = progress.skipped || 0;
    _metaBatchTimestamp = Date.now();
    _metaOutdatedPath   = null; // batch result replaces outdated state
    _renderMetadataBadge();
    _refreshAlMetadataPanel();
    _refreshMsApplyStatusPanel();
    _msRefreshStripAutoIngestValue();
    _refreshMetadataSyncCard();
    // Refresh durable state from disk (main.js wrote lastMetadataRun before emitting this event).
    if (_metaBatchEventPath) {
      _loadDurableMetaRun(_metaBatchEventPath).then(() => {
        _refreshAlMetadataPanel();
        _refreshMsApplyStatusPanel();
        _msRefreshStripAutoIngestValue();
        _refreshMetadataSyncCard();
      });
    }
    // Flash "Completed" in the title bar for 4s when all files succeeded
    if (_metaBatchFailed === 0) {
      _mtiShowingCompleted = true;
      _renderMetaTitleIndicator();
      setTimeout(() => { _mtiShowingCompleted = false; _renderMetaTitleIndicator(); }, 4000);
    } else {
      _renderMetaTitleIndicator();
    }
    // Show success toast only when all files passed — failures branch to batch_error below.
    if (_metaReapplyPending && _metaBatchFailed === 0) {
      _metaReapplyPending = false;
      showMessage('Reapply completed — all files tagged', 6000);
    } else if (_metaRetryPending && _metaBatchFailed === 0) {
      _metaRetryPending = false;
      showMessage('Retry completed — all files tagged', 6000);
    }
    _writeLocalFirstManifest(progress.batchId, 'complete');
    return;
  }

  if (progress.event === 'batch_error') {
    _metaBatchErrors = progress.errors || [];
    if (_metaReapplyPending) {
      _metaReapplyPending = false;
      showMessage(`Reapply completed — ${progress.failed} still failed`, 6000);
    } else if (_metaRetryPending) {
      _metaRetryPending = false;
      showMessage(`Retry completed — ${progress.failed} still failed`, 6000);
    } else {
      showMessage(`Metadata failed for ${progress.failed} file(s) — see red badge above`, 8000);
    }
    _renderMetaTitleIndicator();
    _refreshAlMetadataPanel();
    _refreshMsApplyStatusPanel();
    _msRefreshStripAutoIngestValue();
    _refreshMetadataSyncCard();
    _refreshAlErrorsPanel();
    _writeLocalFirstManifest(progress.batchId, 'failed');
  }
});

/**
 * AL breakdown snapshot for a starting batch. With an eventPath in the payload (multi-event) it is
 * taken from THAT event's isolated workspace; otherwise from the current event, as before.
 */
function _metaGroupsSnapshotFor(eventPath) {
  const ws = eventPath ? ImportSession.listWorkspaces().find(w => w.eventData?.eventPath === eventPath) : null;
  // A payload that names its event but whose workspace is gone (session reset mid-run) must not fall back to the
  // CURRENT event's groups — that would attribute another event's breakdown to this batch.
  if (eventPath && !ws) return null;
  const groups = ws ? ws.groups : GroupManager;
  const metaMode = ws
    ? importMode === 'event' && ImportSession.metaGroupingTags(ws.eventData?.event?.components).length > 1
    : isMetadataGroupingMode();
  return (metaMode && groups.hasGroups())
    ? groups.getGroups().map(g => ({ label: g.label, metadataTags: g.metadataTags, fileCount: g.files.size }))
    : null;
}

/**
 * A batch other than the most recently started one reached a terminal state (event A's metadata
 * finishing while event B is importing). Its own Local First manifest is written, and its event's
 * durable state is refreshed if that event is the one on screen. Badge/toast/counters keep following
 * the latest batch, as before.
 */
function _onBackgroundMetadataBatch(progress, applied) {
  if (!applied.terminal) return;
  if (applied.firstTerminal) {
    _writeLocalFirstManifest(progress.batchId, progress.event === 'batch_complete' ? 'complete' : 'failed');
  }
  const path = applied.rec.eventPath;
  const active = EventCreator.getActiveEventData()?.eventPath || null;
  if (path && (path === active || path === _alCurrentEventPath)) {
    _loadDurableMetaRun(path).then(() => {
      _refreshAlMetadataPanel();
      _refreshMsApplyStatusPanel();
      _msRefreshStripAutoIngestValue();
      _refreshMetadataSyncCard();
    });
  }
}

function _renderMetadataBadge() {
  const badge = document.getElementById('metadataProgressBadge');
  if (!badge) return;

  if (!_metaBatchId || _metaBatchTotal === 0) {
    badge.style.display = 'none';
    return;
  }

  const _processed = _metaBatchDone + _metaBatchFailed + _metaBatchSkipped;
  const finished   = _processed >= _metaBatchTotal;
  const pct        = Math.floor((_processed / _metaBatchTotal) * 100);

  if (finished) {
    if (_metaBatchFailed > 0) {
      badge.textContent   = `Metadata: ${_metaBatchFailed} failed`;
      badge.className     = 'metadata-badge metadata-badge--error';
      badge.style.display = '';
      badge.style.cursor  = 'pointer';
      badge.onclick       = openActivityLogModal;
    } else {
      badge.textContent   = `Metadata: tagged ${_metaBatchDone}`;
      badge.className     = 'metadata-badge metadata-badge--done';
      badge.style.display = '';
      badge.style.cursor  = '';
      badge.onclick       = null;
      setTimeout(() => { if (badge) badge.style.display = 'none'; }, 5000);
    }
  } else {
    badge.textContent   = `Metadata: ${pct}%`;
    badge.className     = 'metadata-badge';
    badge.style.display = '';
    badge.style.cursor  = '';
    badge.onclick       = null;
  }
}

function _renderMetaTitleIndicator() {
  const el    = document.getElementById('metaTitleIndicator');
  const label = document.getElementById('mtiLabel');
  if (!el || !label) return;

  if (!_autoMetadataEnabled) {
    el.dataset.state = 'off';
    label.textContent = 'Metadata: Off';
    el.title = 'Metadata: Off. Click to view metadata details.';
    return;
  }

  // Always scope to the currently active event, not the AL viewer's event.
  const activeEventPath = EventCreator.getActiveEventData()?.eventPath || null;
  const status = _computeMetaStatus(activeEventPath);

  if (status === 'running') {
    _mtiShowingCompleted = false;
    const processed = _metaBatchDone + _metaBatchFailed + _metaBatchSkipped;
    const pct = _metaBatchTotal > 0 ? Math.floor((processed / _metaBatchTotal) * 100) : 0;
    el.dataset.state  = 'running';
    label.textContent = `Metadata: ${pct}%`;
    el.title = `Metadata: Processing ${pct}%. Click to view metadata details.`;
    return;
  }

  if (status === 'outdated') {
    el.dataset.state  = 'outdated';
    label.textContent = 'Metadata: Outdated (event updated)';
    el.title = 'Metadata: Outdated (event updated). Click to view metadata details.';
    return;
  }

  // Resolve failed count from durable data if no live batch for this event.
  const durableForActive = _metaDurableRun && _metaDurableRunPath === activeEventPath;
  const failedCount = (durableForActive && (!_metaBatchId || _metaBatchEventPath !== activeEventPath))
    ? (_metaDurableRun.failed || 0)
    : _metaBatchFailed;

  if (status === 'partial') {
    _mtiShowingCompleted = false;
    el.dataset.state  = 'partial';
    label.textContent = `Metadata: Partial (${failedCount} failed)`;
    el.title = `Metadata: Partial (${failedCount} failed). Click to view metadata details.`;
    return;
  }

  if (status === 'failed') {
    _mtiShowingCompleted = false;
    el.dataset.state  = 'failed';
    label.textContent = 'Metadata: Failed';
    el.title = 'Metadata: Failed. Click to view metadata details.';
    return;
  }

  // Only show "Completed" flash if this batch was for the active event.
  if (_mtiShowingCompleted && _metaBatchEventPath === activeEventPath) {
    el.dataset.state  = 'completed';
    label.textContent = 'Metadata: Completed';
    el.title = 'Metadata: Completed. Click to view metadata details.';
    return;
  }

  if (status === 'applied') {
    el.dataset.state  = 'applied';
    label.textContent = 'Metadata: Applied';
    el.title = 'Metadata: Applied. Click to view metadata details.';
    return;
  }

  el.dataset.state  = 'idle';
  label.textContent = 'Metadata: On';
  el.title = 'Metadata: On. Click to view metadata details.';
}

window.api.onChecksumProgress(({ completed, total }) => {
  const btn = document.getElementById('runChecksumBtn');
  if (!btn) return;
  const pct = total > 0 ? Math.floor((completed / total) * 100) : 0;
  btn.innerText = `Verifying... ${pct}%`;
});

window.api.onChecksumComplete(({ failed }) => {
  const btn = document.getElementById('runChecksumBtn');
  if (!btn) return;
  if (failed === 0) {
    btn.innerHTML = `${SVG.check} Deep Verification Complete`;
    btn.classList.add('csq-success');
  } else {
    btn.innerHTML = `${SVG.warn} ${failed} file(s) failed`;
    btn.classList.add('csq-error');
  }
  window.api.getImportIndex().then(index => {
    globalImportIndex = index || {};
    });
});

// ── Source Cleanup ─────────────────────────────────────────────────────────

// EQI-4 Safe Source Cleanup (renderer/sourceCleanup.js). The pre-EQI-4 dialog deleted files permanently
// from the last import's in-memory list, and after one cleanup it removed its own Delete/Cancel buttons and
// hid its file list, so a second import's cleanup opened with nothing to act on (the second-run failure).
// Every open now re-reviews the source from durable evidence and moves verified files to the Trash.
function openSourceCleanup() {
  if (!window.SourceCleanup) return;
  const root = _csqSourceRoot || activeSource?.path || null;
  if (!root) { showMessage('Select the source to clean up first.', 5000); return; }
  const label = (activeSource && activeSource.path === root && (activeSource.label || activeSource.name)) || null;
  SourceCleanup.open({ sourceRoot: root, sourceLabel: label });
}

// ── QMZ Sequence Manager ──────────────────────────────────────────────────────

async function openQMZManager(qmzRoot, eventContext) {
  _qprCloseReview(); // defensive — a new workspace session must never inherit a prior one's PDF review state
  _qmzRoot          = qmzRoot;
  _qmzEventContext  = eventContext;
  _qmzActivePg      = null;
  _qmzActiveLocation = 'unsequenced';
  _qmzViewScope      = 'unsequenced';
  _qmzSelectedFiles  = new Set();
  _qmzSelectionAnchor = null;
  _qmzLastClickedPath = null;
  _qmzPrevFocusPath   = null;
  _qmzOpen           = true;

  // If opened from the Event Creator event list, that modal (.emm-overlay,
  // z-index 1000) would otherwise render on top of QMZ (z-index 200) and QMZ
  // would silently open "behind" it. Hide it visually — CSS class only, no
  // EventMgmt.close()/requestClose() call — so its internal _isOpen flag and
  // all EventCreator list/selection state stay completely untouched, and
  // restore it exactly as-is when QMZ closes.
  const ecModal = document.getElementById('eventMgmtModal');
  _qmzHiddenEventMgmt = !!ecModal?.classList.contains('open');
  if (_qmzHiddenEventMgmt) ecModal.classList.remove('open');

  // Full event context (e.g. "1448-01-16 _01-Urs Majlis...-London › 01-QMZ") when the
  // caller supplied it; falls back to the previous qmzRoot-derived short label
  // ("01-QMZ" / folder name) when no event title is available.
  const fallbackLabel  = qmzRoot.split(/[/\\]/).filter(Boolean).pop() || qmzRoot;
  const eventTitle     = eventContext?.eventTitle || null;
  const componentTitle = eventContext?.componentTitle || null;
  const subtitleText   = eventTitle
    ? (componentTitle ? `${eventTitle} › ${componentTitle}` : eventTitle)
    : fallbackLabel;
  const subtitleEl = document.getElementById('qmzSubtitle');
  subtitleEl.textContent = subtitleText;
  subtitleEl.title       = subtitleText; // full text on hover even when CSS-ellipsized
  document.getElementById('qmzOverlay').classList.remove('hidden');
  _qmzSetStatus('Loading…');

  // UI safety (Bug 2 forensic investigation): _qmzData is normally cleared by
  // _closeQMZManager(), but openQMZManager() itself never cleared it — so if
  // it's ever called again before a close (e.g. switching directly between
  // two QMZ sessions), the sidebar/grid could keep showing a PREVIOUS event's
  // photographers/media as real, clickable content while a slow scan (large
  // photographer folders over SMB can take many seconds — see
  // main/qmzService.js's listMediaFiles) is still in flight for the new one.
  // Clearing here, plus an explicit loading placeholder, guarantees stale
  // data can never be interacted with instead of a genuine "no media" state.
  _qmzData = null;
  const pgListEl = document.getElementById('qmzPhotographerList');
  if (pgListEl) pgListEl.innerHTML = '<div class="qmz-empty">Loading…</div>';
  const titleEl = document.getElementById('qmzCenterTitle');
  if (titleEl) titleEl.textContent = 'Loading…';
  const gridEl = document.getElementById('qmzFileGrid');
  if (gridEl) gridEl.innerHTML = '<div class="qmz-empty">Loading…</div>';

  await window.api.qmzInitRoot({ qmzRoot });
  await _qmzRefresh();
  _qmzSetStatus('');
}
// Expose so eventCreator.js (loaded before this script) can open the overlay.
window.openQMZManager = openQMZManager;

function _closeQMZManager() {
  _qprCloseReview(); // the whole workspace is closing — no review state may outlive it
  _qmzOpen           = false;
  _qmzRoot           = null;
  _qmzData           = null;
  _qmzEventContext   = null;
  _qmzActivePg       = null;
  _qmzActiveLocation = null;
  _qmzViewScope      = 'unsequenced';
  _qmzSelectedFiles  = new Set();
  _qmzSelectionAnchor = null;
  _qmzLastClickedPath = null;
  _qmzPrevFocusPath   = null;
  if (_qmzThumbObserver) { _qmzThumbObserver.disconnect(); _qmzThumbObserver = null; }
  _qmzTileMap = new Map();
  document.getElementById('qmzOverlay').classList.add('hidden');
  _qmzSetStatus('');

  if (_qmzHiddenEventMgmt) {
    document.getElementById('eventMgmtModal')?.classList.add('open');
    _qmzHiddenEventMgmt = false;
  }
  _notifyCommandLayer(); // context transition: qmz -> browse
}

async function _qmzRefresh() {
  if (!_qmzRoot) return;
  _qmzData = await window.api.qmzScanRoot({ qmzRoot: _qmzRoot });
  // Defensive: if the previously-active photographer no longer resolves in
  // the freshly-scanned data (e.g. a QMZ recovery adoption ran between opens
  // and changed the underlying keys, or the last operation emptied/renamed
  // it), clear the stale selection instead of leaving the sidebar (fresh
  // data), header (stale _qmzActivePg name), and grid (empty lookup against
  // the stale name) each showing a different, inconsistent photographer —
  // exactly the "sidebar shows X, header shows Y, grid says no media"
  // symptom this guards against. Never fabricates a fallback selection —
  // just returns to the neutral "select a photographer" state, matching
  // openQMZManager's own initial reset shape.
  if (_qmzActivePg) {
    const stillValid = _qmzViewScope === 'sequence'
      ? !!(_qmzData.sequences.find(s => s.code === _qmzActiveLocation)?.photographers?.[_qmzActivePg])
      // Stage 4 — Enroute checked separately from Unsequenced; without this branch a stale
      // refresh while viewing Enroute would incorrectly look up _qmzData.unsequenced instead
      // and always find nothing, resetting a perfectly valid Enroute selection on every scan.
      : _qmzViewScope === 'enroute'
      ? !!_qmzData.enroute?.photographers?.[_qmzActivePg]
      : !!_qmzData.unsequenced[_qmzActivePg];
    if (!stillValid) {
      _qmzActivePg        = null;
      _qmzSelectedFiles    = new Set();
      _qmzSelectionAnchor  = null;
      _qmzLastClickedPath  = null;
      _qmzPrevFocusPath    = null;
    }
  }
  _renderQMZPhotographerList();
  _renderQMZCenter();
  _renderQMZRight();
  _qmzRenderEnrouteStatus();
  _qmzUpdateActions();

  // Bug 2 perf fix, round 2: real EXIF capture dates are resolved in the
  // background, AFTER the workspace above has already rendered with each
  // file's filesystem modifiedAt as a provisional capturedAt (see
  // qmzService.js's listMediaFiles()) — never awaited here, so a
  // several-hundred/thousand-file photographer folder over SMB no longer
  // blocks the operator from seeing and using the workspace. Fire-and-forget
  // is intentional; _qmzEnrichCaptureDatesInBackground() re-renders in place
  // once real dates arrive (capturedAt isn't part of the compact command-layer
  // state schema, so that later correction doesn't need its own notify).
  _qmzEnrichCaptureDatesInBackground();
  _notifyCommandLayer(); // covers both the qmz context transition on open and every sequence-data change
}

// Resolves real EXIF capture dates for every file the just-completed scan
// marked capturedAtPending, then corrects them in place and re-renders —
// without blocking selection, thumbnails, or sequence assignment, which
// never depended on capturedAt (moves/assigns operate on file paths only).
// Captures its own target (_qmzData/_qmzRoot) at call time and discards the
// result if either changed by the time it resolves (QMZ closed, switched to
// a different event, or a newer scan already replaced this data) — never
// mutates or re-renders stale state.
function _qmzEnrichCaptureDatesInBackground() {
  if (!_qmzData) return;
  const targetData = _qmzData;
  const targetRoot = _qmzRoot;

  const pending = [];
  for (const pg of Object.values(targetData.unsequenced)) {
    for (const f of pg.files) if (f.capturedAtPending) pending.push(f);
  }
  for (const seq of targetData.sequences) {
    for (const pg of Object.values(seq.photographers)) {
      for (const f of pg.files) if (f.capturedAtPending) pending.push(f);
    }
  }
  if (!pending.length) return;

  window.api.qmzResolveCaptureDates({
    files: pending.map(f => ({ path: f.path, size: f.size, modifiedAt: f.modifiedAt, type: f.type })),
  }).then(result => {
    if (_qmzData !== targetData || _qmzRoot !== targetRoot) return; // stale — QMZ moved on, discard silently
    let changed = false;
    for (const f of pending) {
      f.capturedAtPending = false;
      const resolved = result[f.path];
      if (resolved) { f.capturedAt = resolved; changed = true; }
    }
    if (changed) {
      _renderQMZCenter();
      _renderQMZRight();
    }
  }).catch(() => { /* best-effort background enrichment — files remain fully usable with their provisional date */ });
}

function _renderQMZPhotographerList() {
  const el = document.getElementById('qmzPhotographerList');
  if (!el || !_qmzData) return;

  const { unsequenced, sequences, enroute } = _qmzData;
  const rows = [];

  // Unsequenced photographers
  const uPgs = Object.keys(unsequenced).sort();
  if (uPgs.length) {
    rows.push('<div class="qmz-pg-group-label">Unsequenced</div>');
    for (const pg of uPgs) {
      const isActive = _qmzActivePg === pg && _qmzActiveLocation === 'unsequenced';
      rows.push(`<div class="qmz-pg-row${isActive ? ' active' : ''}" data-pg="${escapeHtml(pg)}" data-loc="unsequenced">
        <span class="qmz-pg-name">${escapeHtml(pg)}</span>
        <span class="qmz-pg-count">${unsequenced[pg].count}</span>
      </div>`);
    }
  }

  // Sequenced photographers (aggregate across all sequences)
  const seqPgMap = {};
  for (const seq of sequences) {
    for (const [pg, data] of Object.entries(seq.photographers)) {
      seqPgMap[pg] = (seqPgMap[pg] || 0) + data.count;
    }
  }
  const sPgs = Object.keys(seqPgMap).sort();
  if (sPgs.length) {
    rows.push('<div class="qmz-pg-group-label">Sequenced</div>');
    for (const pg of sPgs) {
      // Jump target: the first sequence (lowest code) that has this photographer's
      // files. Previously data-loc was left blank unless the row was already
      // active, which silently routed the click to "Unsequenced" instead of
      // into the sequence — a real navigation bug even for a photographer with
      // exactly one sequence. A photographer with files in more than one
      // sequence still lands on just this first one (known limitation — no
      // full chooser here); use the right-panel sequence chips to reach others.
      const pgSeqCodes = sequences.filter(s => s.photographers[pg]?.count > 0).map(s => s.code).sort();
      const targetLoc  = pgSeqCodes[0] || 'unsequenced';
      const isActive   = _qmzActivePg === pg && _qmzViewScope === 'sequence' && _qmzActiveLocation === targetLoc;
      rows.push(`<div class="qmz-pg-row${isActive ? ' active' : ''}" data-pg="${escapeHtml(pg)}" data-loc="${escapeHtml(targetLoc)}">
        <span class="qmz-pg-name">${escapeHtml(pg)}</span>
        <span class="qmz-pg-count">${seqPgMap[pg]}</span>
      </div>`);
    }
  }

  // Enroute photographers (Stage 4) — a third group, parallel to Unsequenced/Sequenced.
  // Independent of any numbered sequence or PDF import; shown only once Enroute actually
  // has a photographer with files (an empty/not-yet-created Enroute has nothing to list
  // here — it's still reachable via the right panel's Enroute chip or the manual button).
  const ePgs = enroute ? Object.keys(enroute.photographers).sort() : [];
  if (ePgs.length) {
    rows.push('<div class="qmz-pg-group-label">Enroute</div>');
    for (const pg of ePgs) {
      const isActive = _qmzActivePg === pg && _qmzViewScope === 'enroute';
      rows.push(`<div class="qmz-pg-row${isActive ? ' active' : ''}" data-pg="${escapeHtml(pg)}" data-loc="enroute">
        <span class="qmz-pg-name">${escapeHtml(pg)}</span>
        <span class="qmz-pg-count">${enroute.photographers[pg].count}</span>
      </div>`);
    }
  }

  if (!rows.length) {
    el.innerHTML = '<div class="qmz-empty">No photographer folders found.</div>';
    return;
  }
  el.innerHTML = rows.join('');

  el.querySelectorAll('.qmz-pg-row').forEach(row => {
    row.addEventListener('click', () => {
      _qmzActivePg       = row.dataset.pg;
      _qmzActiveLocation = row.dataset.loc || 'unsequenced';
      _qmzViewScope       = _qmzActiveLocation === 'unsequenced' ? 'unsequenced'
        : _qmzActiveLocation === 'enroute' ? 'enroute' : 'sequence';
      _qmzSelectedFiles  = new Set();
      _qmzSelectionAnchor = null;
      _qmzLastClickedPath = null;
      _qmzPrevFocusPath   = null;
      _renderQMZPhotographerList();
      _renderQMZCenter();
      _renderQMZRight();
      _qmzUpdateActions();
    });
  });
}

// ── QMZ file grid — grouping/sort/tile-HTML helpers ─────────────────────────
// Deliberately independent of currentFiles/selectedFiles/tileMap/viewMode/sortKey/
// renderSessionId/thumbObserver. Reuses the same *visual* classes as the import
// screen (.file-tile/.icon-grid/.list-table/.section-header) for pixel parity,
// and the same pure formatters (thumbHtml/formatSize/formatDate/fileExt), but
// never reads or writes any import-screen state.

function _qmzGetActiveFiles() {
  if (!_qmzData) return [];
  if (_qmzViewScope === 'sequence') {
    const seq = _qmzData.sequences.find(s => s.code === _qmzActiveLocation);
    if (!seq) return [];
    // A specific photographer within the sequence (existing capability), or
    // — when no photographer is selected — every photographer's files in this
    // sequence combined (the new "review this sequence" MVP view).
    if (_qmzActivePg) return seq.photographers[_qmzActivePg]?.files || [];
    return Object.values(seq.photographers).flatMap(p => p.files);
  }
  if (_qmzViewScope === 'enroute') {
    // Mirrors the sequence branch above — Enroute behaves like a destination with its own
    // photographer subfolders, not like Unsequenced's single-photographer-only view.
    const photographers = _qmzData.enroute?.photographers || {};
    if (_qmzActivePg) return photographers[_qmzActivePg]?.files || [];
    return Object.values(photographers).flatMap(p => p.files);
  }
  if (!_qmzActivePg) return [];
  return _qmzData.unsequenced[_qmzActivePg]?.files || [];
}

// Renderer has no Node/path access — parse the immediate parent folder name
// (the photographer folder) from a file's own path string. Used so batch
// actions on an "all photographers" sequence view route each file back to
// its own photographer, never a single UI-context photographer for everyone.
function _qmzPhotographerFromPath(filePath) {
  const parts = String(filePath).split(/[/\\]/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : null;
}

function _qmzSortGroup(files) {
  const copy = [...files];
  copy.sort((a, b) => {
    let cmp = 0;
    if (_qmzSortKey === 'date') {
      // _validTimeOrEpoch (defined alongside import's own sortGroup) guards against an
      // invalid/malformed capturedAt producing NaN, which gives Array.sort unspecified
      // behavior rather than a consistent placement; falls back to epoch (oldest).
      cmp = _validTimeOrEpoch(a.capturedAt) - _validTimeOrEpoch(b.capturedAt);
      if (cmp === 0) cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    }
    else if (_qmzSortKey === 'size') cmp = (a.size ?? 0) - (b.size ?? 0);
    else                              cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    return _qmzSortDir === 'asc' ? cmp : -cmp;
  });
  return copy;
}

// Rendered path order for the active photographer/location — used for shift-click ranges.
function _qmzGetRenderedPathOrder() {
  const files = _qmzGetActiveFiles();
  return ['raw', 'photo', 'video'].flatMap(type =>
    _qmzSortGroup(files.filter(f => f.type === type)).map(f => f.path)
  );
}

function _qmzBuildIconTilesHtml(files) {
  return files.map(file => {
    const checked  = _qmzSelectedFiles.has(file.path);
    const ext      = fileExt(file.name);
    const extUp    = ext.slice(1).toUpperCase();
    const badgeCls = file.type === 'video' ? 'ext-video' : file.type === 'raw' ? 'ext-raw' : 'ext-photo';
    const tileCls  = 'file-tile' + (checked ? ' selected' : '');
    return `<div class="${tileCls}" data-path="${escapeHtml(file.path)}" data-size="${file.size}">
      <input type="checkbox" ${checked ? 'checked' : ''} data-path="${escapeHtml(file.path)}" />
      <div class="file-thumb">${thumbHtml(file)}</div>
      <div class="file-meta">
        <div class="file-meta-row">
          <div class="file-meta-left">
            <div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
            <div class="file-details">
              <span class="file-ext-badge ${badgeCls}">${extUp}</span>
              <span class="file-size">${formatSize(file.size)}</span>
            </div>
            <div class="file-date">${formatDate(file.capturedAt)}</div>
          </div>
        </div>
      </div>
    </div>`;
  }).join('');
}

function _qmzBuildListRowsHtml(files) {
  return files.map(file => {
    const checked  = _qmzSelectedFiles.has(file.path);
    const ext      = fileExt(file.name);
    const extUp    = ext.slice(1).toUpperCase();
    const badgeCls = file.type === 'video' ? 'ext-video' : file.type === 'raw' ? 'ext-raw' : 'ext-photo';
    const rowCls   = 'file-tile' + (checked ? ' selected' : '');
    return `<tr class="${rowCls}" data-path="${escapeHtml(file.path)}" data-size="${file.size}">
      <td class="lt-check"><input type="checkbox" ${checked ? 'checked' : ''} data-path="${escapeHtml(file.path)}" /></td>
      <td class="lt-thumb"><div class="list-thumb">${thumbHtml(file)}</div></td>
      <td class="lt-name"><span class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span></td>
      <td class="lt-type"><span class="file-ext-badge ${badgeCls}">${extUp}</span></td>
      <td class="lt-size">${formatSize(file.size)}</td>
      <td class="lt-date">${formatDate(file.capturedAt)}</td>
    </tr>`;
  }).join('');
}

// Mirrors import's pure groupByTime() (renderer.js) exactly, except it groups
// by file.capturedAt instead of file.modifiedAt. Import's own files never set
// capturedAt, so import's groupByTime() must stay untouched — this QMZ-local
// copy is the safe way to use QMZ's original-capture-date field without ever
// risking import's own timeline (which intentionally still groups by mtime).
function _qmzGroupByTime(files) {
  const groups = new Map();
  for (const file of files) {
    const date = file.capturedAt ? new Date(file.capturedAt) : new Date(0);
    const key  = date.toDateString() + '-' + date.getHours();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  return Array.from(groups.entries());
}

// Timeline view — mirrors import's buildTimelineHtml() structurally, reusing
// the same generic .timeline-group/.timeline-header CSS, but built from QMZ's
// own tile builders/state/grouping so it never touches
// viewMode/pairingEnabled/currentFiles or import's groupByTime().
function _qmzBuildTimelineHtml(groups) {
  if (!groups.length) return '';
  return groups.map(([key, files]) => {
    const lastDash = key.lastIndexOf('-');
    const datePart = key.slice(0, lastDash);
    const hour     = parseInt(key.slice(lastDash + 1), 10);
    const label    = `${datePart}  ·  ${String(hour).padStart(2, '0')}:00`;
    const tilesHtml = _qmzBuildIconTilesHtml(files);
    return `<div class="timeline-group">
      <div class="timeline-header">
        <span class="timeline-icon">${_SVG_CLOCK_SM}</span>
        <span class="timeline-label">${escapeHtml(label)}</span>
        <span class="section-count">${files.length} file${files.length !== 1 ? 's' : ''}</span>
      </div>
      <div class="icon-grid">${tilesHtml}</div>
    </div>`;
  }).join('');
}

function _qmzBuildSectionHtml(key, label, icon, files) {
  const sorted    = _qmzSortGroup(files);
  const count     = sorted.length;
  const tilesHtml = _qmzViewMode === 'list' ? _qmzBuildListRowsHtml(sorted) : _qmzBuildIconTilesHtml(sorted);
  return `<div class="file-section" data-qmz-group="${key}">
    <div class="section-header">
      <span class="section-icon">${icon}</span>
      <span class="section-label">${label}</span>
      <span class="section-count">${count} file${count !== 1 ? 's' : ''}</span>
    </div>
    <div class="section-body">
      ${_qmzViewMode === 'list'
        ? `<table class="list-table"><thead><tr>
             <th class="lt-check"></th><th class="lt-thumb"></th>
             <th class="lt-name">Name</th><th class="lt-type">Type</th>
             <th class="lt-size">Size</th><th class="lt-date">Date</th>
           </tr></thead><tbody>${tilesHtml}</tbody></table>`
        : `<div class="icon-grid">${tilesHtml}</div>`}
    </div>
  </div>`;
}

// ── QMZ thumbnails — fully independent lazy loader ──────────────────────────
// Reads the shared thumbCache/LRUThumbCache (cache hits are instant) and calls
// the shared window.api.getThumb/getVideoThumb IPC for misses, exactly like the
// import screen does — but owns its own IntersectionObserver + queue + capped
// concurrency counter. Deliberately does NOT call the shared requestThumbForImage()
// or touch pendingThumbQueue/activeLoads/thumbObserver/renderSessionId, since those
// are singletons keyed to the import screen's render lifecycle.
let _qmzActiveLoads = 0;
let _qmzThumbQueue  = [];
const _QMZ_MAX_CONCURRENT_LOADS = 4;

function _qmzDrainThumbQueue() {
  while (_qmzActiveLoads < _QMZ_MAX_CONCURRENT_LOADS && _qmzThumbQueue.length) {
    _qmzActiveLoads++;
    const job = _qmzThumbQueue.shift();
    job();
  }
}

function _qmzStartThumbLoad(img, srcPath, cacheKey) {
  delete img.dataset.queued;
  if (!img.isConnected || img.dataset.file !== srcPath) {
    _qmzActiveLoads--;
    _qmzDrainThumbQueue();
    return;
  }
  img.dataset.loaded = 'loading';
  if (_qmzThumbObserver) _qmzThumbObserver.unobserve(img);

  const thumbFn = (img.dataset.thumbType === 'video' && window.api.getVideoThumb)
    ? window.api.getVideoThumb
    : window.api.getThumb;

  thumbFn(srcPath)
    .then(url => {
      if (img.dataset.file !== srcPath) return;   // stale — tile reused for a different file
      if (!url) { img.dataset.loaded = 'error'; return; }
      thumbCache.set(cacheKey, url);
      safeSetImageSrc(img, url);
      const done = img.decode ? img.decode().catch(() => {}) : Promise.resolve();
      return done.then(() => {
        img.dataset.loaded = 'true';
        img.classList.add('thumb-loaded');
      });
    })
    .catch(() => { img.dataset.loaded = 'error'; })
    .finally(() => {
      _qmzActiveLoads--;
      _qmzDrainThumbQueue();
    });
}

function _qmzRequestThumb(img) {
  if (!img || !showThumbnails) return;
  if (isShuttingDown) return;
  const loadedState = img.dataset.loaded;
  if (loadedState === 'loading' || loadedState === 'true') return;
  if (img.dataset.queued) return;
  const srcPath = img.dataset.file;
  if (!srcPath) return;

  const cacheKey  = LRUThumbCache.key(srcPath, img.dataset.size || '', img.dataset.modified || '');
  const cachedUrl = thumbCache.get(cacheKey);
  if (cachedUrl) {
    safeSetImageSrc(img, cachedUrl);
    img.dataset.loaded = 'true';
    img.classList.add('thumb-loaded');
    return;
  }

  img.dataset.queued = 'true';
  _qmzThumbQueue.push(() => _qmzStartThumbLoad(img, srcPath, cacheKey));
  _qmzDrainThumbQueue();
}

function _renderQMZCenter() {
  const el      = document.getElementById('qmzFileGrid');
  const titleEl = document.getElementById('qmzCenterTitle');
  if (!el || !_qmzData) return;

  el.classList.toggle('qmz-view-list', _qmzViewMode === 'list');

  if (_qmzViewScope === 'unsequenced' && !_qmzActivePg) {
    if (titleEl) titleEl.textContent = 'Select a photographer';
    el.innerHTML = '<div class="qmz-empty">Select a photographer from the left panel.</div>';
    _qmzTileMap = new Map();
    if (_qmzThumbObserver) { _qmzThumbObserver.disconnect(); _qmzThumbObserver = null; }
    return;
  }

  if (titleEl) {
    if (_qmzViewScope === 'sequence') {
      const seq   = _qmzData.sequences.find(s => s.code === _qmzActiveLocation);
      const label = seq ? `${seq.code} — ${seq.type}` : _qmzActiveLocation;
      titleEl.textContent = _qmzActivePg ? `${label} — ${_qmzActivePg}` : `${label} — All Photographers`;
    } else if (_qmzViewScope === 'enroute') {
      titleEl.textContent = _qmzActivePg ? `Enroute — ${_qmzActivePg}` : 'Enroute — All Photographers';
    } else {
      titleEl.textContent = `${_qmzActivePg} — Unsequenced`;
    }
  }

  const files = _qmzGetActiveFiles();
  if (!files.length) {
    el.innerHTML = '<div class="qmz-empty">No media files here.</div>';
    _qmzTileMap = new Map();
    if (_qmzThumbObserver) { _qmzThumbObserver.disconnect(); _qmzThumbObserver = null; }
    return;
  }

  if (_qmzViewMode === 'timeline') {
    // _qmzGroupByTime groups by capturedAt (EXIF-preferred) — import's own
    // groupByTime() groups by modifiedAt and must stay untouched.
    el.innerHTML = _qmzBuildTimelineHtml(_qmzGroupByTime(_qmzSortGroup(files)));
  } else {
    const sections = [
      { key: 'raw',   label: 'RAW Files',   icon: _SVG_SECT_RAW,   files: files.filter(f => f.type === 'raw')   },
      { key: 'photo', label: 'Image Files', icon: _SVG_SECT_PHOTO, files: files.filter(f => f.type === 'photo') },
      { key: 'video', label: 'Video Files', icon: _SVG_SECT_VIDEO, files: files.filter(f => f.type === 'video') },
    ].filter(s => s.files.length > 0);
    el.innerHTML = sections.map(s => _qmzBuildSectionHtml(s.key, s.label, s.icon, s.files)).join('');
  }

  // Tile map scoped to this grid only — never touches the import screen's tileMap.
  // Selection interaction is handled by the delegated #qmzFileGrid listeners
  // (registered once in _initQMZListeners), not per-render listeners.
  _qmzTileMap = new Map();

  // Own IntersectionObserver, scoped to this grid element — independent of the
  // import screen's singleton thumbObserver.
  if (_qmzThumbObserver) { _qmzThumbObserver.disconnect(); _qmzThumbObserver = null; }
  _qmzThumbObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) _qmzRequestThumb(entry.target);
    });
  }, { root: el, rootMargin: '200px', threshold: 0 });

  el.querySelectorAll('.file-tile').forEach(tile => {
    if (tile.dataset.path) _qmzTileMap.set(tile.dataset.path, tile);
    const img = tile.querySelector('img.thumb-img[data-file]');
    if (img) {
      _qmzThumbObserver.observe(img);
      if (_qmzSelectedFiles.has(img.dataset.file)) _qmzRequestThumb(img);
    }
  });
}

// ── QMZ toolbar — sort/view controls ────────────────────────────────────────
// Own state (_qmzSortKey/_qmzSortDir/_qmzViewMode) and own classnames
// (.qmz-sort-btn/.qmz-view-btn) — never touches import's sortKey/viewMode or the
// page-load-time document.querySelectorAll('.sort-btn') binding.
function _qmzUpdateSortButtons() {
  document.querySelectorAll('#qmzOverlay .qmz-sort-btn').forEach(btn => {
    const active = btn.dataset.qmzSort === _qmzSortKey;
    btn.classList.toggle('qmz-active', active);
    const arrow = btn.querySelector('.qmz-sort-arrow');
    if (arrow) arrow.textContent = active ? (_qmzSortDir === 'asc' ? ' ↑' : ' ↓') : '';
  });
}

function _qmzUpdateViewButtons() {
  document.querySelectorAll('#qmzOverlay .qmz-view-btn').forEach(btn => {
    btn.classList.toggle('qmz-active', btn.dataset.qmzView === _qmzViewMode);
  });
  const toggle = document.getElementById('qmzTimelineToggle');
  if (toggle) toggle.checked = (_qmzViewMode === 'timeline');
}

function _qmzSetSort(key) {
  if (_qmzSortKey === key) {
    _qmzSortDir = _qmzSortDir === 'asc' ? 'desc' : 'asc';
  } else {
    _qmzSortKey = key;
    // "name" sorts A→Z by default; "date" defaults to ascending too (oldest capture
    // first — Part B); "size" is unchanged (largest first by default).
    _qmzSortDir = (key === 'name' || key === 'date') ? 'asc' : 'desc';
  }
  _qmzUpdateSortButtons();
  _renderQMZCenter();  // re-render only — no disk re-scan
}

function _qmzSetViewMode(mode) {
  // Remember the last Grid/List choice so the Timeline toggle can restore it
  // on OFF. Clicking Grid/List directly also naturally turns Timeline off,
  // since _qmzViewMode moves away from 'timeline' and _qmzUpdateViewButtons()
  // syncs the toggle checkbox below.
  if (mode !== 'timeline') _qmzLastNonTimelineViewMode = mode;
  if (_qmzViewMode === mode) return;
  _qmzViewMode = mode;
  _qmzUpdateViewButtons();
  _renderQMZCenter();  // re-render only — no disk re-scan
}

// Timeline toggle ON/OFF (Fix 6 — a toggle next to the label, mirroring
// import's #timelineSwitch, rather than a third exclusive view button).
function _qmzToggleTimeline(checked) {
  if (checked) {
    _qmzSetViewMode('timeline');
  } else {
    _qmzSetViewMode(_qmzLastNonTimelineViewMode || 'icon');
  }
}

// ── QMZ selection — O(1) tile updates via _qmzTileMap ───────────────────────
// Mirrors syncOneTile/syncAllTiles/handleTileClick's shift-click range logic,
// but reads/writes only _qmzTileMap/_qmzSelectedFiles/_qmzSelectionAnchor —
// never the import screen's tileMap/selectedFiles/_selectionAnchor.

function _qmzSyncOneTile(filePath) {
  const tile = _qmzTileMap.get(filePath);
  if (!tile) return;
  const checked = _qmzSelectedFiles.has(filePath);
  tile.classList.toggle('selected', checked);
  const cb = tile.querySelector('input[type="checkbox"]');
  if (cb) cb.checked = checked;
  _notifyCommandLayer();
}

function _qmzSyncAllTiles() {
  for (const [path, tile] of _qmzTileMap) {
    const checked = _qmzSelectedFiles.has(path);
    tile.classList.toggle('selected', checked);
    tile.classList.toggle('pv-focused', path === _qmzLastClickedPath);
    const cb = tile.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = checked;
  }
  _qmzPrevFocusPath = _qmzLastClickedPath;
  _notifyCommandLayer();
}

// ── QMZ preview-focus + arrow-key grid navigation ───────────────────────────
// Mirrors _setPreviewFocus/_arrowFocusTarget, reusing the generic .pv-focused
// CSS class, but reads/writes only _qmzTileMap/_qmzLastClickedPath/_qmzViewMode —
// never the import screen's tileMap/lastClickedPath/viewMode.

function _qmzSetPreviewFocus(path) {
  if (_qmzPrevFocusPath) _qmzTileMap.get(_qmzPrevFocusPath)?.classList.remove('pv-focused');
  if (path) _qmzTileMap.get(path)?.classList.add('pv-focused');
  _qmzPrevFocusPath   = path;
  _qmzLastClickedPath = path;
  _notifyCommandLayer();
}

function _qmzArrowFocusTarget(key, order) {
  const curIdx = _qmzLastClickedPath ? order.indexOf(_qmzLastClickedPath) : -1;

  if (key === 'ArrowLeft') {
    if (curIdx === -1) return order[0];
    return curIdx > 0 ? order[curIdx - 1] : null;
  }
  if (key === 'ArrowRight') {
    if (curIdx === -1) return order[0];
    return curIdx < order.length - 1 ? order[curIdx + 1] : null;
  }

  if (_qmzViewMode === 'list') {
    if (curIdx === -1) return order[0];
    const next = curIdx + (key === 'ArrowDown' ? 1 : -1);
    return (next >= 0 && next < order.length) ? order[next] : null;
  }

  // Up/Down in grid/icon mode: find tile in same visual column of next/prev row
  if (curIdx === -1) return order[0];
  const curTile = _qmzTileMap.get(_qmzLastClickedPath);
  if (!curTile) return null;

  const curRect = curTile.getBoundingClientRect();
  const TOL     = 4;
  const goDown  = key === 'ArrowDown';

  let targetY = null;
  for (const t of _qmzTileMap.values()) {
    const ty = t.getBoundingClientRect().top;
    if (goDown) {
      if (ty > curRect.top + TOL && (targetY === null || ty < targetY)) targetY = ty;
    } else {
      if (ty < curRect.top - TOL && (targetY === null || ty > targetY)) targetY = ty;
    }
  }
  if (targetY === null) return null;

  const curCX = curRect.left + curRect.width / 2;
  let best = null, bestD = Infinity;
  for (const [path, t] of _qmzTileMap) {
    const r = t.getBoundingClientRect();
    if (Math.abs(r.top - targetY) <= TOL) {
      const d = Math.abs((r.left + r.width / 2) - curCX);
      if (d < bestD) { bestD = d; best = path; }
    }
  }
  return best;
}

/**
 * Plain click / checkbox toggle: toggles this file's selection, sets anchor.
 * Shift-click (with an existing, still-valid anchor): range-selects from the
 * anchor to filePath (adds only — matches import's shift-click semantics).
 */
function _qmzHandleTileClick(filePath, shiftKey) {
  const order = _qmzGetRenderedPathOrder();
  if (_qmzSelectionAnchor && !order.includes(_qmzSelectionAnchor)) {
    _qmzSelectionAnchor = null;
  }

  if (shiftKey && _qmzSelectionAnchor && _qmzSelectionAnchor !== filePath) {
    const a = order.indexOf(_qmzSelectionAnchor);
    const b = order.indexOf(filePath);
    if (a !== -1 && b !== -1) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      order.slice(lo, hi + 1).forEach(p => _qmzSelectedFiles.add(p));
      _qmzLastClickedPath = filePath;
      _qmzSyncAllTiles();
      _qmzUpdateActions();
      return;
    }
  }

  if (_qmzSelectedFiles.has(filePath)) _qmzSelectedFiles.delete(filePath);
  else _qmzSelectedFiles.add(filePath);
  _qmzSelectionAnchor  = filePath;
  _qmzSetPreviewFocus(filePath);
  _qmzSyncOneTile(filePath);
  _qmzUpdateActions();
}

function _renderQMZRight() {
  const el = document.getElementById('qmzSequenceList');
  if (!el || !_qmzData) return;

  const { sequences, enroute } = _qmzData;

  // Enroute chip — Stage 4: always shown once Enroute exists on disk (created either via the
  // manual "Create Enroute Folder" button or a confirmed PDF-review import), parallel to the
  // numbered sequence chips but visually distinct and with no edit/remove actions (there is no
  // number/type to edit, and removal isn't part of this feature — see ensureEnroute()'s own
  // "never deleted automatically" guarantee in main/qmzService.js).
  let enrouteChipHtml = '';
  if (enroute?.exists) {
    const total    = Object.values(enroute.photographers).reduce((s, p) => s + p.count, 0);
    const isActive = _qmzViewScope === 'enroute';
    enrouteChipHtml = `<div class="qmz-seq-chip qmz-enroute-chip${isActive ? ' active' : ''}" data-enroute="1" role="button" tabindex="0" title="Review files in Enroute">
      <span class="qmz-seq-chip-code">Enroute</span>
      <span class="qmz-seq-chip-type">Not associated with a numbered sequence</span>
      <span class="qmz-seq-chip-count">${total}</span>
    </div>`;
  }

  if (!sequences.length && !enrouteChipHtml) {
    el.innerHTML = '<div class="qmz-empty">No sequences yet.<br>Add one below.</div>';
    return;
  }

  // Durable Nikah is persisted only in state.sequences (see qmzService.js's createSequence /
  // removeSequenceNikah) — this scanned `sequences` array is folder-derived and has no
  // awareness of it, so cross-reference by code to find the badge for each chip.
  const stateSeqByCode = new Map((_qmzData.state?.sequences || []).map(s => [s.code, s]));

  el.innerHTML = enrouteChipHtml + sequences.map(seq => {
    const total    = Object.values(seq.photographers).reduce((s, p) => s + p.count, 0);
    const isActive = _qmzViewScope === 'sequence' && _qmzActiveLocation === seq.code;
    const hasNikah = !!stateSeqByCode.get(seq.code)?.additionalActivities?.includes('Nikah');
    const nikahHtml = hasNikah
      ? `<span class="qmz-seq-chip-nikah" data-action="remove-nikah" data-code="${escapeHtml(seq.code)}" title="Click to remove the Nikah designation from ${escapeHtml(seq.code)}">Nikah</span>`
      : '';
    return `<div class="qmz-seq-chip ${seq.letter.toLowerCase()}${isActive ? ' active' : ''}" data-code="${escapeHtml(seq.code)}" role="button" tabindex="0" title="Review files in ${escapeHtml(seq.code)}">
      <span class="qmz-seq-chip-code">${escapeHtml(seq.code)}</span>
      <span class="qmz-seq-chip-type">${escapeHtml(seq.type)}</span>
      ${nikahHtml}
      <span class="qmz-seq-chip-count">${total}</span>
      <span class="qmz-seq-chip-actions">
        <button class="qmz-seq-chip-action" data-action="edit" data-code="${escapeHtml(seq.code)}" data-letter="${escapeHtml(seq.letter)}" title="Edit sequence type" aria-label="Edit sequence type">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
        </button>
        <button class="qmz-seq-chip-action qmz-seq-chip-action--danger" data-action="remove" data-code="${escapeHtml(seq.code)}" title="Remove sequence" aria-label="Remove sequence">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </span>
    </div>`;
  }).join('');

  // Clicking a chip reviews that sequence's files (Fix 3) — assignment happens
  // via the dedicated "Assign Selected" number input + Enter (_qmzHandleAssignByNumber),
  // which already fully covers the assign workflow without this ambiguity. The Enroute
  // chip (data-enroute="1", no data-code) routes to _qmzViewEnroute() instead.
  el.querySelectorAll('.qmz-seq-chip').forEach(chip => {
    const viewFn = chip.dataset.enroute ? _qmzViewEnroute : () => _qmzViewSequence(chip.dataset.code);
    chip.addEventListener('click', viewFn);
    chip.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); viewFn(); }
    });
  });
  el.querySelectorAll('.qmz-seq-chip-action[data-action="edit"]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation(); // don't also trigger the chip's own "view sequence" click
      _qmzHandleEditSequence(btn.dataset.code, btn.dataset.letter);
    });
  });
  el.querySelectorAll('.qmz-seq-chip-action[data-action="remove"]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      _qmzHandleRemoveSequence(btn.dataset.code);
    });
  });
  el.querySelectorAll('.qmz-seq-chip-nikah[data-action="remove-nikah"]').forEach(badge => {
    badge.addEventListener('click', e => {
      e.stopPropagation(); // don't also trigger the chip's own "view sequence" click
      _qmzHandleRemoveNikah(badge.dataset.code);
    });
  });
}

// Edit — reuses the existing create-while-assigning type chooser UI as a
// compact "pick the new type" picker; MVP-blocked (backend-enforced) when the
// sequence has any files.
async function _qmzHandleEditSequence(code, currentLetter) {
  // "QMZ Sequence Enhancements" extends the edit-type chooser to all six QMZ types (was
  // Q/M/Z only — MZ/O/AQ are equally valid edit targets, same as everywhere else).
  const otherLetters = ['Q', 'M', 'Z', 'MZ', 'O', 'AQ'].filter(l => l !== currentLetter);
  _qmzShowTypeChooser(
    `Change ${code}'s type to:`,
    async (letter) => {
      const r = await window.api.qmzEditSequence({ qmzRoot: _qmzRoot, code, newLetter: letter });
      _qmzSetStatus(r.ok ? `${code} changed to ${r.code}` : (r.error || 'Edit failed'), r.ok ? 'ok' : 'err');
      if (r.ok) await _qmzRefresh();
    },
    otherLetters
  );
}

// Remove — confirmation wording explicitly says only the empty sequence
// folder is removed, never media files (backend also enforces this).
async function _qmzHandleRemoveSequence(code) {
  const confirmed = window.confirm(
    `Remove sequence ${code}?\n\nThis removes the empty sequence folder only. No media files will be deleted.`
  );
  if (!confirmed) return;
  const r = await window.api.qmzRemoveSequence({ qmzRoot: _qmzRoot, code });
  _qmzSetStatus(r.ok ? `Removed ${code}` : (r.error || 'Remove failed'), r.ok ? 'ok' : 'err');
  if (r.ok) {
    if (_qmzViewScope === 'sequence' && _qmzActiveLocation === code) {
      _qmzViewScope      = 'unsequenced';
      _qmzActiveLocation = 'unsequenced';
      _qmzActivePg       = null;
    }
    await _qmzRefresh();
  }
}

// Operator correction (Phase 6, "Implement Durable QMZ Nikah Sequence Information") — removes
// only the persisted Nikah designation, never the sequence folder/code itself. Reuses the exact
// window.confirm() pattern already used by _qmzHandleRemoveSequence above.
async function _qmzHandleRemoveNikah(code) {
  const confirmed = window.confirm(
    `Remove the Nikah designation from ${code}?\n\nThis only clears the saved Nikah note. The sequence folder and its files are unaffected.`
  );
  if (!confirmed) return;
  const r = await window.api.qmzRemoveSequenceNikah({ qmzRoot: _qmzRoot, code });
  _qmzSetStatus(r.ok ? `Removed Nikah from ${code}` : (r.error || 'Remove failed'), r.ok ? 'ok' : 'err');
  if (r.ok) await _qmzRefresh();
}

// Switch the center panel to review every photographer's files inside a
// sequence (MVP scope from Fix 3 — "all photographers" combined view).
function _qmzViewSequence(code) {
  _qmzViewScope        = 'sequence';
  _qmzActiveLocation   = code;
  _qmzActivePg         = null;
  _qmzSelectedFiles    = new Set();
  _qmzSelectionAnchor  = null;
  _qmzLastClickedPath  = null;
  _qmzPrevFocusPath    = null;
  _renderQMZPhotographerList();
  _renderQMZCenter();
  _renderQMZRight();
  _qmzUpdateActions();
}

// Stage 4 — mirrors _qmzViewSequence() exactly, for the Enroute destination.
function _qmzViewEnroute() {
  _qmzViewScope        = 'enroute';
  _qmzActiveLocation   = 'enroute';
  _qmzActivePg         = null;
  _qmzSelectedFiles    = new Set();
  _qmzSelectionAnchor  = null;
  _qmzLastClickedPath  = null;
  _qmzPrevFocusPath    = null;
  _renderQMZPhotographerList();
  _renderQMZCenter();
  _renderQMZRight();
  _qmzUpdateActions();
}

function _qmzUpdateActions() {
  const hasSel     = _qmzSelectedFiles.size > 0;
  const notUseq    = _qmzViewScope !== 'unsequenced';
  const notEnroute = _qmzViewScope !== 'enroute';
  const hasContext = _qmzActivePg || _qmzViewScope === 'sequence' || _qmzViewScope === 'enroute'; // sequence/enroute views can be "all photographers" (no active pg)
  document.getElementById('qmzMoveUnsequencedBtn').disabled = !(hasSel && notUseq);
  const moveEnrouteBtn = document.getElementById('qmzMoveEnrouteBtn');
  if (moveEnrouteBtn) moveEnrouteBtn.disabled = !(hasSel && notEnroute);
  document.getElementById('qmzQueueMetaBtn').disabled       = !hasSel;
  document.getElementById('qmzSelectAllBtn').disabled       = !hasContext;
  const clearBtn = document.getElementById('qmzClearSelBtn');
  if (clearBtn) clearBtn.disabled = !hasSel;
  const selCountEl = document.getElementById('qmzSelCount');
  if (selCountEl) selCountEl.textContent = hasSel ? `${_qmzSelectedFiles.size} selected` : '';
}

function _qmzSetStatus(msg, cls) {
  const el = document.getElementById('qmzStatus');
  if (!el) return;
  el.textContent = msg;
  el.className   = cls ? `qmz-status ${cls}` : 'qmz-status';
}

// _qmzAutoQueueMetadata's applyBatch call is fire-and-forget from the renderer's
// perspective (qmz:queueMetadata resolves immediately, before tagging finishes), so
// the "metadata queued" status set right after it is not the final outcome. This
// listener is the only place QMZ metadata failures/ambiguity actually surface —
// without it they were previously silent.
if (window.api.onQmzMetadataProgress) {
  window.api.onQmzMetadataProgress((progress) => {
    if (!progress || progress.event !== 'batch_complete' || !_qmzOpen) return;
    const failed    = progress.failed    || 0;
    const ambiguous = progress.ambiguous || 0;
    const partial   = progress.partial   || 0;
    if (failed || ambiguous || partial) {
      _qmzSetStatus(
        `Metadata: ${failed} failed, ${ambiguous} ambiguous, ${partial} partial (of ${progress.total || 0})`,
        'err'
      );
    }
  });
}

// Queue metadata for the given files at their current (post-move) paths.
// Called automatically after every successful assign; never writes the sequence code.
//
// "Check scan, edit, photo routing, removal, and re-import for places that independently
// reinterpret the directory name" — this function used to take the LAST CHARACTER of
// `sequenceCode` as the type letter, which silently broke for ANY labeled sequence whose
// label doesn't happen to end in Q/M/Z ("02Q-Maghrib Isha Namaz" ends in "z" from "Namaz",
// tagging nothing at all) and silently mistagged every MZ/O/AQ/N sequence too (MZ's own last
// letter "Z" was read as plain Ziyafat). The authoritative type for a given code always lives
// in `_qmzData.sequences` (itself sourced from qmzService.js's own scanRoot(), which now
// prefers a saved qmz-sequences.json record's own structured fields over re-deriving
// anything from the code string) — looked up here by exact code match instead. Falls back to
// the old last-character heuristic only as a last resort if the sequence is somehow not
// (yet) in `_qmzData` (e.g. called in the brief window right after creation, before the next
// `_qmzRefresh()`), preserving old behavior for that one edge case rather than tagging nothing.
async function _qmzAutoQueueMetadata(sequenceCode, filePaths, photographerName) {
  const scanned = (_qmzData?.sequences || []).find(s => s.code === sequenceCode);
  let typeTags;
  if (scanned) {
    typeTags = scanned.type ? [scanned.type] : [];
  } else {
    const typeMap = { Q: 'Qadam', M: 'Majlis', Z: 'Ziyafat' };
    const letter  = sequenceCode[sequenceCode.length - 1];
    typeTags = typeMap[letter] ? [typeMap[letter]] : [];
  }
  if (!typeTags.length) return;
  const batchId = `qmz-${Date.now()}`;
  const files   = filePaths.map(dest => ({ dest, photographer: photographerName }));
  const ctx     = {
    component:        _qmzEventContext?.component || null,
    explicitTags:      typeTags,
    hijriDate:         _qmzEventContext?.hijriDate || null,
    eventDescription:  _qmzEventContext?.eventTitle || null,
    eventJsonPath:     _qmzEventContext?.eventJsonPath
      ? (_qmzEventContext.eventJsonPath.replace(/[\\/]+$/, '') + '/event.json')
      : null,
  };
  await window.api.qmzQueueMetadata({ batchId, files, context: ctx });
}

// Groups paths by their own photographer folder (derived from the path itself,
// not the current UI context) so batch actions stay correct even when viewing
// an "all photographers" sequence — where the selection can span photographers
// and each file must be routed back to its own photographer folder.
function _qmzGroupPathsByPhotographer(paths) {
  const byPg = new Map();
  for (const p of paths) {
    const pg = _qmzActivePg || _qmzPhotographerFromPath(p);
    if (!pg) continue;
    if (!byPg.has(pg)) byPg.set(pg, []);
    byPg.get(pg).push(p);
  }
  return byPg;
}

// "QMZ Sorting Workflow Optimization" — reusable scroll-reset for the file-grid scroll
// container, used ONLY after a fully successful assignment (see this function's own call
// site below). #qmzFileGrid's own innerHTML is rebuilt on every _qmzRefresh() (via
// _renderQMZCenter()) but that never touches its scrollTop — the same DOM node persists
// across refreshes, so its scroll position is retained by ordinary DOM behavior, not by any
// intentional preservation logic. This is the actual root cause of "the workspace stays
// scrolled where it was" — confirmed by reading _renderQMZCenter() directly, not assumed.
function _qmzScrollFileGridToTop() {
  const grid = document.getElementById('qmzFileGrid');
  if (grid) grid.scrollTop = 0;
}

// The ONE shared QMZ assignment engine — called by every existing entry point
// (_qmzHandleAssignByNumber's single-match/ambiguous-match/create-then-assign branches via
// _qmzAssignSelectionToSequenceCode, and commandManager.js's qmz.assignToSequence command via
// the same wrapper) and now also by Quick Assign. Returns a result object (not a bare
// boolean) so callers can distinguish complete success / partial failure / complete failure
// — _qmzAssignSelectionToSequenceCode's own boolean contract (consumed by the MX Console
// bridge via `=== true`) is preserved unchanged; it is a thin wrapper around this function,
// not this function itself.
async function _qmzAssignToSequence(sequenceCode) {
  if (!_qmzRoot || !_qmzSelectedFiles.size) return { attempted: false, movedTotal: 0, errorTotal: 0, totalRequested: 0 };
  const filesToMove = [..._qmzSelectedFiles];
  const totalRequested = filesToMove.length;
  const byPg = _qmzGroupPathsByPhotographer(filesToMove);
  _qmzSetStatus(`Moving ${filesToMove.length} file(s) to ${sequenceCode}…`);
  let movedTotal = 0, errorTotal = 0;
  const movedPaths = [];
  for (const [pg, paths] of byPg) {
    const result = await window.api.qmzMoveToSequence({
      qmzRoot: _qmzRoot,
      filePaths: paths,
      sequenceCode,
      photographerName: pg,
    });
    // A batch result's `moved` array can be non-empty even when `result.ok` is false — a
    // photographer batch with ONE failing file still reports every file that DID move
    // alongside the errors (see main/qmzService.js's moveFilesToSequence: `ok` is
    // `errors.length === 0`, not "nothing moved"). Counting/removing-from-selection only
    // inside the `result.ok` branch silently under-counted movedTotal and left a file that
    // had ALREADY physically moved still marked "selected" in the UI on any partial batch
    // failure — fixed here so both entry points report and track selection accurately.
    if (result.moved?.length) {
      movedTotal += result.moved.length;
      for (const m of result.moved) movedPaths.push(m.src);
    }
    if (!result.ok) errorTotal += result.errors.length;
    if (result.ok) {
      // Auto-queue metadata with the type keyword for the moved files' new paths
      const movedDests = result.moved.map(m => m.dest);
      await _qmzAutoQueueMetadata(sequenceCode, movedDests, pg);
    }
  }
  _qmzSetStatus(
    errorTotal ? `Moved ${movedTotal}, ${errorTotal} error(s) moving to ${sequenceCode}` : `Moved ${movedTotal} to ${sequenceCode} — metadata queued`,
    errorTotal ? 'err' : 'ok'
  );
  // Only files that actually moved leave the selection — a file that failed to move stays
  // selected so the operator can inspect or retry it, rather than silently losing track of
  // it (previously this unconditionally cleared the ENTIRE selection regardless of outcome).
  for (const p of movedPaths) _qmzSelectedFiles.delete(p);
  await _qmzRefresh();
  // Scroll-to-top only on a COMPLETE success (zero errors, at least one file moved) — shared
  // by every caller of this function, so the sidebar's own "Assign Selected" gets it too,
  // not just Quick Assign. A cancelled/invalid/failed/partial attempt never reaches here with
  // errorTotal === 0, so scroll position is naturally preserved in every other case.
  if (errorTotal === 0 && movedTotal > 0) _qmzScrollFileGridToTop();
  return { attempted: true, movedTotal, errorTotal, totalRequested };
}

/**
 * Assigns the current QMZ selection to an EXISTING sequence identified by
 * its exact code (e.g. "01Q") — never creates one, never guesses a type.
 * Shared by _qmzHandleAssignByNumber's single-match branch (below) and
 * commandManager.js's qmz.assignToSequence command: both call this, not two
 * separate implementations. The real move (_qmzAssignToSequence) is already
 * the single primitive every existing QMZ path used; the only thing this
 * adds is the existence check against the live _qmzData.sequences list —
 * moveFilesToSequence's own main-process handler would otherwise silently
 * mkdir a destination for ANY syntactically valid code, existing or not
 * (see main/qmzService.js), which is exactly the silent-substitution/
 * auto-creation this primitive exists to prevent at the renderer boundary.
 * @returns {Promise<boolean>} true if assignment was attempted (a real,
 *   existing sequence and a non-empty selection); false otherwise. This
 *   boolean contract is unchanged by "QMZ Sorting Workflow Optimization" —
 *   commandManager.js's qmz.assignToSequence command checks it via
 *   `result === true` (strict equality), so _qmzAssignToSequence's own
 *   richer { attempted, movedTotal, errorTotal, totalRequested } result is
 *   deliberately translated back down to a plain boolean here rather than
 *   passed through, to avoid breaking that MX Console bridge contract.
 */
async function _qmzAssignSelectionToSequenceCode(sequenceCode) {
  if (!_qmzRoot || !_qmzSelectedFiles.size) return false;
  const exists = (_qmzData?.sequences || []).some(s => s.code === sequenceCode);
  if (!exists) return false;
  const result = await _qmzAssignToSequence(sequenceCode);
  return !!result.attempted;
}

// ════════════════════════════════════════════════════════════════════════════
// "QMZ Sorting Workflow Optimization" — Quick Assign (Phase 2-6)
//
// A keyboard-driven popup that lets the operator type a sequence number (or full code)
// and press Enter to assign the current selection — without reaching for the mouse or the
// right-hand sidebar's "Assign Selected" field. Resolution and the actual move both reuse
// the EXACT same primitives the sidebar already uses (_qmzData.sequences as the
// authoritative destination list, _qmzAssignToSequence as the one move engine) — this is
// a second ENTRY POINT, never a second assignment engine.
// ════════════════════════════════════════════════════════════════════════════

let _qmzQaOpen            = false;
let _qmzAssignInFlight     = false; // shared busy flag — also guards re-opening while a move is running
let _qmzQaMatches          = [];    // ambiguous-destination candidates, when the typed input matches >1 sequence
let _qmzQaActiveMatchIndex = 0;
let _qmzQaFocusReturnEl    = null;

// Recognized type letters, longest-first — see _qmzQaParseInput's own comment for exactly
// why the 2-letter alternatives (MZ/AQ) MUST be tried before the 1-letter ones (Q/M/Z/O).
const QMZ_QA_TWO_LETTER_TYPES = ['MZ', 'AQ'];
const QMZ_QA_ONE_LETTER_TYPES = ['Q', 'M', 'Z', 'O'];

/**
 * Parses a raw Quick Assign input string into { number, suffix, type } — purely a string-
 * shaping step (mirrors the established _qprSplitSequenceInput precedent elsewhere in this
 * file: syntax parsing only, never the authoritative accept/reject decision). `type` is null
 * when the operator typed a number (optionally with a suffix) but no type letter at all —
 * that is resolved against the live sequence list by _qmzQaResolve, never guessed here.
 *
 * The 2-letter type alternatives are checked BEFORE the 1-letter ones specifically to avoid
 * a real ambiguity: a naive "take one trailing letter as an optional suffix, then whatever's
 * left as the type" parse would misread "06AQ" as suffix="a"+type="Q" (wrong — "06AQ" has NO
 * suffix, type is "AQ") the moment a 1-letter type alternative is tried first and happens to
 * match the tail. Checking the 2-letter alternatives first and taking the first one that
 * matches the string's actual tail resolves this correctly for every case traced through
 * ("06AQ", "05MZ", "03aAQ", "12aM", "25Z", "03a", "04", ...).
 */
function _qmzQaParseInput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const upper = s.toUpperCase();
  let type = null, rest = s;
  for (const t of QMZ_QA_TWO_LETTER_TYPES) {
    if (upper.length > 2 && upper.endsWith(t) && /^[A-Za-z]{2}$/.test(s.slice(-2))) { type = t; rest = s.slice(0, -2); break; }
  }
  if (!type) {
    for (const t of QMZ_QA_ONE_LETTER_TYPES) {
      if (upper.endsWith(t) && /^[A-Za-z]$/.test(s.slice(-1))) { type = t; rest = s.slice(0, -1); break; }
    }
  }
  const m = /^(\d{1,2})([A-Za-z]?)$/.exec(rest);
  if (!m) return null;
  const number = parseInt(m[1], 10);
  const suffix = (m[2] || '').toLowerCase();
  return { number, suffix, type };
}

/**
 * Resolves a parsed { number, suffix, type } against the live, authoritative
 * _qmzData.sequences list (the SAME source of truth the sidebar's chip list and
 * _qmzHandleAssignByNumber's own chooser already use — never a separate/cached copy).
 * Suffix matching is independent of type (4E): filtering by (number, suffix) alone, before
 * ever looking at type, is what makes "03a" resolve to whichever single type occupies that
 * exact insertion position, regardless of which type that happens to be. Multiple matches
 * can only occur when suffix is empty (a bare number may host more than one type — e.g.
 * "03Q" and "03M" coexisting — the insertion-position duplicate-prevention feature already
 * guarantees a non-empty suffix position can never have more than one occupant).
 * @returns {{kind:'invalid'}|{kind:'notfound'}|{kind:'exact',code,seq}|{kind:'ambiguous',matches}}
 */
function _qmzQaResolve(raw) {
  const parsed = _qmzQaParseInput(raw);
  if (!parsed) return { kind: 'invalid' };
  const sequences = _qmzData?.sequences || [];
  const bySuffix = sequences.filter(s => s.number === parsed.number && s.suffix === parsed.suffix);
  if (parsed.type) {
    const exact = bySuffix.find(s => s.letter === parsed.type);
    return exact ? { kind: 'exact', code: exact.code, seq: exact } : { kind: 'notfound' };
  }
  if (bySuffix.length === 0) return { kind: 'notfound' };
  if (bySuffix.length === 1) return { kind: 'exact', code: bySuffix[0].code, seq: bySuffix[0] };
  return { kind: 'ambiguous', matches: bySuffix };
}

function _qmzQaSelectedCount() { return _qmzSelectedFiles.size; }

// 2A — activation conditions. Mirrors the existing QMZ-scoped "S" shortcut's own guard
// shape (same keydown handler, same early-return-when-editable convention) plus the
// feature-specific checks this brief requires (selection non-empty, no nested modal open,
// no move already in flight).
function _qmzCanOpenQuickAssign() {
  if (!_qmzOpen) return false;
  if (_qmzQaOpen || _qmzAssignInFlight) return false;
  if (_qprOpen || _previewOpen) return false;
  // _isAnyBlockingOverlayOpen() is deliberately NOT checked here, matching openPreview()'s
  // own established "!_qmzOpen && _isAnyBlockingOverlayOpen()" convention (see that
  // function's own comment): when QMZ is opened from the real Event Management → "Sequence
  // Folders" flow, EventMgmt.isOpen() stays true the WHOLE time QMZ is open — only its CSS
  // visibility was toggled, not its internal state (see the Escape-key handler's own
  // "EventMgmt.isOpen() && !_qmzOpen" guard for the exact same reasoning). Since _qmzOpen is
  // already confirmed true above, checking this here would silently block Quick Assign for
  // every real operator who reaches QMZ through that normal entry point — confirmed live via
  // an actual operator session (EventMgmt.isOpen() === true, _qmzOpen === true, a valid
  // selection, no stale focus, and Option/Alt+A still doing nothing until this was removed).
  if (!_qmzSelectedFiles.size) return false;
  if (_isEditableTarget(document.activeElement)) return false;
  return true;
}

function _qmzOpenQuickAssign() {
  if (!_qmzCanOpenQuickAssign()) return;
  _qmzQaFocusReturnEl = document.activeElement;
  _qmzQaMatches = [];
  _qmzQaActiveMatchIndex = 0;
  const overlay = document.getElementById('qmzQuickAssignOverlay');
  const input   = document.getElementById('qmzQaInput');
  const count   = document.getElementById('qmzQaCount');
  if (!overlay || !input) return;
  const n = _qmzQaSelectedCount();
  if (count) count.textContent = `${n} photograph${n === 1 ? '' : 's'} selected`;
  input.value = '';
  input.classList.remove('qmz-qa-input-error');
  _qmzQaRenderPreview({ kind: 'invalid' }, '');
  overlay.classList.remove('hidden');
  _qmzQaOpen = true;
  // Focus synchronously; a 0ms timeout guarantees focus lands after the overlay's own
  // `hidden` class removal has been applied (display:none -> flex), matching the pattern
  // already used elsewhere in this file for focusing an element in a just-shown container.
  input.focus();
  setTimeout(() => input.focus(), 0);
}

function _qmzCloseQuickAssign() {
  const overlay = document.getElementById('qmzQuickAssignOverlay');
  if (overlay) overlay.classList.add('hidden');
  _qmzQaOpen = false;
  _qmzQaMatches = [];
  _qmzQaActiveMatchIndex = 0;
  // Restore focus to wherever it was before Quick Assign opened (5B/Phase 8 — focus must
  // never stay trapped inside a now-hidden popup); fall back to the file grid itself if the
  // original element is gone (e.g. a re-render replaced it).
  const fallback = document.getElementById('qmzFileGrid');
  const target = (_qmzQaFocusReturnEl && document.contains(_qmzQaFocusReturnEl)) ? _qmzQaFocusReturnEl : fallback;
  _qmzQaFocusReturnEl = null;
  target?.focus?.();
}

function _qmzQaRenderMatches() {
  const el = document.getElementById('qmzQaMatches');
  if (!el) return;
  if (!_qmzQaMatches.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.classList.remove('hidden');
  el.innerHTML = _qmzQaMatches.map((s, i) => `
    <div class="qmz-qa-match${i === _qmzQaActiveMatchIndex ? ' qmz-active' : ''}" data-qa-index="${i}" role="option" aria-selected="${i === _qmzQaActiveMatchIndex}">
      <span>${escapeHtml(s.code)}</span><span class="qmz-qa-match-type">${escapeHtml(s.type)}</span>
    </div>`).join('');
}

// Live preview — re-resolves on every keystroke so the operator always sees the TRUE
// current state (3B/4F: never a stale/cached count or destination), including an inline
// "not found" message before Enter is ever pressed.
function _qmzQaRenderPreview(resolution, raw) {
  const previewEl = document.getElementById('qmzQaPreview');
  const inputEl   = document.getElementById('qmzQaInput');
  if (!previewEl) return;
  inputEl?.classList.remove('qmz-qa-input-error');
  previewEl.classList.remove('qmz-qa-error-text');
  if (!raw) { previewEl.textContent = ''; _qmzQaMatches = []; _qmzQaRenderMatches(); return; }
  switch (resolution.kind) {
    case 'exact':
      previewEl.textContent = `${resolution.code} — ${resolution.seq.type}`;
      _qmzQaMatches = [];
      _qmzQaRenderMatches();
      break;
    case 'ambiguous':
      previewEl.textContent = 'Multiple matches — choose one';
      _qmzQaMatches = resolution.matches;
      _qmzQaActiveMatchIndex = 0;
      _qmzQaRenderMatches();
      break;
    case 'notfound': {
      const parsed = _qmzQaParseInput(raw);
      const shown = parsed ? `${String(parsed.number).padStart(2, '0')}${parsed.suffix}` : raw;
      previewEl.textContent = `Sequence ${shown} not found.`;
      previewEl.classList.add('qmz-qa-error-text');
      inputEl?.classList.add('qmz-qa-input-error');
      _qmzQaMatches = [];
      _qmzQaRenderMatches();
      break;
    }
    default:
      previewEl.textContent = 'Invalid sequence format.';
      previewEl.classList.add('qmz-qa-error-text');
      inputEl?.classList.add('qmz-qa-input-error');
      _qmzQaMatches = [];
      _qmzQaRenderMatches();
  }
}

function _qmzQaHandleInput() {
  const raw = document.getElementById('qmzQaInput')?.value || '';
  _qmzQaRenderPreview(_qmzQaResolve(raw), raw);
}

function _qmzQaSetBusy(busy) {
  const popup = document.querySelector('#qmzQuickAssignOverlay .qmz-qa-popup');
  const input = document.getElementById('qmzQaInput');
  popup?.classList.toggle('qmz-qa-busy', busy);
  if (input) input.disabled = busy;
}

// 5A/6A-6C — Enter submission. Resolves the destination fresh (never trusts a result cached
// from an earlier keystroke), revalidates it still exists immediately before assigning
// (4F — a sequence could in principle have been removed between resolution and submission),
// invokes the one shared engine, and WAITS for its real result before deciding what to do —
// never treats dispatching the IPC call itself as success.
async function _qmzQaHandleSubmit() {
  if (_qmzAssignInFlight) return; // 5C — no duplicate/overlapping submissions
  const raw = document.getElementById('qmzQaInput')?.value || '';
  const resolution = _qmzQaResolve(raw);

  let code = null;
  if (resolution.kind === 'exact') {
    code = resolution.code;
  } else if (resolution.kind === 'ambiguous') {
    const chosen = _qmzQaMatches[_qmzQaActiveMatchIndex];
    if (chosen) code = chosen.code;
  }
  if (!code) { _qmzQaRenderPreview(resolution, raw); return; } // 4C/4D — never guess; keep popup open

  if (!_qmzSelectedFiles.size) { _qmzCloseQuickAssign(); return; } // defensive — selection vanished underneath the popup

  // Revalidate immediately before assigning (4F) — the destination must still exist in the
  // live, current scan, not just at the moment it was first resolved.
  const stillExists = (_qmzData?.sequences || []).some(s => s.code === code);
  if (!stillExists) { _qmzQaRenderPreview({ kind: 'notfound' }, raw); return; }

  _qmzAssignInFlight = true;
  _qmzQaSetBusy(true);
  try {
    const result = await _qmzAssignToSequence(code);
    if (result.attempted && result.errorTotal === 0 && result.movedTotal > 0) {
      _qmzCloseQuickAssign(); // 6A — complete success only
    } else {
      // 6B/6C — complete or partial failure: report accurately, keep the popup open and
      // usable for correction/retry, never claim success. _qmzAssignToSequence's own
      // _qmzSetStatus call already reported the authoritative moved/error counts; Quick
      // Assign's own preview mirrors that outcome inline too.
      const previewEl = document.getElementById('qmzQaPreview');
      if (previewEl) {
        previewEl.textContent = result.movedTotal > 0
          ? `Moved ${result.movedTotal}, ${result.errorTotal} failed — selection kept for retry`
          : `Assignment failed (${result.errorTotal} error${result.errorTotal === 1 ? '' : 's'})`;
        previewEl.classList.add('qmz-qa-error-text');
      }
      // The selected-count display must reflect the CURRENT selection (failed files remain
      // selected — see _qmzAssignToSequence's own comment), not the count at popup-open time.
      const countEl = document.getElementById('qmzQaCount');
      if (countEl) { const n = _qmzQaSelectedCount(); countEl.textContent = `${n} photograph${n === 1 ? '' : 's'} selected`; }
    }
  } finally {
    _qmzAssignInFlight = false;
    _qmzQaSetBusy(false);
  }
}

function _qmzQaHandleKeydown(e) {
  // stopPropagation on Escape specifically — without it, this element's own 'keydown' fires
  // first (capture/target phase), but the event then bubbles to document's OWN Escape
  // handler (which closes the whole QMZ workspace whenever `_qmzOpen && !_previewOpen`),
  // closing the entire workspace in the same keystroke instead of just this popup (5B:
  // "Escape must not accidentally close the entire QMZ workspace").
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _qmzCloseQuickAssign(); return; }
  if (e.key === 'ArrowDown' && _qmzQaMatches.length) {
    e.preventDefault();
    _qmzQaActiveMatchIndex = Math.min(_qmzQaActiveMatchIndex + 1, _qmzQaMatches.length - 1);
    _qmzQaRenderMatches();
    return;
  }
  if (e.key === 'ArrowUp' && _qmzQaMatches.length) {
    e.preventDefault();
    _qmzQaActiveMatchIndex = Math.max(_qmzQaActiveMatchIndex - 1, 0);
    _qmzQaRenderMatches();
    return;
  }
  if (e.key === 'Enter') { e.preventDefault(); _qmzQaHandleSubmit(); return; }
}

async function _qmzHandleMoveToUnsequenced() {
  if (!_qmzRoot || !_qmzSelectedFiles.size) return;
  const wasSinglePgSequenceView = _qmzViewScope === 'sequence' && !!_qmzActivePg;
  const byPg = _qmzGroupPathsByPhotographer([..._qmzSelectedFiles]);
  _qmzSetStatus(`Moving ${_qmzSelectedFiles.size} file(s) to Unsequenced…`);
  let movedTotal = 0, errorTotal = 0;
  for (const [pg, paths] of byPg) {
    const result = await window.api.qmzMoveToUnsequenced({
      qmzRoot: _qmzRoot,
      filePaths: paths,
      photographerName: pg,
    });
    if (result.ok) movedTotal += result.moved.length;
    else errorTotal += result.errors.length;
  }
  _qmzSetStatus(
    errorTotal ? `Moved ${movedTotal}, ${errorTotal} error(s)` : `Moved ${movedTotal} file(s) to Unsequenced`,
    errorTotal ? 'err' : 'ok'
  );
  _qmzSelectedFiles = new Set();
  // Matches prior behavior for "sequence, one photographer" view (jump back to
  // that photographer's now-updated unsequenced folder). An "all photographers"
  // sequence view stays put so the user can keep reviewing/moving the rest.
  if (wasSinglePgSequenceView) {
    _qmzViewScope      = 'unsequenced';
    _qmzActiveLocation = 'unsequenced';
  }
  await _qmzRefresh();
}

// Stage 4 — mirrors _qmzHandleMoveToUnsequenced() exactly, for the Enroute destination. Note
// what this deliberately does NOT do: unlike _qmzAssignToSequence(), it never calls
// _qmzAutoQueueMetadata() — Enroute is not a Q/M/Z/MZ type, so there is no type-tag metadata
// write for it, exactly mirroring _qmzHandleMoveToUnsequenced's own existing behavior (that
// function has never auto-queued metadata either).
async function _qmzHandleMoveToEnroute() {
  if (!_qmzRoot || !_qmzSelectedFiles.size) return;
  const wasSinglePgSequenceView = _qmzViewScope === 'sequence' && !!_qmzActivePg;
  const byPg = _qmzGroupPathsByPhotographer([..._qmzSelectedFiles]);
  _qmzSetStatus(`Moving ${_qmzSelectedFiles.size} file(s) to Enroute…`);
  let movedTotal = 0, errorTotal = 0;
  for (const [pg, paths] of byPg) {
    const result = await window.api.qmzMoveToEnroute({
      qmzRoot: _qmzRoot,
      filePaths: paths,
      photographerName: pg,
    });
    if (result.ok) movedTotal += result.moved.length;
    else errorTotal += result.errors.length;
  }
  _qmzSetStatus(
    errorTotal ? `Moved ${movedTotal}, ${errorTotal} error(s)` : `Moved ${movedTotal} file(s) to Enroute`,
    errorTotal ? 'err' : 'ok'
  );
  _qmzSelectedFiles = new Set();
  if (wasSinglePgSequenceView) {
    _qmzViewScope      = 'unsequenced';
    _qmzActiveLocation = 'unsequenced';
  }
  await _qmzRefresh();
}

// Stage 4 — manual "Create Enroute Folder" button. Fully independent of any PDF import: works
// with zero numbered sequences and no PDF at all. ensureEnroute() itself is idempotent, so a
// second click when Enroute already exists is a safe no-op that reports "already exists"
// rather than attempting (and silently no-op'ing) a duplicate creation.
async function _qmzHandleCreateEnroute() {
  if (!_qmzRoot) return;
  const btn = document.getElementById('qmzCreateEnrouteBtn');
  if (btn) btn.disabled = true;
  _qmzSetStatus('Creating Enroute folder…');
  const r = await window.api.qmzEnsureEnroute({ qmzRoot: _qmzRoot });
  if (btn) btn.disabled = false;
  if (r.ok) {
    _qmzSetStatus(r.status === 'created' ? 'Enroute folder created' : 'Enroute folder already exists', 'ok');
    await _qmzRefresh();
  } else {
    _qmzSetStatus(r.error || 'Could not create Enroute folder', 'err');
  }
}

// Updates the manual-creation button/status line to reflect whether Enroute already exists —
// called from _qmzRefresh() alongside the other right-panel renders, never a standalone scan.
function _qmzRenderEnrouteStatus() {
  const btn    = document.getElementById('qmzCreateEnrouteBtn');
  const status = document.getElementById('qmzEnrouteStatus');
  if (!btn || !status || !_qmzData) return;
  const exists = !!_qmzData.enroute?.exists;
  btn.textContent = exists ? 'Enroute Available' : 'Create Enroute Folder';
  status.textContent = exists ? 'Enroute folder already exists.' : '';
  status.classList.toggle('ok', exists);
}

// Quick Add Next: next number = global max across ALL sequences + 1 (not per-letter).
// letterMax/MAX_SEQUENCE_NUMBER now come from the SAME shared renderer/qmzSequenceFormat.js
// module main/qmzService.js's own authoritative ceilings live in — see that file's own
// comment for why these must never be a second, independently-maintained copy (the pre-
// extension version of this function hardcoded {Q:50,M:51,Z:52} with a "?? 50" fallback,
// which would have under-counted MZ/O/AQ's real ceiling of 99).
function _qmzLetterMax(letter) {
  const fmt = window.QmzSequenceFormat;
  return (fmt?.LETTER_MAX?.[letter]) ?? fmt?.MAX_SEQUENCE_NUMBER ?? 99;
}
async function _qmzHandleAddNext() {
  if (!_qmzRoot) return;
  const letter    = document.getElementById('qmzLetterSelect')?.value || 'Q';
  const allNums   = (_qmzData?.sequences || []).map(s => s.number);
  const next      = allNums.length ? Math.max(...allNums) + 1 : 1;
  if (next > _qmzLetterMax(letter)) { _qmzSetStatus(`Max number reached`, 'err'); return; }
  const result = await window.api.qmzCreateSequence({ qmzRoot: _qmzRoot, number: next, letter });
  _qmzSetStatus(result.ok ? `Created ${result.code}` : (result.error || 'Create failed'), result.ok ? 'ok' : 'err');
  if (result.ok) await _qmzRefresh();
}

// "QMZ Sequence Enhancements" — suggests the next unused suffix letter for whatever number
// is currently typed, independent of the type dropdown's current selection (per the feature's
// own requirement). A pure suggestion only: the operator can still type over it freely.
function _qmzHandleSuggestSuffix() {
  const numEl = document.getElementById('qmzSeqNumInput');
  const sfxEl = document.getElementById('qmzSeqSuffixInput');
  const number = parseInt(numEl?.value || '', 10);
  if (!sfxEl || !number) return;
  const suggestion = window.QmzSequenceFormat?.nextAvailableSuffix(_qmzData?.sequences || [], number);
  if (suggestion) sfxEl.value = suggestion;
  _qmzUpdateSeqCodePreview();
}

// Live preview of the resulting code as the operator types — purely cosmetic, uses the same
// formatCode shape the backend itself enforces (2-digit number + lowercase suffix + type).
function _qmzUpdateSeqCodePreview() {
  const previewEl = document.getElementById('qmzSeqCodePreview');
  if (!previewEl) return;
  const number = parseInt(document.getElementById('qmzSeqNumInput')?.value || '', 10);
  const suffix = (document.getElementById('qmzSeqSuffixInput')?.value || '').toLowerCase();
  const letter = (document.getElementById('qmzSeqLetterSelect')?.value || 'Q').toUpperCase();
  if (!number) { previewEl.textContent = ''; return; }
  previewEl.textContent = `${String(number).padStart(2, '0')}${suffix}${letter}`;
}

// Add Specific: reads number + optional suffix + letter fields — creation only, no assign.
// The suffix field is what makes this the same flow a manually-inserted ADDITIONAL sequence
// uses (see index.html's own comment on the Add Sequence block) — a blank suffix is byte-
// identical to this function's pre-extension behavior.
async function _qmzHandleAddSpecific() {
  if (!_qmzRoot) return;
  const number = parseInt(document.getElementById('qmzSeqNumInput')?.value || '', 10);
  const suffix = (document.getElementById('qmzSeqSuffixInput')?.value || '').toLowerCase();
  const letter = (document.getElementById('qmzSeqLetterSelect')?.value || 'Q').toUpperCase();
  const max    = _qmzLetterMax(letter);
  if (!number || number < 1 || number > max) { _qmzSetStatus(`Enter a valid number (1–${max})`, 'err'); return; }
  if (suffix && !/^[a-z]$/.test(suffix)) { _qmzSetStatus('Suffix must be a single letter', 'err'); return; }
  const result = await window.api.qmzCreateSequence({ qmzRoot: _qmzRoot, number, letter, suffix });
  _qmzSetStatus(result.ok ? `Created ${result.code}` : (result.error || 'Create failed'), result.ok ? 'ok' : 'err');
  if (result.ok) {
    const numEl = document.getElementById('qmzSeqNumInput');
    const sfxEl = document.getElementById('qmzSeqSuffixInput');
    if (numEl) numEl.value = '';
    if (sfxEl) sfxEl.value = '';
    _qmzUpdateSeqCodePreview();
    await _qmzRefresh();
  }
}

// Show the inline type chooser. onPick(letter) is called when user selects Q/M/Z.
// If availableLetters is set, only those letters are enabled.
function _qmzShowTypeChooser(label, onPick, availableLetters) {
  const chooser = document.getElementById('qmzTypeChooser');
  if (!chooser) return;
  document.getElementById('qmzChooserLabel').textContent = label;
  chooser.hidden = false;
  chooser.querySelectorAll('.qmz-chooser-btn[data-letter]').forEach(btn => {
    btn.disabled = availableLetters ? !availableLetters.includes(btn.dataset.letter) : false;
    btn.onclick  = async () => { chooser.hidden = true; await onPick(btn.dataset.letter); };
  });
}

// Create-while-assigning: type a sequence number + Enter.
// Existing → assign directly. Missing → show chooser to create then assign.
async function _qmzHandleAssignByNumber() {
  const raw = (document.getElementById('qmzAssignInput')?.value || '').trim();
  const num = parseInt(raw, 10);
  // Type-agnostic at this point (the chooser below resolves which type, if any, to use) — the
  // broadest possible ceiling (MAX_SEQUENCE_NUMBER) is the right pre-check here, same reasoning
  // as _qmzLetterMax's fallback. Was hardcoded to 52 (Q/M/Z's own ceilings), which would have
  // wrongly rejected a valid MZ/O/AQ number above 52 even before this extension.
  const maxNum = window.QmzSequenceFormat?.MAX_SEQUENCE_NUMBER ?? 99;
  if (!raw || isNaN(num) || num < 1 || num > maxNum) {
    _qmzSetStatus(`Enter a sequence number (1–${maxNum})`, 'err');
    return;
  }
  if (!_qmzSelectedFiles.size) {
    _qmzSetStatus('Select files first', 'err');
    return;
  }
  const matches = (_qmzData?.sequences || []).filter(s => s.number === num);
  if (matches.length === 1) {
    document.getElementById('qmzAssignInput').value = '';
    await _qmzAssignSelectionToSequenceCode(matches[0].code);
  } else if (matches.length > 1) {
    // Multiple sequences share this number — let user pick which to assign to
    _qmzShowTypeChooser(
      `Seq ${num} exists as multiple types. Pick one:`,
      async (letter) => {
        const m = matches.find(s => s.letter === letter);
        if (m) { document.getElementById('qmzAssignInput').value = ''; await _qmzAssignToSequence(m.code); }
      },
      matches.map(s => s.letter)
    );
  } else {
    // Sequence doesn't exist — offer to create then assign
    _qmzShowTypeChooser(
      `Sequence ${num} not found. Create as:`,
      async (letter) => {
        const r = await window.api.qmzCreateSequence({ qmzRoot: _qmzRoot, number: num, letter });
        if (!r.ok) { _qmzSetStatus(r.error || 'Create failed', 'err'); return; }
        await _qmzRefresh();
        document.getElementById('qmzAssignInput').value = '';
        await _qmzAssignToSequence(r.code);
      }
    );
  }
}

// Bulk Create — parse space-separated letters, preview, then create all.
// "QMZ Sequence Enhancements" extends the accepted token set from Q/M/Z to all six QMZ
// types (MZ/O/AQ included) — same whitelist, same whitespace-split parsing, no other change.
const QMZ_BULK_LETTERS = ['Q', 'M', 'Z', 'MZ', 'O', 'AQ'];
function _qmzUpdateBulkPreview() {
  const raw     = (document.getElementById('qmzBulkInput')?.value || '').toUpperCase().trim();
  const letters = raw.split(/\s+/).filter(l => QMZ_BULK_LETTERS.includes(l));
  const preview = document.getElementById('qmzBulkPreview');
  if (!preview) return;
  if (!letters.length) { preview.textContent = ''; return; }
  const allNums = (_qmzData?.sequences || []).map(s => s.number);
  const start   = allNums.length ? Math.max(...allNums) + 1 : 1;
  const codes   = letters.map((l, i) => `${String(start + i).padStart(2, '0')}${l}`);
  preview.textContent = codes.join(', ');
}

async function _qmzHandleBulkCreate() {
  if (!_qmzRoot) return;
  const raw     = (document.getElementById('qmzBulkInput')?.value || '').toUpperCase().trim();
  const letters = raw.split(/\s+/).filter(l => QMZ_BULK_LETTERS.includes(l));
  if (!letters.length) { _qmzSetStatus('Enter letters: e.g. Q M Z Q Q', 'err'); return; }
  const allNums = (_qmzData?.sequences || []).map(s => s.number);
  const start   = allNums.length ? Math.max(...allNums) + 1 : 1;
  const items   = letters.map((letter, i) => ({ number: start + i, letter }));
  const result  = await window.api.qmzBulkCreate({ qmzRoot: _qmzRoot, items });
  _qmzSetStatus(
    `Created ${result.created.length}${result.errors.length ? `, ${result.errors.length} error(s)` : ''} sequence(s)`,
    result.ok ? 'ok' : 'err'
  );
  const bulkEl = document.getElementById('qmzBulkInput');
  if (bulkEl) bulkEl.value = '';
  const prevEl = document.getElementById('qmzBulkPreview');
  if (prevEl) prevEl.textContent = '';
  await _qmzRefresh();
}

// Manual retry: re-tag currently selected files (e.g. after a metadata failure).
async function _qmzHandleRetryTagging() {
  if (!_qmzRoot || !_qmzSelectedFiles.size) return;
  // Enroute, like Unsequenced, is not a Q/M/Z/MZ type — there is no type-tag metadata to
  // (re)queue for it, so it is guarded here exactly the same way Unsequenced always has been.
  if (_qmzViewScope === 'unsequenced' || _qmzViewScope === 'enroute') { _qmzSetStatus('Select sequenced files to tag', 'err'); return; }
  const dests = [..._qmzSelectedFiles];
  const byPg  = _qmzGroupPathsByPhotographer(dests);
  _qmzSetStatus(`Queuing metadata for ${dests.length} file(s)…`);
  for (const [pg, paths] of byPg) {
    await _qmzAutoQueueMetadata(_qmzActiveLocation, paths, pg);
  }
  _qmzSetStatus(`Metadata queued for ${dests.length} file(s)`, 'ok');
}

// ════════════════════════════════════════════════════════════════════════════
// QMZ PDF Program Review — Stage 3 of "PDF-Assisted QMZ Workspace Folder Generation"
//
// Entirely read-only with respect to the archive: nothing here ever calls
// window.api.qmzCreateSequence / qmzBulkCreate / qmzMoveToSequence / qmzMoveToUnsequenced, or
// writes qmz-sequences.json, event.json, or any archive file. "Create Selected Folders" is
// rendered permanently disabled — folder creation is Stage 4. The only two IPC channels this
// section calls are qmzImportProgramPdf (opens a native, PDF-restricted file picker and runs
// the Stage 2 parser — the renderer never sees or supplies a filesystem path) and
// qmzValidateSequenceInput (a pure, read-only validation echo of qmzService.js's own
// createSequence() rules, so a manual correction is checked by the exact same authoritative
// logic rather than a second, independently-maintained copy of it in the renderer).
// ════════════════════════════════════════════════════════════════════════════

function _qprEntryKey(entry) { return `p${entry.sourcePage}:r${entry.sourceRow}`; }
function _qprNormalizeCityLabel(s) { return String(s ?? '').trim().toLowerCase(); }

/** A client-side-only mirror of main/qmzService.js's own formatCode() (never AQ-included,
 *  never labeled) — used purely for the creation PREVIEW's own sibling-conflict display,
 *  which has no access to that main-process module. The real creation step always re-derives
 *  and re-validates every code server-side via the authoritative formatCode/parseCode
 *  (qmzService.js) regardless of what this preview shows — this never substitutes for that. */
function _qprFormatBaseCode(number, letter, suffix) {
  return String(number).padStart(2, '0') + String(suffix || '').toLowerCase() + String(letter).toUpperCase();
}

/** Splits a typed sequence string like "5a" into {number, suffix} for the validation IPC call.
 *  Purely a string-shaping step, not a validation rule — an unparsed/malformed string is still
 *  sent through (as NaN/empty), and the server-side qmzService.validateSequenceInput() is what
 *  actually accepts or rejects it, exactly as the instruction requires ("use the existing QMZ
 *  service's validation behavior as the authoritative rule"). */
function _qprSplitSequenceInput(raw) {
  const m = /^\s*(\d{1,3})([a-zA-Z]?)\s*$/.exec(String(raw ?? ''));
  return m ? { number: parseInt(m[1], 10), suffix: m[2] || '' } : { number: NaN, suffix: '' };
}

function _qprActiveSection() {
  if (!_qprParsed || !_qprActiveSectionId) return null;
  return _qprParsed.sections.find(s => s.id === _qprActiveSectionId) || null;
}

/** Effective (corrected-or-original) values for one entry in the given section — the resolved
 *  BASE code only, never including the free-typed folder label (see _qprFinalFolderName,
 *  which layers that on separately — "keep the sequence code, confirmed Sharaf choice, and
 *  manual label as separate values"). */
function _qprEffective(section, entry) {
  const key  = _qprEntryKey(entry);
  const corr = _qprCorrections.get(section.id)?.get(key);
  if (!corr) {
    // "Standing rule: automatic folder name only for an explicit Q/M/Z primary" — no manual
    // correction yet on a folder-name-CHOICE entry: its code is whatever the operator has
    // chosen among entry.folderNameOptions so far (null until they choose — see
    // _qprIsNameChoiceGated's own comment for why that alone keeps it unselectable).
    if (entry.needsFolderNameChoice) {
      const opt = _qprNameChoiceOption(entry, _qprNameChoiceFor(section.id, key));
      return { number: entry.number, letter: opt ? opt.letters : null, suffix: entry.suffix, code: opt ? opt.folderName : null, edited: false, invalid: false, error: null };
    }
    // No manual correction — the code is the AQ-aware one (see _qprAqEffectiveCode's own
    // comment: the confirmed/pending/standalone-declined candidate, or a GROUPED decline's own
    // base code instead).
    return { number: entry.number, letter: entry.letter, suffix: entry.suffix, code: _qprAqEffectiveCode(section, entry), edited: false, invalid: false, error: null };
  }
  if (corr.error) return { number: corr.number, letter: corr.letter, suffix: corr.suffix, code: null, edited: true, invalid: true, error: corr.error };
  return { number: corr.number, letter: corr.letter, suffix: corr.suffix, code: corr.code, edited: corr.code !== entry.folderName, invalid: false, error: null };
}

// ── "Add an optional, free-typing Folder label" — a per-visit, operator-typed suffix. Entirely
// separate from the sequence code / Sharaf choice / AQ / On-Chance decisions above (never
// satisfies any of them — see _qprIsNameChoiceGated/_qprIsAqGated/_qprIsOcGated, none of which
// this reads at all). ─────────────────────────────────────────────────────────────────────────

function _qprFolderLabelFor(sectionId, entryKey) {
  return _qprFolderLabels.get(sectionId)?.get(entryKey) ?? '';
}

function _qprSetFolderLabel(sectionId, entryKey, text) {
  const bucket = _qprFolderLabels.get(sectionId) || new Map();
  bucket.set(entryKey, text);
  _qprFolderLabels.set(sectionId, bucket);
}

/** The exact final folder name shown in preview, created on disk, and used for photograph
 *  routing: the resolved BASE code (_qprEffective) plus one hyphen and the operator's own
 *  trimmed label, if any — internal spaces and Unicode text preserved verbatim, only
 *  surrounding whitespace trimmed; an empty label adds no hyphen. Returns null when there is
 *  no base code yet at all (an unresolved folder-name choice, an unresolved AQ/standalone
 *  decline, or an invalid manual correction) — a label is never shown floating with nothing to
 *  attach to. */
function _qprFinalFolderName(section, entry) {
  const eff = _qprEffective(section, entry);
  if (!eff.code) return null;
  const label = _qprFolderLabelFor(section.id, _qprEntryKey(entry)).trim();
  return label ? `${eff.code}-${label}` : eff.code;
}

/** Validates this entry's own raw (untrimmed) folder-label text against the SAME check
 *  qmzService.js's own createSequence() enforces server-side (window.QmzSequenceFormat is the
 *  single shared source for both — see that module's own validateFolderLabel comment). An
 *  empty/whitespace-only label is always valid (it simply adds nothing). */
function _qprFolderLabelValidation(section, entry) {
  const raw = _qprFolderLabelFor(section.id, _qprEntryKey(entry));
  return window.QmzSequenceFormat.validateFolderLabel(raw);
}

/** Final-folder-name -> occurrence count, using each entry's EFFECTIVE (corrected) code AND
 *  its own folder label — recomputed on every render so an edit that creates or resolves a
 *  collision is reflected immediately (Phase 7's "recompute duplicate status when the
 *  operator edits a sequence or type"). Using the FINAL name (not just the base code) means
 *  two entries sharing a base code are correctly told apart once they carry different labels —
 *  never mutates the parser's own original `section.duplicates` (that remains the
 *  as-extracted record). */
function _qprEffectiveDuplicates(section) {
  const counts = new Map();
  for (const entry of section.entries) {
    const finalName = _qprFinalFolderName(section, entry);
    if (!finalName) continue;
    counts.set(finalName, (counts.get(finalName) || 0) + 1);
  }
  return counts;
}

// ── "QMZ Included Aqeeqa" review (never applies to an explicit "AQ" already printed as the
// primary type — that keeps behaving exactly as any other recognized type, see
// qmzProgramPdfParser.js's own AQ_CONFIRM_MARKER_RE comment) ────────────────────────────────
//
// The parser already reconstructs each printed Sr's own MERGED visit — one marker-needing
// ENTRY is one real-world visit, never several entries artificially grouped by shared marker
// text — so confirmation here is keyed per entry (_qprEntryKey), not per marker string. Two
// outcomes, told apart by `entry.isGroupedAq` (see _normalizeEntry's own comment):
//   - GROUPED (a real primary type plus one or more markers, e.g. "Q" + "A-1"/"A-2"): Yes ->
//     the confirmed code (`entry.folderName`, with "-AQ" appended); No -> the visit's own
//     base code (`entry.declinedFolderName`) stays eligible — the visit is NEVER excluded by
//     a decline, since its real primary type is unaffected either way.
//   - STANDALONE (the marker alone, no primary type anywhere in the visit): Yes -> the whole
//     code becomes AQ (`entry.folderName`); No -> excluded entirely, matching the pre-existing
//     standalone-only behavior (there is no base code to fall back to).

function _qprAqStateFor(sectionId, entryKey) {
  return _qprAqDecisions.get(sectionId)?.get(entryKey) || 'pending';
}

/** True while this entry must be kept out of default selection, Select All, the creation
 *  preview, and folder creation for AQ reasons specifically (see _qprIsGated for the combined
 *  gate, which also folds in the independent On-Chance occurrence check). A GROUPED entry
 *  that has been explicitly DECLINED is never gated — its base code is fully eligible; only a
 *  STANDALONE decline stays gated (permanently excluded for this review). Never true for an
 *  entry without `needsAqConfirmation` at all. */
function _qprIsAqGated(section, entry) {
  if (!entry.needsAqConfirmation) return false;
  const state = _qprAqStateFor(section.id, _qprEntryKey(entry));
  if (state === 'confirmed') return false;
  if (state === 'declined') return !entry.isGroupedAq;
  return true; // pending
}

function _qprSetAqDecision(sectionId, entryKey, decision) {
  const bucket = _qprAqDecisions.get(sectionId) || new Map();
  bucket.set(entryKey, decision);
  _qprAqDecisions.set(sectionId, bucket);
}

/** The effective folder code for an entry's AQ state alone (before any manual seq/type
 *  correction is layered on top — see _qprEffective, which calls this) — the confirmed/
 *  pending/standalone-declined candidate (`entry.folderName`) for every case except a
 *  GROUPED decline, which uses the visit's own base code instead. */
function _qprAqEffectiveCode(section, entry) {
  if (entry.needsAqConfirmation && entry.isGroupedAq && _qprAqStateFor(section.id, _qprEntryKey(entry)) === 'declined') {
    return entry.declinedFolderName;
  }
  return entry.folderName;
}

// ── "Ask whether each On Chance visit took place" review — independent of (never decided by)
// the AQ review above. Keyed per entry, exactly like AQ. ───────────────────────────────────

function _qprOcStateFor(sectionId, entryKey) {
  return _qprOcDecisions.get(sectionId)?.get(entryKey) || 'pending';
}

/** True while this entry is On-Chance and has not been confirmed as having taken place — a
 *  SKIPPED visit is just as gated as a still-PENDING one (both exclude it from selection/
 *  Select All/creation), but see _qprRenderEntryTable for how they're told apart visually. */
function _qprIsOcGated(section, entry) {
  if (!entry.onChance) return false;
  return _qprOcStateFor(section.id, _qprEntryKey(entry)) !== 'took-place';
}

function _qprSetOcDecision(sectionId, entryKey, decision) {
  const bucket = _qprOcDecisions.get(sectionId) || new Map();
  bucket.set(entryKey, decision);
  _qprOcDecisions.set(sectionId, bucket);
}

// "Apply this threshold to the TOTAL number of distinct On Chance visits DETECTED in the
// PDF" — this is entry.onChance itself, set once at parse time and never mutated by an
// answer, so the mode this picks never flips back and forth as the operator works through
// the list (the explicit "controls stay in place as answers are given" requirement) — eight
// On-Chance visits stay in row-confirmation mode even after seven of them are answered.
const QPR_OC_ROW_MODE_THRESHOLD = 6;
function _qprOcEntries(section) { return section.entries.filter(e => e.onChance); }
function _qprOcRowModeActive(section) { return _qprOcEntries(section).length >= QPR_OC_ROW_MODE_THRESHOLD; }

// ── "Standing rule: automatic folder name only for an explicit Q/M/Z primary" — the
// generalized folder-name CHOICE, independent of (and orthogonal to) both AQ and On-Chance.
// Keyed per entry exactly like them. ───────────────────────────────────────────────────────

function _qprNameChoiceFor(sectionId, entryKey) {
  return _qprNameChoices.get(sectionId)?.get(entryKey) || null;
}

/** The chosen folderNameOptions entry (key/label/letters/folderName), or null if none chosen
 *  yet — looked up by whatever key _qprNameChoiceFor currently holds for this entry. */
function _qprNameChoiceOption(entry, chosenKey) {
  if (!chosenKey) return null;
  return (entry.folderNameOptions || []).find(o => o.key === chosenKey) || null;
}

/** True while this entry needs a folder-name choice and none has been made yet. A manual
 *  seq/type correction (the pre-existing `<select>` field) is ALSO an explicit operator
 *  choice of folder name — it never leaves the entry stuck gated just because the operator
 *  used that field instead of one of the dedicated choice buttons below. */
function _qprIsNameChoiceGated(section, entry) {
  if (!entry.needsFolderNameChoice) return false;
  const key = _qprEntryKey(entry);
  if (_qprCorrections.get(section.id)?.get(key)) return false;
  return !_qprNameChoiceFor(section.id, key);
}

function _qprSetNameChoice(sectionId, entryKey, optionKey) {
  const bucket = _qprNameChoices.get(sectionId) || new Map();
  bucket.set(entryKey, optionKey);
  _qprNameChoices.set(sectionId, bucket);
}

/** The combined selection gate — an entry is eligible for default selection/Select All/
 *  creation only once EVERY dimension that applies to it (AQ, On-Chance, and now the folder-
 *  name choice) is resolved in its favor. Mirrors this feature's own "keep visit occurrence
 *  and Sharaf interpretation independent" instruction: a skipped On-Chance visit is excluded
 *  regardless of its AQ answer, a declined-but-GROUPED AQ visit is still eligible (under its
 *  base code) regardless of its On-Chance answer, and an unresolved folder-name choice gates
 *  the entry regardless of either of the other two (there is no code to create yet at all). */
function _qprIsGated(section, entry) {
  return _qprIsOcGated(section, entry) || _qprIsAqGated(section, entry) || _qprIsNameChoiceGated(section, entry);
}

/** The single, unified "is this row actually creatable right now" check — every call site
 *  that was separately re-deriving `!eff.invalid && !gated` (default selection, Select All,
 *  the Selected-count display, and the final creatable-entries list) now goes through this
 *  one place, so a new requirement (here: an invalid folder label — see
 *  _qprFolderLabelValidation's own comment) only ever needs to be added in one spot. */
function _qprIsCreatable(section, entry) {
  return !_qprEffective(section, entry).invalid && !_qprIsGated(section, entry) && _qprFolderLabelValidation(section, entry).ok;
}

// ── City suggestion (Phase 5D) — conservative, exact-normalized match only ─────────────────
function _qprComputeSuggestion(sections, workspaceCity) {
  if (!workspaceCity) return null;
  const want = _qprNormalizeCityLabel(workspaceCity);
  const matches = sections.filter(s => s.cityLabel && _qprNormalizeCityLabel(s.cityLabel) === want);
  return matches.length === 1 ? matches[0].id : null; // zero or ambiguous (>1) -> no suggestion
}

// ── Import entry point ──────────────────────────────────────────────────────────────────────
async function _qprStartImport() {
  if (!_qmzRoot) return; // the button only exists inside an open QMZ workspace, but stay defensive
  const btn = document.getElementById('qmzImportPdfBtn');
  const myGen = ++_qprGeneration; // any import click (or workspace close) started after this one invalidates it
  if (btn) { btn.disabled = true; btn.textContent = 'Importing…'; }
  _qmzSetStatus('Opening PDF…');

  let response;
  try {
    response = await window.api.qmzImportProgramPdf();
  } catch (err) {
    // qmz:importProgramPdf itself is designed to never reject — this is a last-resort guard
    // against an unexpected IPC-layer failure, so the UI never silently does nothing.
    if (btn) { btn.disabled = false; btn.textContent = 'Import QMZ Program PDF'; }
    if (myGen === _qprGeneration) _qmzSetStatus('PDF import failed unexpectedly', 'err');
    return;
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Import QMZ Program PDF'; }

  if (myGen !== _qprGeneration) return; // a newer import (or a workspace close) superseded this one
  if (response.canceled) { _qmzSetStatus(''); return; }

  _qprOpenReview(response.result);
}

function _qprOpenReview(parsed) {
  _qprParsed       = parsed;
  _qprSelections   = new Map();
  _qprCorrections  = new Map();
  _qprAqDecisions  = new Map(); // a new import always starts a fresh A/A1/A2 review — nothing carries over
  _qprOcDecisions  = new Map(); // ...and likewise for every On-Chance occurrence decision
  _qprNameChoices  = new Map(); // ...and likewise for every folder-name choice
  _qprFolderLabels = new Map(); // ...and likewise for every free-typed folder label
  _qprWorkspaceCityAtOpen = _qmzEventContext?.component?.city || null;
  _qprSuggestedSectionId  = parsed.fatal ? null : _qprComputeSuggestion(parsed.sections, _qprWorkspaceCityAtOpen);
  // Stage 4 — every new import starts a fresh, clean creation flow: default-checked Enroute,
  // no stale preview/acknowledgment/in-progress state carried over from a prior import.
  _qprEnrouteChecked = true;
  _qprPreviewOpen    = false;
  _qprMismatchAck    = false;
  _qprCreating       = false;
  _qprHidePreviewAndResultsDom();

  // Root cause of the real "Gandhinagar — 19 sequences" first-open bug: a native <select>
  // always renders SOME option as visually current (its first, absent any explicit
  // `selected`) regardless of what `_qprActiveSectionId` itself holds — so leaving this null
  // for "no confident workspace match" made the dropdown LOOK like it already pointed at the
  // first section while the table's own `_qprActiveSection()` lookup genuinely found nothing
  // and fell back to its empty state. The two can never agree again until some OTHER action
  // (switching away and back) finally sets a real id. Fixed at the SOURCE: this id is now
  // always a real section for a non-fatal, non-empty parse, so the selector and the table
  // read the exact same value from this same first render — never two sources of truth.
  if (parsed.fatal) {
    _qprActiveSectionId = null;
  } else if (parsed.sections.length === 1) {
    _qprActiveSectionId = parsed.sections[0].id; // single-section PDFs are auto-selected (Phase 5B: "selector may be simplified")
  } else if (_qprSuggestedSectionId) {
    _qprActiveSectionId = _qprSuggestedSectionId;
  } else {
    // No confident/unambiguous workspace match — show the FIRST detected section immediately
    // rather than leaving the review blank until the operator manually switches away and
    // back. Displaying a section for review is never itself authorization to create its
    // folders (see the mismatch banner/warning and the conservative defaults just below,
    // neither of which this branch touches).
    _qprActiveSectionId = parsed.sections[0]?.id || null;
  }

  // Conservative checkbox defaults (Phase 5E's own rule, preserved exactly): only the
  // genuinely-confirmed case — a lone section, or one uniquely matching the active workspace
  // — gets pre-checked. The new "no match, show the first section anyway" fallback above
  // deliberately does NOT pre-check anything — the operator must still explicitly select.
  if (_qprActiveSectionId && (parsed.sections.length === 1 || _qprActiveSectionId === _qprSuggestedSectionId)) {
    _qprSelectDefaultsForSection(_qprActiveSectionId);
  }

  _qprOpen = true;
  document.getElementById('qmzPdfReviewOverlay')?.classList.remove('hidden');
  _qprRender();
}

/** Pre-checks every valid entry — ONLY ever called for the section the suggestion algorithm
 *  actually confirmed (or the sole section of a single-section PDF), never for a section the
 *  operator merely navigated to manually. A manually-chosen section (including the
 *  non-suggested side of a city mismatch) starts fully unchecked, requiring an explicit
 *  Select All or per-row action — consistent with this whole feature's "assignment is always
 *  explicit, never a side effect of navigation" rule (see main/qmzProgramPdfParser.js and the
 *  Stage 1 model for the same principle applied to parsing/normalization). */
function _qprSelectDefaultsForSection(sectionId) {
  const section = _qprParsed.sections.find(s => s.id === sectionId);
  if (!section) return;
  // A pending or declined A/A1/A2 marker is never part of the default selection — only an
  // explicit operator confirmation (never a side effect of opening/navigating the review)
  // makes it eligible — same for a pending/skipped On-Chance occurrence (see _qprIsGated's
  // own comment for the combined gate).
  _qprSelections.set(sectionId, new Set(section.entries.filter(e => _qprIsCreatable(section, e)).map(_qprEntryKey)));
}

function _qprCloseReview() {
  if (!_qprOpen && !_qprParsed) return; // nothing to do — avoids redundant DOM churn on every QMZ open/close
  _qprGeneration++; // invalidate any in-flight import OR in-flight creation request for the session that's ending
  _qprOpen = false;
  _qprParsed = null;
  _qprActiveSectionId = null;
  _qprSuggestedSectionId = null;
  _qprSelections = new Map();
  _qprCorrections = new Map();
  _qprAqDecisions = new Map();
  _qprOcDecisions = new Map();
  _qprNameChoices = new Map();
  _qprFolderLabels = new Map();
  _qprWorkspaceCityAtOpen = null;
  _qprEnrouteChecked = true;
  _qprPreviewOpen    = false;
  _qprMismatchAck    = false;
  _qprCreating       = false;
  document.getElementById('qmzPdfReviewOverlay')?.classList.add('hidden');
  _qprHidePreviewAndResultsDom();
}

// Restores the modal to its normal review state — hides the preview/results panels and the
// Confirm/Back buttons, re-shows Cancel/Create. Shared by both _qprOpenReview() (a fresh
// import must never show a stale preview from a previous one) and _qprCloseReview().
function _qprHidePreviewAndResultsDom() {
  document.getElementById('qprCreatePreview')?.classList.add('hidden');
  document.getElementById('qprCreateResults')?.classList.add('hidden');
  document.getElementById('qprBackToReviewBtn')?.classList.add('hidden');
  document.getElementById('qprConfirmCreateBtn')?.classList.add('hidden');
  document.getElementById('qprCancelBtn')?.classList.remove('hidden');
  document.getElementById('qprCreateBtn')?.classList.remove('hidden');
  const entryList = document.getElementById('qprEntryList');
  if (entryList) entryList.style.display = '';
  const enrouteRow = document.querySelector('.qpr-enroute-row');
  if (enrouteRow) enrouteRow.style.display = '';
}

// ── Rendering ────────────────────────────────────────────────────────────────────────────

function _qprRender() {
  if (!_qprOpen) return;
  _qprRenderPdfInfo();
  _qprRenderWorkspaceBanner();
  _qprRenderSectionSelector();
  _qprRenderWarnings();
  _qprRenderAqConfirmations();
  _qprRenderEntryTable();
  _qprRenderEnrouteSection();
  _qprUpdateCreateButtonState();
}

function _qprRenderPdfInfo() {
  const el = document.getElementById('qprPdfInfo');
  if (!el || !_qprParsed) return;
  const { source, fatal, sections } = _qprParsed;
  if (fatal) {
    el.innerHTML = `<strong>${_qprEsc(source.fileName)}</strong> — could not be read<br>${_qprEsc(_qprFatalMessage(fatal))}`;
    return;
  }
  const totalValid = sections.reduce((n, s) => n + s.entries.length, 0);
  el.innerHTML = `<strong>${_qprEsc(source.fileName)}</strong> &nbsp;·&nbsp; `
    + `${source.pageCount} page${source.pageCount === 1 ? '' : 's'} &nbsp;·&nbsp; `
    + `${sections.length} section${sections.length === 1 ? '' : 's'} detected &nbsp;·&nbsp; `
    + `${totalValid} valid sequence${totalValid === 1 ? '' : 's'}`;
}

// Understandable, non-technical messages for every fatal code the parser can return — Phase 10:
// "Do not show raw stack traces to operators."
function _qprFatalMessage(fatal) {
  const known = {
    'unreadable-file':     'The file could not be opened.',
    'empty-file':          'The selected file is empty.',
    'invalid-pdf':         'This does not appear to be a valid PDF file.',
    'password-protected':  'This PDF is password-protected and cannot be read.',
    'no-extractable-text': 'No text could be found in this PDF — it may be a scanned/image-only document, which is not supported.',
    'unexpected-error':    'An unexpected error occurred while reading this PDF.',
  };
  return known[fatal.code] || fatal.message || 'This PDF could not be processed.';
}

function _qprRenderWorkspaceBanner() {
  const el = document.getElementById('qprWorkspaceBanner');
  if (!el) return;
  el.className = 'qpr-workspace-banner';
  if (!_qprParsed || _qprParsed.fatal || !_qprActiveSectionId) { el.innerHTML = ''; return; }
  const section = _qprActiveSection();
  if (!section) { el.innerHTML = ''; return; }

  const workspaceLabel = _qprWorkspaceCityAtOpen || '(unknown)';
  const sectionLabel   = section.cityLabel || '(unlabeled section)';
  if (!_qprWorkspaceCityAtOpen || !section.cityLabel) {
    el.classList.add('unknown');
    el.innerHTML = `Active QMZ Workspace: <strong>${_qprEsc(workspaceLabel)}</strong> &nbsp;·&nbsp; Selected PDF Section: <strong>${_qprEsc(sectionLabel)}</strong>`;
    return;
  }
  const matches = _qprNormalizeCityLabel(workspaceLabel) === _qprNormalizeCityLabel(sectionLabel);
  el.classList.add(matches ? 'match' : 'mismatch');
  el.innerHTML = matches
    ? `✓ Active QMZ Workspace: <strong>${_qprEsc(workspaceLabel)}</strong> matches the selected PDF section.`
    : `⚠ The selected PDF section is for <strong>${_qprEsc(sectionLabel)}</strong>, but the active QMZ workspace is <strong>${_qprEsc(workspaceLabel)}</strong>.`;
}

function _qprRenderSectionSelector() {
  const el = document.getElementById('qprSectionRow');
  if (!el || !_qprParsed) return;
  if (_qprParsed.fatal) { el.innerHTML = ''; return; }
  const { sections } = _qprParsed;

  if (sections.length === 0) {
    el.innerHTML = `<span style="color:var(--subtext)">No sections detected.</span>`;
    return;
  }
  if (sections.length === 1) {
    // Phase 5B: "If the PDF contains only one section, the selector may be simplified."
    el.innerHTML = `<label>Section</label><strong>${_qprEsc(sections[0].cityLabel || '(unlabeled)')}</strong>`;
    return;
  }
  const options = sections.map(s => {
    const label = s.cityLabel || `(unlabeled — ${s.id})`;
    const sel = s.id === _qprActiveSectionId ? ' selected' : '';
    return `<option value="${_qprEsc(s.id)}"${sel}>${_qprEsc(label)} — ${s.entries.length} sequence${s.entries.length === 1 ? '' : 's'}</option>`;
  }).join('');
  const suggestedTag = _qprSuggestedSectionId ? `<span class="qpr-section-suggested-tag">Suggested: ${_qprEsc(sections.find(s => s.id === _qprSuggestedSectionId)?.cityLabel || '')}</span>` : '';
  el.innerHTML = `<label>Detected Sections</label><select id="qprSectionSelect" class="qpr-section-select">${options}</select>${suggestedTag}`;
  document.getElementById('qprSectionSelect')?.addEventListener('change', (e) => {
    _qprActiveSectionId = e.target.value;
    if (!_qprSelections.has(_qprActiveSectionId)) _qprSelections.set(_qprActiveSectionId, new Set());
    // Only the originally-suggested section gets pre-checked defaults — switching TO it (even
    // manually) is still that same confident match, so restore its defaults the first time it's
    // viewed if nothing has been touched yet; a section the operator reaches that was NEVER the
    // suggestion keeps its already-initialized (empty, unless since edited) selection untouched.
    if (_qprActiveSectionId === _qprSuggestedSectionId && !_qprSelections.get(_qprActiveSectionId).size && !_qprCorrections.has(_qprActiveSectionId)) {
      _qprSelectDefaultsForSection(_qprActiveSectionId);
    }
    _qprRender();
  });
}

function _qprRenderWarnings() {
  const el = document.getElementById('qprWarnings');
  if (!el || !_qprParsed) return;
  const docWarnings = _qprParsed.fatal ? [] : _qprParsed.warnings;
  const section = _qprActiveSection();
  const sectionWarnings = section ? section.warnings : [];
  const all = [...docWarnings, ...sectionWarnings];
  const rows = all.map(w => `<div class="qpr-warning-row">⚠ ${_qprEsc(_qprWarningMessage(w))}</div>`);
  // Nikah is information, not an error — reported separately from the warning rows below,
  // with no warning glyph, exactly like the fix brief's own example ("5 sequences include
  // Nikah."). Never counted when there are zero (nothing to say).
  if (section) {
    const nikahCount = section.entries.filter(e => e.hasNikah).length;
    if (nikahCount > 0) {
      rows.push(`<div class="qpr-warning-row qpr-info-row">${nikahCount} sequence${nikahCount === 1 ? '' : 's'} include Nikah.</div>`);
    }
  }
  // "Identify the exact row behind every warning" — one line PER AFFECTED ROW (never a
  // count-only aggregate by reason) showing the page, the printed code when available, the
  // original Sharaf text, and the nearest printed Sr on each side — exactly the context a
  // human reading the source PDF would use, confirmed directly against the real Kandivali
  // EVENING PDF's own "N-1"/KAN-0096 example (see _qprExcludedRowDetailMessage's own comment).
  if (section && section.excludedRows.length) {
    for (const row of section.excludedRows) {
      rows.push(`<div class="qpr-warning-row">⚠ ${_qprEsc(_qprExcludedRowDetailMessage(row))}</div>`);
    }
  }
  el.innerHTML = rows.join('');
}

function _qprWarningMessage(w) {
  const known = {
    'sharaf-column-not-found': 'No "Sharaf" column was found — nothing could be extracted from this PDF.',
    'no-valid-qmz-entries':    'No numbered rows with a recognized QMZ type (Q/M/Z/MZ) were found.',
    'city-undetermined':       'This section\'s city could not be determined — please verify or correct it manually.',
    'mixed-code-prefixes':     'This section contains rows with more than one city code prefix — please review carefully.',
    'numbering-gap':           `This section is missing sequence number${w.missingNumbers && w.missingNumbers.length !== 1 ? 's' : ''} ${(w.missingNumbers || []).join(', ')} — please verify against the source PDF.`,
  };
  return w.message || known[w.reason] || 'This PDF has an uncertain or unsupported structure in one area.';
}

/** "Page 3 · Code KAN-0096 · Sharaf 'N-1' is unrecognized. This line appears between Sr 28
 *  and Sr 29 and has no separate printed Sr." — the exact wording this feature's own worked
 *  example asks for, built generically from whatever fields the parser actually supplied for
 *  THIS row (never invented): page always, code only when the row itself printed one, and
 *  the nearest Sr on each side only when at least one exists (a row at the very start/end of
 *  a section may have only one side, or neither). Check for merged Sr cells is already done
 *  by the parser itself (see qmzProgramPdfParser.js's own AQ/visit-reconstruction comment) —
 *  a row only ever reaches here once the parser has already failed to associate it with any
 *  numbered visit, so "has no separate printed Sr" is never asserted ahead of that check. */
function _qprExcludedRowDetailMessage(row) {
  const srLabel = (n) => String(n).padStart(2, '0');
  const parts = [`Page ${row.sourcePage}`];
  if (row.codeText) parts.push(`Code ${row.codeText}`);

  if (row.reason === 'no-sequence-number' && row.sequenceRaw) {
    // The orphaned Sr is already known directly (never inferred from neighbors) — no "between
    // X and Y" phrasing needed, since there is nothing nearby to triangulate.
    parts.push(`Sr ${row.sequenceRaw} has no recognized Sharaf type nearby.`);
    return parts.join(' · ');
  }

  const bodies = {
    'unrecognized-sharaf':          `Sharaf '${row.sharaf}' is unrecognized.`,
    'no-sequence-number-in-group':  `Sharaf '${row.sharaf}' has a recognized type but no printed Sr number.`,
    // "N" means Nikah, never "Not Applicable" — this is the genuine edge case (no primary
    // Sharaf could be associated with it at all), not the normal, expected case of a Nikah
    // correctly attached to a numbered sequence (see the separate, informational Nikah count
    // in _qprRenderWarnings).
    'nikah-without-primary-sharaf': `Nikah ("${row.sharaf}") has no associated primary Sharaf type nearby.`,
    'malformed-sequence-number':    `Sequence number "${row.sequenceRaw}" could not be parsed.`,
    'rejected-by-sequence-model':   `The combination "${row.sequenceRaw}${row.sharaf}" is not a valid QMZ code.`,
    'ambiguous-banner':             `"${row.text}" could not be confidently classified and may contain an unrecognized sequence.`,
  };
  parts.push(bodies[row.reason] || `excluded for an unrecognized reason ("${row.reason}").`);

  const positionPhrase = (row.nearSrBefore != null && row.nearSrAfter != null)
    ? `This line appears between Sr ${srLabel(row.nearSrBefore)} and Sr ${srLabel(row.nearSrAfter)} and has no separate printed Sr.`
    : row.nearSrBefore != null
      ? `This line appears after Sr ${srLabel(row.nearSrBefore)} and has no separate printed Sr.`
      : row.nearSrAfter != null
        ? `This line appears before Sr ${srLabel(row.nearSrAfter)} and has no separate printed Sr.`
        : null;
  if (positionPhrase) parts[parts.length - 1] = `${parts[parts.length - 1]} ${positionPhrase}`;

  return parts.join(' · ');
}

/** A visit's own confirmation question text — GROUPED names the primary type and every
 *  marker it includes ("Sequence 01 is Qadam (Q) and includes A-1 and A-2. Do these markers
 *  mean Aqeeqa (AQ)?"); STANDALONE names just the marker(s), matching the pre-existing
 *  worked example exactly ("Sequence 07 has Sharaf 'A-2'. Does this mean Aqeeqa (AQ)?"). */
function _qprAqQuestionFor(entry) {
  const sr = String(entry.number).padStart(2, '0') + (entry.suffix || '');
  const markerList = entry.sourceMarkers.map(m => `'${m}'`).join(' and ');
  if (entry.isGroupedAq) {
    return `Sequence ${sr} is ${entry.type} (${entry.letter}) and includes ${entry.sourceMarkers.join(' and ')}. Do these markers mean Aqeeqa (AQ)?`;
  }
  const plural = entry.sourceMarkers.length > 1;
  return `Sequence ${sr} has Sharaf ${markerList}. Does ${plural ? 'these mean' : 'this mean'} Aqeeqa (AQ)?`;
}

/** "Sequence 18Q is marked 'On Chance'. Did it take place?" — the exact worked-example
 *  wording, using the visit's own EFFECTIVE (AQ-aware) code so the question always reflects
 *  what the operator would actually be creating. */
function _qprOcQuestionFor(section, entry) {
  const code = _qprAqEffectiveCode(section, entry);
  return `Sequence ${code} is marked 'On Chance'. Did it take place?`;
}

// "QMZ Included Aqeeqa" / "Ask whether each On Chance visit took place" — one block per
// entry that needs EITHER (or both) kind of confirmation, in source-PDF order. Confirming,
// declining, or resolving an occurrence writes nothing to disk by itself — it only changes
// which rows below are selectable (see _qprIsGated) — and every decision stays scoped to
// this section of this review; a new import (or even just leaving and re-entering the same
// PDF) always starts fresh (_qprOpenReview resets both decision maps).
function _qprRenderAqConfirmations() {
  const el = document.getElementById('qprAqConfirmations');
  if (!el) return;
  const section = _qprActiveSection();
  if (!section) { el.innerHTML = ''; return; }

  // "Fix the disappearing sequence list" (0 / 1-5 / 6+ threshold) — at six or more detected
  // On-Chance visits, a full confirmation panel per visit is what was filling the whole modal
  // (eight full panels for the real Kandivali-morning PDF, confirmed via a live measurement
  // that left the actual sequence table at 2px tall) and does not scale — those entries step
  // OUT of this per-entry block entirely once row mode is active; their own confirmation now
  // lives inline in the entry table itself (see _qprRenderEntryTable's own ocToggleHtml), and
  // ONE compact summary line replaces the eight panels below. Below six, nothing changes here
  // at all — the existing per-visit question-and-buttons block is kept exactly as before.
  const ocRowMode = _qprOcRowModeActive(section);
  const needsAny = section.entries.filter(e => e.needsAqConfirmation || e.needsFolderNameChoice || (e.onChance && !ocRowMode));
  if (!needsAny.length && !ocRowMode) { el.innerHTML = ''; return; }

  const ocSummaryHtml = ocRowMode ? (() => {
    const ocEntries = _qprOcEntries(section);
    const reviewed = ocEntries.filter(e => _qprOcStateFor(section.id, _qprEntryKey(e)) !== 'pending').length;
    return `<div class="qpr-oc-summary" role="status">
        <span class="qpr-oc-summary-text">${ocEntries.length} sequences are marked On Chance. Confirm whether each visit took place in its sequence row.</span>
        <span class="qpr-oc-summary-progress">${reviewed} of ${ocEntries.length} reviewed</span>
      </div>`;
  })() : '';

  el.innerHTML = ocSummaryHtml + needsAny.map((entry) => {
    const key = _qprEntryKey(entry);
    const blocks = [];
    if (entry.needsFolderNameChoice) {
      // "Standing rule: automatic folder name only for an explicit Q/M/Z primary" — a manual
      // seq/type correction on this SAME row already is an explicit folder-name choice (see
      // _qprIsNameChoiceGated's own comment), so this block steps aside once one exists
      // rather than asking the SAME question two different ways at once.
      const corrected = _qprCorrections.get(section.id)?.get(key);
      if (!corrected) {
        const chosenKey = _qprNameChoiceFor(section.id, key);
        const srDisplay = String(entry.number).padStart(2, '0') + (entry.suffix || '');
        // "Make the chosen folder name obvious" — a real radio group (role="radiogroup" of
        // role="radio" options), each one its own card showing the exact folder code AND
        // its meaning. The selected option carries its own visible checkmark, border, and
        // fill (via the [aria-checked="true"] CSS hook) — the confirmation now lives IN the
        // selected card itself, not in a separate status pill off to the side (see this
        // block's own prior design, which this replaces). Every option stays clickable so
        // the operator can change their mind at any time — the same radio group this
        // renders also drives (and is driven by) the row's own Sharaf dropdown; see
        // _qprRenderEntryTable's own comment on typeOptionsHtml for how the two stay synced.
        const options = (entry.folderNameOptions || []).map(opt => {
          const isChosen = chosenKey === opt.key;
          return `<button type="button" class="qpr-choice-option" role="radio" aria-checked="${isChosen}" data-key="${_qprEsc(key)}" data-choice="${_qprEsc(opt.key)}">
              <span class="qpr-choice-check" aria-hidden="true"></span>
              <span class="qpr-choice-text"><span class="qpr-choice-code">${_qprEsc(opt.folderName)}</span> — <span class="qpr-choice-label">${_qprEsc(opt.label)}</span></span>
            </button>`;
        }).join('');
        blocks.push(`
          <div class="qpr-aq-question">Which folder name should be used for sequence ${_qprEsc(srDisplay)}?</div>
          <div class="qpr-choice-group" role="radiogroup" aria-label="Folder name for sequence ${_qprEsc(srDisplay)}">${options}</div>`);
      }
    }
    if (entry.needsAqConfirmation) {
      const state = _qprAqStateFor(section.id, key);
      const statusHtml = state === 'confirmed'
        ? `<span class="qpr-aq-status confirmed">Confirmed — Aqeeqa (AQ)</span>`
        : state === 'declined'
          ? (entry.isGroupedAq
            ? `<span class="qpr-aq-status confirmed">Declined — ${_qprEsc(entry.declinedFolderName)} stays eligible</span>`
            : `<span class="qpr-aq-status declined">Declined — not eligible for creation</span>`)
          : `<span class="qpr-aq-status pending">Awaiting confirmation</span>`;
      blocks.push(`
        <div class="qpr-aq-question">${_qprEsc(_qprAqQuestionFor(entry))}</div>
        <div class="qpr-aq-controls">
          <button class="qmz-action-btn qpr-aq-confirm-btn" data-key="${_qprEsc(key)}" data-decision="confirmed">Yes — Aqeeqa (AQ)</button>
          <button class="qmz-action-btn qpr-aq-decline-btn" data-key="${_qprEsc(key)}" data-decision="declined">No</button>
          ${statusHtml}
        </div>`);
    }
    if (entry.onChance && !ocRowMode) {
      const ocState = _qprOcStateFor(section.id, key);
      const ocStatusHtml = ocState === 'took-place'
        ? `<span class="qpr-aq-status confirmed">Took place</span>`
        : ocState === 'skipped'
          ? `<span class="qpr-aq-status declined">Skipped — not eligible for creation</span>`
          : `<span class="qpr-aq-status pending">Awaiting occurrence confirmation</span>`;
      blocks.push(`
        <div class="qpr-aq-question">${_qprEsc(_qprOcQuestionFor(section, entry))}</div>
        <div class="qpr-aq-controls">
          <button class="qmz-action-btn qpr-oc-confirm-btn" data-key="${_qprEsc(key)}" data-decision="took-place">Yes, it took place</button>
          <button class="qmz-action-btn qpr-oc-decline-btn" data-key="${_qprEsc(key)}" data-decision="skipped">No, skip it</button>
          ${ocStatusHtml}
        </div>`);
    }
    return `<div class="qpr-aq-group" data-key="${_qprEsc(key)}">${blocks.join('')}</div>`;
  }).join('');
}

/** Applies the effect of ONE decision click on this one entry's own selection state — never
 *  any other row's. A click that leaves (or newly enters) the entry gated always deselects it
 *  ("No, skip it" / a standalone AQ decline). A click whose LAST required decision now
 *  resolves the entry to an eligible folder auto-selects it — "Yes, it took place" (or an AQ
 *  answer, standalone or grouped-decline) must never require a second click on the row or a
 *  Select All, and remembering an earlier independent "Yes" is exactly why _qprIsGated is
 *  re-evaluated fresh here rather than assumed from this one click alone (see that function's
 *  own comment — On-Chance and AQ are independent, and this entry becomes selectable only once
 *  BOTH apply). This is a one-shot reaction to THIS click, not a standing rule re-applied on
 *  every render — an operator's own manual (de)select afterward, or any OTHER row's decision,
 *  is read back unchanged by every subsequent render (see _qprRenderEntryTable, which only
 *  ever reads `_qprSelections`, never recomputes it). */
function _qprApplyGateTransition(section, entry) {
  const selected = _qprSelections.get(section.id) || new Set();
  const key = _qprEntryKey(entry);
  if (_qprIsGated(section, entry)) selected.delete(key);
  else selected.add(key);
  _qprSelections.set(section.id, selected);
}

function _qprHandleAqConfirmationClick(e) {
  const section = _qprActiveSection();
  if (!section) return;

  const nameBtn = e.target.closest('.qpr-choice-option');
  if (nameBtn) {
    const key = nameBtn.dataset.key;
    const entry = section.entries.find(x => _qprEntryKey(x) === key);
    if (!entry) return;
    _qprSetNameChoice(section.id, key, nameBtn.dataset.choice);
    // The operator can change their mind freely — choosing a DIFFERENT option just
    // overwrites the previous one (_qprSetNameChoice always replaces, never merges) and this
    // same one-shot gate-transition reaction re-fires exactly as any other decision click
    // does (see this function's own comment on _qprApplyGateTransition).
    _qprApplyGateTransition(section, entry);
    _qprRender();
    return;
  }

  const aqBtn = e.target.closest('.qpr-aq-confirm-btn, .qpr-aq-decline-btn');
  if (aqBtn) {
    const key = aqBtn.dataset.key;
    const entry = section.entries.find(x => _qprEntryKey(x) === key);
    if (!entry) return;
    _qprSetAqDecision(section.id, key, aqBtn.dataset.decision);
    _qprApplyGateTransition(section, entry);
    _qprRender();
    return;
  }

  const ocBtn = e.target.closest('.qpr-oc-confirm-btn, .qpr-oc-decline-btn');
  if (ocBtn) {
    const key = ocBtn.dataset.key;
    const entry = section.entries.find(x => _qprEntryKey(x) === key);
    if (!entry) return;
    _qprSetOcDecision(section.id, key, ocBtn.dataset.decision);
    _qprApplyGateTransition(section, entry);
    _qprRender();
  }
}

function _qprRenderEntryTable() {
  const listEl = document.getElementById('qprEntryList');
  const selCountEl = document.getElementById('qprSelCount');
  if (!listEl) return;

  const section = _qprActiveSection();
  if (!section) {
    listEl.innerHTML = `<div class="qpr-empty-state">${_qprParsed?.fatal ? _qprEsc(_qprFatalMessage(_qprParsed.fatal)) : 'Select a section above to review its sequences.'}</div>`;
    if (selCountEl) selCountEl.textContent = '';
    return;
  }
  if (!section.entries.length) {
    listEl.innerHTML = `<div class="qpr-empty-state">No valid sequences were detected in this section.</div>`;
    if (selCountEl) selCountEl.textContent = 'Selected: 0 of 0';
    return;
  }

  const duplicateCounts = _qprEffectiveDuplicates(section);
  const selected = _qprSelections.get(section.id) || new Set();
  const ocRowMode = _qprOcRowModeActive(section);
  // Phase 5E-11/12: preserve original PDF sequence order — never reordered by selection or correction.
  const rows = section.entries.map(entry => {
    const key = _qprEntryKey(entry);
    const eff = _qprEffective(section, entry);
    const finalName = _qprFinalFolderName(section, entry);
    const srDisplay = eff.suffix ? `${eff.number}${eff.suffix}` : String(eff.number);
    const isDuplicate = !eff.invalid && finalName && (duplicateCounts.get(finalName) || 0) > 1;
    // A pending/declined AQ marker, a pending/skipped On-Chance occurrence, or an unresolved
    // folder-name choice is never selectable — same unconditional "never trust eff.invalid
    // alone" discipline this row already applies, just for the combined gate (see
    // _qprIsGated's own comment).
    const gated = _qprIsGated(section, entry);
    const labelValidation = _qprFolderLabelValidation(section, entry);
    const checked = selected.has(key) && !eff.invalid && !gated && labelValidation.ok;
    const aqState = entry.needsAqConfirmation ? _qprAqStateFor(section.id, key) : null;
    const ocState = entry.onChance ? _qprOcStateFor(section.id, key) : null;
    const nameChoiceGated = entry.needsFolderNameChoice && !_qprCorrections.get(section.id)?.get(key) && !_qprNameChoiceFor(section.id, key);
    // A GROUPED decline is never "Declined" in the row's own status pill — its base code is
    // fully eligible (see _qprIsAqGated's own comment) — only a STANDALONE decline, or a
    // skipped On-Chance occurrence, permanently excludes the row for this review.
    const standaloneAqDeclined = aqState === 'declined' && !entry.isGroupedAq;
    const ocSkipped = ocState === 'skipped';
    // Kept short and consistent (never more than ~10 characters) — this is a dedicated,
    // narrow trailing column (see .qpr-status-pill's own CSS comment on the overflow a
    // longer phrase like "Needs Confirmation" caused in a live screenshot this feature's own
    // visual-verification pass took); the full reason always lives in this span's own
    // `title` tooltip and in the dedicated question/controls above the table.
    const statusHtml = eff.invalid
      ? `<span class="qpr-status-pill invalid" title="${_qprEsc(eff.error || 'Invalid')}">Invalid</span>`
      : !labelValidation.ok
        ? `<span class="qpr-status-pill invalid" title="${_qprEsc(labelValidation.error)}">Bad Label</span>`
      : ocSkipped
        ? `<span class="qpr-status-pill declined" title="On-Chance visit skipped — not eligible for creation">Skipped</span>`
        : standaloneAqDeclined
          ? `<span class="qpr-status-pill declined" title="Declined — not eligible for creation">Declined</span>`
          : gated
            ? `<span class="qpr-status-pill pending" title="Awaiting confirmation above">${nameChoiceGated ? 'Needs Name' : 'Needs Answer'}</span>`
            : isDuplicate
              ? `<span class="qpr-status-pill duplicate" title="Duplicate folder name within this section">Duplicate</span>`
              : `<span class="qpr-status-pill valid">Valid</span>`;
    // Row-confirmation mode: "give each On-Chance row a compact, keyboard-accessible choice
    // ('Took place'/'Skip')... clearly show the current answer and allow it to be changed" —
    // this REPLACES the passive status pill for this row (rather than sitting beside it) so
    // the column stays one compact cell, the same "Select | Sr | Sharaf | Folder name+chips |
    // Folder label | Status" six-column shape every other row keeps. Only takes over when the
    // row is otherwise valid — an invalid/bad-label row still needs its own error shown here,
    // not an occurrence choice that could not be acted on anyway.
    const ocToggleHtml = (entry.onChance && ocRowMode && !eff.invalid && labelValidation.ok) ? `
      <span class="qpr-oc-row-toggle" role="group" aria-label="Did sequence ${_qprEsc(srDisplay)} take place?">
        <button type="button" class="qpr-oc-row-btn${ocState === 'took-place' ? ' active' : ''}" data-key="${_qprEsc(key)}" data-decision="took-place" aria-pressed="${ocState === 'took-place'}">Took place</button>
        <button type="button" class="qpr-oc-row-btn skip${ocState === 'skipped' ? ' active' : ''}" data-key="${_qprEsc(key)}" data-decision="skipped" aria-pressed="${ocState === 'skipped'}">Skip</button>
      </span>` : null;
    // Nikah is additional information about this sequence, never part of its folder code
    // (the primary Sharaf alone always determines that) and never its own column — a
    // compact text-only indicator inside the already-flexible folder-name cell, per the fix
    // brief's own "do not add a new column if a compact secondary indicator fits better"
    // instruction. Survives any Sharaf-type edit untouched: `entry` itself (and its
    // `hasNikah`/`nikahCount`/`nikahMarkers`, set once at parse time) is never replaced by a
    // correction — only the overlaid `eff` values change — so there is nothing extra to wire
    // up here. Collected as data (not HTML strings) so a row with MANY of these ("01MZ-N"'s
    // own four — three Nikahs plus one Majmui Ziyafat) can be collapsed into a single
    // accessible summary instead of forcing the row onto a second line — see the
    // INLINE_CHIP_LIMIT branch below.
    const eventChips = [];
    for (const n of (entry.nikahMarkers || [])) {
      eventChips.push({ text: n != null ? `Nikah ${n}` : 'Nikah', title: 'Nikah will also take place during this sequence' });
    }
    // Mirrors the Nikah loop exactly, for numbered Majmui Ziyafat occurrences (see MZ_RE's
    // own comment in main/qmzProgramPdfParser.js) — present unconditionally, same as Nikah's
    // own chip, regardless of whether THIS visit's folder name happens to be named after it.
    for (const n of (entry.mzMarkers || [])) {
      eventChips.push({ text: n != null ? `Majmui Ziyafat ${n}` : 'Majmui Ziyafat', title: 'Majmui Ziyafat will also take place during this sequence' });
    }
    // "Show one chip per confirmed Aqeeqa" — ONLY for a GROUPED visit whose AQ question has
    // actually been CONFIRMED (never standalone — "01AQ" already fully expresses that on its
    // own — and never while pending/declined, where the generic "Sharaf: ..." badge below
    // still carries the traceability instead). One chip per source marker, numbered by
    // whatever digit it printed ("A-1"->"Aqeeqa 1") or bare "Aqeeqa" for an unnumbered "A".
    const showAqConfirmedChips = entry.needsAqConfirmation && entry.isGroupedAq && aqState === 'confirmed';
    if (showAqConfirmedChips) {
      for (const m of entry.sourceMarkers) {
        const num = /^A-?([12])$/.exec(m)?.[1];
        eventChips.push({ text: num ? `Aqeeqa ${num}` : 'Aqeeqa', title: `Confirmed Aqeeqa — source: ${m}`, aq: true });
      }
    }
    // Space-tight rows (anything past 2 event chips) collapse into one focusable, keyboard-
    // operable disclosure button showing the count — opened/closed via
    // _qprHandleEntryListChange's own click handler — rather than ever wrapping the row onto
    // a second line. Two or fewer stay inline exactly as before (the common case).
    const INLINE_CHIP_LIMIT = 2;
    let chipsHtml;
    if (eventChips.length === 0) {
      chipsHtml = '';
    } else if (eventChips.length <= INLINE_CHIP_LIMIT) {
      chipsHtml = eventChips.map(c => ` <span class="qpr-nikah-badge${c.aq ? ' qpr-aq-chip' : ''}" title="${_qprEsc(c.title)}">${_qprEsc(c.text)}</span>`).join('');
    } else {
      const popId = `qpr-chips-${_qprEsc(key).replace(/[^a-zA-Z0-9]/g, '')}`;
      chipsHtml = ` <span class="qpr-chip-summary">
          <button type="button" class="qpr-chip-summary-btn" data-key="${_qprEsc(key)}" aria-haspopup="true" aria-expanded="false" aria-controls="${popId}">${eventChips.length} events ▾</button>
          <div class="qpr-chip-popover hidden" id="${popId}" role="group" aria-label="Events for sequence ${_qprEsc(srDisplay)}">
            ${eventChips.map(c => `<span class="qpr-nikah-badge${c.aq ? ' qpr-aq-chip' : ''}" title="${_qprEsc(c.title)}">${_qprEsc(c.text)}</span>`).join('')}
          </div>
        </span>`;
    }
    // Preserves the EXACT source marker text(s) ("A-1", "A2", bare "A", …) in Review
    // Sequences while the interpretation is pending or declined — the operator can always see
    // which printed value(s) this AQ came from. Once confirmed-and-grouped, the chips above
    // already show this (numbered) more usefully, so this generic badge steps aside rather
    // than duplicating the same information two different ways on the same row.
    const aqMarkerHtml = (entry.needsAqConfirmation && !showAqConfirmedChips) ? ` <span class="qpr-aq-marker-badge" title="Source Sharaf value(s) in the PDF">Sharaf: ${_qprEsc(entry.sourceMarkers.join(', '))}</span>` : '';
    // Row-confirmation mode (six or more On-Chance visits detected) moves the actual
    // confirmation INTO this row (see ocToggleHtml below, in the status column) — the plain
    // "On Chance" text badge steps aside here so the same fact is never shown twice on one
    // row. Below six, this badge is the whole story (unchanged) and the question/buttons stay
    // in the panel above the table, exactly as before.
    const ocHtml = (entry.onChance && !ocRowMode) ? ` <span class="qpr-aq-marker-badge" title="Marked On Chance in the PDF">On Chance</span>` : '';
    chipsHtml = `${chipsHtml}${aqMarkerHtml}${ocHtml}`;
    // The code portion lives in its OWN span (`.qpr-folder-name-code`) so the folder-label
    // input's own `input` handler can update just this text node directly — never
    // re-rendering the whole list (which would destroy the input's focus/caret mid-keystroke;
    // see _qprHandleFolderLabelInput's own comment).
    const codeSpan = !eff.code
      ? `<span class="qpr-folder-name-code qpr-awaiting">Awaiting folder name</span>`
      : `<span class="qpr-folder-name-code">${eff.edited ? `<span class="orig">${_qprEsc(entry.folderName)}</span>` : ''}${_qprEsc(finalName || eff.code)}</span>`;
    const folderHtml = eff.invalid
      ? `<span class="qpr-folder-name">—</span>`
      : `<span class="qpr-folder-name">${codeSpan}${chipsHtml}</span>`;
    // "Add an optional, free-typing Folder label" — positioned after the code/chips, before
    // the status badge. Disabled while there is no base code at all yet (nothing to attach a
    // label to) — re-enables itself the moment the operator resolves whatever is still
    // gating this row, on the very next full render. "Show an inline error for invalid input"
    // — a path-separator (or similar) label gets the same 'invalid' styling/title the seq/type
    // fields already use for a rejected manual correction, and keeps the row unselectable
    // (see `checked`/the checkbox's own `disabled` just below) until corrected — the operator
    // can always see and fix it in place; nothing is silently reverted or stripped.
    const labelFieldHtml = eff.invalid
      ? '<span class="qpr-folder-label-placeholder" aria-hidden="true"></span>'
      : `<input type="text" class="qpr-folder-label-field${labelValidation.ok ? '' : ' invalid'}" data-key="${_qprEsc(key)}" value="${_qprEsc(_qprFolderLabelFor(section.id, key))}" placeholder="Folder label (optional)" ${!eff.code ? 'disabled' : ''} ${labelValidation.ok ? '' : `title="${_qprEsc(labelValidation.error)}"`} aria-label="Folder label for sequence ${_qprEsc(srDisplay)}">`;
    // "Synchronize the question, Sharaf dropdown, and folder preview" — for a visit under the
    // standing rule's own folder-name-choice gate (and not already overridden by a manual seq/
    // type correction — see this row's own `hasManualCorrection` check), this dropdown's own
    // option set is narrowed to EXACTLY this visit's own applicable choices (never the fixed
    // Q/M/Z/MZ/O/AQ list — none of those are valid names for a visit with no default
    // primary), bound to whichever option is actually resolved right now (the dedicated
    // choice buttons above, or a prior selection through this very dropdown — both write to
    // the SAME _qprNameChoices state, so either path stays in sync with the other). Before
    // any choice, an explicit disabled placeholder option is marked `selected` — the root
    // cause this replaces: leaving NO option matching eff.letter (e.g. 'MZ-N', never in the
    // old fixed list at all) let the native <select> fall back to visually/programmatically
    // selecting its own first real option ("Q") with nothing in this code ever having chosen
    // that, exactly the same class of bug _qprOpenReview's own fixed first-open issue was.
    const hasManualCorrection = !!_qprCorrections.get(section.id)?.get(key);
    let typeOptionsHtml, typeSelectValue;
    if (entry.needsFolderNameChoice && !hasManualCorrection) {
      const chosenKey = _qprNameChoiceFor(section.id, key);
      const chosenOpt = _qprNameChoiceOption(entry, chosenKey);
      typeSelectValue = chosenOpt ? chosenOpt.letters : '';
      typeOptionsHtml = `<option value="" disabled${chosenOpt ? '' : ' selected'}>—</option>`
        + (entry.folderNameOptions || []).map(o => `<option value="${_qprEsc(o.letters)}"${o.letters === typeSelectValue ? ' selected' : ''}>${_qprEsc(o.letters)}</option>`).join('');
    } else {
      // "QMZ Sequence Enhancements" — O/AQ added alongside Q/M/Z/MZ so a PDF-detected O/AQ
      // entry has a matching <option> to select, and so a manual correction can choose
      // either new type too, same as any existing one.
      typeSelectValue = eff.letter;
      typeOptionsHtml = ['Q', 'M', 'Z', 'MZ', 'O', 'AQ'].map(t => `<option value="${t}"${t === eff.letter ? ' selected' : ''}>${t}</option>`).join('');
    }
    return `
      <div class="qpr-entry-row${eff.invalid ? ' invalid' : ''}${gated ? ' aq-gated' : ''}" data-key="${_qprEsc(key)}">
        <input type="checkbox" class="qpr-entry-check" data-key="${_qprEsc(key)}" ${checked ? 'checked' : ''} ${(eff.invalid || gated || !labelValidation.ok) ? 'disabled' : ''} aria-label="Select ${_qprEsc(finalName || eff.code || entry.folderName || ('sequence ' + srDisplay))}">
        <input type="text" class="qpr-seq-field${eff.edited ? ' edited' : ''}" data-key="${_qprEsc(key)}" data-field="seq" value="${_qprEsc(srDisplay)}" maxlength="4" aria-label="Sequence number">
        <select class="qpr-type-field${eff.edited ? ' edited' : ''}" data-key="${_qprEsc(key)}" data-field="type" aria-label="QMZ type for sequence ${_qprEsc(srDisplay)}">
          ${typeOptionsHtml}
        </select>
        ${folderHtml}
        ${labelFieldHtml}
        ${ocToggleHtml || statusHtml}
      </div>`;
  }).join('');
  listEl.innerHTML = rows;

  const eligibleCount = section.entries.filter(e => _qprIsCreatable(section, e)).length;
  const selectedCount = [...selected].filter(k => {
    const entry = section.entries.find(e => _qprEntryKey(e) === k);
    return entry && _qprIsCreatable(section, entry);
  }).length;
  if (selCountEl) selCountEl.textContent = `Selected: ${selectedCount} of ${eligibleCount}`;
}

function _qprEsc(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

// ── Entry-list interaction (event delegation on the list container) ────────────────────────
function _qprHandleEntryListChange(e) {
  const section = _qprActiveSection();
  if (!section) return;

  if (e.target.matches('.qpr-entry-check')) {
    const key = e.target.dataset.key;
    const set = _qprSelections.get(section.id) || new Set();
    if (e.target.checked) set.add(key); else set.delete(key);
    _qprSelections.set(section.id, set);
    _qprRenderEntryTable(); // only the count/row state needs refreshing, not the whole modal
    return;
  }

  if (e.target.matches('.qpr-type-field')) {
    const key = e.target.dataset.key;
    const entry = section.entries.find(x => _qprEntryKey(x) === key);
    // "Changing the row dropdown to N must immediately select 01N in the question and update
    // the folder preview" — for a standing-rule entry with no manual correction yet, this
    // dropdown IS one of the two ways to make the folder-name choice (the dedicated buttons
    // above are the other) — both write to the exact same _qprNameChoices state, so this
    // never drifts from the question/buttons the way the type-select used to (see
    // _qprRenderEntryTable's own comment on typeOptionsHtml for the bug this replaces).
    if (entry && entry.needsFolderNameChoice && !_qprCorrections.get(section.id)?.get(key)) {
      const opt = (entry.folderNameOptions || []).find(o => o.letters === e.target.value);
      if (opt) {
        _qprSetNameChoice(section.id, key, opt.key);
        _qprApplyGateTransition(section, entry);
        _qprRender(); // the dedicated choice buttons above must reflect this too, not just the row
      }
      return;
    }
  }

  if (e.target.matches('.qpr-seq-field, .qpr-type-field')) {
    _qprHandleEntryCorrection(section, e.target);
  }
}

// "Compact the event chips into an accessible summary whose full list can be opened by mouse
// or keyboard" — a plain <button>, so Enter/Space already toggle it for free (native click
// behavior); bound to 'click' (not the 'change' delegate above, which a button never fires)
// and closed on an outside click or Escape, the same dismissal convention this app's other
// popovers/dropdowns already use. Only ever flips its own open/closed state — never a full
// re-render, which would needlessly reset every OTHER row's own popover too.
/** Closes every currently-open chip-events popover (there is at most one in practice, but
 *  this is defensive against more). Also called on scroll (the entry list itself scrolls
 *  internally — see its own `overflow-y: auto` — and a position:fixed popover anchored to a
 *  button that just scrolled out from under it would otherwise float disconnected). */
function _qprCloseChipPopovers() {
  document.querySelectorAll('#qprEntryList .qpr-chip-summary-btn[aria-expanded="true"]').forEach(btn => {
    btn.setAttribute('aria-expanded', 'false');
    document.getElementById(btn.getAttribute('aria-controls'))?.classList.add('hidden');
  });
}

function _qprHandleEntryListClick(e) {
  const ocRowBtn = e.target.closest('.qpr-oc-row-btn');
  if (ocRowBtn) {
    const section = _qprActiveSection();
    const entry = section && section.entries.find(x => _qprEntryKey(x) === ocRowBtn.dataset.key);
    if (!section || !entry) return;
    // "Preserve... the operator's scroll position when an answer changes" — answering reruns
    // _qprRenderAqConfirmations() (the summary's own progress count changes) and
    // _qprRenderEntryTable() (this row's own re-render), both full innerHTML replacements of
    // their containers; captured and restored explicitly here rather than assumed, since the
    // real failure this whole feature exists to fix was exactly this class of "the operator
    // scrolled, then something reset it."
    const listEl = document.getElementById('qprEntryList');
    const bodyEl = document.getElementById('qprBody');
    const savedListScroll = listEl ? listEl.scrollTop : null;
    const savedBodyScroll = bodyEl ? bodyEl.scrollTop : null;
    _qprSetOcDecision(section.id, ocRowBtn.dataset.key, ocRowBtn.dataset.decision);
    _qprApplyGateTransition(section, entry);
    _qprRenderAqConfirmations();
    _qprRenderEntryTable();
    _qprUpdateCreateButtonState();
    if (listEl && savedListScroll != null) listEl.scrollTop = savedListScroll;
    if (bodyEl && savedBodyScroll != null) bodyEl.scrollTop = savedBodyScroll;
    return;
  }
  const btn = e.target.closest('.qpr-chip-summary-btn');
  if (btn) {
    const pop = document.getElementById(btn.getAttribute('aria-controls'));
    const nowOpen = btn.getAttribute('aria-expanded') !== 'true';
    _qprCloseChipPopovers();
    btn.setAttribute('aria-expanded', String(nowOpen));
    if (pop) {
      pop.classList.toggle('hidden', !nowOpen);
      // `position: fixed`, positioned here (not in CSS) from the button's own live
      // viewport rect — `.qpr-entry-list` scrolls internally (`overflow-y: auto`), which
      // would otherwise clip a CSS-anchored `position: absolute` popover the moment the row
      // scrolls anywhere but the very top (confirmed directly: the popover rendered but was
      // entirely invisible, cut off by the list's own overflow, in a live screenshot this
      // feature's own visual-verification pass took before this fix).
      if (nowOpen) {
        const r = btn.getBoundingClientRect();
        pop.style.top = `${r.bottom + 4}px`;
        pop.style.left = `${r.left}px`;
      }
    }
    return;
  }
  if (!e.target.closest('.qpr-chip-popover')) _qprCloseChipPopovers();
}

async function _qprHandleEntryCorrection(section, fieldEl) {
  const key = fieldEl.dataset.key;
  const entry = section.entries.find(x => _qprEntryKey(x) === key);
  if (!entry) return;

  const row = fieldEl.closest('.qpr-entry-row');
  const seqRaw  = row.querySelector('.qpr-seq-field')?.value ?? '';
  const typeRaw = row.querySelector('.qpr-type-field')?.value ?? entry.letter;
  const { number, suffix } = _qprSplitSequenceInput(seqRaw);

  const myGen = _qprGeneration; // guard: don't apply a validation response after the review itself was closed/replaced
  const res = await window.api.qmzValidateSequenceInput({ number, letter: typeRaw, suffix });
  if (myGen !== _qprGeneration) return;

  const bucket = _qprCorrections.get(section.id) || new Map();
  if (res.ok) {
    bucket.set(key, { number: res.number, letter: res.letter, suffix: res.suffix, code: res.code, error: null });
  } else {
    // Preserve exactly what the operator typed rather than reverting it — Phase 6: "Do not
    // silently truncate or reinterpret invalid input" — and mark the row invalid/unselectable.
    bucket.set(key, { number, letter: typeRaw, suffix, code: null, error: res.error });
    const sel = _qprSelections.get(section.id);
    if (sel) sel.delete(key); // an entry that just became invalid can never be "ready" — Phase 7-5/10
  }
  _qprCorrections.set(section.id, bucket);
  _qprRenderEntryTable();
}

/** "Preserve keyboard focus and the caret while typing" — a full _qprRenderEntryTable() call
 *  would replace the whole list's innerHTML on every keystroke and destroy the input's own
 *  focus/caret immediately. This handler instead updates ONLY the state map and the one
 *  adjacent `.qpr-folder-name-code` text node in THIS row — the input element itself is never
 *  touched, so the browser's own native focus/caret/selection state survives untouched across
 *  every keystroke. The checkbox/status-pill ("Invalid Label"/disabled state) still only
 *  catch up on the next FULL render (the next click, section switch, or decision) — an
 *  acceptable, deliberate trade-off for this one field, exactly as the instruction's own
 *  "preserve focus" requirement implies no other field can make. */
function _qprHandleFolderLabelInput(e) {
  if (!e.target.matches('.qpr-folder-label-field')) return;
  const section = _qprActiveSection();
  if (!section) return;
  const key = e.target.dataset.key;
  const entry = section.entries.find(x => _qprEntryKey(x) === key);
  if (!entry) return;

  _qprSetFolderLabel(section.id, key, e.target.value);

  const validation = _qprFolderLabelValidation(section, entry);
  e.target.classList.toggle('invalid', !validation.ok);
  if (validation.ok) e.target.removeAttribute('title'); else e.target.title = validation.error;

  const row = e.target.closest('.qpr-entry-row');
  const codeEl = row?.querySelector('.qpr-folder-name-code');
  if (codeEl && !codeEl.classList.contains('qpr-awaiting')) {
    const finalName = _qprFinalFolderName(section, entry);
    // The original-code strikethrough (`.orig`, shown only after a manual seq/type
    // correction) is a SEPARATE child node of this same span — preserved untouched here by
    // only ever replacing the trailing text node, never the span's full innerHTML.
    const origEl = codeEl.querySelector('.orig');
    codeEl.textContent = finalName || '';
    if (origEl) codeEl.insertBefore(origEl, codeEl.firstChild);
  }
}

// ── Select All / Clear All (Phase 5E-5/6 — operate on the ACTIVE section's eligible entries only) ──
function _qprSelectAll() {
  const section = _qprActiveSection();
  if (!section) return;
  const set = new Set();
  for (const entry of section.entries) {
    if (_qprIsCreatable(section, entry)) set.add(_qprEntryKey(entry));
  }
  _qprSelections.set(section.id, set);
  _qprRenderEntryTable();
}
function _qprClearAll() {
  const section = _qprActiveSection();
  if (!section) return;
  _qprSelections.set(section.id, new Set());
  _qprRenderEntryTable();
}

// ════════════════════════════════════════════════════════════════════════════
// Stage 4 of "PDF-Assisted QMZ Workspace Folder Generation" — validated folder creation.
//
// Everything above this point (Stage 3) remains strictly read-only. Everything below is the
// ONLY code in this file that may ever call window.api.qmzCreateReviewedSequences — and it is
// reached exclusively via an explicit operator click on #qprConfirmCreateBtn, never as a side
// effect of parsing, section switching, a checkbox change, or opening the preview. The preview
// step (_qprShowPreview/_qprBuildPreview) computes everything client-side for display only and
// never writes anything; the actual creation (_qprConfirmCreate) always revalidates against
// the live workspace one more time via the main-process service, which itself never trusts
// this preview's numbers either (see qmzService.createReviewedSequences's own comment).
// ════════════════════════════════════════════════════════════════════════════

function _qprRenderEnrouteSection() {
  const checkbox = document.getElementById('qprEnrouteCheckbox');
  const status   = document.getElementById('qprEnrouteStatus');
  if (checkbox) checkbox.checked = _qprEnrouteChecked;
  if (status) {
    // Reflects the ALREADY-OPEN QMZ workspace's own live scan — no extra IPC round-trip needed,
    // and importantly this is the ACTIVE workspace's Enroute, never the PDF section's city.
    status.textContent = _qmzData?.enroute?.exists ? 'Enroute folder already exists in this workspace.' : '';
  }
}

/** Entries eligible for creation in the active section: selected (checked) AND currently valid
 *  (an entry that became invalid via a correction can never be "selected" — see
 *  _qprHandleEntryCorrection, which already removes it from the selection set on that
 *  transition) — mapped to the plain {number, letter, suffix} shape the IPC/service layer
 *  expects, using each entry's EFFECTIVE (corrected-or-original) values. `hasNikah` is carried
 *  through from the original parsed entry (set once at parse time by _groupClassifiedRows/
 *  _normalizeEntry, untouched by number/letter/suffix corrections) so createReviewedSequences
 *  can persist it — see "Implement Durable QMZ Nikah Sequence Information". */
function _qprSelectedCreatableEntries() {
  const section = _qprActiveSection();
  if (!section) return [];
  const selected = _qprSelections.get(section.id) || new Set();
  const out = [];
  for (const entry of section.entries) {
    const key = _qprEntryKey(entry);
    if (!selected.has(key)) continue;
    if (!_qprIsCreatable(section, entry)) continue; // defensive — should already be unselected, never trust that alone (now also covers an invalid folder label)
    const eff = _qprEffective(section, entry);
    // Derived straight from the effective code string itself (never from entry.isGroupedAq
    // alone) so a manual seq/type correction on an AQ-confirmed row is still represented
    // correctly either way — "-AQ" is never possible on an explicit AQ entry (eff.letter
    // itself would be 'AQ', which qmzService.js's own formatCode/parseCode already refuse to
    // combine with it).
    const aqeeqaIncluded = eff.letter !== 'AQ' && /-AQ$/.test(eff.code || '');
    out.push({
      number: eff.number, letter: eff.letter, suffix: eff.suffix,
      code: eff.code, // the BASE identity code — every existing AQ-sibling/duplicate check below keys on this, unaffected by any label
      finalCode: _qprFinalFolderName(section, entry), // the exact name shown/created, with the label applied — see that function's own comment
      label: _qprFolderLabelFor(section.id, key).trim(),
      // "Standing rule... re-importing... with a different naming choice... must surface the
      // existing-folder conflict" — every OTHER option the operator could have chosen for
      // this same visit, so createSequence()'s own sibling check (main/qmzService.js) can
      // recognize a differently-named folder as the SAME visit rather than a new one.
      nameChoiceSiblingLetters: entry.needsFolderNameChoice ? (entry.folderNameOptions || []).map(o => o.letters).filter(l => l !== eff.letter) : [],
      hasNikah: !!entry.hasNikah, aqeeqaIncluded,
    });
  }
  return out;
}

function _qprUpdateCreateButtonState() {
  const btn = document.getElementById('qprCreateBtn');
  if (!btn) return;
  const hasNumbered = _qprSelectedCreatableEntries().length > 0;
  btn.disabled = !(hasNumbered || _qprEnrouteChecked);
}

// ── Creation preview (Phase 7) — pure, read-only computation for display only ──────────────
function _qprBuildPreview() {
  const entries = _qprSelectedCreatableEntries();
  // Every display/dedup/exists check below uses `finalCode` (the label-inclusive name — what
  // would actually appear on disk), never the bare `code` — two entries sharing a base code
  // but carrying DIFFERENT labels are genuinely different folder names, not duplicates of
  // each other (see _qprEffectiveDuplicates's own comment for the same reasoning in the
  // review table itself).
  const codeCounts = new Map();
  for (const e of entries) codeCounts.set(e.finalCode, (codeCounts.get(e.finalCode) || 0) + 1);

  const toCreate = [];
  const exists   = [];
  const blocked  = [];
  const seen     = new Set();
  for (const e of entries) {
    if (codeCounts.get(e.finalCode) > 1) {
      if (!seen.has(e.finalCode)) { blocked.push({ code: e.finalCode, reason: 'duplicate selection' }); seen.add(e.finalCode); }
      continue;
    }
    // "QMZ Included Aqeeqa" re-import conflict — surfaced HERE, in the preview, rather than
    // only discovered at actual creation time, so the operator sees it before confirming at
    // all. The sibling check mirrors createSequence()'s own authoritative one exactly (same
    // "-AQ" suffix semantics) — never a silent double-create, and never an automatic rename
    // of a folder that may already contain photographs (per this feature's own instruction).
    // Keyed on the BASE `e.code` (never `finalCode`) — a label never participates in this
    // dimension of identity.
    const siblingCode = /-AQ$/.test(e.code) ? e.code.slice(0, -3) : (e.letter !== 'AQ' ? `${e.code}-AQ` : null);
    const siblingExists = siblingCode && (_qmzData?.sequences || []).some(s => s.code === siblingCode);
    if (siblingExists) {
      blocked.push({ code: e.finalCode, reason: `${siblingCode} already exists for this visit — would create a second, separate folder` });
      continue;
    }
    // "Standing rule... re-importing... with a different naming choice... must surface the
    // existing-folder conflict" — mirrors createSequence()'s own nameChoiceSiblingLetters
    // check, for the SAME reason: shown here in the preview, not only discovered at the
    // actual creation step.
    const nameChoiceSibling = (e.nameChoiceSiblingLetters || [])
      .map(l => _qprFormatBaseCode(e.number, l, e.suffix))
      .find(siblingBase => (_qmzData?.sequences || []).some(s => s.code === siblingBase || s.code.startsWith(`${siblingBase}-`)));
    if (nameChoiceSibling) {
      blocked.push({ code: e.finalCode, reason: `${nameChoiceSibling} already exists for this visit — choosing a different folder name would create a second, separate folder` });
      continue;
    }
    // "Add an optional, free-typing Folder label" — re-importing the SAME visit under a
    // DIFFERENT label (or no label at all, where one already exists) must surface a conflict
    // here too, before the operator ever confirms — mirrors createSequence()'s own
    // label-sibling check exactly (same reasoning: never a silent second folder, never an
    // automatic rename).
    const labelSibling = (_qmzData?.sequences || []).find(s => s.number === e.number && s.letter === e.letter && s.suffix === e.suffix && s.code !== e.finalCode && (s.code === e.code || s.code.startsWith(`${e.code}-`)));
    if (labelSibling) {
      blocked.push({ code: e.finalCode, reason: `${labelSibling.code} already exists for this visit — a different label would create a second, separate folder` });
      continue;
    }
    // _qmzData is the ALREADY-open workspace's own live scan — reused here rather than a fresh
    // IPC round-trip purely for the PREVIEW's display; the real creation step re-checks disk
    // state itself server-side regardless of what this preview shows.
    const onDiskAlready = (_qmzData?.sequences || []).some(s => s.code === e.finalCode);
    (onDiskAlready ? exists : toCreate).push(e.finalCode);
  }

  const workspaceCity = _qmzEventContext?.component?.city || null;
  const section       = _qprActiveSection();
  const sectionCity   = section?.cityLabel || null;
  const mismatch      = !!(workspaceCity && sectionCity && _qprNormalizeCityLabel(workspaceCity) !== _qprNormalizeCityLabel(sectionCity));

  let enroutePreview = null;
  if (_qprEnrouteChecked) {
    enroutePreview = { label: 'Enroute', alreadyExists: !!_qmzData?.enroute?.exists };
  }

  return { toCreate, exists, blocked, mismatch, workspaceCity, sectionCity, enroutePreview };
}

function _qprRenderPreview(preview) {
  const wsEl  = document.getElementById('qprPreviewWorkspace');
  const secEl = document.getElementById('qprPreviewSection');
  if (wsEl)  wsEl.textContent  = preview.workspaceCity || '(unknown)';
  if (secEl) secEl.textContent = preview.sectionCity   || '(unlabeled section)';

  const mismatchEl = document.getElementById('qprPreviewMismatchAck');
  if (mismatchEl) mismatchEl.classList.toggle('hidden', !preview.mismatch);
  const mismatchCheckbox = document.getElementById('qprMismatchAckCheckbox');
  if (mismatchCheckbox) mismatchCheckbox.checked = _qprMismatchAck;

  const toCreateList = [...preview.toCreate];
  const existsList   = [...preview.exists];
  if (preview.enroutePreview) {
    (preview.enroutePreview.alreadyExists ? existsList : toCreateList).push('Enroute');
  }

  const listHtml = (items, emptyLabel, cls = '') => items.length
    ? items.map(c => `<li class="${cls}">${_qprEsc(c)}</li>`).join('')
    : `<li class="qpr-preview-empty">${_qprEsc(emptyLabel)}</li>`;

  const toCreateEl = document.getElementById('qprPreviewToCreate');
  const existsEl    = document.getElementById('qprPreviewExists');
  const blockedEl   = document.getElementById('qprPreviewBlocked');
  if (toCreateEl) toCreateEl.innerHTML = listHtml(toCreateList, 'Nothing to create', '');
  if (existsEl)    existsEl.innerHTML   = listHtml(existsList, 'None', '');
  if (blockedEl)   blockedEl.innerHTML  = listHtml(preview.blocked.map(b => `${b.code} — ${b.reason}`), 'None', 'blocked');

  const totalsEl = document.getElementById('qprPreviewTotals');
  if (totalsEl) {
    totalsEl.textContent = `${toCreateList.length} new · ${existsList.length} already exist · ${preview.blocked.length} blocked`;
  }
}

function _qprShowPreview() {
  if (document.getElementById('qprCreateBtn')?.disabled) return;
  _qprMismatchAck = false;
  const preview = _qprBuildPreview();
  _qprRenderPreview(preview);
  _qprPreviewOpen = true;

  document.getElementById('qprCreatePreview')?.classList.remove('hidden');
  document.getElementById('qprCancelBtn')?.classList.add('hidden');
  document.getElementById('qprCreateBtn')?.classList.add('hidden');
  document.getElementById('qprBackToReviewBtn')?.classList.remove('hidden');
  const confirmBtn = document.getElementById('qprConfirmCreateBtn');
  if (confirmBtn) { confirmBtn.classList.remove('hidden'); confirmBtn.disabled = preview.mismatch; }
  // Hide the entry-editing surface while the preview is open — prevents an edit mid-preview
  // from silently invalidating a preview the operator is about to confirm against.
  const entryList = document.getElementById('qprEntryList');
  if (entryList) entryList.style.display = 'none';
  const enrouteRow = document.querySelector('.qpr-enroute-row');
  if (enrouteRow) enrouteRow.style.display = 'none';
}

function _qprBackToReview() {
  _qprPreviewOpen = false;
  _qprHidePreviewAndResultsDom();
  _qprRender();
}

function _qprHandleMismatchAckChange(e) {
  _qprMismatchAck = !!e.target.checked;
  const confirmBtn = document.getElementById('qprConfirmCreateBtn');
  if (confirmBtn) confirmBtn.disabled = !_qprMismatchAck;
}

/** The ONLY function in this entire feature that may create a folder. Reached exclusively via
 *  an explicit click on #qprConfirmCreateBtn, itself only ever shown after an explicit click on
 *  #qprCreateBtn. Revalidates the live workspace immediately before calling the IPC — never
 *  trusts the preview's own numbers, and bails out entirely if the review (or the whole QMZ
 *  workspace) was closed or superseded by a newer import while the preview sat open. */
async function _qprConfirmCreate() {
  if (_qprCreating) return; // guards against a double-click/duplicate submission
  if (!_qprPreviewOpen) return; // the preview must have been shown first — no shortcut into creation
  const section = _qprActiveSection();
  const entries = _qprSelectedCreatableEntries();
  if (!entries.length && !_qprEnrouteChecked) return; // nothing to do — button should already be disabled for this

  // Defense in depth (Phase 8): re-check the mismatch-acknowledgment requirement HERE, in the
  // handler itself, rather than trusting the button's `disabled` attribute alone — a
  // programmatically dispatched click can reach a listener even on a disabled control in some
  // engines, so the real gate must not live in the DOM state by itself.
  const preview = _qprBuildPreview();
  if (preview.mismatch && !_qprMismatchAck) {
    _qprSetCreateStatus('Please acknowledge the workspace/section mismatch before confirming.', 'err');
    return;
  }

  const myGen = _qprGeneration;
  if (!_qmzRoot || !_qmzOpen) { _qprSetCreateStatus('The QMZ workspace is no longer open.', 'err'); return; }

  _qprCreating = true;
  const confirmBtn = document.getElementById('qprConfirmCreateBtn');
  const backBtn    = document.getElementById('qprBackToReviewBtn');
  if (confirmBtn) confirmBtn.disabled = true;
  if (backBtn) backBtn.disabled = true;
  _qprSetCreateStatus('Creating folders…');

  let resp;
  try {
    resp = await window.api.qmzCreateReviewedSequences({
      qmzRoot: _qmzRoot, // read fresh at call time, not captured when the PDF was imported
      entries: entries.map(e => ({ number: e.number, letter: e.letter, suffix: e.suffix, hasNikah: !!e.hasNikah, aqeeqaIncluded: !!e.aqeeqaIncluded, nameChoiceSiblingLetters: e.nameChoiceSiblingLetters || [], label: e.label || '' })),
      includeEnroute: _qprEnrouteChecked,
    });
  } catch (err) {
    if (myGen === _qprGeneration) {
      _qprCreating = false;
      if (confirmBtn) confirmBtn.disabled = false;
      if (backBtn) backBtn.disabled = false;
      _qprSetCreateStatus('Folder creation failed unexpectedly.', 'err');
    }
    return;
  }
  if (myGen !== _qprGeneration) return; // review closed/superseded while this was in flight

  _qprCreating    = false;
  _qprPreviewOpen = false; // creation is complete — the preview is no longer "awaiting confirmation"
  _qprRenderCreateResults(resp, section);
  await _qmzRefresh(); // reflect newly-created folders in the live workspace immediately
}

function _qprSetCreateStatus(msg, cls) {
  const el = document.getElementById('qprStatus');
  if (!el) return;
  el.textContent = msg;
  el.className   = cls ? `qpr-status ${cls}` : 'qpr-status';
}

function _qprRenderCreateResults(resp, section) {
  const el = document.getElementById('qprCreateResults');
  if (!el) return;

  const STATUS_LABEL = {
    'created':              'Created',
    'already-exists':       'Already exists',
    'invalid':              'Invalid',
    'duplicate-in-request': 'Duplicate selection',
    'error':                'Failed',
    'conflict':             'Conflict',
  };
  const isOkStatus = s => s === 'created' || s === 'already-exists';

  const rows = resp.results.map(r => {
    const label = STATUS_LABEL[r.status] || r.status;
    const code  = r.code || `${r.number}${r.letter}`;
    return `<div class="qpr-result-row ${isOkStatus(r.status) ? 'ok' : 'fail'}">${_qprEsc(code)} — ${_qprEsc(label)}${r.error ? `: ${_qprEsc(r.error)}` : ''}</div>`;
  });
  if (resp.enroute) {
    const label = STATUS_LABEL[resp.enroute.status] || resp.enroute.status;
    rows.push(`<div class="qpr-result-row ${isOkStatus(resp.enroute.status) ? 'ok' : 'fail'}">Enroute — ${_qprEsc(label)}${resp.enroute.error ? `: ${_qprEsc(resp.enroute.error)}` : ''}</div>`);
  }
  el.innerHTML = rows.length ? rows.join('') : '<div class="qpr-result-row">Nothing was selected to create.</div>';
  el.classList.remove('hidden');

  document.getElementById('qprCreatePreview')?.classList.add('hidden');
  document.getElementById('qprBackToReviewBtn')?.classList.add('hidden');
  document.getElementById('qprConfirmCreateBtn')?.classList.add('hidden');

  const failed = resp.results.filter(r => !isOkStatus(r.status)).length + (resp.enroute && !isOkStatus(resp.enroute.status) ? 1 : 0);
  _qprSetCreateStatus(resp.ok ? 'Folder creation complete.' : `Folder creation finished with ${failed} issue(s).`, resp.ok ? 'ok' : 'err');
}

// Wire QMZ overlay event listeners — runs once at page load.
(function _initQMZListeners() {
  document.getElementById('qmzCloseBtn')?.addEventListener('click', _closeQMZManager);
  document.getElementById('qmzDoneBtn')?.addEventListener('click',  _closeQMZManager);

  document.getElementById('qmzSelectAllBtn')?.addEventListener('click', () => {
    const grid  = document.getElementById('qmzFileGrid');
    const boxes = [...(grid?.querySelectorAll('input[type="checkbox"]') ?? [])];
    const allOn = boxes.every(c => c.checked);
    boxes.forEach(c => {
      const p = c.closest('.file-tile')?.dataset.path;
      if (!p) return;
      c.checked = !allOn;
      c.closest('.file-tile').classList.toggle('selected', !allOn);
      if (!allOn) _qmzSelectedFiles.add(p); else _qmzSelectedFiles.delete(p);
    });
    _qmzUpdateActions();
  });

  document.getElementById('qmzClearSelBtn')?.addEventListener('click', () => {
    _qmzSelectedFiles.clear();
    const grid = document.getElementById('qmzFileGrid');
    grid?.querySelectorAll('.file-tile.selected').forEach(t => t.classList.remove('selected'));
    grid?.querySelectorAll('input[type="checkbox"]:checked').forEach(c => { c.checked = false; });
    _qmzUpdateActions();
  });

  // Delegated on the toolbar row rather than each button individually —
  // e.target.closest() finds the button regardless of exactly which
  // descendant node the click landed on, which is strictly more robust than
  // a listener bound to the button element itself.
  document.querySelector('#qmzOverlay .qmz-toolbar')?.addEventListener('click', e => {
    const sortBtn = e.target.closest('.qmz-sort-btn');
    if (sortBtn) { _qmzSetSort(sortBtn.dataset.qmzSort); return; }
    const viewBtn = e.target.closest('.qmz-view-btn');
    if (viewBtn) { _qmzSetViewMode(viewBtn.dataset.qmzView); return; }
  });
  document.getElementById('qmzTimelineToggle')?.addEventListener('change', e => {
    _qmzToggleTimeline(e.target.checked);
  });
  _qmzUpdateSortButtons();
  _qmzUpdateViewButtons();

  // Single delegated listener for all QMZ tile interaction — never rebuilt per
  // render, matching the O(1)/no-rebuild pattern used by import's #fileGrid.
  document.getElementById('qmzFileGrid')?.addEventListener('click', e => {
    if (e.target.type === 'checkbox') return;  // handled by the change listener below
    const tile = e.target.closest('.file-tile');
    if (!tile || !tile.dataset.path) return;
    // "AutoIngest — Fix Quick Assign Shortcut (Option/Alt + A)" follow-up: unlike clicking the
    // checkbox (which naturally takes focus), clicking the TILE BODY — the much larger, more
    // natural click target covering the whole photo — never moves document.activeElement at
    // all. In a real operator session, focus can be anywhere from an earlier interaction (the
    // sequence-number field, a search box, anything), and tile clicks left it there
    // indefinitely, silently blocking the editable-target guard for EVERY keyboard shortcut
    // afterward even though selection itself was working correctly — confirmed live: selecting
    // via tile click while #qmzSeqNumInput was previously focused left activeElement on that
    // input, and Option/Alt+A did nothing. Blurring any stale editable focus here, exactly
    // like a real click on real content should, fixes this independently of which element the
    // operator actually clicks to select a file.
    if (_isEditableTarget(document.activeElement)) document.activeElement.blur();
    _qmzHandleTileClick(tile.dataset.path, e.shiftKey);
  });
  document.getElementById('qmzFileGrid')?.addEventListener('change', e => {
    if (e.target.type !== 'checkbox') return;
    const path = e.target.dataset.path;
    if (!path) return;
    if (e.target.checked) _qmzSelectedFiles.add(path); else _qmzSelectedFiles.delete(path);
    _qmzSelectionAnchor = path;
    _qmzLastClickedPath = path;
    _qmzSyncOneTile(path);
    _qmzUpdateActions();
  });
  // Delegated error listener — thumbnail load failures fall back to the same
  // generic SVG placeholder import uses, instead of a native broken-image icon.
  document.getElementById('qmzFileGrid')?.addEventListener('error', e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('thumb-img')) return;
    if (img.dataset.loaded === 'error') return;
    const accentHex = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#89b4fa';
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG_FALLBACK_PHOTO.replace(/currentColor/g, accentHex))}`;
    img.dataset.loaded = 'error';
    img.classList.add('thumb-error');
  }, true);

  // Assign input: Enter → create-while-assigning flow
  document.getElementById('qmzAssignInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); _qmzHandleAssignByNumber(); }
  });
  document.getElementById('qmzChooserCancel')?.addEventListener('click', () => {
    document.getElementById('qmzTypeChooser').hidden = true;
    _qmzSetStatus('');
  });

  // Add Sequence controls
  document.getElementById('qmzAddNextBtn')?.addEventListener('click', _qmzHandleAddNext);
  document.getElementById('qmzAddSpecificBtn')?.addEventListener('click', _qmzHandleAddSpecific);
  document.getElementById('qmzSeqNumInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') _qmzHandleAddSpecific();
  });
  // "QMZ Sequence Enhancements" — suffix field + suggest button + live code preview.
  document.getElementById('qmzSeqSuggestSuffixBtn')?.addEventListener('click', _qmzHandleSuggestSuffix);
  document.getElementById('qmzSeqNumInput')?.addEventListener('input', _qmzUpdateSeqCodePreview);
  document.getElementById('qmzSeqSuffixInput')?.addEventListener('input', _qmzUpdateSeqCodePreview);
  document.getElementById('qmzSeqLetterSelect')?.addEventListener('change', _qmzUpdateSeqCodePreview);
  document.getElementById('qmzSeqSuffixInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') _qmzHandleAddSpecific();
  });

  // Bulk Create
  document.getElementById('qmzBulkInput')?.addEventListener('input', _qmzUpdateBulkPreview);
  document.getElementById('qmzBulkCreateBtn')?.addEventListener('click', _qmzHandleBulkCreate);

  // Bottom actions
  document.getElementById('qmzMoveUnsequencedBtn')?.addEventListener('click', _qmzHandleMoveToUnsequenced);
  document.getElementById('qmzMoveEnrouteBtn')?.addEventListener('click', _qmzHandleMoveToEnroute);
  document.getElementById('qmzQueueMetaBtn')?.addEventListener('click', _qmzHandleRetryTagging);

  // Stage 4 — manual Enroute creation, independent of PDF import.
  document.getElementById('qmzCreateEnrouteBtn')?.addEventListener('click', _qmzHandleCreateEnroute);

  // "QMZ Sorting Workflow Optimization" — Quick Assign popup wiring.
  document.getElementById('qmzQaInput')?.addEventListener('input', _qmzQaHandleInput);
  document.getElementById('qmzQaInput')?.addEventListener('keydown', _qmzQaHandleKeydown);
  // Clicking a candidate in the ambiguous-match list selects AND immediately submits it —
  // the operator doesn't need to click once to highlight, then press Enter separately.
  document.getElementById('qmzQaMatches')?.addEventListener('click', (e) => {
    const row = e.target.closest('.qmz-qa-match');
    if (!row) return;
    const idx = parseInt(row.dataset.qaIndex, 10);
    if (Number.isInteger(idx) && _qmzQaMatches[idx]) {
      _qmzQaActiveMatchIndex = idx;
      _qmzQaHandleSubmit();
    }
  });
  // Clicking the backdrop (not the popup itself) cancels, same as Escape — standard
  // click-outside-to-dismiss, never triggered by a click inside the popup bubbling up
  // (the popup's own click handler below stops that propagation).
  document.getElementById('qmzQuickAssignOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'qmzQuickAssignOverlay') _qmzCloseQuickAssign();
  });
  document.querySelector('#qmzQuickAssignOverlay .qmz-qa-popup')?.addEventListener('click', (e) => e.stopPropagation());

  // Escape closes the overlay — but not while QMZ's own preview is open on top
  // of it; the preview keyboard handler owns Escape in that case (closes the
  // preview first, matching import's Escape-closes-preview-first behavior).
  // The PDF review modal sits above both, so it claims Escape first — closing
  // it must restore normal QMZ workspace interaction, never bubble through to
  // close the whole workspace in the same keystroke (Phase 11).
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && _qprOpen) { e.preventDefault(); _qprCloseReview(); return; }
    if (e.key === 'Escape' && _qmzOpen && !_previewOpen) { e.preventDefault(); _closeQMZManager(); }
  });

  // ── QMZ PDF Program Review — Stage 3 listener wiring ──────────────────────────────────
  document.getElementById('qmzImportPdfBtn')?.addEventListener('click', _qprStartImport);
  document.getElementById('qprCloseBtn')?.addEventListener('click', _qprCloseReview);
  document.getElementById('qprCancelBtn')?.addEventListener('click', _qprCloseReview);
  document.getElementById('qprDoneBtn')?.addEventListener('click', _qprCloseReview);
  document.getElementById('qprSelectAllBtn')?.addEventListener('click', _qprSelectAll);
  document.getElementById('qprClearAllBtn')?.addEventListener('click', _qprClearAll);
  // Delegated listeners on the entry list container — rows are re-rendered on every state
  // change, so binding per-row listeners would leak; delegation also means the DOM doesn't
  // need to be re-queried after _qprRenderEntryTable() replaces its innerHTML.
  document.getElementById('qprEntryList')?.addEventListener('change', _qprHandleEntryListChange);
  document.getElementById('qprEntryList')?.addEventListener('click', _qprHandleEntryListClick);
  // A position:fixed popover anchored to a button inside this internally-scrolling list (see
  // _qprHandleEntryListClick's own comment) would otherwise float disconnected the moment the
  // list itself scrolls — closed here instead, the same way an outside click already does.
  document.getElementById('qprEntryList')?.addEventListener('scroll', _qprCloseChipPopovers, { passive: true });
  // Closes an open chip-events popover on an outside click or Escape — the same dismissal
  // convention this app's other popovers/dropdowns already use.
  document.addEventListener('click', (e) => {
    if (e.target.closest('.qpr-chip-summary')) return;
    document.querySelectorAll('#qprEntryList .qpr-chip-summary-btn[aria-expanded="true"]').forEach(btn => {
      btn.setAttribute('aria-expanded', 'false');
      document.getElementById(btn.getAttribute('aria-controls'))?.classList.add('hidden');
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('#qprEntryList .qpr-chip-summary-btn[aria-expanded="true"]').forEach(btn => {
      btn.setAttribute('aria-expanded', 'false');
      document.getElementById(btn.getAttribute('aria-controls'))?.classList.add('hidden');
    });
  });
  // "Preserve keyboard focus and the caret while typing" — a dedicated 'input' listener (not
  // routed through _qprHandleEntryListChange's 'change', which only fires on blur) so the
  // folder label updates live, every keystroke; see _qprHandleFolderLabelInput's own comment
  // for why this never triggers a full _qprRenderEntryTable() re-render.
  document.getElementById('qprEntryList')?.addEventListener('input', _qprHandleFolderLabelInput);
  // Delegated for the same leak-avoiding reason — the confirmation block is re-rendered on
  // every decision (and on every section switch).
  document.getElementById('qprAqConfirmations')?.addEventListener('click', _qprHandleAqConfirmationClick);

  // ── QMZ PDF Program Review — Stage 4 listener wiring (validated folder creation) ───────
  document.getElementById('qprEnrouteCheckbox')?.addEventListener('change', (e) => {
    _qprEnrouteChecked = !!e.target.checked;
    _qprUpdateCreateButtonState();
  });
  // #qprCreateBtn now opens the creation PREVIEW only — it never creates anything by itself.
  // The only path that ever calls qmz:createReviewedSequences is #qprConfirmCreateBtn, below.
  document.getElementById('qprCreateBtn')?.addEventListener('click', _qprShowPreview);
  document.getElementById('qprBackToReviewBtn')?.addEventListener('click', _qprBackToReview);
  document.getElementById('qprConfirmCreateBtn')?.addEventListener('click', _qprConfirmCreate);
  document.getElementById('qprMismatchAckCheckbox')?.addEventListener('change', _qprHandleMismatchAckChange);
})();

// ── Space-bar Media Preview ────────────────────────────────────────────────
// Phase 1: JPEG/PNG (full-res via files:getPreviewUrl), RAW (thumbnail via
// getThumb), MP4/MOV (native <video>). Arrow navigation, Esc/Space to close.
//
// Phase 2 extension point: when rawPreviewService.js is available, replace the
// getThumb call in _pvLoadContent (RAW branch) with:
//   window.api.getRawPreview(file.path)
//   → IPC → main/rawPreviewService.js → LibRaw embedded JPEG → cached file URL
// No renderer changes needed beyond swapping that one call.

// Non-text-entry <input> types (checkbox, radio, buttons, …) never accept character typing,
// so focusing one — e.g. clicking a file-selection checkbox, the primary way files are
// selected in both import and QMZ grids — must not count as "the operator is typing" here.
// Treating them as editable silently blocked every single-letter keyboard shortcut (QMZ's
// A/S included) immediately after selecting a file by its checkbox, since real browser
// clicks focus the checkbox element itself — a gap this file's own synthetic test harness
// (`.checked = true` + a dispatched 'change' event, never a real `.click()`/`.focus()`)
// never exercised, masking the bug from automated coverage.
const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'image']);
function _isEditableTarget(el) {
  if (!el) return false;
  const t = el.tagName;
  if (t === 'INPUT') return !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase());
  if (t === 'TEXTAREA' || t === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

// Ref.6 — centralised blocking-overlay check, future-safe
function _isAnyBlockingOverlayOpen() {
  if (document.getElementById('progressOverlay')?.classList.contains('visible')) return true;
  if (document.getElementById('settingsModal')?.classList.contains('visible')) return true;
  if (document.getElementById('onboardingOverlay')?.classList.contains('visible')) return true;
  if (document.getElementById('helpOverlay')?.classList.contains('visible')) return true;
  if (!document.getElementById('sourceCleanupOverlay')?.classList.contains('hidden')) return true;
  if (typeof EventMgmt !== 'undefined' && EventMgmt.isOpen?.()) return true;
  return false;
}

async function openPreview(filePath) {
  if (_previewOpen) return;
  if (!filePath) return;
  // QMZ opens preview from on top of the (still-visible) progress/summary overlay
  // by design — _isAnyBlockingOverlayOpen()'s progressOverlay check would otherwise
  // block every QMZ preview opened from the post-import entry point.
  if (!_qmzOpen && _isAnyBlockingOverlayOpen()) return;    // Ref.6

  const file = _qmzOpen
    ? _qmzGetActiveFiles().find(f => f.path === filePath)
    : currentFiles.find(f => f.path === filePath);
  if (!file) return;

  _previewPath  = filePath;
  _previewOrder = _qmzOpen ? _qmzGetRenderedPathOrder() : getRenderedPathOrder();
  _previewOpen  = true;
  _notifyCommandLayer();

  const overlay    = document.getElementById('previewOverlay');
  const pvContent  = document.getElementById('pvContent');
  const pvFilename = document.getElementById('pvFilename');
  const pvBadge    = document.getElementById('pvTypeBadge');

  pvFilename.textContent = file.name;
  pvBadge.textContent    = '';
  pvBadge.className      = 'pv-badge';
  pvContent.innerHTML    = '<div class="pv-loading">Loading…</div>';
  overlay.classList.remove('hidden');

  await _pvLoadContent(file, true);
  _pvUpdateNav();

  document.getElementById('pvCloseBtn').onclick = closePreview;
  document.getElementById('pvPrevBtn').onclick  = () => navigatePreview(-1);
  document.getElementById('pvNextBtn').onclick  = () => navigatePreview(1);
}

async function _pvLoadContent(file, autoplay = false) {
  const pvContent = document.getElementById('pvContent');
  const pvBadge   = document.getElementById('pvTypeBadge');
  if (!pvContent || !pvBadge) return;

  try {
    if (file.type === 'video') {
      const url = await window.api.getPreviewUrl(file.path);
      if (!_previewOpen || _previewPath !== file.path) return;
      if (!url) { pvContent.innerHTML = '<div class="pv-err">Preview unavailable</div>'; return; }
      const vid = document.createElement('video');
      vid.id        = 'pvVideo';
      vid.controls  = true;
      vid.preload   = 'metadata';
      vid.className = 'pv-video';
      vid.src = url;
      pvContent.innerHTML = '';
      pvContent.appendChild(vid);
      pvBadge.textContent = 'Video';
      pvBadge.className   = 'pv-badge pv-badge-video';

      if (autoplay) {
        vid.currentTime = 0;
        const playPromise = vid.play();
        if (playPromise) playPromise.catch(() => {});
      }

    } else if (file.type === 'raw') {
      pvBadge.textContent = 'RAW';
      pvBadge.className   = 'pv-badge pv-badge-raw';
      pvContent.innerHTML = '<div class="pv-loading"><span class="pv-loading-label">RAW PREVIEW</span>Extracting high-quality preview…</div>';

      const rawUrl = await window.api.getRawPreview(file.path);
      if (!_previewOpen || _previewPath !== file.path) return;

      let displayUrl = rawUrl;
      let caption    = 'extracted preview';
      if (!displayUrl) {
        displayUrl = await window.api.getThumb(file.path);
        if (!_previewOpen || _previewPath !== file.path) return;
        caption = window.api.platform === 'win32' ? 'thumbnail preview (RAW codec not available)' : 'thumbnail preview';
      }

      if (!_pvRawImg) {
        _pvRawImg = document.createElement('img');
        _pvRawImg.className = 'pv-image';
      }
      _pvRawImg.alt = file.name;
      _pvRawImg.src             = displayUrl || '';
      pvContent.innerHTML = '';
      pvContent.appendChild(_pvRawImg);
      const cap = document.createElement('div');
      cap.className   = 'pv-raw-caption';
      cap.textContent = caption;
      pvContent.appendChild(cap);

    } else {
      // photo (JPEG / PNG — full resolution)
      const url = await window.api.getPreviewUrl(file.path);
      if (!_previewOpen || _previewPath !== file.path) return;
      if (!url) { pvContent.innerHTML = '<div class="pv-err">Preview unavailable</div>'; return; }
      const img = document.createElement('img');
      img.className = 'pv-image';
      img.alt       = file.name;
      img.src       = url;
      pvContent.innerHTML = '';
      pvContent.appendChild(img);
    }
  } catch (err) {
    if (!_previewOpen || _previewPath !== file.path) return;
    pvContent.innerHTML = `<div class="pv-err">Error: ${escapeHtml(err.message)}</div>`;
  }
}

function _pvUpdateNav() {
  const idx     = _previewOrder.indexOf(_previewPath);
  const prevBtn = document.getElementById('pvPrevBtn');
  const nextBtn = document.getElementById('pvNextBtn');
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx < 0 || idx >= _previewOrder.length - 1;
}

function closePreview() {
  if (!_previewOpen) return;

  // Stop and clear video to fully release media resources (Ref.5)
  const vid = document.getElementById('pvVideo');
  if (vid) { vid.pause(); vid.currentTime = 0; vid.removeAttribute('src'); vid.load(); }

  _pvObjUrls.forEach(u => URL.revokeObjectURL(u));
  _pvObjUrls = [];

  _previewOpen  = false;
  _previewPath  = null;
  _previewOrder = [];

  const overlay = document.getElementById('previewOverlay');
  if (overlay) overlay.classList.add('hidden');
  _notifyCommandLayer();
}

async function navigatePreview(dir) {
  if (!_previewOpen || !_previewPath || !_previewOrder.length) return false;

  // Ref.2 — close gracefully if current path is no longer in the snapshot
  // (e.g. Source Cleanup removed the file, or folder changed mid-preview)
  if (!_previewOrder.includes(_previewPath)) { closePreview(); return false; }

  const idx = _previewOrder.indexOf(_previewPath);
  if (idx === -1) return false;
  const next = idx + dir;
  if (next < 0 || next >= _previewOrder.length) return false;
  const nextPath = _previewOrder[next];

  // Ref.7 — skip redundant load on rapid key presses
  if (nextPath === _previewPath) return false;

  const nextFile = _qmzOpen
    ? _qmzGetActiveFiles().find(f => f.path === nextPath)
    : currentFiles.find(f => f.path === nextPath);
  if (!nextFile) return false;

  // Stop current video before switching (Ref.5)
  const vid = document.getElementById('pvVideo');
  if (vid) { vid.pause(); vid.currentTime = 0; vid.removeAttribute('src'); vid.load(); }

  _previewPath = nextPath;
  _notifyCommandLayer(); // activeFile resolves to _previewPath while preview is open — see _resolveActiveFilePath

  const pvContent  = document.getElementById('pvContent');
  const pvFilename = document.getElementById('pvFilename');
  const pvBadge    = document.getElementById('pvTypeBadge');
  pvFilename.textContent = nextFile.name;
  pvBadge.textContent    = '';
  pvBadge.className      = 'pv-badge';
  pvContent.innerHTML    = '<div class="pv-loading">Loading…</div>';

  await _pvLoadContent(nextFile);
  _pvUpdateNav();
  return true;
}

// ════════════════════════════════════════════════════════════════
// ACTIVE-FILE RESOLUTION + COMMAND-LAYER PRIMITIVES (AI-FEAT MX Console Phase 1A)
// Small, reusable functions shared by the existing keyboard/mouse handlers
// below AND renderer/commandManager.js's command registry — neither
// duplicates the other's logic. Each mirrors an existing, already-shipped
// interaction exactly; see the call sites replaced by each one for the
// original inline behavior. Every one is context-aware (_qmzOpen) so a
// caller never needs to know which screen is active.
// ════════════════════════════════════════════════════════════════

/**
 * Resolves the file a navigation/preview/selection command should act on
 * right now. While the preview overlay is open, that is unambiguously
 * whichever file is currently being previewed (_previewPath) — arrow-key
 * navigation inside an open preview (navigatePreview) moves _previewPath
 * without touching lastClickedPath/_qmzLastClickedPath (by design: the grid
 * focus underneath is deliberately left where the operator opened preview
 * from), so falling through to the pre-preview fallback chain here would
 * make `activeFile` visibly stale for a caller watching state while
 * browsing inside preview (AI-FEAT MX Console Phase 1B). When preview is
 * closed, mirrors the existing Space-bar fallback chain (Ref.1): the
 * currently focused/clicked tile, else the first selected file, else the
 * first file in view — unchanged from Phase 1A, for both the QMZ and
 * normal screens.
 */
function _resolveActiveFilePath() {
  if (_previewOpen) return _previewPath || null;
  return _qmzOpen
    ? (_qmzLastClickedPath || [..._qmzSelectedFiles][0] || _qmzGetRenderedPathOrder()[0] || null)
    : (lastClickedPath || [...selectedFiles][0] || currentFiles[0]?.path || null);
}

/**
 * Opens/closes the preview overlay for the active file. Mirrors the
 * existing Space-bar behavior for both the QMZ and normal screens.
 * Returns false only when there was nothing to preview.
 */
function _togglePreviewForActiveFile() {
  if (_previewOpen) { closePreview(); return true; }
  const fp = _resolveActiveFilePath();
  if (!fp) return false;
  openPreview(fp); // async, fire-and-forget — matches the existing Space-bar handler
  return true;
}

/**
 * Toggles import-selection for the active file. Mirrors the existing
 * Cmd/Ctrl-click behavior on the normal screen (handleTileClick's ctrlKey
 * branch) and plain-click toggle behavior in QMZ (_qmzHandleTileClick,
 * which always toggles — QMZ has no separate "preview focus only" click).
 */
function _toggleSelectionForActiveFile() {
  const fp = _resolveActiveFilePath();
  if (!fp) return false;
  if (_qmzOpen) { _qmzHandleTileClick(fp, false); return true; }
  handleTileClick(fp, false, true);
  return true;
}

/**
 * Moves focus (or, when the preview overlay is open, the previewed file)
 * one step forward (dir > 0) or backward (dir < 0) through the current
 * rendered order. Mirrors the existing ArrowLeft/ArrowRight keyboard
 * behavior exactly, including the asymmetry where only the non-QMZ path
 * checks _isAnyBlockingOverlayOpen() (QMZ is itself the blocking overlay).
 * Returns false at a boundary or when there is nothing to navigate.
 */
async function _navigateActiveFile(dir) {
  const key = dir > 0 ? 'ArrowRight' : 'ArrowLeft';
  if (_previewOpen) return navigatePreview(dir);
  if (_qmzOpen) {
    const order = _qmzGetRenderedPathOrder();
    if (!order.length) return false;
    const next = _qmzArrowFocusTarget(key, order);
    if (!next) return false;
    _qmzSetPreviewFocus(next);
    _qmzTileMap.get(next)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }
  if (_isAnyBlockingOverlayOpen()) return false;
  const order = getRenderedPathOrder();
  if (!order.length) return false;
  const next = _arrowFocusTarget(key, order);
  if (!next) return false;
  _setPreviewFocus(next);
  tileMap.get(next)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return true;
}

// ════════════════════════════════════════════════════════════════
// COMPACT STATE DERIVATION (AI-FEAT MX Console Phase 1B)
// Every value here is read directly from already-authoritative renderer
// state — nothing is cached or independently maintained. See
// docs/commandLayer.md "Context detection" for why `context` has exactly
// three values (no fabricated "group"/"audit"/"archive" modes) and why
// `import` is included (importRunning is a real, cheap, authoritative flag
// — see where it's set around showProgress()).
// ════════════════════════════════════════════════════════════════

/** "qmz" | "import" | "browse" — the screen currently occupying the
 * renderer, in priority order (QMZ and import are both full-overlay
 * screens; browse is the default underneath either). There is no separate
 * "group" context: grouping is an activity available WITHIN browse
 * (context menu / Cmd+G chord), never its own screen — isMetadataGroupingMode()
 * is a capability flag about the active event's tag shape, not a mode the
 * operator navigates into/out of. See getGroupsCompact() for group state
 * exposed alongside the browse context instead. */
function _getCommandContext() {
  if (_qmzOpen) return 'qmz';
  if (importRunning) return 'import';
  return 'browse';
}

/** Compact, JSON-safe group list — never the raw Set<string> files, never
 * a DOM node. colorIndex is the group's position in GroupManager.getGroups()
 * (what GroupManager.getGroupColor(idx) itself takes) — cheap, already
 * computed by the existing panel-rendering code, safe to expose for a
 * future console page's own color coding. */
function _getGroupsCompact() {
  return GroupManager.getGroups().map((g, idx) => ({
    id: g.id,
    label: g.label,
    fileCount: g.files.size,
    subEventId: g.subEventId,
    colorIndex: idx,
  }));
}

/**
 * Compact sub-event/component list for the active event (AI-FEAT MX Console
 * Phase 4C — group.setSubEvent). Exactly EventCreator.getSubEventNames()'s
 * own real {id, name} shape — id is the real folder name, name is the real
 * display name AutoIngest itself already computed; nothing is rebuilt from
 * event types/city/location here (brief §8: "use AutoIngest-provided
 * display names"). [] for single-component events or no active event, same
 * as the underlying function — callers decide what an empty list means.
 */
function _getAvailableSubEventsCompact() {
  return EventCreator.getSubEventNames();
}

/** Compact QMZ sequence list — only when QMZ is open (empty otherwise).
 * `count` mirrors exactly what the QMZ sidebar itself already computes per
 * sequence chip (see _renderQMZRight) — summed across photographers, no new
 * aggregation invented for this. Never the per-file lists inside
 * sequence.photographers. */
function _getQmzSequencesCompact() {
  if (!_qmzOpen || !_qmzData?.sequences) return [];
  return _qmzData.sequences.map(s => ({
    code: s.code,
    count: Object.values(s.photographers || {}).reduce((sum, pg) => sum + (pg.count || 0), 0),
  }));
}

/**
 * Compact Tag Refinement state (AI-FEAT MX Console Phase 3D, `tags[]` added
 * in Phase 3E) — null when refinement isn't active, same "only where
 * meaningful" convention as groups/sequences above. Deliberately omits an
 * `available`/`canApply` boolean: whether `tagRefinement.open`/
 * `applyToSelected` would succeed right now is already exactly what
 * `availableCommands` encodes — a second copy of that same answer here
 * would be the redundant eligibility table `getAvailableCommands()`'s own
 * doc comment already warns against. `scopeLabel`/`componentLabel`/`status`
 * mirror exactly what the refinement banner and panel already show — no new
 * derivation.
 *
 * `tags[]` (Phase 3E): one entry per real, currently-offered tag (never a
 * fixed/padded size — the brief's own "do not assume a fixed maximum").
 * `id` is the composite canonical identity (`"<category>:<label>"` — see
 * `_setRefinementTagStateFromId`), since the real system has no separate
 * tag ID; `state` is draft-aware (`_refinementTagDisplayState`) — it
 * reflects a pending `tagRefinement.setTagState` press immediately, exactly
 * as the brief's desired workflow requires, before Apply commits anything
 * to the real TagRefinementManager. Bounded by (available tags × selected
 * files in scope) — never scans the archive; see "Performance" in
 * docs/commandLayer.md.
 */
function _getTagRefinementCompact() {
  const scope = _refinementScope();
  if (!scope) return null;
  const selPaths = [...selectedFiles].filter(p => scope.has(p));
  const { eventTypes: etLabels, additionalKeywords: akLabels } = RefinableTags.availableTags(scope.comp);
  const selState = TagRefinementManager.getSelectionState(scope.scopeId, selPaths, etLabels, akLabels, _makeDefaultsResolver(scope));
  const tagEntry = (category, label) => ({
    id: `${category}:${label}`,
    category,
    label,
    state: _refinementTagDisplayState(selState, category, label),
  });
  return {
    active: true,
    scopeLabel: scope.label,
    componentLabel: scope.componentLabel,
    selectedCount: selPaths.length,
    status: selState.status, // 'empty' | 'default' | 'refined' | 'none' | 'mixed'
    tags: [...etLabels.map((l) => tagEntry('eventTypes', l)), ...akLabels.map((l) => tagEntry('additionalKeywords', l))],
  };
}

/**
 * Compact active-event state (AI-FEAT MX Console Phase 3D) — null when no
 * event is active (quick-import mode, or nothing loaded yet), same
 * "only where meaningful" convention as the other compact accessors.
 * Deliberately just two scalars: `activeEventName` and `participatingCount`
 * (ImportSession.participatingCount() — already computed/used by
 * _eventBadgeCtx() elsewhere, not a new aggregation). No event id, no full
 * event list, no event.json fields — "Change Event" on MX is `event.openChooser`
 * only (opens the real chooser; the operator still picks from the real list
 * on screen), so nothing here needs to let a caller target a specific event
 * without going through that chooser.
 */
function _getEventStateCompact() {
  const ed = EventCreator.getActiveEventData();
  if (!ed) return null;
  return {
    activeEventName: ed.event?.displayName || ed.event?.name || null,
    participatingCount: ImportSession.participatingCount(),
  };
}

/**
 * Notifies renderer/commandManager.js's subscribers that command-visible
 * state may have changed. A thin pass-through to whatever the command layer
 * installed on the bridge (a no-op until commandManager.js loads and wires
 * itself in) — renderer.js never holds a listener list of its own; that
 * stays entirely inside commandManager.js, per docs/commandLayer.md's
 * ownership rule.
 *
 * Called from the small set of ALREADY-SHARED low-level sync/refresh
 * functions every selection/focus/preview/group/QMZ-mutating path — UI or
 * command-driven — already funnels through (syncAllTiles/syncOneTile,
 * _setPreviewFocus, openPreview/closePreview, syncAllGroupBadges,
 * _qmzSyncAllTiles/_qmzSyncOneTile, _qmzSetPreviewFocus, _qmzRefresh,
 * _closeQMZManager), plus the two import-start/import-end points
 * (importRunning has no shared sync function of its own). This is
 * deliberately NOT sprinkled across every individual UI event handler —
 * see docs/commandLayer.md "State-change subscription" for why hooking
 * these dozen already-shared chokepoints is enough for full coverage
 * without a wide renderer refactor.
 */
function _notifyCommandLayer() {
  window.__autoIngestRendererBridge?.notifyStateChange?.();
}

// ── Preview keyboard handler ───────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (_isEditableTarget(document.activeElement)) return;

  // QMZ is a full-screen overlay sitting on top of the import screen. These keys
  // must operate on QMZ's own file set/tileMap, never fall through to the hidden
  // import grid/selection underneath — hence a fully separate branch here rather
  // than reusing the import branches below with a few tweaked lookups.
  if (_qmzOpen) {
    if (e.key === ' ') {
      if (_previewOpen || _resolveActiveFilePath()) {
        e.preventDefault(); e.stopPropagation();
        _togglePreviewForActiveFile();
      }
      return;
    }
    if (!_previewOpen && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      e.stopPropagation();
      _navigateActiveFile(e.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (!_previewOpen &&
        (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const order = _qmzGetRenderedPathOrder();
      if (!order.length) return;
      e.preventDefault();
      e.stopPropagation();
      const nextPath = _qmzArrowFocusTarget(e.key, order);
      if (nextPath) {
        _qmzSetPreviewFocus(nextPath);
        _qmzTileMap.get(nextPath)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      return;
    }
    if (!_previewOpen) return;
    if (e.key === 'Escape')     { closePreview(); return; }
    if (e.key === 'ArrowLeft')  { e.preventDefault(); e.stopPropagation(); navigatePreview(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); navigatePreview(1);  return; }
    return;
  }

  if (e.key === ' ') {
    if (_previewOpen || _resolveActiveFilePath()) {
      e.preventDefault(); e.stopPropagation();
      _togglePreviewForActiveFile();
    }
    return;
  }

  // ── Grid focus navigation (preview closed) ───────────────────────
  if (!_previewOpen && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    e.stopPropagation();
    _navigateActiveFile(e.key === 'ArrowRight' ? 1 : -1);
    return;
  }
  if (!_previewOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    if (_isAnyBlockingOverlayOpen()) return;
    const order = getRenderedPathOrder();
    if (!order.length) return;
    e.preventDefault();
    e.stopPropagation();
    const nextPath = _arrowFocusTarget(e.key, order);
    if (nextPath) {
      _setPreviewFocus(nextPath);
      tileMap.get(nextPath)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    return;
  }

  if (!_previewOpen) return;

  if (e.key === 'Escape')     { closePreview(); return; }
  if (e.key === 'ArrowLeft')  { e.preventDefault(); e.stopPropagation(); navigatePreview(-1); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); navigatePreview(1);  return; }
});


document.getElementById('importBtn').addEventListener('click', async () => {
  // Tag Refinement prepares the import; it is never the import. Backstop for any path that
  // reaches here while single-component refinement has the grid selection repurposed.
  if (TagRefinementManager.isEventScopeActive()) {
    showMessage('Finish refining tags first \u2014 click Done Refining, then import.');
    return;
  }
  if (importRunning) return;

  // EQI-3 Sort Dump: in the event's own Dump the action MOVES the selection into the event's final
  // folders (renderer/dumpSortMode.js) — never a second import of photos that are already archived.
  if (window.DumpSortMode && DumpSortMode.isActive()) { await DumpSortMode.run(); return; }

  // EQI-3.1: photos inside a managed event's Dump were imported once already. Outside an open Sort Dump
  // (e.g. the folder chosen by hand as a Local Folder source) they are never offered an ordinary import.
  if (activeSource && activeSource.type === 'local-folder' && window.api.dumpSortSourceOwner) {
    const dumpOwner = await window.api.dumpSortSourceOwner(activeSource.path).catch(() => null);
    if (dumpOwner) {
      showMessage(`These photos are in the Dump of ${dumpOwner.eventName}, so they were imported already. Open Event Management → Sort Dump for that event to move them into its folders.`, 10000);
      return;
    }
  }

  // Multi-event session (files assigned to events beyond / other than the Current Event's own
  // groups): one plan, one runner (importSessionUI.js). Whenever the session is just a one-event,
  // groups-only workflow, the proven single-event path below runs UNCHANGED — a deliberate,
  // transitional regression-safety decision; the intended end state is one runner fed a one-event plan.
  if (importMode === 'event' && !ImportSession.isLegacyEligible()) { await runSessionImport(); return; }
  _importWasSession = false;

  const eventData = EventCreator.getActiveEventData();
  const mode = importMode;

  if (mode === 'event' && !eventData) {
    console.warn('[IMPORT] Event mode active but no event selected');
    showMessage('No event selected. Please select or create an event before importing.');
    return;
  }

  // ── Event Import path (G4 + G5) ──────────────────────────────────────────
  if (mode === 'event') {
    if (!eventData?.eventPath) {
      console.error('[IMPORT BLOCKED] Invalid eventData — no eventPath', eventData);
      return;
    }

    // Capture source root synchronously before any await — renderExtDrives polling can null
    // activeSource during user-facing modals (confirmation, warnings). Capturing here guarantees
    // the cleanup root reflects the source that was active when the user initiated the import.
    const _importCleanupRoot = activeSource?.path || null;
    if (window._DEBUG_SOURCE_CLEANUP) {
      console.log('[CSQ DEBUG] event-import capture:', { root: _importCleanupRoot, activeSource: activeSource ? { ...activeSource } : null });
    }

    // If _eventComps was cleared (e.g. by resetToList while the event context remained),
    // or reset to a blank placeholder (e.g. _tryCreateEvent calls setEventState([_makeComp()])
    // to clear the form immediately after saving, before the user can trigger import),
    // re-read from disk so import always operates on fresh, validated session-format components.
    //
    // Blank-placeholder detection: every component has empty eventTypes.
    // _makeComp() always produces eventTypes:[] regardless of whether a global city is set,
    // so city==null is NOT a reliable signal. The reliable signal is eventTypes being empty
    // across all components: EventCreator's save-gate (line: "c.eventTypes.length === 0 || !c.city")
    // blocks any disk-persisted event from having empty eventTypes, so this condition can only
    // be true for an unsaved in-memory placeholder. Reloading for a genuinely-incomplete event
    // (unresolved/legacy) is harmless — disk has the same data, validation still fires correctly.
    const _preImportComps = EventCreator.getEventComps();
    const _isBlankPlaceholder = _preImportComps.length > 0 &&
      _preImportComps.every(c => !c.eventTypes?.length);
    if (!_preImportComps.length || _isBlankPlaceholder) {
      const ok = await EventCreator.reloadForImport(eventData.eventPath);
      if (!ok) {
        console.error('[IMPORT] reloadForImport failed for', eventData.eventPath);
        showMessage('Event details could not be loaded — please select the event again.');
        return;
      }
    }

    const liveComps = EventCreator.getEventComps();

    if (!liveComps.length) {
      console.error('[IMPORT] No components available');
      showMessage('This event has no components defined — open it in EventCreator to set up import routing before importing.');
      return;
    }

    // Sync coll.events[idx].components so downstream code (folder naming, routing) uses
    // the same session-format components as liveComps.
    if (eventData?.event) {
      eventData.event.components = liveComps;
    }

    if (!eventData.collectionPath) {
      console.error('[IMPORT] Missing collectionPath — cannot route files. Aborting.');
      return;
    }

    // Determine import mode from live component count.
    // Single-component: bypass GroupManager entirely — files route directly to eventPath/photographer.
    // Multi-component: full GroupManager flow, unchanged.
    const isMulti = liveComps.length > 1;

    // Single-component: drop event-scope refinements made against tags the event no longer
    // has (event edited / reloaded from disk) before they can reach the metadata writer.
    if (!isMulti) _pruneStaleEventRefinements();

    let groups;
    if (isMulti) {
      // Multi-component: explicit groups required.
      if (!GroupManager.hasGroups()) {
        showMessage('Multi-component events require file grouping — use Cmd+G to assign files to sub-events.');
        return;
      }
      groups = GroupManager.getGroups();

      // G4-1: Blocking — groups with no sub-event in a multi-component event.
      if (GroupManager.hasMissingSubEvents()) {
        await showMissingSubEventModal();
        return;
      }

      // G4-2: Non-blocking — selected files not assigned to any group.
      const unassigned = GroupManager.getUnassignedFiles([...selectedFiles]);
      if (unassigned.length > 0) {
        const proceed = await showUnassignedWarningModal(unassigned.length);
        if (!proceed) return;
      }

      // G4-3: Non-blocking — multiple groups mapped to the same sub-event.
      const dupSubs = GroupManager.getDuplicateSubEvents();
      if (dupSubs.length > 0) {
        const proceed = await showDupSubEventModal(dupSubs);
        if (!proceed) return;
      }
    } else if (isMetadataGroupingMode() && GroupManager.hasGroups()) {
      // Single-component in metadata grouping mode — groups carry metadataTags for keyword assignment.
      // Folder routing is unchanged (all files go to eventPath/photographer).
      groups = [...GroupManager.getGroups()];

      // Non-blocking toast: groups with no tag assignment will use default (suppression) behavior.
      const untaggedGroups = groups.filter(g => g.metadataTags === null);
      if (untaggedGroups.length > 0) {
        showMessage(
          `${untaggedGroups.length} group${untaggedGroups.length !== 1 ? 's' : ''} without keyword assignment — those files will use default tagging.`,
          6000
        );
      }

      // Non-blocking: selected files not in any group still get imported with default tagging.
      const unassigned = GroupManager.getUnassignedFiles([...selectedFiles]);
      if (unassigned.length > 0) {
        const proceed = await showUnassignedWarningModal(unassigned.length);
        if (!proceed) return;
        // Explicit [] = no component keyword. null would re-enter the suppression branch
        // which is fragile; [] is the deterministic "no keyword" contract.
        groups = [...groups, { id: -1, files: new Set(unassigned), subEventId: null, metadataTags: [] }];
      }
    } else {
      // Single-component: GroupManager not touched.
      // Files route to eventPath/photographer with no sub-event folder.
      if (selectedFiles.size === 0) {
        showMessage('Select files to import.');
        return;
      }
      groups = [{ id: 0, files: new Set([...selectedFiles]), subEventId: null }];
    }

    // G4-4: Blocking — component missing event type or city (can't build folder structure).
    const incompleteComp = liveComps.find(c => !c.eventTypes?.length || !c.city?.label);
    if (incompleteComp) {
      showMessage('Complete all event details (event type + city) before importing.');
      return;
    }

    // G5: Confirmation screen — photographer + mapping summary.
    const photographer = await showEventImportConfirmModal(groups, eventData);

    const { fileJobs } = ImportRouter.buildFileJobs({ groups, eventData, photographer });
    if (fileJobs.length === 0) { showMessage('No files to import.'); return; }

    // Use path from getActiveEventData() — already validated above.
    const _eventJsonPath = eventData.eventPath;

    // ── Local First routing override ──────────────────────────────────────────
    let _txFileJobs  = fileJobs;
    let _txEventPath = _eventJsonPath;

    if (_eiSelectedImportMode === 'local-first') {
      let archSt = {};
      try { archSt = await window.api.getArchiveOperationsStatus(); } catch { /* non-critical */ }
      const stagingRoot = archSt.localStagingRoot;
      if (!stagingRoot) {
        showMessage('Local staging root is not configured. Cannot use Local First mode.');
        return;
      }

      const normCollPath    = (eventData.collectionPath || '').replace(/\\/g, '/').replace(/\/$/, '');
      const normStagingRoot = stagingRoot.replace(/\\/g, '/').replace(/\/$/, '');
      const collectionName  = normCollPath.split('/').filter(Boolean).pop() || '';
      const eventFolderName = eventData.event?.name || '';

      const mirrorResult = await window.api.ensureLocalMirror({
        collectionName,
        eventName:     eventFolderName,
        eventPath:     eventData.eventPath,
        eventJsonPath: eventData.eventPath.replace(/\\/g, '/').replace(/\/$/, '') + '/event.json',
      });

      if (!mirrorResult?.ok) {
        showMessage(`Local staging setup failed: ${mirrorResult?.reason || 'unknown error'}`);
        return;
      }

      _txEventPath = mirrorResult.localEventPath;
      _txFileJobs  = fileJobs.map(job => {
        const normDest = job.dest.replace(/\\/g, '/');
        return normDest.startsWith(normCollPath + '/')
          ? { ...job, dest: normStagingRoot + '/' + collectionName + normDest.slice(normCollPath.length) }
          : job;
      });
    }
    // ── End Local First routing override ──────────────────────────────────────

    // Advisory pre-check: warn if a background sync holds any photographer lock
    // that would conflict with a direct-nas import. This runs before the progress
    // screen so the user can cancel or switch mode without starting the copy.
    if (_eiSelectedImportMode === 'direct-nas') {
      let _archSt = {};
      try { _archSt = await window.api.getArchiveOperationsStatus(); } catch { /* non-critical */ }
      if (_archSt.status === 'nas-disconnected' || _archSt.status === 'invalid-nas') {
        showMessage('Archive offline — switch to Local First mode to import while disconnected.', 6000);
        return;
      }
      if (_archSt.nasRoot) {
        let _lockCheckPending = true;
        while (_lockCheckPending) {
          const lockCheck = await window.api.checkDirectArchiveLocks({ fileJobs });
          if (!lockCheck.blocked?.length) { _lockCheckPending = false; break; }
          const choice = await _showDirectArchiveBusyDialog(lockCheck.blocked, lockCheck.currentDeviceName ?? null);
          if (choice === 'cancel') return;
          if (choice === 'switch') {
            _applyImportModeUI('local-first', null);
            showMessage('Switched to Local First mode. Please try importing again.');
            return;
          }
          // choice === 'refresh': re-check.
          // choice === 'clear': lock was already cleared inside the dialog before resolving.
        }
      }
    }

    importRunning = true;
    _notifyCommandLayer();
    updateSelectionBar();
    // Reset cleanup eligibility for the new import session — per-import state,
    // owned here (import start) not in _closeProgressModal.
    _csqEligibleFiles = null;
    _csqSourceRoot    = null;
    document.getElementById('scqOpenBtn')?.remove();
    showProgress();

    // Mark event as in-progress so an interrupted import is detectable on restart.
    if (_txEventPath) {
      await window.api.updateEventJson(_txEventPath, { status: 'in-progress' });
    }

    const auditContext = {
      collName: eventData.coll?.name,
      photographer,
      subEventNames: EventCreator.getSubEventNames(),
      liveComps,
      groups: groups.map(group => ({
        id: group.id,
        subEventId: group.subEventId,
        metadataTags: group.metadataTags ?? null,
        files: [...group.files],
        // Per-file Tag Refinement overrides for this group, keyed by absolute source
        // path (same identity as `files` above) — null when the group carries none.
        // Structured-clone-safe: a plain object, not a Map.
        //   multi-component  → this group's own scope, looked up by its STABLE uid (never
        //     the mutable, renumbered `id` — see groupManager.js) so a group that survived
        //     removal of an earlier-numbered sibling still finds its own refinements here.
        //   single-component → the event scope, restricted to the files this payload group
        //     actually imports. The payload group (id 0 / metadata groups) is import-time
        //     only — the refinement itself never created or depended on any group.
        // NOTE: uses the FACADE (bound to Current Event) — correct here since this is the
        // legacy single-event `#importBtn` handler, always operating on the current
        // workspace. The multi-event buildPlan() path must NOT use the facade — see there.
        fileTagRefinements: isMulti
          ? TagRefinementManager.serializeGroupForImport(group.uid)
          : TagRefinementManager.serializeGroupForImport(TagRefinementManager.EVENT_SCOPE, [...group.files]),
      })),
      source: _buildImportSourceMeta(),
      importedBy: _activeUser ? { id: _activeUser.id, name: _activeUser.name } : null,
      importMode: _eiSelectedImportMode,
    };

    if (window._DEBUG_SOURCE_CLEANUP) {
      console.log('[CSQ DEBUG] event-import pre-commit:', { root: _importCleanupRoot, activeSourceNow: activeSource ? { ...activeSource } : null });
    }
    try {
      const summary = await window.api.commitImportTransaction(_txFileJobs, _txEventPath, auditContext);
      if (!activeSource && !_importCleanupRoot) return;

      showProgressSummary(summary, _importCleanupRoot, _txEventPath);
      if (_eiSelectedImportMode === 'local-first') {
        const _lfCollName   = (eventData.collectionPath || '').replace(/\\/g, '/').replace(/\/$/, '').split('/').filter(Boolean).pop() || '';
        const _lfImportedAt = Date.now();
        const _lfImportId   = summary.metadataBatchId || _lfImportedAt.toString(36);
        const _lfFileCount  = summary.copied || 0;

        // Build relative file paths (relative to localEventPath) for per-job targeting.
        // Uses string manipulation — path module not available in renderer context.
        const _lfEventPrefix = _txEventPath.replace(/\\/g, '/').replace(/\/$/, '') + '/';
        const _lfRelFiles = (summary.copiedFiles || []).map(cf => {
          const norm = (cf.dest || '').replace(/\\/g, '/');
          return norm.startsWith(_lfEventPrefix) ? norm.slice(_lfEventPrefix.length) : null;
        }).filter(Boolean);

        if (summary.metadataBatchId) {
          // Metadata running — write manifest job after batch_complete / batch_error
          _lfRegisterManifest({
            batchId:        summary.metadataBatchId,
            importId:       _lfImportId,
            photographer:   photographer || '',
            fileCount:      _lfFileCount,
            files:          _lfRelFiles.length > 0 ? _lfRelFiles : null,
            localEventPath: _txEventPath,
            eventName:      eventData.event?.name || '',
            collectionName: _lfCollName,
            importedAt:     _lfImportedAt,
          });
        } else {
          // Auto-metadata disabled — write manifest job immediately
          window.api.appendSyncJob(_txEventPath, {
            importId:       _lfImportId,
            batchId:        null,
            eventName:      eventData.event?.name || '',
            collectionName: _lfCollName,
            photographer:   photographer || '',
            fileCount:      _lfFileCount,
            files:          _lfRelFiles.length > 0 ? _lfRelFiles : null,
            importedAt:     _lfImportedAt,
            metadataStatus: 'skipped-disabled',
            readyForSync:   false,
            needsAttention: true,
            reason:         'auto-metadata-disabled',
          }).then(() => {
            _archiveNotice('Local import complete.', () => _sqOpen(), 7000);
          }).catch(e => console.error('[LF] Failed to append sync job (no-meta):', e));
        }
      }
      EventCreator.invalidateScannedEvents();
      await refreshDestCache();
      try { globalImportIndex = await window.api.getImportIndex() || {}; } catch { /* non-critical */ }
      _renderHeroLastImportArea();
    } catch (err) {
      console.error('[IMPORT] Fatal finalization error:', err);
      // Strip the Electron IPC wrapper ("Error invoking remote method 'X': Error: Y") to expose the actual cause.
      const rawMsg = err.message || String(err);
      const actualCause = rawMsg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || rawMsg;
      document.getElementById('progressFilename').textContent = `Import failed: ${actualCause}`;
      document.getElementById('progressDoneBtn').classList.add('visible');
      // Reset to 'created' so the event is not stuck in-progress after failure.
      if (_txEventPath) {
        await window.api.updateEventJson(_txEventPath, { status: 'created' });
      }
    } finally {
      importRunning = false;
      _notifyCommandLayer();
    }
    return;
  }

  // ── Quick Import path ────────────────────────────────────────────────────
  if (!selectedFiles.size || !destPath) return;
  // Capture source root synchronously before any await — same race as event import path.
  const _importCleanupRoot = activeSource?.path || null;
  if (window._DEBUG_SOURCE_CLEANUP) {
    console.log('[CSQ DEBUG] quick-import capture:', { root: _importCleanupRoot, activeSource: activeSource ? { ...activeSource } : null });
  }
  let filePaths = [...selectedFiles];

  const { duplicates, clean } = detectDuplicates(filePaths);
  if (duplicates.length > 0) {
    const decision = await showDupWarning(duplicates, filePaths.length);
    if (decision === 'cancel') return;
    if (decision === 'skip')   filePaths = clean;
  }
  if (!filePaths.length) return;

  const photographer = await showQuickImportConfirmModal(filePaths.length, destPath);
  if (!photographer) return;

  const uniqueFiles = Array.from(new Set(filePaths));
  const finalDest = destPath + '/' + photographer;

  await window.api.ensureDir(finalDest);

  importRunning = true;
  _notifyCommandLayer();
  setStatusBarMessage('selection', null);
  setStatusBarMessage('import', 'Importing…', 3);
  updateSelectionBar();
  // Reset cleanup eligibility for the new import session — owned at import start.
  _csqEligibleFiles = null;
  _csqSourceRoot    = null;
  document.getElementById('scqOpenBtn')?.remove();
  showProgress();

  if (window._DEBUG_SOURCE_CLEANUP) {
    console.log('[CSQ DEBUG] quick-import pre-import:', { root: _importCleanupRoot, activeSourceNow: activeSource ? { ...activeSource } : null });
  }
  try {
    const summary = await window.api.importFiles(uniqueFiles, finalDest, {
      importedBy: _activeUser ? { id: _activeUser.id, name: _activeUser.name } : null,
    });
    if (!activeSource && !_importCleanupRoot) return; // workspace cleared (disconnect or eject) mid-import
    showProgressSummary(summary, _importCleanupRoot);
    await refreshDestCache();
    try { globalImportIndex = await window.api.getImportIndex() || {}; } catch { /* non-critical */ }
  } catch (err) {
    document.getElementById('progressFilename').textContent = `Error: ${err.message}`;
    document.getElementById('progressDoneBtn').classList.add('visible');
  } finally {
    importRunning = false;
    _notifyCommandLayer();
    setStatusBarMessage('import', null);
  }
});

// ════════════════════════════════════════════════════════════════
// G4: PRE-IMPORT VALIDATION MODALS
// ════════════════════════════════════════════════════════════════

function showMissingSubEventModal() {
  return new Promise(resolve => {
    const overlay = document.getElementById('missingSubEventOverlay');
    overlay.classList.add('visible');
    const btn = document.getElementById('missingSubEventOkBtn');
    function onOk() {
      overlay.classList.remove('visible');
      btn.removeEventListener('click', onOk);
      resolve();
    }
    btn.addEventListener('click', onOk, { once: true });
  });
}

function showUnassignedWarningModal(count) {
  return new Promise(resolve => {
    const overlay = document.getElementById('unassignedOverlay');
    document.getElementById('unassignedCount').textContent = count;
    overlay.classList.add('visible');

    function close(result) {
      overlay.classList.remove('visible');
      document.getElementById('unassignedContinueBtn').removeEventListener('click', onContinue);
      document.getElementById('unassignedCancelBtn').removeEventListener('click', onCancel);
      resolve(result);
    }
    const onContinue = () => close(true);
    const onCancel   = () => close(false);
    document.getElementById('unassignedContinueBtn').addEventListener('click', onContinue, { once: true });
    document.getElementById('unassignedCancelBtn').addEventListener('click', onCancel,   { once: true });
  });
}

function showClearRefinementsOnRemapModal(count) {
  return new Promise(resolve => {
    const overlay = document.getElementById('clearRefinementsOverlay');
    document.getElementById('clearRefinementsCount').textContent = count;
    overlay.classList.add('visible');

    function close(result) {
      overlay.classList.remove('visible');
      document.getElementById('clearRefinementsConfirmBtn').removeEventListener('click', onConfirm);
      document.getElementById('clearRefinementsCancelBtn').removeEventListener('click', onCancel);
      resolve(result);
    }
    const onConfirm = () => close(true);
    const onCancel  = () => close(false);
    document.getElementById('clearRefinementsConfirmBtn').addEventListener('click', onConfirm, { once: true });
    document.getElementById('clearRefinementsCancelBtn').addEventListener('click', onCancel,  { once: true });
  });
}

function showDupSubEventModal(dupSubEvents) {
  return new Promise(resolve => {
    const overlay = document.getElementById('dupSubEventOverlay');
    const list    = document.getElementById('dupSubEventList');
    list.innerHTML = dupSubEvents.map(id =>
      `<div class="dup-file-row">${SVG.skip} ${_esc(id)}</div>`
    ).join('');
    overlay.classList.add('visible');

    function close(result) {
      overlay.classList.remove('visible');
      document.getElementById('dupSubEventContinueBtn').removeEventListener('click', onContinue);
      document.getElementById('dupSubEventCancelBtn').removeEventListener('click', onCancel);
      resolve(result);
    }
    const onContinue = () => close(true);
    const onCancel   = () => close(false);
    document.getElementById('dupSubEventContinueBtn').addEventListener('click', onContinue, { once: true });
    document.getElementById('dupSubEventCancelBtn').addEventListener('click', onCancel,   { once: true });
  });
}

// ════════════════════════════════════════════════════════════════
// G5: EVENT IMPORT CONFIRMATION MODAL
// ════════════════════════════════════════════════════════════════

let _eiPhotographerDD    = null;
let _eiSelectedImportMode = 'direct-nas';

/**
 * Opens the event import confirmation modal.
 * @returns {Promise<string|null>} Photographer name, or null if cancelled.
 */
function _renderDestinationTree(groups, eventData, photographerName) {
  const VIDEO_EXTS = new Set(['.mp4', '.mov']);
  const extOf  = p => { const i = p.lastIndexOf('.'); return i >= 0 ? p.slice(i).toLowerCase() : ''; };
  const baseOf = p => p.replace(/\\/g, '/').split('/').pop();
  const lastSeg = p => (p || '').replace(/\\/g, '/').replace(/\/$/, '').split('/').filter(Boolean).pop() || '?';

  const collParts       = (eventData.collectionPath || '').replace(/\\/g, '/').replace(/\/$/, '').split('/').filter(Boolean);
  const archiveName     = collParts.length >= 2 ? collParts[collParts.length - 2] : '?';
  const collName        = collParts[collParts.length - 1] || '?';
  const eventFolderName = lastSeg(eventData.eventPath);
  const isMulti         = Array.isArray(eventData.event.components) && eventData.event.components.length > 1;

  function node(text, level, cls, count) {
    const cnt = count != null
      ? ` <span class="cm-node-count">${count} file${count !== 1 ? 's' : ''}</span>`
      : '';
    return `<div class="cm-node ${cls} cm-level-${level}">${_esc(text)}${cnt}</div>`;
  }
  function phNode(text, level) {
    return `<div class="cm-node placeholder cm-level-${level}">${_esc(text)}</div>`;
  }
  function photographerNodes(files, photName, level) {
    const photos = files.filter(f => !VIDEO_EXTS.has(extOf(baseOf(f))));
    const videos = files.filter(f =>  VIDEO_EXTS.has(extOf(baseOf(f))));
    const rows = [];
    if (photName) {
      rows.push(node(photName + '/', level, 'photographer', photos.length));
      if (videos.length) rows.push(node('VIDEO/', level, 'video-dir', videos.length));
    } else {
      rows.push(phNode('Photographer (not selected)', level));
      if (videos.length) rows.push(node('VIDEO/', level, 'video-dir', videos.length));
    }
    return rows;
  }

  const rows = [
    `<div class="cm-node root">${_esc(archiveName + '/')}</div>`,
    node(collName + '/', 1, 'branch', null),
    node(eventFolderName + '/', 2, 'branch', null),
  ];

  if (isMulti) {
    for (const g of groups) {
      const subId = (g.subEventId || '').trim();
      const files = [...(g.files || [])];
      rows.push(
        subId
          ? node(subId + '/', 3, 'branch', null)
          : node('(Unassigned)/', 3, 'branch placeholder', null)
      );
      rows.push(...photographerNodes(files, photographerName, 4));
    }
  } else {
    const allFiles = groups.flatMap(g => [...(g.files || [])]);
    rows.push(...photographerNodes(allFiles, photographerName, 3));
  }

  return rows.join('');
}

/**
 * Show a modal when a direct-nas import conflicts with an active background sync lock.
 * Returns 'switch', 'refresh', 'cancel', or 'clear' (same-device stale lock only).
 *
 * When currentDeviceName is supplied and ALL blocked entries belong to this device,
 * shows the "Previous Import Lock Found" variant with a Clear & Continue action.
 * Otherwise shows the standard "Archive Busy" dialog unchanged.
 *
 * @param {Array<{collection:string, eventFolderName:string, photographerFolderName:string, lockedBy:string, lockPath?:string}>} blocked
 * @param {string|null} currentDeviceName  os.hostname() from main process, or null.
 * @returns {Promise<'switch'|'refresh'|'cancel'|'clear'>}
 */
function _showDirectArchiveBusyDialog(blocked, currentDeviceName) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'ec-modal-overlay';

    const names = blocked.map(b => escapeHtml(b.photographerFolderName)).join(', ');
    const plur  = blocked.length === 1 ? 'is' : 'are';

    // Same-device stale lock: every blocked entry was locked by this machine.
    const isSameDev = !!currentDeviceName &&
      blocked.length > 0 &&
      blocked.every(b => b.lockedBy === currentDeviceName);

    if (isSameDev) {
      const machine = escapeHtml(currentDeviceName);
      overlay.innerHTML = `
        <div class="ec-modal-box" style="max-width:460px">
          <div class="ec-modal-title">Previous Import Lock Found</div>
          <div class="ec-modal-body">
            <strong>${names}</strong> ${plur} locked by this same machine
            (<strong>${machine}</strong>), but no active import appears to be running.
            The previous import may have failed or closed unexpectedly.<br><br>
            You can clear the stale lock and continue importing, switch to
            Local&nbsp;First mode, re-check, or cancel.
          </div>
          <div class="dab-stale-actions">
            <button class="dab-clear-btn">Clear &amp; Continue</button>
            <div class="dab-secondary-row">
              <button class="ec-outline-btn dab-cancel-btn">Cancel</button>
              <button class="ec-outline-btn dab-refresh-btn">Re-check</button>
              <button class="ec-continue-btn dab-switch-btn">Use Local First</button>
            </div>
          </div>
        </div>`;

      const done = (choice) => { document.body.removeChild(overlay); resolve(choice); };
      const clearBtn   = overlay.querySelector('.dab-clear-btn');
      const cancelBtn  = overlay.querySelector('.dab-cancel-btn');
      const refreshBtn = overlay.querySelector('.dab-refresh-btn');
      const switchBtn  = overlay.querySelector('.dab-switch-btn');
      const bodyEl     = overlay.querySelector('.ec-modal-body');

      clearBtn.addEventListener('click', async () => {
        [clearBtn, cancelBtn, refreshBtn, switchBtn].forEach(b => { b.disabled = true; });
        clearBtn.textContent = 'Clearing…';
        const failures = [];
        for (const b of blocked) {
          if (!b.lockPath) continue;
          try {
            // force:true is safe here — renderer is pre-import (importRunning===false);
            // main.js additionally guards on _syncingJobIds.size===0.
            const res = await window.api.clearSelfStaleLock({ lockPath: b.lockPath, force: true });
            if (!res.ok) failures.push(res);
          } catch (_e) {
            failures.push({ reason: 'unexpected-error' });
          }
        }
        if (failures.length === 0) { done('clear'); return; }
        const r   = failures[0].reason;
        const msg = r === 'may-still-active'
          ? 'Could not clear the lock: the heartbeat is too recent — a sync job may still be running on this machine. Re-check or Use Local First.'
          : `Could not clear the lock: ${escapeHtml(r)}. Re-check or Use Local First.`;
        const existing = bodyEl.querySelector('.dab-clear-error');
        if (existing) existing.remove();
        const errEl = document.createElement('p');
        errEl.className = 'dab-clear-error';
        errEl.innerHTML = msg;
        bodyEl.appendChild(errEl);
        [cancelBtn, refreshBtn, switchBtn].forEach(b => { b.disabled = false; });
        clearBtn.textContent = 'Clear & Continue';
        clearBtn.disabled = true;
      });
      cancelBtn.addEventListener('click',  () => done('cancel'));
      refreshBtn.addEventListener('click', () => done('refresh'));
      switchBtn.addEventListener('click',  () => done('switch'));
    } else {
      // Standard other-machine busy dialog — unchanged.
      const lockedBy = escapeHtml(blocked[0]?.lockedBy || 'another device');
      overlay.innerHTML = `
        <div class="ec-modal-box" style="max-width:440px">
          <div class="ec-modal-title">Archive Busy</div>
          <div class="ec-modal-body">
            <strong>${names}</strong> ${plur} currently being
            synced to the archive by <strong>${lockedBy}</strong>.<br><br>
            Importing now may cause file conflicts. You can wait and re-check, switch to
            Local&nbsp;First mode, or cancel.
          </div>
          <div class="ec-modal-actions">
            <button class="ec-outline-btn dab-cancel-btn">Cancel</button>
            <button class="ec-outline-btn dab-refresh-btn">Re-check</button>
            <button class="ec-continue-btn dab-switch-btn">Use Local First</button>
          </div>
        </div>`;

      const done = (choice) => { document.body.removeChild(overlay); resolve(choice); };
      overlay.querySelector('.dab-cancel-btn').addEventListener('click',  () => done('cancel'));
      overlay.querySelector('.dab-refresh-btn').addEventListener('click', () => done('refresh'));
      overlay.querySelector('.dab-switch-btn').addEventListener('click',  () => done('switch'));
    }

    document.body.appendChild(overlay);
  });
}

async function showEventImportConfirmModal(groups, eventData) {
  // Fetch archive status before opening so import method UI has current config.
  let archiveStatus = {};
  try { archiveStatus = await window.api.getArchiveOperationsStatus(); } catch { /* non-critical */ }

  return new Promise(resolve => {
    const overlay   = document.getElementById('eventImportOverlay');
    const importBtn = document.getElementById('eiImportBtn');

    // Event name
    document.getElementById('eiEventName').textContent = eventData.event.displayName || eventData.event.name;

    // Destination structure tree (defined first so _updateTree is in scope for onSelect)
    const treeEl = document.getElementById('cmDestinationTree');
    function _updateTree(photographerName) {
      treeEl.innerHTML = _renderDestinationTree(groups, eventData, photographerName);
    }

    // Photographer dropdown
    const container = document.getElementById('eiPhotographerContainer');
    container.innerHTML = '';
    if (_eiPhotographerDD) { _eiPhotographerDD.destroy(); _eiPhotographerDD = null; }

    importBtn.disabled = true;
    _eiPhotographerDD = new TreeAutocomplete({
      container,
      type:        'photographers',
      placeholder: 'Search photographer…',
      onSelect:    (v) => {
        // v is {id, label} on selection or null on clear — guard before destructuring
        const label = v?.label ?? null;
        importBtn.disabled = !label?.trim();
        _updateTree(label?.trim() || null);
        _applyImportModeUI(_eiSelectedImportMode, label?.trim() || null);
      },
    });

    // Group → sub-event mapping table (multi-component events only)
    const isMulti         = Array.isArray(eventData.event.components) && eventData.event.components.length > 1;
    const mappingSection  = document.getElementById('eiMappingSection');
    const mappingTable    = document.getElementById('eiMappingTable');
    if (isMulti) {
      mappingSection.style.display = '';
      mappingTable.innerHTML = groups.map((g, idx) => {
        const color = GroupManager.getGroupColor(idx);
        const count = g.files.size;
        // NOTE: this modal is the legacy single-event `#importBtn` confirmation — the
        // facade is always correctly bound to the (one) event being confirmed here.
        const refCount = TagRefinementManager.groupRefinementCount(g.uid);
        let refineHtml = '';
        if (refCount > 0) {
          const s = TagRefinementManager.getSummary(g.uid, [...g.files]);
          refineHtml = `<span class="ei-map-refine">${s.default} default · ${s.refined} refined · ${s.noTags} no tags</span>`;
        }
        return `<div class="ei-map-row">
          <span class="ei-map-group" style="--group-color:${color}">${_esc(g.label)}</span>
          <span class="ei-map-arrow">→</span>
          <span class="ei-map-sub">${_esc(g.subEventId || '—')}</span>
          <span class="ei-map-count">${count} file${count !== 1 ? 's' : ''}</span>
          ${refineHtml}
        </div>`;
      }).join('');
    } else {
      mappingSection.style.display = 'none';
    }

    // Single-component: no group table exists, so surface any per-photo Tag Refinement
    // here (same compact wording as the group rows) — the operator should see, right at
    // the import decision, that overrides are about to be applied.
    const refineSummaryEl = document.getElementById('eiRefineSummary');
    if (refineSummaryEl) {
      let refineText = '';
      const EV = TagRefinementManager.EVENT_SCOPE;
      if (!isMulti && TagRefinementManager.groupRefinementCount(EV) > 0) {
        const sm = TagRefinementManager.getSummary(EV, groups.flatMap(g => [...g.files]));
        if (sm.refined + sm.noTags > 0) refineText = `Tag refinements: ${sm.default} default \u00b7 ${sm.refined} refined \u00b7 ${sm.noTags} no tags`;
      }
      refineSummaryEl.textContent = refineText;
      refineSummaryEl.style.display = refineText ? '' : 'none';
    }

    // Initial destination tree (no photographer selected yet)
    _updateTree(null);

    // ── Import Method UI ─────────────────────────────────────────────────────
    const nasStatus     = archiveStatus.status || '';
    const nasRoot       = archiveStatus.effectiveNasRoot || archiveStatus.nasRoot || null;
    const stagingRoot   = archiveStatus.localStagingRoot || null;
    const nasUsable     = !!nasRoot && ['ready', 'local-staging-missing'].includes(nasStatus);
    const stagingUsable = !!stagingRoot;

    const lastSeg         = p => (p || '').replace(/\\/g, '/').replace(/\/$/, '').split('/').filter(Boolean).pop() || '';
    const nasArchiveName  = nasRoot    ? lastSeg(nasRoot)    : '';
    const stagingRootName = stagingRoot ? lastSeg(stagingRoot) : '';
    const collName        = lastSeg(eventData.collectionPath);
    const eventFolderName = lastSeg(eventData.eventPath);

    const localFirstRadio = document.getElementById('eiModeLocalFirst');
    const directNasRadio  = document.getElementById('eiModeDirectNas');
    const modeStatusEl    = document.getElementById('eiModeStatus');
    const modeDestEl      = document.getElementById('eiModeDestPreview');
    const optLocalFirst   = document.getElementById('eiOptLocalFirst');
    const optDirectNas    = document.getElementById('eiOptDirectNas');

    function _modeStatus(mode) {
      if (mode === 'direct-nas') {
        if (!nasRoot || nasStatus === 'nas-not-set') return { text: 'Archive not configured', cls: 'warn' };
        if (nasStatus === 'nas-disconnected')         return { text: 'Archive not connected', cls: 'err'  };
        if (nasStatus === 'invalid-nas')              return { text: 'Invalid archive root',  cls: 'err'  };
        return { text: '', cls: '' };
      }
      if (mode === 'local-first') {
        if (!stagingRoot) return { text: 'Set local staging first', cls: 'warn' };
        return { text: '', cls: '' };
      }
      return { text: '', cls: '' };
    }

    function _destPreviewHTML(mode, photographerName) {
      const ph     = !photographerName;
      const phName = photographerName || '(photographer)';
      const phCls  = ph ? ' placeholder' : '';

      if (mode === 'direct-nas') {
        if (!nasUsable) return '';
        const p = [nasArchiveName, collName, eventFolderName, phName].filter(Boolean).join('/');
        return `<div class="im-dest-row"><span class="im-dest-lbl">Archive</span><span class="im-dest-path${phCls}" title="${_esc(p + '/')}">${_esc(_midTruncPath(p + '/'))}</span></div>`;
      }

      if (mode === 'local-first') {
        const rows = [];
        if (stagingUsable) {
          const p = [stagingRootName, collName, eventFolderName, phName].filter(Boolean).join('/');
          rows.push(`<div class="im-dest-row"><span class="im-dest-lbl">Local</span><span class="im-dest-path${phCls}" title="${_esc(p + '/')}">${_esc(_midTruncPath(p + '/'))}</span></div>`);
        }
        if (nasUsable) {
          const p = [nasArchiveName, collName, eventFolderName, phName].filter(Boolean).join('/');
          rows.push(`<div class="im-dest-row"><span class="im-dest-lbl">Archive</span><span class="im-dest-path${phCls}" title="${_esc(p + '/')}">${_esc(_midTruncPath(p + '/'))}</span></div>`);
        }
        return rows.join('');
      }

      return '';
    }

    function _applyImportModeUI(mode, photographerName) {
      if (localFirstRadio) localFirstRadio.checked = (mode === 'local-first');
      if (directNasRadio)  directNasRadio.checked  = (mode === 'direct-nas');
      if (optLocalFirst)   optLocalFirst.classList.toggle('im-selected', mode === 'local-first');
      if (optDirectNas)    optDirectNas.classList.toggle('im-selected',  mode === 'direct-nas');
      const { text, cls } = _modeStatus(mode);
      if (modeStatusEl) { modeStatusEl.textContent = text; modeStatusEl.className = `im-status-row ${cls}`.trim(); }
      if (modeDestEl) {
        const html = _destPreviewHTML(mode, photographerName);
        modeDestEl.innerHTML = html;
        modeDestEl.style.display = html ? '' : 'none';
      }
      _eiSelectedImportMode = mode;
    }

    // For pending-local events: force local-first and block direct archive to prevent
    // a split state where files land on archive before the event is synced.
    // After resolve: default to local-first (wasLocalStagingEvent) without blocking the radio.
    const _isPendingLocal  = EventCreator.isPendingSync();
    const _wasLocalStaging = EventCreator.wasLocalStagingEvent();
    if (_isPendingLocal) {
      _applyImportModeUI('local-first', null);
      if (directNasRadio) directNasRadio.disabled = true;
      if (optDirectNas)   { optDirectNas.title = 'Direct archive import is blocked until this event is synced'; optDirectNas.style.opacity = '0.45'; }
    } else if (_wasLocalStaging) {
      _applyImportModeUI('local-first', null);
    } else {
      _applyImportModeUI(archiveStatus.defaultImportMode || 'direct-nas', null);
    }

    const modeAbort = new AbortController();
    if (localFirstRadio) localFirstRadio.addEventListener('change', () => {
      if (localFirstRadio.checked) _applyImportModeUI('local-first', _eiPhotographerDD?.getValue()?.label?.trim() || null);
    }, { signal: modeAbort.signal });
    if (directNasRadio) directNasRadio.addEventListener('change', () => {
      if (directNasRadio.checked) _applyImportModeUI('direct-nas', _eiPhotographerDD?.getValue()?.label?.trim() || null);
    }, { signal: modeAbort.signal });
    // ── end Import Method UI ─────────────────────────────────────────────────

    // File count summary
    const total = groups.reduce((s, g) => s + g.files.size, 0);
    document.getElementById('eiFileSummary').textContent =
      `${total} file${total !== 1 ? 's' : ''} will be imported`;

    overlay.classList.add('visible');

    function close(result) {
      overlay.classList.remove('visible');
      modeAbort.abort();
      // Restore direct archive radio if it was disabled for a pending-local event.
      if (_isPendingLocal) {
        if (directNasRadio) directNasRadio.disabled = false;
        if (optDirectNas)   { optDirectNas.title = ''; optDirectNas.style.opacity = ''; }
      }
      document.getElementById('eiCancelBtn').removeEventListener('click', onCancel);
      importBtn.removeEventListener('click', onImport);
      if (_eiPhotographerDD) { _eiPhotographerDD.destroy(); _eiPhotographerDD = null; }
      resolve(result);
    }

    function onCancel() { close(null); }
    function onImport() {
      const val = _eiPhotographerDD?.getValue();
      if (!val?.label?.trim()) return;
      close(val.label.trim());
    }

    document.getElementById('eiCancelBtn').addEventListener('click', onCancel, { once: true });
    importBtn.addEventListener('click', onImport, { once: true });
  });
}

let _qiPhotographerDD = null;

function showQuickImportConfirmModal(fileCount, destPath) {
  return new Promise(resolve => {
    const overlay   = document.getElementById('quickImportOverlay');
    const importBtn = document.getElementById('qiModalImportBtn');

    document.getElementById('qiModalDestPath').textContent = destPath;
    document.getElementById('qiModalFileSummary').textContent =
      `${fileCount} file${fileCount !== 1 ? 's' : ''} will be imported`;

    const container = document.getElementById('qiModalPhotographerContainer');
    container.innerHTML = '';
    if (_qiPhotographerDD) { _qiPhotographerDD.destroy(); _qiPhotographerDD = null; }

    importBtn.disabled = true;
    _qiPhotographerDD = new TreeAutocomplete({
      container,
      type:        'photographers',
      placeholder: 'Search photographer…',
      onSelect:    (v) => { importBtn.disabled = !(v?.label?.trim()); },
    });

    overlay.classList.add('visible');

    function close(result) {
      overlay.classList.remove('visible');
      document.getElementById('qiModalCancelBtn').removeEventListener('click', onCancel);
      importBtn.removeEventListener('click', onImport);
      document.removeEventListener('keydown', onKey);
      if (_qiPhotographerDD) { _qiPhotographerDD.destroy(); _qiPhotographerDD = null; }
      resolve(result);
    }

    function onCancel() { close(null); }
    function onImport() {
      const val = _qiPhotographerDD?.getValue();
      if (!val?.label?.trim()) return;
      close(val.label.trim());
    }
    function onKey(e) {
      if (e.key === 'Escape') { close(null); }
      if (e.key === 'Enter' && !importBtn.disabled) { onImport(); }
    }

    document.getElementById('qiModalCancelBtn').addEventListener('click', onCancel, { once: true });
    importBtn.addEventListener('click', onImport, { once: true });
    document.addEventListener('keydown', onKey);
  });
}

document.getElementById('progressPauseBtn').addEventListener('click', () => {
  window.api.pauseCopy();
  document.getElementById('progressPauseBtn').style.display  = 'none';
  document.getElementById('progressResumeBtn').style.display = 'flex';
  document.getElementById('progressEta').textContent = 'Paused';
});

document.getElementById('progressResumeBtn').addEventListener('click', () => {
  window.api.resumeCopy();
  document.getElementById('progressResumeBtn').style.display = 'none';
  document.getElementById('progressPauseBtn').style.display  = '';
  document.getElementById('progressEta').textContent = 'Resuming…';
});

// Closes the progress overlay and removes all per-import dynamic elements.
// Safe to call from any post-import action (Done, Continue, Eject, Exit).
function _closeProgressModal() {
  document.getElementById('progressOverlay').classList.remove('visible');
  importRunning        = false;
  _postImportSucceeded = false;
  _notifyCommandLayer();

  // Remove per-import dynamic elements so the next import gets a clean modal.
  // Cleanup eligibility (_csqEligibleFiles / _csqSourceRoot) is NOT cleared here —
  // it is reset at the start of the next import so the state survives modal close.
  document.getElementById('progressReportBtn')?.remove();
  document.getElementById('runChecksumBtn')?.remove();
  document.getElementById('sumIntegrity')?.remove();
  document.getElementById('scqOpenBtn')?.remove();

  // Restore main actions row; remove post-import chooser if present
  const modal = document.getElementById('progressModal');
  if (modal) {
    modal.querySelector('#postImportActions')?.remove();
    const actRow = modal.querySelector('.im-actions');
    if (actRow) actRow.style.display = '';
  }

  // PERF: sync badges in-place — preserves scroll position and avoids image reload
  if (currentFiles.length) syncImportedBadges();
  updateSelectionBar();
}

// Shows the post-success action chooser inside the progress modal.
// Called by progressDoneBtn when _postImportSucceeded is true.
function _showPostImportActions() {
  const modal = document.getElementById('progressModal');
  if (!modal) return;

  // Hide the main actions row
  const actRow = modal.querySelector('.im-actions');
  if (actRow) actRow.style.display = 'none';

  // Remove any stale chooser from a prior session
  modal.querySelector('#postImportActions')?.remove();

  const srcType    = activeSource?.type;
  const isEjectable = srcType === 'memory-card' || srcType === 'external-drive';

  const panel = document.createElement('div');
  panel.id        = 'postImportActions';
  panel.className = 'im-post-actions';

  const primaryBtn = isEjectable
    ? `<button id="postEjectBtn"   class="im-btn-primary visible" type="button">Eject Source</button>`
    : `<button id="postExitBtn"    class="im-btn-primary visible" type="button">Exit to Home</button>`;

  panel.innerHTML = `
    <p class="im-post-title">Import Complete</p>
    <p class="im-post-msg">Would you like to continue importing from this source?</p>
    <div class="im-post-btns">
      ${primaryBtn}
      <button id="postContinueBtn" class="im-btn-secondary" type="button">Continue Importing</button>
      <button id="postCloseBtn"    class="im-btn-tertiary"  type="button">Close</button>
    </div>
  `;

  modal.appendChild(panel);

  panel.querySelector('#postContinueBtn')?.addEventListener('click', _continueImporting);
  panel.querySelector('#postCloseBtn')?.addEventListener('click',    _closeProgressModal);

  panel.querySelector('#postEjectBtn')?.addEventListener('click', async () => {
    if (!activeDrive || isShuttingDown) return;
    const mountpoint = activeDrive.mountpoint;
    _closeProgressModal();
    await _performEject(mountpoint);
    resetAppState({ preserveEvent: true });
    try { await window.api.getDrives(); } catch {}
  });

  panel.querySelector('#postExitBtn')?.addEventListener('click', () => {
    _closeProgressModal();
    _exitToHome();
  });
}

// Continues importing from the same source: dissolves groups and clears selection
// without ejecting, resetting the event, or returning to home.
function _continueImporting() {
  // Clear selection first so _closeProgressModal's updateSelectionBar reflects the cleared state
  selectedFiles.clear();
  lastClickedPath  = null;
  _selectionAnchor = null;
  _prevFocusPath   = null;

  // Single-event import: dissolve the current event's groups AND its refinement state
  // (unchanged behaviour). After a multi-event session run, completed events already had
  // their workspace (groups + refinements) replaced by ImportSession.completeEvents(), and
  // failed / not-started ones must stay assigned for retry — so nothing is reset in that case.
  if (!_importWasSession) { GroupManager.reset(); TagRefinementManager.reset(); }
  renderGroupPanel();

  _closeProgressModal(); // closes overlay, syncs badges, updates selection bar
}

// Returns to the home screen while preserving the active event and imported files.
// Used for local-folder "Exit to Home" — does NOT eject and does NOT clear the event.
function _exitToHome() {
  hideSourceScanState();
  hasSelectedDrive  = false;
  isLoadingFiles    = false;
  currentFolder     = null;
  _folderNavMode    = 'tree';
  fileLoadRequestId++;

  activeDrive = null; activeFolderPath = null; activeSource = null;
  expandedFolders.clear(); dcimChildrenCache = []; cachedDcimPath = null;
  selectedFiles.clear(); currentFiles = []; lastClickedPath = null;
  _selectionAnchor = null; _prevFocusPath = null; tileMap = new Map();
  resetViewCache();

  ImportSession.reset();   // leaving to the home screen ends the source session
  renderGroupPanel();

  document.getElementById('workspace').classList.remove('visible');
  document.getElementById('step1Panel').style.display = '';
  setRailMode('card');
  updateSteps(); updateSelectionBar();
  _updateContextBar();
  renderHome();
}

document.getElementById('progressDoneBtn').addEventListener('click', () => {
  if (_postImportSucceeded) {
    _showPostImportActions();
    return;
  }
  _closeProgressModal();
});

// ── Header date display ───────────────────────────────────────────────────────

function updateHeaderDate() {
  window.api.getTodayDate().then(data => {
    const gregEl  = document.getElementById('headerDateGreg');
    const hijriEl = document.getElementById('headerDateHijri');
    if (gregEl)  gregEl.textContent  = data.gregorian.display;
    if (hijriEl) hijriEl.textContent = data.hijri.display;
  }).catch(err => {
    console.error('Date fetch failed', err);
  });
}

function scheduleMidnightRefresh() {
  const now  = new Date();
  const next = new Date();
  next.setHours(24, 0, 0, 0);
  setTimeout(() => {
    updateHeaderDate();
    setInterval(updateHeaderDate, 24 * 60 * 60 * 1000);
  }, next - now);
}

// ════════════════════════════════════════════════════════════════
// APP BOOTSTRAP
// Load the global import index FIRST so "Already Imported" badges
// are correct on the very first render — then start drive polling.
// Nothing that can trigger renderFileArea() runs before this.
// ════════════════════════════════════════════════════════════════
async function initApp() {
  try {
    globalImportIndex = await window.api.getImportIndex() || {};
  } catch (e) {
    console.error('Failed to load import index', e);
    globalImportIndex = {};
  }

  // Prime EventCreator's sessionArchiveRoot from persisted settings so the
  // Location row appears immediately in Step 1 (no picker prompt on subsequent
  // app launches once the user has chosen a location once).
  try {
    await EventCreator.primeFromSettings();
  } catch (e) {
    console.error('Failed to prime archive root', e);
  }

  // Sync EventCreator with the effective archive root.
  // If mainArchiveRoot is configured and reachable it is used automatically;
  // otherwise nasRoot (Active Archive Root) is used.
  // We do NOT persist effectiveNasRoot back to archiveRoot when it comes from
  // mainArchiveRoot — that would pollute the stored nasRoot field.
  try {
    const _archStatus = await window.api.getArchiveOperationsStatus();
    const _effSource  = _archStatus?.effectiveSource || 'active';
    const _nasRoot    = _archStatus?.effectiveNasRoot || _archStatus?.nasRoot || null;
    if (_nasRoot && _nasRoot !== EventCreator.getSessionArchiveRoot()) {
      EventCreator.setSessionArchiveRoot(_nasRoot);
      if (_effSource !== 'main') {
        window.api.setArchiveRootSetting(_nasRoot)
          .catch(err => console.error('[initApp] archiveRoot sync failed:', err));
      }
    }
  } catch (e) {
    console.error('[initApp] archive root sync failed:', e);
  }

  // Restore last active event — all logic delegated to EventCreator.
  await EventCreator.restoreLastEvent();

  // Quick Import: use last chosen destination; fall back to DEFAULT_DEST.
  try {
    const saved = await window.api.getLastDestPath();
    const p = saved || await window.api.getDefaultDest();
    await setDestPath(p);
  } catch (e) {
    console.error('Failed to load destination', e);
  }

  try {
    _autoMetadataEnabled = await window.api.getAutoMetadataEnabled();
  } catch { /* non-critical — default true is fine */ }
  _renderMetaTitleIndicator();

  updateHeaderDate();
  scheduleMidnightRefresh();

  // Render the full home dashboard (context bar, primary card, insights)
  renderHome();

  // Surface any transfer that is still running in the main process (e.g. after a renderer
  // reload while a background export/import was in progress). Self-stops if nothing is active.
  _transferMonitor.start();

  // Register batch listener before the initial getDrives call so no
  // in-flight batch event is missed between registration and first poll.
  window.api.onFilesBatch(applyFileBatch);
  window.api.onDrivesUpdated(renderDrives);
  window.api.onAllDrivesUpdated(renderExtDrives);
  window.api.onAllDrivesUpdated(() => { _checkArchiveStatusTransition().catch(() => {}); });

  // ── Realtime operations (advisory only) ──────────────────────
  if (window.api.onRealtimeStatus) {
    window.api.onRealtimeStatus(_renderRealtimeStatus);
  }
  if (window.api.onRealtimeEvent) {
    window.api.onRealtimeEvent(_onRealtimeEvent);
  }
  if (window.api.onRealtimeRegistryEntry) {
    window.api.onRealtimeRegistryEntry(entry => {
      if (typeof EventCreator !== 'undefined' && EventCreator.onRegistryEntry) {
        EventCreator.onRegistryEntry(entry);
      }
    });
  }
  if (window.api.onTeamUpdate) {
    window.api.onTeamUpdate(_onTeamUpdate);
  }
  if (window.api.onSyncSlotGranted) {
    window.api.onSyncSlotGranted(_onSyncSlotGranted);
  }
  if (window.api.onSyncSlotUpdate) {
    window.api.onSyncSlotUpdate(_onSyncSlotUpdate);
  }
  if (window.api.getAppVersion) {
    window.api.getAppVersion()
      .then(v => { window._tlLocalAppVersion = v || null; })
      .catch(() => {});
  }
  if (window.api.getRealtimeStatus) {
    window.api.getRealtimeStatus()
      .then(s => { if (s) _renderRealtimeStatus(s); })
      .catch(() => {});
  }

  window.api.getDrives().then(renderDrives).catch(err => {
    const list = document.getElementById('srcMemCardList');
    if (list) list.innerHTML = `<div class="src-device-empty-row"><span class="empty-icon">${SVG.warn}</span><span>${escapeHtml(err.message)}</span></div>`;
  });

  // Show "What's New" if the app just updated — non-blocking, after UI is ready
  try {
    const updateInfo = await window.api.getLastUpdateInfo();
    if (updateInfo) showWhatsNewModal(updateInfo);
  } catch { /* non-critical — never block startup */ }

  // Commit 11b: default view is Media, which hides the sidebar. Apply it on
  // first paint so the user sees the flat-list-only layout from the start.
  const sidebar = document.getElementById('sidebar');
  if (sidebar && viewModeType === 'media') sidebar.style.display = 'none';
  // Last: the workspace is fully initialised, so the companion may hand off a card.
  _registerCompanionHandoff();
}

// ════════════════════════════════════════════════════════════════
// REALTIME OPERATIONS — advisory live-awareness layer
// Never writes authoritative state. Advisory/display only.
// ════════════════════════════════════════════════════════════════

// In-memory advisory cache of remotely-visible names (not authoritative).
// Updated by incoming realtime:event pushes from the main process.
const _rtRemoteNames = { collections: [], events: [] };

/**
 * Returns conflict info for a collection or event name against the remote cache.
 * Advisory only — never blocks local creation.
 * @param {'collection'|'event'} type
 * @param {string} name  — collectionName for 'collection', eventFolderName for 'event'
 * @param {string} [collectionName]  — required for type 'event' to scope the check
 * @returns {{ conflict: boolean, hint: string }}
 */
function checkRealtimeNameConflict(type, name, collectionName) {
  if (!name) return { conflict: false, hint: '' };
  if (type === 'collection') {
    const found = _rtRemoteNames.collections.includes(name);
    return { conflict: found, hint: found ? `"${name}" is already visible from another device.` : '' };
  }
  if (type === 'event') {
    const key   = `${collectionName || ''}/${name}`;
    const found = _rtRemoteNames.events.some(e => e.key === key || e.eventFolderName === name);
    return { conflict: found, hint: found ? `"${name}" is already visible from another device.` : '' };
  }
  return { conflict: false, hint: '' };
}

/** Updates the realtime status badge in the header. */
function _renderRealtimeStatus({ status, devicesOnline } = {}) {
  _realtimeStatus = status || null;
  if (document.getElementById('settingsModal')?.classList.contains('visible')) {
    _rtUpdateSettingsStatus({ status });
  }
  const section = document.getElementById('realtimeSection');
  const dot     = document.getElementById('rtDot');
  const label   = document.getElementById('rtLabel');
  if (!section || !dot || !label) return;

  if (!status || status === 'disabled' || status === 'not-configured') {
    section.style.display = 'none';
    return;
  }

  section.style.display = '';
  dot.className = 'rt-dot' + (status === 'connected'    ? ' rt-dot--connected'
                            : status === 'connecting'   ? ' rt-dot--connecting'
                            : status === 'reconnecting' ? ' rt-dot--reconnecting'
                            : status === 'offline'      ? ' rt-dot--offline'
                            : '');

  const countStr = (typeof devicesOnline === 'number' && devicesOnline > 0) ? ` · ${devicesOnline}` : '';
  label.textContent = status === 'connected'    ? `RT${countStr}`
                    : status === 'connecting'   ? 'RT…'
                    : status === 'reconnecting' ? 'RT…'
                    : status === 'offline'      ? 'RT off'
                    : 'RT';
}

/** Handles incoming advisory realtime events from main process. */
function _onRealtimeEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'collection:visible' && ev.collectionName) {
    if (!_rtRemoteNames.collections.includes(ev.collectionName)) {
      _rtRemoteNames.collections = [..._rtRemoteNames.collections, ev.collectionName].slice(-500);
    }
  } else if (ev.type === 'event:visible' && ev.eventFolderName) {
    const key = `${ev.collectionName || ''}/${ev.eventFolderName}`;
    if (!_rtRemoteNames.events.find(e => e.key === key)) {
      _rtRemoteNames.events = [
        ..._rtRemoteNames.events,
        { key, collectionName: ev.collectionName || null, eventFolderName: ev.eventFolderName, eventDisplayName: ev.eventDisplayName || ev.eventFolderName },
      ].slice(-500);
    }
  }
  // import:progress, import:completed, sync:status, conflict:warning, dashboard:update:
  // no further renderer action needed beyond the cache update above.
}

// ════════════════════════════════════════════════════════════════
// OPERATOR IDENTITY — in-app user switching via compact dropdown
// ════════════════════════════════════════════════════════════════

let _activeUser  = null;  // { id, name, role, initials }
let _splashUsers = [];

// ── Operator dropdown ──────────────────────────────────────────

function _renderOpDropdownList() {
  const list = document.getElementById('opDropdownList');
  if (!list) return;
  list.innerHTML = '';
  _splashUsers.forEach(u => {
    const item = document.createElement('div');
    item.className = 'op-dropdown-item' + (u.id === _activeUser?.id ? ' op-active' : '');
    item.setAttribute('role', 'menuitem');
    item.dataset.userId = u.id;
    item.innerHTML =
      `<div class="op-dropdown-initials">${escapeHtml(u.initials || '?')}</div>` +
      `<div class="op-dropdown-item-info">` +
        `<div class="op-dropdown-item-name">${escapeHtml(u.name)}</div>` +
        (u.role ? `<div class="op-dropdown-item-role">${escapeHtml(u.role)}</div>` : '') +
      `</div>`;
    item.addEventListener('click', async () => {
      _closeOpDropdown();
      if (u.id === _activeUser?.id) return;
      try {
        const updated = await window.api.setActiveUser(u.id);
        _activeUser = updated;
        updateOperatorIndicator();
      } catch (err) {
        console.error('[operator] setActiveUser failed:', err.message);
      }
    });
    list.appendChild(item);
  });
}

function _openOpDropdown() {
  const dropdown = document.getElementById('operatorDropdown');
  const switchBtn = document.getElementById('operatorSwitchBtn');
  if (!dropdown || !switchBtn) return;
  const rect  = switchBtn.getBoundingClientRect();
  const vw    = document.documentElement.clientWidth;
  const vh    = document.documentElement.clientHeight;
  const GUTTER = 8;

  // First pass: render (hidden) so we can measure natural size
  dropdown.style.visibility = 'hidden';
  dropdown.style.display    = '';
  _renderOpDropdownList();

  const dw = dropdown.offsetWidth;
  const dh = dropdown.offsetHeight;

  // Horizontal: right-align to button; clamp so left edge stays on-screen
  let rightEdge = vw - rect.right;
  if (rect.right - dw < GUTTER) rightEdge = vw - dw - GUTTER;
  dropdown.style.right = rightEdge + 'px';
  dropdown.style.left  = 'auto';

  // Vertical: below button unless it clips bottom; flip above if needed
  if (rect.bottom + 6 + dh + GUTTER > vh) {
    dropdown.style.top    = 'auto';
    dropdown.style.bottom = (vh - rect.top + 6) + 'px';
  } else {
    dropdown.style.top    = (rect.bottom + 6) + 'px';
    dropdown.style.bottom = 'auto';
  }

  dropdown.style.visibility = '';
  requestAnimationFrame(() => dropdown.classList.add('op-dropdown-visible'));
}

function _closeOpDropdown() {
  const dropdown = document.getElementById('operatorDropdown');
  if (!dropdown || dropdown.style.display === 'none') return;
  dropdown.classList.remove('op-dropdown-visible');
  dropdown.addEventListener('transitionend', () => { dropdown.style.display = 'none'; }, { once: true });
}

// ── Add-operator modal ─────────────────────────────────────────

function _openAddUserModal() {
  const modal    = document.getElementById('addUserModal');
  const nameInp  = document.getElementById('addUserName');
  const roleInp  = document.getElementById('addUserRole');
  const errEl    = document.getElementById('addUserError');
  const createBtn = document.getElementById('addUserCreateBtn');
  if (!modal) return;
  if (nameInp) nameInp.value = '';
  if (roleInp) roleInp.value = '';
  if (errEl)   { errEl.textContent = ''; errEl.style.display = 'none'; }
  if (createBtn) { createBtn.disabled = false; createBtn.textContent = 'Create'; }
  modal.style.display = '';
  requestAnimationFrame(() => modal.classList.add('au-modal-visible'));
  nameInp?.focus();
}

function _closeAddUserModal() {
  const modal = document.getElementById('addUserModal');
  if (!modal) return;
  modal.classList.remove('au-modal-visible');
  modal.addEventListener('transitionend', () => { modal.style.display = 'none'; }, { once: true });
}

async function _addUserCreate() {
  const nameInp  = document.getElementById('addUserName');
  const roleInp  = document.getElementById('addUserRole');
  const errEl    = document.getElementById('addUserError');
  const createBtn = document.getElementById('addUserCreateBtn');
  const name = (nameInp?.value || '').trim();
  if (!name) {
    if (errEl) { errEl.textContent = 'Full name is required.'; errEl.style.display = ''; }
    nameInp?.focus();
    return;
  }
  if (errEl) errEl.style.display = 'none';
  if (createBtn) { createBtn.disabled = true; createBtn.textContent = 'Creating…'; }
  try {
    const user = await window.api.createUser({ name, role: (roleInp?.value || '').trim() || null });
    _splashUsers = (await window.api.listUsers()) || [];
    _activeUser  = user;
    updateOperatorIndicator();
    _closeAddUserModal();
  } catch (err) {
    if (errEl) { errEl.textContent = err.message || 'Could not create profile.'; errEl.style.display = ''; }
    if (createBtn) { createBtn.disabled = false; createBtn.textContent = 'Create'; }
  }
}

// ── Wire all operator-switch interactions ──────────────────────

function _wireSplashHandlers() {
  const switchBtn = document.getElementById('operatorSwitchBtn');
  const dropdown  = document.getElementById('operatorDropdown');

  switchBtn?.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (importRunning) return;
    if (dropdown && dropdown.style.display !== 'none') { _closeOpDropdown(); return; }
    try { _splashUsers = (await window.api.listUsers()) || []; } catch { /* ignore */ }
    _openOpDropdown();
  });

  document.addEventListener('click', (e) => {
    if (!dropdown || dropdown.style.display === 'none') return;
    if (!dropdown.contains(e.target) && !switchBtn?.contains(e.target)) _closeOpDropdown();
  });

  document.getElementById('opAddUserBtn')?.addEventListener('click', () => {
    _closeOpDropdown();
    _openAddUserModal();
  });

  document.getElementById('addUserCreateBtn')?.addEventListener('click', _addUserCreate);
  document.getElementById('addUserName')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') _addUserCreate();
  });
  document.getElementById('addUserCancelBtn')?.addEventListener('click', _closeAddUserModal);
  document.getElementById('addUserModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('addUserModal')) _closeAddUserModal();
  });
}

async function initOperator() {
  try {
    const user = await window.api.getActiveUser();
    if (user) _activeUser = user;
    _splashUsers = (await window.api.listUsers()) || [];
  } catch { /* ignore */ }
  updateOperatorIndicator();
  _wireSplashHandlers();
}

function updateOperatorIndicator() {
  const initialsEl = document.getElementById('operatorInitials');
  const nameEl     = document.getElementById('operatorName');
  const switchBtn  = document.getElementById('operatorSwitchBtn');
  if (_activeUser) {
    if (initialsEl) initialsEl.textContent = _activeUser.initials || '?';
    if (nameEl)     nameEl.textContent     = _activeUser.name || '—';
    if (switchBtn)  switchBtn.disabled     = importRunning;
  } else {
    if (initialsEl) initialsEl.textContent = '—';
    if (nameEl)     nameEl.textContent     = '—';
  }
}

initOperator();
initApp();

// ════════════════════════════════════════════════════════════════
// WHAT'S NEW MODAL
// Shown once after an app update. Content comes from GitHub release
// notes; falls back to a curated summary if notes are empty.
// ════════════════════════════════════════════════════════════════
function showWhatsNewModal({ version, notes }) {
  const DEFAULT_NOTES = `
    <ul>
      <li><strong>Sony PRIVATE folder support</strong><br>
          Videos from Sony cameras (M4ROOT/CLIP, AVCHD/STREAM) are detected automatically.</li>
      <li><strong>Collapsible file type sections</strong><br>
          RAW / JPG / VIDEO groups can be collapsed to reduce clutter.</li>
      <li><strong>Deselect all by file type</strong><br>
          Quickly deselect all files in a group with one click.</li>
      <li><strong>Improved "Already Imported" detection</strong><br>
          Badge now appears even for files copied in a previous session or to a different folder.</li>
    </ul>`;

  const modal = document.createElement('div');
  modal.className = 'whats-new-overlay';
  modal.innerHTML = `
    <div class="whats-new-modal" role="dialog" aria-modal="true" aria-label="What's New">
      <h2 class="wn-title">What's New in v${escapeHtml(String(version))}</h2>
      <div class="wn-body">${notes ? escapeHtml(String(notes)) : DEFAULT_NOTES}</div>
      <button class="wn-close-btn" id="wnCloseBtn">Got it</button>
    </div>`;

  document.body.appendChild(modal);

  const close = () => modal.remove();
  document.getElementById('wnCloseBtn').addEventListener('click', close, { once: true });
  // Also close on backdrop click
  modal.addEventListener('click', e => { if (e.target === modal) close(); }, { once: true });
}

// ════════════════════════════════════════════════════════════════
// ONBOARDING + HELP SYSTEM
// ════════════════════════════════════════════════════════════════

// ── Shared tips content (rendered in both onboarding step 4 and Help modal) ──
function renderTipsContent() {
  const importIcon = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`;
  const qiIcon     = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>`;
  const selIcon    = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg>`;
  const groupIcon  = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`;
  const logIcon    = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`;
  const resIcon    = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`;
  return `
    <div class="ob-tips">
      <div class="ob-tip">
        <div class="ob-tip-label">${importIcon} Event Import</div>
        Create or select an event, then import files into the structured archive.
        <div class="ob-tip-hint">For multi-component events, assign files to groups/sub-events before importing.</div>
      </div>
      <div class="ob-tip">
        <div class="ob-tip-label">${qiIcon} Quick Import</div>
        Use Quick Import for simple destination-based imports without event routing.
        <div class="ob-tip-hint">Choose a destination, select files, and import directly.</div>
      </div>
      <div class="ob-tip">
        <div class="ob-tip-label">${selIcon} Selecting &amp; Sorting</div>
        Select files manually or use Shift+click for range selection. Sort by Date to review newest files first.
        <div class="ob-tip-hint">Already-imported files are marked so they can be skipped safely.</div>
      </div>
      <div class="ob-tip">
        <div class="ob-tip-label">${groupIcon} Grouping Files</div>
        Use groups to route files into the correct sub-event.
        <div class="ob-tip-hint">Right-click selected files or use Cmd/Ctrl+G to assign them.</div>
      </div>
      <div class="ob-tip">
        <div class="ob-tip-label">${logIcon} Activity Log &amp; Verify Integrity</div>
        The Activity Log shows who imported what, when, from which source, and into which sub-event. Older imports may show "Source: Not recorded."
        <div class="ob-tip-hint">Use Verify Integrity to compare the audit record with files on disk — read-only, no changes made.</div>
      </div>
      <div class="ob-tip">
        <div class="ob-tip-label">${resIcon} Import Results</div>
        <div class="ob-result-rows">
          <div class="ob-result-row"><span class="ob-result-icon sum-copied">${SVG.check}</span><span><strong>Copied</strong> — successfully imported</span></div>
          <div class="ob-result-row"><span class="ob-result-icon sum-skipped">${SVG.skip}</span><span><strong>Skipped</strong> — already exists or intentionally skipped</span></div>
          <div class="ob-result-row"><span class="ob-result-icon sum-errors">${SVG.warn}</span><span><strong>Failed</strong> — could not be copied</span></div>
          <div class="ob-result-row"><span class="ob-result-icon" style="color:var(--yellow)">${SVG.warn}</span><span><strong>Check Imports</strong> — the audit entry needs review</span></div>
        </div>
      </div>
    </div>
    <div class="ob-beta">
      <div class="ob-beta-title">Beta Feedback</div>
      <ul class="ob-beta-list">
        <li><strong>Speed</strong> — anything slow or stuck?</li>
        <li><strong>Ease</strong> — anything confusing?</li>
        <li><strong>Reliability</strong> — any failed import, mismatch, or unexpected result?</li>
      </ul>
      <div style="margin-top:10px; font-size:0.82rem; color:var(--subtext);">
        If something fails: send a screenshot, describe what you were doing, and share the log file if possible.
      </div>
      <div class="ob-log">
        <strong style="color:var(--text);">Log file location:</strong><br>
        Mac: ~/Library/Application Support/AutoIngest/app.log<br>
        Windows: AppData → Roaming → AutoIngest → app.log
      </div>
    </div>`;
}

// ── Onboarding screens definition ────────────────────────────────────────────
const OB_SCREENS = [
  {
    hero:  SVG.layers,
    title: 'Choose Event Import or Quick Import',
    body: `
      <div class="ob-steps">
        <div class="ob-step-row"><span class="ob-step-num">1</span><span><strong>Event Import</strong> — structured archive work with event routing and grouping.</span></div>
        <div class="ob-step-row"><span class="ob-step-num">2</span><span><strong>Quick Import</strong> — simple destination-based copying without event setup.</span></div>
      </div>
      <p class="ob-text">Select your mode on the home screen before starting.</p>`
  },
  {
    hero:  SVG.save,
    title: 'Set the event context',
    body: `
      <p class="ob-text">Create a new event or select an existing one from your master archive.</p>
      <p class="ob-text">AutoIngest uses the event structure to route files into the correct archive folders — no manual path entry needed.</p>`
  },
  {
    hero:  SVG.camera,
    title: 'Select and route files',
    body: `
      <div class="ob-steps">
        <div class="ob-step-row"><span class="ob-step-num">1</span><span>Connect or choose your source (card, drive, or folder)</span></div>
        <div class="ob-step-row"><span class="ob-step-num">2</span><span>Select the files you want to import</span></div>
        <div class="ob-step-row"><span class="ob-step-num">3</span><span>For multi-component events, assign files to <strong>groups/sub-events</strong></span></div>
        <div class="ob-step-row"><span class="ob-step-num">4</span><span>Choose photographer and click <strong>Import</strong></span></div>
      </div>`
  },
  {
    hero:  SVG.sparkles,
    title: "You're ready — quick reference",
    body:  renderTipsContent()
  }
];

// ── Onboarding controller ─────────────────────────────────────────────────────
let obStep = 0;

function obRender() {
  const screen = OB_SCREENS[obStep];
  const body   = document.getElementById('onboardingBody');
  body.innerHTML = `
    <div class="ob-hero">${screen.hero}</div>
    <div class="ob-title">${screen.title}</div>
    ${screen.body}`;

  // Dots
  document.querySelectorAll('.ob-dot').forEach((dot, i) => {
    dot.classList.toggle('active', i === obStep);
  });

  // Back button — hidden on first screen
  document.getElementById('obBackBtn').style.display = obStep === 0 ? 'none' : '';

  // Next / Finish button label
  const nextBtn = document.getElementById('obNextBtn');
  nextBtn.textContent = obStep === OB_SCREENS.length - 1 ? 'Start Using App' : 'Next →';
}

function obFinish() {
  localStorage.setItem('onboarding_done', '1');
  document.getElementById('onboardingOverlay').classList.remove('visible');
}

document.getElementById('obNextBtn').addEventListener('click', () => {
  if (obStep < OB_SCREENS.length - 1) {
    obStep++;
    obRender();
  } else {
    obFinish();
  }
});

document.getElementById('obBackBtn').addEventListener('click', () => {
  if (obStep > 0) { obStep--; obRender(); }
});

document.getElementById('onboardingSkip').addEventListener('click', obFinish);

// Show onboarding only on first launch
if (!localStorage.getItem('onboarding_done')) {
  obStep = 0;
  obRender();
  document.getElementById('onboardingOverlay').classList.add('visible');
}

// ── Help modal ────────────────────────────────────────────────────────────────
function openHelp() {
  document.getElementById('helpModalBody').innerHTML = `
    <div class="ob-title" style="font-size:0.95rem; text-align:left; margin-bottom:4px;">Tips &amp; Reference</div>
    ${renderTipsContent()}`;
  document.getElementById('helpOverlay').classList.add('visible');
}

document.getElementById('helpBtn').addEventListener('click', openHelp);

// ── Frameless window controls ─────────────────────────────────────────────────
document.getElementById('minBtn')?.addEventListener('click', () => window.api.minimize());
document.getElementById('maxBtn')?.addEventListener('click', () => window.api.toggleMaximize());
document.getElementById('closeBtn')?.addEventListener('click', () => window.api.close());
document.getElementById('dashHeader')?.addEventListener('dblclick', (e) => {
  if (e.target.closest('button, input, select, a')) return;
  window.api.toggleMaximize();
});
document.getElementById('helpCloseBtn').addEventListener('click', () => {
  document.getElementById('helpOverlay').classList.remove('visible');
});
// Close on backdrop click
document.getElementById('helpOverlay').addEventListener('click', e => {
  if (e.target === document.getElementById('helpOverlay')) {
    document.getElementById('helpOverlay').classList.remove('visible');
  }
});

// ── Inline hints ──────────────────────────────────────────────────────────────
// Each hint shows once (guarded by localStorage), auto-fades via CSS animation.

// Hint 1: Sort bar — shown once when files first load
const _origRenderFileArea = renderFileArea;  // patch-point reference
// We hook into the existing renderFileArea via a post-call observer on
// currentFiles becoming non-empty (avoids touching core logic).
const _hintSortObserver = setInterval(() => {
  if (currentFiles.length > 0) {
    showInlineHint('toolbar', 'Sort by Date to quickly review newest files first', 'hint_sort_done');
    clearInterval(_hintSortObserver);
  }
}, 800);


// Hint 3: Selection hint — shown when files load but nothing is selected
const _hintSelObserver = setInterval(() => {
  if (currentFiles.length > 0 && selectedFiles.size === 0) {
    showInlineHint('toolbarSelCluster', 'New files are auto-selected', 'hint_sel_done');
    clearInterval(_hintSelObserver);
  }
}, 1500);

// Hint 4 fires directly inside showProgressSummary — no patching needed.

// ════════════════════════════════════════════════════════════════
// FEEDBACK MODAL — active user reporting
//
// openFeedbackModal(prefill?)  — opens the modal, optionally pre-fills fields
// Prefill shape: { issueType, importResult, description }
//
// Auto-opens after crash recovery if sessionStorage.crashRecovery is set
// (crashReporter sets this flag before reload via renderer:crashRecovery IPC).
// ════════════════════════════════════════════════════════════════

const FEEDBACK_NAME_KEY = 'feedback_reporter_name';
let   _fpSeverity       = 'Low';

function openFeedbackModal(prefill = {}) {
  const overlay = document.getElementById('feedbackOverlay');
  if (!overlay) return;

  // Restore saved name
  const nameInput = document.getElementById('fpName');
  if (nameInput && !nameInput.value) {
    nameInput.value = localStorage.getItem(FEEDBACK_NAME_KEY) || '';
  }

  // Fill version + platform pills
  try {
    document.getElementById('fpMetaVersion').textContent  = `v${window.api.getVersion()}`;
    document.getElementById('fpMetaPlatform').textContent =
      navigator.platform.toLowerCase().includes('win') ? 'Windows' : 'Mac';
  } catch {}

  // Import result pill
  const importPill = document.getElementById('fpMetaImport');
  if (importPill) {
    importPill.textContent  = prefill.importResult || '';
    importPill.style.display = prefill.importResult ? '' : 'none';
  }

  // Pre-fill issue type
  if (prefill.issueType) {
    const sel = document.getElementById('fpType');
    if (sel) sel.value = prefill.issueType;
  }

  // Pre-fill description
  if (prefill.description) {
    const desc = document.getElementById('fpDesc');
    if (desc) desc.value = prefill.description;
  }

  // Auto-set severity for import failures
  if (prefill.issueType === 'Import Failure' || prefill.issueType === 'Crash') {
    _setFpSeverity(prefill.issueType === 'Crash' ? 'Critical' : 'High');
  }

  // Reset submit button
  const submitBtn = document.getElementById('fpSubmitBtn');
  if (submitBtn) { submitBtn.textContent = 'Send Report'; submitBtn.disabled = false; }

  overlay.classList.add('visible');
  if (nameInput) nameInput.focus();
}

function closeFeedbackModal() {
  const overlay = document.getElementById('feedbackOverlay');
  if (overlay) overlay.classList.remove('visible');
  // Clear errors
  ['fpName', 'fpDesc'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('fp-error');
  });
}

function _setFpSeverity(sev) {
  _fpSeverity = sev;
  document.querySelectorAll('.fp-sev').forEach(btn => {
    btn.classList.toggle('fp-sev-active', btn.dataset.sev === sev);
  });
}

async function _submitFeedback() {
  const name    = (document.getElementById('fpName').value  || '').trim();
  const desc    = (document.getElementById('fpDesc').value  || '').trim();
  const type    = (document.getElementById('fpType').value  || '').trim();
  const withLog = document.getElementById('fpIncludeLog').checked;

  // Validate
  let valid = true;
  if (!name) { document.getElementById('fpName').classList.add('fp-error'); valid = false; }
  if (!desc) { document.getElementById('fpDesc').classList.add('fp-error'); valid = false; }
  if (!valid) return;

  // Save name for next time
  localStorage.setItem(FEEDBACK_NAME_KEY, name);

  const submitBtn = document.getElementById('fpSubmitBtn');
  submitBtn.textContent = 'Sending…';
  submitBtn.disabled    = true;

  try {
    const result = await window.api.sendFeedback({
      reporter:    name,
      issueType:   type || 'Other',
      severity:    _fpSeverity,
      description: desc,
      includeLog:  withLog,
    });

    closeFeedbackModal();

    if (result && result.success) {
      showMessage('Report sent — thank you!', 5000);
    } else {
      showMessage('Saved locally — will send when online.', 5000);
    }
  } catch {
    closeFeedbackModal();
    showMessage('Saved locally — will send when online.', 5000);
  }
}

// ── Wire up modal events ──────────────────────────────────────────────────────
(function initFeedbackEvents() {
  // Open via floating button
  const fab = document.getElementById('bugReportBtn');
  if (fab) fab.addEventListener('click', () => openFeedbackModal());

  // Close buttons
  const closeBtn  = document.getElementById('feedbackPanelClose');
  const cancelBtn = document.getElementById('fpCancelBtn');
  if (closeBtn)  closeBtn.addEventListener('click', closeFeedbackModal);
  if (cancelBtn) cancelBtn.addEventListener('click', closeFeedbackModal);

  // Backdrop click closes
  const overlay = document.getElementById('feedbackOverlay');
  if (overlay) {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeFeedbackModal();
    });
  }

  // Submit
  const submitBtn = document.getElementById('fpSubmitBtn');
  if (submitBtn) submitBtn.addEventListener('click', _submitFeedback);

  // Ctrl/Cmd+Enter submits
  const panel = document.getElementById('feedbackPanel');
  if (panel) {
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeFeedbackModal(); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) _submitFeedback();
    });
  }

  // Severity chip clicks
  document.querySelectorAll('.fp-sev').forEach(btn => {
    btn.addEventListener('click', () => _setFpSeverity(btn.dataset.sev));
  });

  // Clear error styling on input
  ['fpName', 'fpDesc'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => el.classList.remove('fp-error'));
  });

  // Auto-open after crash recovery
  // crashReporter sets sessionStorage.crashRecovery = '1' before reloading
  if (sessionStorage.getItem('crashRecovery')) {
    sessionStorage.removeItem('crashRecovery');
    setTimeout(() => openFeedbackModal({
      issueType:   'Crash',
      description: 'The app crashed during the last session. What were you doing?',
    }), 1200);
  }
})();

// ── AUTO-UPDATE BANNER ────────────────────────────────────────────────────────
(function initUpdateBanner() {
  const banner      = document.getElementById('updateBanner');
  const msgEl       = document.getElementById('updMsg');
  const progressEl  = document.getElementById('updProgress');
  const installBtn  = document.getElementById('updInstallBtn');
  const dismissBtn  = document.getElementById('updDismissBtn');

  if (!banner || !window.api) return;

  function showBanner() { banner.classList.add('visible'); }
  function hideBanner() { banner.classList.remove('visible'); }

  // 1 — Update available: download starting
  window.api.onUpdateAvailable(({ version }) => {
    msgEl.textContent      = `Downloading update v${version}…`;
    progressEl.textContent = '';
    installBtn.style.display = 'none';
    showBanner();
  });

  // 2 — Download progress
  window.api.onUpdateProgress(({ percent }) => {
    progressEl.textContent = `${percent}%`;
  });

  // 3 — Ready to install
  window.api.onUpdateReady(({ version }) => {
    msgEl.textContent        = `v${version} ready to install`;
    progressEl.textContent   = '';
    installBtn.style.display = 'inline-block';
    showBanner();
  });

  // Install button
  installBtn.addEventListener('click', () => {
    installBtn.textContent  = 'Restarting…';
    installBtn.disabled     = true;
    window.api.installUpdate();
  });

  // Dismiss (hides banner; update still downloaded and will apply on next launch)
  dismissBtn.addEventListener('click', hideBanner);

  // Patch 46: replay last update state if renderer was reloaded mid-update
  if (window.api.getLastUpdateState) {
    window.api.getLastUpdateState().then(state => {
      if (!state) return;
      if (state.channel === 'update:available') {
        msgEl.textContent = `Downloading update v${state.payload.version}…`;
        showBanner();
      } else if (state.channel === 'update:ready') {
        msgEl.textContent = `v${state.payload.version} ready to install`;
        installBtn.style.display = 'inline-block';
        showBanner();
      }
    }).catch(() => {});
  }
})();

// ── TAC smoke-test panel (remove after Commit B) ──────────────────────────────
(function initTacTestPanel() {
  const overlay  = document.getElementById('tacTestOverlay');
  const closeBtn = document.getElementById('tacTestClose');
  const log      = document.getElementById('tacTestLog');
  if (!overlay) return;

  let instances = null;

  function logSelection(type, val) {
    const ts  = new Date().toLocaleTimeString();
    const msg = val
      ? `[${ts}] ${type}: "${val.label}"  (id: ${val.id})`
      : `[${ts}] ${type}: cleared`;
    log.textContent = msg + '\n' + log.textContent;
  }

  function mountInstances() {
    if (instances) return;
    instances = [
      new TreeAutocomplete({
        container:   document.getElementById('tacTestEventType'),
        type:        'event-types',
        placeholder: 'Select event type…',
        onSelect:    v => logSelection('event-types', v),
      }),
      new TreeAutocomplete({
        container:   document.getElementById('tacTestCity'),
        type:        'cities',
        placeholder: 'Select or add city…',
        onSelect:    v => logSelection('cities', v),
      }),
      new TreeAutocomplete({
        container:   document.getElementById('tacTestLocation'),
        type:        'locations',
        placeholder: 'Select or add location…',
        onSelect:    v => logSelection('locations', v),
      }),
      new TreeAutocomplete({
        container:   document.getElementById('tacTestPhotographer'),
        type:        'photographers',
        placeholder: 'Select or add photographer…',
        onSelect:    v => logSelection('photographers', v),
      }),
    ];
  }

  function open()  { mountInstances(); overlay.classList.add('visible'); }
  function close() { overlay.classList.remove('visible'); }

  closeBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(); });

  const triggerBtn = document.getElementById('tacTestBtn');
  if (triggerBtn) triggerBtn.addEventListener('click', () => overlay.classList.contains('visible') ? close() : open());

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && overlay.classList.contains('visible')) close();
  });
}());

// ════════════════════════════════════════════════════════════════
// GROUPING — Commit F
// Steps 7 + 8: file-to-group assignment, group panel, context menu
// ════════════════════════════════════════════════════════════════

// ── Badge sync ─────────────────────────────────────────────────────────────

function syncGroupBadge(path) {
  const tile = tileMap.get(path);
  if (!tile) return;
  const g = GroupManager.getGroupForFile(path);

  // Bind tile-level group state so CSS rules for .in-group can read --group-color.
  if (g) {
    const tileColor = GroupManager.getGroupColor(GroupManager.getGroupIndex(g.id));
    tile.classList.add('in-group');
    tile.style.setProperty('--group-color', tileColor);
  } else {
    tile.classList.remove('in-group');
    tile.style.removeProperty('--group-color');
  }

  if (viewMode === 'icon') {
    let badge = tile.querySelector('.file-group-badge');
    if (g) {
      const color = GroupManager.getGroupColor(GroupManager.getGroupIndex(g.id));
      if (!badge) {
        badge = document.createElement('div');
        badge.className = 'file-group-badge';
        const metaRight = tile.querySelector('.file-meta-right');
        (metaRight || tile).appendChild(badge);
      }
      badge.textContent = g.label;
      badge.style.setProperty('--group-color', color);
      badge.style.removeProperty('background');
      badge.style.removeProperty('color');
    } else if (badge) {
      badge.remove();
    }
  } else {
    const nameCell = tile.querySelector('.lt-name');
    if (!nameCell) return;
    let badge = nameCell.querySelector('.grp-badge-list');
    if (g) {
      const color = GroupManager.getGroupColor(GroupManager.getGroupIndex(g.id));
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'grp-badge-list';
        nameCell.appendChild(badge);
      }
      badge.textContent = g.label;
      badge.style.setProperty('--group-color', color);
      badge.style.removeProperty('background');
      badge.style.removeProperty('color');
    } else if (badge) {
      badge.remove();
    }
  }
}

function syncAllGroupBadges() {
  for (const [path] of tileMap) syncGroupBadge(path);
  syncAllEventBadges();   // event ownership badges follow every group/ownership change
  _renderSessionStrip();
  _notifyCommandLayer();
}

/**
 * PERF — O(1) single-tile update via tileMap, mirrors syncGroupBadge exactly.
 * Tag Refinement's incremental counterpart to the badge HTML baked into
 * buildIconTilesHtml/buildListRowsHtml at initial render time.
 */
function syncRefinementBadge(path) {
  const tile = tileMap.get(path);
  if (!tile) return;
  const state = _refinementBadgeState(path); // null | 'refined' | 'none'

  if (viewMode === 'icon') {
    let badge = tile.querySelector('.file-refine-badge');
    if (state) {
      if (!badge) {
        badge = document.createElement('div');
        const metaRight = tile.querySelector('.file-meta-right');
        (metaRight || tile).appendChild(badge);
      }
      badge.className = `file-refine-badge rb-${state}`;
      badge.textContent = state === 'refined' ? '✓' : '∅';
      badge.title = state === 'refined' ? 'Refined tags' : 'No refinable tags';
    } else if (badge) {
      badge.remove();
    }
  } else {
    const nameCell = tile.querySelector('.lt-name');
    if (!nameCell) return;
    let badge = nameCell.querySelector('.rb-badge-list');
    if (state) {
      if (!badge) {
        badge = document.createElement('span');
        nameCell.appendChild(badge);
      }
      badge.className = `rb-badge-list rb-${state}`;
      badge.textContent = state === 'refined' ? '✓' : '∅';
      badge.title = state === 'refined' ? 'Refined tags' : 'No refinable tags';
    } else if (badge) {
      badge.remove();
    }
  }
}

/** PERF — Bulk sync using tileMap.values(), mirrors syncAllGroupBadges. */
function syncAllRefinementBadges() {
  for (const [path] of tileMap) syncRefinementBadge(path);
}

// ── Portal dropdown (sub-event assignment) ────────────────────────────────

const Dropdown = (() => {
  let _menu = null;
  let _gid  = null;

  function close() {
    if (_menu) { _menu.remove(); _menu = null; _gid = null; }
  }

  function isOpen(gid) { return _gid === gid; }

  function open({ trigger, gid, items, groupColor, onSelect }) {
    close();
    const root = document.getElementById('dropdown-root');
    if (!root) return;

    const rect       = trigger.getBoundingClientRect();
    const menuWidth  = Math.max(rect.width, 180);
    const approxH    = items.length * 34 + 52; // items + clear row + padding

    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Vertical: prefer below, flip above if it clips
    let top = rect.bottom + 6;
    if (top + approxH > vh - 8) top = Math.max(8, rect.top - approxH - 6);

    // Horizontal: clamp to viewport
    let left = rect.left;
    if (left + menuWidth > vw - 8) left = Math.max(8, vw - menuWidth - 8);

    const menu = document.createElement('div');
    menu.className = 'gc-dropdown';
    menu.style.cssText = `top:${top}px;left:${left}px;width:${menuWidth}px;--group-color:${groupColor};`;

    // Clear option at top
    const clearEl = document.createElement('div');
    clearEl.className = 'gc-dropdown-item gc-dropdown-clear';
    clearEl.textContent = '— clear —';
    menu.appendChild(clearEl);

    items.forEach(item => {
      const el = document.createElement('div');
      const classes = ['gc-dropdown-item'];
      if (item.disabled) classes.push('disabled');
      if (item.current)  classes.push('current');
      el.className = classes.join(' ');
      el.dataset.value = item.value;
      el.textContent   = item.label;
      menu.appendChild(el);
    });

    menu.addEventListener('click', e => {
      const item = e.target.closest('.gc-dropdown-item');
      if (!item || item.classList.contains('disabled')) return;
      const value = item.classList.contains('gc-dropdown-clear') ? '' : (item.dataset.value ?? '');
      close();
      onSelect(value);
    });

    root.appendChild(menu);
    _menu = menu;
    _gid  = gid;
  }

  // Outside-click dismissal (skip triggers — let trigger handler manage toggle)
  document.addEventListener('click', e => {
    if (_menu && !_menu.contains(e.target) && !e.target.closest('.gc-sub-trigger') && !e.target.closest('.gc-meta-trigger')) close();
  });

  // Scroll repositions trigger but not the fixed menu, so close
  document.addEventListener('scroll', close, true);

  // Keyboard dismiss
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && _menu) close(); });

  return { open, close, isOpen };
})();

// ── Multi-select keyword picker for metadata grouping mode ────────────────────
const MetaPicker = (() => {
  let _menu    = null;
  let _gid     = null;
  let _onClose = null;

  function _teardown() {
    if (_menu) { _menu.remove(); _menu = null; }
    _gid = null;
  }

  function closeQuiet() {
    _onClose = null;
    _teardown();
  }

  function close() {
    const cb = _onClose;
    _onClose = null;
    _teardown();
    if (cb) cb();
  }

  function isOpen(gid) { return _gid === gid; }

  function open({ trigger, gid, tags, currentTags, groupColor, onChange, onClose }) {
    closeQuiet();
    const root = document.getElementById('dropdown-root');
    if (!root) return;

    _gid     = gid;
    _onClose = onClose || null;

    const rect      = trigger.getBoundingClientRect();
    const menuWidth = Math.max(rect.width, 200);
    const approxH   = (tags.length + 1) * 34 + 16;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let top  = rect.bottom + 6;
    if (top + approxH > vh - 8) top = Math.max(8, rect.top - approxH - 6);
    let left = rect.left;
    if (left + menuWidth > vw - 8) left = Math.max(8, vw - menuWidth - 8);

    // Mutable set of selected tags; preserves order via tags array on commit
    let selected = new Set(Array.isArray(currentTags) ? currentTags : []);

    const menu = document.createElement('div');
    menu.className = 'gc-dropdown';
    menu.style.cssText = `top:${top}px;left:${left}px;width:${menuWidth}px;--group-color:${groupColor};`;

    function _render() {
      menu.innerHTML = '';

      // "No event keyword" — acts as clear-all, marked current when nothing selected
      const clearEl = document.createElement('div');
      clearEl.className = 'gc-dropdown-item gc-dropdown-clear' + (selected.size === 0 ? ' current' : '');
      clearEl.textContent = 'No event keyword';
      clearEl.addEventListener('click', () => {
        selected.clear();
        onChange([]);
        _render();
      });
      menu.appendChild(clearEl);

      tags.forEach(tag => {
        const el      = document.createElement('div');
        const checked = selected.has(tag);
        el.className  = 'gc-dropdown-item' + (checked ? ' current' : '');
        el.textContent = tag;
        el.addEventListener('click', () => {
          if (selected.has(tag)) selected.delete(tag);
          else selected.add(tag);
          // Deliver tags in their original declaration order
          const ordered = tags.filter(t => selected.has(t));
          onChange(ordered);
          _render();
        });
        menu.appendChild(el);
      });
    }

    _render();
    root.appendChild(menu);
    _menu = menu;
  }

  document.addEventListener('click', e => {
    if (_menu && !_menu.contains(e.target) && !e.target.closest('.gc-meta-trigger')) close();
  });
  document.addEventListener('scroll', close, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && _menu) close(); });

  return { open, close, closeQuiet, isOpen };
})();

// Updates the keyword trigger button and status badge in place (no full panel re-render).
function _updateMetaTriggerInPlace(gid, newTags) {
  const assigned = Array.isArray(newTags);
  const label    = assigned
    ? (newTags.length === 0 ? 'No event keyword' : newTags.join(' + '))
    : null;

  const btn = document.querySelector(`.gc-meta-trigger[data-gid="${gid}"]`);
  if (!btn) return;

  const valueSpan = btn.querySelector('.gc-sub-value');
  if (valueSpan) valueSpan.textContent = assigned ? label : '— select —';
  btn.classList.toggle('assigned', assigned);

  const area      = btn.closest('.gc-metatag-area');
  if (!area) return;
  const statusDiv = area.querySelector('.gc-status');
  if (!statusDiv) return;

  statusDiv.className = 'gc-status ' + (assigned ? 'ok' : 'warn');
  statusDiv.innerHTML = assigned
    ? `${SVG.check} ${_esc(label)}`
    : `${SVG.warn} Not assigned`;
}

/**
 * The ONE authoritative group→sub-event remap primitive (AI-FEAT MX Console
 * Phase 4C) — both the mouse-driven dropdown below and the console's
 * `group.setSubEvent` command call this exact function, never two parallel
 * copies of the same logic. Validates, then reproduces the real dropdown's
 * own side effects exactly:
 *   - a duplicate subEventId (already taken by a DIFFERENT group) is
 *     rejected — the dropdown has never allowed reaching this value either
 *     (a `disabled` item is unclickable, see the Dropdown click handler
 *     above), so this is the same rule enforced programmatically for a
 *     caller that has no "disabled" affordance of its own.
 *   - remapping a group that already has per-file tag refinements to a
 *     DIFFERENT component shows the real "clear refinements?" confirmation
 *     (`showClearRefinementsOnRemapModal`) on the computer screen and waits
 *     for it — exactly as a mouse click would, console-triggered or not.
 *     Only on confirmation does it clear the group's refinement contents
 *     (never its `uid`/identity) and apply the remap.
 * Returns true if the mapping was actually applied, false for any rejection
 * (unknown group, stale/unknown subEventId, duplicate, or the operator
 * cancelled the confirmation) — never throws.
 *
 * Calls _notifyCommandLayer() on a real change — the mouse-only dropdown
 * never needed to (nothing was watching), but the command layer's own
 * `groups`/`availableSubEvents` state must reflect a remap immediately
 * (brief §5: "ensure state updates are emitted when a group's sub-event
 * mapping changes"), same as every other state-mutating bridge primitive.
 * @param {number} groupId
 * @param {string|null} subEventId - a real id from EventCreator.getSubEventNames(), or '' /null to unmap.
 * @returns {Promise<boolean>}
 */
async function _setGroupSubEvent(groupId, subEventId) {
  const groups    = GroupManager.getGroups();
  const thisGroup = groups.find(g => g.id === groupId);
  if (!thisGroup) return false;

  const newSubEventId = (subEventId === '' || subEventId == null) ? null : String(subEventId);
  if (newSubEventId !== null) {
    const subNames = EventCreator.getSubEventNames();
    if (!subNames.some(s => s.id === newSubEventId)) return false; // stale/unknown id — never guessed at
    const takenByOther = groups.some(g => g.id !== groupId && g.subEventId === newSubEventId);
    if (takenByOther) return false; // same rule the dropdown's own `disabled` already enforces
  }

  const refCount = TagRefinementManager.groupRefinementCount(thisGroup.uid);
  if (refCount > 0 && newSubEventId !== thisGroup.subEventId) {
    // Changing the component invalidates any per-file refinements made against
    // the old component's tag vocabulary — never carry them across silently. The
    // group's uid (its identity) is untouched by a remap — only its refinement
    // CONTENTS are cleared.
    const proceed = await showClearRefinementsOnRemapModal(refCount);
    if (!proceed) return false;
    TagRefinementManager.clearGroup(thisGroup.uid);
    GroupManager.setSubEvent(groupId, newSubEventId);
    syncAllRefinementBadges();
    renderGroupPanel();
    _notifyCommandLayer();
    return true;
  }
  GroupManager.setSubEvent(groupId, newSubEventId);
  renderGroupPanel();
  _notifyCommandLayer();
  return true;
}

/**
 * Resolves which single group the console's `group.setSubEvent` command
 * should target, mirroring `_resolveRefinementTargetScope()`'s own already-
 * established "every selected file must resolve to the SAME group" rule
 * (brief §7, Option A) rather than inventing a second eligibility table.
 * Returns null — never a guess — when selection is empty, spans more than
 * one group, or includes an ungrouped file.
 * @returns {number|null}
 */
function _resolveTargetGroupForMapping() {
  if (selectedFiles.size === 0) return null;
  let targetGroup = undefined; // undefined = not yet seen; null = conflict/missing
  for (const p of selectedFiles) {
    const g = GroupManager.getGroupForFile(p);
    if (!g) { targetGroup = null; break; }
    if (targetGroup === undefined) targetGroup = g;
    else if (targetGroup.id !== g.id) { targetGroup = null; break; }
  }
  return targetGroup ? targetGroup.id : null;
}

// Delegated handler for all .gc-sub-trigger clicks (survives innerHTML rebuilds)
document.addEventListener('click', e => {
  const trigger = e.target.closest('.gc-sub-trigger[data-gid]');
  if (!trigger) return;

  const gid = Number(trigger.dataset.gid);

  if (Dropdown.isOpen(gid)) { Dropdown.close(); return; }

  const groups    = GroupManager.getGroups();
  const subNames  = EventCreator.getSubEventNames();
  const thisGroup = groups.find(g => g.id === gid);
  if (!thisGroup) return;

  const takenIds = new Set(
    groups.filter(g => g.id !== gid && g.subEventId).map(g => g.subEventId)
  );
  const groupIdx   = groups.findIndex(g => g.id === gid);
  const groupColor = GroupManager.getGroupColor(groupIdx);

  const items = subNames.map(s => ({
    value:    s.id,
    label:    s.name,
    current:  thisGroup.subEventId === s.id,
    disabled: takenIds.has(s.id),
  }));

  Dropdown.open({
    trigger,
    gid,
    items,
    groupColor,
    onSelect(value) {
      _setGroupSubEvent(gid, value);
    },
  });
});

// Delegated handler for .gc-meta-trigger clicks (metadata grouping mode)
document.addEventListener('click', e => {
  const trigger = e.target.closest('.gc-meta-trigger[data-gid]');
  if (!trigger) return;

  const gid = Number(trigger.dataset.gid);
  if (MetaPicker.isOpen(gid)) { MetaPicker.close(); return; }

  const groups    = GroupManager.getGroups();
  const thisGroup = groups.find(g => g.id === gid);
  if (!thisGroup) return;

  const metaTags   = _getMetaGroupingTags();
  const groupIdx   = groups.findIndex(g => g.id === gid);
  const groupColor = GroupManager.getGroupColor(groupIdx);

  MetaPicker.open({
    trigger,
    gid,
    tags:        metaTags,
    currentTags: thisGroup.metadataTags,
    groupColor,
    onChange(newTags) {
      GroupManager.setMetadataTags(gid, newTags);
      _updateMetaTriggerInPlace(gid, newTags);
    },
    onClose() {
      renderGroupPanel();
    },
  });
});

// ── Group panel renderer ───────────────────────────────────────────────────

// Returns the normalized, de-duplicated comma-split tags for the single active component.
function _getMetaGroupingTags() {
  const comps = EventCreator.getEventComps();
  if (comps.length !== 1) return [];
  const raw = (comps[0].eventTypes || [])
    .map(t => (typeof t === 'object' ? (t.label || '') : String(t)))
    .join(',')
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);
  const seen = new Set();
  return raw.filter(t => seen.has(t) ? false : (seen.add(t), true));
}

// True when: event mode, single-component, component has 2+ comma-split event tags.
function isMetadataGroupingMode() {
  if (importMode !== 'event') return false;
  return _getMetaGroupingTags().length > 1;
}

// Shows or hides the metadata grouping hint bar based on current mode and group state.
function _updateMetaGroupHint() {
  const hint = document.getElementById('metaGroupHint');
  if (!hint) return;
  if (isMetadataGroupingMode() && !GroupManager.hasGroups()) {
    hint.classList.add('visible');
  } else {
    hint.classList.remove('visible');
  }
}

/**
 * Exits Tag Refinement mode if its active group has disappeared, been remapped to an
 * ineligible (or no) component, or the whole workspace was reset — the safety net for
 * every invalidation path that doesn't already call TagRefinementManager.reset()/
 * clearGroup() directly (group removal, remap, event/drive/workspace reset all funnel
 * through renderGroupPanel(), so a single guard here covers all of them).
 */
function _syncRefinementModeValidity() {
  if (!TagRefinementManager.isActive()) return;
  const scope = _refinementScope();
  if (!scope || !TagRefinementManager.isEligible(scope.comp)) {
    TagRefinementManager.exit();
    _preRefineSelection = null;
    renderCurrentView();
  }
}

function renderGroupPanel() {
  // Ownership may have changed wherever the panel is re-rendered (⌘G, drag-drop, Remove group, event switch):
  // refresh the session strip AND the primary "Import N Assigned Files" action together, not only on selection changes.
  _syncSessionSelectionUI();
  Dropdown.close();        // close sub-event picker
  MetaPicker.closeQuiet(); // close keyword picker without triggering re-render

  const panel = document.getElementById('groupPanel');
  if (!panel) return;

  _syncRefinementModeValidity();
  _healRefinementChrome();
  _syncEventRefineControl();

  // Single-component Tag Refinement renders into this panel even though it is normally
  // hidden for single-component events and whenever no groups exist — there are no groups
  // in that mode. The metadata-grouping hint is irrelevant while refining, so drop it.
  if (TagRefinementManager.isEventScopeActive()) {
    document.getElementById('metaGroupHint')?.classList.remove('visible');
    panel.classList.add('visible');
    renderRefinementPanel();
    return;
  }

  _updateMetaGroupHint();

  const metaMode = isMetadataGroupingMode();

  if (!metaMode && (EventCreator.getActiveEventData()?.event?.components?.length ?? 0) <= 1) {
    panel.classList.remove('visible');
    panel.innerHTML = '';
    return;
  }

  if (!GroupManager.hasGroups()) {
    panel.classList.remove('visible');
    panel.innerHTML = '';
    return;
  }
  panel.classList.add('visible');

  if (TagRefinementManager.isActive()) {
    renderRefinementPanel();
    return;
  }

  const groups   = GroupManager.getGroups();
  const subNames = EventCreator.getSubEventNames();
  const metaTags = metaMode ? _getMetaGroupingTags() : [];

  // O(1) lookup for file metadata (name, modifiedAt) from the currently-loaded file list.
  const fileMetaMap = new Map((currentFiles || []).map(f => [f.path, f]));

  function _buildCardHtml(g, idx) {
    const color = GroupManager.getGroupColor(idx);

    // Selector section — sub-event for multi-component, metadata tag for metadata mode
    let selectorHtml = '';
    if (metaMode) {
      const assigned     = Array.isArray(g.metadataTags);
      const assignedLabel = assigned
        ? (g.metadataTags.length === 0 ? 'No event keyword' : g.metadataTags.join(' + '))
        : null;
      selectorHtml = `
        <div class="gc-metatag-area">
          <div class="gc-subevent-row">
            <span class="gp-sl">Keywords</span>
            <button class="gc-meta-trigger${assigned ? ' assigned' : ''}" data-gid="${g.id}" type="button">
              <span class="gc-sub-value">${assigned ? _esc(assignedLabel) : '— select —'}</span>
              <svg class="gc-sub-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
          <div class="gc-status ${assigned ? 'ok' : 'warn'}">
            ${assigned ? `${SVG.check} ${_esc(assignedLabel)}` : `${SVG.warn} Not assigned`}
          </div>
        </div>`;
    } else if (subNames.length > 0) {
      const mapped      = g.subEventId !== null;
      const mappedEnt   = mapped ? subNames.find(s => s.id === g.subEventId) : null;
      const mappedLabel = mapped ? (mappedEnt?.name ?? g.subEventId) : null;

      // Refine Tags is offered whenever the mapped component itself has at least one
      // refinable tag (Event Type or Additional Keyword) — per-component, decided solely
      // by TagRefinementManager.isEligible (the one authoritative rule).
      let refineHtml = '';
      if (mapped) {
        const comp = EventCreator.getEventComps().find(c => c.folderName === g.subEventId);
        if (TagRefinementManager.isEligible(comp)) {
          const summary  = TagRefinementManager.getSummary(g.uid, [...g.files]);
          const hasWork  = summary.refined > 0 || summary.noTags > 0;
          const label    = hasWork ? 'Review / Refine Tags' : 'Refine Tags';
          const counts   = hasWork
            ? `<div class="gc-refine-counts">${summary.default} default · ${summary.refined} refined · ${summary.noTags} no tags</div>`
            : '';
          refineHtml = `
            <div class="gc-refine-area">
              <button class="gc-refine-trigger" data-gid="${g.id}" type="button">${_esc(label)}</button>
              ${counts}
            </div>`;
        }
      }

      selectorHtml = `
        <div class="gc-subevent">
          <div class="gc-subevent-row">
            <span class="gp-sl">Sub-Event</span>
            <button class="gc-sub-trigger${mapped ? ' mapped' : ''}" data-gid="${g.id}" type="button">
              <span class="gc-sub-value">${mapped ? _esc(mappedLabel) : '— select —'}</span>
              <svg class="gc-sub-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
          <div class="gc-status ${mapped ? 'ok' : 'warn'}">
            ${mapped ? `${SVG.check} ${_esc(mappedLabel)}` : `${SVG.warn} Not mapped`}
          </div>
        </div>
        ${refineHtml}`;
    }

    // File rows
    const fileRowsHtml = g.files.size === 0
      ? '<div class="gc-empty">Drop files here or use ⌘G</div>'
      : [...g.files].map(p => {
          const meta   = fileMetaMap.get(p);
          const name   = p.split(/[/\\]/).pop();
          const dotIdx = name.lastIndexOf('.');
          const ext    = dotIdx >= 0 ? name.slice(dotIdx + 1).toUpperCase() : '';
          // EQI-3.2 hotfix: the capture time (never the filesystem time); blank until read.
          const time   = meta && meta.capture && meta.capture.status === 'dated'
            ? CaptureTime.label(meta).split(', ').pop()
            : '';
          return `<div class="gc-file-row">
            <span class="gc-file-name" title="${_esc(p)}">${_esc(name)}</span>
            ${ext  ? `<span class="gc-file-format">${_esc(ext)}</span>`  : ''}
            ${time ? `<span class="gc-file-time">${_esc(time)}</span>`   : ''}
          </div>`;
        }).join('');

    return `
      <div class="group-card" data-gid="${g.id}" style="--group-color:${color}">
        <div class="gc-header">
          <span class="gc-label">${_esc(g.label)}</span>
          <span class="gc-count">${g.files.size} file${g.files.size !== 1 ? 's' : ''}</span>
        </div>
        ${selectorHtml}
        <div class="gc-file-list">${fileRowsHtml}</div>
        <div class="gc-footer">
          <button class="gc-remove-btn" data-gid="${g.id}">✕ Remove ${_esc(g.label)}</button>
        </div>
      </div>`;
  }

  const headerTitle    = metaMode ? 'Metadata Groups' : 'Groups';
  const subtitleHtml   = metaMode
    ? '<div class="gp-subtitle">Use groups to assign keywords to files. This will not change folder structure.</div>'
    : '';

  panel.innerHTML = `
    <div class="gp-header">${headerTitle}</div>
    ${subtitleHtml}
    <div class="gp-cards-container">
      ${groups.map((g, idx) => _buildCardHtml(g, idx)).join('')}
    </div>`;

  // Remove buttons. Refinement cleanup for the removed group happens via the workspace's
  // GroupManager.onGroupRemoved hook — wired once per event workspace at creation, in
  // importSession.js's _newInstances(), between the two CONCRETE manager instances (never
  // on the global facade here — a facade-level hook would be orphaned the first time
  // ImportSession rebinds to a different event; see the multi-event integration notes in
  // importSession.js). Fires for every removal route (this button AND auto-removal of an
  // emptied group elsewhere), so there is one place per workspace that can forget it, not
  // several call sites.
  panel.querySelectorAll('.gc-remove-btn[data-gid]').forEach(btn => {
    btn.addEventListener('click', () => {
      const gid = Number(btn.dataset.gid);
      GroupManager.removeGroup(gid);
      syncAllGroupBadges();
      syncAllRefinementBadges();
      renderGroupPanel();
    });
  });

}

// ── Tag Refinement mode ─────────────────────────────────────────────────────
// Conceptually: current media → scope → edit per-file metadata overrides. Reuses the
// existing media grid (renderFileArea via getVisibleFiles()) and selection infrastructure
// entirely — no second grid/selection implementation. ONE engine, TWO entry contexts:
//   • GROUP scope — multi-component events. A mapped group's "Refine Tags" button; the
//     grid is filtered to that group's files. Groups decide where a file PHYSICALLY goes.
//   • EVENT scope — single-component events. The footer "Refine Tags" button; the grid
//     shows the current visible/importable set. There are no groups here (the one
//     component is already the destination) and none is ever created, real or hidden.
// Either way, refinement decides only which refinable keywords a file receives — it never
// touches routing, folder naming, or the import action itself.

// Delegated handler for .gc-refine-trigger clicks (enter group-scope refinement). The
// button's data-gid is the group's DISPLAY id (for the DOM/lookup only) — refinement mode
// itself is entered and tracked by the group's STABLE uid, so it can never be retargeted
// by a later renumbering while active.
document.addEventListener('click', e => {
  const trigger = e.target.closest('.gc-refine-trigger[data-gid]');
  if (!trigger) return;
  const gid = Number(trigger.dataset.gid);
  const group = GroupManager.getGroups().find(g => g.id === gid);
  if (!group) return;
  _enterRefinementMode(group.uid);
});

// Footer "Refine Tags" (enter event-scope refinement — single-component events)
document.getElementById('refineTagsBtn')?.addEventListener('click', () => {
  if (_isEventRefineAvailable()) _enterRefinementMode(TagRefinementManager.EVENT_SCOPE);
});

/** The one component single-component Tag Refinement applies to, or null. */
function _eventRefineComponent() {
  if (importMode !== 'event' || EventCreator.getActiveEventData() === null) return null;
  const comps = EventCreator.getEventComps();
  return comps.length === 1 ? comps[0] : null;
}

/** Whether the footer Refine Tags control applies: single-component event whose component
 *  offers at least one refinable tag. Eligibility itself is TagRefinementManager.isEligible. */
function _isEventRefineAvailable() {
  const comp = _eventRefineComponent();
  return !!comp && TagRefinementManager.isEligible(comp);
}

// Membership Set for the event-scope file set, memoized on the identity of the underlying
// file array so selection clicks never rebuild it (currentFiles / currentFolderContext.files
// are replaced, not mutated, whenever the loaded set changes).
let _evScopeMemo = null;
function _eventScopePathSet() {
  const files = _getNormalVisibleFiles();
  if (_evScopeMemo && _evScopeMemo.files === files) return _evScopeMemo.set;
  const set = new Set(files.map(f => f.path));
  _evScopeMemo = { files, set };
  return set;
}

/**
 * Resolves the active refinement session into the one shape both entry contexts share,
 * or null when nothing is active or the scope is no longer valid.
 * @returns {null | {
 *   scopeId: number|string, isEvent: boolean, group: object|null, comp: object|undefined,
 *   isMulti: boolean, label: string, componentLabel: string, color: string,
 *   has: (path:string)=>boolean, paths: ()=>string[],
 * }}
 */
function _refinementScope() {
  if (!TagRefinementManager.isActive()) return null;
  const scopeId = TagRefinementManager.getActiveGroupId();

  if (TagRefinementManager.isEventScope(scopeId)) {
    const comp = _eventRefineComponent();
    if (!comp) return null;
    return {
      scopeId, isEvent: true, group: null, comp, isMulti: false,
      label: 'Current Event',
      componentLabel: EventCreator.getActiveEventData()?.event?.name || '—',
      color: 'var(--accent)',
      has: p => _eventScopePathSet().has(p),
      paths: () => _getNormalVisibleFiles().map(f => f.path),
    };
  }

  // scopeId is the group's STABLE uid (see _enterRefinementMode) — looking it up this
  // way, rather than by the mutable display `id`, is what makes this resolve to null
  // (not some unrelated survivor) once the refined group is actually gone: uids are
  // never reused, so a stale scopeId can never accidentally match a live group.
  const group = GroupManager.getGroups().find(g => g.uid === scopeId);
  if (!group) return null;
  const comps = EventCreator.getEventComps();
  return {
    scopeId, isEvent: false, group,
    comp: comps.find(c => c.folderName === group.subEventId),
    isMulti: comps.length > 1,
    label: group.label,
    componentLabel: group.subEventId || '—',
    color: GroupManager.getGroupColor(GroupManager.getGroupIndex(group.id)),
    has: p => group.files.has(p),
    paths: () => [...group.files],
  };
}

/**
 * Per-file "effective default" resolver for the panel: what the metadata pipeline
 * inherits for a file with NO override. Derived by the same shared function the resolver
 * itself uses (RefinableTags), so it can never drift from what is actually written.
 * Files in a legacy single-component metadata group (group.metadataTags / MetaPicker)
 * inherit that group's tags — the existing Tier 1 — and results are memoized per distinct
 * tag set, so this is O(distinct groups), not O(files).
 */
function _makeDefaultsResolver(scope) {
  const memo = new Map();
  const legacyMetaGroups = scope.isEvent && isMetadataGroupingMode();
  return (filePath) => {
    let explicitTags;
    let key = '';
    if (legacyMetaGroups) {
      const g = GroupManager.getGroupForFile(filePath);
      if (g && Array.isArray(g.metadataTags)) {
        explicitTags = g.metadataTags;
        key = g.metadataTags.join('\u0001') || '\u0002empty';
      }
    }
    let d = memo.get(key);
    if (!d) {
      d = RefinableTags.effectiveDefaults({ component: scope.comp, isMulti: scope.isMulti, explicitTags });
      memo.set(key, d);
    }
    return d;
  };
}

// Overrides made against an event's tags are only meaningful for those tags. If the
// component's refinable tags change while event-scope overrides exist (event edited, or
// reloaded from disk at import), the overrides could name tags that no longer exist and
// would be written as keywords — so they are cleared, with a notice, mirroring the group
// remap rule ("changing the component invalidates per-file refinements").
let _evRefineSig = null;
function _eventCompSignature(comp) {
  const a = RefinableTags.availableTags(comp);
  return JSON.stringify([a.eventTypes, a.additionalKeywords]);
}
function _pruneStaleEventRefinements() {
  const EV = TagRefinementManager.EVENT_SCOPE;
  if (TagRefinementManager.groupRefinementCount(EV) === 0) return false;
  const comp = _eventRefineComponent();
  if (comp && _evRefineSig === _eventCompSignature(comp)) return false;
  TagRefinementManager.clearGroup(EV);
  _evRefineSig = null;
  if (comp) showMessage('Tag refinements were cleared because this event’s tags changed.', 5000);
  return true;
}

// The operator's pending import selection, held while event-scope refinement repurposes
// the grid selection, and restored on Done so refinement never costs them their selection.
let _preRefineSelection = null;

function _enterRefinementMode(scopeId) {
  if (TagRefinementManager.isEventScope(scopeId)) {
    _pruneStaleEventRefinements();
    _preRefineSelection = new Set(selectedFiles);
  }
  TagRefinementManager.enter(scopeId);
  selectedFiles.clear();
  _selectionAnchor = null;
  renderCurrentView();
  syncAllRefinementBadges();
  renderGroupPanel();
  // None of the calls above are in the existing notify-hook chain (they're
  // view/badge rendering, not one of the shared sync functions already wired
  // — see docs/commandLayer.md "State-change subscription") — added here so
  // a command-layer subscriber (AI-FEAT MX Console Phase 3D) actually learns
  // when tagRefinement state changes, matching every other mutation path's
  // behavior.
  _notifyCommandLayer();
}

function _exitRefinementMode() {
  const wasEvent = TagRefinementManager.isEventScopeActive();
  TagRefinementManager.exit();
  selectedFiles.clear();
  _selectionAnchor = null;
  if (wasEvent && _preRefineSelection) {
    // Restore only files still in view (the loaded set may have changed while refining).
    const visible = new Set(_getNormalVisibleFiles().map(f => f.path));
    for (const path of _preRefineSelection) if (visible.has(path)) selectedFiles.add(path);
  }
  _preRefineSelection = null;
  renderCurrentView();
  renderGroupPanel();
  updateSelectionBar();
  _notifyCommandLayer(); // see the matching comment in _enterRefinementMode above
}

// Summary text memo — recomputed only when an override changed or the file array was replaced.
let _evSummaryMemo = null;

/**
 * Keeps the footer "Refine Tags" control (button + compact event-level summary) in sync.
 * Called from updateSelectionBar() (the one universal state hook) and renderGroupPanel();
 * DOM-only and O(1) unless overrides exist and something actually changed.
 */
function _syncEventRefineControl() {
  const area = document.getElementById('refineTagsArea');
  const btn = document.getElementById('refineTagsBtn');
  const sumEl = document.getElementById('refineTagsSummary');
  if (!area || !btn || !sumEl) return;

  // Hidden when not applicable, and while refining (the panel's Done button takes over).
  const show = _isEventRefineAvailable() && !TagRefinementManager.isEventScopeActive();
  area.classList.toggle('visible', show);
  if (!show) return;

  _pruneStaleEventRefinements();

  const EV = TagRefinementManager.EVENT_SCOPE;
  const files = _getNormalVisibleFiles();
  const hasOverrides = TagRefinementManager.groupRefinementCount(EV) > 0;
  btn.disabled = files.length === 0 || importRunning;
  btn.title = files.length === 0
    ? 'No files in view to refine'
    : 'Choose which Event Type / Additional Keyword tags each photo receives';
  btn.textContent = hasOverrides ? 'Review / Refine Tags' : 'Refine Tags';

  if (!hasOverrides) { sumEl.textContent = ''; return; }
  const rev = TagRefinementManager.getRevision();
  if (!_evSummaryMemo || _evSummaryMemo.rev !== rev || _evSummaryMemo.files !== files) {
    const sm = TagRefinementManager.getSummary(EV, files.map(f => f.path));
    _evSummaryMemo = { rev, files, text: `${sm.default} default · ${sm.refined} refined · ${sm.noTags} no tags` };
  }
  sumEl.textContent = _evSummaryMemo.text;
}

/**
 * Shows/hides/updates the persistent "Refining Tags · G3 · 24 files" banner above the
 * grid (outside #fileGrid's own scroll container, so it stays visible while the grid
 * scrolls). Fully derived from TagRefinementManager.isActive() each call — safe to
 * call unconditionally from renderCurrentView() rather than threading a call through
 * every entry/exit/force-exit site individually.
 */
function _updateRefinementBanner() {
  const banner = document.getElementById('refinementBanner');
  if (!banner) return;

  const scope = _refinementScope();
  if (!scope) { banner.style.display = 'none'; return; }

  const fileCount = scope.isEvent ? _getNormalVisibleFiles().length : scope.group.files.size;
  banner.style.setProperty('--group-color', scope.color);
  const textEl = document.getElementById('refinementBannerText');
  if (textEl) {
    const componentPart = (!scope.isEvent && scope.group.subEventId) ? ` · ${_esc(scope.group.subEventId)}` : '';
    textEl.innerHTML = `Refining Tags · <strong>${_esc(scope.label)}</strong>${componentPart} · ${fileCount} file${fileCount === 1 ? '' : 's'}`;
  }
  banner.style.display = 'flex';
}

// ── Command-layer primitives (AI-FEAT MX Console Phase 3D) ──────────────────
// Thin compositions over the primitives already defined above — no new
// eligibility/business rules, only "resolve the current selection/context
// into the same target a mouse click already resolves it to, then call the
// existing mutating function." See docs/commandLayer.md "Tag Refinement
// commands" for why `tagRefinement.applyToSelected` (the brief's original
// candidate) was deliberately NOT implemented verbatim: the real "Apply to
// Selected" button applies whichever tags are currently CHECKED in the
// panel's own checkboxes — an arbitrary, UI-held tag combination the console
// has no way to specify without inventing a tag-picking mechanism (exactly
// what "do NOT let the plugin construct its own tag sets" forbids). "Use All
// Component Tags" / "Reset Selected to Defaults" are the real, existing,
// parameter-free buttons that DO map cleanly — this is what
// `tagRefinement.useAllTags` / `tagRefinement.clearSelected` reuse.

/** Number of currently-selected files that fall inside the active refinement
 * scope — 0 when refinement isn't active. Shared by the command layer's
 * `check()`s and by `getTagRefinementCompact()` below, so both read the exact
 * same derivation, never two copies of it. */
function _refinementSelectedCount() {
  const scope = _refinementScope();
  return scope ? [...selectedFiles].filter(p => scope.has(p)).length : 0;
}

/**
 * Read-only: which scope `tagRefinement.open` would enter right now, or null
 * if none applies — mirrors `_enterRefinementMode`'s own two real entry
 * points (the footer single-component button, and a specific group's own
 * refine-trigger) without duplicating their eligibility rules a second time:
 *   - Already active → null ("open" never switches scopes out from under an
 *     in-progress session; close it first).
 *   - Single-component event, eligible → EVENT_SCOPE, same as the footer
 *     button — no selection required to ENTER (matches the footer button,
 *     which has no selection precondition either).
 *   - Multi-component: every currently selected file must resolve (via
 *     `GroupManager.getGroupForFile`, the same lookup `_makeDefaultsResolver`
 *     already uses) to the SAME group, and that group's mapped component
 *     must itself be refinement-eligible — exactly the group whose own
 *     `.gc-refine-trigger` the operator would otherwise have to click.
 *   - Empty selection, a selection spanning more than one group, a file with
 *     no group, or a group mapped to a non-eligible component → null.
 */
function _resolveRefinementTargetScope() {
  if (TagRefinementManager.isActive()) return null;
  if (_isEventRefineAvailable()) return TagRefinementManager.EVENT_SCOPE;
  if (selectedFiles.size === 0) return null;
  const comps = EventCreator.getEventComps();
  if (comps.length <= 1) return null; // single/no-component events are event-scope only
  let targetGroup = undefined; // undefined = not yet seen; null = conflict/missing
  for (const p of selectedFiles) {
    const g = GroupManager.getGroupForFile(p);
    if (!g) { targetGroup = null; break; }
    if (targetGroup === undefined) targetGroup = g;
    else if (targetGroup.uid !== g.uid) { targetGroup = null; break; }
  }
  if (!targetGroup) return null;
  const comp = comps.find(c => c.folderName === targetGroup.subEventId);
  if (!comp || !TagRefinementManager.isEligible(comp)) return null;
  return targetGroup.uid;
}

/** `tagRefinement.open`'s run(): enters the scope `_resolveRefinementTargetScope()`
 * resolves, exactly as if the operator had clicked the matching "Refine Tags"
 * button. Returns false (a normal no-op, not an error) when nothing resolves. */
function _openTagRefinementForSelection() {
  const target = _resolveRefinementTargetScope();
  if (target == null) return false;
  _enterRefinementMode(target);
  return true;
}

/** `tagRefinement.close`'s run(): the exact effect of the panel's own "Done
 * Refining" button. Returns false (normal no-op) when refinement isn't active. */
function _closeTagRefinement() {
  if (!TagRefinementManager.isActive()) return false;
  _exitRefinementMode();
  return true;
}

/**
 * Applies a mutation to the selection within the active refinement scope, then
 * performs the exact same post-mutation sync the panel's own buttons already
 * do (targeted badge sync, event-signature bookkeeping, panel re-render if
 * still open). `renderRefinementPanel()`'s own Apply/Use All/Use None/Reset
 * button handlers call this too (see below) — a mouse click and a
 * command-driven call go through byte-identical code from here on, never two
 * parallel implementations.
 * @param {(sel: string[], scope: object) => void} mutateFn
 * @returns {number} files touched — 0 is a normal no-op (not active, or
 *   nothing selected within the active scope), never an error.
 */
function _applyRefinementOverride(mutateFn) {
  const scope = _refinementScope();
  if (!scope) return 0;
  const sel = [...selectedFiles].filter(p => scope.has(p));
  if (sel.length === 0) return 0;
  mutateFn(sel, scope);
  if (scope.isEvent) _evRefineSig = _eventCompSignature(scope.comp);
  for (const p of sel) syncRefinementBadge(p);
  if (TagRefinementManager.isActive()) renderRefinementPanel();
  _notifyCommandLayer(); // tagRefinement.status may have changed — see _enterRefinementMode's comment
  return sel.length;
}

/** `tagRefinement.useAllTags`'s run(): the exact effect of "Use All Component
 * Tags" (`#rpAllBtn`) — every available Event Type/Additional Keyword applied
 * to the current selection-within-scope. */
function _applyAllTagsToRefinementSelection() {
  const scope = _refinementScope();
  if (!scope) return 0;
  const { eventTypes, additionalKeywords } = RefinableTags.availableTags(scope.comp);
  return _applyRefinementOverride((sel, sc) => {
    TagRefinementManager.setOverride(sc.scopeId, sel, { eventTypes, additionalKeywords });
  });
}

/** `tagRefinement.clearSelected`'s run(): the exact effect of "Reset Selected
 * to Defaults" (`#rpResetBtn`) — reverts to inheriting the mapped component's
 * defaults (NOT the same as applying every tag — see tagRefinementManager.js's
 * own tri-state-semantics comment). */
function _resetRefinementSelectionToDefault() {
  return _applyRefinementOverride((sel, sc) => {
    TagRefinementManager.resetToDefault(sc.scopeId, sel);
  });
}

/** Builds one selectable tag chip for the refinement panel. */
function _rpChipHtml(category, label) {
  // No `checked` here — actual per-tag state (checked/unchecked/indeterminate) is
  // applied after render by _applyChipStates(), driven by TagRefinementManager
  // .getSelectionState() rather than a hardcoded default. This is what makes the
  // panel reflect the truth of the current selection instead of always showing
  // "everything checked".
  return `<label class="rp-chip">
    <input type="checkbox" data-cat="${category}" value="${_esc(label)}">
    <span>${_esc(label)}</span>
  </label>`;
}

/** Applies computed checked/indeterminate state to existing chip checkboxes in-place
 * (no innerHTML rebuild) — matched by category+value read off each checkbox itself,
 * never by embedding the label into a CSS selector. */
function _applyChipStates(panel, selState) {
  const apply = (category) => {
    const map = (selState && selState[category]) || {};
    panel.querySelectorAll(`input[data-cat="${category}"]`).forEach(cb => {
      const st = map[cb.value];
      cb.checked = st === 'checked';
      cb.indeterminate = st === 'indeterminate';
    });
  };
  apply('eventTypes');
  apply('additionalKeywords');
}

/** Short human label for the current selection's refinement status, or null when empty. */
function _rpStatusLabel(selState) {
  switch (selState.status) {
    case 'default': return 'Default';
    case 'none':     return 'No Tags';
    case 'refined': {
      const tags = [...(selState.sampleOverride?.eventTypes || []), ...(selState.sampleOverride?.additionalKeywords || [])];
      return tags.length ? `Refined: ${tags.join(', ')}` : 'Refined';
    }
    case 'mixed': return 'Mixed';
    default: return null; // 'empty'
  }
}

// Tracks whether the operator has intentionally changed the desired tag combination
// (toggled a chip) since the current selection was last (re)computed. Only relevant
// for a MIXED selection — a uniform selection's checkboxes already represent real,
// applicable state, so Apply stays available immediately as before. Reset to false
// on every full panel render and every selection change (_syncRefinementSelectedCount)
// — merely selecting mixed files must never leave Apply already enabled.
let _rpDirty = false;

/** Whether "Apply to Selected" should be disabled: no selection, or a mixed selection
 * the operator hasn't intentionally touched yet (checkboxes would otherwise read as
 * unchecked-by-default and silently collapse the heterogeneous selection). */
function _rpApplyBlocked(selCount, selState) {
  return selCount === 0 || (selState.status === 'mixed' && !_rpDirty);
}

// ── Hardware-addressable draft (AI-FEAT MX Console Phase 3E) ────────────────
// Promotes the panel's draft from "implicit, held only in the DOM checkboxes'
// native .checked state, read at Apply-click time via a DOM query" into an
// explicit object both the real chip's own `change` handler AND
// tagRefinement.setTagState write to — the same primitive, not two. See
// docs/commandLayer.md "Tag Refinement — dynamic tag state (Phase 3E)".
//
// null = clean (mirrors !_rpDirty exactly — no explicit per-tag choice made
// since the last full render/reset). Once dirty, holds the FULL per-category
// checked Set, lazily seeded from the current computed baseline the first
// time any tag is touched, so changing one tag never silently resets the
// others — the same behavior an untouched checkbox already has for free.
let _rpDraft = null;

/** The baseline checked-label Set for one category BEFORE any explicit draft
 * edit — exactly what _applyChipStates would paint on a fresh render: every
 * tag whose computed state is 'checked' (never 'indeterminate' — an
 * untouched mixed tag defaults to unchecked, same as a checkbox that was
 * never ticked). */
function _refinementBaselineChecked(selState, category) {
  const map = selState[category] || {};
  return new Set(Object.keys(map).filter((label) => map[label] === 'checked'));
}

/** The EFFECTIVE checked-label Set for one category right now — the draft's
 * set once dirty, else the live computed baseline. This is what BOTH the
 * real Apply button and tagRefinement.applyToSelected commit, and what
 * getTagRefinementCompact() reports per tag — one function, two callers. */
function _refinementEffectiveChecked(selState, category) {
  if (_rpDraft) return _rpDraft[category];
  return _refinementBaselineChecked(selState, category);
}

/** Draft-aware per-tag display state — 'checked'/'unchecked' from the draft
 * once dirty (never 'indeterminate' once touched: a native checkbox always
 * resolves indeterminate to a definite value on click, never cycles through
 * "mixed" as a settable state), else the live computed selState value
 * (which MAY be 'indeterminate' for an untouched mixed tag). */
function _refinementTagDisplayState(selState, category, label) {
  if (_rpDraft) return _rpDraft[category].has(label) ? 'checked' : 'unchecked';
  return (selState[category] && selState[category][label]) || 'unchecked';
}

/**
 * Sets one tag's desired state in the draft — the shared primitive BOTH the
 * real chip's `change` handler and `tagRefinement.setTagState` call.
 * Validates the tag against the CURRENT scope's real available tags fresh
 * on every call (never trusts a previously-sent list) — rejects an
 * arbitrary/stale/wrong-category tag without mutating anything, satisfying
 * "no arbitrary metadata keywords, no stale tag IDs" without a second
 * allow-list anywhere.
 * @returns {boolean} true if applied, false if rejected (unknown/stale tag,
 *   no active refinement session, or no selection in scope).
 */
function _setRefinementDraftTag(category, label, checked) {
  if (category !== 'eventTypes' && category !== 'additionalKeywords') return false;
  const scope = _refinementScope();
  if (!scope) return false;
  const selPaths = [...selectedFiles].filter((p) => scope.has(p));
  if (selPaths.length === 0) return false;
  const { eventTypes: etLabels, additionalKeywords: akLabels } = RefinableTags.availableTags(scope.comp);
  const validLabels = category === 'eventTypes' ? etLabels : akLabels;
  if (!validLabels.includes(label)) return false; // unknown/stale/wrong-category — rejected, nothing mutated

  if (!_rpDraft) {
    const selState = TagRefinementManager.getSelectionState(scope.scopeId, selPaths, etLabels, akLabels, _makeDefaultsResolver(scope));
    _rpDraft = {
      eventTypes: _refinementBaselineChecked(selState, 'eventTypes'),
      additionalKeywords: _refinementBaselineChecked(selState, 'additionalKeywords'),
    };
  }
  if (checked) _rpDraft[category].add(label); else _rpDraft[category].delete(label);
  _rpDirty = true;

  // Keep an open panel visually in sync too — a hardware press should be
  // immediately visible if the operator also has the panel open. Matches
  // by .value rather than a CSS attribute-selector to avoid any escaping
  // concern with the label string.
  const panel = document.getElementById('groupPanel');
  if (panel) {
    const cb = [...panel.querySelectorAll(`input[data-cat="${category}"]`)].find((el) => el.value === label);
    if (cb) { cb.checked = checked; cb.indeterminate = false; }
  }
  const applyBtn = document.getElementById('rpApplyBtn');
  if (applyBtn) applyBtn.disabled = false;
  const hint = document.getElementById('rpMixedHint');
  if (hint) hint.hidden = true;

  _notifyCommandLayer();
  return true;
}

/** Parses a composite tagId ("eventTypes:Waaz") into {category,label} and
 * applies via _setRefinementDraftTag — the one place this format is parsed.
 * A malformed id (no ':' separator, or not a string) is rejected the same
 * way an unknown label is: no mutation, false returned. */
function _setRefinementTagStateFromId(tagId, checked) {
  if (typeof tagId !== 'string') return false;
  const sep = tagId.indexOf(':');
  if (sep <= 0) return false;
  return _setRefinementDraftTag(tagId.slice(0, sep), tagId.slice(sep + 1), checked);
}

/** tagRefinement.applyToSelected's run(): commits the EFFECTIVE (draft-aware)
 * tag state to the real TagRefinementManager — exactly what the panel's own
 * Apply button does (see its refactored click handler below), now shared so
 * a mouse click and a command-driven call use the identical commit path. */
function _applyEffectiveRefinementToSelection() {
  const scope = _refinementScope();
  if (!scope) return 0;
  const selPaths = [...selectedFiles].filter((p) => scope.has(p));
  if (selPaths.length === 0) return 0;
  const { eventTypes: etLabels, additionalKeywords: akLabels } = RefinableTags.availableTags(scope.comp);
  const selState = TagRefinementManager.getSelectionState(scope.scopeId, selPaths, etLabels, akLabels, _makeDefaultsResolver(scope));
  const eventTypes = [..._refinementEffectiveChecked(selState, 'eventTypes')];
  const additionalKeywords = [..._refinementEffectiveChecked(selState, 'additionalKeywords')];
  return _applyRefinementOverride((sel, sc) => {
    TagRefinementManager.setOverride(sc.scopeId, sel, { eventTypes, additionalKeywords });
  });
}

/** `tagRefinement.applyToSelected`'s check(): mirrors the real Apply
 * button's own disabled-state rule EXACTLY (`_rpApplyBlocked`) — not a
 * second approximation of it. */
function _isRefinementApplyBlocked() {
  const scope = _refinementScope();
  if (!scope) return true;
  const selPaths = [...selectedFiles].filter((p) => scope.has(p));
  const { eventTypes: etLabels, additionalKeywords: akLabels } = RefinableTags.availableTags(scope.comp);
  const selState = TagRefinementManager.getSelectionState(scope.scopeId, selPaths, etLabels, akLabels, _makeDefaultsResolver(scope));
  return _rpApplyBlocked(selPaths.length, selState);
}

function renderRefinementPanel() {
  const panel = document.getElementById('groupPanel');
  if (!panel) return;

  const scope = _refinementScope();
  if (!scope || !TagRefinementManager.isEligible(scope.comp)) {
    TagRefinementManager.exit();
    _preRefineSelection = null;
    renderCurrentView();
    renderGroupPanel();
    return;
  }

  // AVAILABLE tags (the chips offered) vs DEFAULT tags (what an untouched file actually
  // inherits from the pipeline) are separate concepts — see renderer/refinableTags.js.
  const { eventTypes: eventTypeLabels, additionalKeywords: additionalKeywordLabels } = RefinableTags.availableTags(scope.comp);
  const defaultsFor = _makeDefaultsResolver(scope);

  const scopeFilePaths = scope.paths();
  const summary = TagRefinementManager.getSummary(scope.scopeId, scopeFilePaths);
  const selPaths = [...selectedFiles].filter(p => scope.has(p));
  const selCount = selPaths.length;
  const selState = TagRefinementManager.getSelectionState(scope.scopeId, selPaths, eventTypeLabels, additionalKeywordLabels, defaultsFor);
  const statusLabel = _rpStatusLabel(selState);

  // Fresh selection/render → no intentional edit has happened yet.
  _rpDirty = false;
  _rpDraft = null; // discard any pending hardware/mouse draft — this render IS the new baseline
  const applyBlocked = _rpApplyBlocked(selCount, selState);
  const showMixedHint = selCount > 0 && selState.status === 'mixed' && !_rpDirty;

  // Single-component event with 2+ Event Types: every type is offered, but the pipeline
  // deliberately inherits none for an untouched photo. Say so, so an unticked chip is never
  // mistaken for "missing" — ticking it is the operator's explicit assignment.
  const ambiguousTypes = scope.isEvent && eventTypeLabels.length > 1
    && RefinableTags.effectiveDefaults({ component: scope.comp, isMulti: false }).eventTypes.length === 0;

  panel.innerHTML = `
    <div class="gp-header">Refining Tags · ${_esc(scope.label)}</div>
    <div class="rp-context" style="--group-color:${scope.color}">
      <div class="rp-group-label">${_esc(scope.label)}</div>
      <div class="rp-component-label">${scope.isEvent ? 'Event' : 'Component'}: ${_esc(scope.componentLabel)}</div>
      <div class="rp-file-count">${scopeFilePaths.length} file${scopeFilePaths.length === 1 ? '' : 's'}</div>
    </div>
    ${eventTypeLabels.length ? `
      <div class="rp-section">
        <div class="rp-section-title">Event Types</div>
        <div class="rp-chip-list">${eventTypeLabels.map(l => _rpChipHtml('eventTypes', l)).join('')}</div>
        ${ambiguousTypes ? '<div class="rp-note">Untouched photos get no Event Type here (several types, so it is ambiguous). Tick a type to assign it to the selected photos.</div>' : ''}
      </div>` : ''}
    ${additionalKeywordLabels.length ? `
      <div class="rp-section">
        <div class="rp-section-title">Additional Keywords</div>
        <div class="rp-chip-list">${additionalKeywordLabels.map(l => _rpChipHtml('additionalKeywords', l)).join('')}</div>
      </div>` : ''}
    <div class="rp-selected-count" id="rpSelectedCount">Selected: ${selCount} file${selCount === 1 ? '' : 's'}${statusLabel ? ` <span class="rp-status rp-status-${selState.status}" id="rpSelectionStatus">${_esc(statusLabel)}</span>` : ''}</div>
    <div class="rp-actions">
      <button id="rpApplyBtn" class="rp-btn rp-btn-primary" type="button" ${applyBlocked ? 'disabled' : ''}>Apply to Selected</button>
      <div class="rp-mixed-hint" id="rpMixedHint" ${showMixedHint ? '' : 'hidden'}>Choose tags to apply to this mixed selection</div>
      <button id="rpAllBtn"   class="rp-btn" type="button" ${selCount === 0 ? 'disabled' : ''}>Use All Component Tags</button>
      <button id="rpNoneBtn"  class="rp-btn" type="button" ${selCount === 0 ? 'disabled' : ''}>Use No Refinable Tags</button>
      <button id="rpResetBtn" class="rp-btn" type="button" ${selCount === 0 ? 'disabled' : ''}>Reset Selected to Defaults</button>
    </div>
    <div class="rp-summary">
      <span>${summary.total} file${summary.total === 1 ? '' : 's'}</span>
      <span>${summary.default} default</span>
      <span>${summary.refined} refined</span>
      <span>${summary.noTags} no tags</span>
    </div>
    <button id="rpDoneBtn" class="rp-done-btn" type="button">Done Refining</button>`;

  _applyChipStates(panel, selState);

  // Handlers resolve the scope FRESH each time rather than closing over this render's
  // scope: the selection (and even the file set) keeps changing after this render via the
  // lightweight _syncRefinementSelectedCount() path, which never re-renders the panel.
  // All four delegate to the module-level _applyRefinementOverride() (see above) — the
  // same function the command layer's tagRefinement.useAllTags/clearSelected reuse, so a
  // mouse click and a command-driven call are never two separate implementations.

  // Phase 3E: delegates to _applyEffectiveRefinementToSelection() — the
  // SAME effective (draft-aware) tag state tagRefinement.applyToSelected
  // commits, rather than this handler owning its own separate DOM-checkbox
  // read. A mouse click and a command-driven call are now identical from
  // here on, including when the "effective" state came from a hardware
  // tagRefinement.setTagState press rather than a chip click.
  panel.querySelector('#rpApplyBtn')?.addEventListener('click', () => {
    _applyEffectiveRefinementToSelection();
  });

  panel.querySelector('#rpAllBtn')?.addEventListener('click', () => {
    _applyRefinementOverride((sel, sc) => {
      TagRefinementManager.setOverride(sc.scopeId, sel, {
        eventTypes: [...eventTypeLabels],
        additionalKeywords: [...additionalKeywordLabels],
      });
    });
  });

  panel.querySelector('#rpNoneBtn')?.addEventListener('click', () => {
    _applyRefinementOverride((sel, sc) => {
      TagRefinementManager.setOverride(sc.scopeId, sel, { eventTypes: [], additionalKeywords: [] });
    });
  });

  panel.querySelector('#rpResetBtn')?.addEventListener('click', () => {
    _applyRefinementOverride((sel, sc) => {
      TagRefinementManager.resetToDefault(sc.scopeId, sel);
    });
  });

  panel.querySelector('#rpDoneBtn')?.addEventListener('click', () => {
    _exitRefinementMode();
  });
}

// Only an explicit operator interaction with a chip establishes intent — this never
// fires from _applyChipStates() (that sets .checked/.indeterminate directly, which does
// not dispatch 'change'), only from a real click/keyboard toggle.
//
// Registered ONCE on the persistent #groupPanel element (its innerHTML is rebuilt on every
// render, the element itself is not) and resolves the live scope/selection at event time.
// The previous per-render registration stacked one extra listener per render; and a count
// captured at render time (frequently 0, from the moment refinement mode was entered
// before anything was selected) would silently block this handler forever.
//
// Phase 3E: delegates entirely to _setRefinementDraftTag() — the SAME
// primitive tagRefinement.setTagState calls — rather than owning its own
// separate "enable Apply / hide hint" logic. A mouse click and a
// command-driven press now write to the identical draft object.
document.getElementById('groupPanel')?.addEventListener('change', e => {
  if (!e.target.matches('input[data-cat]')) return;
  _setRefinementDraftTag(e.target.dataset.cat, e.target.value, e.target.checked);
});

// ── Context menu (right-click on tile) ────────────────────────────────────

function _hideCtxMenu() {
  document.getElementById('groupCtxMenu').style.display = 'none';
}

document.getElementById('fileGrid').addEventListener('contextmenu', e => {
  const tile = e.target.closest('[data-path]');
  if (!tile) return;
  e.preventDefault();

  const path = tile.dataset.path;

  // Normalize selection: right-clicking outside current selection resets it
  if (!selectedFiles.has(path)) {
    selectedFiles.clear();
    selectedFiles.add(path);
    syncAllTiles();
    updateSelectionBar();
  }

  _showCtxMenu(e.clientX, e.clientY, path);
});

function _showCtxMenu(x, y, anchorPath) {
  if ((EventCreator.getActiveEventData()?.event?.components?.length ?? 0) <= 1 && !isMetadataGroupingMode()) return;
  const menu    = document.getElementById('groupCtxMenu');
  const groups  = GroupManager.getGroups();
  const curGrp  = GroupManager.getGroupForFile(anchorPath);
  const selCount = selectedFiles.size;

  let html = `<div class="ctx-section">Assign ${selCount > 1 ? selCount + ' files' : 'to'} Group</div>`;

  groups.forEach((g, idx) => {
    const color = GroupManager.getGroupColor(idx);
    const act   = curGrp && curGrp.id === g.id;
    html += `<div class="ctx-item${act ? ' ctx-item-active' : ''}" data-action="assign" data-gid="${g.id}">
      <span class="ctx-dot" style="background:${color}"></span>
      ${_esc(g.label)} <span class="ctx-count">${g.files.size} file${g.files.size !== 1 ? 's' : ''}</span>
    </div>`;
  });

  html += `<div class="ctx-item ctx-item-new" data-action="new">
    <span class="ctx-dot-new">+</span> New Group
  </div>`;

  if (curGrp) {
    html += `<div class="ctx-sep"></div>
    <div class="ctx-item ctx-item-danger" data-action="unassign">Remove from ${_esc(curGrp.label)}</div>`;
  }

  menu.innerHTML = html;

  // Position (keep inside viewport)
  menu.style.display = 'block';
  const mw = menu.offsetWidth  || 220;
  const mh = menu.offsetHeight || 160;
  menu.style.left = (x + mw > window.innerWidth  ? window.innerWidth  - mw - 8 : x) + 'px';
  menu.style.top  = (y + mh > window.innerHeight ? window.innerHeight - mh - 8 : y) + 'px';

  menu.querySelectorAll('.ctx-item[data-action]').forEach(item => {
    item.addEventListener('click', () => {
      if (item.dataset.action === 'assign') {
        _assignSelectionToGroup(Number(item.dataset.gid));
      } else if (item.dataset.action === 'new') {
        _assignSelectionToGroup(null);
      } else if (item.dataset.action === 'unassign') {
        _unassignSelectionFromGroup();
      }
      _hideCtxMenu();
    });
  });
}

// ── Group assignment primitives — shared by the context menu above, the
// Cmd+G digit chord below, and renderer/commandManager.js's group.assign /
// group.unassign commands. All three operate on the import screen's
// `selectedFiles` (GroupManager assignment is import-screen-only; QMZ has
// no grouping concept) and always perform the same production side effects
// every existing call site already did identically before this extraction:
// clearing per-file Tag Refinement for the moved files (a file moving
// between groups, or out, belonged to its old component's tag vocabulary —
// see the comment on TagRefinementManager.clearFiles' call below), the
// GroupManager mutation itself, and the group + refinement badge/panel
// re-sync. Neither clears the selection nor shows a toast — those remain
// caller-specific UX choices (see the Cmd+G chord handler below, which also
// layers its own Multi-Event Import claim-tracking around the call).
// ──────────────────────────────────────────────────────────────────────────

/**
 * Assigns the current selection to a group.
 * @param {number|null} groupId  Existing group's id, or null/omitted to
 *   always create a new group. If groupId is given but no such group
 *   currently exists, a new group is created instead — mirrors the
 *   existing Cmd+G digit-chord behavior (GroupManager.createGroup() always
 *   allocates the next sequential id, which may not equal groupId).
 * @returns {number|null} the id files were assigned to, or null if there
 *   was no selection to assign.
 */
function _assignSelectionToGroup(groupId) {
  if (selectedFiles.size === 0) return null;
  const paths = [...selectedFiles];
  // A file moving between groups (or out of a group entirely) leaves behind any
  // per-file refinement — it belonged to the old component's tag vocabulary. No-op
  // for files that had none. (Cross-event reassignment's own refinement clear —
  // for the LOSING event's workspace — happens separately, inside GroupManager
  // .assignFiles' onClaim hook -> ImportSession's _claim(); this clears the
  // CURRENT/claiming event's own local refinement state for a same-event move.)
  TagRefinementManager.clearFiles(paths);
  const existing = groupId != null ? GroupManager.getGroups().find(x => x.id === groupId) : null;
  const gid = existing ? existing.id : GroupManager.createGroup();
  GroupManager.assignFiles(paths, gid);
  syncAllGroupBadges();
  syncAllRefinementBadges();
  renderGroupPanel();
  return gid;
}

/** Removes the current selection from whatever group(s) it belongs to.
 * @returns {boolean} false if there was no selection to unassign. */
function _unassignSelectionFromGroup() {
  if (selectedFiles.size === 0) return false;
  const paths = [...selectedFiles];
  TagRefinementManager.clearFiles(paths);
  GroupManager.unassignFiles(paths);
  syncAllGroupBadges();
  syncAllRefinementBadges();
  renderGroupPanel();
  return true;
}

// Dismiss context menu on click outside
document.addEventListener('click', e => {
  const menu = document.getElementById('groupCtxMenu');
  if (menu && !menu.contains(e.target)) _hideCtxMenu();
}, true);
document.addEventListener('scroll', _hideCtxMenu, true);

// ── Cmd/Ctrl+G → digit chord — group assignment ───────────────────────────
// Phase 1: Cmd+G starts a 500ms window + shows "Assign to group…" toast.
// Phase 2: digit 1–9 completes it, shows "Assigned to G{n}" for 1.2s.
// Guards: no-op when focus is inside an input/select/textarea.
// After assignment, selected files are auto-deselected.

let _gChordActive    = false;
let _gChordTimer     = null;
let _chordToastTimer = null;

function _showChordToast(text, variant) {
  const el = document.getElementById('gpChordToast');
  if (!el) return;
  clearTimeout(_chordToastTimer);
  el.textContent = text;
  el.className   = variant ? `active ${variant}` : 'active';
}
function _hideChordToast(delayMs) {
  _chordToastTimer = setTimeout(() => {
    const el = document.getElementById('gpChordToast');
    if (el) el.className = '';
  }, delayMs ?? 0);
}

document.addEventListener('keydown', e => {
  // Escape dismisses modals even when focus is inside an input.
  if (e.key === 'Escape') {
    const sm = document.getElementById('settingsModal');
    if (sm?.classList.contains('visible')) { sm.classList.remove('visible'); return; }
  }

  // Never intercept shortcuts when the user is typing in a form field — but a focused
  // checkbox/radio (the file-selection grid's own primary interaction) is never "typing",
  // so it must not block shortcuts. See _isEditableTarget's own note: real browser clicks
  // focus the checkbox, and a blunt INPUT-tag check here silently blocked QMZ's A/S
  // shortcuts the moment an operator selected a file by its checkbox.
  if (_isEditableTarget(document.activeElement)) return;

  // QMZ mode: S focuses the assign input; Option+A (macOS) / Alt+A (Windows) opens Quick
  // Assign; Cmd+G is blocked.
  //
  // "AutoIngest — Fix Quick Assign Shortcut (Option/Alt + A)": bare "A" (no modifier) was
  // switched to Option/Alt+A because a bare single letter proved unreliable for real
  // operators despite the checkbox-focus fix (see fix(qmz): restore Quick Assign keyboard
  // shortcut) — e.key reflects the CHARACTER PRODUCED, which is keyboard-layout-dependent
  // (e.g. on AZERTY the physical A-key position never produces e.key==='a') and also
  // case-sensitive (Shift/Caps-Lock state changes it to 'A'), neither of which this
  // environment could rule out as the real-world cause. e.code is the PHYSICAL key
  // position — layout- and case-independent — and requiring altKey makes bare typing of
  // "a" (including while Caps Lock is on) completely unable to trigger this by accident.
  if (_qmzOpen) {
    if (e.key === 's' && !(e.metaKey || e.ctrlKey || e.altKey)) {
      e.preventDefault();
      document.getElementById('qmzAssignInput')?.focus();
    }
    // The _isEditableTarget() check above already excludes text-entry/contenteditable focus
    // (including Quick Assign's own input while open, preventing re-triggering mid-typing —
    // "Repeatedly pressing Option/Alt+A must not open multiple popup instances"); this second
    // call is redundant with it but kept for defense-in-depth and because
    // _qmzOpenQuickAssign() is also reachable from other call sites that don't go through
    // this handler's own guard. _qmzOpenQuickAssign() itself re-checks every other 2A
    // activation condition (selection non-empty, no nested PDF-review/preview modal, no move
    // in flight) before doing anything.
    if (e.code === 'KeyA' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !_isEditableTarget(document.activeElement)) {
      e.preventDefault();
      _qmzOpenQuickAssign();
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'g') e.preventDefault();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && e.key === 'g') {
    e.preventDefault();
    if ((EventCreator.getActiveEventData()?.event?.components?.length ?? 0) <= 1 && !isMetadataGroupingMode()) return;
    clearTimeout(_gChordTimer);
    _gChordActive = true;
    _gChordTimer  = setTimeout(() => {
      _gChordActive = false;
      _hideChordToast(0);
    }, 500);
    if (selectedFiles.size > 0) _showChordToast('Assign to group…');
    return;
  }

  if (!_gChordActive) return;
  const n = parseInt(e.key, 10);
  if (isNaN(n) || n < 1 || n > 9) return;

  e.preventDefault();
  clearTimeout(_gChordTimer);
  _gChordActive = false;

  if (selectedFiles.size === 0) { _hideChordToast(0); return; }

  // Multi-Event Import claim tracking is caller-side, layered around the shared
  // primitive (not inside it — the context menu never reads/surfaces claim info,
  // see the primitive's own comment above). Flush any stale claim info left by
  // an earlier operation before this one, so this toast never reports a reassignment
  // that didn't happen as part of THIS assignment.
  ImportSession.takeLastClaim();
  const gid = _assignSelectionToGroup(n);
  const _claimInfo = ImportSession.takeLastClaim();

  // Auto-deselect — no renderFileArea(), just tile class sync
  selectedFiles.clear();
  syncAllTiles();

  _showChordToast(`Assigned to G${gid}` + (_claimInfo && _claimInfo.reassigned > 0
    ? ` (${_claimInfo.reassigned} moved from ${_claimInfo.fromOrdinals.map(o => 'E' + o).join(', ')})` : ''), 'success');
  _hideChordToast(1200);
});

// ── Drag-and-drop: drop target (group panel) ─────────────────────────────────
// Delegated once on stable #groupPanel; resolves .group-card[data-gid] target
// on each event so it stays correct across renderGroupPanel() rebuilds.
//
//   Drop on .group-card[data-gid] → assign dragged files to that group

(function _wireGroupPanelDrop() {
  const panel = document.getElementById('groupPanel');
  if (!panel) return;

  panel.addEventListener('dragover', e => {
    if (!_draggedPaths.length) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    const card = e.target.closest('.group-card[data-gid]');
    panel.querySelectorAll('.group-card').forEach(c => c.classList.remove('drag-over'));
    if (card) card.classList.add('drag-over');
  });

  panel.addEventListener('dragleave', e => {
    if (panel.contains(e.relatedTarget)) return;
    panel.querySelectorAll('.group-card').forEach(c => c.classList.remove('drag-over'));
  });

  panel.addEventListener('drop', e => {
    e.preventDefault();
    panel.querySelectorAll('.group-card').forEach(c => c.classList.remove('drag-over'));

    if (!_draggedPaths.length) return;
    const paths = [..._draggedPaths];
    for (const p of _draggedPaths) tileMap.get(p)?.classList.remove('dragging');
    _draggedPaths = [];

    const card = e.target.closest('.group-card[data-gid]');
    if (card) {
      TagRefinementManager.clearFiles(paths);
      GroupManager.assignFiles(paths, Number(card.dataset.gid));
      syncAllGroupBadges();
      syncAllRefinementBadges();
      renderGroupPanel();
    }
  });
})();

// ────────────────────────────────────────────────────────────────────────────
// PERSISTENT TRANSFER MONITOR
// Keeps Transfer Export/Import status visible (status-bar pill) while their modals are
// minimized/closed. The jobs run in the main process (transfer services own the state), so
// minimizing never affects them — this only mirrors status and offers a reopen action.
// Export and import modals live in separate IIFEs; each registers its reopen hook here.
// ────────────────────────────────────────────────────────────────────────────
const _transferMonitor = (() => {
  let timer = null;
  let reopenExport = null, reopenImport = null;
  let ackExport = false, ackImport = false;  // true once the user has seen a finished result

  const _pct = (s) => {
    // Mirror the modal's done formula: backupUpdate uses copied-only because total is the
    // queued-work count and skipped (up-to-date) files are not part of that denominator.
    const done = s.backupUpdate
      ? (s.copied || 0)
      : (s.copied || 0) + (s.skipped || 0) + (s.renamed || 0);
    if (s.total <= 0) return null;
    const pct = Math.round(done / s.total * 100);
    // Defensive cap: never show 100 while still running — fixes rounding edge cases too.
    return (s.running || s.paused) ? Math.min(99, pct) : Math.min(100, pct);
  };
  const _errs = (s) => (s.errors?.length || s.result?.errorCount || 0);
  function _phase(kind, s) {
    if (s.paused)     { const p = _pct(s); return { cls: 'paused',  txt: `${kind} paused${p == null ? '' : ' — ' + p + '%'}` }; }
    if (s.running)    { const p = _pct(s); return { cls: 'running', txt: `${kind} ${p == null ? '…' : p + '%'} · ${s.copied || 0} copied${_errs(s) ? ' · ' + _errs(s) + ' errors' : ''}` }; }
    if (s.result?.ok && s.result.status === 'failed') return { cls: 'fail', txt: `${kind} failed — no files copied` };
    if (s.result?.ok) return { cls: s.result.status === 'partial' ? 'warn' : 'done', txt: `${kind} ${s.result.status === 'partial' ? 'completed with errors' : 'complete'} · ${s.copied || 0} copied` };
    if (s.result)     return { cls: 'fail', txt: `${kind} failed` };
    return null;
  }
  const _open = (id) => !!document.getElementById(id)?.classList.contains('open');

  async function tick() {
    let ex = null, im = null;
    try { ex = await window.api.getTransferExportStatus(); } catch {}
    try { im = await window.api.getTransferImportStatus(); } catch {}
    const pill = document.getElementById('transferPill');
    if (!pill) return;

    // A new run clears the prior acknowledgement; viewing the result (modal open) acknowledges it.
    if (ex?.running) ackExport = false;
    if (im?.running) ackImport = false;
    if (_open('transferExportModal') && ex?.result) ackExport = true;
    if (_open('transferImportModal') && im?.result) ackImport = true;

    const exActive = !!(ex && (ex.running || ex.paused));
    const imActive = !!(im && (im.running || im.paused));
    const exDone   = !!(ex && ex.result && !ackExport);
    const imDone   = !!(im && im.result && !ackImport);

    let show = null, reopen = null;
    if      (exActive && !_open('transferExportModal')) { show = _phase('Export', ex); reopen = reopenExport; }
    else if (imActive && !_open('transferImportModal')) { show = _phase('Import', im); reopen = reopenImport; }
    else if (exDone   && !_open('transferExportModal')) { show = _phase('Export', ex); reopen = reopenExport; }
    else if (imDone   && !_open('transferImportModal')) { show = _phase('Import', im); reopen = reopenImport; }

    if (show) {
      pill.hidden = false;
      pill.textContent = '⤢ ' + show.txt;
      pill.className = 'status-transfer-pill tx-pill-' + show.cls;
      pill.onclick = () => { if (typeof reopen === 'function') reopen(); };
    } else {
      pill.hidden = true;
      pill.onclick = null;
    }

    if (!(exActive || imActive || exDone || imDone)) stop();
  }

  function start() { if (!timer) { timer = setInterval(() => tick().catch(() => {}), 1500); } tick().catch(() => {}); }
  function stop()  { if (timer) { clearInterval(timer); timer = null; } }
  return {
    start, stop, tick,
    setReopenExport(fn) { reopenExport = fn; },
    setReopenImport(fn) { reopenImport = fn; },
  };
})();

// ────────────────────────────────────────────────────────────────────────────
// TRANSFER EXPORT MODAL (Phase 11 — staggered batch export with pause/resume)
// ────────────────────────────────────────────────────────────────────────────

(function () {
  // ── State ────────────────────────────────────────────────────────────────

  let _txTree         = [];   // [{ name, path, events: [{ name, path, hasEventRootFiles, folders: [{ name, path }] }] }]
  let _txPollTimer    = null;
  let _txRunning      = false;
  let _txLastScope    = null;
  let _txVerifying    = false;
  let _txPurpose      = 'archive-transfer';
  let _txScanMode     = false;   // true after a Backup Sync scan → "Update Backup" copies missing only (no _1 duplicates)
  let _txEtaSamples   = [];      // rolling window: [{ts, done}] for ETA calculation
  let _txSpeedSamples = [];      // rolling window: [{ts, bytes}] for speed calculation
  let _txScanResult   = null;    // last successful scanBackupSync result; null when invalidated
  let _txSourceMode   = 'archive';  // 'archive' | 'custom'
  let _txCustomSrc    = null;       // custom source folder path
  let _txCustomDest   = null;       // custom destination folder path

  // Cross-device resume state (reset on every _txOpen)
  let _txResumeCheckpoint    = null;   // checkpoint found at current custom dest
  let _txResumeNeedsSrcPick  = false;  // true when original source path is unreachable
  let _txResumeAltSrc        = null;   // user-picked source for cross-device resume
  let _txResumeAltSrcValid   = false;  // whether alt source passed validation

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _txEl(id) { return document.getElementById(id); }

  function _txSetButtonPhase(phase) {
    // phase: 'idle' | 'scanning' | 'running' | 'paused' | 'done' | 'failed'
    const exportBtn     = _txEl('txExportBtn');
    const pauseBtn      = _txEl('txPauseBtn');
    const resumeInline  = _txEl('txResumeInlineBtn');
    const verifyBtn     = _txEl('txVerifyBtn');
    if (!exportBtn) return;

    const activePhase   = phase === 'running' || phase === 'paused';
    const scanningPhase = phase === 'scanning';
    exportBtn.hidden    = phase !== 'idle';
    exportBtn.disabled  = phase !== 'idle';
    pauseBtn.hidden     = phase !== 'running';
    resumeInline.hidden = phase !== 'paused';
    verifyBtn.hidden    = phase !== 'done';
    const minBtn = _txEl('txMinimizeBtn');
    if (minBtn) minBtn.hidden = !activePhase;
    // 'done' (a successful/partial completion) must NOT hide Scan/Preview — same fix as
    // Transfer Import's consecutive-operation bug (a68aa1c): the completed result may stay
    // visible, but it must never block starting another export.
    const scanBtn    = _txEl('txScanBtn');
    const previewBtn = _txEl('txPreviewBtn');
    if (scanBtn) {
      scanBtn.hidden   = activePhase;
      scanBtn.disabled = scanningPhase;
    }
    // Preview's .disabled is also phase-driven now, not left solely to _txPreview()'s own
    // start/end toggle — _txStartExport() disables it while a run starts, and nothing but a
    // SUCCESSFUL Preview call used to clear that, a chicken-and-egg deadlock once Preview is
    // the only clickable path to trigger that very call (found live reproducing this exact
    // defect). _txPreview()'s own in-flight disable during its async call still works
    // exactly as before; it just can no longer get stuck true afterward.
    if (previewBtn) { previewBtn.hidden = activePhase || scanningPhase; previewBtn.disabled = activePhase || scanningPhase; }

    // Lock tree during active operation to prevent scope drift
    const treeEl = _txEl('txScopeTree');
    if (treeEl) {
      const locked = phase === 'running' || phase === 'paused';
      treeEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.disabled = locked; });
      _txEl('txSelectAllBtn').disabled  = locked;
      _txEl('txSelectNoneBtn').disabled = locked;
    }

    // Lock purpose radios during active operation
    const purposeGroup = _txEl('txPurposeGroup');
    if (purposeGroup) {
      const locked = phase === 'running' || phase === 'paused';
      purposeGroup.querySelectorAll('input[type=radio]').forEach(r => { r.disabled = locked; });
    }

    // Lock source mode selector during active operation
    const srcModeGroup = _txEl('txSourceModeGroup');
    if (srcModeGroup) {
      const locked = phase === 'running' || phase === 'paused';
      srcModeGroup.querySelectorAll('input[type=radio]').forEach(r => { r.disabled = locked; });
    }

    // Lock custom folder pickers during active operation
    const locked = phase === 'running' || phase === 'paused';
    const srcBtn  = _txEl('txChooseCustomSrcBtn');
    const destBtn = _txEl('txChooseCustomDestBtn');
    if (srcBtn)  srcBtn.disabled  = locked;
    if (destBtn) destBtn.disabled = locked;
  }

  // ── Open / Close ─────────────────────────────────────────────────────────

  function _txClose() {
    _txEl('transferExportModal')?.classList.remove('open');
    document.body.style.overflow = '';
    _txStopPoll();
    _txRunning   = false;
    _txVerifying = false;
  }

  // Hide the modal without cancelling — the export job keeps running in the main process.
  // The persistent status pill takes over progress display; reopening restores full detail.
  function _txMinimize() {
    _txEl('transferExportModal')?.classList.remove('open');
    document.body.style.overflow = '';
    _txStopPoll();         // stop the modal's own poll; the monitor updates the pill instead
    _txRunning = false;    // modal no longer tracking — job is unaffected and continues
    _transferMonitor.start();
  }

  async function _txOpen() {
    const overlay = _txEl('transferExportModal');
    if (!overlay || overlay.classList.contains('open')) return;
    _txScanMode            = false;
    _txScanResult          = null;
    _txSourceMode          = 'archive';
    _txCustomSrc           = null;
    _txCustomDest          = null;
    _txResumeCheckpoint    = null;
    _txResumeNeedsSrcPick  = false;
    _txResumeAltSrc        = null;
    _txResumeAltSrcValid   = false;
    _txApplySourceMode('archive');
    const resumeBtn = _txEl('txResumeBtn');
    if (resumeBtn) resumeBtn.disabled = false;
    _txEl('txResumeChooseSrcBtn')?.setAttribute('hidden', '');
    _txEl('txResumeValidationMsg')?.setAttribute('hidden', '');

    const savedRoot = await window.api.getTransferRoot().catch(() => null);
    const driveEl   = _txEl('txDrivePath');
    if (driveEl) {
      driveEl.textContent = savedRoot || 'Not set';
      driveEl.classList.toggle('tx-unset', !savedRoot);
    }

    await _txLoadTree();

    _txPurpose = 'archive-transfer';
    const archiveRadio = _txEl('txPurposeArchive');
    if (archiveRadio) archiveRadio.checked = true;

    // Check for incomplete checkpoint
    _txEl('txResumeOffer')?.setAttribute('hidden', '');
    const checkpoint = await window.api.getTransferExportCheckpoint().catch(() => null);
    if (checkpoint && checkpoint.status !== 'complete') {
      const done    = checkpoint.batches?.filter(b => b.status === 'complete').length ?? 0;
      const total   = checkpoint.batches?.length ?? 0;
      const msgEl   = _txEl('txResumeMsg');
      if (msgEl) msgEl.textContent = `A previous export was interrupted (${done} / ${total} batches done).`;
      _txEl('txResumeOffer')?.removeAttribute('hidden');
    }

    const status = await window.api.getTransferExportStatus().catch(() => null);
    if (status && (status.running || status.paused || status.result)) {
      _txApplyStatus(status);
      if (status.running && !status.paused) {
        _txRunning = true;
        _txStartPoll();
      }
    } else {
      _txEl('txStatusBox')?.setAttribute('hidden', '');
      _txSetButtonPhase('idle');
    }

    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  // ── Scope tree ────────────────────────────────────────────────────────────

  async function _txLoadTree() {
    const treeEl = _txEl('txScopeTree');
    if (!treeEl) return;

    treeEl.innerHTML = '<div class="tx-empty-note">Loading…</div>';

    let result;
    try { result = await window.api.getTransferExportTree(); } catch { result = null; }

    if (!result || !result.ok || !result.tree || result.tree.length === 0) {
      const reason = result?.reason;
      const msg = reason === 'nas-not-set'
        ? 'Active Archive Root is not set.'
        : reason === 'nas-unreadable'
        ? 'Active Archive is offline or unreadable.'
        : 'No collections found. Scan the Active Archive first.';
      treeEl.innerHTML = `<div class="tx-empty-note">${msg}</div>`;
      _txTree = [];
      return;
    }

    _txTree = result.tree;
    const html = [];

    _txTree.forEach((coll, ci) => {
      html.push(
        `<div class="tx-tree-node" data-coll="${ci}">` +
        `<div class="tx-tree-row tx-tree-row-coll">` +
        `<input type="checkbox" class="tx-cb-coll" data-ci="${ci}" checked>` +
        `<span class="tx-tree-arrow" data-ci="${ci}">▶</span>` +
        `<span class="tx-tree-name" title="${_esc(coll.path)}">${_esc(coll.name)}</span>` +
        `</div>` +
        `<div class="tx-tree-children tx-collapsed" data-coll-children="${ci}">`
      );

      coll.events.forEach((ev, ei) => {
        const hasFolders = ev.folders.length > 0;
        html.push(
          `<div class="tx-tree-node" data-coll="${ci}" data-ev="${ei}">` +
          `<div class="tx-tree-row tx-tree-row-ev">` +
          `<input type="checkbox" class="tx-cb-ev" data-ci="${ci}" data-ei="${ei}" checked>` +
          `<span class="tx-tree-arrow" data-ci="${ci}" data-ei="${ei}">${hasFolders ? '▶' : ' '}</span>` +
          `<span class="tx-tree-name" title="${_esc(ev.path)}">${_esc(ev.name)}</span>` +
          `</div>` +
          `<div class="tx-tree-children tx-collapsed" data-ev-children="${ci}-${ei}">`
        );

        ev.folders.forEach((fold, fi) => {
          html.push(
            `<div class="tx-tree-row tx-tree-row-fold">` +
            `<input type="checkbox" class="tx-cb-fold" data-ci="${ci}" data-ei="${ei}" data-fi="${fi}" data-path="${_esc(fold.path)}" checked>` +
            `<span class="tx-tree-arrow"> </span>` +
            `<span class="tx-tree-name" title="${_esc(fold.path)}">${_esc(fold.name)}</span>` +
            `</div>`
          );
        });

        html.push('</div></div>');
      });

      html.push('</div></div>');
    });

    treeEl.innerHTML = html.join('');
    _txBindTreeEvents(treeEl);
  }

  function _esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _txBindTreeEvents(treeEl) {
    // Arrow collapse/expand
    treeEl.querySelectorAll('.tx-tree-arrow').forEach(arrow => {
      arrow.addEventListener('click', () => {
        const ci = arrow.dataset.ci;
        const ei = arrow.dataset.ei;
        const key   = ei !== undefined ? `${ci}-${ei}` : null;
        const childrenEl = key
          ? treeEl.querySelector(`[data-ev-children="${key}"]`)
          : treeEl.querySelector(`[data-coll-children="${ci}"]`);
        if (!childrenEl) return;
        const collapsed = childrenEl.classList.toggle('tx-collapsed');
        arrow.textContent = collapsed ? '▶' : '▼';
      });
    });

    // Folder checkbox → update parent event + collection
    treeEl.querySelectorAll('.tx-cb-fold').forEach(cb => {
      cb.addEventListener('change', () => {
        _txUpdateEvState(treeEl, cb.dataset.ci, cb.dataset.ei);
        _txUpdateCollState(treeEl, cb.dataset.ci);
        _txInvalidatePreview();
      });
    });

    // Event checkbox → check/uncheck all folders, update collection
    treeEl.querySelectorAll('.tx-cb-ev').forEach(cb => {
      cb.addEventListener('change', () => {
        const checked = cb.checked;
        treeEl.querySelectorAll(`.tx-cb-fold[data-ci="${cb.dataset.ci}"][data-ei="${cb.dataset.ei}"]`)
          .forEach(f => { f.checked = checked; f.indeterminate = false; });
        cb.indeterminate = false;
        _txUpdateCollState(treeEl, cb.dataset.ci);
        _txInvalidatePreview();
      });
    });

    // Collection checkbox → check/uncheck all events and folders
    treeEl.querySelectorAll('.tx-cb-coll').forEach(cb => {
      cb.addEventListener('change', () => {
        const checked = cb.checked;
        const ci = cb.dataset.ci;
        treeEl.querySelectorAll(`.tx-cb-ev[data-ci="${ci}"]`)
          .forEach(e => { e.checked = checked; e.indeterminate = false; });
        treeEl.querySelectorAll(`.tx-cb-fold[data-ci="${ci}"]`)
          .forEach(f => { f.checked = checked; f.indeterminate = false; });
        cb.indeterminate = false;
        _txInvalidatePreview();
      });
    });
  }

  function _txUpdateEvState(treeEl, ci, ei) {
    const folds = Array.from(treeEl.querySelectorAll(`.tx-cb-fold[data-ci="${ci}"][data-ei="${ei}"]`));
    if (folds.length === 0) return;
    const evCb = treeEl.querySelector(`.tx-cb-ev[data-ci="${ci}"][data-ei="${ei}"]`);
    if (!evCb) return;
    const checkedCount = folds.filter(f => f.checked).length;
    if (checkedCount === 0)           { evCb.checked = false; evCb.indeterminate = false; }
    else if (checkedCount === folds.length) { evCb.checked = true;  evCb.indeterminate = false; }
    else                              { evCb.checked = false; evCb.indeterminate = true;  }
  }

  function _txUpdateCollState(treeEl, ci) {
    const evCbs = Array.from(treeEl.querySelectorAll(`.tx-cb-ev[data-ci="${ci}"]`));
    if (evCbs.length === 0) return;
    const collCb = treeEl.querySelector(`.tx-cb-coll[data-ci="${ci}"]`);
    if (!collCb) return;
    const checkedCount     = evCbs.filter(e => e.checked && !e.indeterminate).length;
    const indeterminateAny = evCbs.some(e => e.indeterminate || (e.checked && checkedCount < evCbs.length));
    if (checkedCount === evCbs.length && !indeterminateAny) {
      collCb.checked = true;  collCb.indeterminate = false;
    } else if (checkedCount === 0 && !indeterminateAny) {
      collCb.checked = false; collCb.indeterminate = false;
    } else {
      collCb.checked = false; collCb.indeterminate = true;
    }
  }

  function _txInvalidatePreview() {
    // Changing selection resets preview/export state
    _txLastScope  = null;
    _txScanMode   = false;
    _txScanResult = null;
    _txClearTreeStatus();
    const exportBtn = _txEl('txExportBtn');
    if (exportBtn && !_txRunning) {
      exportBtn.disabled = true;
      exportBtn.hidden   = false;
    }
    _txEl('txPreviewBox')?.setAttribute('hidden', '');
    _txEl('txVerifyResult')?.setAttribute('hidden', '');
    _txEl('txScanReview')?.setAttribute('hidden', '');
  }

  function _txBuildScope() {
    if (_txSourceMode === 'custom') {
      return {
        sourceMode:    'custom',
        customSrcRoot: _txCustomSrc,
        customDestRoot: _txCustomDest,
        folderPaths:    [],
        eventRootPaths: [],
      };
    }

    const treeEl = _txEl('txScopeTree');
    if (!treeEl) return { folderPaths: [], eventRootPaths: [] };

    const folderPaths = Array.from(treeEl.querySelectorAll('.tx-cb-fold:checked')).map(cb => {
      const ci = parseInt(cb.dataset.ci, 10);
      const ei = parseInt(cb.dataset.ei, 10);
      const fi = parseInt(cb.dataset.fi, 10);
      return _txTree[ci]?.events[ei]?.folders[fi]?.path;
    }).filter(Boolean);

    const eventRootPaths = [];
    treeEl.querySelectorAll('.tx-cb-ev').forEach(evCb => {
      if (!evCb.checked || evCb.indeterminate) return;
      const ci = parseInt(evCb.dataset.ci, 10);
      const ei = parseInt(evCb.dataset.ei, 10);
      const ev = _txTree[ci]?.events[ei];
      if (ev?.hasEventRootFiles) eventRootPaths.push(ev.path);
    });

    return { folderPaths, eventRootPaths };
  }

  // ── Preview ───────────────────────────────────────────────────────────────

  async function _txPreview() {
    const builtScope = _txBuildScope();
    if (_txSourceMode === 'custom') {
      if (!builtScope.customSrcRoot || !builtScope.customDestRoot) {
        showMessage('Choose source and destination folders first.', 4000);
        return;
      }
    } else {
      if (builtScope.folderPaths.length === 0 && builtScope.eventRootPaths.length === 0) {
        showMessage('Select at least one folder to preview.', 4000);
        return;
      }
    }
    _txScanMode = false;  // normal export preview — not a backup-update
    _txEl('txScanReview')?.setAttribute('hidden', '');
    const scope = { ...builtScope, purpose: _txPurpose };

    const previewBtn = _txEl('txPreviewBtn');
    const exportBtn  = _txEl('txExportBtn');
    if (previewBtn) previewBtn.disabled = true;
    if (exportBtn)  exportBtn.disabled  = true;

    const previewBox = _txEl('txPreviewBox');
    if (previewBox) {
      previewBox.removeAttribute('hidden');
      _txEl('txPvCollections').textContent = '…';
      _txEl('txPvEvents').textContent      = '…';
      _txEl('txPvFolders').textContent     = '…';
      _txEl('txPvFiles').textContent       = '…';
    }

    let result;
    try { result = await window.api.previewTransferExport(scope); } catch (e) {
      showMessage('Preview failed: ' + e.message, 5000);
      if (previewBtn) previewBtn.disabled = false;
      return;
    }

    if (previewBtn) previewBtn.disabled = false;

    if (!result.ok) {
      const msgs = {
        'nas-not-set':            'Active Archive Root is not set.',
        'transfer-root-not-set':  'Transfer Drive is not set.',
        'empty-scope':            'Select at least one folder.',
        'scope-outside-nas-root': 'Selected path is outside the Active Archive.',
      };
      showMessage(msgs[result.reason] || ('Preview error: ' + result.reason), 6000);
      if (previewBox) previewBox.setAttribute('hidden', '');
      return;
    }

    if (result.custom) {
      _txEl('txPvCollections').textContent = '—';
      _txEl('txPvEvents').textContent      = '—';
      _txEl('txPvFolders').textContent     = '—';
    } else {
      _txEl('txPvCollections').textContent = result.collections;
      _txEl('txPvEvents').textContent      = result.events;
      _txEl('txPvFolders').textContent     = result.folders ?? result.externalFolders ?? '—';
    }
    _txEl('txPvFiles').textContent = result.files.toLocaleString();

    const pvNote = _txEl('txPvNote');
    if (pvNote) {
      if (_txPurpose === 'external-sharing') {
        pvNote.textContent = 'event.json and control files excluded (external sharing mode)';
        pvNote.removeAttribute('hidden');
      } else {
        pvNote.setAttribute('hidden', '');
      }
    }

    _txLastScope = scope;
    // A full phase transition, not just toggling .disabled — Export may still be .hidden
    // from a just-completed previous run's 'done' phase; only _txSetButtonPhase('idle')
    // clears that (see consecutive-export fix, mirroring a68aa1c).
    _txSetButtonPhase('idle');
    if (exportBtn) exportBtn.disabled = (result.files === 0);
  }

  // ── Backup Sync Scan (read-only pre-copy diff vs connected external drive) ──

  async function _txScanBackup() {
    const builtScope = _txBuildScope();
    if (_txSourceMode === 'custom') {
      if (!builtScope.customSrcRoot || !builtScope.customDestRoot) {
        showMessage('Choose source and destination folders first.', 4000);
        return;
      }
    } else {
      if (builtScope.folderPaths.length === 0 && builtScope.eventRootPaths.length === 0) {
        showMessage('Select at least one folder to scan.', 4000);
        return;
      }
    }
    const scope = { ...builtScope, purpose: _txPurpose };

    const exportBtn = _txEl('txExportBtn');
    const reviewEl  = _txEl('txScanReview');
    const noteEl    = _txEl('txFooterNote');

    _txSetButtonPhase('scanning');
    if (noteEl) noteEl.textContent = 'Scanning…';
    _txEl('txPreviewBox')?.setAttribute('hidden', '');
    if (reviewEl) {
      reviewEl.removeAttribute('hidden');
      reviewEl.innerHTML = '<div class="tx-scan-loading">'
        + '<div class="tx-scan-loading-title">Checking backup status…</div>'
        + '<div class="tx-scan-loading-sub">Comparing selected folders against the external drive. Nothing is being copied yet.</div>'
        + '</div>';
    }

    let result;
    try { result = await window.api.scanBackupSync(scope); }
    catch (e) {
      _txSetButtonPhase('idle');
      if (noteEl) noteEl.textContent = 'Scan failed';
      if (reviewEl) reviewEl.innerHTML = `<div class="tx-scan-err">Scan failed: ${escapeHtml(e.message)}</div>`;
      return;
    }

    if (!result.ok) {
      _txSetButtonPhase('idle');
      if (noteEl) noteEl.textContent = 'Scan failed';
      const msgs = {
        'nas-not-set':               'Active Archive Root is not set.',
        'transfer-root-not-set':     'External backup drive is not set.',
        'transfer-root-unavailable': 'External backup drive is not connected.',
        'transfer-root-not-directory':'External backup path is not a folder.',
        'roots-overlap':             'Archive and backup roots overlap.',
        'empty-scope':               'Select at least one folder to scan.',
      };
      if (reviewEl) reviewEl.innerHTML = `<div class="tx-scan-err">${escapeHtml(msgs[result.reason] || ('Scan error: ' + result.reason))}</div>`;
      return;
    }

    _txRenderScanReview(result);
    _txScanResult = result;
    _txApplyTreeStatus();
    _txLastScope = scope;
    _txScanMode  = true;   // next export is a backup-update: copy missing only, never overwrite/duplicate
    _txSetButtonPhase('idle');
    // "Update Backup" is enabled only after a scan, and only when there is genuinely new
    // (missing) data to copy. Changed/conflict files are review-only and are NOT copied.
    const nothingNew = (result.totals.toCopy === 0 && (result.totals.controlUpdates || 0) === 0);
    if (exportBtn) {
      exportBtn.disabled    = nothingNew;
      exportBtn.textContent = nothingNew ? 'Up to date' : 'Update Backup';
    }
    if (noteEl) noteEl.textContent = nothingNew ? 'Up to date' : 'Scan complete';
  }

  function _txRenderScanReview(result) {
    const reviewEl = _txEl('txScanReview');
    if (!reviewEl) return;
    const g = result.groups;
    const row = (label, grp, cls, autoOpen) => {
      if (!grp || grp.count === 0) return '';
      const items = grp.items || [];
      const openAttr = autoOpen ? ' open' : '';
      const body = items.length
        ? `<details class="tx-scan-details"${openAttr}><summary>${grp.count.toLocaleString()} item${grp.count === 1 ? '' : 's'} · ${formatSize(grp.bytes)}</summary>`
          + `<ul class="tx-scan-list">`
          + items.map(it => `<li><span class="tx-scan-rel">${escapeHtml(it.relPath)}</span><span class="tx-scan-sz">${formatSize(it.size)}</span></li>`).join('')
          + (grp.truncated ? `<li class="tx-scan-more">…and ${(grp.count - items.length).toLocaleString()} more</li>` : '')
          + `</ul></details>`
        : '';
      const meta = `${grp.count.toLocaleString()} item${grp.count === 1 ? '' : 's'} · ${formatSize(grp.bytes)}`;
      return `<div class="tx-scan-group ${cls}">`
        + `<div class="tx-scan-grp-hd">`
        + `<div class="tx-scan-grp-lbl">${label}</div>`
        + `<div class="tx-scan-grp-meta">${meta}</div>`
        + `</div>${body}</div>`;
    };
    const groups =
        row('New Data',                 g.newFiles,        'tx-scan--new',     g.newFiles?.count <= 5)
      + row('Control File Updates',     g.controlUpdates,  'tx-scan--control', false)
      + row('Updated / Changed Data',   g.changed,         'tx-scan--changed', false)
      + row('Already Up to Date',       g.existingSame,    'tx-scan--same',    false)
      + row('Conflicts / Needs Review', g.incomplete,      'tx-scan--review',  false)
      + row('Destination Only',         g.destinationOnly, 'tx-scan--dest',    false)
      + row('Errors',                   g.errors,          'tx-scan--err',     true);

    // Summary card — title, subtitle, per-category stat chips
    const newCount     = g.newFiles?.count       || 0;
    const newBytes     = g.newFiles?.bytes        || 0;
    const sameCount    = g.existingSame?.count    || 0;
    const sameBytes    = g.existingSame?.bytes     || 0;
    const changedCount = g.changed?.count         || 0;
    const changedBytes = g.changed?.bytes          || 0;
    const ctrlCount    = g.controlUpdates?.count  || 0;
    const ctrlBytes    = g.controlUpdates?.bytes   || 0;
    const destCount    = g.destinationOnly?.count  || 0;
    const destBytes    = g.destinationOnly?.bytes  || 0;
    const stats = [];
    if (newCount > 0)     stats.push(`<div class="tx-sum-stat tx-sum-stat--new"><div class="tx-sum-stat-lbl">Need backup</div><div class="tx-sum-stat-meta">${newCount.toLocaleString()} file${newCount !== 1 ? 's' : ''} · ${formatSize(newBytes)}</div></div>`);
    if (ctrlCount > 0)    stats.push(`<div class="tx-sum-stat tx-sum-stat--ctrl"><div class="tx-sum-stat-lbl">Control updates</div><div class="tx-sum-stat-meta">${ctrlCount.toLocaleString()} file${ctrlCount !== 1 ? 's' : ''} · ${formatSize(ctrlBytes)}</div></div>`);
    if (sameCount > 0)    stats.push(`<div class="tx-sum-stat tx-sum-stat--same"><div class="tx-sum-stat-lbl">Up to date</div><div class="tx-sum-stat-meta">${sameCount.toLocaleString()} file${sameCount !== 1 ? 's' : ''} · ${formatSize(sameBytes)}</div></div>`);
    if (changedCount > 0) stats.push(`<div class="tx-sum-stat tx-sum-stat--review"><div class="tx-sum-stat-lbl">Needs review</div><div class="tx-sum-stat-meta">${changedCount.toLocaleString()} file${changedCount !== 1 ? 's' : ''} · ${formatSize(changedBytes)}</div></div>`);
    if (destCount > 0)    stats.push(`<div class="tx-sum-stat tx-sum-stat--dest"><div class="tx-sum-stat-lbl">Destination only</div><div class="tx-sum-stat-meta">${destCount.toLocaleString()} item${destCount !== 1 ? 's' : ''} · ${formatSize(destBytes)}</div></div>`);
    const summaryHtml = `<div class="tx-scan-summary">`
      + `<div class="tx-scan-summary-hd">`
      + `<div class="tx-scan-summary-title">Backup scan complete</div>`
      + `<div class="tx-scan-summary-sub">Update Backup copies missing files and updates control files (event.json). Changed media files are not copied automatically.</div>`
      + `</div>`
      + (stats.length ? `<div class="tx-sum-stats">${stats.join('')}</div>` : '')
      + `</div>`;

    // Legend — reuses .tx-tree-status pill badges (identical class/data-status as tree)
    const legendHtml = `<div class="tx-scan-legend">`
      + `<div class="tx-scan-legend-title">Folder status</div>`
      + `<span class="tx-tree-status" data-status="up-to-date">✓ Up to date</span>`
      + `<span class="tx-tree-status" data-status="partial">◐ Partial</span>`
      + `<span class="tx-tree-status" data-status="review">⚠ Needs review</span>`
      + `<span class="tx-tree-status" data-status="not-copied">○ Not copied</span>`
      + `</div>`;

    // Rename match cards — shown when a backup-update scan detects a likely archive rename.
    let renameHtml = '';
    const renameMatches = result.renameMatches || [];
    if (renameMatches.length > 0) {
      renameHtml = renameMatches.map((m, idx) =>
        `<div class="tx-scan-group tx-scan--rename">`
        + `<div class="tx-scan-grp-hd"><div class="tx-scan-grp-lbl">Possible Folder Rename</div><div class="tx-scan-grp-meta">High-confidence match</div></div>`
        + `<div class="tx-rename-detail">`
        + `<div class="tx-rename-row"><span class="tx-rename-lbl">Transfer drive:</span><span class="tx-rename-val">${escapeHtml(m.destRelPath)}</span></div>`
        + `<div class="tx-rename-row"><span class="tx-rename-lbl">Archive folder:</span><span class="tx-rename-val">${escapeHtml(m.srcRelPath)}</span></div>`
        + `<div class="tx-rename-row"><span class="tx-rename-lbl">Match reason:</span><span class="tx-rename-val">${escapeHtml(m.matchReason || (m.hijriDate != null ? `Matching event identity (${m.hijriDate}, #${m.sequence})` : 'High-confidence match'))}</span></div>`
        + `</div>`
        + `<div class="tx-rename-actions"><button class="emm-btn-secondary tx-rename-review-btn" data-idx="${idx}">Review Rename</button></div>`
        + `</div>`
      ).join('');
    }

    reviewEl.innerHTML = summaryHtml
      + (groups || '<div class="tx-scan-empty" style="padding:6px 2px">All files are up to date.</div>')
      + renameHtml
      + legendHtml;

    // Wire rename review buttons (must happen after innerHTML is set).
    reviewEl.querySelectorAll('.tx-rename-review-btn').forEach(btn => {
      const idx = parseInt(btn.dataset.idx, 10);
      const match = renameMatches[idx];
      if (match) btn.addEventListener('click', () => _txShowRenameModal(match));
    });
  }

  function _txShowRenameModal(match) {
    document.getElementById('txRenameFolderModal')?.remove();
    const overlay = document.createElement('div');
    overlay.id        = 'txRenameFolderModal';
    overlay.className = 'emm-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Review Folder Rename');
    overlay.innerHTML =
      `<div class="emm-box" style="width:min(520px,calc(100vw - 48px));display:flex;flex-direction:column;max-height:calc(100vh - 80px)">`
      + `<div class="emm-topbar"><span class="emm-topbar-title">Review Folder Rename</span></div>`
      + `<div style="flex:1;overflow-y:auto;padding:16px 20px;display:flex;flex-direction:column;gap:12px">`
      + `<div class="tx-scan-group">`
      + `<div style="display:flex;flex-direction:column;gap:4px;margin-bottom:8px">`
      + `<span style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--subtext)">Transfer drive folder</span>`
      + `<span style="font-size:12px;font-weight:600;color:var(--text);word-break:break-all" title="${escapeHtml(match.destRelPath)}">${escapeHtml(match.destRelPath)}</span>`
      + `</div>`
      + `<div style="display:flex;flex-direction:column;gap:4px;margin-bottom:8px">`
      + `<span style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--subtext)">Active Archive folder</span>`
      + `<span style="font-size:12px;font-weight:600;color:var(--text);word-break:break-all" title="${escapeHtml(match.srcRelPath)}">${escapeHtml(match.srcRelPath)}</span>`
      + `</div>`
      + `<div style="font-size:11px;color:var(--subtext)">Match reason: ${escapeHtml(match.matchReason || (match.hijriDate != null ? `Matching event identity (${match.hijriDate}, sequence #${match.sequence})` : 'High-confidence match'))}</div>`
      + `</div>`
      + `<div style="font-size:11px;color:var(--subtext);line-height:1.45">Renaming updates the transfer drive folder name to match the archive. The archive is not modified. Only the folder name on the transfer drive changes.</div>`
      + `</div>`
      + `<div class="emm-footer"><div class="emm-footer-right">`
      + `<button class="emm-btn-secondary" id="txRenameCancel">Cancel</button>`
      + `<button class="emm-btn-secondary" id="txRenameKeep">Keep Separate</button>`
      + `<button class="emm-btn-primary" id="txRenameConfirm">Rename on Transfer Drive</button>`
      + `</div></div>`
      + `</div>`;
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('open'));

    const close = () => { overlay.classList.remove('open'); setTimeout(() => overlay.remove(), 200); };

    overlay.querySelector('#txRenameCancel').addEventListener('click', close);
    overlay.querySelector('#txRenameKeep').addEventListener('click', close);

    overlay.querySelector('#txRenameConfirm').addEventListener('click', async () => {
      const confirmBtn = overlay.querySelector('#txRenameConfirm');
      if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Renaming…'; }
      const newName = match.srcRelPath.split('/').pop();
      try {
        const res = await window.api.renameFolderOnTransferDrive(match.destAbsPath, newName);
        if (res.ok) {
          close();
          showMessage('Transfer drive folder renamed successfully.', 4000);
          await _txScanBackup();
        } else {
          const errs = {
            'outside-transfer-root': 'Safety check failed: path is outside the transfer drive.',
            'target-already-exists': 'A folder with that name already exists on the transfer drive.',
            'rename-failed': 'Rename failed: ' + (res.error || 'unknown error'),
          };
          showMessage(errs[res.reason] || ('Rename failed: ' + res.reason), 6000);
          if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = 'Rename on Transfer Drive'; }
        }
      } catch (e) {
        showMessage('Rename error: ' + e.message, 6000);
        if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = 'Rename on Transfer Drive'; }
      }
    });
  }

  // ── Source mode switcher ──────────────────────────────────────────────────

  function _txUpdateCustomUI() {
    const srcEl  = _txEl('txCustomSrcPath');
    const destEl = _txEl('txCustomDestPath');
    if (srcEl)  { srcEl.textContent  = _txCustomSrc  || 'Not set'; srcEl.classList.toggle('tx-unset', !_txCustomSrc); }
    if (destEl) { destEl.textContent = _txCustomDest || 'Not set'; destEl.classList.toggle('tx-unset', !_txCustomDest); }
  }

  function _txApplySourceMode(mode) {
    _txSourceMode = mode;
    _txCustomSrc  = null;
    _txCustomDest = null;
    _txUpdateCustomUI();
    _txInvalidatePreview();

    const archiveSections = _txEl('txArchiveSections');
    const customSection   = _txEl('txCustomSection');
    if (archiveSections) archiveSections.hidden = (mode === 'custom');
    if (customSection)   customSection.hidden   = (mode !== 'custom');

    // Reset source mode radio to match
    const radio = _txEl(mode === 'custom' ? 'txSrcModeCustom' : 'txSrcModeArchive');
    if (radio) radio.checked = true;
  }

  // ── Export ────────────────────────────────────────────────────────────────

  async function _txStartExport() {
    const builtScope = _txBuildScope();
    if (_txSourceMode === 'custom') {
      if (!builtScope.customSrcRoot || !builtScope.customDestRoot) {
        showMessage('Choose source and destination folders first.', 4000);
        return;
      }
    } else {
      if (builtScope.folderPaths.length === 0 && builtScope.eventRootPaths.length === 0) {
        showMessage('Select at least one folder to export.', 4000);
        return;
      }
    }
    // Block a conflicting concurrent transfer (an import already moving the same drive).
    const _imp = await window.api.getTransferImportStatus().catch(() => null);
    if (_imp && (_imp.running || _imp.paused)) {
      showMessage('A Transfer Import is currently running. Wait for it to finish before exporting.', 6000);
      return;
    }
    // backupUpdate: when this export follows a Backup Sync scan, copy missing files only —
    // changed/conflict files are left untouched (no overwrite, no _1/_2 duplicate).
    const updateTotalFiles = _txScanMode && _txScanResult
      ? (_txScanResult.totals.toCopy + (_txScanResult.totals.controlUpdates || 0))
      : undefined;
    const updateTotalBytes = _txScanMode && _txScanResult
      ? (_txScanResult.totals.bytesToCopy + (_txScanResult.totals.controlUpdateBytes || 0))
      : undefined;
    const scope = { ...builtScope, purpose: _txPurpose, backupUpdate: _txScanMode, updateTotalFiles, updateTotalBytes };

    const exportBtn  = _txEl('txExportBtn');
    const previewBtn = _txEl('txPreviewBtn');
    if (exportBtn)  exportBtn.disabled  = true;
    if (previewBtn) previewBtn.disabled = true;

    let operatorName = null;
    try {
      const users  = await window.api.listUsers();
      const lastId = await window.api.getLastActiveUserId?.() ?? null;
      const user   = users?.find(u => u.id === lastId);
      if (user) operatorName = user.name;
    } catch {}

    let result;
    try { result = await window.api.runTransferExport(scope, operatorName); } catch (e) {
      showMessage('Export failed to start: ' + e.message, 6000);
      if (exportBtn)  exportBtn.disabled  = false;
      if (previewBtn) previewBtn.disabled = false;
      return;
    }

    if (!result.ok) {
      const msgs = {
        'busy':                  'An export is already running.',
        'nas-not-set':           'Active Archive Root is not set.',
        'transfer-root-not-set': 'Transfer Drive is not set.',
        'custom-paths-not-set':  'Choose source and destination folders first.',
        'empty-scope':           'Select at least one folder.',
        'roots-overlap':         'Source and destination folders must not overlap.',
      };
      showMessage(msgs[result.reason] || ('Export error: ' + result.reason), 6000);
      if (exportBtn)  exportBtn.disabled  = false;
      if (previewBtn) previewBtn.disabled = false;
      return;
    }

    _txLastScope = scope;
    _txEl('txResumeOffer')?.setAttribute('hidden', '');
    _txRunning = true;
    _txSetButtonPhase('running');
    _txStartPoll();
    _transferMonitor.start();   // keep status visible if the user minimizes
  }

  // ── Resume from checkpoint ────────────────────────────────────────────────

  async function _txResumeFromCheckpoint() {
    _txEl('txResumeOffer')?.setAttribute('hidden', '');

    let operatorName = null;
    try {
      const users  = await window.api.listUsers();
      const lastId = await window.api.getLastActiveUserId?.() ?? null;
      const user   = users?.find(u => u.id === lastId);
      if (user) operatorName = user.name;
    } catch {}

    let result;
    try {
      if (_txSourceMode === 'custom' && _txCustomDest) {
        let customSrcRoot;
        if (_txResumeNeedsSrcPick) {
          if (!_txResumeAltSrc || !_txResumeAltSrcValid) {
            showMessage('Choose and validate a source folder before resuming.', 5000);
            return;
          }
          customSrcRoot = _txResumeAltSrc;
        } else {
          customSrcRoot = _txResumeCheckpoint?.nasRoot || _txCustomSrc;
        }
        if (!customSrcRoot) {
          showMessage('Source folder is required to resume.', 5000);
          return;
        }
        result = await window.api.resumeCustomTransferExportFromCheckpoint({ customSrcRoot, customDestRoot: _txCustomDest, operatorName });
      } else {
        result = await window.api.resumeTransferExportFromCheckpoint(operatorName);
      }
    } catch (e) {
      showMessage('Resume failed: ' + e.message, 6000);
      return;
    }

    if (!result || !result.ok) {
      showMessage('Could not resume: ' + (result?.reason || 'unknown'), 6000);
      return;
    }

    _txRunning = true;
    _txSetButtonPhase('running');
    _txStartPoll();
  }

  async function _txStartFresh() {
    _txEl('txResumeOffer')?.setAttribute('hidden', '');
    if (_txSourceMode === 'custom' && _txCustomDest) {
      await window.api.clearCustomTransferExportCheckpoint({ customDestRoot: _txCustomDest }).catch(() => {});
    } else {
      await window.api.clearTransferExportCheckpoint().catch(() => {});
    }
    _txSetButtonPhase('idle');
  }

  // ── Pause / Resume inline ─────────────────────────────────────────────────

  async function _txPause() {
    await window.api.pauseTransferExport().catch(() => {});
  }

  async function _txResumeInline() {
    await window.api.resumeTransferExport().catch(() => {});
    _txSetButtonPhase('running');
  }

  // ── Verify checksum ───────────────────────────────────────────────────────

  async function _txVerify() {
    if (_txVerifying) return;
    const scope = _txLastScope;
    if (!scope) { showMessage('Run a preview first to set the scope.', 4000); return; }

    _txVerifying = true;
    const verifyBtn     = _txEl('txVerifyBtn');
    const verifyEl      = _txEl('txVerifyResult');
    const progressWrap  = _txEl('txProgressWrap');
    const progressFill  = _txEl('txProgressFill');
    const progressLabel = _txEl('txProgressLabel');

    if (verifyBtn) { verifyBtn.disabled = true; verifyBtn.textContent = 'Verifying…'; }

    // Reset progress bar for checksum use
    if (progressWrap) {
      progressWrap.removeAttribute('hidden');
      if (progressFill)  progressFill.style.width = '0%';
      if (progressLabel) progressLabel.textContent = 'Checksum 0 / 0';
    }

    if (verifyEl) {
      verifyEl.removeAttribute('hidden');
      verifyEl.className   = 'tx-verify-result';
      verifyEl.textContent = 'Checksum verification\nStarting…';
    }

    // Poll verify progress while the IPC call runs (await does not block setInterval)
    const verifyPoll = setInterval(async () => {
      const st = await window.api.getTransferExportStatus().catch(() => null);
      if (!st || st.verifyStatus !== 'verifying') return;
      if (!verifyEl) return;
      const done    = st.verifyDone    || 0;
      const total   = st.verifyTotal   || 0;
      const failed  = st.verifyFailed  || 0;
      const missing = st.verifyMissing || 0;

      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      if (progressFill)  progressFill.style.width = pct + '%';
      if (progressLabel) progressLabel.textContent = `Checksum ${done.toLocaleString()} / ${total.toLocaleString()}`;

      let text = `Checksum verification\n${done.toLocaleString()} / ${total.toLocaleString()} selected files verified`;
      if (st.verifyCurrent) text += `\nCurrent: ${st.verifyCurrent}`;
      text += `\nFailed: ${failed} · Missing: ${missing}`;
      verifyEl.className   = 'tx-verify-result';
      verifyEl.textContent = text;
    }, 800);

    let result;
    try { result = await window.api.verifyTransferExport(scope); } catch (e) {
      result = { ok: false, error: e.message };
    }

    clearInterval(verifyPoll);
    _txVerifying = false;
    if (verifyBtn) { verifyBtn.disabled = false; verifyBtn.textContent = 'Verify Checksum'; }
    if (progressWrap) progressWrap.setAttribute('hidden', '');

    if (!verifyEl) return;
    verifyEl.removeAttribute('hidden');

    if (!result || !result.ok) {
      verifyEl.className   = 'tx-verify-result fail';
      verifyEl.textContent = 'Checksum error: ' + (result?.error || result?.reason || 'unknown');
      return;
    }

    const totalFiles = (result.verified || 0) + (result.failed || 0) + (result.missing || 0);
    if (result.status === 'verified') {
      verifyEl.className   = 'tx-verify-result ok';
      verifyEl.textContent = `Checksum: Verified — ${result.verified.toLocaleString()} / ${totalFiles.toLocaleString()} selected files`;
    } else {
      verifyEl.className   = 'tx-verify-result fail';
      verifyEl.textContent = `Checksum: Partial — ${result.verified.toLocaleString()} verified · ${result.failed} failed · ${result.missing} missing`;
    }
  }

  // ── Status polling ────────────────────────────────────────────────────────

  function _txStartPoll() {
    _txStopPoll();
    _txEtaSamples   = [];
    _txSpeedSamples = [];
    _txPollTimer = setInterval(async () => {
      const status = await window.api.getTransferExportStatus().catch(() => null);
      if (!status) return;
      _txApplyStatus(status);
      if (!status.running) {
        _txStopPoll();
        _txRunning = false;
      }
    }, 800);
  }

  function _txStopPoll() {
    if (_txPollTimer) { clearInterval(_txPollTimer); _txPollTimer = null; }
  }

  function _txApplyStatus(status) {
    const box = _txEl('txStatusBox');
    if (!box) return;
    box.removeAttribute('hidden');

    // Read backup-update mode from the service status so progress stays correct
    // even if the modal is closed and reopened mid-export (which resets _txScanMode).
    const isBackupUpdate = !!(status.backupUpdate);

    // Box class
    box.className = 'tx-status-box';
    if (status.paused)          box.classList.add('tx-paused');
    else if (status.running)    box.classList.add('tx-running');
    else if (status.result?.ok) box.classList.add('tx-done');
    else if (status.result)     box.classList.add('tx-error');
    else                        box.classList.add('tx-idle');

    // Batch info
    const batchInfoEl = _txEl('txBatchInfo');
    if (batchInfoEl) {
      if (status.running && status.batchCount > 0) {
        batchInfoEl.textContent = `Batch ${status.batchIndex + 1} / ${status.batchCount}: ${status.batchName || ''}`;
      } else {
        batchInfoEl.textContent = '';
      }
    }

    // Progress bar
    const progressWrap = _txEl('txProgressWrap');
    const progressFill = _txEl('txProgressFill');
    const progressLabel = _txEl('txProgressLabel');
    if (progressWrap && status.total > 0) {
      progressWrap.removeAttribute('hidden');
      // Backup-update mode: only actually-copied files count toward progress.
      // Up-to-date skipped files are encountered during the walk but are not part of
      // the queued total, so including them inflates done above total.
      // isBackupUpdate comes from service state — reliable even after modal reopen.
      const doneRaw = isBackupUpdate
        ? (status.copied || 0)
        : (status.copied || 0) + (status.skipped || 0) + (status.renamed || 0);
      const done = Math.min(doneRaw, status.total);
      const pct  = Math.min(100, Math.round((done / status.total) * 100));
      if (progressFill)  progressFill.style.width = pct + '%';
      if (progressLabel) progressLabel.textContent = `${done.toLocaleString()} / ${status.total.toLocaleString()}`;
    } else if (progressWrap) {
      progressWrap.setAttribute('hidden', '');
    }

    // Counters
    _txEl('txStCopied').textContent  = status.copied  ?? 0;
    _txEl('txStSkipped').textContent = status.skipped ?? 0;
    _txEl('txStRenamed').textContent = status.renamed ?? 0;
    // Backup-update: changed/conflict files left for review (not copied) — reported separately.
    const changedSkipped = status.changedSkipped ?? 0;
    const chWrap = _txEl('txStChangedWrap');
    if (chWrap) {
      _txEl('txStChanged').textContent = changedSkipped;
      chWrap.style.display = changedSkipped > 0 ? '' : 'none';
    }
    _txEl('txStErrors').textContent  = status.result?.errorCount ?? status.errors?.length ?? 0;

    // Current folder + file
    const active = status.running || status.paused;
    const folderEl = _txEl('txStFolder');
    const fileEl   = _txEl('txStFile');
    if (folderEl && fileEl) {
      if (active) {
        const { folderLabel, fileLabel } = _txSplitCurrentPath(status.currentDir, status.current);
        folderEl.textContent = 'Folder: ' + folderLabel;
        fileEl.textContent   = 'File: '   + fileLabel;
      } else {
        folderEl.textContent = '';
        fileEl.textContent   = '';
      }
    }

    // Status headline
    const headlineEl = _txEl('txStatusHeadline');
    if (headlineEl) {
      if (status.paused) {
        headlineEl.textContent = 'Export paused';
      } else if (status.running) {
        headlineEl.textContent = 'Export in progress — Copying files';
      } else if (status.result?.ok) {
        const isPartial = status.result.status === 'partial';
        headlineEl.textContent = isPartial ? 'Export completed with errors' : 'Export complete';
      } else if (status.result) {
        headlineEl.textContent = 'Export failed';
      } else {
        headlineEl.textContent = '';
      }
    }

    // ETA (rolling 30-second window, file-count based)
    const etaEl = _txEl('txStatusEta');
    if (etaEl) {
      if (status.running && !status.paused && status.total > 0) {
        const doneRaw = isBackupUpdate
          ? (status.copied || 0)
          : (status.copied || 0) + (status.skipped || 0) + (status.renamed || 0);
        const done = Math.min(doneRaw, status.total);
        const now  = Date.now();
        _txEtaSamples.push({ ts: now, done });
        // keep only samples from the last 30 seconds
        const cutoff = now - 30000;
        _txEtaSamples = _txEtaSamples.filter(s => s.ts >= cutoff);
        let etaText = 'Estimating…';
        if (_txEtaSamples.length >= 2) {
          const oldest = _txEtaSamples[0];
          const elapsed = (now - oldest.ts) / 1000;
          const filesProcessed = done - oldest.done;
          if (filesProcessed > 0 && elapsed > 0) {
            const remaining = status.total - done;
            const secLeft = Math.round((remaining / filesProcessed) * elapsed);
            etaText = 'Estimated remaining: ' + _txFormatEta(secLeft);
          }
        }
        etaEl.textContent = etaText;
        etaEl.removeAttribute('hidden');
      } else if (status.paused) {
        etaEl.textContent = 'Estimated remaining: Paused';
        etaEl.removeAttribute('hidden');
      } else if (status.result) {
        etaEl.textContent = status.result.ok && status.result.status !== 'partial' ? 'Estimated remaining: Complete' : '';
        if (etaEl.textContent) etaEl.removeAttribute('hidden'); else etaEl.setAttribute('hidden', '');
      } else {
        etaEl.setAttribute('hidden', '');
        etaEl.textContent = '';
      }
    }

    // Speed (rolling 30-second window, byte-based)
    const speedEl = _txEl('txStatusSpeed');
    if (speedEl) {
      if (status.running && !status.paused) {
        const bytes = status.copiedBytes || 0;
        const now   = Date.now();
        _txSpeedSamples.push({ ts: now, bytes });
        const cutoff = now - 30000;
        _txSpeedSamples = _txSpeedSamples.filter(s => s.ts >= cutoff);
        let speedText = 'Speed: Estimating…';
        if (_txSpeedSamples.length >= 2) {
          const oldest     = _txSpeedSamples[0];
          const elapsed    = (now - oldest.ts) / 1000;
          const bytesDelta = bytes - oldest.bytes;
          if (bytesDelta > 0 && elapsed > 0) {
            speedText = 'Speed: ' + _txFormatSpeed(bytesDelta / elapsed / (1024 * 1024));
          }
        }
        speedEl.textContent = speedText;
        speedEl.removeAttribute('hidden');
      } else if (status.paused) {
        speedEl.textContent = 'Speed: Paused';
        speedEl.removeAttribute('hidden');
      } else {
        speedEl.setAttribute('hidden', '');
        speedEl.textContent = '';
      }
    }

    // Data size (queued bytes in backup-update mode; copied bytes only otherwise)
    const dataSizeEl = _txEl('txDataSize');
    if (dataSizeEl) {
      const copiedBytes = status.copiedBytes || 0;
      const totalBytes  = status.totalBytes  || 0;
      if (status.running || status.paused || status.result) {
        if (totalBytes > 0) {
          dataSizeEl.textContent = `Data: ${formatSize(copiedBytes)} / ${formatSize(totalBytes)}`;
          dataSizeEl.removeAttribute('hidden');
        } else if (copiedBytes > 0) {
          dataSizeEl.textContent = `Data: ${formatSize(copiedBytes)}`;
          dataSizeEl.removeAttribute('hidden');
        } else {
          dataSizeEl.setAttribute('hidden', '');
          dataSizeEl.textContent = '';
        }
      } else {
        dataSizeEl.setAttribute('hidden', '');
        dataSizeEl.textContent = '';
      }
    }

    // Footer note + button phase
    const noteEl = _txEl('txFooterNote');
    if (status.paused) {
      if (noteEl) noteEl.textContent = 'Paused';
      _txSetButtonPhase('paused');
    } else if (status.running) {
      if (noteEl) noteEl.textContent = 'Exporting…';
      _txSetButtonPhase('running');
    } else if (status.result?.ok) {
      const isPartial = status.result.status === 'partial';
      if (noteEl) noteEl.textContent = isPartial ? 'Errors' : 'Done';
      _txSetButtonPhase(isPartial ? 'failed' : 'done');
    } else if (status.result) {
      if (noteEl) noteEl.textContent = 'Failed';
      _txSetButtonPhase('failed');
    } else {
      if (noteEl) noteEl.textContent = 'Ready';
      _txSetButtonPhase('idle');
    }
  }

  // ── Tree status badges (read-only; populated from scan result) ───────────────

  function _txClearTreeStatus() {
    _txEl('txScopeTree')?.querySelectorAll('.tx-tree-status').forEach(el => el.remove());
  }

  function _txNodeStatus(fst) {
    if (!fst) return 'unknown';
    if (fst.changed > 0)              return 'review';
    if (fst.new > 0 && fst.same > 0)  return 'partial';
    if (fst.new > 0)                   return 'not-copied';
    if (fst.controlUpdate > 0)         return 'partial';
    if (fst.same > 0)                  return 'up-to-date';
    return 'unknown';
  }

  function _txAggregateStatus(statuses) {
    const known = statuses.filter(s => s !== 'unknown');
    if (!known.length) return 'unknown';
    if (known.includes('review'))      return 'review';
    if (known.includes('partial'))     return 'partial';
    const hasNew  = known.includes('not-copied');
    const hasSame = known.includes('up-to-date');
    if (hasNew && hasSame) return 'partial';
    if (hasNew)  return 'not-copied';
    if (hasSame) return 'up-to-date';
    return 'unknown';
  }

  function _txSetTreeBadge(rowEl, status) {
    let badge = rowEl.querySelector('.tx-tree-status');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'tx-tree-status';
      rowEl.appendChild(badge);
    }
    badge.dataset.status = status;
    const labels = { 'up-to-date': '✓ Up to date', 'partial': 'Partial', 'review': 'Needs review', 'not-copied': 'Not copied' };
    const label = labels[status] || '';
    badge.textContent = label;
    badge.hidden = !label;
  }

  function _txApplyTreeStatus() {
    if (!_txScanResult || !_txTree.length) return;
    const { folderStats, nasRoot } = _txScanResult;
    if (!folderStats || !nasRoot) return;

    const treeEl = _txEl('txScopeTree');
    if (!treeEl) return;

    const sep   = nasRoot.endsWith('/') ? nasRoot : nasRoot + '/';
    const relOf = fp => fp.startsWith(sep) ? fp.slice(sep.length) : fp;

    _txTree.forEach((coll, ci) => {
      const evStatuses = [];

      coll.events.forEach((ev, ei) => {
        const leafStatuses = [];

        ev.folders.forEach((fold, fi) => {
          const foldKey    = relOf(fold.path);
          const foldStatus = _txNodeStatus(folderStats[foldKey]);
          leafStatuses.push(foldStatus);
          const cb    = treeEl.querySelector(`input.tx-cb-fold[data-ci="${ci}"][data-ei="${ei}"][data-fi="${fi}"]`);
          const rowEl = cb?.closest('.tx-tree-row');
          if (rowEl) _txSetTreeBadge(rowEl, foldStatus);
        });

        // Event root files are a separate scan unit keyed by the event folder itself
        const evKey        = relOf(ev.path);
        const evRootStatus = _txNodeStatus(folderStats[evKey]);
        if (evRootStatus !== 'unknown') leafStatuses.push(evRootStatus);

        const evStatus = _txAggregateStatus(leafStatuses.length ? leafStatuses : ['unknown']);
        evStatuses.push(evStatus);
        const evCb    = treeEl.querySelector(`input.tx-cb-ev[data-ci="${ci}"][data-ei="${ei}"]`);
        const evRowEl = evCb?.closest('.tx-tree-row');
        if (evRowEl) _txSetTreeBadge(evRowEl, evStatus);
      });

      const collStatus = _txAggregateStatus(evStatuses.length ? evStatuses : ['unknown']);
      const collCb     = treeEl.querySelector(`input.tx-cb-coll[data-ci="${ci}"]`);
      const collRowEl  = collCb?.closest('.tx-tree-row');
      if (collRowEl) _txSetTreeBadge(collRowEl, collStatus);
    });
  }

  function _txSplitCurrentPath(currentDir, current) {
    const fileName = current || '';
    if (!currentDir) return { folderLabel: fileName ? 'Preparing…' : '…', fileLabel: fileName || 'Waiting…' };
    // Normalise separators, then take last 3 meaningful segments
    const parts = currentDir.replace(/\\/g, '/').split('/').filter(Boolean);
    // Drop leading volume/root noise: /Volumes/DriveName or drive letters
    let start = 0;
    if (parts[0] === 'Volumes' && parts.length > 1) start = 2;
    const useful = parts.slice(start);
    const label  = useful.slice(-3).join(' / ') || useful.join(' / ') || currentDir;
    return { folderLabel: label, fileLabel: fileName || 'Waiting…' };
  }

  function _txFormatEta(sec) {
    if (sec < 60) return '< 1 min';
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    if (h === 0) return m + ' min';
    return h + ' hr ' + m + ' min';
  }

  function _txFormatSpeed(mbps) {
    if (mbps < 10)   return mbps.toFixed(1) + ' MB/s';
    if (mbps < 1000) return Math.round(mbps) + ' MB/s';
    return (mbps / 1024).toFixed(1) + ' GB/s';
  }

  // ── Event listeners ───────────────────────────────────────────────────────

  document.getElementById('alocTransferExportBtn')?.addEventListener('click', () => {
    _alocClose();
    _txOpen();
  });

  // While a transfer is active, the close/Escape affordance minimizes (runs in background) —
  // it never cancels the job. When idle, it closes normally.
  _txEl('txCloseBtn')?.addEventListener('click', () => { if (_txRunning) _txMinimize(); else _txClose(); });
  _txEl('txMinimizeBtn')?.addEventListener('click', _txMinimize);
  _txEl('txDoneBtn')?.addEventListener('click', _txClose);

  _txEl('transferExportModal')?.addEventListener('click', e => {
    if (e.target === _txEl('transferExportModal') && !_txRunning) _txClose();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && _txEl('transferExportModal')?.classList.contains('open')) {
      if (_txRunning) _txMinimize(); else _txClose();
    }
  });

  // Register the reopen hook so the persistent pill can restore this modal.
  _transferMonitor.setReopenExport(_txOpen);

  _txEl('txChooseDriveBtn')?.addEventListener('click', async () => {
    const chosen = normalizePickedPath(await window.api.chooseTransferRoot());
    if (!chosen) return;
    const driveEl = _txEl('txDrivePath');
    if (driveEl) { driveEl.textContent = chosen; driveEl.classList.remove('tx-unset'); }
    _txEl('txPreviewBox')?.setAttribute('hidden', '');
    _txEl('txStatusBox')?.setAttribute('hidden', '');
    _txEl('txResumeOffer')?.setAttribute('hidden', '');
    _txEl('txExportBtn').disabled = true;
    _txLastScope    = null;
    _txScanMode     = false;
    _txScanResult   = null;
    _txClearTreeStatus();
    _txEl('txScanReview')?.setAttribute('hidden', '');
  });

  _txEl('txSelectAllBtn')?.addEventListener('click', () => {
    const treeEl = _txEl('txScopeTree');
    if (!treeEl) return;
    treeEl.querySelectorAll('.tx-cb-coll,.tx-cb-ev,.tx-cb-fold').forEach(cb => { cb.checked = true; cb.indeterminate = false; });
    _txInvalidatePreview();
  });
  _txEl('txSelectNoneBtn')?.addEventListener('click', () => {
    const treeEl = _txEl('txScopeTree');
    if (!treeEl) return;
    treeEl.querySelectorAll('.tx-cb-coll,.tx-cb-ev,.tx-cb-fold').forEach(cb => { cb.checked = false; cb.indeterminate = false; });
    _txInvalidatePreview();
  });

  _txEl('txPurposeGroup')?.addEventListener('change', e => {
    if (e.target.name === 'txPurpose') {
      _txPurpose = e.target.value;
      _txInvalidatePreview();
    }
  });

  _txEl('txScanBtn')?.addEventListener('click',         _txScanBackup);
  _txEl('txPreviewBtn')?.addEventListener('click',      _txPreview);
  _txEl('txExportBtn')?.addEventListener('click',       _txStartExport);
  _txEl('txPauseBtn')?.addEventListener('click',        _txPause);
  _txEl('txResumeInlineBtn')?.addEventListener('click', _txResumeInline);
  _txEl('txVerifyBtn')?.addEventListener('click',       _txVerify);
  _txEl('txResumeBtn')?.addEventListener('click',       _txResumeFromCheckpoint);
  _txEl('txStartFreshBtn')?.addEventListener('click',   _txStartFresh);

  // Source mode selector
  _txEl('txSourceModeGroup')?.querySelectorAll('input[type=radio]').forEach(r => {
    r.addEventListener('change', () => { if (r.checked) _txApplySourceMode(r.value); });
  });

  // Custom folder pickers
  _txEl('txChooseCustomSrcBtn')?.addEventListener('click', async () => {
    const p = normalizePickedPath(await window.api.chooseCustomSrcFolder().catch(() => null));
    if (!p) return;
    _txCustomSrc = p;
    _txUpdateCustomUI();
    _txInvalidatePreview();
  });

  _txEl('txChooseCustomDestBtn')?.addEventListener('click', async () => {
    const p = normalizePickedPath(await window.api.chooseCustomDestFolder().catch(() => null));
    if (!p) return;
    _txCustomDest          = p;
    _txResumeCheckpoint    = null;
    _txResumeNeedsSrcPick  = false;
    _txResumeAltSrc        = null;
    _txResumeAltSrcValid   = false;
    _txUpdateCustomUI();
    _txInvalidatePreview();

    // Reset resume offer UI before re-evaluating.
    _txEl('txResumeOffer')?.setAttribute('hidden', '');
    _txEl('txResumeChooseSrcBtn')?.setAttribute('hidden', '');
    _txEl('txResumeValidationMsg')?.setAttribute('hidden', '');
    const resumeBtn = _txEl('txResumeBtn');
    if (resumeBtn) resumeBtn.disabled = false;

    const ckpt = await window.api.getCustomTransferExportCheckpoint({ customDestRoot: p }).catch(() => null);
    if (!ckpt || ckpt.status === 'complete') return;

    _txResumeCheckpoint = ckpt;
    const done  = ckpt.batches?.filter(b => b.status === 'complete').length ?? 0;
    const total = ckpt.batches?.length ?? 0;
    const msgEl = _txEl('txResumeMsg');

    // Check whether the original source folder is still accessible and valid.
    const srcCheck = ckpt.nasRoot
      ? await window.api.validateCustomExportSource({ customSrcRoot: ckpt.nasRoot, customDestRoot: p }).catch(() => null)
      : null;

    if (srcCheck?.ok) {
      // Same device or already-verified path — offer direct resume.
      _txResumeNeedsSrcPick = false;
      if (msgEl) msgEl.textContent = `A previous custom export was interrupted (${done} / ${total} batches done).`;
    } else {
      // Original source unreachable — require user to reselect source.
      _txResumeNeedsSrcPick = true;
      if (resumeBtn) resumeBtn.disabled = true;
      _txEl('txResumeChooseSrcBtn')?.removeAttribute('hidden');
      if (msgEl) msgEl.textContent = 'Source folder not found on this device. Choose the source folder to resume.';
    }
    _txEl('txResumeOffer')?.removeAttribute('hidden');
  });

  // Cross-device resume: user picks source folder to validate against checkpoint.
  _txEl('txResumeChooseSrcBtn')?.addEventListener('click', async () => {
    if (!_txCustomDest) return;
    const p = normalizePickedPath(await window.api.chooseCustomSrcFolder().catch(() => null));
    if (!p) return;

    const validationEl = _txEl('txResumeValidationMsg');
    if (validationEl) { validationEl.textContent = 'Validating source folder…'; validationEl.removeAttribute('hidden'); }

    const result = await window.api.validateCustomExportSource({ customSrcRoot: p, customDestRoot: _txCustomDest }).catch(() => null);

    if (result?.ok) {
      _txResumeAltSrc      = p;
      _txResumeAltSrcValid = true;
      const resumeBtn = _txEl('txResumeBtn');
      if (resumeBtn) resumeBtn.disabled = false;
      const msgEl = _txEl('txResumeMsg');
      if (msgEl) msgEl.textContent = 'Source folder verified. Ready to resume.';
      if (validationEl) validationEl.setAttribute('hidden', '');
    } else {
      _txResumeAltSrc      = null;
      _txResumeAltSrcValid = false;
      const resumeBtn = _txEl('txResumeBtn');
      if (resumeBtn) resumeBtn.disabled = true;
      if (validationEl) { validationEl.textContent = 'Selected source folder does not match this backup job.'; }
    }
  });

})();

// ─────────────────────────────────────────────────────────────────────────────
// Transfer Import modal — structure-aware scope tree, Scan for New Data
// (incremental/update import), staggered batch import with pause/resume
// ─────────────────────────────────────────────────────────────────────────────

(function () {
  // ── State ────────────────────────────────────────────────────────────────

  let _tiTree         = [];   // mixed list from getTransferImportTree(): [{type:'collection'|'event'|'external', ...}]
  let _tiPollTimer    = null;
  let _tiRunning      = false;
  let _tiLastScope    = null;
  let _tiVerifying    = false;
  let _tiScanMode     = false;   // true after a successful Scan → next Import is an Update Import
  let _tiScanResult   = null;    // last successful scanImportSync result (incl. scanFingerprint); null when invalidated
  let _tiEtaSamples   = [];
  let _tiSpeedSamples = [];

  // Destination state. null = use the authoritative Active/Main Archive Root resolution
  // (see main.js's _resolveEffectiveArchiveRoot); a path = an explicit operator override for
  // THIS modal session only — never written to settings, never persisted across a close/
  // reopen (reset in _tiOpen, matching the Transfer Import brief's Scenario D/requirement 7).
  let _tiCustomDestRoot = null;
  let _tiDestStatus     = null;  // last result from window.api.checkTransferImportDestination

  // ── Helpers ───────────────────────────────────────────────────────────────

  function _tiEl(id) { return document.getElementById(id); }

  function _esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _tiUnresolvedReasonText(reason) {
    const msgs = {
      'no-existing-collection-found':  'No matching Event was found anywhere in the Main Archive Root.',
      'ambiguous-archive-match':       'This Event matches more than one existing Collection — cannot resolve automatically.',
      'destination-lookup-failed':     'Could not determine whether this Collection already exists at the destination — check destination permissions and try again.',
      'destination-name-conflict':     'A file (not a folder) already occupies this name at the destination — resolve the conflict manually before importing.',
    };
    return msgs[reason] || 'Destination could not be resolved — this item will not be imported.';
  }

  // Informational only — paired with destinationStatus 'resolved', never 'unresolved'. The
  // folder's own name is the destination Collection name; nothing is guessed (see
  // transferImportService.js's scanImportTree comment for the full reasoning).
  function _tiNewCollectionReasonText(name) {
    return `"${name}" does not exist yet in the Main Archive Root — it will be created when you import.`;
  }

  function _tiSetButtonPhase(phase) {
    // phase: 'idle' | 'scanning' | 'running' | 'paused' | 'done' | 'failed'
    const importBtn    = _tiEl('tiImportBtn');
    const pauseBtn      = _tiEl('tiPauseBtn');
    const resumeInline  = _tiEl('tiResumeInlineBtn');
    const verifyBtn     = _tiEl('tiVerifyBtn');
    if (!importBtn) return;

    const activePhase   = phase === 'running' || phase === 'paused';
    const scanningPhase = phase === 'scanning';
    importBtn.hidden    = phase !== 'idle';
    importBtn.disabled  = phase !== 'idle';
    pauseBtn.hidden     = phase !== 'running';
    resumeInline.hidden = phase !== 'paused';
    verifyBtn.hidden    = phase !== 'done';
    const minBtn = _tiEl('tiMinimizeBtn');
    if (minBtn) minBtn.hidden = !activePhase;

    // 'done' (a successful/partial completion) must NOT hide Scan/Preview — unlike 'failed',
    // which already left them visible, 'done' previously hid both with no way back short of
    // closing the modal (and reopening re-applied the same persisted backend result, so even
    // that didn't help). The completed result may stay visible; it must never block starting
    // another operation. See the consecutive-import bug this fixes.
    // Preview's .disabled is also phase-driven now, not left solely to _tiPreview()'s own
    // start/end toggle — _tiStartImport() disables it while a run starts, and nothing but a
    // SUCCESSFUL Preview call used to clear that, a chicken-and-egg deadlock once Preview is
    // the only clickable path to trigger that very call (found live while reproducing the
    // analogous Export defect). _tiPreview()'s own in-flight disable during its async call
    // still works exactly as before; it just can no longer get stuck true afterward.
    const scanBtn    = _tiEl('tiScanBtn');
    const previewBtn = _tiEl('tiPreviewBtn');
    if (scanBtn)    { scanBtn.hidden = activePhase; scanBtn.disabled = scanningPhase; }
    if (previewBtn) { previewBtn.hidden = activePhase || scanningPhase; previewBtn.disabled = activePhase || scanningPhase; }

    // Changing destination mid-copy is prevented, not just handled after the fact (see the
    // button's own click-guard too) — section 5's "a destination change during an active
    // copy is prevented or handled safely."
    const changeDestBtn = _tiEl('tiChangeDestBtn');
    if (changeDestBtn) changeDestBtn.disabled = activePhase;

    // Lock tree during active operation; permanently-unresolved checkboxes stay disabled.
    const treeEl = _tiEl('tiScopeTree');
    if (treeEl) {
      const locked = phase === 'running' || phase === 'paused';
      treeEl.querySelectorAll('input[type=checkbox]').forEach(cb => {
        cb.disabled = locked || cb.dataset.unresolved === 'true';
      });
      const selAll  = _tiEl('tiSelectAllBtn');
      const selNone = _tiEl('tiSelectNoneBtn');
      if (selAll)  selAll.disabled  = locked;
      if (selNone) selNone.disabled = locked;
    }
  }

  // ── Open / Close ─────────────────────────────────────────────────────────

  function _tiClose() {
    _tiEl('transferImportModal')?.classList.remove('open');
    document.body.style.overflow = '';
    _tiStopPoll();
    _tiRunning   = false;
    _tiVerifying = false;
  }

  // Hide the modal without cancelling — the import job keeps running in the main process.
  function _tiMinimize() {
    _tiEl('transferImportModal')?.classList.remove('open');
    document.body.style.overflow = '';
    _tiStopPoll();
    _tiRunning = false;
    _transferMonitor.start();
  }

  // Resolves and displays the current destination (Active Archive Root by default, Main
  // only when it is also Active, or an explicit _tiCustomDestRoot override), and reflects
  // its live reachability — reusing the exact same preflight runImport() itself applies
  // (abb4729), never a second guess. Scenario C: an unreachable destination is shown
  // clearly and Import is disabled; it is never silently replaced with a different root.
  // Disable-only guard: forces Import/Scan/Preview off while the current destination is
  // unset or unreachable, regardless of what any other code path (a fresh Preview,
  // _tiSetButtonPhase('idle') on open — which unconditionally sets scanBtn.disabled =
  // false for the idle phase) might otherwise set. Never enables any button itself.
  function _tiEnforceDestinationGate() {
    if (_tiRunning) return;
    const destBad = !_tiDestStatus?.path || !_tiDestStatus.reachable;
    if (!destBad) return;
    const importBtn  = _tiEl('tiImportBtn');
    const scanBtn     = _tiEl('tiScanBtn');
    const previewBtn  = _tiEl('tiPreviewBtn');
    if (importBtn)  importBtn.disabled  = true;
    if (scanBtn)     scanBtn.disabled    = true;
    if (previewBtn)  previewBtn.disabled = true;
  }

  async function _tiRefreshDestination() {
    let status;
    try { status = await window.api.checkTransferImportDestination(_tiCustomDestRoot); }
    catch { status = null; }
    _tiDestStatus = status;

    const destEl  = _tiEl('tiMainArchivePath');
    const noteEl  = _tiEl('tiDestNote');
    const labelEl = _tiEl('tiDestLabel');
    if (destEl) {
      destEl.textContent = status?.path || 'Not set';
      destEl.classList.toggle('tx-unset', !status?.path);
    }
    if (labelEl) {
      labelEl.textContent =
        status?.source === 'custom'                       ? 'Destination (custom)' :
        status?.source === 'main'                          ? 'Destination (Main Archive Root)' :
        (status?.source === 'active' || status?.source === 'override') ? 'Destination (Active Archive Root)' :
        'Destination';
    }
    if (noteEl) {
      if (!status?.path) {
        noteEl.textContent = 'No destination is set. Choose one or set an Active/Main Archive Root.';
        noteEl.className = 'aloc-validation warn';
        noteEl.removeAttribute('hidden');
      } else if (!status.reachable) {
        noteEl.textContent = _tiDestinationUnreachableText(status.reachReason, status.reachCode);
        noteEl.className = 'aloc-validation err';
        noteEl.removeAttribute('hidden');
      } else {
        noteEl.setAttribute('hidden', '');
      }
    }

    // Destination unreachability is a one-way, override-nothing-else gate: it only ever
    // FORCES Import disabled, never enables it — enabling is Preview/Scan's job alone (an
    // unchanged destination that's already reachable must never fight the existing "scope
    // changed since last Preview" gate). Applied again, last, at the end of _tiOpen()'s own
    // flow so a later _tiSetButtonPhase('idle') call can't silently re-enable it either.
    _tiEnforceDestinationGate();

    return status;
  }

  // Shared by modal-open and "Change Destination": re-resolves the destination, loads the
  // scope tree against it (or shows a blocked message if unreachable), and re-checks for an
  // interrupted checkpoint under that SAME destination — never the stale literal Main
  // Archive Root. Returns the destination status so the caller can branch further.
  async function _tiReloadForDestination() {
    const destStatus = await _tiRefreshDestination();

    const scanBtn    = _tiEl('tiScanBtn');
    const previewBtn = _tiEl('tiPreviewBtn');
    const destOk = !!(destStatus?.path && destStatus.reachable);
    if (destOk) {
      await _tiLoadTree();
      if (scanBtn)    scanBtn.disabled    = false;
      if (previewBtn) previewBtn.disabled = false;
    } else {
      const treeEl = _tiEl('tiScopeTree');
      if (treeEl) treeEl.innerHTML = '<div class="tx-empty-note">Choose a reachable destination to load scope.</div>';
      _tiTree = [];
      if (scanBtn)    scanBtn.disabled    = true;
      if (previewBtn) previewBtn.disabled = true;
    }

    _tiEl('tiResumeOffer')?.setAttribute('hidden', '');
    const checkpoint = destOk ? await window.api.getTransferImportCheckpoint(_tiCustomDestRoot).catch(() => null) : null;
    if (checkpoint && checkpoint.status !== 'complete') {
      const done  = checkpoint.batches?.filter(b => b.status === 'complete').length ?? 0;
      const total = checkpoint.batches?.length ?? 0;
      const msgEl = _tiEl('tiResumeMsg');
      if (msgEl) msgEl.textContent = `A previous import was interrupted (${done} / ${total} batches done).`;
      _tiEl('tiResumeOffer')?.removeAttribute('hidden');
    }

    return destStatus;
  }

  async function _tiOpen() {
    const overlay = _tiEl('transferImportModal');
    if (!overlay || overlay.classList.contains('open')) return;

    // Any prior scan is invalidated on every (re)open — see plan §5f. The destination
    // override is ALSO reset here: closing and reopening restores the authoritative
    // Active/Main Archive Root as the default (requirement 7) — a custom destination is
    // an explicit override for one working session, not a sticky preference.
    _tiScanMode       = false;
    _tiScanResult     = null;
    _tiCustomDestRoot = null;

    // Populate Transfer Drive path (read-only display)
    const savedTransferRoot = await window.api.getTransferRoot().catch(() => null);
    const driveEl = _tiEl('tiDrivePath');
    if (driveEl) {
      driveEl.textContent = savedTransferRoot || 'Not set';
      driveEl.classList.toggle('tx-unset', !savedTransferRoot);
    }

    await _tiReloadForDestination();

    const importStatus = await window.api.getTransferImportStatus().catch(() => null);
    if (importStatus && (importStatus.running || importStatus.paused || importStatus.result)) {
      _tiApplyStatus(importStatus);
      if (importStatus.running && !importStatus.paused) {
        _tiRunning = true;
        _tiStartPoll();
      }
    } else {
      _tiEl('tiStatusBox')?.setAttribute('hidden', '');
      _tiSetButtonPhase('idle');
    }

    // Applied last: _tiSetButtonPhase('idle') unconditionally re-enables Import for the
    // default "ready with whatever is currently selected" case — an unreachable destination
    // must override that, not be overridden by it.
    _tiEnforceDestinationGate();

    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  // ── Scope tree ────────────────────────────────────────────────────────────
  // Mixed list: Collection nodes (Events nested, may have unresolved siblings and non-Event
  // externalFolders), direct Event nodes rendered at root with NO synthetic Collection
  // wrapper, and root-level external nodes (always unresolved — never land at archive root).

  async function _tiLoadTree() {
    const treeEl = _tiEl('tiScopeTree');
    if (!treeEl) return;

    treeEl.innerHTML = '<div class="tx-empty-note">Loading…</div>';

    let result;
    try { result = await window.api.getTransferImportTree(_tiCustomDestRoot); } catch { result = null; }

    if (!result || !result.ok || !result.tree || result.tree.length === 0) {
      const reason = result?.reason;
      const msg = reason === 'transfer-root-not-set'
        ? 'Transfer Drive is not set.'
        : reason === 'destination-not-set'
        ? 'No destination is set. Choose one or set an Active/Main Archive Root.'
        : reason === 'transfer-root-unreadable'
        ? 'Transfer Drive is offline or unreadable.'
        : 'No importable content found on Transfer Drive.';
      treeEl.innerHTML = `<div class="tx-empty-note">${msg}</div>`;
      _tiTree = [];
      return;
    }

    _tiTree = result.tree;
    const html = [];

    const rowAttrs   = (status, reason) => status === 'unresolved' ? ` data-unresolved="true" title="${_esc(_tiUnresolvedReasonText(reason))}"` : '';
    const cbAttrs    = status => status === 'unresolved' ? ' disabled data-unresolved="true"' : ' checked data-unresolved="false"';
    const unresolvedBadge = status => status === 'unresolved' ? '<span class="tx-tree-status" data-status="review">⚠ Unresolved</span>' : '';
    const newCollBadge = (status, reason) => (status === 'resolved' && reason === 'new-collection')
      ? '<span class="tx-tree-status" data-status="new">New Collection</span>' : '';

    _tiTree.forEach((node, ti) => {
      if (node.type === 'collection') {
        html.push(
          `<div class="tx-tree-node" data-ti="${ti}">` +
          `<div class="tx-tree-row tx-tree-row-coll"${node.isNewCollection ? ` title="${_esc(_tiNewCollectionReasonText(node.name))}"` : ''}>` +
          `<input type="checkbox" class="ti-cb-coll" data-ti="${ti}" checked>` +
          `<span class="tx-tree-arrow" data-ti="${ti}">▶</span>` +
          `<span class="tx-tree-name" title="${_esc(node.path)}">${_esc(node.name)}</span>` +
          (node.isNewCollection ? '<span class="tx-tree-status" data-status="new">New Collection</span>' : '') +
          `</div>` +
          `<div class="tx-tree-children tx-collapsed" data-coll-children="${ti}">`
        );

        node.events.forEach((ev, ei) => {
          const hasChildren = ev.folders.length > 0 || (ev.files || []).length > 0;
          html.push(
            `<div class="tx-tree-node tx-generic-node" data-ti="${ti}" data-ei="${ei}">` +
            `<div class="tx-tree-row tx-tree-row-ev"${rowAttrs(ev.destinationStatus, ev.destinationReason)}>` +
            `<input type="checkbox" class="ti-cb-ev" data-ti="${ti}" data-ei="${ei}"${cbAttrs(ev.destinationStatus)}>` +
            `<span class="tx-tree-arrow" data-ti="${ti}" data-ei="${ei}">${hasChildren ? '▶' : ' '}</span>` +
            `<span class="tx-tree-name" title="${_esc(ev.path)}">${_esc(ev.name)}</span>` +
            unresolvedBadge(ev.destinationStatus) + newCollBadge(ev.destinationStatus, ev.destinationReason) +
            `</div>` +
            `<div class="tx-tree-children tx-collapsed tx-generic-children" data-loaded="1" data-ev-children="${ti}-${ei}">` +
            _tiRenderEventChildren(ev, 'ti-cb-fold', 'ti-cb-evfile', (suffix) => `data-ti="${ti}" data-ei="${ei}" data-fi="${suffix}"`) +
            `</div></div>`
          );
        });

        node.externalFolders.forEach((ext, xi) => {
          // A non-Event sibling folder inside a Collection (e.g. a numbered subfolder like
          // "02E" sitting next to real Event folders) is always a directory (scanImportTree
          // only ever populates externalFolders from directory entries) and, exactly like a
          // generic folder or an Event's own folders, must be expandable to any depth —
          // AutoIngest's own archive/Event rules are irrelevant below this point; it's
          // ordinary filesystem content from here down.
          html.push(
            `<div class="tx-tree-node tx-generic-node" data-ti="${ti}" data-xi="${xi}">` +
            `<div class="tx-tree-row tx-tree-row-ev"${rowAttrs(ext.destinationStatus, ext.destinationReason)}>` +
            `<input type="checkbox" class="ti-cb-cext ti-cb-generic-nested" data-ti="${ti}" data-xi="${xi}" data-path="${_esc(ext.path)}" data-isdir="1"${cbAttrs(ext.destinationStatus)}>` +
            `<span class="tx-tree-arrow tx-generic-arrow" data-path="${_esc(ext.path)}">▶</span>` +
            `<span class="tx-tree-name" title="${_esc(ext.path)}">${_esc(ext.name)}</span>` +
            unresolvedBadge(ext.destinationStatus) + newCollBadge(ext.destinationStatus, ext.destinationReason) +
            `</div>` +
            `<div class="tx-tree-children tx-collapsed tx-generic-children" data-loaded="0"></div>` +
            `</div>`
          );
        });

        html.push('</div></div>');
      } else if (node.type === 'event') {
        const hasChildren = node.folders.length > 0 || (node.files || []).length > 0;
        html.push(
          `<div class="tx-tree-node tx-generic-node" data-ti="${ti}">` +
          `<div class="tx-tree-row tx-tree-row-coll"${rowAttrs(node.destinationStatus, node.destinationReason)}>` +
          `<input type="checkbox" class="ti-cb-devent" data-ti="${ti}"${cbAttrs(node.destinationStatus)}>` +
          `<span class="tx-tree-arrow" data-ti="${ti}" data-devent="1">${hasChildren ? '▶' : ' '}</span>` +
          `<span class="tx-tree-name" title="${_esc(node.path)}">${_esc(node.name)}</span>` +
          unresolvedBadge(node.destinationStatus) +
          `</div>` +
          `<div class="tx-tree-children tx-collapsed tx-generic-children" data-loaded="1" data-devent-children="${ti}">` +
          _tiRenderEventChildren(node, 'ti-cb-dfold', 'ti-cb-devfile', (suffix) => `data-ti="${ti}" data-fi="${suffix}"`) +
          `</div></div>`
        );
      } else if (node.type === 'generic-folder') {
        // General-purpose transfer: an ordinary folder with no AutoIngest Event anywhere
        // inside it (a legacy year folder, a VHS lot, a recovered-files dump). Selected and
        // copied as a whole by default, recursively — but expandable to any depth so the
        // operator can select only specific nested folders/files instead (see
        // _tiBindGenericTreeDelegation above for the lazy-expand + selection cascade).
        html.push(
          `<div class="tx-tree-node tx-generic-node" data-ti="${ti}">` +
          `<div class="tx-tree-row tx-tree-row-coll">` +
          `<input type="checkbox" class="ti-cb-genfolder" data-ti="${ti}" checked>` +
          `<span class="tx-tree-arrow tx-generic-arrow" data-path="${_esc(node.path)}">▶</span>` +
          `<span class="tx-tree-name" title="${_esc(node.path)}">${_esc(node.name)}</span>` +
          `</div>` +
          `<div class="tx-tree-children tx-collapsed tx-generic-children" data-loaded="0"></div>` +
          `</div>`
        );
      } else if (node.type === 'generic-file') {
        // General-purpose transfer: an ordinary file sitting directly at the Transfer Drive
        // root — selected and copied on its own.
        html.push(
          `<div class="tx-tree-row tx-tree-row-ev">` +
          `<input type="checkbox" class="ti-cb-genfile" data-ti="${ti}" checked>` +
          `<span class="tx-tree-arrow"> </span>` +
          `<span class="tx-tree-name" title="${_esc(node.path)}">${_esc(node.name)}</span>` +
          `</div>`
        );
      }
    });

    treeEl.innerHTML = html.join('');
    _tiBindTreeEvents(treeEl);
  }

  // ── General-purpose transfer: arbitrary-depth nested selection ──────────────
  // A generic folder (no AutoIngest Event anywhere inside it) is lazily expandable to any
  // depth: each node fetches its own immediate children on first expansion
  // (window.api.getTransferImportFolderChildren), never the whole subtree up front, so a
  // Transfer Drive with thousands of nested files is never eagerly walked or rendered.
  // Collapsing/reopening only toggles a CSS class — already-fetched DOM and its selection
  // state are never destroyed or re-fetched.

  function _tiRenderGenericChildNode(child) {
    const escPath = _esc(child.path);
    if (!child.isDir) {
      return (
        `<div class="tx-tree-row tx-tree-row-fold">` +
        `<input type="checkbox" class="ti-cb-generic-nested" data-path="${escPath}" data-isdir="0" checked>` +
        `<span class="tx-tree-arrow"> </span>` +
        `<span class="tx-tree-name" title="${escPath}">${_esc(child.name)}</span>` +
        `</div>`
      );
    }
    return (
      `<div class="tx-tree-node tx-generic-node">` +
      `<div class="tx-tree-row tx-tree-row-fold">` +
      `<input type="checkbox" class="ti-cb-generic-nested" data-path="${escPath}" data-isdir="1" checked>` +
      `<span class="tx-tree-arrow tx-generic-arrow" data-path="${escPath}">▶</span>` +
      `<span class="tx-tree-name" title="${escPath}">${_esc(child.name)}</span>` +
      `</div>` +
      `<div class="tx-tree-children tx-collapsed tx-generic-children" data-loaded="0"></div>` +
      `</div>`
    );
  }

  // Shared by Collection-nested Events (.ti-cb-ev/.ti-cb-fold) and root-level direct Events
  // (.ti-cb-devent/.ti-cb-dfold): renders an Event's immediate folders and individual files.
  // Folders double as .ti-cb-generic-nested (dual class) so they stay expandable to any
  // depth via the SAME delegated lazy-expand/cascade machinery generic folders already use —
  // below the Event level there is nothing archive-specific left to classify. Files are
  // individually selectable leaves — "one individual photograph" — never bundled into an
  // opaque "whole event" unit.
  function _tiRenderEventChildren(ev, foldClass, fileClass, destAttrs) {
    const cbAttrs2 = ev.destinationStatus === 'unresolved' ? ' disabled data-unresolved="true"' : ' checked data-unresolved="false"';
    const parts = [];
    ev.folders.forEach((fold, fi) => {
      const escPath = _esc(fold.path);
      parts.push(
        `<div class="tx-tree-node tx-generic-node">` +
        `<div class="tx-tree-row tx-tree-row-fold">` +
        `<input type="checkbox" class="${foldClass} ti-cb-generic-nested" ${destAttrs(fi)} data-path="${escPath}" data-isdir="1"${cbAttrs2}>` +
        `<span class="tx-tree-arrow tx-generic-arrow" data-path="${escPath}">▶</span>` +
        `<span class="tx-tree-name" title="${escPath}">${_esc(fold.name)}</span>` +
        `</div>` +
        `<div class="tx-tree-children tx-collapsed tx-generic-children" data-loaded="0"></div>` +
        `</div>`
      );
    });
    (ev.files || []).forEach((f, ffi) => {
      const escPath = _esc(f.path);
      parts.push(
        `<div class="tx-tree-row tx-tree-row-fold">` +
        `<input type="checkbox" class="${fileClass} ti-cb-generic-nested" ${destAttrs(`file${ffi}`)} data-path="${escPath}" data-isdir="0"${cbAttrs2}>` +
        `<span class="tx-tree-arrow"> </span>` +
        `<span class="tx-tree-name" title="${escPath}">${_esc(f.name)}</span>` +
        `</div>`
      );
    });
    return parts.join('');
  }

  // Propagates a parent's checked state down to every already-loaded descendant checkbox
  // (recursively). Descendants that were never expanded have no checkbox yet — nothing to
  // update, and nothing lost: the parent's own checked value is authoritative for them until
  // (and unless) the operator expands further and overrides a specific child.
  function _tiPropagateGenericCheckedDown(nodeEl, checked) {
    const childrenEl = nodeEl.querySelector(':scope > .tx-generic-children');
    if (!childrenEl || childrenEl.dataset.loaded !== '1') return;
    childrenEl.querySelectorAll(':scope > .tx-tree-row > .ti-cb-generic-nested, :scope > .tx-tree-node > .tx-tree-row > .ti-cb-generic-nested').forEach(cb => {
      cb.checked = checked;
      cb.indeterminate = false;
      // Only a DIRECTORY row has its own .tx-generic-node wrapper (data-isdir="1"). A leaf
      // file has none — cb.closest('.tx-generic-node') on it would silently match its
      // ENCLOSING parent's node instead (the nearest ancestor that happens to carry the
      // class), re-entering this same parent recursively forever (stack overflow). That
      // exception then silently aborts this entire cascade mid-flight, leaving every
      // sibling queued after the crash point untouched — which is exactly why Select
      // None/parent-deselection used to leave scattered checkboxes (including root-level
      // files like event.json, processed later in the same enclosing loop) still checked.
      if (cb.dataset.isdir === '1') {
        const childNode = cb.closest('.tx-generic-node');
        if (childNode) _tiPropagateGenericCheckedDown(childNode, checked);
      }
    });
  }

  // Recomputes one generic node's own checkbox (checked / indeterminate) from its immediate
  // loaded children, then walks up to the next ancestor generic node (or the top-level
  // .ti-cb-genfolder) and does the same, all the way to the root of this selection.
  function _tiUpdateGenericAncestorState(startEl) {
    let current = startEl.closest('.tx-generic-node') || startEl.closest('.tx-tree-node[data-ti]');
    while (current) {
      const ownCb = current.querySelector(':scope > .tx-tree-row > input[type=checkbox]');
      const childrenEl = current.querySelector(':scope > .tx-generic-children');
      if (!ownCb || !childrenEl) break;
      const childCbs = Array.from(childrenEl.querySelectorAll(
        ':scope > .tx-tree-row > .ti-cb-generic-nested, :scope > .tx-tree-node > .tx-tree-row > .ti-cb-generic-nested'
      ));
      if (childCbs.length > 0) {
        const checkedCount = childCbs.filter(c => c.checked && !c.indeterminate).length;
        const anyIndeterminate = childCbs.some(c => c.indeterminate);
        if (anyIndeterminate || (checkedCount > 0 && checkedCount < childCbs.length)) {
          ownCb.checked = false; ownCb.indeterminate = true;
        } else if (checkedCount === childCbs.length) {
          ownCb.checked = true; ownCb.indeterminate = false;
        } else {
          ownCb.checked = false; ownCb.indeterminate = false;
        }
      }
      const parentGenericNode = current.parentElement?.closest('.tx-generic-node');
      current = parentGenericNode || null;
    }
  }

  function _tiBindGenericTreeDelegation(treeEl) {
    if (treeEl.dataset.genericBound === '1') return; // delegation only needs binding once per tree
    treeEl.dataset.genericBound = '1';

    treeEl.addEventListener('click', async (e) => {
      const arrow = e.target.closest('.tx-generic-arrow');
      if (!arrow) return;
      const nodeEl = arrow.closest('.tx-generic-node');
      const childrenEl = nodeEl?.querySelector(':scope > .tx-generic-children');
      if (!childrenEl) return;

      if (childrenEl.dataset.loaded !== '1') {
        const dirPath = arrow.dataset.path;
        const parentCb = nodeEl.querySelector(':scope > .tx-tree-row > input[type=checkbox]');
        arrow.textContent = '▼';
        childrenEl.classList.remove('tx-collapsed');
        childrenEl.innerHTML = '<div class="tx-empty-note" style="padding-left:20px">Loading…</div>';
        let result;
        try { result = await window.api.getTransferImportFolderChildren(dirPath); } catch { result = null; }
        childrenEl.dataset.loaded = '1';
        if (!result || !result.ok) {
          childrenEl.innerHTML = `<div class="tx-empty-note" style="padding-left:20px">Could not read this folder${result?.reason ? ` (${_esc(result.reason)})` : ''}.</div>`;
          return;
        }
        if (result.children.length === 0) {
          childrenEl.innerHTML = '<div class="tx-empty-note" style="padding-left:20px">Empty folder.</div>';
          return;
        }
        const parentChecked = parentCb ? (parentCb.checked && !parentCb.indeterminate) : true;
        childrenEl.innerHTML = result.children.map(_tiRenderGenericChildNode).join('');
        if (!parentChecked) {
          // The parent itself was unchecked (or indeterminate — shouldn't happen pre-expansion,
          // but handled safely) before expansion; new children must not silently become selected.
          childrenEl.querySelectorAll('.ti-cb-generic-nested').forEach(cb => { cb.checked = false; });
        }
        return;
      }
      // Already loaded — toggle visibility only; selection state is untouched.
      const collapsed = childrenEl.classList.toggle('tx-collapsed');
      arrow.textContent = collapsed ? '▶' : '▼';
    });

    treeEl.addEventListener('change', (e) => {
      const cb = e.target;
      const isTopGeneric    = cb.matches('.ti-cb-genfolder') || cb.matches('.ti-cb-genfile');
      const isNestedGeneric = cb.matches('.ti-cb-generic-nested');
      if (!isTopGeneric && !isNestedGeneric) return;

      cb.indeterminate = false; // an explicit operator click always resolves to a definite state
      const isDir = cb.matches('.ti-cb-genfolder') || cb.dataset.isdir === '1';
      if (isDir) {
        const nodeEl = cb.closest('.tx-generic-node') || cb.closest('.tx-tree-node[data-ti]');
        if (nodeEl) _tiPropagateGenericCheckedDown(nodeEl, cb.checked);
      }
      if (isNestedGeneric) _tiUpdateGenericAncestorState(cb);
      _tiInvalidatePreview();
    });
  }

  // Walks one top-level generic-folder/file node's (possibly lazily-expanded) checkbox
  // subtree and collects the MINIMAL set of fully-selected roots: a folder whose own checkbox
  // is checked and not indeterminate is emitted once, whole, and never recursed into further
  // (the backend already copies a selected folder's entire subtree) — this is what prevents
  // double-counting and keeps the scope payload small even for huge trees. An indeterminate
  // folder is never emitted itself; only its loaded children are inspected, recursively.
  function _tiCollectGenericSelections(rootCb, rootPath, rootIsDir, folderPaths, filePaths) {
    if (!rootIsDir) {
      if (rootCb.checked) filePaths.add(rootPath);
      return;
    }
    if (rootCb.checked && !rootCb.indeterminate) {
      folderPaths.add(rootPath);
      return;
    }
    if (!rootCb.indeterminate) return; // unchecked, not indeterminate — excluded entirely
    const nodeEl = rootCb.closest('.tx-generic-node') || rootCb.closest('.tx-tree-node[data-ti]');
    const childrenEl = nodeEl?.querySelector(':scope > .tx-generic-children');
    if (!childrenEl || childrenEl.dataset.loaded !== '1') return;
    childrenEl.querySelectorAll(':scope > .tx-tree-row > .ti-cb-generic-nested, :scope > .tx-tree-node > .tx-tree-row > .ti-cb-generic-nested').forEach(childCb => {
      _tiCollectGenericSelections(childCb, childCb.dataset.path, childCb.dataset.isdir === '1', folderPaths, filePaths);
    });
  }

  function _tiBindTreeEvents(treeEl) {
    // Arrow collapse/expand
    treeEl.querySelectorAll('.tx-tree-arrow').forEach(arrow => {
      arrow.addEventListener('click', () => {
        const ti = arrow.dataset.ti;
        if (ti === undefined) return;
        const ei = arrow.dataset.ei;
        const isDevent = arrow.dataset.devent === '1';
        const childrenEl = isDevent
          ? treeEl.querySelector(`[data-devent-children="${ti}"]`)
          : (ei !== undefined ? treeEl.querySelector(`[data-ev-children="${ti}-${ei}"]`) : treeEl.querySelector(`[data-coll-children="${ti}"]`));
        if (!childrenEl) return;
        const collapsed = childrenEl.classList.toggle('tx-collapsed');
        arrow.textContent = collapsed ? '▶' : '▼';
      });
    });

    // Collection-nested: folder/file → event → collection propagation. _tiUpdateEvState
    // considers both .ti-cb-fold (now also expandable to any depth) and the individually
    // selectable .ti-cb-evfile event-root files together, and correctly treats an
    // indeterminate child (one with its own partial nested selection) as making the Event
    // itself indeterminate too — never just "unchecked".
    treeEl.querySelectorAll('.ti-cb-fold, .ti-cb-evfile').forEach(cb => {
      cb.addEventListener('change', () => {
        _tiUpdateEvState(treeEl, cb.dataset.ti, cb.dataset.ei);
        _tiUpdateCollState(treeEl, cb.dataset.ti);
        _tiInvalidatePreview();
      });
    });
    treeEl.querySelectorAll('.ti-cb-ev').forEach(cb => {
      cb.addEventListener('change', () => {
        const checked = cb.checked;
        treeEl.querySelectorAll(`.ti-cb-fold[data-ti="${cb.dataset.ti}"][data-ei="${cb.dataset.ei}"], .ti-cb-evfile[data-ti="${cb.dataset.ti}"][data-ei="${cb.dataset.ei}"]`).forEach(f => {
          if (f.disabled) return;
          f.checked = checked; f.indeterminate = false;
          // A fold may itself have already-loaded nested generic descendants (from an
          // earlier partial selection below it) — propagate all the way down, not just
          // one level, so toggling the Event re-selects/deselects everything beneath it.
          // Files (.ti-cb-evfile) have no children at all — only a directory row owns a
          // .tx-generic-node wrapper, so only those are eligible to recurse into.
          if (f.dataset.isdir === '1') {
            const nodeEl = f.closest('.tx-generic-node');
            if (nodeEl) _tiPropagateGenericCheckedDown(nodeEl, checked);
          }
        });
        cb.indeterminate = false;
        _tiUpdateCollState(treeEl, cb.dataset.ti);
        _tiInvalidatePreview();
      });
    });
    treeEl.querySelectorAll('.ti-cb-coll').forEach(cb => {
      cb.addEventListener('change', () => {
        const checked = cb.checked;
        const ti = cb.dataset.ti;
        treeEl.querySelectorAll(`.ti-cb-ev[data-ti="${ti}"]`).forEach(e => { if (!e.disabled) { e.checked = checked; e.indeterminate = false; } });
        treeEl.querySelectorAll(`.ti-cb-fold[data-ti="${ti}"], .ti-cb-evfile[data-ti="${ti}"]`).forEach(f => {
          if (f.disabled) return;
          f.checked = checked; f.indeterminate = false;
          if (f.dataset.isdir === '1') {
            const nodeEl = f.closest('.tx-generic-node');
            if (nodeEl) _tiPropagateGenericCheckedDown(nodeEl, checked);
          }
        });
        treeEl.querySelectorAll(`.ti-cb-cext[data-ti="${ti}"]`).forEach(x => {
          if (x.disabled) return;
          x.checked = checked; x.indeterminate = false;
          const nodeEl = x.closest('.tx-generic-node');
          if (nodeEl) _tiPropagateGenericCheckedDown(nodeEl, checked);
        });
        cb.indeterminate = false;
        _tiInvalidatePreview();
      });
    });
    treeEl.querySelectorAll('.ti-cb-cext').forEach(cb => {
      cb.addEventListener('change', _tiInvalidatePreview);
    });

    // General-purpose transfer: arbitrary-depth nested selection for generic folders (and,
    // below the Event level, Collection/direct-Event content too — see _tiRenderEventChildren)
    // — lazy expand/collapse plus a recursive checked/indeterminate cascade, both ways.
    // Delegated at the treeEl level (not bound per-checkbox) so nodes injected later by lazy
    // expansion work immediately, with no re-binding step.
    _tiBindGenericTreeDelegation(treeEl);

    // Direct Event (root-level): folder/file → event propagation. Same shape as the
    // Collection-nested case above, one level shallower (no Collection to cascade to).
    treeEl.querySelectorAll('.ti-cb-dfold, .ti-cb-devfile').forEach(cb => {
      cb.addEventListener('change', () => {
        _tiUpdateDeventState(treeEl, cb.dataset.ti);
        _tiInvalidatePreview();
      });
    });
    treeEl.querySelectorAll('.ti-cb-devent').forEach(cb => {
      cb.addEventListener('change', () => {
        const checked = cb.checked;
        treeEl.querySelectorAll(`.ti-cb-dfold[data-ti="${cb.dataset.ti}"], .ti-cb-devfile[data-ti="${cb.dataset.ti}"]`).forEach(f => {
          if (f.disabled) return;
          f.checked = checked; f.indeterminate = false;
          const nodeEl = f.closest('.tx-generic-node');
          if (nodeEl) _tiPropagateGenericCheckedDown(nodeEl, checked);
        });
        cb.indeterminate = false;
        _tiInvalidatePreview();
      });
    });
  }

  function _tiUpdateEvState(treeEl, ti, ei) {
    const folds = Array.from(treeEl.querySelectorAll(`.ti-cb-fold[data-ti="${ti}"][data-ei="${ei}"]`));
    const files = Array.from(treeEl.querySelectorAll(`.ti-cb-evfile[data-ti="${ti}"][data-ei="${ei}"]`));
    const all = [...folds, ...files];
    if (all.length === 0) return;
    const evCb = treeEl.querySelector(`.ti-cb-ev[data-ti="${ti}"][data-ei="${ei}"]`);
    if (!evCb || evCb.disabled) return;
    const checkedCount = all.filter(c => c.checked && !c.indeterminate).length;
    const anyIndeterminate = all.some(c => c.indeterminate);
    if (checkedCount === all.length && !anyIndeterminate) { evCb.checked = true;  evCb.indeterminate = false; }
    else if (checkedCount === 0 && !anyIndeterminate)      { evCb.checked = false; evCb.indeterminate = false; }
    else                                                   { evCb.checked = false; evCb.indeterminate = true;  }
  }

  function _tiUpdateCollState(treeEl, ti) {
    const evCbs  = Array.from(treeEl.querySelectorAll(`.ti-cb-ev[data-ti="${ti}"]`)).filter(e => !e.disabled);
    const extCbs = Array.from(treeEl.querySelectorAll(`.ti-cb-cext[data-ti="${ti}"]`)).filter(e => !e.disabled);
    const collCb = treeEl.querySelector(`.ti-cb-coll[data-ti="${ti}"]`);
    const all = [...evCbs, ...extCbs];
    if (!collCb || all.length === 0) return;
    const checkedCount     = all.filter(e => e.checked && !e.indeterminate).length;
    const indeterminateAny = all.some(e => e.indeterminate || (e.checked && checkedCount < all.length));
    if (checkedCount === all.length && !indeterminateAny)      { collCb.checked = true;  collCb.indeterminate = false; }
    else if (checkedCount === 0 && !indeterminateAny)          { collCb.checked = false; collCb.indeterminate = false; }
    else                                                       { collCb.checked = false; collCb.indeterminate = true;  }
  }

  function _tiUpdateDeventState(treeEl, ti) {
    const folds = Array.from(treeEl.querySelectorAll(`.ti-cb-dfold[data-ti="${ti}"]`));
    const files = Array.from(treeEl.querySelectorAll(`.ti-cb-devfile[data-ti="${ti}"]`));
    const all = [...folds, ...files];
    if (all.length === 0) return;
    const evCb = treeEl.querySelector(`.ti-cb-devent[data-ti="${ti}"]`);
    if (!evCb || evCb.disabled) return;
    const checkedCount = all.filter(c => c.checked && !c.indeterminate).length;
    const anyIndeterminate = all.some(c => c.indeterminate);
    if (checkedCount === all.length && !anyIndeterminate) { evCb.checked = true;  evCb.indeterminate = false; }
    else if (checkedCount === 0 && !anyIndeterminate)      { evCb.checked = false; evCb.indeterminate = false; }
    else                                                   { evCb.checked = false; evCb.indeterminate = true;  }
  }

  function _tiInvalidatePreview() {
    // Any selection change invalidates a prior scan — this is the hard UI gate that makes
    // "scope changed → must re-scan" non-optional (see plan §5f): the Import button is
    // disabled here and only re-enabled by a fresh Preview or Scan.
    _tiLastScope  = null;
    _tiScanMode   = false;
    _tiScanResult = null;
    const importBtn = _tiEl('tiImportBtn');
    if (importBtn && !_tiRunning) {
      importBtn.disabled    = true;
      importBtn.hidden      = false;
      importBtn.textContent = 'Import';
    }
    _tiEl('tiPreviewBox')?.setAttribute('hidden', '');
    _tiEl('tiVerifyResult')?.setAttribute('hidden', '');
    _tiEl('tiScanReview')?.setAttribute('hidden', '');
  }

  function _tiBuildScope() {
    const treeEl = _tiEl('tiScopeTree');
    if (!treeEl) return { folderPaths: [], eventRootPaths: [], externalPaths: [], filePaths: [], customDestRoot: _tiCustomDestRoot };

    const folderPaths    = new Set();
    const eventRootPaths = new Set();
    const externalPaths  = new Set();
    const filePaths      = new Set();

    // Collection/Event folders and individual event-root files are, below the Event level,
    // exactly as recursively selectable as any generic folder — a fully-checked .ti-cb-fold/
    // .ti-cb-dfold is emitted once as a whole-subtree folderPaths entry (archive-aware
    // destination resolution still applies, via resolveOne — see transferImportService.js);
    // an indeterminate one is walked via the same _tiCollectGenericSelections recursion
    // generic folders already use, since nothing below the Event level needs reclassifying.
    // Individual event-root files (.ti-cb-evfile/.ti-cb-devfile) replace the old
    // "whole-event-root-files-as-one-bundle" approach with real per-file selection — "one
    // individual photograph" is now literally one filePaths entry, not an all-or-nothing sweep.
    treeEl.querySelectorAll('.ti-cb-fold').forEach(cb => {
      const p = cb.dataset.path;
      if (p) _tiCollectGenericSelections(cb, p, true, folderPaths, filePaths);
    });
    treeEl.querySelectorAll('.ti-cb-dfold').forEach(cb => {
      const p = cb.dataset.path;
      if (p) _tiCollectGenericSelections(cb, p, true, folderPaths, filePaths);
    });
    treeEl.querySelectorAll('.ti-cb-evfile').forEach(cb => {
      const p = cb.dataset.path;
      if (p) _tiCollectGenericSelections(cb, p, false, folderPaths, filePaths);
    });
    treeEl.querySelectorAll('.ti-cb-devfile').forEach(cb => {
      const p = cb.dataset.path;
      if (p) _tiCollectGenericSelections(cb, p, false, folderPaths, filePaths);
    });
    // A non-Event sibling folder (e.g. "02E") is, below its own level, exactly as recursively
    // selectable as any Event folder — walked the same way via _tiCollectGenericSelections. A
    // fully-selected one still resolves through the archive-aware 'external' sourceType
    // (destDir math is identical either way — see resolveOne) via externalPaths; an
    // indeterminate one is walked into generic folderPaths/filePaths entries for whichever
    // descendants are actually selected.
    treeEl.querySelectorAll('.ti-cb-cext').forEach(cb => {
      const p = cb.dataset.path;
      if (!p) return;
      if (cb.checked && !cb.indeterminate) { externalPaths.add(p); return; }
      if (cb.indeterminate) _tiCollectGenericSelections(cb, p, true, folderPaths, filePaths);
    });
    // General-purpose transfer: a top-level generic folder/file, selected whole, partially
    // (nested selection — walked recursively via _tiCollectGenericSelections), or not at all.
    // A fully-checked folder is emitted once as a single folderPaths entry (its entire subtree
    // is copied by the existing recursive copy engine — never flattened, never double-counted);
    // an indeterminate one is never emitted itself, only its selected descendants are, each as
    // its own entry at whatever depth they were individually selected.
    treeEl.querySelectorAll('.ti-cb-genfolder').forEach(cb => {
      const p = _tiTree[parseInt(cb.dataset.ti, 10)]?.path;
      if (p) _tiCollectGenericSelections(cb, p, true, folderPaths, filePaths);
    });
    treeEl.querySelectorAll('.ti-cb-genfile').forEach(cb => {
      const p = _tiTree[parseInt(cb.dataset.ti, 10)]?.path;
      if (p) _tiCollectGenericSelections(cb, p, false, folderPaths, filePaths);
    });

    return {
      folderPaths: [...folderPaths], eventRootPaths: [...eventRootPaths],
      externalPaths: [...externalPaths], filePaths: [...filePaths],
      customDestRoot: _tiCustomDestRoot,
    };
  }

  function _tiScopeIsEmpty(scope) {
    return scope.folderPaths.length === 0 && scope.eventRootPaths.length === 0 &&
      scope.externalPaths.length === 0 && (scope.filePaths?.length || 0) === 0;
  }

  // ── Preview ───────────────────────────────────────────────────────────────

  async function _tiPreview() {
    const builtScope = _tiBuildScope();
    if (_tiScopeIsEmpty(builtScope)) {
      showMessage('Select at least one folder to preview.', 4000);
      return;
    }
    _tiScanMode = false;
    _tiEl('tiScanReview')?.setAttribute('hidden', '');
    const scope = { ...builtScope };

    const previewBtn = _tiEl('tiPreviewBtn');
    const importBtn  = _tiEl('tiImportBtn');
    if (previewBtn) previewBtn.disabled = true;
    if (importBtn)  importBtn.disabled  = true;

    const previewBox = _tiEl('tiPreviewBox');
    if (previewBox) {
      previewBox.removeAttribute('hidden');
      _tiEl('tiPvCollections').textContent = '…';
      _tiEl('tiPvEvents').textContent      = '…';
      _tiEl('tiPvExternal').textContent    = '…';
      _tiEl('tiPvGeneric').textContent     = '…';
      _tiEl('tiPvFiles').textContent       = '…';
      _tiEl('tiPvUnresolvedNote')?.setAttribute('hidden', '');
    }

    let result;
    try { result = await window.api.previewTransferImport(scope); } catch (e) {
      showMessage('Preview failed: ' + e.message, 5000);
      if (previewBtn) previewBtn.disabled = false;
      return;
    }

    if (previewBtn) previewBtn.disabled = false;

    if (!result.ok) {
      const msgs = {
        'transfer-root-not-set':       'Transfer Drive is not set.',
        'destination-not-set':         'No destination is set. Choose one or set an Active/Main Archive Root.',
        'empty-scope':                 'Select at least one folder.',
        'scope-outside-transfer-root': 'Selected path is outside the Transfer Drive.',
        'roots-overlap':               'Transfer Drive must not overlap with the destination.',
      };
      showMessage(msgs[result.reason] || ('Preview error: ' + result.reason), 6000);
      if (previewBox) previewBox.setAttribute('hidden', '');
      return;
    }

    _tiEl('tiPvCollections').textContent = result.collections;
    _tiEl('tiPvEvents').textContent      = result.events;
    _tiEl('tiPvExternal').textContent    = result.externalFolders;
    _tiEl('tiPvGeneric').textContent     = result.genericItems ?? 0;
    _tiEl('tiPvFiles').textContent       = result.files.toLocaleString();

    const noteEl = _tiEl('tiPvUnresolvedNote');
    if (noteEl) {
      if (result.unresolvedCount > 0) {
        noteEl.removeAttribute('hidden');
        noteEl.innerHTML =
          `<div class="tx-scan-grp-hd"><div class="tx-scan-grp-lbl">${result.unresolvedCount} item${result.unresolvedCount === 1 ? '' : 's'} could not be matched to an existing Collection and will not be imported</div></div>` +
          `<ul class="tx-scan-list">${result.unresolvedItems.map(u => `<li><span class="tx-scan-rel">${escapeHtml(u.name)}</span></li>`).join('')}</ul>`;
      } else {
        noteEl.setAttribute('hidden', '');
      }
    }

    _tiLastScope = scope;
    // A full phase transition, not just toggling .disabled — Import may still be .hidden
    // from a just-completed previous run's 'done' phase; only _tiSetButtonPhase('idle')
    // clears that (see consecutive-import fix).
    _tiSetButtonPhase('idle');
    if (importBtn) importBtn.disabled = (result.files === 0);
  }

  // ── Scan for New Data ─────────────────────────────────────────────────────

  async function _tiScanImport() {
    const builtScope = _tiBuildScope();
    if (_tiScopeIsEmpty(builtScope)) {
      showMessage('Select at least one folder to scan.', 4000);
      return;
    }
    const scope = { ...builtScope };

    const importBtn = _tiEl('tiImportBtn');
    const reviewEl  = _tiEl('tiScanReview');
    const noteEl    = _tiEl('tiFooterNote');

    _tiSetButtonPhase('scanning');
    if (noteEl) noteEl.textContent = 'Scanning…';
    _tiEl('tiPreviewBox')?.setAttribute('hidden', '');
    if (reviewEl) {
      reviewEl.removeAttribute('hidden');
      reviewEl.innerHTML = '<div class="tx-scan-loading">'
        + '<div class="tx-scan-loading-title">Checking destination…</div>'
        + '<div class="tx-scan-loading-sub">Comparing selected folders against the archive. Nothing is being copied yet.</div>'
        + '</div>';
    }

    let result;
    try { result = await window.api.scanImportSync(scope); }
    catch (e) {
      _tiSetButtonPhase('idle');
      if (noteEl) noteEl.textContent = 'Scan failed';
      if (reviewEl) reviewEl.innerHTML = `<div class="tx-scan-err">Scan failed: ${escapeHtml(e.message)}</div>`;
      return;
    }

    if (!result.ok) {
      _tiSetButtonPhase('idle');
      if (noteEl) noteEl.textContent = 'Scan failed';
      const msgs = {
        'transfer-root-not-set':       'Transfer Drive is not set.',
        'destination-not-set':         'No destination is set. Choose one or set an Active/Main Archive Root.',
        'roots-overlap':               'Transfer Drive must not overlap with the destination.',
        'empty-scope':                 'Select at least one folder to scan.',
        'scope-outside-transfer-root': 'Selected path is outside the Transfer Drive.',
      };
      if (reviewEl) reviewEl.innerHTML = `<div class="tx-scan-err">${escapeHtml(msgs[result.reason] || ('Scan error: ' + result.reason))}</div>`;
      return;
    }

    _tiRenderScanReview(result);
    _tiScanResult = result;
    _tiLastScope  = scope;
    _tiScanMode   = true;
    _tiSetButtonPhase('idle');

    const nothingNew = result.totals.newFiles === 0;
    if (importBtn) {
      importBtn.disabled    = nothingNew;
      importBtn.textContent = nothingNew ? 'Up to date' : 'Update Import';
    }
    if (noteEl) noteEl.textContent = nothingNew ? 'Up to date' : 'Scan complete';
  }

  function _tiRenderScanReview(result) {
    const reviewEl = _tiEl('tiScanReview');
    if (!reviewEl) return;
    const t = result.totals;

    const stats = [];
    if (t.newFiles > 0)        stats.push(`<div class="tx-sum-stat tx-sum-stat--new"><div class="tx-sum-stat-lbl">New</div><div class="tx-sum-stat-meta">${t.newFiles.toLocaleString()} file${t.newFiles !== 1 ? 's' : ''} · ${formatSize(t.newBytes)}</div></div>`);
    if (t.alreadyImported > 0) stats.push(`<div class="tx-sum-stat tx-sum-stat--same"><div class="tx-sum-stat-lbl">Already imported</div><div class="tx-sum-stat-meta">${t.alreadyImported.toLocaleString()} file${t.alreadyImported !== 1 ? 's' : ''}</div></div>`);
    if (t.changed > 0)         stats.push(`<div class="tx-sum-stat tx-sum-stat--review"><div class="tx-sum-stat-lbl">Changed (needs review)</div><div class="tx-sum-stat-meta">${t.changed.toLocaleString()} file${t.changed !== 1 ? 's' : ''}</div></div>`);

    const bodyHtml = stats.length
      ? `<div class="tx-sum-stats">${stats.join('')}</div>`
      : `<div class="tx-scan-empty" style="padding:6px 2px">All files are up to date.</div>`;

    const summaryHtml = `<div class="tx-scan-summary">`
      + `<div class="tx-scan-summary-hd">`
      + `<div class="tx-scan-summary-title">Scan complete</div>`
      + `<div class="tx-scan-summary-sub">Update Import copies missing files only. Changed files are not copied automatically.</div>`
      + `</div>`
      + bodyHtml
      + `</div>`;

    let unresolvedHtml = '';
    const unresolvedUnits = result.unresolvedUnits || [];
    if (unresolvedUnits.length > 0) {
      const n = unresolvedUnits.length;
      unresolvedHtml = `<div class="tx-scan-group tx-scan--err">`
        + `<div class="tx-scan-grp-hd"><div class="tx-scan-grp-lbl">${n} item${n === 1 ? '' : 's'} could not be matched to an existing Collection and will not be imported</div></div>`
        + `<ul class="tx-scan-list">${unresolvedUnits.map(u => `<li><span class="tx-scan-rel">${escapeHtml(u.name)}</span></li>`).join('')}</ul>`
        + `</div>`;
    }

    reviewEl.innerHTML = summaryHtml + unresolvedHtml;
  }

  // ── Import ────────────────────────────────────────────────────────────────

  // Builds an accurate, reason-specific message for a destination-reachability failure —
  // never the old generic "destination may be unwritable" guess. 'permission-denied' in
  // particular maps to a real, observed cause on macOS: the OS denying file access to an
  // external volume because this app was never granted Privacy & Security → Files and
  // Folders access for it, which looks identical to "the drive is fine" under shallow
  // checks (diskutil/mount/df all report it mounted and writable) while every real file
  // operation against it fails.
  function _tiDestinationUnreachableText(detail, code) {
    const codeSuffix = code ? ` (${code})` : '';
    switch (detail) {
      case 'permission-denied':
        return `Destination access was denied by the operating system${codeSuffix}. On macOS, check System Settings → Privacy & Security → Files and Folders and confirm this app has access to the destination drive.`;
      case 'destination-missing':
        return `The destination could not be found${codeSuffix}. Confirm the drive is connected and mounted.`;
      case 'destination-not-a-directory':
        return `The destination path exists but is not a folder${codeSuffix}.`;
      case 'read-only-filesystem':
        return `The destination filesystem is mounted read-only${codeSuffix}.`;
      case 'disk-full':
        return `The destination has no free space left${codeSuffix}.`;
      default:
        return `The destination could not be written to${codeSuffix}.`;
    }
  }

  async function _tiStartImport() {
    const builtScope = _tiBuildScope();
    if (_tiScopeIsEmpty(builtScope)) {
      showMessage('Select at least one folder to import.', 4000);
      return;
    }
    // Block a conflicting concurrent transfer (an export already moving the same drive).
    const _exp = await window.api.getTransferExportStatus().catch(() => null);
    if (_exp && (_exp.running || _exp.paused)) {
      showMessage('A Transfer Export is currently running. Wait for it to finish before importing.', 6000);
      return;
    }

    const importBtn  = _tiEl('tiImportBtn');
    const previewBtn = _tiEl('tiPreviewBtn');
    const scanBtn    = _tiEl('tiScanBtn');
    if (importBtn)  importBtn.disabled  = true;
    if (previewBtn) previewBtn.disabled = true;

    // A prior successful Scan makes this an Update Import — the backend independently
    // re-resolves and re-scans before copying anything, and refuses (reason:'scan-stale')
    // if the reviewed file inventory or destination resolution has changed since. This never
    // silently falls back to a plain import.
    const scope = (_tiScanMode && _tiScanResult)
      ? { ...builtScope, backupUpdate: true, expectedFingerprint: _tiScanResult.scanFingerprint,
          updateTotalFiles: _tiScanResult.totals.newFiles, updateTotalBytes: _tiScanResult.totals.newBytes }
      : { ...builtScope };

    let operatorName = null;
    try {
      const users  = await window.api.listUsers();
      const lastId = await window.api.getLastActiveUserId?.() ?? null;
      const user   = users?.find(u => u.id === lastId);
      if (user) operatorName = user.name;
    } catch {}

    let result;
    try { result = await window.api.runTransferImport(scope, operatorName); } catch (e) {
      showMessage('Import failed to start: ' + e.message, 6000);
      if (importBtn)  importBtn.disabled  = false;
      if (previewBtn) previewBtn.disabled = false;
      return;
    }

    if (!result.ok) {
      if (result.reason === 'scan-stale') {
        showMessage('The source, destination, selection, or resolved archive mapping changed after the scan. Run Scan for New Data again before importing.', 8000);
        _tiScanMode   = false;
        _tiScanResult = null;
        _tiEl('tiScanReview')?.setAttribute('hidden', '');
        if (scanBtn)    scanBtn.disabled    = false;
        if (previewBtn) previewBtn.disabled = false;
        if (importBtn)  { importBtn.disabled = true; importBtn.textContent = 'Import'; }
        return;
      }
      if (result.reason === 'destination-unreachable') {
        showMessage(_tiDestinationUnreachableText(result.detail, result.code), 10000);
        if (importBtn)  importBtn.disabled  = false;
        if (previewBtn) previewBtn.disabled = false;
        return;
      }
      const msgs = {
        'busy':                        'An import is already running.',
        'transfer-root-not-set':       'Transfer Drive is not set.',
        'destination-not-set':         'No destination is set. Choose one or set an Active/Main Archive Root.',
        'empty-scope':                 'Select at least one folder.',
        'roots-overlap':               'Transfer Drive must not overlap with the destination.',
        'scope-outside-transfer-root': 'A selected item is outside the Transfer Drive.',
        'missing-fingerprint':         'Run Scan for New Data again before importing.',
      };
      showMessage(msgs[result.reason] || ('Import error: ' + result.reason), 6000);
      if (importBtn)  importBtn.disabled  = false;
      if (previewBtn) previewBtn.disabled = false;
      return;
    }

    _tiLastScope = scope;
    _tiEl('tiResumeOffer')?.setAttribute('hidden', '');
    _tiRunning = true;
    _tiSetButtonPhase('running');
    _tiStartPoll();
    _transferMonitor.start();   // keep status visible if the user minimizes
  }

  // ── Resume from checkpoint ────────────────────────────────────────────────

  async function _tiResumeFromCheckpoint() {
    _tiEl('tiResumeOffer')?.setAttribute('hidden', '');

    let operatorName = null;
    try {
      const users  = await window.api.listUsers();
      const lastId = await window.api.getLastActiveUserId?.() ?? null;
      const user   = users?.find(u => u.id === lastId);
      if (user) operatorName = user.name;
    } catch {}

    let result;
    try { result = await window.api.resumeTransferImportFromCheckpoint(operatorName, _tiCustomDestRoot); } catch (e) {
      showMessage('Resume failed: ' + e.message, 6000);
      return;
    }

    if (!result || !result.ok) {
      if (result?.reason === 'destination-unreachable') {
        showMessage(_tiDestinationUnreachableText(result.detail, result.code), 10000);
      } else {
        showMessage('Could not resume: ' + (result?.reason || 'unknown'), 6000);
      }
      return;
    }

    _tiScanMode   = false;
    _tiScanResult = null;
    _tiRunning = true;
    _tiSetButtonPhase('running');
    _tiStartPoll();
  }

  async function _tiStartFresh() {
    _tiEl('tiResumeOffer')?.setAttribute('hidden', '');
    await window.api.clearTransferImportCheckpoint(_tiCustomDestRoot).catch(() => {});
    _tiSetButtonPhase('idle');
  }

  // ── Pause / Resume inline ─────────────────────────────────────────────────

  async function _tiPause() {
    await window.api.pauseTransferImport().catch(() => {});
  }

  async function _tiResumeInline() {
    await window.api.resumeTransferImport().catch(() => {});
    _tiSetButtonPhase('running');
  }

  // ── Verify checksum ───────────────────────────────────────────────────────

  async function _tiVerify() {
    if (_tiVerifying) return;
    const scope = _tiLastScope;
    if (!scope) { showMessage('Run a preview first to set the scope.', 4000); return; }

    _tiVerifying = true;
    const verifyBtn = _tiEl('tiVerifyBtn');
    if (verifyBtn) { verifyBtn.disabled = true; verifyBtn.textContent = 'Verifying…'; }

    const verifyEl = _tiEl('tiVerifyResult');
    if (verifyEl) { verifyEl.removeAttribute('hidden'); verifyEl.className = 'tx-verify-result'; verifyEl.textContent = 'Comparing checksums…'; }

    let result;
    try { result = await window.api.verifyTransferImport(scope); } catch (e) {
      result = { ok: false, error: e.message };
    }

    _tiVerifying = false;
    if (verifyBtn) { verifyBtn.disabled = false; verifyBtn.textContent = 'Verify Checksum'; }

    if (!verifyEl) return;
    verifyEl.removeAttribute('hidden');

    if (!result || !result.ok) {
      verifyEl.className   = 'tx-verify-result fail';
      verifyEl.textContent = 'Verification error: ' + (result?.error || result?.reason || 'unknown');
      return;
    }

    if (result.status === 'verified') {
      verifyEl.className   = 'tx-verify-result ok';
      verifyEl.textContent = `Verified — ${result.verified.toLocaleString()} files matched.`;
    } else {
      verifyEl.className   = 'tx-verify-result fail';
      const parts = [];
      if (result.failed  > 0) parts.push(`${result.failed} failed`);
      if (result.missing > 0) parts.push(`${result.missing} missing`);
      verifyEl.textContent = `Verification issues: ${parts.join(', ')} (${result.verified} ok).`;
    }
  }

  // ── Status polling ────────────────────────────────────────────────────────

  function _tiStartPoll() {
    _tiStopPoll();
    _tiEtaSamples   = [];
    _tiSpeedSamples = [];
    _tiPollTimer = setInterval(async () => {
      const status = await window.api.getTransferImportStatus().catch(() => null);
      if (!status) return;
      _tiApplyStatus(status);
      if (!status.running && !status.paused) {
        _tiStopPoll();
        _tiRunning = false;
        // A completed run (success, partial, or failed) may have changed what exists at the
        // destination — most notably, a Collection the scope tree showed as "New Collection"
        // now exists. Re-evaluate from the actual destination filesystem rather than trusting
        // the copy result alone (see "Transfer Import Collection Status Correction" §7/§10.9).
        await _tiReloadForDestination();
      }
    }, 800);
  }

  function _tiStopPoll() {
    if (_tiPollTimer) { clearInterval(_tiPollTimer); _tiPollTimer = null; }
  }

  function _tiApplyStatus(status) {
    const box = _tiEl('tiStatusBox');
    if (!box) return;
    box.removeAttribute('hidden');

    // Box class — result.ok means "the run completed without crashing", not "it succeeded";
    // the actual outcome is result.status, so a 'failed' result must never get the same
    // success-styled class as 'ok'/'partial'.
    box.className = 'tx-status-box';
    if (status.paused) box.classList.add('tx-paused');
    else if (status.running) box.classList.add('tx-running');
    else if (status.result?.ok && status.result.status === 'failed') box.classList.add('tx-error');
    else if (status.result?.ok) box.classList.add('tx-done');
    else if (status.result) box.classList.add('tx-error');
    else box.classList.add('tx-idle');

    // Headline — three distinct completion states, never a generic "complete" when nothing
    // was actually copied. 'failed' (zero files landed) is deliberately worded differently
    // from 'partial' (some succeeded) — a silent "complete" would misrepresent a transfer
    // that moved nothing at all.
    const headlineEl = _tiEl('tiStatusHeadline');
    if (headlineEl) {
      let headline = '';
      if (status.paused) headline = 'Import paused';
      else if (status.running) headline = 'Import in progress…';
      else if (status.result?.ok && status.result.status === 'failed') headline = 'Import failed — no files copied';
      else if (status.result?.ok) headline = status.result.status === 'partial' ? 'Import complete — with errors' : 'Import complete';
      else if (status.result) headline = 'Import failed';
      headlineEl.textContent = headline;
    }

    // Error-cap warning — the error cap stops ATTEMPTS, not just how many are shown; once hit,
    // every remaining file in the selection is left completely unattempted (never copied,
    // never skipped, never recorded as a failure). Surfaced explicitly so "errors: 200" is
    // never mistaken for "only 200 files were a problem" when the real number may be much
    // higher, and so a uniform failure (e.g. an unwritable destination) is never read as a
    // routine partial completion.
    const errorCapEl = _tiEl('tiErrorCapWarning');
    if (errorCapEl) {
      const r = status.result;
      const neverAttempted = r?.neverAttempted || 0;
      // Shown either when the error cap was hit, or (even under the cap) when every
      // recorded error shared one OS error code on a run that landed nothing — a small
      // failed batch deserves the same real diagnosis as a capped one, not silence.
      const showUniform = !status.running && r?.status === 'failed' && r?.uniformErrorReason;
      if (!status.running && r?.errorsCapped) {
        // When every error shared one OS error code, say exactly what that cause was
        // (see _tiDestinationUnreachableText) instead of guessing "may be unwritable" —
        // a mixed set of codes falls back to the old general wording since that really is
        // ambiguous.
        const causeText = r.uniformErrorReason
          ? _tiDestinationUnreachableText(r.uniformErrorReason, r.uniformErrorCode)
          : 'This usually means the destination could not be written to (check it is connected, mounted, and not read-only) rather than 200 unrelated file problems.';
        errorCapEl.textContent = neverAttempted > 0
          ? `Stopped after 200 errors — ${neverAttempted.toLocaleString()} more file${neverAttempted === 1 ? '' : 's'} were never attempted. ${causeText}`
          : `Stopped after 200 errors. ${causeText}`;
        errorCapEl.removeAttribute('hidden');
      } else if (showUniform) {
        errorCapEl.textContent = _tiDestinationUnreachableText(r.uniformErrorReason, r.uniformErrorCode);
        errorCapEl.removeAttribute('hidden');
      } else {
        errorCapEl.setAttribute('hidden', '');
      }
    }

    // Checkpoint-health warning — inline, non-modal, persists silently while unhealthy
    // rather than re-alerting on every poll tick. checkpointHealthy reflects the MOST
    // RECENT checkpoint write attempt (see transferImportService.js's _state comment),
    // so this clears itself automatically once a later write succeeds.
    const checkpointWarnEl = _tiEl('tiCheckpointWarning');
    if (checkpointWarnEl) {
      if (status.running && status.checkpointHealthy === false) {
        checkpointWarnEl.textContent = 'This transfer cannot be safely resumed if interrupted right now — the resume checkpoint could not be saved. Files already copied are unaffected; only resume-after-restart capability is at risk.';
        checkpointWarnEl.removeAttribute('hidden');
      } else {
        checkpointWarnEl.setAttribute('hidden', '');
      }
    }

    // Batch info
    const batchInfoEl = _tiEl('tiBatchInfo');
    if (batchInfoEl) {
      batchInfoEl.textContent = (status.running && status.batchCount > 0)
        ? `Batch ${status.batchIndex + 1} / ${status.batchCount}: ${status.batchName || ''}`
        : '';
    }

    // Progress bar
    const progressWrap  = _tiEl('tiProgressWrap');
    const progressFill  = _tiEl('tiProgressFill');
    const progressLabel = _tiEl('tiProgressLabel');
    if (progressWrap && status.total > 0) {
      progressWrap.removeAttribute('hidden');
      const done = (status.copied || 0) + (status.skipped || 0) + (status.renamed || 0) + (status.changedSkipped || 0);
      const pct  = Math.min(100, Math.round((done / status.total) * 100));
      if (progressFill)  progressFill.style.width = pct + '%';
      if (progressLabel) progressLabel.textContent = `${done.toLocaleString()} / ${status.total.toLocaleString()}`;
    } else if (progressWrap) {
      progressWrap.setAttribute('hidden', '');
    }

    // Counters — Changed is always its own distinct figure, never folded into Skipped.
    _tiEl('tiStCopied').textContent  = status.copied  ?? 0;
    _tiEl('tiStSkipped').textContent = status.skipped ?? 0;
    _tiEl('tiStRenamed').textContent = status.renamed ?? 0;
    _tiEl('tiStErrors').textContent  = status.result?.errorCount ?? status.errors?.length ?? 0;

    const changedWrap = _tiEl('tiStChangedWrap');
    const changedEl   = _tiEl('tiStChanged');
    if (changedWrap && changedEl) {
      const changed = status.changedSkipped || 0;
      changedWrap.style.display = changed > 0 ? '' : 'none';
      changedEl.textContent = changed;
    }

    // Current folder / file
    const folderEl = _tiEl('tiStFolder');
    const fileEl   = _tiEl('tiStFile');
    if (folderEl) folderEl.textContent = (status.running || status.paused) ? (status.batchName || '') : '';
    if (fileEl)   fileEl.textContent   = (status.running || status.paused) ? (status.current   || '…') : '';

    // Data size
    const dataSizeEl = _tiEl('tiDataSize');
    if (dataSizeEl) {
      if ((status.running || status.paused) && status.copiedBytes) {
        dataSizeEl.textContent = 'Copied: ' + formatSize(status.copiedBytes);
        dataSizeEl.removeAttribute('hidden');
      } else if (status.result?.ok && status.copiedBytes) {
        dataSizeEl.textContent = 'Copied: ' + formatSize(status.copiedBytes);
        dataSizeEl.removeAttribute('hidden');
      } else {
        dataSizeEl.setAttribute('hidden', '');
      }
    }

    // ETA (rolling 30-second window, file-count based)
    const tiEtaEl = _tiEl('tiStatusEta');
    if (tiEtaEl) {
      if (status.running && !status.paused && status.total > 0) {
        const done = (status.copied || 0) + (status.skipped || 0) + (status.renamed || 0) + (status.changedSkipped || 0);
        const now  = Date.now();
        _tiEtaSamples.push({ ts: now, done });
        const cutoff = now - 30000;
        _tiEtaSamples = _tiEtaSamples.filter(s => s.ts >= cutoff);
        let etaText = 'Estimated remaining: Estimating…';
        if (_tiEtaSamples.length >= 2) {
          const oldest = _tiEtaSamples[0];
          const elapsed = (now - oldest.ts) / 1000;
          const filesProcessed = done - oldest.done;
          if (filesProcessed > 0 && elapsed > 0) {
            const remaining = status.total - done;
            const secLeft = Math.round((remaining / filesProcessed) * elapsed);
            etaText = 'Estimated remaining: ' + _tiFormatEta(secLeft);
          }
        }
        tiEtaEl.textContent = etaText;
        tiEtaEl.removeAttribute('hidden');
      } else if (status.paused) {
        tiEtaEl.textContent = 'Estimated remaining: Paused';
        tiEtaEl.removeAttribute('hidden');
      } else if (status.result) {
        tiEtaEl.textContent = status.result.ok && status.result.status !== 'partial' ? 'Estimated remaining: Complete' : '';
        if (tiEtaEl.textContent) tiEtaEl.removeAttribute('hidden'); else tiEtaEl.setAttribute('hidden', '');
      } else {
        tiEtaEl.setAttribute('hidden', '');
        tiEtaEl.textContent = '';
      }
    }

    // Speed (rolling 30-second window, byte-based)
    const tiSpeedEl = _tiEl('tiStatusSpeed');
    if (tiSpeedEl) {
      if (status.running && !status.paused) {
        const bytes = status.copiedBytes || 0;
        const now   = Date.now();
        _tiSpeedSamples.push({ ts: now, bytes });
        const cutoff = now - 30000;
        _tiSpeedSamples = _tiSpeedSamples.filter(s => s.ts >= cutoff);
        let speedText = 'Speed: Estimating…';
        if (_tiSpeedSamples.length >= 2) {
          const oldest     = _tiSpeedSamples[0];
          const elapsed    = (now - oldest.ts) / 1000;
          const bytesDelta = bytes - oldest.bytes;
          if (bytesDelta > 0 && elapsed > 0) {
            speedText = 'Speed: ' + _tiFormatSpeed(bytesDelta / elapsed / (1024 * 1024));
          }
        }
        tiSpeedEl.textContent = speedText;
        tiSpeedEl.removeAttribute('hidden');
      } else if (status.paused) {
        tiSpeedEl.textContent = 'Speed: Paused';
        tiSpeedEl.removeAttribute('hidden');
      } else {
        tiSpeedEl.setAttribute('hidden', '');
        tiSpeedEl.textContent = '';
      }
    }

    // Footer note + button phase
    const noteEl = _tiEl('tiFooterNote');
    if (status.paused) {
      if (noteEl) noteEl.textContent = 'Import paused.';
      _tiSetButtonPhase('paused');
    } else if (status.running) {
      if (noteEl) noteEl.textContent = 'Import in progress…';
      _tiSetButtonPhase('running');
    } else if (status.result?.ok && status.result.status === 'failed') {
      if (noteEl) noteEl.textContent = 'Import failed — no files copied.';
      _tiSetButtonPhase('failed');
    } else if (status.result?.ok) {
      const isPartial = status.result.status === 'partial';
      if (noteEl) noteEl.textContent = isPartial ? 'Completed with errors.' : 'Import complete.';
      _tiSetButtonPhase(isPartial ? 'failed' : 'done');
    } else if (status.result) {
      if (noteEl) noteEl.textContent = 'Import failed.';
      _tiSetButtonPhase('failed');
    } else {
      if (noteEl) noteEl.textContent = 'Transfer Drive → Main Archive Root';
      _tiSetButtonPhase('idle');
    }
  }

  function _tiFormatEta(sec) {
    if (sec < 60) return '< 1 min';
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    if (h === 0) return m + ' min';
    return h + ' hr ' + m + ' min';
  }

  function _tiFormatSpeed(mbps) {
    if (mbps < 10)   return mbps.toFixed(1) + ' MB/s';
    if (mbps < 1000) return Math.round(mbps) + ' MB/s';
    return (mbps / 1024).toFixed(1) + ' GB/s';
  }

  // ── Event listeners ───────────────────────────────────────────────────────

  document.getElementById('alocTransferImportBtn')?.addEventListener('click', () => {
    _alocClose();
    _tiOpen();
  });

  // While a transfer is active, close/Escape minimizes (runs in background) — never cancels.
  _tiEl('tiCloseBtn')?.addEventListener('click', () => { if (_tiRunning) _tiMinimize(); else _tiClose(); });
  _tiEl('tiMinimizeBtn')?.addEventListener('click', _tiMinimize);
  _tiEl('tiDoneBtn')?.addEventListener('click', _tiClose);

  _tiEl('transferImportModal')?.addEventListener('click', e => {
    if (e.target === _tiEl('transferImportModal') && !_tiRunning) _tiClose();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && _tiEl('transferImportModal')?.classList.contains('open')) {
      if (_tiRunning) _tiMinimize(); else _tiClose();
    }
  });

  // Register the reopen hook so the persistent pill can restore this modal.
  _transferMonitor.setReopenImport(_tiOpen);

  const TI_SELECT_ALL_SELECTOR =
    '#tiScopeTree .ti-cb-coll:not(:disabled), #tiScopeTree .ti-cb-devent:not(:disabled), ' +
    '#tiScopeTree .ti-cb-genfolder:not(:disabled), #tiScopeTree .ti-cb-genfile:not(:disabled)';
  _tiEl('tiSelectAllBtn')?.addEventListener('click', () => {
    document.querySelectorAll(TI_SELECT_ALL_SELECTOR).forEach(cb => {
      cb.checked = true;
      // bubbles:true — the generic-folder nested-selection cascade is delegated at the
      // treeEl level (arbitrary tree depth, nodes added lazily), so it only ever sees
      // events that actually bubble to it; a plain new Event('change') does not.
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  _tiEl('tiSelectNoneBtn')?.addEventListener('click', () => {
    document.querySelectorAll(TI_SELECT_ALL_SELECTOR).forEach(cb => {
      cb.checked = false;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });

  _tiEl('tiScanBtn')?.addEventListener('click',           _tiScanImport);
  _tiEl('tiPreviewBtn')?.addEventListener('click',        _tiPreview);
  _tiEl('tiImportBtn')?.addEventListener('click',         _tiStartImport);
  _tiEl('tiPauseBtn')?.addEventListener('click',          _tiPause);
  _tiEl('tiResumeInlineBtn')?.addEventListener('click',   _tiResumeInline);
  _tiEl('tiVerifyBtn')?.addEventListener('click',         _tiVerify);
  _tiEl('tiResumeBtn')?.addEventListener('click',         _tiResumeFromCheckpoint);
  _tiEl('tiStartFreshBtn')?.addEventListener('click',     _tiStartFresh);

  // Change Destination — an explicit, session-local override (never a settings write; see
  // plan Scenario D). Reuses the exact native folder-picker dialog Transfer Export's own
  // custom-destination picker uses (archive:chooseCustomDestFolder, bound here as
  // chooseCustomImportDestFolder). Cancellation (null) leaves the previous selection
  // unchanged, per requirement 10.
  _tiEl('tiChangeDestBtn')?.addEventListener('click', async () => {
    if (_tiRunning) { showMessage('Cannot change the destination while an import is running.', 4000); return; }
    const p = normalizePickedPath(await window.api.chooseCustomImportDestFolder().catch(() => null));
    if (!p) return;
    _tiCustomDestRoot = p;
    _tiInvalidatePreview();
    await _tiReloadForDestination();
  });

})();

// ── Archive Diagnostics (Phase 13A — read-only) ──────────────────────────────
(function () {
  'use strict';

  // No module-level report cache — report lives in local scope only (arch reviewer constraint)
  let _diagRunning = false;
  let _diagPoll    = null;

  const CATEGORY_LABELS = {
    'archive-root':    'Archive Root',
    'event-structure': 'Event Structure',
    'metadata-index':  'Metadata',
    'locks':           'Locks',
    'temp-files':      'Temp Files',
    'sync-queue':      'Sync Queue',
    'transfer':        'Transfer',
    'external-folder': 'External Folders',
  };
  const CATEGORY_ORDER = [
    'archive-root', 'event-structure', 'metadata-index',
    'locks', 'temp-files', 'sync-queue', 'transfer', 'external-folder',
  ];

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function _esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _diagClose() {
    document.getElementById('archiveDiagnosticsModal')?.classList.remove('open');
    _stopPoll();
    _stopAdoptPoll();
    _hideAdoptDetail();
  }

  function _startPoll() {
    if (_diagPoll) return;
    _diagPoll = setInterval(_pollOnce, 1200);
  }

  function _stopPoll() {
    if (_diagPoll) { clearInterval(_diagPoll); _diagPoll = null; }
  }

  // ── Rendering ───────────────────────────────────────────────────────────────

  function _renderReport(status, report) {
    const result = status.result || {};

    const statusEl = document.getElementById('diagStatusText');
    statusEl.className = 'diag-status-done';
    statusEl.textContent = status.completedAt
      ? `Completed at ${new Date(status.completedAt).toLocaleTimeString()}.`
      : 'Complete.';

    const bar = document.getElementById('diagSummaryBar');
    bar.hidden = false;
    document.getElementById('diagBadgeErrors').textContent   = `${result.errors   || 0} error${result.errors   !== 1 ? 's' : ''}`;
    document.getElementById('diagBadgeWarnings').textContent = `${result.warnings || 0} warning${result.warnings !== 1 ? 's' : ''}`;
    document.getElementById('diagBadgeInfos').textContent    = `${result.infos    || 0} info`;
    document.getElementById('diagTruncatedNote').hidden      = !result.truncated;

    const list = document.getElementById('diagList');
    const items = report && Array.isArray(report.items) ? report.items : [];

    if (items.length === 0) {
      list.innerHTML = '<div class="sq-empty">No issues detected across all scanned roots.</div>';
      return;
    }

    const groups = {};
    for (const item of items) {
      if (!groups[item.category]) groups[item.category] = [];
      groups[item.category].push(item);
    }

    const orderedKeys = [
      ...CATEGORY_ORDER.filter(k => groups[k]),
      ...Object.keys(groups).filter(k => !CATEGORY_ORDER.includes(k)),
    ];

    let html = '';
    for (const cat of orderedKeys) {
      const catItems = groups[cat] || [];
      const label = CATEGORY_LABELS[cat] || cat;
      html += `<div class="diag-group-header">${_esc(label)} (${catItems.length})</div>`;
      for (const item of catItems) {
        const sevClass     = item.severity === 'error'   ? 'diag-item-error'
                           : item.severity === 'warning' ? 'diag-item-warning'
                           :                               'diag-item-info';
        const sevTextClass = item.severity === 'error'   ? 'diag-item-sev-error'
                           : item.severity === 'warning' ? 'diag-item-sev-warning'
                           :                               'diag-item-sev-info';
        const isStaleLock = item.category === 'locks' && item.title === 'Stale archive lock' && item.path;
        const isTempFile  = item.category === 'temp-files' && item.path;
        html += `<div class="diag-item ${sevClass}">
  <div class="diag-item-header">
    <span class="diag-item-sev ${sevTextClass}">${_esc(item.severity)}</span>
    <span class="diag-item-title">${_esc(item.title)}</span>
  </div>
  ${item.message           ? `<div class="diag-item-msg">${_esc(item.message)}</div>` : ''}
  ${item.recommendedAction ? `<div class="diag-item-action">→ ${_esc(item.recommendedAction)}</div>` : ''}
  ${isStaleLock            ? `<button class="diag-release-btn" data-lock-path="${_esc(item.path)}">Release stale lock</button>` : ''}
  ${isTempFile             ? `<button class="diag-cleanup-btn" data-temp-path="${_esc(item.path)}">Clean up temp file</button>` : ''}
</div>`;
      }
    }
    list.innerHTML = html;
  }

  // ── Polling ───────────────────────────────────────────────────────────────────

  async function _pollOnce() {
    const status = await window.api.getDiagnosticsStatus().catch(() => null);
    if (!status) return;
    if (!status.running) {
      _diagRunning = false;
      _stopPoll();
      const report = await window.api.getDiagnosticsReport().catch(() => null);
      _renderReport(status, report);
      const btn = document.getElementById('diagRunBtn');
      if (btn) { btn.disabled = false; btn.textContent = 'Run Diagnostics'; }
    } else {
      const statusEl = document.getElementById('diagStatusText');
      if (statusEl) {
        statusEl.className   = 'diag-status-running';
        statusEl.textContent = `Scanning… ${status.itemCount} item${status.itemCount !== 1 ? 's' : ''} found so far.`;
      }
    }
  }

  // ── Open ──────────────────────────────────────────────────────────────────────

  async function _diagOpen() {
    document.getElementById('archiveDiagnosticsModal')?.classList.add('open');

    const status = await window.api.getDiagnosticsStatus().catch(() => null);
    if (!status) return;

    if (status.running) {
      _diagRunning = true;
      const btn = document.getElementById('diagRunBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Running…'; }
      const statusEl = document.getElementById('diagStatusText');
      if (statusEl) {
        statusEl.className   = 'diag-status-running';
        statusEl.textContent = `Scanning… ${status.itemCount} items found.`;
      }
      _startPoll();
    } else if (status.completedAt && status.result) {
      const report = await window.api.getDiagnosticsReport().catch(() => null);
      _renderReport(status, report);
    }
  }

  // ── Event listeners ───────────────────────────────────────────────────────────

  document.getElementById('alocDiagnosticsBtn')?.addEventListener('click', () => {
    _alocClose();
    _diagOpen();
  });

  document.getElementById('diagRunBtn')?.addEventListener('click', async () => {
    if (_diagRunning) return;
    _diagRunning = true;

    const btn      = document.getElementById('diagRunBtn');
    const statusEl = document.getElementById('diagStatusText');
    const list     = document.getElementById('diagList');
    const bar      = document.getElementById('diagSummaryBar');

    if (btn)      { btn.disabled = true; btn.textContent = 'Running…'; }
    if (statusEl) { statusEl.className = 'diag-status-running'; statusEl.textContent = 'Starting scan…'; }
    if (bar)      { bar.hidden = true; }
    if (list)     { list.innerHTML = '<div class="sq-empty">Scanning…</div>'; }

    const res = await window.api.runDiagnostics('allConfiguredRoots').catch(() => null);
    if (!res || !res.ok) {
      _diagRunning = false;
      if (btn)      { btn.disabled = false; btn.textContent = 'Run Diagnostics'; }
      if (statusEl) {
        statusEl.className   = 'diag-status-done';
        statusEl.textContent = (res && res.reason === 'busy')
          ? 'A scan is already running.'
          : 'Failed to start diagnostics.';
      }
      return;
    }
    _startPoll();
  });

  document.getElementById('diagCloseBtn')?.addEventListener('click', _diagClose);
  document.getElementById('diagDoneBtn')?.addEventListener('click',  _diagClose);

  document.getElementById('archiveDiagnosticsModal')?.addEventListener('click', e => {
    if (e.target === document.getElementById('archiveDiagnosticsModal')) _diagClose();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('archiveDiagnosticsModal')?.classList.contains('open')) {
      _diagClose();
    }
  });

  // ── Metadata Audit (Phase E — read-only audit) ──

  let _maJobId = null;
  let _maPoll = null;
  let _maScopeFolderPath = null;
  let _maRunning = false;

  const MA_STATUS_LABEL = {
    complete: 'Complete', partial: 'Partial', ambiguous: 'Ambiguous',
    'read-error': 'Read error', excluded: 'Excluded',
  };

  function _maStopPoll() {
    if (_maPoll) { clearInterval(_maPoll); _maPoll = null; }
  }
  // Exposed so the outer-scope _msClose() (Metadata Management modal, defined
  // elsewhere in this file) can stop an in-flight audit poll on close/backdrop/
  // Escape, regardless of which tab was active — this IIFE is the only owner of
  // _maPoll's lifecycle, so the poll itself is still only ever stopped from here.
  window._maStopPoll = _maStopPoll;

  function _maRenderList(report) {
    const list = document.getElementById('maList');
    if (!list) return;
    const exceptions = report.items.filter(i => i.status !== 'complete' && i.status !== 'excluded');
    if (exceptions.length === 0) {
      list.innerHTML = '<div class="sq-empty">No exceptions in this page of results.</div>';
      document.querySelector('#msTabAudit .ma-results-scroll')?.classList.add('ma-results-scroll--empty');
      return;
    }
    document.querySelector('#msTabAudit .ma-results-scroll')?.classList.remove('ma-results-scroll--empty');
    let html = '';
    for (const item of exceptions.slice(0, 100)) {
      const sevClass = item.status === 'ambiguous' || item.status === 'read-error' ? 'diag-item-error' : 'diag-item-warn';
      // intentDiagnostics are advisory flags the resolver/auditor attaches (e.g. a
      // persisted tag-refinement label no longer offered by the component, a file
      // with no reliable photographer to resolve, suspected Creator corruption, or
      // an attribution conflict/unverified-RAW case — see eventEvidenceReconstruction.js
      // and metadataAuditService.js for the full set). Some of these already keep the
      // record out of 'complete' so it isn't filtered from this list at all; either
      // way the diagnostic TEXT must still reach the operator here — a flag with
      // nowhere to render is the same as "flagged but invisible."
      const diagText = Array.isArray(item.intentDiagnostics) && item.intentDiagnostics.length
        ? `flags: ${item.intentDiagnostics.map(_esc).join(', ')}`
        : '';
      const detail = item.status === 'ambiguous'
        ? [`Ambiguous: ${_esc(item.ambiguityReason || '')}`, diagText].filter(Boolean).join(' · ')
        : item.status === 'read-error'
          ? [`Read error: ${_esc(item.error || '')}`, diagText].filter(Boolean).join(' · ')
          : [
              item.fields ? Object.entries(item.fields).filter(([, d]) => d.status !== 'match').map(([f, d]) => `${f}: ${d.status}`).join(', ') : '',
              item.keywords && !item.keywords.compliant ? 'keywords: non-compliant' : '',
              diagText,
            ].filter(Boolean).join(' · ');
      html += `<div class="diag-item ${sevClass}">
  <div class="diag-item-header">
    <span class="diag-item-sev">${_esc(MA_STATUS_LABEL[item.status] || item.status)}</span>
    <span class="diag-item-title">${_esc(item.filePath)}</span>
  </div>
  <div class="diag-item-msg">${detail}</div>
</div>`;
    }
    list.innerHTML = html;
  }

  async function _maPollOnce() {
    const status = await window.api.getMetadataAuditStatus(_maJobId).catch(() => null);
    if (!status) return;
    const statusEl = document.getElementById('maStatusText');
    const bar = document.getElementById('maSummaryBar');
    if (status.running) {
      if (statusEl) statusEl.textContent = `Scanning… ${status.eventsScanned}/${status.eventsTotal} events, ${status.scannedCount} files, ${status.exceptionCount} exceptions so far.`;
      return;
    }
    _maRunning = false;
    _maStopPoll();
    document.getElementById('maRunBtn').disabled = false;
    document.getElementById('maRunBtn').textContent = 'Run Audit';
    document.getElementById('maCancelBtn').hidden = true;

    if (statusEl) {
      const cancelledNote = status.cancelled ? ' (cancelled — partial results)' : '';
      const scopeNote = status.resumedOverChangedScope ? ' — scope changed since this job started, resumed report may be incomplete for new content' : '';
      statusEl.textContent = `Done: ${status.eventsScanned}/${status.eventsTotal} events, ${status.scannedCount} files scanned, ${status.exceptionCount} exceptions.${cancelledNote}${scopeNote}`;
    }
    if (bar) {
      bar.hidden = false;
      document.getElementById('maBadgeExceptions').textContent = `${status.exceptionCount} exceptions`;
      document.getElementById('maBadgeScanned').textContent = `${status.scannedCount} scanned`;
    }

    const report = await window.api.getMetadataAuditReport(_maJobId, 0, 500, null).catch(() => null);
    if (report) _maRenderList(report);

    document.getElementById('maExportJsonBtn').hidden = false;
    document.getElementById('maExportCsvBtn').hidden = false;
    document.getElementById('maRepairBtn').hidden = status.exceptionCount === 0;
  }

  document.getElementById('maScopeFolder')?.addEventListener('change', async (e) => {
    if (!e.target.checked) return;
    const chosen = await window.api.chooseMetadataAuditFolder().catch(() => null);
    const pathEl = document.getElementById('maScopeFolderPath');
    if (chosen) {
      _maScopeFolderPath = chosen;
      if (pathEl) pathEl.textContent = chosen;
    } else {
      document.getElementById('maScopeArchiveRoot').checked = true;
    }
  });

  document.getElementById('maRunBtn')?.addEventListener('click', async () => {
    if (_maRunning) return;
    const useFolder = document.getElementById('maScopeFolder')?.checked;
    if (useFolder && !_maScopeFolderPath) return;
    const scope = useFolder
      ? { type: 'event', rootPath: _maScopeFolderPath } // operator-chosen folder — most callers point this at a single event; broader folders can be re-run as 'collection'/'archiveRoot' scope via future UI polish.
      : { type: 'archiveRoot' };

    _maRunning = true;
    const btn = document.getElementById('maRunBtn');
    btn.disabled = true; btn.textContent = 'Running…';
    document.getElementById('maCancelBtn').hidden = false;
    document.getElementById('maSummaryBar').hidden = true;
    document.getElementById('maExportJsonBtn').hidden = true;
    document.getElementById('maExportCsvBtn').hidden = true;
    document.getElementById('maRepairBtn').hidden = true;
    document.getElementById('maList').innerHTML = '<div class="sq-empty">Scanning…</div>';
    document.querySelector('#msTabAudit .ma-results-scroll')?.classList.add('ma-results-scroll--empty');
    document.getElementById('maStatusText').textContent = 'Starting scan…';

    const res = await window.api.runMetadataAudit(scope).catch(() => null);
    if (!res || !res.ok) {
      _maRunning = false;
      btn.disabled = false; btn.textContent = 'Run Audit';
      document.getElementById('maCancelBtn').hidden = true;
      document.getElementById('maStatusText').textContent = res?.reason === 'busy' ? 'An audit is already running.' : 'Failed to start audit.';
      return;
    }
    _maJobId = res.jobId;
    _maStopPoll();
    _maPoll = setInterval(_maPollOnce, 1200);
  });

  document.getElementById('maCancelBtn')?.addEventListener('click', async () => {
    if (!_maJobId) return;
    await window.api.cancelMetadataAudit(_maJobId).catch(() => {});
  });

  document.getElementById('maExportJsonBtn')?.addEventListener('click', async () => {
    if (!_maJobId) return;
    await window.api.exportMetadataAuditReport(_maJobId, 'json', false).catch(() => {});
  });
  document.getElementById('maExportCsvBtn')?.addEventListener('click', async () => {
    if (!_maJobId) return;
    await window.api.exportMetadataAuditReport(_maJobId, 'csv', false).catch(() => {});
  });

  // ── Repair (exhaustive preview, explicit confirmation before any write) ────────

  function _maRenderRepairPreview(items) {
    const list = document.getElementById('maRepairList');
    if (!list) return;
    const writable = items.filter(i => i.proposedAction === 'write');
    const stale = items.filter(i => i.stale);
    let html = `<div class="sq-footer-note">${writable.length} file(s) will be written; ${stale.length} skipped as stale (re-audit required).</div>`;
    for (const item of writable.slice(0, 100)) {
      const changes = item.fieldsToChange.map(c => `${_esc(c.field)}: "${_esc(c.from)}" → "${_esc(Array.isArray(c.to) ? c.to.join(', ') : c.to)}"`).join('; ');
      html += `<div class="diag-item diag-item-warn">
  <div class="diag-item-header"><span class="diag-item-title">${_esc(item.filePath)}</span></div>
  <div class="diag-item-msg">${changes}</div>
</div>`;
    }
    for (const item of stale.slice(0, 20)) {
      html += `<div class="diag-item diag-item-error">
  <div class="diag-item-header"><span class="diag-item-title">${_esc(item.filePath)}</span></div>
  <div class="diag-item-msg">${_esc(item.staleReason || 're-audit required')}</div>
</div>`;
    }
    list.innerHTML = html;
    document.getElementById('maRepairConfirmBtn').hidden = writable.length === 0;
  }

  document.getElementById('maRepairBtn')?.addEventListener('click', async () => {
    if (!_maJobId) return;
    const section = document.getElementById('maRepairSection');
    const statusEl = document.getElementById('maRepairStatusText');
    section.hidden = false;
    statusEl.textContent = 'Loading repair preview…';
    const preview = await window.api.previewMetadataRepair(_maJobId).catch(() => null);
    if (!preview || !preview.ok) {
      statusEl.textContent = 'Failed to build repair preview.';
      return;
    }
    statusEl.textContent = `Repair Preview — ${preview.items.length} candidate file(s)`;
    _maRenderRepairPreview(preview.items);
  });

  document.getElementById('maRepairConfirmBtn')?.addEventListener('click', async () => {
    if (!_maJobId) return;
    const btn = document.getElementById('maRepairConfirmBtn');
    btn.disabled = true; btn.textContent = 'Writing…';
    const result = await window.api.runMetadataRepair(_maJobId).catch(() => null);
    const statusEl = document.getElementById('maRepairStatusText');
    if (!result || !result.ok) {
      statusEl.textContent = 'Repair failed to run.';
    } else if (result.reason === 'nothing-to-repair') {
      statusEl.textContent = 'Nothing left to repair (all candidates were stale since the audit ran).';
    } else {
      const r = result.result;
      statusEl.textContent = `Repair complete — ${r.complete} fixed, ${r.partial} partial, ${r.failed} failed.`;
      document.getElementById('maRepairList').innerHTML = '';
    }
    btn.hidden = true;
    btn.disabled = false; btn.textContent = 'Confirm & Write Repairs';
  });

  // The Audit & Repair tab has no local Close button — the Metadata Management
  // modal's own shared footer Close (#msCloseFooterBtn) already covers every tab,
  // and closing (via that button, Escape, or backdrop) routes through _msClose(),
  // which also stops this IIFE's audit poll via window._maStopPoll (see above).
  // The standalone #metadataAuditModal overlay no longer exists, so its own
  // backdrop-click/Escape listeners are gone too — #metadataSyncModal owns those now.

  // ── Archive Consistency Report (Phase 13D-1 — read-only) ─────────────────────

  function _crRootRow(label, info) {
    const statusClass = info.status === 'ready'     ? 'cr-val-ready'
                      : info.status === 'not-set'   ? 'cr-val-muted'
                      : info.status === 'not-found' ? 'cr-val-warn'
                      :                               'cr-val-error';
    const statusLabel = info.status === 'ready'     ? 'Ready'
                      : info.status === 'not-set'   ? 'Not configured'
                      : info.status === 'not-found' ? 'Not found'
                      :                               'Error';
    return `<div class="cr-row">
      <span class="cr-key">${_esc(label)}</span>
      <span class="cr-val ${statusClass}">${statusLabel}</span>
    </div>`;
  }

  function _crNum(n) {
    return n == null ? '<span class="cr-val-muted">—</span>' : `<span>${_esc(String(n))}</span>`;
  }

  function _crTs(iso) {
    if (!iso) return '';
    try { return new Date(iso).toLocaleString(); } catch { return iso; }
  }

  function _renderConsistencyReport(report) {
    const r    = report;
    const errs = Array.isArray(r.sectionErrors) ? r.sectionErrors : [];
    const _hasErr = key => errs.some(e => e.section === key);
    const syncedCount = r.sync.total - r.sync.ready - r.sync.syncing - r.sync.needsAttention - r.sync.failed;

    return `
      <div class="cr-ts">Generated: ${_esc(_crTs(r.generatedAt))}</div>

      ${errs.length ? '<div class="cr-status-row cr-val-warn">Some report sections could not be loaded.</div>' : ''}

      <div class="cr-section">
        <div class="cr-section-title">Roots</div>
        <div class="cr-grid">
          ${_crRootRow('Active Archive Root', r.roots.activeArchiveRoot)}
          ${_crRootRow('Local Staging Root',  r.roots.localStagingRoot)}
          ${_crRootRow('Transfer Drive Root', r.roots.transferDriveRoot)}
          ${_crRootRow('Main Archive Root',   r.roots.mainArchiveRoot)}
        </div>
      </div>

      <div class="cr-section">
        <div class="cr-section-title">Events</div>
        <div class="cr-grid">
          <div class="cr-row"><span class="cr-key">Managed events</span>${_crNum(r.events.managed)}</div>
          <div class="cr-row"><span class="cr-key">Adoption candidates</span>${_crNum(r.events.adoptionCandidates)}</div>
          <div class="cr-row"><span class="cr-key">Blocked candidates</span>${_crNum(r.events.blockedCandidates)}</div>
          <div class="cr-row"><span class="cr-key">Cache age</span><span class="cr-val-muted">${r.events.cacheAge ? _esc(_crTs(r.events.cacheAge)) : '—'}</span></div>
        </div>
      </div>

      <div class="cr-section">
        <div class="cr-section-title">Sync Queue</div>
        <div class="cr-grid">
          ${_hasErr('sync') ? '<div class="cr-unavail">Unavailable</div>' : `
          <div class="cr-row"><span class="cr-key">Ready for sync</span><span class="cr-val">${r.sync.ready}</span></div>
          <div class="cr-row"><span class="cr-key">Needs attention</span><span class="cr-val ${r.sync.needsAttention > 0 ? 'cr-val-warn' : ''}">${r.sync.needsAttention}</span></div>
          <div class="cr-row"><span class="cr-key">Syncing</span><span class="cr-val">${r.sync.syncing}</span></div>
          <div class="cr-row"><span class="cr-key">Failed</span><span class="cr-val ${r.sync.failed > 0 ? 'cr-val-error' : ''}">${r.sync.failed}</span></div>
          <div class="cr-row"><span class="cr-key">Synced / other</span><span class="cr-val">${Math.max(0, syncedCount)}</span></div>
          <div class="cr-row"><span class="cr-key">Issues reviewed</span><span class="cr-val">${r.sync.reviewed}${_hasErr('sync.reviews') ? '<span class="cr-val-warn" title="Review count unavailable"> *</span>' : ''}</span></div>
          <div class="cr-row"><span class="cr-key">Total jobs</span><span class="cr-val">${r.sync.total}</span></div>
          `}
        </div>
      </div>

      <div class="cr-section">
        <div class="cr-section-title">Active Archive Locks</div>
        <div class="cr-grid">
          ${_hasErr('locks') ? '<div class="cr-unavail">Unavailable</div>' : `
          <div class="cr-row"><span class="cr-key">Active locks</span><span class="cr-val">${r.locks.active}</span></div>
          <div class="cr-row"><span class="cr-key">Stale locks</span><span class="cr-val ${r.locks.stale > 0 ? 'cr-val-warn' : ''}">${r.locks.stale}</span></div>
          `}
        </div>
      </div>

      <div class="cr-section">
        <div class="cr-section-title">Transfer</div>
        <div class="cr-grid">
          <div class="cr-row"><span class="cr-key">Last export</span><span class="cr-val-muted">${_hasErr('transfer.export') ? 'Unavailable' : r.transfer.export.running ? 'Running…' : (r.transfer.export.completedAt ? _esc(_crTs(r.transfer.export.completedAt)) : '—')}</span></div>
          <div class="cr-row"><span class="cr-key">Last import</span><span class="cr-val-muted">${_hasErr('transfer.import') ? 'Unavailable' : r.transfer.import.running ? 'Running…' : (r.transfer.import.completedAt ? _esc(_crTs(r.transfer.import.completedAt)) : '—')}</span></div>
        </div>
      </div>

      <div class="cr-section">
        <div class="cr-section-title">Last Diagnostics Run</div>
        <div class="cr-grid">
          <div class="cr-row"><span class="cr-key">Errors</span><span class="cr-val ${(r.diagnostics.errors ?? 0) > 0 ? 'cr-val-error' : ''}">${_crNum(r.diagnostics.errors)}</span></div>
          <div class="cr-row"><span class="cr-key">Warnings</span><span class="cr-val ${(r.diagnostics.warnings ?? 0) > 0 ? 'cr-val-warn' : ''}">${_crNum(r.diagnostics.warnings)}</span></div>
          <div class="cr-row"><span class="cr-key">Info</span>${_crNum(r.diagnostics.infos)}</div>
          <div class="cr-row"><span class="cr-key">Completed</span><span class="cr-val-muted">${r.diagnostics.completedAt ? _esc(_crTs(r.diagnostics.completedAt)) : '—'}</span></div>
        </div>
      </div>
    `;
  }

  async function _crOpen() {
    document.getElementById('archiveConsistencyModal')?.classList.add('open');
    const existing = await window.api.getConsistencyReport?.().catch(() => null);
    if (existing && !existing.error) {
      const bodyEl = document.getElementById('crBody');
      if (bodyEl) bodyEl.innerHTML = _renderConsistencyReport(existing);
    }
  }

  function _crClose() {
    document.getElementById('archiveConsistencyModal')?.classList.remove('open');
  }

  document.getElementById('diagConsistencyBtn')?.addEventListener('click', _crOpen);
  document.getElementById('crCloseBtn')?.addEventListener('click', _crClose);
  document.getElementById('crDoneBtn')?.addEventListener('click',  _crClose);

  document.getElementById('archiveConsistencyModal')?.addEventListener('click', e => {
    if (e.target === document.getElementById('archiveConsistencyModal')) _crClose();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('archiveConsistencyModal')?.classList.contains('open')) {
      _crClose();
    }
  });

  document.getElementById('crGenerateBtn')?.addEventListener('click', async () => {
    const btn      = document.getElementById('crGenerateBtn');
    const statusEl = document.getElementById('crStatusText');
    const bodyEl   = document.getElementById('crBody');

    if (btn) { btn.disabled = true; btn.textContent = 'Generating…'; }
    if (statusEl) { statusEl.className = 'cr-status-row cr-status-running'; statusEl.textContent = 'Collecting archive data…'; }

    const report = await window.api.generateConsistencyReport().catch(() => null);

    if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }

    if (!report || report.error) {
      if (statusEl) { statusEl.className = 'cr-status-row'; statusEl.textContent = report?.error ? `Error: ${report.error}` : 'Failed to generate report.'; }
      return;
    }

    if (statusEl) { statusEl.className = 'cr-status-row'; statusEl.textContent = ''; }
    if (bodyEl) {
      bodyEl.innerHTML = _renderConsistencyReport(report);
    }
  });

  // ── Archive Completeness Checklist (Phase 13D-3 — read-only) ────────────────

  const _CL_CATEGORY_LABELS = {
    roots:       'Archive Roots',
    sync:        'Sync Queue',
    locks:       'Locks & Temp Files',
    transfer:    'Transfer',
    adoption:    'Adoption',
    diagnostics: 'Diagnostics',
  };
  const _CL_CATEGORY_ORDER = ['roots', 'sync', 'locks', 'transfer', 'adoption', 'diagnostics'];

  function _clIcon(status) {
    switch (status) {
      case 'pass':          return '<span class="cl-item-icon cl-icon-pass">✓</span>';
      case 'warning':       return '<span class="cl-item-icon cl-icon-warn">⚠</span>';
      case 'fail':          return '<span class="cl-item-icon cl-icon-fail">✗</span>';
      case 'not-available': return '<span class="cl-item-icon cl-icon-na">—</span>';
      default:              return '<span class="cl-item-icon cl-icon-na">?</span>';
    }
  }

  function _clReadinessSummary(checklist) {
    const readiness = checklist.readiness;
    const cls      = readiness === 'ready'           ? 'cl-readiness-ready'
                   : readiness === 'needs-attention' ? 'cl-readiness-attention'
                   : readiness === 'blocked'         ? 'cl-readiness-blocked'
                   : 'cl-readiness-unknown';
    const icon     = readiness === 'ready'           ? '✓'
                   : readiness === 'needs-attention' ? '⚠'
                   : readiness === 'blocked'         ? '✗'
                   : '?';
    const headline = readiness === 'ready'           ? 'Archive Operations Ready'
                   : readiness === 'needs-attention' ? 'Archive Operations Need Attention'
                   : readiness === 'blocked'         ? 'Archive Operations Blocked'
                   : 'Archive Operations Status Unknown';
    const sub      = readiness === 'ready'           ? 'All required checks have passed.'
                   : readiness === 'needs-attention' ? 'Review warnings before live use.'
                   : readiness === 'blocked'         ? 'Resolve failed checks before live use.'
                   : '';

    const _CRITICAL_IDS = new Set(['root.active','root.main','sync.failed','sync.unreviewed','diag.errors']);
    const allItems   = checklist.items || [];
    const critFails  = allItems.filter(i => i.status === 'fail'    && _CRITICAL_IDS.has(i.id));
    const otherFails = allItems.filter(i => i.status === 'fail'    && !_CRITICAL_IDS.has(i.id));
    const warnings   = allItems.filter(i => i.status === 'warning');
    const topReasons = [...critFails, ...otherFails, ...warnings].slice(0, 3);

    const reasonsHtml = topReasons.length
      ? `<div class="cl-readiness-reasons">${topReasons.map(i =>
          `<div class="cl-readiness-reason">${_clIcon(i.status)}<span>${_esc(i.label)}</span></div>`
        ).join('')}</div>`
      : '';
    const subHtml  = sub ? `<div class="cl-readiness-sub">${_esc(sub)}</div>` : '';
    const nextText = readiness === 'blocked'         ? 'Fix blocked items to restore operations.'
                   : readiness === 'needs-attention' ? 'Open checklist items for details.'
                   : null;
    const nextHtml = (nextText && topReasons.length)
      ? `<div class="cl-readiness-next">→ ${_esc(nextText)}</div>`
      : '';

    return `
      <div class="cl-readiness ${cls}">
        <div class="cl-readiness-headline">${icon} ${_esc(headline)}</div>
        ${subHtml}${reasonsHtml}${nextHtml}
      </div>`;
  }

  function _clRenderItem(item) {
    const msgHtml    = item.message           ? `<div class="cl-item-msg">${_esc(item.message)}</div>` : '';
    const actionHtml = item.recommendedAction ? `<div class="cl-item-action">→ ${_esc(item.recommendedAction)}</div>` : '';
    return `
      <div class="cl-item">
        ${_clIcon(item.status)}
        <div class="cl-item-content">
          <div class="cl-item-label">${_esc(item.label)}</div>
          ${msgHtml}${actionHtml}
        </div>
      </div>`;
  }

  function _clRenderChecklist(checklist) {
    const s = checklist.summary || {};
    const summaryHtml = `
      <div class="cl-summary">
        <span class="cl-summary-pass">✓ ${s.pass ?? 0} pass</span>
        <span class="cl-summary-warn">⚠ ${s.warning ?? 0} warning</span>
        <span class="cl-summary-fail">✗ ${s.fail ?? 0} fail</span>
        <span>&nbsp;${s.notAvailable ?? 0} n/a</span>
      </div>`;

    const itemsByCategory = {};
    for (const item of (checklist.items || [])) {
      (itemsByCategory[item.category] = itemsByCategory[item.category] || []).push(item);
    }

    const sectionsHtml = _CL_CATEGORY_ORDER
      .filter(cat => itemsByCategory[cat]?.length)
      .map(cat => `
        <div class="cl-section">
          <div class="cl-section-title">${_esc(_CL_CATEGORY_LABELS[cat] || cat)}</div>
          ${itemsByCategory[cat].map(_clRenderItem).join('')}
        </div>`)
      .join('');

    const ts = checklist.generatedAt ? `<div class="cr-ts">Generated: ${_esc(_crTs(checklist.generatedAt))}</div>` : '';
    return `${_clReadinessSummary(checklist)}${summaryHtml}${sectionsHtml}${ts}`;
  }

  async function _clOpen() {
    document.getElementById('archiveChecklistModal')?.classList.add('open');
    const existing = await window.api.getCompletenessChecklist?.().catch(() => null);
    if (existing && !existing.error && !existing.busy) {
      const bodyEl = document.getElementById('clBody');
      if (bodyEl) bodyEl.innerHTML = _clRenderChecklist(existing);
    }
  }

  function _clClose() {
    document.getElementById('archiveChecklistModal')?.classList.remove('open');
  }

  document.getElementById('diagChecklistBtn')?.addEventListener('click', _clOpen);
  document.getElementById('clCloseBtn')?.addEventListener('click', _clClose);
  document.getElementById('clDoneBtn')?.addEventListener('click',  _clClose);

  document.getElementById('archiveChecklistModal')?.addEventListener('click', e => {
    if (e.target === document.getElementById('archiveChecklistModal')) _clClose();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('archiveChecklistModal')?.classList.contains('open')) {
      _clClose();
    }
  });

  document.getElementById('clGenerateBtn')?.addEventListener('click', async () => {
    const btn      = document.getElementById('clGenerateBtn');
    const statusEl = document.getElementById('clStatusText');
    const bodyEl   = document.getElementById('clBody');

    if (btn) { btn.disabled = true; btn.textContent = 'Generating…'; }
    if (statusEl) { statusEl.className = 'cr-status-row cr-status-running'; statusEl.textContent = 'Checking archive readiness…'; }

    const checklist = await window.api.generateCompletenessChecklist().catch(() => null);

    if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }

    if (!checklist || checklist.error) {
      if (statusEl) {
        statusEl.className = 'cr-status-row';
        statusEl.textContent = checklist?.error ? `Error: ${checklist.error}` : 'Failed to generate checklist.';
      }
      return;
    }

    if (statusEl) { statusEl.className = 'cr-status-row'; statusEl.textContent = ''; }
    if (bodyEl) bodyEl.innerHTML = _clRenderChecklist(checklist);
  });

  // ── Archive Audit Timeline (Phase 13D-5 — read-only) ────────────────────────

  const _AT_TYPE_LABELS = {
    'transfer-export':       'Transfer Export',
    'transfer-import':       'Transfer Import',
    'archive-sync':          'Archive Sync',
    'sync-review':           'Sync Review',
    'diagnostics':           'Diagnostics',
    'consistency-report':    'Consistency',
    'completeness-checklist':'Checklist',
  };

  function _atIcon(status) {
    switch (status) {
      case 'success':  return '<span class="at-icon at-icon-success">✓</span>';
      case 'warning':  return '<span class="at-icon at-icon-warning">⚠</span>';
      case 'failed':   return '<span class="at-icon at-icon-failed">✗</span>';
      case 'reviewed': return '<span class="at-icon at-icon-reviewed">✔</span>';
      default:         return '<span class="at-icon at-icon-info">·</span>';
    }
  }

  function _atRenderEntry(e) {
    const typeLabel = _esc(_AT_TYPE_LABELS[e.type] || e.type);
    const tsStr     = e.timestamp ? _esc(_crTs(e.timestamp)) : '';
    const msgHtml   = e.message   ? `<div class="at-msg">${_esc(e.message)}</div>` : '';
    const metaParts = [];
    if (tsStr)       metaParts.push(`<span class="at-ts">${tsStr}</span>`);
    if (e.operator)  metaParts.push(`<span>${_esc(e.operator)}</span>`);
    if (e.deviceName)metaParts.push(`<span>${_esc(e.deviceName)}</span>`);
    const metaHtml = metaParts.length
      ? `<div class="at-meta">${metaParts.join('')}</div>`
      : '';
    return `
      <div class="at-entry">
        ${_atIcon(e.status)}
        <div class="at-body-col">
          <div class="at-title">
            <span class="at-type-badge">${typeLabel}</span>
            &nbsp;${_esc(e.title)}
          </div>
          ${msgHtml}${metaHtml}
        </div>
      </div>`;
  }

  function _atRenderTimeline(timeline) {
    const parts = [];
    if (timeline.sourceErrors?.length) {
      const errs = timeline.sourceErrors.map(e => _esc(e.source)).join(', ');
      parts.push(`<div class="at-source-warn">⚠ Some sources unavailable: ${errs}</div>`);
    }
    if (!timeline.entries?.length) {
      parts.push('<div class="at-empty">No operations recorded yet.</div>');
    } else {
      for (const entry of timeline.entries) {
        parts.push(_atRenderEntry(entry));
      }
    }
    if (timeline.generatedAt) {
      parts.push(`<div class="cr-ts" style="margin-top:8px">Generated: ${_esc(_crTs(timeline.generatedAt))}</div>`);
    }
    return parts.join('');
  }

  async function _atOpen() {
    document.getElementById('archiveAuditModal')?.classList.add('open');
    const existing = await window.api.getAuditTimeline?.().catch(() => null);
    if (existing && !existing.error && !existing.busy) {
      const bodyEl = document.getElementById('atBody');
      if (bodyEl) bodyEl.innerHTML = _atRenderTimeline(existing);
    }
  }

  function _atClose() {
    document.getElementById('archiveAuditModal')?.classList.remove('open');
  }

  document.getElementById('diagAuditBtn')?.addEventListener('click', _atOpen);
  document.getElementById('atCloseBtn')?.addEventListener('click',   _atClose);
  document.getElementById('atDoneBtn')?.addEventListener('click',    _atClose);

  document.getElementById('archiveAuditModal')?.addEventListener('click', e => {
    if (e.target === document.getElementById('archiveAuditModal')) _atClose();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('archiveAuditModal')?.classList.contains('open')) {
      _atClose();
    }
  });

  document.getElementById('atGenerateBtn')?.addEventListener('click', async () => {
    const btn      = document.getElementById('atGenerateBtn');
    const statusEl = document.getElementById('atStatusText');
    const bodyEl   = document.getElementById('atBody');

    if (btn) { btn.disabled = true; btn.textContent = 'Loading…'; }
    if (statusEl) { statusEl.className = 'cr-status-row cr-status-running'; statusEl.textContent = 'Reading archive operation history…'; }

    const timeline = await window.api.generateAuditTimeline().catch(() => null);

    if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }

    if (!timeline || timeline.error) {
      if (statusEl) {
        statusEl.className  = 'cr-status-row';
        statusEl.textContent = timeline?.error ? `Error: ${timeline.error}` : 'Failed to load timeline.';
      }
      return;
    }

    if (statusEl) { statusEl.className = 'cr-status-row'; statusEl.textContent = ''; }
    if (bodyEl) bodyEl.innerHTML = _atRenderTimeline(timeline);
  });

  // ── Adoption Preview (Phase 13C-1 — read-only) ───────────────────────────────

  let _adoptRunning = false;
  let _adoptPoll    = null;
  let _adoptItems   = [];

  const READINESS_LABELS = {
    'ready-to-adopt-later': 'Ready',
    'ready-for-review':     'Ready',         // legacy compat
    'needs-manual-review':  'Needs review',
    'blocked':              'Blocked',
    'not-auto-adoptable':   'Not adoptable', // legacy compat
  };

  function _startAdoptPoll() {
    if (_adoptPoll) return;
    _adoptPoll = setInterval(_pollAdoptOnce, 1200);
  }

  function _stopAdoptPoll() {
    if (_adoptPoll) { clearInterval(_adoptPoll); _adoptPoll = null; }
  }

  function _renderAdoptionReport(report) {
    const listEl   = document.getElementById('adoptionList');
    const statusEl = document.getElementById('adoptStatusText');
    if (!listEl) return;

    const items = report && Array.isArray(report.items) ? report.items : [];
    _adoptItems = items;

    if (statusEl) {
      let text = `${items.length} candidate${items.length !== 1 ? 's' : ''}`;
      if (report?.truncated) text += ' (capped at 200)';
      statusEl.textContent = text;
    }

    if (items.length === 0) {
      listEl.innerHTML = '<div class="sq-empty">No adoption candidates found — all folders either have event.json or were excluded.</div>';
      return;
    }

    let html = `<div class="adopt-col-header">
      <div>Folder</div><div>Collection</div><div>Readiness</div><div>Reason</div>
    </div>`;

    for (const item of items) {
      const badge     = READINESS_LABELS[item.readiness] || item.readiness;
      const reasonStr = (item.reasons || []).join(' · ');
      const inferred  = [];
      if (item.inferred?.hijriDate) inferred.push(item.inferred.hijriDate);
      if (item.inferred?.sequence)  inferred.push(`#${item.inferred.sequence}`);
      html += `<div class="adopt-row">
        <div>
          <div class="adopt-folder">${_esc(item.folderName)}</div>
          ${inferred.length ? `<div class="adopt-inferred">${_esc(inferred.join(' · '))}</div>` : ''}
          <button type="button" class="adopt-detail-btn" data-item-id="${_esc(item.id)}">Details</button>
        </div>
        <div class="adopt-coll">${_esc(item.collectionName)}</div>
        <div><span class="adopt-badge adopt-badge--${_esc(item.readiness)}">${_esc(badge)}</span></div>
        <div class="adopt-reasons">${_esc(reasonStr)}</div>
      </div>`;
    }
    listEl.innerHTML = html;
  }

  async function _pollAdoptOnce() {
    const status = await window.api.getAdoptionPreviewStatus().catch(() => null);
    if (!status) return;
    if (!status.running) {
      _adoptRunning = false;
      _stopAdoptPoll();
      const report = await window.api.getAdoptionPreviewReport().catch(() => null);
      _renderAdoptionReport(report);
      const btn = document.getElementById('diagAdoptBtn');
      if (btn) { btn.disabled = false; btn.textContent = 'Preview Adoptions'; }
    } else {
      const statusEl = document.getElementById('adoptStatusText');
      if (statusEl) statusEl.textContent = `Scanning… ${status.itemCount} found so far.`;
    }
  }

  function _hideAdoptDetail() {
    const panel = document.getElementById('adoptDetailPanel');
    if (panel) { panel.hidden = true; panel.innerHTML = ''; }
  }

  // ── Adoption Plan Preview (Phase 13C-3 — read-only) ─────────────────────────

  function _buildAdoptionPlan(item) {
    const inf    = item.inferred || {};
    const tokens = Array.isArray(inf.eventTokens)         ? inf.eventTokens         : [];
    const photos = Array.isArray(inf.photographerFolders) ? inf.photographerFolders : [];

    const canAdopt = item.readiness !== 'not-auto-adoptable' && item.readiness !== 'blocked';
    // Use service-provided blockers/warnings directly; fall back for legacy items
    const blockers = Array.isArray(item.blockers) ? [...item.blockers] : [];
    const warnings = Array.isArray(item.warnings) ? [...item.warnings] : [];
    const missing  = [];

    if (!canAdopt && !blockers.length) {
      blockers.push('Folder is not adoptable — see readiness classification');
    }

    if (canAdopt) {
      if (!inf.sequence) {
        missing.push({ field: 'Sequence number', note: 'Not detected — must be assigned manually' });
      }
      if (tokens.length === 0) {
        missing.push({ field: 'Event name / type', note: 'Not found in folder name' });
      }
      if (!inf.hijriDate) {
        missing.push({ field: 'Hijri date', note: 'Not detected — must be confirmed manually' });
      }
    }

    const wouldPreserve = ['Existing folder name (no rename)'];
    wouldPreserve.push('All media files remain in place');
    if (photos.length) {
      wouldPreserve.push(`Photographer folder${photos.length !== 1 ? 's' : ''}: ${photos.join(', ')}`);
    }
    if (inf.hasSelectedFolder) {
      wouldPreserve.push('_Selected (external output folder — not a photographer folder)');
    }

    return {
      candidateId: item.id,
      readiness:   item.readiness,
      canAdopt,
      blockers,
      warnings,
      missing,
      proposedEvent: {
        collectionName:      item.collectionName,
        eventFolderName:     item.folderName,
        hijriDate:           inf.hijriDate || null,
        sequence:            inf.sequence  || null,
        eventTypes:          tokens,
        photographerFolders: photos,
        hasSelectedFolder:   !!inf.hasSelectedFolder,
      },
      wouldCreate:   ['event.json'],
      wouldPreserve,
      wouldNotDo: [
        'No folder renamed',
        'No media files moved or copied',
        'No photographer folder renamed',
        'No files deleted',
        '_Selected not modified',
      ],
    };
  }

  function _renderAdoptionPlanHtml(plan) {
    const ev = plan.proposedEvent;

    const blockersHtml = plan.blockers.length
      ? `<div class="adopt-plan-blocker">
          <div class="adopt-plan-blocker-title">Cannot auto-adopt</div>
          <ul class="adopt-plan-list">${plan.blockers.map(b => `<li>${_esc(b)}</li>`).join('')}</ul>
        </div>`
      : '';

    const warningsHtml = plan.warnings.length
      ? `<div class="adopt-plan-section">
          <div class="adopt-plan-section-label">Warnings</div>
          <ul class="adopt-plan-warn-list">${plan.warnings.map(w => `<li>${_esc(w)}</li>`).join('')}</ul>
        </div>`
      : '';

    const eventSummaryHtml = plan.canAdopt
      ? `<div class="adopt-plan-section">
          <div class="adopt-plan-section-label">Proposed event.json summary</div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">Collection</div>
            <div class="adopt-plan-val">${_esc(ev.collectionName)}</div>
          </div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">Event folder</div>
            <div class="adopt-plan-val">${_esc(ev.eventFolderName)}</div>
          </div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">Hijri date</div>
            <div class="adopt-plan-val${ev.hijriDate ? '' : ' adopt-plan-val--missing'}">${ev.hijriDate ? _esc(ev.hijriDate) : 'Not detected'}</div>
          </div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">Sequence</div>
            <div class="adopt-plan-val${ev.sequence ? '' : ' adopt-plan-val--missing'}">${ev.sequence ? _esc(ev.sequence) : 'Not detected'}</div>
          </div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">Event types</div>
            <div class="adopt-plan-val${ev.eventTypes.length ? '' : ' adopt-plan-val--missing'}">${ev.eventTypes.length ? _esc(ev.eventTypes.join(', ')) : 'Not detected'}</div>
          </div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">Photographers</div>
            <div class="adopt-plan-val${ev.photographerFolders.length ? '' : ' adopt-plan-val--missing'}">${ev.photographerFolders.length ? _esc(ev.photographerFolders.join(', ')) : 'None detected'}</div>
          </div>
          <div class="adopt-plan-row">
            <div class="adopt-plan-key">_Selected</div>
            <div class="adopt-plan-val">${ev.hasSelectedFolder ? 'Present (external output — preserved)' : 'Not present'}</div>
          </div>
        </div>`
      : '';

    const missingHtml = plan.missing.length
      ? `<div class="adopt-plan-section">
          <div class="adopt-plan-section-label">Fields needing review</div>
          ${plan.missing.map(m => `<div class="adopt-plan-row">
            <div class="adopt-plan-key">${_esc(m.field)}</div>
            <div class="adopt-plan-val adopt-plan-val--missing">${_esc(m.note)}</div>
          </div>`).join('')}
        </div>`
      : '';

    const wouldCreateHtml = `<div class="adopt-plan-section">
      <div class="adopt-plan-section-label">Would create</div>
      <ul class="adopt-plan-list">${plan.wouldCreate.map(c => `<li>${_esc(c)}</li>`).join('')}</ul>
    </div>`;

    const wouldPreserveHtml = `<div class="adopt-plan-section">
      <div class="adopt-plan-section-label">Would preserve</div>
      <ul class="adopt-plan-list">${plan.wouldPreserve.map(p => `<li>${_esc(p)}</li>`).join('')}</ul>
    </div>`;

    const wouldNotDoHtml = `<div class="adopt-plan-section">
      <div class="adopt-plan-section-label">Would not do</div>
      <ul class="adopt-plan-list adopt-plan-list--muted">${plan.wouldNotDo.map(d => `<li>${_esc(d)}</li>`).join('')}</ul>
    </div>`;

    return `
      <div class="adopt-plan-divider"></div>
      <div class="adopt-plan-header">
        <span class="adopt-plan-title">Adoption Plan Preview</span>
        <span class="adopt-plan-readonly">read-only · no files will be changed</span>
      </div>
      ${blockersHtml}
      ${warningsHtml}
      ${eventSummaryHtml}
      ${missingHtml}
      ${wouldCreateHtml}
      ${wouldPreserveHtml}
      ${wouldNotDoHtml}
    `;
  }

  // ── Adoption Dry-run Validation (Phase 13C-5 — read-only) ─────────────────

  function _renderDryRunHtml(result) {
    if (!result || !result.ok) {
      return '<div class="adopt-dryrun-error">Dry-run failed — could not contact main process.</div>';
    }

    const VERDICT_LABELS = {
      'adoption-possible': 'Adoption possible',
      'needs-review':      'Needs review',
      'blocked':           'Blocked',
    };
    const VERDICT_CLASS = {
      'adoption-possible': 'adopt-badge--ready-to-adopt-later',
      'needs-review':      'adopt-badge--needs-manual-review',
      'blocked':           'adopt-badge--blocked',
    };
    const STATUS_ICON = { pass: '✓', warning: '⚠', fail: '✗', skip: '—' };
    const STATUS_CLASS = {
      pass:    'adopt-dryrun-pass',
      warning: 'adopt-dryrun-warn',
      fail:    'adopt-dryrun-fail',
      skip:    'adopt-dryrun-skip',
    };

    const verdictLabel = VERDICT_LABELS[result.readiness] || _esc(result.readiness);
    const verdictClass = VERDICT_CLASS[result.readiness]  || '';

    const checksHtml = (result.checks || []).map(c => `
      <div class="adopt-dryrun-check ${_esc(STATUS_CLASS[c.status] || '')}">
        <span class="adopt-dryrun-check-icon">${_esc(STATUS_ICON[c.status] || '?')}</span>
        <span class="adopt-dryrun-check-name">${_esc(c.name)}</span>
        <span class="adopt-dryrun-check-msg">${_esc(c.message)}</span>
      </div>`).join('');

    const manualHtml = (result.manualReviewFields || []).length
      ? `<div class="adopt-dryrun-subsection">
          <div class="adopt-dryrun-subsection-label">Manual review required</div>
          ${result.manualReviewFields.map(f => `
            <div class="adopt-plan-row">
              <div class="adopt-plan-key">${_esc(f.field)}</div>
              <div class="adopt-plan-val adopt-plan-val--missing">${_esc(f.note)}</div>
            </div>`).join('')}
        </div>`
      : '';

    const o = result.proposedEventJsonOutline || {};
    const outlineRows = [
      ['Collection',       o.collectionName     || '—'],
      ['Event folder',     o.eventFolderName    || '—'],
      ['Hijri date',       o.hijriDate          || '—'],
      ['Sequence',         o.sequence           || '—'],
      ['Event tokens',     o.componentsPreview  || '—'],
      ['Content folders',  (o.photographerFolders || []).length ? o.photographerFolders.join(', ') : 'None detected'],
      ['_Selected',        o.hasSelectedFolder ? 'Present (output — preserved)' : 'Not present'],
      ['External folders', (o.externalFolders  || []).length ? o.externalFolders.join(', ') : 'None'],
    ];
    const outlineHtml = `<div class="adopt-dryrun-subsection">
      <div class="adopt-dryrun-subsection-label">Proposed event.json outline (preview only)</div>
      ${outlineRows.map(([k, v]) => `
        <div class="adopt-plan-row">
          <div class="adopt-plan-key">${_esc(k)}</div>
          <div class="adopt-plan-val">${_esc(v)}</div>
        </div>`).join('')}
      <div class="adopt-dryrun-outline-note">Read-only preview — no event.json will be written.</div>
    </div>`;

    const guaranteesHtml = `<div class="adopt-dryrun-subsection">
      <div class="adopt-dryrun-subsection-label">No-change guarantees</div>
      <ul class="adopt-plan-list adopt-plan-list--muted">
        ${(result.noChangeGuarantees || []).map(g => `<li>${_esc(g)}</li>`).join('')}
      </ul>
    </div>`;

    const ts = result.generatedAt ? new Date(result.generatedAt).toLocaleTimeString() : '';
    return `
      <div class="adopt-dryrun-verdict-row">
        <span class="adopt-badge ${_esc(verdictClass)}">${_esc(verdictLabel)}</span>
        <span class="adopt-dryrun-ts">${_esc(ts)}</span>
      </div>
      <div class="adopt-dryrun-checks">${checksHtml}</div>
      ${manualHtml}
      ${outlineHtml}
      ${guaranteesHtml}
    `;
  }

  function _showAdoptDetail(itemId) {
    const item  = _adoptItems.find(i => i.id === itemId);
    const panel = document.getElementById('adoptDetailPanel');
    if (!item || !panel) return;

    const badge  = READINESS_LABELS[item.readiness] || item.readiness;
    const inf    = item.inferred || {};
    const tokens = Array.isArray(inf.eventTokens)         ? inf.eventTokens         : [];
    const photos = Array.isArray(inf.photographerFolders) ? inf.photographerFolders : [];

    const ROOT_LABELS = {
      activeArchiveRoot: 'Active Archive Root',
      mainArchiveRoot:   'Main Archive Root',
      transferRoot:      'Transfer Root',
    };

    let wouldBecomeName = '';
    if (inf.hijriDate && inf.sequence && tokens.length) {
      wouldBecomeName = `${inf.hijriDate} ${inf.sequence} ${tokens.join(' ')}`;
    } else if (inf.hijriDate && tokens.length) {
      wouldBecomeName = `${inf.hijriDate} [sequence needed] ${tokens.join(' ')}`;
    }

    const reasonsHtml = (item.reasons || [])
      .map(r => `<li>${_esc(r)}</li>`).join('');
    const photosHtml = photos.length
      ? `<ul class="adopt-detail-list">${photos.map(p => `<li>${_esc(p)}</li>`).join('')}</ul>`
      : `<span class="adopt-detail-muted">None detected</span>`;

    panel.innerHTML = `
      <div class="adopt-detail-topbar">
        <div class="adopt-detail-heading">
          <span class="adopt-badge adopt-badge--${_esc(item.readiness)}">${_esc(badge)}</span>
          <span class="adopt-detail-name">${_esc(item.folderName)}</span>
        </div>
        <button type="button" class="adopt-detail-back" id="adoptDetailBackBtn">&#8592; Back to list</button>
      </div>
      <div class="adopt-detail-body">
        <div class="adopt-detail-section">
          <div class="adopt-detail-section-title">Location</div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Root</div>
            <div class="adopt-detail-val">${_esc(ROOT_LABELS[item.rootType] || item.rootType)}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Collection</div>
            <div class="adopt-detail-val">${_esc(item.collectionName)}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Collection path</div>
            <div class="adopt-detail-val adopt-detail-path">${_esc(item.collectionPath)}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Folder path</div>
            <div class="adopt-detail-val adopt-detail-path">${_esc(item.folderPath)}</div>
          </div>
        </div>
        <div class="adopt-detail-section">
          <div class="adopt-detail-section-title">Inferred Fields</div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Hijri date</div>
            <div class="adopt-detail-val">${inf.hijriDate ? _esc(inf.hijriDate) : '<span class="adopt-detail-muted">Not detected</span>'}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Sequence</div>
            <div class="adopt-detail-val">${inf.sequence ? _esc(inf.sequence) : '<span class="adopt-detail-muted">Not detected</span>'}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Event tokens</div>
            <div class="adopt-detail-val">${tokens.length ? _esc(tokens.join(', ')) : '<span class="adopt-detail-muted">None</span>'}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Content folders</div>
            <div class="adopt-detail-val">${photosHtml}</div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">_Selected present</div>
            <div class="adopt-detail-val">${inf.hasSelectedFolder ? 'Yes' : 'No'}</div>
          </div>
        </div>
        <div class="adopt-detail-section">
          <div class="adopt-detail-section-title">Analysis</div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Category</div>
            <div class="adopt-detail-val">${_esc(item.category || '—')}</div>
          </div>
          ${(item.blockers || []).length ? `<div class="adopt-detail-row">
            <div class="adopt-detail-key">Blockers</div>
            <div class="adopt-detail-val"><ul class="adopt-detail-list adopt-detail-blockers">${(item.blockers || []).map(b => `<li>${_esc(b)}</li>`).join('')}</ul></div>
          </div>` : ''}
          ${(item.warnings || []).length ? `<div class="adopt-detail-row">
            <div class="adopt-detail-key">Warnings</div>
            <div class="adopt-detail-val"><ul class="adopt-detail-list adopt-detail-warnings">${(item.warnings || []).map(w => `<li>${_esc(w)}</li>`).join('')}</ul></div>
          </div>` : ''}
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Reasons</div>
            <div class="adopt-detail-val"><ul class="adopt-detail-list">${reasonsHtml || '<li>—</li>'}</ul></div>
          </div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Recommended</div>
            <div class="adopt-detail-val">${_esc(item.recommendedAction || '—')}</div>
          </div>
        </div>
        ${wouldBecomeName ? `<div class="adopt-detail-section">
          <div class="adopt-detail-section-title">Would become</div>
          <div class="adopt-detail-row">
            <div class="adopt-detail-key">Folder name</div>
            <div class="adopt-detail-val adopt-detail-path">${_esc(wouldBecomeName)}</div>
          </div>
        </div>` : ''}
        ${_renderAdoptionPlanHtml(_buildAdoptionPlan(item))}
        <div class="adopt-dryrun-section">
          <div class="adopt-plan-divider"></div>
          <div class="adopt-dryrun-header">
            <span class="adopt-dryrun-title">Dry-run Validation</span>
            <span class="adopt-plan-readonly">read-only · no files will be changed</span>
          </div>
          <div id="adoptDryRunResult"></div>
          <button type="button" class="adopt-dryrun-btn" id="adoptDryRunBtn">Run Dry-run Validation</button>
        </div>
        <div id="adoptActionSection" class="adopt-action-section" hidden>
          <div class="adopt-plan-divider"></div>
          <div class="adopt-action-area">
            <div class="adopt-action-desc">AutoIngest will create event.json only. No media files or folders will be moved, renamed, or deleted. After adoption, open the event in Event Creator to add components and complete setup.</div>
            <div id="adoptActionFeedback"></div>
            <div id="adoptInitialRow">
              <button type="button" class="adopt-action-btn" id="adoptActionBtn">Adopt Folder</button>
            </div>
            <div id="adoptConfirmRow" hidden>
              <div class="adopt-action-confirm-text">Confirm: event.json will be created in this folder. No files, folders, or media will be moved, renamed, or deleted.</div>
              <div class="adopt-action-confirm-btns">
                <button type="button" class="adopt-action-confirm-btn" id="adoptConfirmBtn">Confirm Adoption</button>
                <button type="button" class="adopt-action-cancel-btn" id="adoptCancelBtn">Cancel</button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="adopt-detail-readonly-note">Read-only preview — no files will be changed.</div>
    `;
    panel.hidden = false;
    const adoptActionSection = panel.querySelector('#adoptActionSection');
    panel.querySelector('#adoptDetailBackBtn')?.addEventListener('click', _hideAdoptDetail);

    const dryRunBtn = panel.querySelector('#adoptDryRunBtn');
    if (dryRunBtn) {
      dryRunBtn.addEventListener('click', async () => {
        dryRunBtn.disabled    = true;
        dryRunBtn.textContent = 'Validating…';
        const resultEl = panel.querySelector('#adoptDryRunResult');
        if (resultEl) resultEl.innerHTML = '<div class="adopt-dryrun-running">Running dry-run validation…</div>';

        const res = await window.api.dryRunAdoptionCandidate({
          folderPath:     item.folderPath,
          collectionPath: item.collectionPath,
          rootType:       item.rootType,
          candidateId:    item.id,
        }).catch(() => null);

        if (resultEl) resultEl.innerHTML = _renderDryRunHtml(res);
        dryRunBtn.disabled    = false;
        dryRunBtn.textContent = 'Re-run Validation';

        if (adoptActionSection) {
          const eligible = res && res.ok && res.okForFutureAdoption
            && (!res.blockers || res.blockers.length === 0)
            && item.readiness === 'ready-to-adopt-later';
          adoptActionSection.hidden = !eligible;
          if (eligible) {
            const o = res.proposedEventJsonOutline || {};
            adoptActionSection.dataset.hijriDate = o.hijriDate       || '';
            adoptActionSection.dataset.sequence  = String(o.sequence || '');
          }
        }
      });
    }

    const adoptActionBtn  = panel.querySelector('#adoptActionBtn');
    const adoptConfirmBtn = panel.querySelector('#adoptConfirmBtn');
    const adoptCancelBtn  = panel.querySelector('#adoptCancelBtn');

    if (adoptActionBtn) {
      adoptActionBtn.addEventListener('click', () => {
        panel.querySelector('#adoptInitialRow').hidden = true;
        panel.querySelector('#adoptConfirmRow').hidden = false;
      });
    }

    if (adoptCancelBtn) {
      adoptCancelBtn.addEventListener('click', () => {
        panel.querySelector('#adoptConfirmRow').hidden = true;
        panel.querySelector('#adoptInitialRow').hidden = false;
      });
    }

    if (adoptConfirmBtn) {
      adoptConfirmBtn.addEventListener('click', async () => {
        if (!adoptActionSection || adoptActionSection.hidden) return;

        const hijriDate  = adoptActionSection.dataset.hijriDate || '';
        const seqInt     = parseInt(adoptActionSection.dataset.sequence || '', 10);
        const feedbackEl = panel.querySelector('#adoptActionFeedback');

        if (!hijriDate || !Number.isInteger(seqInt) || seqInt < 1) {
          if (feedbackEl) feedbackEl.innerHTML = '<div class="adopt-action-error">Cannot adopt: parsed date or sequence missing from dry-run result.</div>';
          panel.querySelector('#adoptConfirmRow').hidden = true;
          panel.querySelector('#adoptInitialRow').hidden = false;
          return;
        }

        panel.querySelector('#adoptConfirmRow').hidden = true;
        if (feedbackEl) feedbackEl.innerHTML = '<div class="adopt-action-running">Adopting…</div>';

        const result = await window.api.adoptManualFolder({
          candidateId:    item.id,
          folderPath:     item.folderPath,
          collectionPath: item.collectionPath,
          rootType:       item.rootType,
          operatorConfirmation: {
            hijriDate,
            sequence:                     seqInt,
            photographerFoldersConfirmed: true,
            selectedFolderConfirmed:      true,
            noMediaChangeConfirmed:       true,
            manualReviewNotes:            [],
          },
        }).catch(err => ({ ok: false, reason: err.message }));

        if (result.ok) {
          const warnHtml = (result.warnings || []).length
            ? `<div class="adopt-action-warnings">${result.warnings.map(w => `<div>⚠ ${_esc(w)}</div>`).join('')}</div>`
            : '';
          if (feedbackEl) feedbackEl.innerHTML = `<div class="adopt-action-success">Folder adopted. event.json created. Open the event in Event Creator to add components and complete setup.</div>${warnHtml}`;
          setTimeout(() => {
            _hideAdoptDetail();
            if (!_adoptRunning) document.getElementById('diagAdoptBtn')?.click();
            _refreshNasEventsCard(false).catch(() => {});
          }, 2000);
        } else {
          if (feedbackEl) feedbackEl.innerHTML = `<div class="adopt-action-error">Adoption failed: ${_esc(result.reason || 'unknown error')}</div>`;
          panel.querySelector('#adoptInitialRow').hidden = false;
        }
      });
    }
  }

  document.getElementById('adoptionList')?.addEventListener('click', e => {
    const btn = e.target.closest('.adopt-detail-btn');
    if (!btn) return;
    _showAdoptDetail(btn.dataset.itemId);
  });

  document.getElementById('diagAdoptBtn')?.addEventListener('click', async () => {
    if (_adoptRunning) return;
    _adoptRunning = true;

    const btn      = document.getElementById('diagAdoptBtn');
    const section  = document.getElementById('adoptionSection');
    const statusEl = document.getElementById('adoptStatusText');
    const listEl   = document.getElementById('adoptionList');

    if (btn)      { btn.disabled = true; btn.textContent = 'Scanning…'; }
    if (section)  { section.hidden = false; }
    if (statusEl) { statusEl.textContent = 'Scanning for adoption candidates…'; }
    if (listEl)   { listEl.innerHTML = '<div class="sq-empty">Scanning…</div>'; }

    const res = await window.api.runAdoptionPreview('allConfiguredRoots').catch(() => null);
    if (!res || !res.ok) {
      _adoptRunning = false;
      if (btn)      { btn.disabled = false; btn.textContent = 'Preview Adoptions'; }
      if (statusEl) {
        statusEl.textContent = (res && res.reason === 'busy')
          ? 'A preview scan is already running.'
          : 'Failed to start adoption preview.';
      }
      return;
    }
    _startAdoptPoll();
  });

  // ── Temp file cleanup (Phase 13B-2) ──────────────────────────────────────────
  // Separate event delegation on diagList for cleanup buttons.

  document.getElementById('diagList')?.addEventListener('click', async e => {
    const btn = e.target.closest('.diag-cleanup-btn');
    if (!btn || btn.disabled) return;

    const tempPath = btn.dataset.tempPath;
    if (!tempPath) return;

    const confirmed = window.confirm(
      `Clean up this stale AutoIngest temp file?\n\n${tempPath}\n\nNo media or event data will be changed.`
    );
    if (!confirmed) return;

    btn.disabled    = true;
    btn.textContent = 'Cleaning…';

    const result = await window.api.cleanupTempFile(tempPath).catch(() => ({ ok: false, reason: 'error' }));

    if (result && result.ok) {
      btn.textContent = 'Temp file cleaned.';
      const runRes = await window.api.runDiagnostics('allConfiguredRoots').catch(() => null);
      if (runRes && runRes.ok) {
        _diagRunning = true;
        const runBtnEl = document.getElementById('diagRunBtn');
        const statusEl = document.getElementById('diagStatusText');
        const listEl   = document.getElementById('diagList');
        const barEl    = document.getElementById('diagSummaryBar');
        if (runBtnEl) { runBtnEl.disabled = true; runBtnEl.textContent = 'Running…'; }
        if (statusEl) { statusEl.className = 'diag-status-running'; statusEl.textContent = 'Refreshing after cleanup…'; }
        if (barEl)    { barEl.hidden = true; }
        if (listEl)   { listEl.innerHTML = '<div class="sq-empty">Scanning…</div>'; }
        _startPoll();
      }
    } else {
      btn.disabled    = false;
      btn.textContent = 'Clean up temp file';
      const reason = !result                                          ? 'Cleanup failed. Try running diagnostics again.'
                   : result.reason === 'not-temp-file'               ? 'File is not a known AutoIngest temp file.'
                   : result.reason === 'is-directory'                ? 'Path is a directory — cannot clean up.'
                   : result.reason === 'outside-configured-root'     ? 'Path is outside configured roots.'
                   : result.reason === 'invalid-path'                ? 'Invalid path — cannot clean up.'
                   : 'Cleanup failed. Try running diagnostics again.';
      window.alert(reason);
    }
  });

  // ── Stale lock release (Phase 13B-1) ─────────────────────────────────────────
  // Event delegation on diagList handles dynamically-rendered release buttons.

  document.getElementById('diagList')?.addEventListener('click', async e => {
    const btn = e.target.closest('.diag-release-btn');
    if (!btn || btn.disabled) return;

    const lockPath = btn.dataset.lockPath;
    if (!lockPath) return;

    const confirmed = window.confirm(
      `Release stale lock?\n\n${lockPath}\n\nThis removes the expired lock file. Only stale (expired) locks can be released — active locks are protected.`
    );
    if (!confirmed) return;

    btn.disabled    = true;
    btn.textContent = 'Releasing…';

    const result = await window.api.releaseStaleLock(lockPath).catch(() => ({ ok: false, reason: 'error' }));

    if (result && result.ok) {
      // Refresh diagnostics after release
      const runRes = await window.api.runDiagnostics('allConfiguredRoots').catch(() => null);
      if (runRes && runRes.ok) {
        _diagRunning = true;
        const runBtnEl = document.getElementById('diagRunBtn');
        const statusEl = document.getElementById('diagStatusText');
        const listEl   = document.getElementById('diagList');
        const barEl    = document.getElementById('diagSummaryBar');
        if (runBtnEl) { runBtnEl.disabled = true; runBtnEl.textContent = 'Running…'; }
        if (statusEl) { statusEl.className = 'diag-status-running'; statusEl.textContent = 'Refreshing after lock release…'; }
        if (barEl)    { barEl.hidden = true; }
        if (listEl)   { listEl.innerHTML = '<div class="sq-empty">Scanning…</div>'; }
        _startPoll();
      } else {
        btn.textContent = 'Released';
      }
    } else {
      btn.disabled    = false;
      btn.textContent = 'Release stale lock';
      const reason = !result                              ? 'Release failed. Try running diagnostics again.'
                   : result.reason === 'lock-active'     ? 'Lock is currently active — cannot release.'
                   : result.reason === 'invalid-path'    ? 'Invalid lock path — cannot release.'
                   : result.reason === 'no-configured-roots' ? 'No archive root is configured.'
                   : 'Release failed. Try running diagnostics again.';
      window.alert(reason);
    }
  });
})();

// ════════════════════════════════════════════════════════════════
// COMMAND LAYER BRIDGE (AI-FEAT MX Console Phase 1A + 1B)
// Explicit extension point for renderer/commandManager.js — the ONLY
// renderer.js surface it is allowed to touch. Everything listed here is an
// already-authoritative function/state accessor reused as-is (see the
// "ACTIVE-FILE RESOLUTION + COMMAND-LAYER PRIMITIVES" and "COMPACT STATE
// DERIVATION" sections near navigatePreview, the group-assignment
// primitives near the group context menu, and _qmzAssignSelectionToSequenceCode
// near the QMZ assign-by-number handler) — this object adds no new business
// logic of its own, Phase 1B included.
//
// This is NOT a public API for arbitrary external code: adapters (the
// future Logitech Actions SDK plugin, keyboard shortcuts, or any other MX
// Creative Console client) must go through AutoIngestCommands.execute()/
// canExecute() in commandManager.js, never call into this bridge directly.
// See docs/commandLayer.md.
// ════════════════════════════════════════════════════════════════
window.__autoIngestRendererBridge = {
  // context
  isQmzOpen:                () => _qmzOpen,
  isPreviewOpen:             () => _previewOpen,
  isAnyBlockingOverlayOpen:  () => _isAnyBlockingOverlayOpen(),
  getActiveFilePath:         () => _resolveActiveFilePath(),
  getVisibleFileCount:       () => getVisibleFiles().length,
  getSelectionSize:          () => (_qmzOpen ? _qmzSelectedFiles.size : selectedFiles.size),
  // navigation
  navigateActiveFile:        (dir) => _navigateActiveFile(dir),
  // selection
  toggleSelectionForActiveFile: () => _toggleSelectionForActiveFile(),
  selectAllVisible:          () => _selectAllVisible(),
  clearSelection:            () => _clearSelection(),
  // preview
  togglePreviewForActiveFile: () => _togglePreviewForActiveFile(),
  // grouping (import screen only — GroupManager has no QMZ concept)
  //
  // assignSelectionToGroup wraps the shared primitive with the same
  // Multi-Event Import claim-tracking flush/capture the Cmd+G digit chord
  // already does around it (see that handler's own comment) — a
  // command-driven assignment is, like the chord, a discrete "assign
  // selection to group N" action a caller may want feedback from, unlike
  // the context menu's click-a-specific-item interaction, which still
  // never reads claim info (unchanged). Returns { groupId, claim } instead
  // of a bare id so a future MX console page can surface the same
  // "N moved from E<ordinal>" information the chord's toast already shows.
  assignSelectionToGroup: (groupId) => {
    ImportSession.takeLastClaim(); // flush stale claim info, mirrors the Cmd+G chord
    const assignedGroupId = _assignSelectionToGroup(groupId);
    const claim = ImportSession.takeLastClaim();
    return { groupId: assignedGroupId, claim };
  },
  unassignSelectionFromGroup: () => _unassignSelectionFromGroup(),
  // Maps an existing group to one of the active event's real components —
  // the exact same primitive the Group Panel's own sub-event dropdown uses
  // (AI-FEAT MX Console Phase 4C, see _setGroupSubEvent's own doc comment).
  // Async: may await the real "clear refinements?" on-screen confirmation.
  setGroupSubEvent: (groupId, subEventId) => _setGroupSubEvent(groupId, subEventId),
  // "Which group does the current console selection target?" — selection
  // must resolve to exactly one group (brief §7, Option A); null for empty/
  // ambiguous/ungrouped selection, never a guess.
  resolveTargetGroupForMapping: () => _resolveTargetGroupForMapping(),

  // ── Phase 1B: compact state, and QMZ's explicit-sequence command ──────────
  getContext:          () => _getCommandContext(),
  isImportRunning:     () => importRunning,
  getGroupsCompact:    () => _getGroupsCompact(),
  getAvailableSubEvents: () => _getAvailableSubEventsCompact(),
  getQmzSequencesCompact: () => _getQmzSequencesCompact(),
  // Assigns to an EXISTING QMZ sequence only — see _qmzAssignSelectionToSequenceCode's
  // own comment for why it never creates/guesses one.
  qmzAssignSelectionToSequence: (sequenceCode) => _qmzAssignSelectionToSequenceCode(sequenceCode),

  // ── Phase 3D: Tag Refinement + Change Event ────────────────────────────────
  // Every accessor here is a thin read or a thin call into the Phase 3D
  // primitives added above (_resolveRefinementTargetScope, _enterRefinementMode/
  // _exitRefinementMode, _applyRefinementOverride, openEventPickerFromWorkspace)
  // — no eligibility rule is duplicated a second time anywhere in this object.
  isTagRefinementActive:      () => TagRefinementManager.isActive(),
  isRefinementTargetAvailable: () => _resolveRefinementTargetScope() != null,
  getTagRefinementSelectedCount: () => _refinementSelectedCount(),
  openTagRefinementForSelection: () => _openTagRefinementForSelection(),
  closeTagRefinement:          () => _closeTagRefinement(),
  applyAllTagsToRefinementSelection: () => _applyAllTagsToRefinementSelection(),
  resetRefinementSelectionToDefault: () => _resetRefinementSelectionToDefault(),
  getTagRefinementCompact:     () => _getTagRefinementCompact(),
  // Phase 3E: dynamic per-tag draft + commit — see _setRefinementDraftTag's
  // own comment for the validation/rejection rules.
  setRefinementTagState:       (tagId, checked) => _setRefinementTagStateFromId(tagId, checked),
  isRefinementApplyBlocked:    () => _isRefinementApplyBlocked(),
  applyEffectiveRefinementToSelection: () => _applyEffectiveRefinementToSelection(),
  // openEventPickerFromWorkspace() already no-ops safely (importRunning/
  // _sessionRunBusy/no-active-event) and now reports that outcome as a
  // boolean — see its own updated comment in importSessionUI.js. Opens the
  // real chooser only; it never picks a target event itself (see
  // docs/commandLayer.md "Change Event — event.openChooser").
  openEventChooser:           () => openEventPickerFromWorkspace(),
  getEventStateCompact:        () => _getEventStateCompact(),
  // Phase 4C (revised) — dispatches a REAL click on the real #importBtn
  // element, never a re-implementation of its handler. Returns whether the
  // click was genuinely dispatched (the button existed, was visible, and
  // was not disabled) — browsers never fire a click event on a disabled
  // element, so this naturally inherits every one of the button's own
  // existing guards (TagRefinementManager.isEventScopeActive(), importRunning,
  // canImport, etc.) without duplicating any of them here.
  openImportConfirmation: () => {
    const btn = document.getElementById('importBtn');
    if (!btn || btn.disabled || !btn.classList.contains('visible')) return false;
    btn.click();
    return true;
  },

  // State-change notifications: commandManager.js overwrites this with its
  // own listener-fanout function at load time (see its "Wire into the
  // bridge" section) — this no-op default means a hook point calling
  // notifyStateChange() before commandManager.js has loaded is always safe.
  // renderer.js never holds a listener list itself; see docs/commandLayer.md
  // "State-change subscription" for the ownership boundary.
  notifyStateChange: () => {},
};

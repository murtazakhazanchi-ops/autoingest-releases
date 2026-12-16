/**
 * fileManager.js — Main-process module.
 *
 * Handles copying files from a memory card to a destination folder.
 *
 * Rules per file:
 *   • Does not exist at destination  → copy
 *   • Exists, same size              → skip  (already imported — exact duplicate)
 *   • Exists, different size         → rename with _1, _2 … then copy
 *
 * resolveDestPath() return contract:
 *   { action: 'skip',   destPath: null,   reason: 'already exists (same size)' }
 *   { action: 'copy',   destPath: string, reason: null }
 *   { action: 'rename', destPath: string, reason: 'renamed to _N (name conflict)' }
 */

'use strict';

const crypto = require('crypto');
const fs     = require('fs');
const fsp    = require('fs').promises;
const path   = require('path');
const { log } = require('../services/logger');

// ── Constants ─────────────────────────────────────────────────────────────────

const { hashForEvidence } = require('../services/sourceCleanupEvidence');
const ENABLE_CHECKSUM = false; // set true to enable SHA-256 post-copy verification
const MAX_RETRIES     = 1;     // retry a failed copy once before marking as failed

// ── Copy controls: pause / resume / abort, scoped to ONE copy run ─────────────
//
// Before the parallel-import work the pause and abort flags were module globals, so two copy runs in
// flight at once shared them: pausing or cancelling one card paused or cancelled every card, and each
// new run's "start fresh" reset cleared another run's abort. Every run now owns a control. The main
// window's Import Workspace keeps using the process default control through setPaused()/abortCopy()
// (its IPC is unchanged); a menu-bar job passes its own control in hooks.control.

/**
 * @returns {{ setPaused(v: boolean): void, waitIfPaused(): Promise<void>, abort(reason?: string): void,
 *            reset(): void, readonly paused: boolean, readonly aborted: boolean, readonly reason: string|null,
 *            maxConcurrency: number|null }}
 */
function createCopyControl() {
  let paused = false;
  let aborted = false;
  let reason = null;   // EQI-3.1: why the run stopped — 'source-unavailable' | 'source-disconnected' | 'lock-lost' | 'user'
  let resolvers = [];
  const release = () => { const r = resolvers; resolvers = []; r.forEach(fn => fn()); };
  return {
    get paused() { return paused; },
    get aborted() { return aborted; },
    get reason() { return reason; },
    /** Upper bound for this run's parallel file copies (null = the adaptive default). */
    maxConcurrency: null,
    setPaused(val) {
      const was = paused;
      paused = !!val;
      if (was && !paused) release();
    },
    waitIfPaused() {
      if (!paused) return Promise.resolve();
      return new Promise(resolve => resolvers.push(resolve));
    },
    abort(why = 'user') {
      if (!aborted) reason = why;   // the first cause wins; later aborts only echo it
      aborted = true;
      paused = false;
      release();                    // release any paused waiters
    },
    reset() { paused = false; aborted = false; reason = null; release(); },
  };
}

/** The main window's copy control (copy:pause / copy:resume / copy:abort IPC). */
const _defaultControl = createCopyControl();
function setPaused(val) { _defaultControl.setPaused(val); }
function abortCopy(reason = 'user') { _defaultControl.abort(reason); }

// ── Destination type ──────────────────────────────────────────────────────────

function getDestinationType(destPath) {
  const lower = destPath.toLowerCase();
  return (lower.includes('ssd') || lower.includes('nvme')) ? 'ssd' : 'hdd';
}

// ── Concurrency helpers ───────────────────────────────────────────────────────

function getInitialConcurrency(avgFileSize, destType) {
  if (avgFileSize > 50 * 1024 * 1024) return destType === 'ssd' ? 3 : 2;
  if (avgFileSize < 5  * 1024 * 1024) return destType === 'ssd' ? 5 : 3;
  return destType === 'ssd' ? 4 : 3;
}

// Sample up to 10 files to estimate average size without stat-ing 500+ on a slow card.
async function estimateAvgSize(filePaths) {
  const n = Math.min(10, filePaths.length);
  let total = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    try { total += (await fsp.stat(filePaths[i])).size; count++; } catch { /* skip */ }
  }
  return count > 0 ? total / count : 0;
}

// ── Resume: pre-scan destination folder once ──────────────────────────────────

/**
 * Returns Map<lowercaseFilename, sizeBytes> of files already in the destination.
 * Used as a fast O(1) lookup to skip files that were fully copied in a prior run.
 */
async function buildDestIndex(destFolder) {
  const map = new Map();
  try {
    const entries = await fsp.readdir(destFolder);
    for (const name of entries) {
      try {
        const stat = await fsp.stat(path.join(destFolder, name));
        if (stat.isFile()) map.set(name.toLowerCase(), stat.size);
      } catch { /* skip unreadable entries */ }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log(`buildDestIndex failed: ${destFolder} — ${err.message}`);
      throw new Error(`Cannot read destination folder: ${err.message}`);
    }
    // ENOENT = folder does not exist yet — empty map is correct
  }
  return map;
}

// ── Verification ──────────────────────────────────────────────────────────────

function getFileHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash   = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      stream.removeAllListeners();
      stream.destroy();
    };
    stream.on('data',  chunk => hash.update(chunk));
    stream.on('end',   ()    => { cleanup(); resolve(hash.digest('hex')); });
    stream.on('error', err   => { cleanup(); reject(err); });
  });
}

/**
 * Verifies a completed copy.
 * Always checks file size (fast, mandatory).
 * Optionally computes SHA-256 for files > 1 MB when ENABLE_CHECKSUM is true.
 */
async function verifyFile(srcPath, destPath, srcSize) {
  const destStat = await fsp.stat(destPath);
  if (destStat.size !== srcSize) throw new Error('Size mismatch after copy');

  if (ENABLE_CHECKSUM && srcSize > 1 * 1024 * 1024) {
    const srcHash  = await getFileHash(srcPath);
    const destHash = await getFileHash(destPath);
    if (srcHash !== destHash) throw new Error('Checksum mismatch after copy');
  }
}

// ── resolveDestPath ───────────────────────────────────────────────────────────

/**
 * Resolve a non-colliding destination path for `filename` inside `destDir`.
 * Async version — uses fsp.stat (one syscall, no TOCTOU race). Patch 1.
 *
 * @param {string} destDir
 * @param {string} filename
 * @param {number} sourceSize  bytes of the source file
 * @param {Set<string>|null} [reserved]  destinations already claimed by in-flight copies (treated as taken)
 * @returns {Promise<{ action: 'copy'|'rename'|'skip', destPath: string|null, reason: string|null }>}
 */
async function resolveDestPath(destDir, filename, sourceSize, reserved = null) {
  const ext       = path.extname(filename);
  const base      = path.basename(filename, ext);
  const candidate = path.join(destDir, filename);
  const isReserved = (p) => !!(reserved && reserved.has(p));

  // a name another in-flight copy of this run has claimed is taken, whatever is on disk yet
  if (!isReserved(candidate)) {
    try {
      const st = await fsp.stat(candidate);
      if (st.isFile() && st.size === sourceSize) {
        return { action: 'skip', destPath: null, reason: 'already exists (same size)' };
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        return { action: 'copy', destPath: candidate, reason: null };
      }
      throw err;
    }
  }

  const MAX_RENAME_ATTEMPTS = 9999;
  for (let n = 1; n <= MAX_RENAME_ATTEMPTS; n++) {
    const numbered = path.join(destDir, `${base}_${n}${ext}`);
    if (isReserved(numbered)) continue;
    try {
      const st = await fsp.stat(numbered);
      if (st.isFile() && st.size === sourceSize) {
        return { action: 'skip', destPath: null, reason: 'already exists (same size, renamed copy)' };
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        return { action: 'rename', destPath: numbered, reason: `renamed to _${n} (name conflict)` };
      }
      throw err;
    }
  }
  throw new Error(`Could not find free rename slot for ${filename} after ${MAX_RENAME_ATTEMPTS} attempts`);
}

// ── Crash-safe destination writes (EQI-2.1) ───────────────────────────────────
//
// A copy is written to a hidden sibling "<name>.aiimport-partial" and renamed to its final name only
// after verification. A crash (or power loss, or card removal) mid-copy therefore never leaves a
// truncated file under the photo's real name — which a later import would see as a name conflict
// and import again as "<name>_1", keeping the broken file in the archive. A stale partial of the
// same name (from such a crash) is removed before copying again.

const PARTIAL_SUFFIX = '.aiimport-partial';
const partialPathOf = (destPath) => destPath + PARTIAL_SUFFIX;

// While a copy is in flight its file exists only as the partial, so the final name looks free on disk.
// Every destination a run is writing is therefore claimed in `reserved` (no await between the check
// and the claim), so two files of the same name in one import get "<name>" and "<name>_1" — never
// the same name twice.
//
// Parallel imports: two copy runs (two cards) may write into the same folder at the same moment. A name
// one run is writing is therefore also claimed PROCESS-WIDE (_inflightDest). Another run that wants the
// same name waits until that copy has landed (or failed) and then decides exactly as a later, serial
// import would: same size → skipped as already there, otherwise the next free "_n" name. Two runs can
// never write the same partial file or commit over each other. Within one run the established rule
// stands (a second file of the same name gets "_1").
const _inflightDest = new Map();   // claim key → { run: Set (the owning run's reserved set), done: Promise }
// macOS (APFS/HFS+/exFAT) names are case-insensitive and Unicode-normalising: "IMG_1.JPG" and "img_1.jpg" are
// ONE file there, so a claim is keyed on the folded name, never the exact string.
const claimKey = (p) => path.resolve(p).normalize('NFC').toLowerCase();

async function claimDestPath(destDir, filename, sourceSize, reserved) {
  for (;;) {
    const resolved = await resolveDestPath(destDir, filename, sourceSize, reserved);
    if (resolved.action === 'skip') return resolved;
    const key = claimKey(resolved.destPath);
    const other = _inflightDest.get(key);
    if (other && other.run !== reserved) { await other.done; continue; }
    if (!reserved.has(resolved.destPath)) {
      reserved.add(resolved.destPath);
      let release;
      const done = new Promise(r => { release = r; });
      _inflightDest.set(key, { run: reserved, done });
      resolved.release = () => {
        const cur = _inflightDest.get(key);
        if (cur && cur.run === reserved) _inflightDest.delete(key);
        release();
      };
      // Another run may have committed this name between the free-name check and the claim: decide again
      // (same size → skip, otherwise the next free name) instead of failing the file at commit time.
      if (await fsp.access(resolved.destPath).then(() => true, () => false)) {
        reserved.delete(resolved.destPath);
        resolved.release();
        continue;
      }
      return resolved;
    }
  }
}

/** Test/diagnostic view: how many destination names are being written right now (all runs). */
function inflightDestinationCount() { return _inflightDest.size; }

/** Final step of a verified copy: the partial becomes the photo — never over an existing file. */
async function commitPartial(destPath) {
  try {
    await fsp.access(destPath);
    const e = new Error(`Destination appeared during the copy: ${path.basename(destPath)}`);
    e.code = 'EEXIST';
    throw e;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await fsp.rename(partialPathOf(destPath), destPath);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Copy an array of source file paths to `destination`, reporting progress.
 *
 * Progress events:
 *   { total, index, completedCount, filename, status, skipReason?, error?, eta, speedBps }
 *   status: 'copying' | 'done' | 'skipped' | 'renamed' | 'error'
 *
 * Returns:
 *   { copied, skipped, errors, skippedReasons, failedFiles, duration }
 *
 * GUARANTEE: `copied` is ONLY incremented after fsp.copyFile resolves AND
 *            verifyFile passes. Summary returned ONLY after the queue drains.
 */
async function copyFiles(filePaths, destination, onProgress) {
  await fsp.mkdir(destination, { recursive: true });

  const ctl = _defaultControl;
  ctl.reset(); // always start fresh

  const total = filePaths.length;
  const reserved = new Set();   // destinations claimed by this run's in-flight copies
  if (total === 0) {
    return { copied: 0, skipped: 0, errors: 0, skippedReasons: [], failedFiles: [], duration: 0 };
  }

  // ── Pre-flight ────────────────────────────────────────────────────────────────
  const startTime   = Date.now();
  const avgFileSize = await estimateAvgSize(filePaths);
  const destIndex   = await buildDestIndex(destination); // for resume fast-path
  const destType    = getDestinationType(destination);
  const estimatedTotalBytes = avgFileSize * total;

  // Mutable — may be raised exactly once by adjustConcurrency()
  let MAX_CONCURRENT_COPIES = getInitialConcurrency(avgFileSize, destType);

  // ── Runtime speed sampling ────────────────────────────────────────────────────
  let sampleBytes  = 0;
  let sampleTime   = 0; // seconds
  let sampledFiles = 0;
  let hasAdjusted  = false;

  function adjustConcurrency() {
    if (hasAdjusted || sampledFiles < 5) return;
    const speed = sampleBytes / sampleTime; // bytes/sec
    if      (speed > 150 * 1024 * 1024) MAX_CONCURRENT_COPIES = 4; // V60/V90
    else if (speed > 80  * 1024 * 1024) MAX_CONCURRENT_COPIES = 3; // V30
    else                                MAX_CONCURRENT_COPIES = 2; // slow card
    hasAdjusted = true;
  }

  // ── Smoothed ETA (exponential moving average, throttled to 100ms) ─────────────
  let completedBytes = 0;
  let smoothedSpeed  = 0;
  let lastEtaUpdate  = 0;
  let lastEta        = null;

  function getSpeedAndEta() {
    if (completedBytes === 0) return { eta: null, speedBps: 0 };

    const now = Date.now();
    // Return cached value within the 100ms throttle window
    if (now - lastEtaUpdate < 100 && lastEta !== null) {
      return { eta: lastEta, speedBps: smoothedSpeed };
    }

    const elapsed      = (now - startTime) / 1000;
    const instantSpeed = completedBytes / elapsed;
    // Exponential smoothing: weight recent history more than early samples
    smoothedSpeed = smoothedSpeed
      ? 0.7 * smoothedSpeed + 0.3 * instantSpeed
      : instantSpeed;

    const remaining = Math.max(0, estimatedTotalBytes - completedBytes);
    lastEta         = remaining / smoothedSpeed;
    lastEtaUpdate   = now;
    return { eta: lastEta, speedBps: smoothedSpeed };
  }

  // ── Result tracking ───────────────────────────────────────────────────────────
  let queueIndex     = 0;
  let completedCount = 0;
  let copied         = 0;
  let skipped        = 0;
  let errors         = 0;
  const skippedReasons = [];
  const failedFiles    = []; // files that failed after all retries
  const copiedFiles    = []; // { src, dest } for every successfully copied file

  // ── Per-file processor (pause + stat + resume-check + copy + verify + retry) ──
  async function processFile(srcPath, origIndex) {
    if (ctl.aborted) return; // Patch 32: abort check
    await ctl.waitIfPaused();
    if (ctl.aborted) return; // Patch 32: abort check after pause

    const filename = path.basename(srcPath);
    onProgress({ total, index: origIndex + 1, completedCount, filename, status: 'copying', eta: null, speedBps: 0, fileSize: 0 });

    // ── Stat source ──────────────────────────────────────────────────────────────
    let srcStat;
    try {
      srcStat = await fsp.stat(srcPath);
    } catch {
      // Parent directory also gone → source disconnected mid-copy.
      // Abort so commitImportTransaction rolls back instead of committing partial data.
      try { await fsp.access(path.dirname(srcPath)); } catch { ctl.abort('source-unavailable'); return; }
      errors++;
      completedCount++;
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'error', error: 'Source file not found or inaccessible', eta, speedBps, fileSize: 0 });
      return;
    }

    const fileSize = srcStat.size;

    // ── Resume fast-path: file already fully copied in a prior run ────────────────
    if (destIndex.get(filename.toLowerCase()) === fileSize) {
      skipped++;
      completedCount++;
      completedBytes += fileSize;
      skippedReasons.push(`Skipped: ${filename} — already exists (same size)`);
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'skipped', skipReason: 'already exists (same size)', eta, speedBps, fileSize });
      return;
    }

    // ── Resolve destination path (handles rename for size-conflict) — Patch 2 ─────
    let resolved;
    try {
      resolved = await claimDestPath(destination, filename, fileSize, reserved);
    } catch (err) {
      errors++;
      completedCount++;
      failedFiles.push({ filename, reason: err.message });
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'error', error: err.message, eta, speedBps, fileSize: 0 });
      return;
    }

    if (resolved.action === 'skip') {
      skipped++;
      completedCount++;
      completedBytes += fileSize;
      skippedReasons.push(`Skipped: ${filename} — ${resolved.reason}`);
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'skipped', skipReason: resolved.reason, eta, speedBps, fileSize });
      return;
    }

    try {
      // ── Copy + verify with retry ──────────────────────────────────────────────────
      let lastError;
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        if (ctl.aborted) return; // Patch 32: abort check before each attempt
        try {
          // Measure raw copy time (excludes pause, stat overhead)
          const copyStart = Date.now();
          await fsp.unlink(partialPathOf(resolved.destPath)).catch(() => {});
          await fsp.copyFile(srcPath, partialPathOf(resolved.destPath));
          const copyDuration = (Date.now() - copyStart) / 1000;

          // Feed speed sampler (ignore sub-ms copies — tiny files give noisy data)
          if (copyDuration > 0.001) {
            sampleBytes += fileSize;
            sampleTime  += copyDuration;
            sampledFiles++;
            adjustConcurrency(); // no-op after first adjustment
          }

          // Mandatory size verification (+ optional checksum)
          await verifyFile(srcPath, partialPathOf(resolved.destPath), fileSize);
          await commitPartial(resolved.destPath);

          // ── Success ──────────────────────────────────────────────────────────────
          copied++;
          completedCount++;
          completedBytes += fileSize;
          const { eta, speedBps } = getSpeedAndEta();

          copiedFiles.push({ src: srcPath, dest: resolved.destPath, size: fileSize, copyVerified: true });

          if (resolved.action === 'rename') {
            skippedReasons.push(`Renamed: ${filename} — ${resolved.reason}`);
            onProgress({ total, index: origIndex + 1, completedCount, filename,
                         status: 'renamed', skipReason: resolved.reason, eta, speedBps, fileSize });
          } else {
            onProgress({ total, index: origIndex + 1, completedCount, filename,
                         status: 'done', eta, speedBps, fileSize });
          }
          return; // ← exit retry loop on success

        } catch (err) {
          lastError = err;
          // Remove the partial copy before retrying (the final name is only ever a verified file)
          try { await fsp.unlink(partialPathOf(resolved.destPath)); } catch { /* already gone */ }
          // On last attempt, fall through to failure handling below
        }
      }

      // ── All retries exhausted — Patch 4: null-safe lastError ─────────────────────
      errors++;
      completedCount++;
      const lastErrMsg = (lastError && lastError.message) || 'Unknown copy failure';
      failedFiles.push({ filename, reason: lastErrMsg });
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'error', error: lastErrMsg, eta, speedBps, fileSize });
    } finally {
      if (resolved.release) resolved.release();   // the name is free for other runs again
    }
  }

  // ── Adaptive push queue ───────────────────────────────────────────────────────
  // next() re-reads MAX_CONCURRENT_COPIES on every call, so the one-time
  // concurrency upgrade (via adjustConcurrency) takes effect immediately on
  // the next worker slot that frees up — no restart needed.
  return new Promise((resolve) => {
    let active = 0;

    function next() {
      if (queueIndex >= total && active === 0) {
        // Patch 3: accounting invariant check
        if (copied + skipped + errors !== total) {
          log(`[copyFiles] accounting drift: copied=${copied} skipped=${skipped} errors=${errors} total=${total}`);
        }
        resolve({ copied, skipped, errors, skippedReasons, failedFiles, copiedFiles, duration: Date.now() - startTime, wasAborted: ctl.aborted, abortReason: ctl.aborted ? ctl.reason : null });
        return;
      }

      while (active < MAX_CONCURRENT_COPIES && queueIndex < total) {
        const i = queueIndex++;
        active++;

        processFile(filePaths[i], i)
          .catch(() => { /* errors are reported via onProgress inside processFile */ })
          .finally(() => {
            active--;
            next();
          });
      }
    }

    next(); // kick off initial batch
  });
}

// ── copyFileJobs (G2) ────────────────────────────────────────────────────────

/**
 * Copy an array of file jobs, each with its own destination path.
 *
 * @param {Array<{src: string, dest: string}>} fileJobs
 *   src  — absolute source path (on the memory card)
 *   dest — absolute destination path INCLUDING filename
 *          (e.g. /archive/Collection/Event/SubEvent/Photographer/IMG_001.CR3)
 * @param {Function} onProgress
 *   Same callback shape as copyFiles:
 *   { total, index, completedCount, filename, status, skipReason?, error?, eta, speedBps, fileSize }
 *
 * @returns {Promise<{ copied, skipped, errors, skippedReasons, failedFiles, copiedFiles, duration }>}
 *
 * Differences from copyFiles:
 *   • Each file is routed to its own directory (multi-level archive paths).
 *   • All unique destination directories are pre-created (mkdir -p) before the
 *     queue starts — no per-file mkdir overhead in the hot path.
 *   • The buildDestIndex resume fast-path is omitted (added in G5 once the full
 *     event-import flow is in place and resumability can be tested end-to-end).
 *   • pause / abort state is shared with copyFiles (one operation at a time).
 */
/**
 * @param {Array<{src:string,dest:string}>} fileJobs
 * @param {Function} onProgress  per-file progress (see above)
 * @param {{ onCopyStart?: (c: {src:string,dest:string,size:number}) => void, onCopyEnd?: (c: {src:string,dest:string}) => void }} [hooks]
 *        EQI-2.1 byte instrumentation (optional): the resolved destination and size of every copy
 *        attempt while it runs, so an observer can measure in-flight bytes without rereading data.
 */
async function copyFileJobs(fileJobs, onProgress, hooks = null) {
  if (!Array.isArray(fileJobs) || fileJobs.length === 0) {
    return { copied: 0, skipped: 0, errors: 0, skippedReasons: [], failedFiles: [], copiedFiles: [], skippedFiles: [], duration: 0 };
  }

  // A menu-bar job brings its own control (never reset here: a cancel pressed before the copy began stands).
  // The main window's run uses the default control and starts fresh, as it always has.
  const ctl = (hooks && hooks.control) || _defaultControl;
  if (ctl === _defaultControl) ctl.reset();

  const total   = fileJobs.length;
  const startTime = Date.now();
  const reserved  = new Set();   // destinations claimed by this run's in-flight copies

  // ── Pre-flight ──────────────────────────────────────────────────────────────
  const avgFileSize = await estimateAvgSize(fileJobs.map(j => j.src));
  const destType    = getDestinationType(path.dirname(fileJobs[0].dest));
  const estimatedTotalBytes = avgFileSize * total;

  // Pre-create every unique destination directory before the queue starts.
  // Sequential mkdir is fine here — this is a one-time setup, not the hot path.
  const uniqueDirs = new Set(fileJobs.map(j => path.dirname(j.dest)));
  for (const dir of uniqueDirs) {
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (err) {
      log(`copyFileJobs: mkdir failed for ${dir} — ${err.message}`);
      throw new Error(`Cannot create destination folder: ${dir}\n${err.message}`);
    }
  }

  // Mutable — may be raised exactly once by adjustConcurrency()
  let MAX_CONCURRENT_COPIES = getInitialConcurrency(avgFileSize, destType);

  // ── Runtime speed sampling ──────────────────────────────────────────────────
  let sampleBytes  = 0;
  let sampleTime   = 0;
  let sampledFiles = 0;
  let hasAdjusted  = false;

  function adjustConcurrency() {
    if (hasAdjusted || sampledFiles < 5) return;
    const speed = sampleBytes / sampleTime;
    if      (speed > 150 * 1024 * 1024) MAX_CONCURRENT_COPIES = 4;
    else if (speed > 80  * 1024 * 1024) MAX_CONCURRENT_COPIES = 3;
    else                                MAX_CONCURRENT_COPIES = 2;
    hasAdjusted = true;
  }

  // ── Smoothed ETA ────────────────────────────────────────────────────────────
  let completedBytes = 0;
  let smoothedSpeed  = 0;
  let lastEtaUpdate  = 0;
  let lastEta        = null;

  function getSpeedAndEta() {
    if (completedBytes === 0) return { eta: null, speedBps: 0 };
    const now = Date.now();
    if (now - lastEtaUpdate < 100 && lastEta !== null) return { eta: lastEta, speedBps: smoothedSpeed };
    const elapsed      = (now - startTime) / 1000;
    const instantSpeed = completedBytes / elapsed;
    smoothedSpeed = smoothedSpeed ? 0.7 * smoothedSpeed + 0.3 * instantSpeed : instantSpeed;
    const remaining = Math.max(0, estimatedTotalBytes - completedBytes);
    lastEta       = remaining / smoothedSpeed;
    lastEtaUpdate = now;
    return { eta: lastEta, speedBps: smoothedSpeed };
  }

  // ── Result tracking ─────────────────────────────────────────────────────────
  let queueIndex     = 0;
  let completedCount = 0;
  let copied         = 0;
  let skipped        = 0;
  let errors         = 0;
  const skippedReasons = [];
  const failedFiles    = [];
  const copiedFiles    = [];
  const skippedFiles   = []; // { src, dest } for every same-size-skipped file — metadata verification scope.

  // ── Per-job processor ───────────────────────────────────────────────────────
  async function processJob(job, origIndex) {
    if (ctl.aborted) return;
    await ctl.waitIfPaused();
    if (ctl.aborted) return;

    const destDir  = path.dirname(job.dest);
    const filename = path.basename(job.dest);

    onProgress({ total, index: origIndex + 1, completedCount, filename, status: 'copying', eta: null, speedBps: 0, fileSize: 0 });

    // ── Stat source ────────────────────────────────────────────────────────────
    let srcStat;
    try {
      srcStat = await fsp.stat(job.src);
    } catch {
      // Parent directory also gone → source disconnected mid-copy.
      // Abort so commitImportTransaction rolls back instead of committing partial data.
      try { await fsp.access(path.dirname(job.src)); } catch { ctl.abort('source-unavailable'); return; }
      errors++;
      completedCount++;
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'error', error: 'Source file not found or inaccessible', eta, speedBps, fileSize: 0 });
      return;
    }

    const fileSize = srcStat.size;

    // ── Resolve destination (skip / copy / rename) ─────────────────────────────
    let resolved;
    try {
      resolved = await claimDestPath(destDir, filename, fileSize, reserved);
    } catch (err) {
      errors++;
      completedCount++;
      failedFiles.push({ filename, reason: err.message });
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'error', error: err.message, eta, speedBps, fileSize: 0 });
      return;
    }

    if (resolved.action === 'skip') {
      skipped++;
      completedCount++;
      completedBytes += fileSize;
      skippedReasons.push(`Skipped: ${filename} — ${resolved.reason}`);
      skippedFiles.push({ src: job.src, dest: path.join(destDir, filename) });
      const { eta, speedBps } = getSpeedAndEta();
      onProgress({ total, index: origIndex + 1, completedCount, filename,
                   status: 'skipped', skipReason: resolved.reason, eta, speedBps, fileSize });
      return;
    }

    // ── Copy + verify with retry ───────────────────────────────────────────────
    try {
      await copyClaimed(job, resolved, fileSize, destDir, filename, origIndex);
    } finally {
      if (resolved.release) resolved.release();
    }
  }

  async function copyClaimed(job, resolved, fileSize, destDir, filename, origIndex) {
    let lastError;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (ctl.aborted) return;
      try {
        const copyStart    = Date.now();
        const _attempt = { src: job.src, dest: partialPathOf(resolved.destPath), size: fileSize };
        await fsp.unlink(_attempt.dest).catch(() => {});
        if (hooks && hooks.onCopyStart) { try { hooks.onCopyStart(_attempt); } catch { /* observer only */ } }
        try {
          await fsp.copyFile(job.src, _attempt.dest);
        } finally {
          if (hooks && hooks.onCopyEnd) { try { hooks.onCopyEnd(_attempt); } catch { /* observer only */ } }
        }
        const copyDuration = (Date.now() - copyStart) / 1000;

        if (copyDuration > 0.001) {
          sampleBytes += fileSize;
          sampleTime  += copyDuration;
          sampledFiles++;
          adjustConcurrency();
        }

        await verifyFile(job.src, _attempt.dest, fileSize);
        await commitPartial(resolved.destPath);
        // RC.16 correction: the source's SHA-256 while its bytes are still in memory from the copy (Source Cleanup's
        // import evidence — Move to Trash then compares the archive copy with it instead of re-reading the card).
        // null when the file changed under the read or is very large; cleanup then verifies that file in full.
        const srcHash = await hashForEvidence(job.src);

        // ── Success ──────────────────────────────────────────────────────────────
        copied++;
        completedCount++;
        completedBytes += fileSize;
        copiedFiles.push({ src: job.src, dest: resolved.destPath, size: fileSize, copyVerified: true, ...(srcHash ? { srcHash } : {}) });
        const { eta, speedBps } = getSpeedAndEta();

        if (resolved.action === 'rename') {
          skippedReasons.push(`Renamed: ${filename} — ${resolved.reason}`);
          onProgress({ total, index: origIndex + 1, completedCount, filename,
                       status: 'renamed', skipReason: resolved.reason, eta, speedBps, fileSize });
        } else {
          onProgress({ total, index: origIndex + 1, completedCount, filename,
                       status: 'done', eta, speedBps, fileSize });
        }
        return;

      } catch (err) {
        lastError = err;
        // Only the partial is ever removed — never a file at the final name (another file may own it).
        try { await fsp.unlink(partialPathOf(resolved.destPath)); } catch { /* already gone */ }
        if (err && err.code === 'EEXIST') break;
      }
    }

    // ── All retries exhausted ─────────────────────────────────────────────────
    errors++;
    completedCount++;
    const lastErrMsg = (lastError && lastError.message) || 'Unknown copy failure';
    failedFiles.push({ filename, reason: lastErrMsg });
    const { eta, speedBps } = getSpeedAndEta();
    onProgress({ total, index: origIndex + 1, completedCount, filename,
                 status: 'error', error: lastErrMsg, eta, speedBps, fileSize });
  }

  // ── Adaptive push queue ─────────────────────────────────────────────────────
  return new Promise((resolve) => {
    let active = 0;

    function next() {
      if (queueIndex >= total && active === 0) {
        if (copied + skipped + errors !== total) {
          log(`[copyFileJobs] accounting drift: copied=${copied} skipped=${skipped} errors=${errors} total=${total}`);
        }
        resolve({ copied, skipped, errors, skippedReasons, failedFiles, copiedFiles, skippedFiles, duration: Date.now() - startTime, wasAborted: ctl.aborted, abortReason: ctl.aborted ? ctl.reason : null });
        return;
      }
      // A job's control may cap its parallel copies (two cards copying at once share the destination).
      while (active < Math.min(MAX_CONCURRENT_COPIES, ctl.maxConcurrency || Infinity) && queueIndex < total) {
        const i = queueIndex++;
        active++;
        processJob(fileJobs[i], i)
          .catch(() => {})
          .finally(() => { active--; next(); });
      }
    }

    next();
  });
}

module.exports = {
  PARTIAL_SUFFIX, copyFiles, copyFileJobs, resolveDestPath, setPaused, getFileHash, abortCopy,
  createCopyControl, inflightDestinationCount };

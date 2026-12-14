/**
 * sourceCleanupService.js — EQI-4 Safe Source Cleanup (AI-FEAT-064): source card / drive / folder →
 * the operating system's recoverable Trash, only for files verified against their archive copy.
 *
 * Separate from Sort Dump (Event Dump → event folders): it never reads or writes an event's Dump,
 * event.json, the import index, metadata or sync state; it refuses any source inside (or containing)
 * an archive or staging root.
 *
 *   review(sourceRoot)  read-only: lists the source, judges every file (sourceCleanupEligibility.js),
 *                       reports eligible assets, excluded files with reasons, unimported files, and where
 *                       the Trash is. Each call re-reads everything — nothing is cached across cleanups.
 *   run(reviewId)       for each eligible asset: re-verify NOW (the card may have changed since the
 *                       review), then trash its files one by one (trashService.js proves each one is in
 *                       the Trash). A durable journal (<userData>/source-cleanup/journal/<op>.json) records
 *                       every file's state BEFORE it is touched.
 *   recover()           an interrupted run is reconciled from the real source and Trash state — never
 *                       repeated: a file still on the source stays there ("not removed"), a file found
 *                       in the Trash is "trashed", anything else is "needs attention". Runs at startup
 *                       and before every review.
 * One cleanup at a time per computer (a lock file names the process; a second AutoIngest is refused).
 *
 * Two methods, chosen by the operator for each run (never a fallback from one to the other):
 *   'trash'   (default, recommended) — the recoverable Trash above.
 *   'delete'  Delete Permanently — for reclaiming card space deliberately. Offered only on a removable /
 *             external volume (never the startup disk) on macOS. The SAME eligibility as Trash (complete
 *             SHA-256, or ExifTool image-data hash where AutoIngest wrote metadata into the copy — never
 *             name/size/time or the 64 KB fingerprint as the proof), re-run in full for each asset right
 *             before it is deleted, plus: the card is the same volume (device id) as at review, each file is a
 *             regular file (not a link) inside the source and outside every archive/staging root, and its
 *             identity (inode, size, time) is the one just verified. The journal records the intent and
 *             the verification evidence BEFORE each unlink; a crash is reconciled without ever repeating a
 *             deletion, and a missing file is never assumed deleted ("needs attention").
 */

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const SCHEMA = 'autoingest.sourceCleanup';
const REVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_LISTED = 300;
const DONE_KEEP = 100;
/** Delete Permanently: how often an asset whose archive copy is being written right now is put back in line. */
const MAX_DEFERRALS = 3;
const METADATA_PENDING_REASON = 'Its archive copy is still receiving metadata — Move to Trash now, or Delete Permanently once metadata has finished';
const METHODS = new Set(['trash', 'delete']);
const FINAL_STATES = new Set(['trashed', 'deleted', 'not-removed', 'failed', 'needs-attention', 'unconfirmed']);
const UNCONFIRMED_REASON = 'Left the card, but AutoIngest could not confirm it in the card\'s Trash — open the card\'s Trash in Finder (Put Back restores it), or use Check again';
/** Move to Trash: the journal log is flushed after this many outcomes or this long, whichever comes first. */
const TRASH_FLUSH_FILES = 25;
const TRASH_FLUSH_MS = 1000;
/** End-of-run confirmation of unconfirmed Trash moves (ms between attempts). */
const FINAL_CONFIRM_DELAYS_MS = [500, 1500];
const KIND = (p) => {
  const e = path.extname(p).toLowerCase();
  if (e === '.xmp') return 'xmp';
  if (['.jpg', '.jpeg', '.heic', '.heif', '.png', '.tif', '.tiff'].includes(e)) return 'jpeg';
  if (['.mp4', '.mov', '.m4v', '.avi', '.mts', '.m2ts', '.mxf'].includes(e)) return 'video';
  return 'raw';
};

/**
 * @param {object} deps
 * @param {string} deps.userData
 * @param {object} deps.evidence      services/sourceCleanupEvidence.js
 * @param {object} deps.eligibility   services/sourceCleanupEligibility.js
 * @param {object} deps.trash         services/trashService.js (capability, trashFile, locate)
 * @param {object} deps.io            { realpath, stat, sha256, imageHash }
 * @param {() => { nasRoot?: string, mainArchiveRoot?: string, stagingRoot?: string }} deps.roots
 * @param {(localEventPath: string, nasRoot: string) => Promise<object>} deps.resolveArchiveEvent
 * @param {(localEventPath: string) => Promise<object|null>} deps.readManifest
 * @param {(eventPath: string, file: string) => string} deps.relKey
 * @param {(sourceRoot: string) => string|null} deps.busyReason  an operation still reading THIS source (an import copying
 *        from it, or one queued for it) that makes cleanup unsafe. Metadata writing elsewhere is not a reason: a file
 *        whose archive copy still has metadata pending is excluded per file (io.pendingWrite).
 * @param {{ begin: Function, end: Function }} [deps.sourceIo]  sourceIoRegistry — a review (reading every file) and a running cleanup register 'cleanup'
 * @param {(root: string) => Promise<Array<{path:string,size:number}>>} deps.listSource
 * @param {(msg: string) => void} [deps.log]
 * @param {object} [deps.testHooks]  { crashAfterTrash(n), crashAfterDelete(n) } — tests only
 * @param {number} [deps.trashWorkers]  Move to Trash: assets moved at once (default 3)
 * @param {string} [deps.platform]  process.platform (tests)
 * @param {(root: string) => Promise<boolean>} [deps.isSystemVolume]  the startup disk check (tests); default: same device as '/'
 */
function createSourceCleanupService(deps) {
  const log = deps.log || (() => {});
  const base = path.join(deps.userData, 'source-cleanup');
  const journalDir = path.join(base, 'journal');
  const doneDir = path.join(journalDir, 'done');
  const lockFile = path.join(base, 'run.lock');
  const reviews = new Map();
  let running = null;

  /**
   * Durable journal write: temp file → fsync → rename → fsync the directory, so after a power loss the journal is
   * either the previous version or this one, never torn and never silently rolled back (the rename itself is
   * flushed). On macOS, Node's fsync is F_FULLFSYNC (it flushes the drive's write cache, not just the OS cache —
   * measured: ~4 ms vs ~0.1 ms for plain fsync). A failure throws: Delete Permanently never unlinks without it.
   */
  async function _writeJson(file, doc) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(doc), 'utf8');
    const fh = await fsp.open(tmp, 'r+'); try { await fh.sync(); } finally { await fh.close(); }
    await fsp.rename(tmp, file);
    await _syncDir(path.dirname(file));
  }

  async function _syncDir(dir) {
    if ((deps.platform || process.platform) === 'win32') return;   // directories cannot be opened on Windows
    const dh = await fsp.open(dir, 'r'); try { await dh.sync(); } finally { await dh.close(); }
  }

  /** Delete Permanently is offered only where a journal entry can be made durable (probe write + flushes). */
  async function _journalDurable() {
    try {
      const probe = path.join(journalDir, `.durability-probe-${process.pid}.json`);
      await _writeJson(probe, { probe: true, at: Date.now() });
      await fsp.unlink(probe).catch(() => {});
      return true;
    } catch (err) {
      log(`[source-cleanup] journal durability probe failed (${(err && err.code) || 'error'})`);
      return false;
    }
  }

  // ── scope guards ─────────────────────────────────────────────────────────────
  const inside = (a, b) => { const r = path.resolve(b), q = path.resolve(a); return q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep); };
  function scopeRefusal(root) {
    if (!root || typeof root !== 'string') return 'No source selected.';
    const r = path.resolve(root);
    if (r === path.parse(r).root) return 'A whole disk cannot be a cleanup source — select the card or folder.';
    if (r === path.resolve(require('os').homedir())) return 'Your home folder cannot be a cleanup source.';
    const roots = deps.roots() || {};
    for (const [label, p] of [['the archive', roots.nasRoot], ['the archive', roots.mainArchiveRoot], ['Local Staging', roots.stagingRoot]]) {
      if (!p) continue;
      if (inside(r, p)) return `This source is inside ${label} — Source Cleanup never removes archived photos (event folders and Dumps are sorted with Sort Dump).`;
      if (inside(p, r)) return `This source contains ${label} — select only the card or the folder you imported from.`;
    }
    if (r.split(path.sep).some(seg => seg === 'Dump')) return 'This looks like an event Dump — Source Cleanup never removes archived photos.';
    return null;
  }

  // ── canonical archive copy ───────────────────────────────────────────────────
  async function canonicalOf(ev) {
    if (ev.importMode !== 'local-first') return { path: ev.dest };
    const roots = deps.roots() || {};
    const staging = roots.stagingRoot;
    if (!staging || !inside(ev.dest, staging)) return { reason: 'Local First copy is not in Local Staging — archive copy unknown' };
    const rel = path.relative(path.resolve(staging), path.resolve(ev.dest)).split(path.sep);
    if (rel.length < 3) return { reason: 'Local First copy is outside an event folder' };
    const localEventPath = path.join(path.resolve(staging), rel[0], rel[1]);
    const nasRoot = roots.nasRoot;
    if (!nasRoot) return { reason: 'No archive (NAS) is set — Local First copies are not in the archive yet' };
    const nasOk = await fsp.stat(nasRoot).then(s => s.isDirectory(), () => false);
    if (!nasOk) return { reason: 'The archive (NAS) is not available — cannot confirm the archive copy' };
    const route = await deps.resolveArchiveEvent(localEventPath, nasRoot);
    if (!route || !route.ok) return { reason: `Archive copy unknown: ${(route && route.error) || 'collection not linked'}` };
    const key = deps.relKey(localEventPath, ev.dest);
    let finalRel = key;
    try {
      const m = await deps.readManifest(localEventPath);
      const scopes = [m, ...((m && Array.isArray(m.jobs)) ? m.jobs : [])].filter(Boolean);
      for (const sc of scopes) {
        const hit = (Array.isArray(sc.resolvedFiles) ? sc.resolvedFiles : []).find(f => f.relPath === key);
        if (hit && hit.finalRelPath) { finalRel = hit.finalRelPath; break; }
      }
    } catch { /* no reservation: same relative path */ }
    return { path: path.join(route.archiveEventPath, ...finalRel.split('/').filter(Boolean)), missingReason: 'Not synced to the archive yet (only the Local First copy exists)' };
  }

  /**
   * Verification io. Verification never waits on destination metadata: ExifTool replaces an archive copy whole
   * (temporary file renamed over it), so the stable read — identity before == after the hash, else hash again —
   * is enough. What pending metadata MEANS is decided per method in run(): nothing for Move to Trash (the file
   * stays recoverable); for Delete Permanently see _metadataPending.
   */
  const eligibilityIo = () => ({ fingerprint: deps.evidence.fingerprint, ...deps.io, canonicalOf, writing: undefined, full: false });

  /**
   * Delete Permanently refuses while the archive copy still has metadata queued or being written: ExifTool's
   * rewrite (temporary file + rename) is not flushed to stable storage, so a power loss just after it could damage
   * the copy whose source is already gone — durability cannot be established until metadata is done.
   */
  const _metadataPending = (dest) => !!(dest && deps.io && typeof deps.io.pending === 'function' && deps.io.pending(dest));

  /** Permanent deletion is offered only for a removable / external volume on macOS (validated there). */
  async function deleteCapability(root, cap) {
    const platform = deps.platform || process.platform;
    if (platform !== 'darwin') return { ok: false, reason: 'Delete Permanently has not been validated on this operating system — use Move to Trash.' };
    if (cap && cap.boot) return { ok: false, reason: 'Delete Permanently is only for memory cards and external drives — this source is on the startup disk.' };
    const st = await fsp.stat(root).catch(() => null);
    if (!st || !st.isDirectory()) return { ok: false, reason: 'The source is no longer available.' };
    const onSystem = deps.isSystemVolume ? await deps.isSystemVolume(root) : await fsp.stat('/').then(sys => sys.dev === st.dev, () => false);
    if (onSystem) return { ok: false, reason: 'Delete Permanently is only for memory cards and external drives — this source is on the startup disk.' };
    if (!(await _journalDurable())) return { ok: false, reason: 'AutoIngest could not confirm that its cleanup journal is written durably on this computer — use Move to Trash.' };
    return { ok: true, reason: null };
  }

  /** Inside any archive / staging root (a wrong source selection) — never deleted. */
  function _inProtectedRoot(p) {
    const roots = deps.roots() || {};
    const real = (r) => { try { return require('fs').realpathSync(r); } catch { return r; } };   // a root configured through a symlink
    return [roots.nasRoot, roots.mainArchiveRoot, roots.stagingRoot].filter(Boolean).some(r => inside(p, r) || inside(p, real(r)));
  }

  /**
   * Last checks immediately before ONE irreversible unlink. Returns null when safe, else the reason.
   * `fresh` is this file's result from the full re-verification just made.
   */
  async function _deleteRefusal(rv, m, fresh, pin, { flushCopy = false } = {}) {
    if (!fresh || !fresh.eligible || !fresh.verified) return `Not verified at cleanup time: ${(fresh && fresh.reason) || 'unknown'}`;
    if (m.dest && fresh.dest && path.resolve(m.dest) !== path.resolve(fresh.dest)) return 'Its archive copy changed since the review';
    const rootSt = await fsp.stat(rv.sourceRoot).catch(() => null);
    if (!rootSt || rootSt.dev !== rv.rootDev) return 'The card is not the volume that was reviewed';
    const lst = await fsp.lstat(m.path).catch(() => null);
    if (!lst || !lst.isFile() || lst.isSymbolicLink()) return 'Not a regular file on the card';
    if (lst.dev !== rv.rootDev) return 'The file is not on the reviewed card';
    const real = await fsp.realpath(m.path).catch(() => null);
    if (!real || !inside(real, rv.sourceRoot) || path.resolve(real) === path.resolve(rv.sourceRoot)) return 'Outside the selected source';
    if (_inProtectedRoot(real) || (m.dest && inside(real, path.dirname(m.dest)))) return 'Inside an archive or staging folder';
    if (fresh.size !== lst.size) return 'Changed on the card since it was verified';
    // the identity pinned just before its content was hashed: same file, same size, same modification time
    if (!pin || pin.ino !== lst.ino || pin.dev !== lst.dev || pin.size !== lst.size || pin.mtimeMs !== lst.mtimeMs) return 'Changed on the card since it was verified';
    const dst = await fsp.stat(fresh.dest).catch(() => null);
    if (!dst || !dst.isFile()) return 'Archive copy not available now';
    if (dst.dev === lst.dev && dst.ino === lst.ino) return 'Source and archive copy are the same file';
    if (fresh.destId && (dst.ino !== fresh.destId.ino || dst.size !== fresh.destId.size || dst.mtimeMs !== fresh.destId.mtimeMs)) return 'Its archive copy changed since it was verified';
    if (_metadataPending(fresh.dest)) return METADATA_PENDING_REASON;
    if (deps.busyReason(rv.sourceRoot)) return deps.busyReason(rv.sourceRoot);
    // The verified archive copy is flushed to stable storage before its only other copy is deleted.
    if (flushCopy && deps.io && typeof deps.io.syncFile === 'function') {
      try { await deps.io.syncFile(fresh.dest); } catch { return 'Could not confirm its archive copy is safely stored'; }
    }
    return null;
  }

  // ── journal / recovery ───────────────────────────────────────────────────────
  // A run's journal is TWO files (RC.15.1): <op>.json — the plan, written durably once before anything is touched
  // (every file with its import fingerprint) — and <op>.log — one JSON line per state change, appended. Appending
  // keeps the cost per file constant (RC.15 rewrote and flushed the whole plan twice per file). Delete Permanently
  // flushes every intent and outcome before the next unlink; Move to Trash flushes in small batches — a file
  // whose outcome was not flushed is found again by recovery from the real card / Trash state (by content).
  const _logOf = (file) => file.replace(/\.json$/, '.log');

  function _openLog(file) {
    let fh = null, created = false, lines = [], chain = Promise.resolve();
    const doFlush = async (sync) => {
      if (!fh) { fh = await fsp.open(_logOf(file), 'a'); created = true; }
      if (lines.length) {
        const batch = lines; lines = [];
        try { await fh.write(batch.join('\n') + '\n'); } catch (err) { lines = batch.concat(lines); throw err; }   // kept for the next flush
      }
      if (sync) { await fh.sync(); if (created) { created = false; await _syncDir(path.dirname(file)); } }
    };
    // Flushes are serialized (Move to Trash runs several assets at once). A failed flush rejects the caller.
    const flush = ({ sync = true } = {}) => { const p = chain.then(() => doFlush(sync)); chain = p.catch(() => {}); return p; };
    return {
      /** Buffers records; with { sync: true } they (and everything before them) are written and flushed now. */
      append(records, { sync = false } = {}) {
        if (records && records.length) lines.push(...records.map(r => JSON.stringify(r)));
        return sync ? flush({ sync: true }) : Promise.resolve();
      },
      flush,
      async close() { await chain; if (fh) { const h = fh; fh = null; await h.close().catch(() => {}); } },
    };
  }

  /** Applies a run's log to its plan (a torn last line — power loss mid-append — is ignored). */
  async function _fold(file, doc) {
    let text = '';
    try { text = await fsp.readFile(_logOf(file), 'utf8'); } catch { return doc; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      const f = Number.isInteger(r.i) ? doc.files[r.i] : null;
      if (!f) continue;
      const { i, ...rest } = r;
      Object.assign(f, rest);
      if (!('error' in rest) && rest.state && rest.state !== 'not-removed') delete f.error;
    }
    return doc;
  }

  async function _openJournals() {
    let names = [];
    try { names = (await fsp.readdir(journalDir)).filter(n => n.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const n of names) {
      const file = path.join(journalDir, n);
      try { out.push({ file, doc: await _fold(file, JSON.parse(await fsp.readFile(file, 'utf8'))) }); }
      catch { out.push({ file, doc: null }); }
    }
    return out;
  }

  async function _finish(file, doc) {
    await _writeJson(file, doc);
    await fsp.mkdir(doneDir, { recursive: true });
    await fsp.rename(file, path.join(doneDir, path.basename(file)));
    await fsp.unlink(_logOf(file)).catch(() => {});
    try {
      const old = (await fsp.readdir(doneDir)).filter(n => n.endsWith('.json')).sort();
      for (const n of old.slice(0, Math.max(0, old.length - DONE_KEEP))) await fsp.unlink(path.join(doneDir, n)).catch(() => {});
    } catch { /* keep */ }
  }

  /** The import fingerprint of a journaled file (newer journals carry it; older ones: from the import evidence). */
  async function _fpFor(f, evidenceCache, root) {
    if (f.fp) return f.fp;
    if (!root) return null;
    if (!evidenceCache.has(root)) evidenceCache.set(root, await deps.evidence.forSource(deps.userData, root).catch(() => new Map()));
    const ev = evidenceCache.get(root).get(path.resolve(f.path));
    return (ev && ev.src_fp) || null;
  }

  /**
   * Where a Move-to-Trash file is NOW — on the card, in the card's Trash (the same content), or neither. Never moves
   * anything. Used by recovery, by the end-of-run confirmation and by "Check again".
   */
  async function _locateTrashed(f, cap, fp, delays) {
    const where = await deps.trash.locate(f.path, f.size, f.trashBefore || [], cap, fp, delays).catch(() => ({ where: 'unknown' }));
    if (where.where === 'source') return { state: 'not-removed', error: 'Still on the source (left untouched)' };
    if (where.where === 'trash') return { state: 'trashed', trashPath: where.trashPath, verifiedBy: fp ? 'content' : 'name-size' };
    return { state: 'unconfirmed', error: UNCONFIRMED_REASON, diag: where.diag || null };
  }

  /** Reconciles every unfinished run from the real source/Trash state. Never trashes or deletes anything. */
  async function recover() {
    if (running) return [];
    const reports = [];
    const evidenceCache = new Map();
    for (const { file, doc } of await _openJournals()) {
      if (!doc || doc.schema !== SCHEMA) { reports.push({ id: path.basename(file), state: 'unreadable' }); continue; }
      let cap = doc.capability || null;
      for (const f of doc.files) {
        if (FINAL_STATES.has(f.state)) continue;
        if (f.state === 'deleting') {
          // Permanent deletion interrupted: never repeated. A file still there (same identity) was not deleted;
          // a missing file is NOT assumed deleted — it needs the operator's attention.
          const st = await fsp.lstat(f.path).catch(() => null);
          if (st && st.isFile() && (!f.evidence || (st.ino === f.evidence.ino && st.size === f.evidence.size))) {
            f.state = 'not-removed'; f.error = 'Still on the card after the interruption (left untouched — not deleted again)';
          } else {
            const copy = f.dest ? await fsp.stat(f.dest).then(x => x.isFile(), () => false) : false;
            f.state = 'needs-attention';
            f.error = `Not on the card after the interruption — the deletion may have completed. Its verified archive copy is ${copy ? 'present' : 'NOT found now'}. AutoIngest cannot restore a permanently deleted file.`;
          }
          continue;
        }
        if ((doc.method || 'trash') !== 'trash' && f.state !== 'trashing') {
          // Delete Permanently, never started — but never assumed: a file no longer on the source is put to the operator
          const st = await fsp.lstat(f.path).catch(() => null);
          if (st && st.isFile()) { f.state = 'not-removed'; f.error = 'Not started before the interruption'; }
          else { f.state = 'needs-attention'; f.error = 'Not on the source after the interruption, and not recorded as removed — check the card'; }
          continue;
        }
        // Move to Trash: planned or in flight when interrupted — the move may have happened after the last flushed
        // log line, so the file is looked for (by content) on the card and in its Trash.
        const r = await _locateTrashed(f, cap, await _fpFor(f, evidenceCache, doc.source && doc.source.root), [0]);
        Object.assign(f, r); if (r.state === 'trashed') { delete f.error; f.recovered = true; }
        if (r.state === 'not-removed') f.error = f.state === 'planned' ? 'Not started before the interruption' : 'Still on the source after the interruption (left untouched)';
      }
      doc.state = 'reconciled';
      doc.reconciledAt = new Date().toISOString();
      doc.summary = _summary(doc.files);
      await _finish(file, doc);
      log(`[source-cleanup] interrupted run reconciled: ${doc.summary.trashed} trashed, ${doc.summary.deleted} deleted, ${doc.summary.notRemoved} not removed, ${doc.summary.unconfirmed} unconfirmed, ${doc.summary.attention} need attention`);
      reports.push({ id: doc.id, state: 'reconciled', method: doc.method || 'trash', summary: doc.summary, startedAt: doc.startedAt });
    }
    return reports;
  }

  /**
   * Final disposition counts, each established independently:
   *   trashed      left the source AND found in its Trash as the same content (recoverable)
   *   deleted      permanently deleted after explicit confirmation (journaled outcome)
   *   notRemoved   still at its original path (kept: not verified now, refused by a last check, not started)
 *   failed       the Trash / deletion was attempted and refused — still at its original path
   *   unconfirmed  Move to Trash: left the source, but not (yet) found in the Trash — never counted as trashed
   *   attention    anything else uncertain (e.g. an interrupted permanent deletion)
   */
  function _summary(files) {
    const s = { trashed: 0, deleted: 0, notRemoved: 0, failed: 0, unconfirmed: 0, attention: 0, bytes: 0, trashedBytes: 0, deletedBytes: 0 };
    for (const f of files) {
      if (f.state === 'trashed') { s.trashed++; s.bytes += f.size || 0; s.trashedBytes += f.size || 0; }
      else if (f.state === 'deleted') { s.deleted++; s.bytes += f.size || 0; s.deletedBytes += f.size || 0; }
      else if (f.state === 'unconfirmed') s.unconfirmed++;
      else if (f.state === 'failed') s.failed++;
      else if (f.state === 'needs-attention') s.attention++;
      else s.notRemoved++;
    }
    return s;
  }

  // ── lock (one cleanup per computer) ──────────────────────────────────────────
  async function _lock() {
    await fsp.mkdir(base, { recursive: true });
    try {
      const fh = await fsp.open(lockFile, 'wx');
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() })); await fh.close();
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let holder = null;
      try { holder = JSON.parse(await fsp.readFile(lockFile, 'utf8')); } catch { /* unreadable: treat as stale */ }
      const alive = holder && holder.pid && holder.pid !== process.pid && (() => { try { process.kill(holder.pid, 0); return true; } catch { return false; } })();
      if (alive) return false;
      await fsp.unlink(lockFile).catch(() => {});
      return _lock();
    }
  }
  const _unlock = () => fsp.unlink(lockFile).catch(() => {});

  // ── review ───────────────────────────────────────────────────────────────────
  async function review(sourceRoot, { onProgress, sourceLabel, separateMethods = false } = {}) {
    const refusal = scopeRefusal(sourceRoot);
    if (refusal) return { ok: false, blockers: [refusal] };
    const recovered = await recover().catch(() => []);
    const rootOk = await fsp.stat(sourceRoot).then(s => s.isDirectory(), () => false);
    if (!rootOk) return { ok: false, blockers: ['The source is no longer available (card removed or renamed).'], recovered };
    const cap = await deps.trash.capability(sourceRoot);
    const del = await deleteCapability(sourceRoot, cap);
    const rootDev = await fsp.stat(sourceRoot).then(st => st.dev, () => null);
    const busy = deps.busyReason(sourceRoot);
    // The review reads (hashes) every source file: it is source I/O for as long as it runs (Eject refuses).
    const reviewIo = deps.sourceIo ? deps.sourceIo.begin('cleanup', sourceRoot) : 0;
    let files, evidence, a;
    try {
      [files, evidence] = await Promise.all([deps.listSource(sourceRoot), deps.evidence.forSource(deps.userData, sourceRoot)]);
      a = await deps.eligibility.assess({ sourceRoot, files, evidence, io: eligibilityIo(), onProgress });
    } finally {
      if (deps.sourceIo) deps.sourceIo.end(reviewIo);
    }
    const id = `sc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const eligibleAssets = a.assets.filter(x => x.eligible);
    const byPath = new Map(a.files.map(f => [f.path, f]));
    reviews.set(id, { id, at: Date.now(), sourceRoot: path.resolve(sourceRoot), rootDev, assets: eligibleAssets, byPath });
    const breakdown = { raw: 0, jpeg: 0, xmp: 0, video: 0 };
    for (const f of a.eligible) breakdown[KIND(f.path)]++;
    for (const [k, v] of reviews) if (Date.now() - v.at > REVIEW_TTL_MS) reviews.delete(k);
    const rel = (p) => path.relative(sourceRoot, p);
    // Blockers stop BOTH methods. A Trash limitation only disables Move to Trash (capability.ok) and a
    // deletion limitation only Delete Permanently (deleteCapability.ok) — the review stays usable.
    // (The main window's review, which offers only Move to Trash, keeps the Trash limitation as a blocker.)
    const blockers = [];
    if (!cap.ok && !separateMethods) blockers.push(cap.reason);
    if (busy) blockers.push(busy);
    return {
      ok: true, reviewId: id,
      source: { root: path.resolve(sourceRoot), label: sourceLabel || path.basename(sourceRoot), volume: cap.volume || null, fsType: cap.fsType || null },
      capability: { ok: cap.ok, reason: cap.reason || null, trashDir: cap.trashDir || null, boot: !!cap.boot, platform: cap.platform, verified: cap.verified },
      // Delete Permanently: offered separately, never instead of a failed Trash move.
      deleteCapability: del,
      breakdown,
      blockers,
      counts: {
        files: a.files.length, eligibleFiles: a.eligible.length, eligibleAssets: eligibleAssets.length,
        eligibleBytes: a.eligible.reduce((s, f) => s + (f.size || 0), 0), excluded: a.excluded.length, unimported: a.unimported.length,
        verifiedBytes: a.eligible.filter(f => f.verified === 'sha256').length, verifiedImage: a.eligible.filter(f => f.verified === 'image-data').length,
      },
      eligible: a.eligible.slice(0, MAX_LISTED).map(f => ({ rel: rel(f.path), size: f.size, verified: f.verified })),
      excluded: a.excluded.slice(0, MAX_LISTED).map(f => ({ rel: rel(f.path), size: f.size, reason: f.reason })),
      unimported: a.unimported.slice(0, MAX_LISTED).map(f => ({ rel: rel(f.path), size: f.size })),
      recovered,
    };
  }

  // ── run ──────────────────────────────────────────────────────────────────────
  /** The journal record of one file's current state (appended to the run's log). */
  const _rec = (m) => ({ i: m.i, state: m.state, error: m.error || null, ...(m.trashPath ? { trashPath: m.trashPath } : {}),
    ...(m.trashBefore && m.trashBefore.length ? { trashBefore: m.trashBefore } : {}), ...(m.evidence ? { evidence: m.evidence, dest: m.dest } : {}),
    ...(m.partialAsset ? { partialAsset: true } : {}), ...(m.verifiedBy ? { verifiedBy: m.verifiedBy } : {}), ...(m.diag ? { diag: m.diag } : {}) });

  async function run(reviewId, { onProgress, method = 'trash', confirmDelete = false } = {}) {
    if (!METHODS.has(method)) return { ok: false, blockers: ['Unknown cleanup method.'] };
    if (method === 'delete' && confirmDelete !== true) return { ok: false, blockers: ['Permanent deletion needs your explicit confirmation.'] };
    const rv = reviews.get(reviewId);
    if (!rv || Date.now() - rv.at > REVIEW_TTL_MS) return { ok: false, blockers: ['This review has expired — review the source again.'] };
    reviews.delete(reviewId);   // one run per review: a second run must review again
    if (running) return { ok: false, blockers: ['A cleanup is already running.'] };
    const refusal = scopeRefusal(rv.sourceRoot);
    if (refusal) return { ok: false, blockers: [refusal] };
    const busy = deps.busyReason(rv.sourceRoot);
    if (busy) return { ok: false, blockers: [busy] };
    const cap = await deps.trash.capability(rv.sourceRoot);
    if (method === 'trash' && !cap.ok) return { ok: false, blockers: [cap.reason] };
    if (method === 'delete') {
      const del = await deleteCapability(rv.sourceRoot, cap);
      if (!del.ok) return { ok: false, blockers: [del.reason] };
      const st = await fsp.stat(rv.sourceRoot).catch(() => null);
      if (!st || st.dev !== rv.rootDev) return { ok: false, blockers: ['The card is not the volume that was reviewed — review it again.'] };
    }
    if (!rv.assets.length) return { ok: false, blockers: ['Nothing is eligible for cleanup.'] };
    if (!(await _lock())) return { ok: false, blockers: ['Another AutoIngest window or instance is cleaning a source — try again when it finishes.'] };
    running = rv.sourceRoot;
    const started = Date.now();
    // The card is in use until the last Trash move is journaled: Eject Card refuses meanwhile.
    const ioToken = deps.sourceIo ? deps.sourceIo.begin('cleanup', rv.sourceRoot) : 0;
    const id = `sc-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const file = path.join(journalDir, `${id}.json`);
    const jlog = _openLog(file);
    let evidence = new Map();
    try { evidence = await deps.evidence.forSource(deps.userData, rv.sourceRoot); } catch { /* every asset is then verified in full */ }
    const doc = {
      schema: SCHEMA, version: 2, id, state: 'running', method, startedAt: new Date().toISOString(), pid: process.pid,
      source: { root: rv.sourceRoot }, capability: { platform: cap.platform, trashDir: cap.trashDir, volume: cap.volume, fsType: cap.fsType },
      files: [],
    };
    for (const asset of rv.assets) for (const p of asset.files) {
      const f = rv.byPath.get(p) || { path: p, size: 0 };
      const ev = evidence.get(path.resolve(p));
      doc.files.push({ i: doc.files.length, asset: asset.id, path: p, size: f.size, dest: f.dest || null, verified: f.verified || null, batchId: f.batchId || null,
        fp: (ev && ev.src_fp) || null, state: 'planned' });
    }
    const total = doc.files.length;
    const bytesTotal = doc.files.reduce((n, f) => n + (f.size || 0), 0);
    const c = { done: 0, removed: 0, bytes: 0, kept: 0, failed: 0, unconfirmed: 0 };
    const emit = (status) => {
      if (!onProgress) return;
      try {
        onProgress({ id, method, status, done: c.done, total, trashed: c.removed, removed: c.removed, bytes: c.bytes, bytesTotal,
          kept: c.kept, failed: c.failed, unconfirmed: c.unconfirmed, elapsedMs: Date.now() - started });
      } catch { /* observer */ }
    };
    const count = (m) => {
      c.done++;
      if (m.state === 'trashed' || m.state === 'deleted') { c.removed++; c.bytes += m.size || 0; }
      else if (m.state === 'failed') c.failed++;
      else if (m.state === 'unconfirmed' || m.state === 'needs-attention') c.unconfirmed++;
      else c.kept++;
    };
    const keep = async (members, reason, { sync = false } = {}) => {
      for (const m of members) { m.state = 'not-removed'; m.error = reason; count(m); }
      await jlog.append(members.map(_rec), { sync });
      emit('running');
    };
    try {
      await _writeJson(file, doc);         // the plan, durable before anything is touched
      emit('verifying');
      if (method === 'delete') await _runDelete(rv, doc, evidence, jlog, { count, keep, emit });
      else await _runTrash(rv, doc, evidence, cap, jlog, { count, keep, emit });
      await jlog.flush();
      // End of run: every unconfirmed Trash move is looked for once more (by content), after a short delay.
      const unsure = doc.files.filter(f => f.state === 'unconfirmed');
      if (unsure.length) {
        emit('confirming');
        // Bounded: one wait per pass for ALL unconfirmed files (not per file), at most FINAL_CONFIRM_DELAYS_MS.length passes.
        const results = new Map();
        for (const d of FINAL_CONFIRM_DELAYS_MS) {
          const open = unsure.filter(m => !results.has(m) || results.get(m).state === 'unconfirmed');
          if (!open.length) break;
          await new Promise(r => setTimeout(r, d));
          for (const m of open) results.set(m, await _locateTrashed(m, cap, m.fp, [0]));
        }
        for (const m of unsure) {
          const r = results.get(m) || { state: 'unconfirmed' };
          if (r.state === 'trashed') { m.state = 'trashed'; m.trashPath = r.trashPath; m.verifiedBy = r.verifiedBy; m.error = null; m.confirmedLate = true; c.unconfirmed--; c.removed++; c.bytes += m.size || 0; }
          else if (r.state === 'not-removed') { m.state = 'not-removed'; m.error = 'Back on the card — left untouched'; c.unconfirmed--; c.kept++; }
          else if (r.state === 'unconfirmed') m.diag = { ...(m.diag || {}), final: r.diag || null };
        }
        if (unsure.some(m => m.state === 'unconfirmed')) log(`[source-cleanup] ${unsure.filter(m => m.state === 'unconfirmed').length} file(s) left the source but could not be confirmed in its Trash (${_diagSummary(unsure)})`);
      }
      doc.state = 'done';
      doc.finishedAt = new Date().toISOString();
      doc.elapsedMs = Date.now() - started;
      doc.summary = _summary(doc.files);
      await jlog.close();
      await _finish(file, doc);
      emit('done');
      const s = doc.summary;
      log(`[source-cleanup] ${method === 'delete' ? `${s.deleted} file(s) permanently deleted` : `${s.trashed} file(s) moved to the Trash`}, ${s.notRemoved} not removed, ${s.failed} failed, ${s.unconfirmed} unconfirmed, ${s.attention} need attention, ${doc.elapsedMs} ms`);
      return { ok: true, id, method, elapsedMs: doc.elapsedMs, summary: s, files: doc.files.map(f => ({ rel: path.relative(rv.sourceRoot, f.path), state: f.state, error: f.error || null, trashPath: f.trashPath || null, partialAsset: !!f.partialAsset, size: f.size })) };
    } finally {
      await jlog.close();
      running = null;
      if (deps.sourceIo) deps.sourceIo.end(ioToken);
      await _unlock();
    }
  }

  /** Error codes only — never names or paths. */
  function _diagSummary(files) {
    const codes = new Map();
    for (const f of files) {
      const d = f.diag || {};
      for (const k of [d.listError, d.statError, d.final && d.final.listError, d.moveError ? 'move-error' : null, d.fingerprintMismatch ? 'content-mismatch' : null]) if (k) codes.set(k, (codes.get(k) || 0) + 1);
    }
    return codes.size ? [...codes].map(([k, n]) => `${k}×${n}`).join(', ') : 'no listing error';
  }

  /** Bounded concurrency for Move to Trash (assets in parallel; one asset's files in order). */
  const TRASH_WORKERS = 3;

  /**
   * Move to Trash. Each asset: the fast revalidation of what the review verified in full (eligibility.recheck: same
   * card file — size, time, content fingerprint — and the very archive copy that was verified); anything that does
   * not match is re-verified in full. Then each file is moved and proven to be in the card's Trash by content.
   * Outcomes are appended to the journal log and flushed in small batches.
   */
  async function _runTrash(rv, doc, evidence, cap, jlog, { count, keep, emit }) {
    const queue = rv.assets.slice();
    let lastFlush = Date.now(), sinceFlush = 0, disconnected = false;
    // The FIRST move of a run goes alone: on a card whose Trash folder does not exist yet, macOS refuses simultaneous
    // first moves ("the volume doesn't have one") while it creates .Trashes/<uid> (measured: FAT32, 1 in 6 runs).
    let firstMove = null;
    const gateFirst = async (fn) => {
      if (firstMove) { await firstMove.catch(() => {}); return fn(); }
      firstMove = fn();
      return firstMove;
    };
    const maybeFlush = async (force = false) => {
      if (force || sinceFlush >= TRASH_FLUSH_FILES || Date.now() - lastFlush >= TRASH_FLUSH_MS) { sinceFlush = 0; lastFlush = Date.now(); await jlog.flush(); }
    };
    const worker = async () => {
      while (queue.length && !disconnected) {
        const asset = queue.shift();
        const members = doc.files.filter(f => f.asset === asset.id);
        if (!(await fsp.stat(rv.sourceRoot).then(s => s.isDirectory(), () => false))) { disconnected = true; break; }
        const quick = await deps.eligibility.recheck({ sourceRoot: rv.sourceRoot, files: members.map(m => rv.byPath.get(m.path) || { path: m.path }), evidence, io: eligibilityIo() }).catch(() => ({ ok: false }));
        if (!quick.ok) {
          const fresh = await deps.eligibility.assess({ sourceRoot: rv.sourceRoot, files: members.map(m => ({ path: m.path, size: m.size })), evidence, io: eligibilityIo() });
          const bad = fresh.files.find(r => !r.eligible);
          if (bad) { await keep(members, `Not verified at cleanup time: ${bad.reason}`); continue; }
        }
        for (const m of members) {
          m.state = 'trashing';
          jlog.append([_rec(m)]);
          let res;
          try {
            res = await gateFirst(() => deps.trash.trashFile(m.path, cap, undefined, {
              fingerprint: m.fp,
              // A same-name entry already in the Trash: its candidates are made durable before the move, to tell the new one apart.
              beforeTrash: async (cands) => { if (cands && cands.length) { m.trashBefore = cands; await jlog.append([_rec(m)], { sync: true }); } },
            }));
          } catch (err) {
            // Never assumed: where the file is now decides (on the card → failed; elsewhere → unconfirmed).
            const r = await _locateTrashed(m, cap, m.fp, [0]);
            res = r.state === 'trashed' ? { outcome: 'trashed', trashPath: r.trashPath }
              : r.state === 'not-removed' ? { outcome: 'not-removed', error: `The Trash request failed (${(err && err.code) || 'error'})` }
              : { outcome: 'unconfirmed', diag: { moveError: (err && err.code) || 'error' } };
          }
          if (res.outcome === 'trashed') { m.state = 'trashed'; m.trashPath = res.trashPath; m.verifiedBy = m.fp ? 'content' : 'name-size'; m.error = null; }
          else if (res.outcome === 'unconfirmed') { m.state = 'unconfirmed'; m.error = UNCONFIRMED_REASON; m.diag = res.diag || null; }
          else { m.state = 'failed'; m.error = res.error; }
          count(m);
          await jlog.append([_rec(m)]);
          sinceFlush++;
          await maybeFlush();
          emit('running');
          if (deps.testHooks && typeof deps.testHooks.crashAfterTrash === 'function') { await jlog.flush(); deps.testHooks.crashAfterTrash(doc.files.filter(f => f.state === 'trashed').length); }
          if (m.state !== 'trashed') {
            // The asset is now split (some files moved, this one not): stop this asset and say so.
            const rest = members.filter(x => x.state === 'planned');
            if (rest.length) await keep(rest, `Kept: ${path.basename(m.path)} could not be ${m.state === 'unconfirmed' ? 'confirmed in the Trash' : 'moved'}`);
            for (const g of members.filter(x => x.state === 'trashed')) { g.partialAsset = true; jlog.append([_rec(g)]); }
            break;
          }
        }
      }
    };
    const workers = Math.max(1, Math.min(Number(deps.trashWorkers) || TRASH_WORKERS, 8));
    // Every worker finishes before the run ends (lock, journal and the card's busy state are released only after the
    // last move). On an error the other workers stop taking new assets; the first error is raised afterwards.
    let firstError = null;
    const guarded = async () => { try { await worker(); } catch (err) { if (!firstError) firstError = err; queue.length = 0; } };
    await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, guarded));
    if (firstError) throw firstError;
    if (disconnected) await keep(doc.files.filter(x => x.state === 'planned'), 'The source was disconnected');
    await maybeFlush(true);
  }

  /**
   * Delete Permanently — unchanged in what it proves: every asset is re-verified IN FULL (both sides hashed again,
   * io.full) right before it is deleted, and every intent and outcome is flushed before the next unlink.
   */
  async function _runDelete(rv, doc, evidence, jlog, { count, keep, emit }) {
    // An asset whose archive copy still has metadata pending goes to the back of the line (at most MAX_DEFERRALS
    // times, never waited on); still pending at its last turn → kept, with the reason.
    const queue = rv.assets.map(asset => ({ asset, deferred: 0 }));
    while (queue.length) {
      const { asset, deferred } = queue.shift();
      const members = doc.files.filter(f => f.asset === asset.id);
      if (!(await fsp.stat(rv.sourceRoot).then(s => s.isDirectory(), () => false))) {
        await keep(doc.files.filter(x => x.state === 'planned'), 'The source was disconnected', { sync: true });
        break;
      }
      // Pin each file's identity BEFORE it is hashed; the unlink is refused unless the file is still exactly that one.
      const pinned = new Map(await Promise.all(members.map(async m => [m.path, await fsp.lstat(m.path).catch(() => null)])));
      const fresh0 = await deps.evidence.forSource(deps.userData, rv.sourceRoot).catch(() => evidence);
      if (members.some(m => _metadataPending(m.dest))) {
        if (deferred < MAX_DEFERRALS && queue.length) { queue.push({ asset, deferred: deferred + 1 }); continue; }
        await keep(members, METADATA_PENDING_REASON, { sync: true });
        continue;
      }
      const fresh = await deps.eligibility.assess({ sourceRoot: rv.sourceRoot, files: members.map(m => ({ path: m.path, size: m.size })), evidence: fresh0, io: { ...eligibilityIo(), full: true } });
      const bad = fresh.files.find(r => !r.eligible);
      if (bad) { await keep(members, `Not verified at cleanup time: ${bad.reason}`, { sync: true }); continue; }
      await _deleteAsset(rv, members, fresh, pinned, jlog, doc, count, emit);
    }
  }

  /** "Check again": looks for a finished run's unconfirmed files (by content) on the card and in its Trash. Never moves anything. */
  async function checkAgain(runId) {
    if (running) return { ok: false, blockers: ['A cleanup is running.'] };
    const file = path.join(doneDir, `${String(runId || '').replace(/[^A-Za-z0-9._-]/g, '')}.json`);
    let doc;
    try { doc = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return { ok: false, blockers: ['That cleanup is no longer recorded.'] }; }
    if (!doc || doc.schema !== SCHEMA) return { ok: false, blockers: ['That cleanup is no longer recorded.'] };
    const cap = doc.capability ? { ...doc.capability } : null;
    const evidenceCache = new Map();
    let changed = 0;
    // An RC.15 record (journal version 1) called the same uncertainty "needs attention" for a Move to Trash file that
    // left the source — it is looked for the same way. A Delete Permanently file is never "found" here.
    const isUncertain = (f) => f.state === 'unconfirmed' || ((doc.method || 'trash') === 'trash' && f.state === 'needs-attention' && !f.evidence);
    for (const f of doc.files) {
      if (!isUncertain(f)) continue;
      const r = await _locateTrashed(f, cap, await _fpFor(f, evidenceCache, doc.source && doc.source.root), [0, 300]);
      if (r.state === 'trashed') { f.state = 'trashed'; f.trashPath = r.trashPath; f.verifiedBy = r.verifiedBy; f.error = null; f.confirmedLate = true; changed++; }
      else if (r.state === 'not-removed') { f.state = 'not-removed'; f.error = 'Back on the card (put back from the Trash?) — left untouched'; changed++; }
    }
    doc.summary = _summary(doc.files);
    doc.checkedAgainAt = new Date().toISOString();
    if (changed) await _writeJson(file, doc);
    return { ok: true, id: doc.id, method: doc.method || 'trash', summary: doc.summary, changed,
      files: doc.files.map(f => ({ rel: doc.source && doc.source.root ? path.relative(doc.source.root, f.path) : path.basename(f.path), state: f.state, error: f.error || null, size: f.size })) };
  }

  /**
   * Permanently deletes ONE verified asset's files, one by one. Each file: last checks → journal the intent
   * with its evidence (durable) → unlink → confirm it is gone → journal the outcome. Stops the asset at the
   * first file that cannot be deleted (the rest stay on the card).
   */
  async function _deleteAsset(rv, members, fresh, pinned, jlog, doc, count, emit) {
    const byPath = new Map(fresh.files.map(r => [r.path, r]));
    const keepAll = async (list, reasonFor) => {
      for (const k of list) { k.state = 'not-removed'; k.error = reasonFor(k); count(k); }
      await jlog.append(list.map(_rec), { sync: true });
      emit('running');
    };
    // 1. Every file of the asset passes the last checks (archive copy flushed to stable storage) — or none is deleted.
    for (const m of members) {
      const refusal = await _deleteRefusal(rv, m, byPath.get(path.resolve(m.path)), pinned && pinned.get(m.path), { flushCopy: true });
      if (refusal) { await keepAll(members, k => (k === m ? `Kept: ${refusal}` : `Kept with ${path.basename(m.path)}: ${refusal}`)); return; }
    }
    // 2. ONE durable journal append: intent + verification evidence (identity pinned before hashing, the verified
    //    content hash, the archive copy's identity) for the whole asset, before anything irreversible happens.
    for (const m of members) {
      const fr = byPath.get(path.resolve(m.path));
      const pin = pinned.get(m.path);
      m.evidence = { verified: fr.verified, hash: fr.hash || null, dest: fr.dest, destId: fr.destId || null, size: pin.size, ino: pin.ino, dev: pin.dev, mtimeMs: Math.round(pin.mtimeMs), at: new Date().toISOString() };
      m.dest = fr.dest;
      m.state = 'deleting';
    }
    await jlog.append(members.map(_rec), { sync: true });   // throws → nothing is deleted (recovery finds every file still there)
    // 3. Each file: re-checked immediately before its unlink, then confirmed gone; its outcome is durable before the next.
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const refusal = await _deleteRefusal(rv, m, byPath.get(path.resolve(m.path)), pinned && pinned.get(m.path));
      if (refusal) {
        if (i > 0) for (const g of members.slice(0, i)) { g.partialAsset = true; jlog.append([_rec(g)]); }
        await keepAll(members.slice(i), k => (k === m ? `Kept: ${refusal}` : `Kept with ${path.basename(m.path)}: ${refusal}`));
        return;
      }
      try {
        await fsp.unlink(m.path);
        const still = await fsp.lstat(m.path).catch(err => (err.code === 'ENOENT' ? null : err));
        if (still) throw new Error('The file is still on the card after deletion');
        m.state = 'deleted'; m.error = null;
      } catch (err) {
        const st = await fsp.lstat(m.path).catch(() => null);
        if (st) { m.state = 'failed'; m.error = `Could not delete: ${err.code || 'error'}`; }
        else { m.state = 'needs-attention'; m.error = 'Deletion reported an error but the file is gone — check the card'; }
      }
      count(m);
      await jlog.append([_rec(m)], { sync: true });
      emit('running');
      if (deps.testHooks && typeof deps.testHooks.crashAfterDelete === 'function') deps.testHooks.crashAfterDelete(doc.files.filter(f => f.state === 'deleted').length);
      if (m.state !== 'deleted') {
        for (const g of members.slice(0, i)) { g.partialAsset = true; jlog.append([_rec(g)]); }
        if (i + 1 < members.length) await keepAll(members.slice(i + 1), () => `Kept: ${path.basename(m.path)} could not be deleted`);
        else await jlog.flush();
        return;
      }
    }
  }

  /** The most recent finished/reconciled runs (audit). */
  async function history(limit = 20) {
    let names = [];
    try { names = (await fsp.readdir(doneDir)).filter(n => n.endsWith('.json')).sort().reverse().slice(0, limit); } catch { return []; }
    const out = [];
    for (const n of names) {
      try { const d = JSON.parse(await fsp.readFile(path.join(doneDir, n), 'utf8')); out.push({ id: d.id, state: d.state, startedAt: d.startedAt, finishedAt: d.finishedAt || d.reconciledAt, summary: d.summary }); } catch { /* skip */ }
    }
    return out;
  }

  return { review, run, recover, checkAgain, history, scopeRefusal, canonicalOf, get running() { return running; } };
}

module.exports = { createSourceCleanupService, SCHEMA };

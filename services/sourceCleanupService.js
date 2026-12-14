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
  const eligibilityIo = () => ({ ...deps.io, canonicalOf, writing: undefined });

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
  async function _openJournals() {
    let names = [];
    try { names = (await fsp.readdir(journalDir)).filter(n => n.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const n of names) {
      try { out.push({ file: path.join(journalDir, n), doc: JSON.parse(await fsp.readFile(path.join(journalDir, n), 'utf8')) }); }
      catch { out.push({ file: path.join(journalDir, n), doc: null }); }
    }
    return out;
  }

  async function _finish(file, doc) {
    await _writeJson(file, doc);
    await fsp.mkdir(doneDir, { recursive: true });
    await fsp.rename(file, path.join(doneDir, path.basename(file)));
    try {
      const old = (await fsp.readdir(doneDir)).filter(n => n.endsWith('.json')).sort();
      for (const n of old.slice(0, Math.max(0, old.length - DONE_KEEP))) await fsp.unlink(path.join(doneDir, n)).catch(() => {});
    } catch { /* keep */ }
  }

  /** Reconciles every unfinished run from the real source/Trash state. Never trashes anything. */
  async function recover() {
    if (running) return [];
    const reports = [];
    for (const { file, doc } of await _openJournals()) {
      if (!doc || doc.schema !== SCHEMA) { reports.push({ id: path.basename(file), state: 'unreadable' }); continue; }
      let cap = doc.capability || null;
      for (const f of doc.files) {
        if (f.state === 'trashed' || f.state === 'deleted' || f.state === 'not-removed' || f.state === 'needs-attention') continue;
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
        if (f.state !== 'trashing') {
          // never started — but never assumed: a file no longer on the source is put to the operator
          const st = await fsp.lstat(f.path).catch(() => null);
          if (st && st.isFile()) { f.state = 'not-removed'; f.error = 'Not started before the interruption'; }
          else { f.state = 'needs-attention'; f.error = 'Not on the source after the interruption, and not recorded as removed — check the card and the Trash'; }
          continue;
        }
        const where = await deps.trash.locate(f.path, f.size, f.trashBefore || [], cap).catch(() => ({ where: 'unknown' }));
        if (where.where === 'source') { f.state = 'not-removed'; f.error = 'Still on the source after the interruption (left untouched)'; }
        else if (where.where === 'trash') { f.state = 'trashed'; f.trashPath = where.trashPath; f.recovered = true; }
        else { f.state = 'needs-attention'; f.error = 'Not on the source and not found in the Trash (card removed?) — check the Trash and the card'; }
      }
      doc.state = 'reconciled';
      doc.reconciledAt = new Date().toISOString();
      doc.summary = _summary(doc.files);
      await _finish(file, doc);
      log(`[source-cleanup] interrupted run reconciled: ${doc.summary.trashed} trashed, ${doc.summary.notRemoved} not removed, ${doc.summary.attention} need attention`);
      reports.push({ id: doc.id, state: 'reconciled', summary: doc.summary, startedAt: doc.startedAt });
    }
    return reports;
  }

  function _summary(files) {
    const s = { trashed: 0, deleted: 0, notRemoved: 0, attention: 0, bytes: 0 };
    for (const f of files) {
      if (f.state === 'trashed') { s.trashed++; s.bytes += f.size || 0; }
      else if (f.state === 'deleted') { s.deleted++; s.bytes += f.size || 0; }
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
    // The card is in use until the last Trash move is journaled: Eject Card refuses meanwhile.
    const ioToken = deps.sourceIo ? deps.sourceIo.begin('cleanup', rv.sourceRoot) : 0;
    const id = `sc-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const file = path.join(journalDir, `${id}.json`);
    const doc = {
      schema: SCHEMA, version: 1, id, state: 'running', method, startedAt: new Date().toISOString(), pid: process.pid,
      source: { root: rv.sourceRoot }, capability: { platform: cap.platform, trashDir: cap.trashDir, volume: cap.volume, fsType: cap.fsType },
      files: [],
    };
    for (const asset of rv.assets) for (const p of asset.files) {
      const f = rv.byPath.get(p) || { path: p, size: 0 };
      doc.files.push({ asset: asset.id, path: p, size: f.size, dest: f.dest || null, verified: f.verified || null, batchId: f.batchId || null, state: 'planned' });
    }
    const total = doc.files.length;
    let done = 0, trashedCount = 0;
    const emit = (status) => { if (onProgress) { try { onProgress({ id, done, total, trashed: trashedCount, status }); } catch { /* observer */ } } };
    try {
      await _writeJson(file, doc);
      emit('verifying');
      // Delete Permanently: an asset whose archive copy still has metadata pending goes to the back of the line (at
      // most MAX_DEFERRALS times, never waited on — cleanup never trails the metadata writer); still pending at its
      // last turn → kept, with the reason. Move to Trash is never held back by metadata.
      const queue = rv.assets.map(asset => ({ asset, deferred: 0 }));
      while (queue.length) {
        const { asset, deferred } = queue.shift();
        const members = doc.files.filter(f => f.asset === asset.id);
        const rootOk = await fsp.stat(rv.sourceRoot).then(s => s.isDirectory(), () => false);
        if (!rootOk) {
          for (const m of doc.files.filter(x => x.state === 'planned')) { m.state = 'not-removed'; m.error = 'The source was disconnected'; }
          break;
        }
        // Delete Permanently: pin each file's identity BEFORE it is hashed; the unlink is refused unless the
        // file is still exactly that one (inode, size, modification time) — so what is deleted is what was verified.
        const pinned = method === 'delete' ? new Map(await Promise.all(members.map(async m => [m.path, await fsp.lstat(m.path).catch(() => null)]))) : null;
        // Re-verify the whole asset now — never trust the review's result for a card that may have changed.
        const evidence = await deps.evidence.forSource(deps.userData, rv.sourceRoot);
        if (method === 'delete' && members.some(m => _metadataPending(m.dest))) {
          if (deferred < MAX_DEFERRALS && queue.length) { queue.push({ asset, deferred: deferred + 1 }); continue; }
          for (const m of members) { m.state = 'not-removed'; m.error = METADATA_PENDING_REASON; }
          done += members.length; emit('running');
          await _writeJson(file, doc);
          continue;
        }
        const fresh = await deps.eligibility.assess({ sourceRoot: rv.sourceRoot, files: members.map(m => ({ path: m.path, size: m.size })), evidence, io: eligibilityIo() });
        const bad = fresh.files.find(r => !r.eligible);
        if (bad) {
          for (const m of members) { m.state = 'not-removed'; m.error = `Not verified at cleanup time: ${bad.reason}`; }
          done += members.length; emit('running');
          await _writeJson(file, doc);
          continue;
        }
        if (method === 'delete') {
          await _deleteAsset(rv, members, fresh, pinned, file, doc, () => { done++; emit('running'); }, () => { trashedCount++; });
          continue;
        }
        for (const m of members) {
          m.state = 'trashing';
          const res = await deps.trash.trashFile(m.path, cap, undefined, { beforeTrash: async (cands) => { m.trashBefore = cands; await _writeJson(file, doc); } });
          if (res.outcome === 'trashed') { m.state = 'trashed'; m.trashPath = res.trashPath; trashedCount++; }
          else { m.state = res.outcome; m.error = res.error; }
          done++;
          await _writeJson(file, doc);
          emit('running');
          if (deps.testHooks && typeof deps.testHooks.crashAfterTrash === 'function') deps.testHooks.crashAfterTrash(trashedCount);
          if (res.outcome !== 'trashed') {
            // The asset is now split (some files trashed, this one not): stop this asset and say so.
            for (const rest of members.filter(x => x.state === 'planned')) { rest.state = 'not-removed'; rest.error = `Kept: ${path.basename(m.path)} could not be moved (${res.error})`; done++; }
            const gone = members.filter(x => x.state === 'trashed');
            if (gone.length) for (const g of gone) g.partialAsset = true;
            break;
          }
        }
      }
      doc.state = 'done';
      doc.finishedAt = new Date().toISOString();
      doc.summary = _summary(doc.files);
      await _finish(file, doc);
      emit('done');
      log(`[source-cleanup] ${method === 'delete' ? `${doc.summary.deleted} file(s) permanently deleted` : `${doc.summary.trashed} file(s) moved to the Trash`}, ${doc.summary.notRemoved} not removed, ${doc.summary.attention} need attention`);
      return { ok: true, id, method, summary: doc.summary, files: doc.files.map(f => ({ rel: path.relative(rv.sourceRoot, f.path), state: f.state, error: f.error || null, trashPath: f.trashPath || null, partialAsset: !!f.partialAsset, size: f.size })) };
    } finally {
      running = null;
      if (deps.sourceIo) deps.sourceIo.end(ioToken);
      await _unlock();
    }
  }

  /**
   * Permanently deletes ONE verified asset's files, one by one. Each file: last checks → journal the intent
   * with its evidence (durable) → unlink → confirm it is gone → journal the outcome. Stops the asset at the
   * first file that cannot be deleted (the rest stay on the card).
   */
  async function _deleteAsset(rv, members, fresh, pinned, file, doc, onDone, onDeleted) {
    const byPath = new Map(fresh.files.map(r => [r.path, r]));
    // 1. Every file of the asset passes the last checks (archive copy flushed to stable storage) — or none is deleted.
    for (const m of members) {
      const refusal = await _deleteRefusal(rv, m, byPath.get(path.resolve(m.path)), pinned && pinned.get(m.path), { flushCopy: true });
      if (refusal) {
        for (const k of members) { k.state = 'not-removed'; k.error = k === m ? `Kept: ${refusal}` : `Kept with ${path.basename(m.path)}: ${refusal}`; onDone(); }
        await _writeJson(file, doc);
        return;
      }
    }
    // 2. ONE durable journal write: intent + verification evidence (identity pinned before hashing, the verified
    //    content hash, the archive copy's identity) for the whole asset, before anything irreversible happens.
    for (const m of members) {
      const fr = byPath.get(path.resolve(m.path));
      const pin = pinned.get(m.path);
      m.evidence = { verified: fr.verified, hash: fr.hash || null, dest: fr.dest, destId: fr.destId || null, size: pin.size, ino: pin.ino, dev: pin.dev, mtimeMs: Math.round(pin.mtimeMs), at: new Date().toISOString() };
      m.dest = fr.dest;
      m.state = 'deleting';
    }
    await _writeJson(file, doc);           // throws → nothing is deleted (recovery finds every file still there)
    // 3. Each file: re-checked immediately before its unlink, then confirmed gone.
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const refusal = await _deleteRefusal(rv, m, byPath.get(path.resolve(m.path)), pinned && pinned.get(m.path));
      if (refusal) {
        for (const k of members.slice(i)) { k.state = 'not-removed'; k.error = k === m ? `Kept: ${refusal}` : `Kept with ${path.basename(m.path)}: ${refusal}`; onDone(); }
        if (i > 0) for (const g of members.slice(0, i)) g.partialAsset = true;
        await _writeJson(file, doc);
        return;
      }
      try {
        await fsp.unlink(m.path);
        const still = await fsp.lstat(m.path).catch(err => (err.code === 'ENOENT' ? null : err));
        if (still) throw new Error('The file is still on the card after deletion');
        m.state = 'deleted';
        onDeleted();
      } catch (err) {
        const st = await fsp.lstat(m.path).catch(() => null);
        if (st) { m.state = 'not-removed'; m.error = `Could not delete: ${err.code || 'error'}`; }
        else { m.state = 'needs-attention'; m.error = 'Deletion reported an error but the file is gone — check the card'; }
      }
      onDone();
      await _writeJson(file, doc);         // this file's outcome, durable before the next unlink
      if (deps.testHooks && typeof deps.testHooks.crashAfterDelete === 'function') deps.testHooks.crashAfterDelete(doc.files.filter(f => f.state === 'deleted').length);
      if (m.state !== 'deleted') {
        for (const rest of members.slice(i + 1)) { rest.state = 'not-removed'; rest.error = `Kept: ${path.basename(m.path)} could not be deleted`; onDone(); }
        for (const g of members.slice(0, i)) g.partialAsset = true;
        await _writeJson(file, doc);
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

  return { review, run, recover, history, scopeRefusal, canonicalOf, get running() { return running; } };
}

module.exports = { createSourceCleanupService, SCHEMA };

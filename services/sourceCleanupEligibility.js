/**
 * sourceCleanupEligibility.js — which source files EQI-4 Source Cleanup may move to the Trash
 * (AI-FEAT-064). Read-only: it reads files and hashes, never changes anything.
 *
 * A file is eligible only when ALL of these hold (each failure is a stated reason):
 *   1. it is a regular file inside the selected source (after resolving links);
 *   2. a committed import recorded it (services/sourceCleanupEvidence.js) — never the name+size index;
 *   3. it is unchanged since that import (size, modification time and the first/last-64 KB fingerprint);
 *   4. its canonical archive copy is known: the verified destination for Direct Archive; for Local First,
 *      the synced ARCHIVE copy (routed like sync does) — an unsynced staging copy never qualifies;
 *   5. that copy exists and is a different physical file;
 *   6. its content matches the source now: identical bytes (SHA-256), or — when AutoIngest wrote metadata
 *      into the copy — identical image data (ExifTool ImageDataHash, metadata excluded).
 * Pending destination metadata does NOT exclude a file (RC.14 hotfix): metadata is written to the archive copy,
 * never to the card. A RAW's metadata goes to its .xmp sidecar (the RAW's bytes never change); a photo/video
 * is rewritten by ExifTool as a temporary file renamed over the copy (the copy is replaced whole, never edited in
 * place). So the copy is verified like any other and trusted only if its identity (inode, size, modification time)
 * is the same before and after it was hashed (a stable read; a copy replaced mid-hash is hashed again).
 * Only when the caller supplies io.writing is a write IN FLIGHT on that very copy waited out first (bounded);
 * Source Cleanup does not (sourceCleanupService.js decides per method what pending metadata means).
 * RC.15.1: when the archive copy was hashed in the background after the import (sourceCleanupPreverify.js) and is
 * still exactly that file, only the card file is read and compared with that hash (io.full disables this — Delete
 * Permanently). RC.16 correction: when the import also recorded the card file's own SHA-256 (taken right after its
 * copy), Move to Trash does not re-read the card at all — only the archive copy, and not even that when it was
 * pre-verified with the same hash. recheck() is the fast revalidation Move to Trash uses right before each asset is moved.
 * Files are judged per ASSET (same folder + same base name: RAW + JPEG + XMP sidecar, or a video): an
 * asset is cleaned only when every one of its files on the source is eligible, so a RAW is never removed
 * while its JPEG or sidecar stays behind unverified.
 */

'use strict';

const path = require('path');

const SIDECAR_EXTS = new Set(['.xmp']);
const CONCURRENCY = 3;
/** Waiting for a metadata write in flight on the archive copy (one file: normally well under a second). */
const WRITE_WAIT_MS = 30000;
const WRITE_POLL_MS = 100;
/** Hash attempts while the archive copy keeps changing under the read. */
const STABLE_READ_ATTEMPTS = 3;
const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _same = (a, b) => !!a && !!b && a.ino === b.ino && a.size === b.size && Math.round(a.mtimeMs) === Math.round(b.mtimeMs);

/** Asset key: folder + base name, case-insensitive. */
function assetKey(p) {
  const dir = path.dirname(p);
  const base = path.basename(p, path.extname(p));
  return `${dir.toLowerCase()}${path.sep}${base.toLowerCase()}`;
}

function under(root, p) {
  const r = path.resolve(root);
  const q = path.resolve(p);
  return q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * @param {object} args
 * @param {string} args.sourceRoot
 * @param {Array<{ path: string, size?: number }>} args.files  every media/sidecar file now on the source
 * @param {Map<string, object>} args.evidence  sourceCleanupEvidence.forSource()
 * @param {object} args.io  { realpath, stat, sha256, imageHash, fingerprint, canonicalOf(entry) → { path } | { reason },
 *                            writing?(archivePath) → true while a metadata write is IN FLIGHT on that copy (not queued),
 *                            sleep?(ms) }
 * @param {(p: {done:number,total:number}) => void} [args.onProgress]
 * @returns {Promise<{ files: object[], assets: object[], eligible: object[], excluded: object[], unimported: object[] }>}
 */
async function assess({ sourceRoot, files, evidence, io, onProgress }) {
  const realRoot = await io.realpath(sourceRoot);
  const list = (files || []).filter(f => f && typeof f.path === 'string');
  const results = new Array(list.length);
  let next = 0, done = 0;
  const one = async (f) => {
    const p = path.resolve(f.path);
    const r = { path: p, name: path.basename(p), size: f.size || 0, eligible: false, reason: null, imported: false, verified: null, dest: null };
    const ev = evidence.get(p);
    if (!ev) { r.reason = 'Not imported from this source by AutoIngest'; return r; }
    r.imported = true;
    r.batchId = ev.batchId; r.importMode = ev.importMode;
    let real;
    try { real = await io.realpath(p); } catch { r.reason = 'File no longer on the source'; return r; }
    if (!under(realRoot, real)) { r.reason = 'Outside the selected source'; return r; }
    let st;
    try { st = await io.stat(real); } catch { r.reason = 'Cannot read the file'; return r; }
    if (!st.isFile()) { r.reason = 'Not a regular file'; return r; }
    r.size = st.size;
    const id = ev.src_id || {};
    if (st.size !== ev.size || (id.mtimeMs && Math.abs(Math.round(st.mtimeMs) - id.mtimeMs) > 2000)) { r.reason = 'Changed on the source since it was imported'; return r; }
    if (!ev.src_fp) { r.reason = 'No source fingerprint was recorded at import'; return r; }
    try { if ((await io.fingerprint(real)) !== ev.src_fp) { r.reason = 'Changed on the source since it was imported'; return r; } }
    catch { r.reason = 'Cannot read the file'; return r; }
    const canon = await io.canonicalOf(ev).catch(err => ({ reason: err.message }));
    if (!canon || !canon.path) { r.reason = (canon && canon.reason) || 'Archive copy unknown'; return r; }
    r.dest = canon.path;
    let dst;
    try { dst = await io.stat(canon.path); } catch { r.reason = canon.missingReason || 'Archive copy not found (archive unavailable?)'; return r; }
    if (!dst.isFile()) { r.reason = 'Archive copy is not a file'; return r; }
    if (dst.dev === st.dev && dst.ino === st.ino) { r.reason = 'Source and archive copy are the same file'; return r; }
    if (under(realRoot, canon.path)) { r.reason = 'Archive copy is inside the source'; return r; }
    // Queued destination metadata does not matter; a write IN FLIGHT on this very copy is waited out (bounded)
    // only when the caller asks (io.writing).
    if (io.writing && io.writing(canon.path)) {
      const sleep = io.sleep || _sleep;
      const until = Date.now() + (Number.isFinite(io.writeWaitMs) ? io.writeWaitMs : WRITE_WAIT_MS);
      while (io.writing(canon.path) && Date.now() < until) await sleep(WRITE_POLL_MS);
      if (io.writing(canon.path)) { r.reason = 'Its archive copy is being written right now — try again in a moment'; return r; }
    }
    // Content: identical bytes, or — the copy's metadata was written by AutoIngest — identical image data.
    // Stable read: the copy must be the same file (inode, size, modification time) before and after hashing.
    const ext = path.extname(p).toLowerCase();
    // RC.15.1 — archive pre-verified in the background after the import (sourceCleanupPreverify.js): compare the card
    // file's own SHA-256 with the recorded hash of the archive copy, trusted ONLY while the copy still has exactly
    // the identity it had when it was hashed (and has it again after the card file was read). Not for io.full
    // (Delete Permanently re-reads both sides), and anything that does not match falls through to the full check.
    const pv = ev.dest_verified;
    // RC.16 correction — the card file's own SHA-256 was taken during the import (sourceCleanupEvidence
    // .hashForEvidence, kept only while the file is exactly what was hashed), and the card file is unchanged since
    // (size, modification time and first/last-64 KB fingerprint, checked above). So the card is NOT read again:
    //   (a) the archive copy was pre-verified in the background with that same hash and is still exactly that file
    //       (path, inode, size, modification time — before and after) → no full read at all;
    //   (b) otherwise its archive copy alone is hashed (a stable read) and compared with the import hash.
    // Anything else (a copy rewritten by metadata, a mismatch) falls through to the full check below. Never for
    // io.full (Delete Permanently re-reads both sides).
    const srcSha = !io.full && typeof ev.src_sha256 === 'string' ? ev.src_sha256 : null;
    if (srcSha && path.resolve(canon.path) === path.resolve(ev.dest)) {
      try {
        if (pv && pv.sha256 === srcSha && pv.id && _same(dst, pv.id)) {
          const again = await io.stat(canon.path);
          if (_same(again, pv.id)) {
            r.eligible = true; r.verified = 'sha256'; r.via = 'import-hash+archive-preverified'; r.hash = srcSha;
            r.destId = { ino: again.ino, size: again.size, mtimeMs: again.mtimeMs };
            return r;
          }
        } else if (dst.size === ev.size && !(pv && pv.sha256 && pv.id && _same(dst, pv.id))) {
          // (an archive copy pre-verified with a DIFFERENT hash is already known to differ: not read again here)
          const b = await io.sha256(canon.path);
          const again = await io.stat(canon.path);
          if (b === srcSha && _same(dst, again)) {
            r.eligible = true; r.verified = 'sha256'; r.via = 'import-hash'; r.hash = srcSha;
            r.destId = { ino: again.ino, size: again.size, mtimeMs: again.mtimeMs };
            return r;
          }
        }
      } catch { /* fall through to the full check */ }
    }
    if (!srcSha && !io.full && pv && pv.sha256 && pv.id && path.resolve(canon.path) === path.resolve(ev.dest) && _same(dst, pv.id)) {
      try {
        const a = await io.sha256(real);
        const again = await io.stat(canon.path);
        if (a && a === pv.sha256 && _same(again, pv.id)) {
          r.eligible = true; r.verified = 'sha256'; r.via = 'archive-preverified'; r.hash = a;
          r.destId = { ino: again.ino, size: again.size, mtimeMs: again.mtimeMs };
          return r;
        }
      } catch { /* fall through to the full check */ }
    }
    for (let attempt = 1; ; attempt++) {
      let before, after, verdict = null;
      try {
        before = await io.stat(canon.path);
        if (before.size === st.size) {
          // With the import hash (Move to Trash, card unchanged) the card is not hashed again, and an archive copy
          // pre-verified as this very file (same identity) is not either: the known digests are compared.
          const knownB = !io.full && pv && pv.sha256 && pv.id && path.resolve(canon.path) === path.resolve(ev.dest) && _same(before, pv.id) ? pv.sha256 : null;
          const [a, b] = await Promise.all([srcSha || io.sha256(real), knownB || io.sha256(canon.path)]);
          if (a && a === b) verdict = { verified: 'sha256', hash: a };
        }
        if (!verdict && !SIDECAR_EXTS.has(ext)) {
          const [a, b] = await Promise.all([io.imageHash(real), io.imageHash(canon.path)]);
          if (a && a === b) verdict = { verified: 'image-data', hash: a };
        }
        after = await io.stat(canon.path);
      } catch { r.reason = 'Could not verify against the archive copy'; return r; }
      if (_same(before, after)) {
        if (!verdict) { r.reason = 'Archive copy differs from the source file'; return r; }
        r.eligible = true; r.verified = verdict.verified; r.hash = verdict.hash;
        r.destId = { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs };
        return r;
      }
      if (attempt >= STABLE_READ_ATTEMPTS) { r.reason = 'Its archive copy kept changing while it was verified — try again in a moment'; return r; }
      await (io.sleep || _sleep)(WRITE_POLL_MS * attempt);
    }
  };
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      results[i] = await one(list[i]);
      done++;
      if (onProgress) { try { onProgress({ done, total: list.length }); } catch { /* observer */ } }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));

  // Per asset: all-or-nothing.
  const byAsset = new Map();
  for (const r of results) {
    const k = assetKey(r.path);
    if (!byAsset.has(k)) byAsset.set(k, []);
    byAsset.get(k).push(r);
  }
  const assets = [];
  for (const [key, members] of byAsset) {
    const blocking = members.filter(m => !m.eligible);
    const ok = blocking.length === 0;
    if (!ok && blocking.length < members.length) {
      for (const m of members) if (m.eligible) { m.eligible = false; m.reason = `Kept with ${blocking[0].name}: ${blocking[0].reason}`; m.heldByPair = true; }
    }
    assets.push({ id: key, eligible: ok, files: members.map(m => m.path), bytes: members.reduce((s, m) => s + (m.size || 0), 0), names: members.map(m => m.name) });
  }
  return {
    files: results,
    assets,
    eligible: results.filter(r => r.eligible),
    excluded: results.filter(r => !r.eligible && r.imported),
    unimported: results.filter(r => !r.imported),
  };
}

/**
 * Move to Trash, immediately before each asset is moved (RC.15.1): a FAST revalidation of what the review just
 * verified in full, instead of hashing every file again. Each file must still be the same regular file inside the
 * source (size and modification time as imported, first/last-64 KB fingerprint as imported) and its archive copy
 * must still be the very file that was verified (same path, inode, size, modification time). Anything else →
 * { ok: false } and the caller re-verifies the asset in full. Never used for Delete Permanently.
 * @param {{ sourceRoot: string, files: object[], evidence: Map, io: object }} args  files = the review's per-file
 *   results ({ path, size, dest, destId, verified })
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function recheck({ sourceRoot, files, evidence, io }) {
  const realRoot = await io.realpath(sourceRoot);
  for (const f of files) {
    const ev = evidence.get(path.resolve(f.path));
    if (!ev || !f.verified || !f.dest || !f.destId) return { ok: false, reason: 'not verified by the review' };
    let real;
    try { real = await io.realpath(f.path); } catch { return { ok: false, reason: 'File no longer on the source' }; }
    if (!under(realRoot, real)) return { ok: false, reason: 'Outside the selected source' };
    const st = await io.stat(real).catch(() => null);
    if (!st || !st.isFile()) return { ok: false, reason: 'Not a regular file' };
    const id = ev.src_id || {};
    if (st.size !== ev.size || st.size !== f.size || (id.mtimeMs && Math.abs(Math.round(st.mtimeMs) - id.mtimeMs) > 2000)) return { ok: false, reason: 'Changed on the source since it was imported' };
    try { if ((await io.fingerprint(real)) !== ev.src_fp) return { ok: false, reason: 'Changed on the source since it was imported' }; }
    catch { return { ok: false, reason: 'Cannot read the file' }; }
    const dst = await io.stat(f.dest).catch(() => null);
    if (!dst || !dst.isFile() || !_same(dst, f.destId)) return { ok: false, reason: 'Its archive copy changed since the review' };
    if (dst.dev === st.dev && dst.ino === st.ino) return { ok: false, reason: 'Source and archive copy are the same file' };
  }
  return { ok: true };
}

module.exports = { assess, recheck, assetKey, under, WRITE_WAIT_MS, STABLE_READ_ATTEMPTS };

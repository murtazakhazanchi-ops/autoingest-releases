'use strict';

/**
 * metadataQueueStore.js — durable manifest + append-only journal persistence for
 * exifService's metadata batches, under userData (never the archive root, which may
 * be offline/read-only/externally-mounted).
 *
 * Manifest: written once, atomically, before any file in the batch is processed.
 * Immutable thereafter — it is the frozen "what should happen" record.
 * Journal: append-only, one line per per-file status transition — the "what already
 * happened" record. Resume replays manifest + journal to compute current state
 * without ever rewriting a full-batch document on every status change.
 */

const fsp  = require('fs/promises');
const fs   = require('fs');
const path = require('path');

function queueDir() {
  // Test-only override so unit tests can run under plain Node (matching this repo's
  // other test/*.test.js files) without needing a real Electron runtime for app.getPath.
  if (process.env.AUTOINGEST_METADATA_QUEUE_DIR) return process.env.AUTOINGEST_METADATA_QUEUE_DIR;
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'metadata-queue');
}

function compactedDir() {
  return path.join(queueDir(), 'compacted');
}

function manifestPath(batchId) {
  return path.join(queueDir(), `${batchId}.manifest.json`);
}

function journalPath(batchId) {
  return path.join(queueDir(), `${batchId}.journal.jsonl`);
}

async function _ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

/**
 * Reads {type, createdAt} from an AutoIngest root marker file (archive-root.json /
 * transfer-root.json) — the same identity mechanism already used elsewhere in this
 * app so a changed mount path for the same physical archive doesn't defeat recovery.
 * Best-effort: returns null if the marker is missing or unreadable, never throws.
 */
async function readRootIdentity(markerPath) {
  try {
    const raw = await fsp.readFile(markerPath, 'utf8');
    const marker = JSON.parse(raw);
    return { type: marker.type || null, createdAt: marker.createdAt || null };
  } catch {
    return null;
  }
}

/**
 * Writes the batch manifest once, atomically. Throws if a manifest for this batchId
 * already exists — manifests are immutable, never overwritten.
 * @param {string} batchId
 * @param {object} manifestData
 */
async function writeManifestOnce(batchId, manifestData) {
  await _ensureDir(queueDir());
  const dest = manifestPath(batchId);
  try {
    await fsp.access(dest);
    return; // already written (e.g. a duplicate applyBatch call for the same batchId) — no-op, immutable.
  } catch { /* doesn't exist yet — proceed */ }

  // EQI-5: the manifest is the batch's recovery record — flushed before the rename and the folder flushed after,
  // so a power loss can never leave an empty or missing manifest behind a batch the app believed protected.
  const tmp = dest + '.tmp';
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(JSON.stringify(manifestData, null, 2), 'utf8');
    await fh.sync();
  } finally { await fh.close(); }
  await fsp.rename(tmp, dest);
  await _syncPath(queueDir(), { dir: true });
}

async function readManifest(batchId) {
  try {
    const raw = await fsp.readFile(manifestPath(batchId), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Appends one journal line. Small atomic append, never a full-document rewrite.
 * @param {string} batchId
 * @param {{dest:string, status:string, attempt?:number, error?:string|null}} entry
 */
async function appendJournalEntry(batchId, entry) {
  await _ensureDir(queueDir());
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
  await fsp.appendFile(journalPath(batchId), line, 'utf8');
}

/**
 * Reads and parses every journal line for a batch. Corrupt/unparseable lines are
 * quarantined (moved into a sibling .corrupt-lines file, logged) rather than
 * silently dropped or allowed to abort the whole read.
 * @param {string} batchId
 * @returns {Promise<Array<{ts:string, dest:string, status:string, attempt?:number, error?:string|null}>>}
 */
async function readJournal(batchId) {
  let raw;
  try {
    raw = await fsp.readFile(journalPath(batchId), 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split('\n').filter(l => l.trim().length > 0);
  const entries = [];
  const corrupt = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed.dest === 'string' && typeof parsed.status === 'string') {
        entries.push(parsed);
      } else {
        corrupt.push(line);
      }
    } catch {
      corrupt.push(line);
    }
  }
  if (corrupt.length > 0) {
    const quarantinePath = journalPath(batchId) + '.quarantine';
    try {
      await fsp.appendFile(
        quarantinePath,
        corrupt.map(l => JSON.stringify({ quarantinedAt: new Date().toISOString(), line: l })).join('\n') + '\n',
        'utf8'
      );
    } catch { /* best-effort — quarantine failure must not block reading the good entries */ }
    console.error(`[metadataQueueStore] Quarantined ${corrupt.length} corrupt journal line(s) for batch ${batchId}`);
  }
  return entries;
}

const NON_TERMINAL_STATUSES = new Set(['writing', 'queued']);

/**
 * Replays manifest + journal to compute the current per-file state. A file whose
 * last journal entry is non-terminal ('writing'/'queued') is normalized to
 * 'interrupted' — the apply engine's writes are idempotent and read-back-verified,
 * so resuming it is always a safe, verifiable no-op or a genuine completion, never
 * a duplicate write.
 * @param {object} manifest
 * @param {Array} journalEntries
 * @returns {Map<string, {status:string, lastEntry:object|null}>} keyed by dest path
 */
function computeFileStates(manifest, journalEntries) {
  const lastByDest = new Map();
  for (const entry of journalEntries) {
    const prior = lastByDest.get(entry.dest);
    if (!prior || entry.ts >= prior.ts) lastByDest.set(entry.dest, entry);
  }

  const states = new Map();
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  for (const f of files) {
    const last = lastByDest.get(f.dest) || null;
    if (!last) {
      states.set(f.dest, { status: 'interrupted', lastEntry: null });
    } else if (NON_TERMINAL_STATUSES.has(last.status)) {
      states.set(f.dest, { status: 'interrupted', lastEntry: last });
    } else {
      states.set(f.dest, { status: last.status, lastEntry: last });
    }
  }
  return states;
}

/**
 * Lists every batchId with an active (non-compacted) manifest in the queue dir.
 */
async function listActiveBatchIds() {
  await _ensureDir(queueDir());
  let entries;
  try {
    entries = await fsp.readdir(queueDir(), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(e => e.isFile() && e.name.endsWith('.manifest.json'))
    .map(e => e.name.slice(0, -'.manifest.json'.length));
}

/**
 * EQI-5: batches whose recovery record cannot be used — a manifest that is unreadable / not a manifest, or a
 * journal left without any manifest. They can never resume, so they must be REPORTED, not skipped in silence.
 * @returns {Promise<Array<{ batchId: string, kind: 'manifest-unreadable'|'manifest-missing', total: number }>>}
 */
async function listUnusableBatches({ isLive = () => false } = {}) {
  let names;
  try { names = await fsp.readdir(queueDir()); } catch { return []; }
  const manifests = new Set(names.filter(n => n.endsWith('.manifest.json')).map(n => n.slice(0, -'.manifest.json'.length)));
  const out = [];
  const journalTotal = async (batchId) => new Set((await readJournal(batchId)).map(e => e.dest)).size;
  for (const batchId of [...manifests].sort()) {
    if (isLive(batchId)) continue;
    const m = await readManifest(batchId);
    if (m && Array.isArray(m.files)) continue;
    out.push({ batchId, kind: 'manifest-unreadable', total: await journalTotal(batchId) });
  }
  for (const n of names.filter(x => x.endsWith('.journal.jsonl')).sort()) {
    const batchId = n.slice(0, -'.journal.jsonl'.length);
    if (manifests.has(batchId) || isLive(batchId)) continue;
    // compactBatch moves the manifest first: a journal whose manifest is already in compacted/ is a FINISHED batch
    // whose compaction was interrupted — complete the move, never report it.
    try {
      await fsp.access(path.join(compactedDir(), `${batchId}.manifest.json`));
      await fsp.rename(journalPath(batchId), path.join(compactedDir(), `${batchId}.journal.jsonl`)).catch(() => {});
      continue;
    } catch { /* no compacted manifest — the batch never had a usable recovery record */ }
    out.push({ batchId, kind: 'manifest-missing', total: await journalTotal(batchId) });
  }
  return out;
}

/**
 * EQI-5: reports an unusable batch through the durable unprotected-batch notice (the launch warning that asks for a
 * Metadata Audit), then moves its files aside (`unusable/`, kept for diagnosis) so later launches do not rescan them.
 * The marker is written FIRST — if moving the files fails, the batch is simply reported again next launch.
 */
async function quarantineUnusableBatch(batchId, info = {}) {
  await _writeMarker(batchId, { batchId, total: info.total || 0, eventId: null, at: new Date().toISOString(), outcome: 'unusable', reason: info.kind || 'manifest-unreadable' });
  const dir = path.join(queueDir(), 'unusable');
  await _ensureDir(dir);
  for (const src of [manifestPath(batchId), journalPath(batchId)]) {
    try { await fsp.rename(src, path.join(dir, path.basename(src))); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

/**
 * Moves a completed batch's manifest+journal out of the active queue directory.
 * Caller must only call this after the batch's final state is durably reflected
 * in the owning event's event.json metadata-status block — compacting first would
 * make an interrupted-after-compaction batch invisible to resume, silently losing
 * its outcome.
 */
async function compactBatch(batchId) {
  await _ensureDir(compactedDir());
  const moves = [
    [manifestPath(batchId), path.join(compactedDir(), `${batchId}.manifest.json`)],
    [journalPath(batchId), path.join(compactedDir(), `${batchId}.journal.jsonl`)],
  ];
  for (const [from, to] of moves) {
    try {
      await fsp.rename(from, to);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[metadataQueueStore] compact failed for ${from}:`, err.message);
    }
  }
}

// Retention window for compacted/ (already-durably-reflected batches — see
// compactBatch's own doc comment for the invariant that gates when a batch may be
// compacted at all). 90 days is a conservative default: no prior architecture in
// this codebase specifies a value, and this directory is never rescanned by any
// recovery/audit/repair path (confirmed — only listActiveBatchIds, which globs the
// top-level queue dir, not compacted/), so retention is purely a disk-growth
// concern, not a correctness one. Named here so it has exactly one definition.
const COMPACTED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Best-effort deletion of compacted batch files older than `retentionMs`. Scoped
 * exclusively to compactedDir() — never touches the active queue directory (where
 * listActiveBatchIds/readManifest/readJournal look for in-progress work) or anything
 * else under userData. Non-recursive (one flat readdir, files only) so it can never
 * wander into an unrelated userData subdirectory. Age is determined by each file's
 * own mtime rather than by parsing its content, so a malformed/corrupt compacted
 * file is still safely pruned by age instead of being skipped indefinitely because
 * it fails to parse. Never throws — every failure (missing directory, a single
 * file's stat/unlink failing) is caught, logged, and does not stop the rest of the
 * sweep or whatever called this.
 * @param {number} [retentionMs]
 * @returns {Promise<{scanned:number, deleted:number, failed:number}>}
 */
async function pruneCompactedBatches(retentionMs = COMPACTED_RETENTION_MS) {
  const dir = compactedDir();
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[metadataQueueStore] Failed to list compacted dir for pruning: ${err.message}`);
    return { scanned: 0, deleted: 0, failed: 0 };
  }

  const cutoff = Date.now() - retentionMs;
  let scanned = 0;
  let deleted = 0;
  let failed = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue; // bounded — never descends into a subdirectory.
    scanned++;
    const filePath = path.join(dir, entry.name);
    try {
      const st = await fsp.stat(filePath);
      if (st.mtimeMs < cutoff) {
        await fsp.unlink(filePath);
        deleted++;
      }
    } catch (err) {
      failed++;
      console.error(`[metadataQueueStore] Failed to prune compacted file ${filePath}: ${err.message}`);
    }
  }
  return { scanned, deleted, failed };
}

// A batch whose manifest could not be saved has no crash recovery. A small marker per such batch is kept
// until the batch finishes, so a quit or crash mid-batch is still reported at the next launch.
const BATCH_ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;
function unprotectedDir() {
  return path.join(queueDir(), 'unprotected');
}
function _markerPath(batchId) {
  if (!BATCH_ID_SHAPE.test(String(batchId)) || batchId === '.' || batchId === '..') throw Object.assign(new Error('invalid batch id'), { code: 'EINVAL' });
  return path.join(unprotectedDir(), `${batchId}.json`);
}
/** @param {string} batchId @param {{ total?: number, eventId?: string|null, at?: string }} info */
/**
 * Flushes a file's contents, or a directory's entries, to stable storage. On macOS, Node's fsync
 * (libuv) issues F_FULLFSYNC, falling back to F_BARRIERFSYNC and then plain fsync(2) on file
 * systems that do not support it — so the guarantee is only as strong as the volume allows.
 * Windows cannot open a directory for fsync; there the rename itself is the commit point.
 */
async function _syncPath(p, { dir = false } = {}) {
  if (dir && process.platform === 'win32') return;
  const fh = await fsp.open(p, 'r');
  try { await fh.sync(); } finally { await fh.close(); }
}

/**
 * Writes a marker durably: temporary file (flushed) → rename → containing folder flushed.
 * Only used when a batch's recovery record has already failed, so normal imports pay nothing.
 */
async function _writeMarker(batchId, data) {
  const dest = _markerPath(batchId);
  const dir = unprotectedDir();
  await _ensureDir(dir);
  const tmp = dest + '.tmp';
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(JSON.stringify(data), 'utf8');
    await fh.sync();
  } finally { await fh.close(); }
  await fsp.rename(tmp, dest);
  await _syncPath(dir, { dir: true });
}

/** A batch writing without its recovery record: reported at the next launch unless it finishes cleanly. */
async function markUnprotected(batchId, info = {}) {
  await _writeMarker(batchId, { batchId, total: info.total || 0, eventId: info.eventId || null, at: info.at || new Date().toISOString() });
}

/**
 * The batch finished but some files failed: they cannot be retried after a restart (no recovery
 * record), so the marker is kept — with the outcome — until the operator dismisses the notice.
 */
async function markUnprotectedFailed(batchId, info = {}) {
  await _writeMarker(batchId, { batchId, total: info.total || 0, eventId: info.eventId || null, at: info.at || new Date().toISOString(), outcome: 'failed', failed: info.failed || 0 });
}
async function clearUnprotected(batchId) {
  await fsp.rm(_markerPath(batchId), { force: true });
}
/** @returns {Promise<Array<{ batchId: string, total: number, eventId: string|null, at: string }>>} */
async function listUnprotected() {
  let names;
  try { names = await fsp.readdir(unprotectedDir()); } catch { return []; }
  const out = [];
  for (const n of names.filter(x => x.endsWith('.json')).sort()) {
    try {
      const m = JSON.parse(await fsp.readFile(path.join(unprotectedDir(), n), 'utf8'));
      if (m && BATCH_ID_SHAPE.test(String(m.batchId)) && `${m.batchId}.json` === n) out.push(m);
    } catch { /* unreadable marker: reported as an unknown batch below */ out.push({ batchId: n.slice(0, -5), total: 0, eventId: null, at: null }); }
  }
  return out;
}

module.exports = {
  markUnprotected,
  markUnprotectedFailed,
  clearUnprotected,
  listUnprotected,
  queueDir,
  readRootIdentity,
  writeManifestOnce,
  readManifest,
  listUnusableBatches,
  quarantineUnusableBatch,
  appendJournalEntry,
  readJournal,
  computeFileStates,
  listActiveBatchIds,
  compactBatch,
  compactedDir,
  COMPACTED_RETENTION_MS,
  pruneCompactedBatches,
};

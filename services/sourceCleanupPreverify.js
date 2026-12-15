/**
 * sourceCleanupPreverify.js — background archive pre-verification for EQI-4 Source Cleanup (RC.15.1).
 *
 * After an import commits, Source Cleanup needs proof that each archive copy holds the source's content. RC.15
 * produced that proof only when the operator opened Clean Up Source: every source file AND every archive copy was
 * read in full, while they waited (and again just before each move). This service moves the archive half of that
 * work to the background, straight after the import:
 *
 *   - it reads ARCHIVE copies only — never the card, so it never holds a card busy or delays Eject;
 *   - one file at a time, and it pauses while any import is copying (deps.isBusy), so it does not compete with
 *     the next card's transfer for the archive's bandwidth;
 *   - each hash is a stable read (the copy's identity — inode, size, modification time — is the same before and
 *     after it was hashed) and is recorded with that identity in the evidence file
 *     (sourceCleanupEvidence.markArchiveVerified).
 *
 * Cleanup then compares the card file's own SHA-256 against this recorded hash, and trusts it ONLY while the copy
 * still has exactly the recorded identity; otherwise (not hashed yet, copy rewritten by metadata, Local First) it
 * reads the archive copy itself, as before. Delete Permanently always re-reads both sides in full.
 *
 * Direct Archive imports only (a Local First copy reaches the archive later, through sync). Never throws.
 */

'use strict';

const path = require('path');
const fsp = require('fs').promises;

// Evidence is rewritten when at least MIN_FLUSH_INTERVAL_MS has passed since the last rewrite (and at the end of
// a batch). Each rewrite re-serialises (and fsyncs) the WHOLE import's evidence, so the former rule — every 20
// hashes — grew with the square of the import (844 MB written for 5,000 files). A time rule bounds both the
// rewrites (≤ one per interval) and what a quit or crash can lose (≤ one interval of hashes; cleanup re-verifies
// in full anything not recorded).
const MIN_FLUSH_INTERVAL_MS = 2000;
const BUSY_POLL_MS = 1000;
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;   // startup resume: evidence recorded within this window

/**
 * @param {object} deps
 * @param {string} deps.userData
 * @param {object} deps.evidence   services/sourceCleanupEvidence.js
 * @param {(p: string) => Promise<string>} deps.sha256
 * @param {() => boolean} [deps.isBusy]  true while an import is copying (pre-verification waits)
 * @param {(m: string) => void} [deps.log]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {() => number} [deps.now]  clock (tests)
 */
function createPreverify(deps) {
  const log = deps.log || (() => {});
  const sleep = deps.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  const now = deps.now || Date.now;
  const queue = [];               // evidence files
  const queued = new Set();
  let running = false;
  let stats = { hashed: 0, skipped: 0, failed: 0 };

  const same = (a, b) => !!a && !!b && a.ino === b.ino && a.size === b.size && Math.round(a.mtimeMs) === Math.round(b.mtimeMs);

  async function _waitIdle() {
    while (deps.isBusy && deps.isBusy()) await sleep(BUSY_POLL_MS);
  }

  async function _one(file) {
    let doc;
    try { doc = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return; }
    if (!doc || !Array.isArray(doc.files) || doc.importMode === 'local-first') return;
    let pending = new Map();
    let lastFlush = now();
    const flush = async () => { if (pending.size) { await deps.evidence.markArchiveVerified(file, pending); pending = new Map(); } lastFlush = now(); };
    for (const f of doc.files) {
      if (!f || !f.dest || f.dest_verified) { stats.skipped++; continue; }
      await _waitIdle();
      try {
        const before = await fsp.stat(f.dest);
        if (!before.isFile() || before.size !== f.size) { stats.skipped++; continue; }   // not the imported bytes (yet)
        const sha256 = await deps.sha256(f.dest);
        const after = await fsp.stat(f.dest);
        if (!same(before, after)) { stats.skipped++; continue; }   // rewritten meanwhile (metadata): cleanup verifies it in full
        pending.set(path.resolve(f.dest), { sha256, id: { ino: after.ino, size: after.size, mtimeMs: Math.round(after.mtimeMs), dev: after.dev } });
        stats.hashed++;
      } catch { stats.failed++; }
      // Bounded both ways: never more than one rewrite per interval, never more than one interval of hashes unrecorded.
      if (pending.size && now() - lastFlush >= MIN_FLUSH_INTERVAL_MS) await flush();
    }
    await flush();
  }

  async function _drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const file = queue.shift();
        queued.delete(file);
        await _one(file).catch(() => {});
      }
    } finally { running = false; }
    log(`[source-cleanup] archive pre-verification idle (${stats.hashed} hashed, ${stats.skipped} skipped, ${stats.failed} unreadable)`);
  }

  /** Queues one evidence file (recordBatch().file). Returns at once. */
  function enqueue(file) {
    if (!file || queued.has(file)) return;
    queued.add(file); queue.push(file);
    _drain();
  }

  /** Startup: recent evidence whose archive copies were not all pre-verified (e.g. AutoIngest quit meanwhile). */
  async function resume(now = Date.now()) {
    const dir = deps.evidence.evidenceDir(deps.userData);
    let names = [];
    try { names = (await fsp.readdir(dir)).filter(n => n.endsWith('.json')); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const st = await fsp.stat(file);
        if (now - st.mtimeMs > MAX_AGE_MS) continue;
        const doc = JSON.parse(await fsp.readFile(file, 'utf8'));
        if (doc && Array.isArray(doc.files) && doc.importMode !== 'local-first' && doc.files.some(f => f && !f.dest_verified)) { enqueue(file); n++; }
      } catch { /* next */ }
    }
    return n;
  }

  return { enqueue, resume, get active() { return running || queue.length > 0; }, get stats() { return { ...stats, queued: queue.length }; } };
}

module.exports = { createPreverify, MIN_FLUSH_INTERVAL_MS };

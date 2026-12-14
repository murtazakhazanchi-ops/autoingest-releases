/**
 * importLockLeases.js — this computer's direct-archive import locks, shared between its own imports (RC.14 hotfix).
 *
 * One archive lock per photographer folder per computer (services/archiveLockService.js). A direct-archive import
 * holds it through its copy AND its background metadata writes (both write that folder). Once every holder has
 * finished copying and committing, the lock covers only metadata: a later import from THIS computer into the same
 * folder JOINS it (refcount) instead of being refused by its own lock — destination metadata never blocks the
 * next card. Two copies into one folder still never overlap (the companion scheduler serializes them and a lock
 * with a holder still copying is never joined), and a job carrying .xmp sidecars never joins (metadata creates
 * sidecars in that folder meanwhile).
 *
 * The heartbeat keeps the lock alive while any holder remains; if the lock is lost it stops every holder that is
 * still copying. The last holder to leave releases the lock. Electron-free; the lock service is injected.
 */

'use strict';

const path = require('path');

/**
 * @param {object} deps
 * @param {{ renewLock: Function, releaseLock: Function, LOCK_HEARTBEAT_INTERVAL_MS: number }} deps.lockService
 * @param {(msg: string) => void} [deps.warn]
 */
function createImportLockLeases({ lockService, warn = () => {}, setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
  const _leases = new Map();   // path.resolve(lockPath) -> { lockPath, heartbeatTimer, refs, copying:Set<holder> }

  function carriesSidecars(fileJobs) {
    return (fileJobs || []).some(j => /\.xmp$/i.test(String((j && (j.dest || j.src)) || '')));
  }

  /**
   * A freshly acquired lock → a lease with this one holder (copying).
   * @param {{ lockPath: string, lockData: { jobId: string, deviceName: string } }} lockResult
   * @param {{ signal: { aborted: boolean, reason: string|null }, abort: (why: string) => void }} holder
   */
  function create(lockResult, holder) {
    const lease = { lockPath: lockResult.lockPath, heartbeatTimer: null, refs: 1, copying: new Set([holder]) };
    const expectedOwner = { jobId: lockResult.lockData.jobId, deviceName: lockResult.lockData.deviceName };
    const lost = (reason) => {
      clearIntervalFn(lease.heartbeatTimer);
      for (const h of lease.copying) { h.signal.aborted = true; h.signal.reason = reason; try { h.abort('lock-lost'); } catch { /* stopping */ } }
    };
    lease.heartbeatTimer = setIntervalFn(() => {
      Promise.resolve(lockService.renewLock(lease.lockPath, expectedOwner)).then(r => {
        if (!r || !r.renewed) lost(r && r.reason);   // lock gone, stolen, or ownership mismatch — stop every copy under it
      }).catch(err => {
        warn(`[import-lock] heartbeat I/O error: ${(err && err.code) || "error"}`);
        lost('heartbeat-io-error');
      });
    }, lockService.LOCK_HEARTBEAT_INTERVAL_MS);
    _leases.set(path.resolve(lease.lockPath), lease);
    return { lease, holder, copying: true };
  }

  /** Joins a live lease that covers only metadata (nobody copying under it). null = acquire normally. */
  function join(lockPath, holder) {
    const lease = _leases.get(path.resolve(lockPath));
    if (!lease || lease.refs < 1 || lease.copying.size > 0) return null;
    lease.refs++;
    lease.copying.add(holder);
    return { lease, holder, copying: true };
  }

  /** This transaction's copy, verification and commit are done: its holds now cover only its metadata. */
  function copyDone(helds) {
    for (const held of helds) if (held && held.lease && held.copying) { held.lease.copying.delete(held.holder); held.copying = false; }
  }

  /** Leaves the lease; the last holder releases the lock. Idempotent per hold. */
  function release(held) {
    if (!held || !held.lease || held.released) return;
    const { lease } = held;
    held.released = true;
    if (held.copying) { lease.copying.delete(held.holder); held.copying = false; }
    lease.refs--;
    if (lease.refs > 0) return;
    clearIntervalFn(lease.heartbeatTimer);
    if (_leases.get(path.resolve(lease.lockPath)) === lease) _leases.delete(path.resolve(lease.lockPath));
    Promise.resolve(lockService.releaseLock(lease.lockPath)).catch(err => warn(`[import-lock] release error: ${(err && err.code) || "error"}`));
  }

  /** A lock this process holds only for background metadata, which an import without sidecars may join. */
  function isJoinable(lockPath) {
    const lease = _leases.get(path.resolve(lockPath));
    return !!(lease && lease.refs > 0 && lease.copying.size === 0);
  }

  /** Any live lease (copying or metadata): never a stale lock. */
  function isHeld(lockPath) { return _leases.has(path.resolve(lockPath)); }

  return { carriesSidecars, create, join, copyDone, release, isJoinable, isHeld };
}

module.exports = { createImportLockLeases };

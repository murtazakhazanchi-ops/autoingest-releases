/**
 * eventTxCoordinator.js — which import transactions are in flight for the same event (parallel imports).
 *
 * Two cards may import into ONE event at the same time (e.g. two photographers into the event's Dump).
 * Their files never collide (fileManager claims destination names process-wide) and every event.json
 * write is a serialized read-merge-write (updateEventJsonAtomic). What is NOT safe with two transactions
 * on one event is the established rollback: a failed transaction restores the event.json snapshot it took
 * when it began — which would erase what the other transaction committed meanwhile — and sets the status
 * to 'created' while the other is still copying or has completed.
 *
 * This module only records facts; main.js decides with them:
 *   begin(eventPath)          → token (marks every other in-flight transaction on that event as concurrent)
 *   noteCommit(token)         the transaction committed its records (others see a concurrent commit)
 *   end(token)               → null, or the status the LAST transaction to end must write ('complete' when any
 *                             of the overlapping transactions committed, else 'created') because an earlier one
 *                             deferred it as 'in-progress' to this one
 *   othersActive(path|token)  another transaction on the same event is in flight
 *   rollbackStatus(token)     null → no other transaction touched this event during ours: the snapshot
 *                             restore stands; otherwise the ONLY change a rollback may make: the status
 *                             ('in-progress' while another runs, 'complete' after another committed, else 'created')
 *   commitStatus(token)       'in-progress' while another transaction on the event still runs, else 'complete'
 *   statusAfterFailure(path, sinceMs)  the same rule for a caller whose transaction already ended
 * Pure in-memory state of this process. No I/O, never throws.
 */

'use strict';

const path = require('path');

function createEventTxCoordinator({ now = () => Date.now() } = {}) {
  const byEvent = new Map();      // key → Set<token>
  const lastCommit = new Map();   // key → ms
  const groups = new Map();       // key → { deferred, committed } while overlapping transactions run on it
  const groupOf = (key) => { let g = groups.get(key); if (!g) { g = { deferred: false, committed: false }; groups.set(key, g); } return g; };
  let seq = 0;
  const keyOf = (p) => (typeof p === 'string' && p ? path.resolve(p) : null);

  function begin(eventPath) {
    const key = keyOf(eventPath);
    const token = { id: ++seq, key, startedAt: now(), concurrent: false, sawCommit: false, ended: false };
    if (!key) return token;
    const set = byEvent.get(key) || new Set();
    if (set.size) { token.concurrent = true; for (const t of set) t.concurrent = true; }
    set.add(token);
    byEvent.set(key, set);
    return token;
  }

  function end(token) {
    if (!token || token.ended || !token.key) return;
    token.ended = true;
    const set = byEvent.get(token.key);
    if (!set) return null;
    set.delete(token);
    if (set.size) return null;
    byEvent.delete(token.key);
    const g = groups.get(token.key);
    groups.delete(token.key);
    // the last of the overlapping transactions settles the status an earlier one left as 'in-progress'
    return g && g.deferred ? (g.committed ? 'complete' : 'created') : null;
  }

  function noteCommit(token) {
    if (!token || !token.key) return;
    lastCommit.set(token.key, now());
    groupOf(token.key).committed = true;
    for (const t of byEvent.get(token.key) || []) if (t !== token) { t.sawCommit = true; t.concurrent = true; }
  }

  function othersActive(ref) {
    const key = ref && typeof ref === 'object' ? ref.key : keyOf(ref);
    if (!key) return false;
    const set = byEvent.get(key);
    if (!set) return false;
    return ref && typeof ref === 'object' ? [...set].some(t => t !== ref) : set.size > 0;
  }

  function rollbackStatus(token) {
    if (!token || !token.concurrent) return null;
    if (othersActive(token)) { groupOf(token.key).deferred = true; return 'in-progress'; }
    return token.sawCommit ? 'complete' : 'created';
  }

  function commitStatus(token) {
    if (othersActive(token)) { groupOf(token.key).deferred = true; return 'in-progress'; }
    return 'complete';
  }

  function statusAfterFailure(eventPath, sinceMs) {
    const key = keyOf(eventPath);
    if (!key) return 'created';
    if (othersActive(key)) { groupOf(key).deferred = true; return 'in-progress'; }
    return (lastCommit.get(key) || 0) >= (Number(sinceMs) || 0) ? 'complete' : 'created';
  }

  return { begin, end, noteCommit, othersActive, rollbackStatus, commitStatus, statusAfterFailure };
}

module.exports = { createEventTxCoordinator };

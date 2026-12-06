/**
 * sourceIoRegistry.js — which operations still need a SOURCE volume (card / drive / folder) right now.
 * Main process only.
 *
 * Ejecting a card and cleaning a card up are decided from real source I/O, never from an Import button
 * being enabled or from a global "busy" flag. Every operation that reads (or moves) source files registers
 * here for exactly as long as it needs them:
 *   'import'    — a transaction copying / verifying / recording evidence (main.js _commitImportTransaction)
 *                 and a menu-bar import's whole source-transfer phase (companionImportService), so the
 *                 gap between two events of one import also counts;
 *   'queued'    — a menu-bar import waiting in the queue for this card (it will read the card);
 *   'cleanup'   — EQI-4 Source Cleanup moving files to the Trash;
 *   'identify'  — photographer-learning camera reads from source files (Q4c), when not answered from memory.
 * Destination-only work (metadata writing, verification, Local First sync) never registers: it does not
 * need the card.
 *
 * Paths are matched by prefix in both directions (an operation on a folder of the card blocks ejecting the
 * card; an operation on the whole card blocks cleaning a folder of it). Nothing here is logged.
 */

'use strict';

const path = require('path');

const KINDS = new Set(['import', 'queued', 'cleanup', 'identify']);

function createSourceIoRegistry() {
  let _seq = 0;
  /** token → { kind, paths: string[], since } */
  const _active = new Map();
  const _listeners = new Set();

  const _norm = (p) => {
    if (typeof p !== 'string' || !p) return null;
    const r = path.resolve(p);
    return r.length > 1 && r.endsWith(path.sep) ? r.slice(0, -1) : r;
  };
  const _within = (inner, outer) => inner === outer || inner.startsWith(outer === path.sep ? outer : outer + path.sep);
  const _overlaps = (a, b) => _within(a, b) || _within(b, a);
  const _notify = () => { for (const fn of _listeners) { try { fn(); } catch { /* observer */ } } };

  /**
   * @param {string} kind  one of KINDS
   * @param {string|string[]} paths  source root(s) or file(s)
   * @returns {number} token for end(); 0 when nothing was registered (no usable path)
   */
  function begin(kind, paths) {
    if (!KINDS.has(kind)) throw new Error(`sourceIo: unknown kind ${kind}`);
    const list = [...new Set((Array.isArray(paths) ? paths : [paths]).map(_norm).filter(Boolean))];
    if (!list.length) return 0;
    const token = ++_seq;
    _active.set(token, { kind, paths: list, since: Date.now() });
    _notify();
    return token;
  }

  function end(token) {
    if (token && _active.delete(token)) _notify();
  }

  /** Runs fn while `paths` are registered as `kind`. */
  async function track(kind, paths, fn) {
    const token = begin(kind, paths);
    try { return await fn(); } finally { end(token); }
  }

  /** @returns {string[]} the kinds (sorted, unique) of operations touching `root` */
  function activeFor(root) {
    const r = _norm(root);
    if (!r) return [];
    const kinds = new Set();
    for (const op of _active.values()) if (op.paths.some(p => _overlaps(p, r))) kinds.add(op.kind);
    return [...kinds].sort();
  }

  function onChange(fn) { _listeners.add(fn); return () => _listeners.delete(fn); }

  /** Diagnostics/tests: counts per kind (no paths). */
  function snapshot() {
    const out = {};
    for (const op of _active.values()) out[op.kind] = (out[op.kind] || 0) + 1;
    return out;
  }

  return { begin, end, track, activeFor, onChange, snapshot };
}

// One registry per process: main.js, the companion and the learning runtime share it.
const shared = createSourceIoRegistry();

module.exports = { createSourceIoRegistry, shared, KINDS };

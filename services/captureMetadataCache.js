/**
 * captureMetadataCache.js — in-memory cache of a card file's capture-date (and camera-identity) READ, so a card
 * that is re-inserted, or re-assessed after an eject is refused, is not read again file by file.
 *
 * Safety (a cached date is only ever the same file's own date):
 *   - keyed by the VOLUME's own identity (macOS VolumeUUID — for FAT/exFAT cards derived from the volume serial
 *     written when the card was formatted), never by the mount name: two cards both called "EOS_DIGITAL" with
 *     the same file names never share entries. Without a volume identity nothing is cached.
 *   - the path is relative to the card's mountpoint (the same card can mount as "EOS_DIGITAL 1");
 *   - an entry is used only while the file's size, modification time and inode are what they were when it was
 *     read; anything else is a miss (the stale entry is dropped and the file is read again).
 * What is stored is the raw tag read (bare date tags + identity tags) plus the evidence derived from it
 * (status, date, time, offset, source, confidence) and the validity evidence. The caller re-derives evidence
 * from the tags, so the cache never changes the date rules. Nothing is persisted; identifiers never leave main.
 */

'use strict';

const fsp = require('fs').promises;
const path = require('path');

const MAX_ENTRIES = 60000;

function createCaptureMetadataCache({ lstat = (p) => fsp.lstat(p), max = MAX_ENTRIES } = {}) {
  /** @type {Map<string, object>} */
  const _map = new Map();
  let hits = 0, misses = 0, stale = 0;

  const _rel = (volume, file) => {
    const rel = path.relative(volume.mountpoint, file.path);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  };
  const _key = (volume, rel) => `${volume.id}\u0000${rel}`;
  const _mtime = (file) => { const t = new Date(file.modifiedAt).getTime(); return Number.isFinite(t) ? t : null; };

  /**
   * @param {{ id: string, mountpoint: string }} volume  a stable volume identity (never a label)
   * @param {{ path: string, size: number, modifiedAt: string }} file
   * @returns {Promise<object|null>} the cached read ({ tags, id, makerNotesRead }) or null
   */
  async function get(volume, file) {
    if (!volume || !volume.id || !file) return null;
    const rel = _rel(volume, file);
    if (!rel) return null;
    const k = _key(volume, rel);
    const e = _map.get(k);
    if (!e) { misses++; return null; }
    const st = await lstat(file.path).catch(() => null);
    if (!st || !st.isFile() || st.size !== e.validity.size || Math.round(st.mtimeMs) !== e.validity.mtimeMs || st.ino !== e.validity.ino
      || file.size !== e.validity.size) {
      _map.delete(k); stale++; misses++; return null;
    }
    _map.delete(k); _map.set(k, e);   // LRU: most recently used last
    hits++;
    return e.read;
  }

  /** Stores a successful read. A file that cannot be stat'ed now is not cached. */
  async function set(volume, file, read, evidence) {
    if (!volume || !volume.id || !file || !read) return;
    const rel = _rel(volume, file);
    if (!rel) return;
    const st = await lstat(file.path).catch(() => null);
    if (!st || !st.isFile() || st.size !== file.size || _mtime(file) === null) return;
    const ev = evidence && typeof evidence === 'object' ? evidence : {};
    _map.set(_key(volume, rel), {
      read: { tags: read.tags, id: read.id, makerNotesRead: read.makerNotesRead !== false },
      evidence: { status: ev.status || null, date: ev.date || null, time: ev.time || null, offset: ev.offset || null, source: ev.source || null, confidence: ev.confidence || null },
      validity: { volume: volume.id, rel, size: st.size, mtimeMs: Math.round(st.mtimeMs), ino: st.ino },
    });
    while (_map.size > max) _map.delete(_map.keys().next().value);
  }

  function stats() { return { entries: _map.size, hits, misses, stale }; }
  function clear() { _map.clear(); }

  return { get, set, stats, clear };
}

module.exports = { createCaptureMetadataCache, MAX_ENTRIES };

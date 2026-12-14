/**
 * trashService.js — recoverable removal of source files for EQI-4 Source Cleanup (AI-FEAT-064).
 *
 * The ONLY removal AutoIngest performs on a source: the operating system's own Trash, then proof that
 * the file is really there. Never unlink, never a hidden folder, never a permanent-delete fallback.
 *
 * macOS — Electron shell.trashItem (NSFileManager trashItemAtURL): on the boot volume the file goes to
 * ~/.Trash; on an external/removable volume (APFS, HFS+, exFAT, FAT32) to <volume>/.Trashes/<uid>/, from
 * where Finder's Put Back restores it. Before trashing, the volume must be local, writable and of a kind
 * that keeps a Trash (apfs, hfs, msdos, exfat); network, read-only and unknown volumes are refused.
 * After trashing, the file must be gone from the source AND found in that Trash as the same CONTENT (same
 * size and first/last-64 KB fingerprint, under its name or Finder's "name <time>" variant) — otherwise the
 * outcome is "unconfirmed" (left the source, not found in the Trash), never "done". RC.15.1: the exact name is
 * checked with a stat (no directory listing per file), confirmation is retried briefly, and unconfirmed files
 * are checked again at the end of the run and on demand ("Check again").
 *
 * Windows — shell.trashItem (IFileOperation, allow-undo). Removable drives usually have no Recycle Bin and
 * Windows would then delete permanently, so only a fixed drive with a <drive>:\$Recycle.Bin folder is
 * accepted, and the trashed file must then be found in $Recycle.Bin (same size). NOT verified on Windows
 * hardware in this release.
 *
 * Other platforms: unsupported (refused).
 */

'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const MAC_TRASH_FS = new Set(['apfs', 'hfs', 'msdos', 'exfat']);

function _defaultDeps() {
  let shell = null;
  try { ({ shell } = require('electron')); } catch { /* not in Electron (unit tests inject trashItem) */ }
  return {
    platform: process.platform,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    home: os.homedir(),
    trashItem: shell ? (p) => shell.trashItem(p) : null,
    mountTable: () => new Promise((resolve) => execFile('/sbin/mount', [], { timeout: 5000 }, (err, out) => resolve(err ? '' : String(out)))),
  };
}

/** /sbin/mount lines → [{ device, mount, type, flags[] }], longest mount first. */
function parseMountTable(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^(.+?) on (.+) \(([^)]*)\)\s*$/.exec(line.trim());
    if (!m) continue;
    const parts = m[3].split(',').map(s => s.trim()).filter(Boolean);
    out.push({ device: m[1], mount: m[2], type: (parts[0] || '').toLowerCase(), flags: parts.slice(1).map(s => s.toLowerCase()) });
  }
  return out.sort((a, b) => b.mount.length - a.mount.length);
}

function _mountOf(table, p) {
  const q = path.resolve(p);
  return table.find(m => m.mount === '/' || q === m.mount || q.startsWith(m.mount + '/')) || null;
}

/**
 * Whether files under `root` can be moved to a recoverable Trash, and where they go.
 * @returns {Promise<{ ok: boolean, reason?: string, trashDir?: string, volume?: string, fsType?: string, platform: string, verified: boolean }>}
 */
async function capability(root, deps = _defaultDeps()) {
  const platform = deps.platform;
  if (!root) return { ok: false, platform, verified: false, reason: 'No source selected' };
  if (platform === 'darwin') {
    const table = parseMountTable(await deps.mountTable());
    const m = _mountOf(table, root);
    if (!m) return { ok: false, platform, verified: true, reason: 'The source volume could not be identified' };
    if (m.flags.includes('read-only') || m.flags.includes('rdonly')) return { ok: false, platform, verified: true, volume: m.mount, fsType: m.type, reason: 'The source is read-only (locked card or read-only volume) — nothing can be moved to the Trash' };
    if (!m.flags.includes('local')) return { ok: false, platform, verified: true, volume: m.mount, fsType: m.type, reason: `The source is a network volume (${m.type}) — macOS cannot move its files to a recoverable Trash` };
    if (!MAC_TRASH_FS.has(m.type)) return { ok: false, platform, verified: true, volume: m.mount, fsType: m.type, reason: `This volume type (${m.type}) is not supported for recoverable cleanup` };
    try { await fsp.access(root, fs.constants.W_OK); } catch { return { ok: false, platform, verified: true, volume: m.mount, fsType: m.type, reason: 'AutoIngest has no permission to change files on the source' }; }
    const boot = m.mount === '/' || m.mount === '/System/Volumes/Data';
    const trashDir = boot ? path.join(deps.home, '.Trash') : path.join(m.mount, '.Trashes', String(deps.uid));
    return { ok: true, platform, verified: true, volume: m.mount, fsType: m.type, trashDir, boot };
  }
  if (platform === 'win32') {
    const drive = path.parse(path.resolve(root)).root;   // "E:\"
    const bin = path.join(drive, '$Recycle.Bin');
    if (deps.removable) return { ok: false, platform, verified: false, volume: drive, reason: 'Removable drives have no Recycle Bin on Windows — Windows would delete the files permanently, so cleanup is refused' };
    const has = await fsp.stat(bin).then(s => s.isDirectory(), () => false);
    if (!has) return { ok: false, platform, verified: false, volume: drive, reason: 'This drive has no Recycle Bin — cleanup is refused' };
    return { ok: true, platform, verified: false, volume: drive, trashDir: bin };
  }
  return { ok: false, platform, verified: false, reason: 'Recoverable cleanup is not supported on this operating system' };
}

/** Trash entries that could be `name` once trashed (on a collision macOS appends " <time>" to the name). */
async function _macCandidates(trashDir, name, diag = null) {
  const ext = path.extname(name), stem = path.basename(name, ext);
  let entries = [];
  try { entries = await fsp.readdir(trashDir); } catch (err) { if (diag) diag.listError = (err && err.code) || 'error'; return []; }
  // Measured (macOS 26, APFS/HFS+/exFAT/FAT32): a second "IMG_0001.JPG" lands as "IMG_0001.JPG 17-03-41-809.JPG".
  return entries.filter(n => !n.startsWith('._') && (n === name || n.startsWith(`${name} `) || (n.startsWith(`${stem} `) && n.endsWith(ext)))).map(n => path.join(trashDir, n));
}

async function _winCandidates(binDir, name) {
  const ext = path.extname(name).toLowerCase();
  const out = [];
  let sids = [];
  try { sids = await fsp.readdir(binDir); } catch { return out; }
  for (const sid of sids) {
    let entries = [];
    try { entries = await fsp.readdir(path.join(binDir, sid)); } catch { continue; }
    for (const n of entries) if (n.startsWith('$R') && path.extname(n).toLowerCase() === ext) out.push(path.join(binDir, sid, n));
  }
  return out;
}

const _candidates = (cap, name, diag) => (cap.platform === 'win32' ? _winCandidates(cap.trashDir, name) : _macCandidates(cap.trashDir, name, diag));
const _sleep = (ms) => new Promise(r => setTimeout(r, ms));
/** Per-file confirmation attempts (ms). Anything still unconfirmed is re-checked once more at the end of the run. */
const CONFIRM_DELAYS_MS = [0, 30, 120];

/**
 * Content fingerprint: SHA-256 of the size + first/last 64 KB (services/sourceCleanupEvidence.js) — the same
 * fingerprint the import recorded, so a Trash entry is identified by CONTENT, not by its name and size.
 */
const _fingerprint = (p) => require('./sourceCleanupEvidence').fingerprint(p);

/** `p` is a regular file of `size` whose content fingerprint is `fp` (when known). */
async function _isEntry(p, size, fp, diag) {
  try {
    const st = await fsp.stat(p);
    if (!st.isFile() || st.size !== size) return false;
    if (fp && (await _fingerprint(p)) !== fp) { if (diag) diag.fingerprintMismatch = (diag.fingerprintMismatch || 0) + 1; return false; }
    return true;
  } catch (err) { if (diag && err && err.code !== 'ENOENT') diag.statError = err.code || 'error'; return false; }
}

/**
 * A Trash entry for `name` that was not there before (`before` = entries recorded before the move), of `size`,
 * with content fingerprint `fp`. The exact name is checked with ONE stat (no directory listing, so neither a large
 * Trash folder nor a stale directory listing can hide it); the folder is listed only for Finder's collision names.
 */
async function _findEntry(cap, name, size, before, fp, diag = {}) {
  const had = new Set(before || []);
  if (cap.platform !== 'win32') {
    const exact = path.join(cap.trashDir, name);
    if (!had.has(exact) && await _isEntry(exact, size, fp, diag)) return exact;
  }
  for (const p of await _candidates(cap, name, diag)) {
    if (had.has(p)) continue;
    if (await _isEntry(p, size, fp, diag)) return p;
  }
  return null;
}

/** Bounded confirmation: the Trash entry may appear a moment after the move on some volumes. */
async function _confirm(cap, name, size, before, fp, delays, diag) {
  for (const d of delays) {
    if (d) await _sleep(d);
    diag.attempts = (diag.attempts || 0) + 1;
    const found = await _findEntry(cap, name, size, before, fp, diag);
    if (found) return found;
  }
  return null;
}

/**
 * Moves one file to the Trash and proves where it went: gone from the source AND present in that volume's Trash
 * as the same content (name or Finder's collision name, same size, same first/last-64 KB fingerprint).
 * @param {string} file
 * @param {{ trashDir: string, platform: string }} cap  capability() result (ok)
 * @param {object} [hooks]  { fingerprint: the import's content fingerprint of this file; beforeTrash(entries) }
 * @returns {Promise<{ outcome: 'trashed', trashPath: string, diag: object }
 *   | { outcome: 'not-removed', error: string }
 *   | { outcome: 'unconfirmed', error: string, diag: object }>}  unconfirmed = left the source, not (yet) found in the
 *   Trash — never reported as trashed, never retried as a move.
 */
async function trashFile(file, cap, deps = _defaultDeps(), hooks = null) {
  if (!cap || !cap.ok) return { outcome: 'not-removed', error: (cap && cap.reason) || 'Trash unavailable' };
  if (typeof deps.trashItem !== 'function') return { outcome: 'not-removed', error: 'Trash unavailable' };
  let st;
  try { st = await fsp.stat(file); } catch { return { outcome: 'not-removed', error: 'File no longer on the source' }; }
  const name = path.basename(file);
  let fp = hooks && typeof hooks.fingerprint === 'string' ? hooks.fingerprint : null;
  if (!fp) { try { fp = await _fingerprint(file); } catch { /* identified by name + size only */ } }
  const diag = {};
  // Entries that could be confused with this one afterwards. Without a same-name entry (the normal case) nothing is
  // listed; with one (a collision), the existing candidates are recorded so the new entry is told apart.
  let before = [];
  if (cap.platform === 'win32') before = await _candidates(cap, name);
  else if (await fsp.lstat(path.join(cap.trashDir, name)).then(() => true, () => false)) before = await _candidates(cap, name, diag);
  if (hooks && typeof hooks.beforeTrash === 'function') await hooks.beforeTrash(before);
  let moveError = null;
  try { await deps.trashItem(file); } catch (err) { moveError = err; }
  const still = await fsp.stat(file).then(() => true, () => false);
  if (still) return { outcome: 'not-removed', error: moveError ? `The Trash refused it: ${moveError.message}` : 'The file is still on the source after the Trash request' };
  const delays = (hooks && Array.isArray(hooks.confirmDelays)) ? hooks.confirmDelays : CONFIRM_DELAYS_MS;
  const found = await _confirm(cap, name, st.size, before, fp, delays, diag);
  if (found) return { outcome: 'trashed', trashPath: found, diag, before };
  if (moveError) diag.moveError = moveError.message;
  return { outcome: 'unconfirmed', error: 'Left the card, but AutoIngest could not confirm it in the card\'s Trash', diag, before };
}

/**
 * Where a file is now — never repeats a removal. `before` = Trash entries recorded before the move; `fp` = its
 * content fingerprint (identifies the Trash entry by content). Used by recovery after an interruption and by
 * "Check again" after an unconfirmed move.
 * @returns {Promise<{ where: 'source'|'trash'|'unknown', trashPath?: string, diag?: object }>}
 */
async function locate(file, size, before, cap, fp = null, delays = [0]) {
  const onSource = await fsp.stat(file).then(s => s.isFile() && s.size === size, () => false);
  if (onSource) return { where: 'source' };
  if (!cap || !cap.trashDir) return { where: 'unknown' };
  const diag = {};
  const found = await _confirm(cap, path.basename(file), size, before, fp, delays, diag);
  return found ? { where: 'trash', trashPath: found } : { where: 'unknown', diag };
}

module.exports = { capability, trashFile, locate, parseMountTable, MAC_TRASH_FS };

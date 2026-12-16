#!/usr/bin/env node
'use strict';

/**
 * capture-order-report.js — READ-ONLY diagnostic: why each photo in a folder sits where it does under
 * Date sorting (Sort QMZ Photos, Import Workspace, Sort Dump). Development/support tool; never shipped in the
 * app's UI. It reads metadata with the bundled ExifTool and never writes anything.
 *
 * For every media file in <folder> (one level, like a QMZ photographer folder) it prints:
 *   filename · EXIF DateTimeOriginal · SubSecTimeOriginal · OffsetTimeOriginal · CreateDate · QuickTime dates ·
 *   filesystem birth / modification time · the app's resolved capture time (services/captureTimeResolver.js)
 *   with its source tag · the effective sort key · the position Date sorting gives it (renderer/captureTime.js'
 *   own comparator, loaded as-is).
 * plus the key RC.16's former QMZ reader used and the position it gave, and flags files whose resolved time is out of step with their neighbours in natural filename order (a hint,
 * not a verdict: filename order is not necessarily the photographic chronology).
 *
 * Usage: node scripts/capture-order-report.js <folder> [--json] [--desc]
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
// services/logger writes to Electron's userData; this read-only tool prints only to the terminal.
require.cache[require.resolve(path.join(ROOT, 'services', 'logger'))] = { id: 'logger', filename: require.resolve(path.join(ROOT, 'services', 'logger')), loaded: true, exports: { log: () => {} } };
const config = require(path.join(ROOT, 'config', 'app.config'));
const resolver = require(path.join(ROOT, 'services', 'captureTimeResolver'));
const exifService = require(path.join(ROOT, 'main', 'exifService'));

const RAW = new Set(config.RAW_EXTENSIONS.map(e => e.toLowerCase()));
const PHOTO = new Set(config.PHOTO_EXTENSIONS.map(e => e.toLowerCase()));
const VIDEO = new Set(config.VIDEO_EXTENSIONS.map(e => e.toLowerCase()));
const RAW_TAGS = ['DateTimeOriginal', 'SubSecTimeOriginal', 'OffsetTimeOriginal', 'CreateDate', 'SubSecDateTimeOriginal', 'CreationDate', 'MediaCreateDate', 'TrackCreateDate'];

function loadCaptureTime() {
  const code = fs.readFileSync(path.join(ROOT, 'renderer', 'captureTime.js'), 'utf8');
  const sandbox = { window: {}, document: { getElementById: () => null } };
  vm.runInNewContext(code, sandbox, { filename: 'captureTime.js' });
  return sandbox.window.CaptureTime;
}

const typeOf = (name) => {
  const e = path.extname(name).toLowerCase();
  return RAW.has(e) ? 'raw' : PHOTO.has(e) ? 'photo' : VIDEO.has(e) ? 'video' : null;
};
const text = (v) => (v == null ? null : typeof v === 'object' && v.rawValue != null ? String(v.rawValue) : String(v));

async function main() {
  const args = process.argv.slice(2);
  const dir = args.find(a => !a.startsWith('--'));
  if (!dir) { console.error('usage: node scripts/capture-order-report.js <folder> [--json] [--desc]'); process.exit(2); }
  const asJson = args.includes('--json');
  const dirn = args.includes('--desc') ? 'desc' : 'asc';
  const CaptureTime = loadCaptureTime();

  const files = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (!e.isFile() || e.name.startsWith('._') || e.name.startsWith('.')) continue;
    const type = typeOf(e.name);
    if (!type) continue;
    const p = path.join(dir, e.name);
    const st = await fsp.stat(p);
    files.push({ name: e.name, path: p, type, size: st.size, modifiedAt: st.mtime.toISOString(), birthAt: st.birthtime.toISOString() });
  }
  const resolved = await resolver.readCaptureTimes(files);
  const raw = new Map();
  for (let i = 0; i < files.length; i += 100) {
    const part = files.slice(i, i + 100);
    const rows = await exifService.readGroupedTagsBatch(part.map(f => f.path), RAW_TAGS).catch(() => null);
    for (const f of part) {
      const g = rows ? rows.get(f.path) : null;
      const pick = (tag) => { if (!g) return null; for (const [k, v] of Object.entries(g)) if (k.endsWith(`:${tag}`)) return `${text(v)} [${k.split(':')[0]}]`; return null; };
      raw.set(f.path, Object.fromEntries(RAW_TAGS.map(t => [t, pick(t)])));
    }
  }
  for (const f of files) f.capture = resolved[f.path] || { status: 'unavailable', reason: 'unreadable' };
  // What RC.16's own QMZ reader produced for the same file (main/qmzService.js before this correction, without its
  // 800 ms timeout): SubSecDateTimeOriginal || DateTimeOriginal || CreateDate via exiftool-vendored's toISOString()
  // (an instant, shifted by any offset), else the file's modification time. Shown so a real folder reveals which
  // of the two failure modes placed a photo out of sequence.
  for (const f of files) {
    let iso = null;
    try {
      const t = await exifService.readFileTags(f.path);
      const v = t && (t.SubSecDateTimeOriginal || t.DateTimeOriginal || t.CreateDate);
      if (v && typeof v.toISOString === 'function') iso = v.toISOString() || null;
      else if (v) { const d = new Date(v); iso = isNaN(d) ? null : d.toISOString(); }
    } catch { iso = null; }
    f.rc16 = iso ? { key: iso, from: 'EXIF (as an instant)' } : { key: f.modifiedAt, from: 'filesystem modification time (fallback)' };
  }
  const rc16Order = [...files].sort((a, b) => (Date.parse(a.rc16.key) - Date.parse(b.rc16.key)) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const rc16Pos = new Map(rc16Order.map((f, i) => [f.path, i + 1]));

  const byDate = [...files].sort((a, b) => CaptureTime.compare(a, b, dirn));
  const pos = new Map(byDate.map((f, i) => [f.path, i + 1]));
  const byName = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const rows = byName.map((f, i) => {
    const k = CaptureTime.sortKey(f);
    const prev = byName[i - 1], next = byName[i + 1];
    const ms = k.ms;
    const pm = prev ? CaptureTime.sortKey(prev).ms : null, nm = next ? CaptureTime.sortKey(next).ms : null;
    const outOfStep = ms != null && ((pm != null && ms < pm) || (nm != null && ms > nm)) && !(pm != null && nm != null && pm > nm);
    return {
      name: f.name, type: f.type, tags: raw.get(f.path), birthtime: f.birthAt, mtime: f.modifiedAt,
      resolved: f.capture, sortKey: k, datePosition: pos.get(f.path), namePosition: i + 1, rc16: { ...f.rc16, datePosition: rc16Pos.get(f.path) },
      flag: k.rank !== 0 ? `NO FINAL CAPTURE TIME (${k.status}${k.reason ? `: ${k.reason}` : ''}) — placed after the chronology` : outOfStep ? 'capture time out of step with filename neighbours' : null,
    };
  });
  if (asJson) { process.stdout.write(JSON.stringify({ folder: path.resolve(dir), direction: dirn, files: rows }, null, 2) + '\n'); }
  else {
    console.log(`Folder: ${path.resolve(dir)}  (${rows.length} media files, Date ${dirn})`);
    for (const r of rows) {
      console.log(`\n#${String(r.namePosition).padStart(4)} by name → #${String(r.datePosition).padStart(4)} by date  ${r.name}${r.flag ? `   ⚠ ${r.flag}` : ''}`);
      for (const [t, v] of Object.entries(r.tags || {})) if (v) console.log(`      ${t.padEnd(22)} ${v}`);
      console.log(`      ${'filesystem birth'.padEnd(22)} ${r.birthtime}`);
      console.log(`      ${'filesystem modified'.padEnd(22)} ${r.mtime}   (never used as capture time)`);
      console.log(`      ${'resolved'.padEnd(22)} ${r.resolved.status === 'dated' ? `${r.resolved.local}${r.resolved.offset ? ` ${r.resolved.offset}` : ''} from ${r.resolved.source}` : `${r.resolved.status} (${r.resolved.reason || ''})`}`);
      console.log(`      ${'sort key'.padEnd(22)} group=${r.sortKey.group} ms=${r.sortKey.ms}`);
      console.log(`      ${'RC.16 QMZ key'.padEnd(22)} ${r.rc16.key} from ${r.rc16.from} → #${r.rc16.datePosition} by date in RC.16${r.rc16.datePosition !== r.datePosition ? '   (DIFFERS)' : ''}`);
    }
  }
  await exifService.shutdown().catch(() => {});
}

main().catch(async (err) => { console.error(err.stack || err.message); try { await exifService.shutdown(); } catch { /* ignore */ } process.exit(1); });

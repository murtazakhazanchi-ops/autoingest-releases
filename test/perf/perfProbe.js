'use strict';
// PERF AUDIT PROBE — loaded into the Electron MAIN process by test/perf/cardLifecyclePerf.js only (never by the app).
// Counts I/O by location (card / archive / staging / userData / other) by wrapping the shared fs, crypto and
// child_process module objects, samples CPU / memory / event-loop delay, and records the companion's stage
// transitions. Pure observation: wrappers call through unchanged and never alter arguments, results or flow mode.

const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const cp = require('child_process');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');

let S = null;

function cls(p) {
  if (typeof p !== 'string') return 'other';
  for (const [k, r] of S.roots) if (p === r || p.startsWith(r + '/')) return k;
  return 'other';
}
const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };
const kind = (p) => {
  const b = path.basename(String(p));
  if (b === 'event.json' || b.startsWith('event.json.')) return 'event.json';
  if (/manifest/i.test(b)) return 'manifest';
  if (/\.log$/.test(b)) return 'log';
  if (/\.json(\.tmp.*)?$/.test(b) || /\.tmp/.test(b)) return 'json';
  return 'media';
};
function read(p, n) {
  if (!S || !n) return;
  const c = cls(p);
  inc(S.read, c, n);
  if (c === 'card' || c === 'archive' || c === 'staging') { const k = c + '\u0000' + p; S.perFile.set(k, (S.perFile.get(k) || 0) + n); inc(S.readByStage, `${S.stage}:${c}`, n); }
}
function write(p, n) {
  if (!S || !n) return;
  const c = cls(p);
  inc(S.write, c, n);
  if (kind(p) !== 'media') { inc(S.metaWrites, `${c}:${kind(p)}`); inc(S.metaWriteBytes, `${c}:${kind(p)}`, n); }
}

function wrap(obj, name, fn) {
  const orig = obj[name];
  if (typeof orig !== 'function' || orig.__perf) return;
  const w = fn(orig);
  w.__perf = orig;
  obj[name] = w;
  S.restore.push(() => { obj[name] = orig; });
}

function install({ roots, companionPath }) {
  if (S) return status();
  const cs = companionPath ? require(companionPath) : null;
  const getSnapshot = cs ? () => cs.getDiagnostics().snapshot : null;
  const appMetrics = () => require('electron').app.getAppMetrics();
  S = {
    t0: Date.now(), stage: 'idle', roots: [], read: {}, write: {}, perFile: new Map(), readByStage: {},
    metaWrites: {}, metaWriteBytes: {}, ops: {}, hashes: 0, hashBytes: 0, fsync: 0, spawns: [], live: new Map(),
    marks: [], samples: [], transitions: [], last: new Map(), restore: [], handles: new WeakMap(),
  };
  for (const [k, r] of Object.entries(roots)) {
    S.roots.push([k, r]);
    try { const rr = fs.realpathSync(r); if (rr !== r) S.roots.push([k, rr]); } catch { /* not created yet */ }
  }

  // ── reads ──
  wrap(fs, 'createReadStream', (o) => function (p, opts) {
    const s = o.apply(this, arguments);
    const e = s.emit;
    s.emit = function (ev, chunk) { if (ev === 'data' && chunk) read(String(p), chunk.length); return e.apply(this, arguments); };
    return s;
  });
  for (const tgt of [fs, fsp]) wrap(tgt, 'copyFile', (o) => function (src, dst) {
    let size = 0; try { size = fs.statSync(src).size; } catch { /* reported by the copy itself */ }
    inc(S.ops, `copyFile:${cls(String(src))}->${cls(String(dst))}`);
    const r = o.apply(this, arguments);
    const done = () => { read(String(src), size); write(String(dst), size); };
    if (r && typeof r.then === 'function') return r.then((v) => { done(); return v; });
    // callback form
    return r;
  });
  wrap(fsp, 'readFile', (o) => async function (p) { const r = await o.apply(this, arguments); if (typeof p === 'string') read(p, r.length); return r; });
  wrap(fs, 'readFileSync', (o) => function (p) { const r = o.apply(this, arguments); if (typeof p === 'string' && r) read(p, r.length); return r; });
  wrap(fsp, 'open', (o) => async function (p) { const h = await o.apply(this, arguments); try { S.handles.set(h, String(p)); } catch { /* */ } inc(S.ops, `open:${cls(String(p))}`); return h; });
  (async () => {
    // FileHandle.prototype — reached through one handle on a file we own
    const h = await fsp.open(__filename, 'r');
    const proto = Object.getPrototypeOf(h);
    await h.close();
    wrap(proto, 'read', (o) => async function () { const r = await o.apply(this, arguments); read(S.handles.get(this), r && r.bytesRead); return r; });
    wrap(proto, 'write', (o) => async function (buf) { const r = await o.apply(this, arguments); write(S.handles.get(this), r && r.bytesWritten); return r; });
    wrap(proto, 'writeFile', (o) => async function (d) { const r = await o.apply(this, arguments); write(S.handles.get(this), d && d.length); return r; });
    wrap(proto, 'sync', (o) => async function () { S.fsync++; inc(S.ops, `fsync:${cls(S.handles.get(this))}:${kind(S.handles.get(this))}`); return o.apply(this, arguments); });
    wrap(proto, 'datasync', (o) => async function () { S.fsync++; inc(S.ops, `fsync:${cls(S.handles.get(this))}:${kind(S.handles.get(this))}`); return o.apply(this, arguments); });
  })().catch(() => {});

  // ── writes / metadata files ──
  wrap(fsp, 'writeFile', (o) => async function (p, d) { const r = await o.apply(this, arguments); write(String(p), d && d.length); return r; });
  wrap(fs, 'writeFileSync', (o) => function (p, d) { const r = o.apply(this, arguments); write(String(p), d && d.length); return r; });
  wrap(fsp, 'appendFile', (o) => async function (p, d) { const r = await o.apply(this, arguments); write(String(p), d && d.length); return r; });
  for (const tgt of [fs]) { wrap(tgt, 'fsyncSync', (o) => function () { S.fsync++; inc(S.ops, 'fsync:sync-fd'); return o.apply(this, arguments); }); wrap(tgt, 'fsync', (o) => function () { S.fsync++; inc(S.ops, 'fsync:cb-fd'); return o.apply(this, arguments); }); }
  wrap(fsp, 'rename', (o) => async function (a, b) { inc(S.ops, `rename:${cls(String(b))}:${kind(b)}`); return o.apply(this, arguments); });
  for (const n of ['readdir', 'stat', 'lstat', 'realpath', 'unlink']) wrap(fsp, n, (o) => async function (p) { inc(S.ops, `${n}:${cls(String(p))}`); return o.apply(this, arguments); });
  for (const n of ['readdirSync', 'statSync', 'existsSync']) wrap(fs, n, (o) => function (p) { inc(S.ops, `${n}:${cls(String(p))}`); return o.apply(this, arguments); });

  // ── hashing ──
  wrap(crypto, 'createHash', (o) => function (alg) {
    const h = o.apply(this, arguments);
    S.hashes++; inc(S.ops, `hash:${alg}`);
    const u = h.update;
    h.update = function (d) { if (d) S.hashBytes += d.length; return u.apply(this, arguments); };
    return h;
  });

  // ── processes ──
  for (const n of ['spawn', 'execFile']) wrap(cp, n, (o) => function (cmd) {
    const c = o.apply(this, arguments);
    const rec = { cmd: path.basename(String(cmd)), at: Date.now() - S.t0, end: null, stage: S.stage };
    const arg = arguments[1];
    if (Array.isArray(arg)) { const a = arg.find(x => /exiftool/i.test(String(x))); if (a) rec.cmd = 'exiftool'; }
    S.spawns.push(rec);
    if (c && c.pid) S.live.set(c.pid, rec);
    if (c && typeof c.once === 'function') c.once('exit', () => { rec.end = Date.now() - S.t0; if (c.pid) S.live.delete(c.pid); });
    return c;
  });

  // ── sampler ──
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  let cpu = process.cpuUsage();
  let metricsT = 0;
  S.timer = setInterval(() => {
    const t = Date.now() - S.t0;
    const c = process.cpuUsage(cpu); cpu = process.cpuUsage();
    const s = { t, stage: S.stage, mainCpuMs: Math.round((c.user + c.system) / 1000), rss: process.memoryUsage().rss, lagMax: Math.round(h.max / 1e6), lagP99: Math.round(h.percentile(99) / 1e6), liveChildren: [...S.live.values()].map(r => r.cmd) };
    h.reset();
    if (t - metricsT >= 1000 && appMetrics) {
      metricsT = t;
      try { const m = appMetrics(); s.procs = m.length; s.procCpu = Math.round(m.reduce((a, x) => a + (x.cpu ? x.cpu.percentCPUUsage : 0), 0)); s.procMemKB = m.reduce((a, x) => a + (x.memory ? x.memory.workingSetSize : 0), 0); } catch { /* */ }
    }
    S.samples.push(s);
    if (getSnapshot) {
      let snap = null; try { snap = getSnapshot(); } catch { /* */ }
      for (const src of ((snap && snap.sources) || [])) {
        const a = src.assessment || {};
        const d = a.dump || {};
        const op = d.op || {};
        const md = op.metadata || {};
        const key = src.label || src.sourceId;
        const tup = [`asmt=${a.state}`, `counts=${!!(a.typeCounts || a.counts)}`, `dates=${!!a.datesReady}`, `done=${a.done || 0}/${a.total || 0}`,
          `op=${op.stage || '-'}`, `rel=${!!op.sourceReleased}`, `meta=${md.state || '-'}`, `opstate=${op.state || '-'}`].join(' ');
        if (S.last.get(key) !== tup) { S.last.set(key, tup); S.transitions.push({ t, card: key, tup }); }
      }
      const present = new Set(((snap && snap.sources) || []).map(x => x.label || x.sourceId));
      for (const k of [...S.last.keys()]) if (!present.has(k) && S.last.get(k) !== 'gone') { S.last.set(k, 'gone'); S.transitions.push({ t, card: k, tup: 'gone' }); }
    }
  }, 100);
  return status();
}

function mark(name, stage) { if (!S) return null; const t = Date.now() - S.t0; S.marks.push({ name, t }); if (stage) S.stage = stage; return t; }
function addRoot(k, r) { S.roots.push([k, r]); try { const rr = fs.realpathSync(r); if (rr !== r) S.roots.push([k, rr]); } catch { /* */ } return true; }

function status() {
  if (!S) return null;
  return {
    t: Date.now() - S.t0, read: S.read, write: S.write, readByStage: S.readByStage, metaWrites: S.metaWrites, metaWriteBytes: S.metaWriteBytes,
    ops: S.ops, hashes: S.hashes, hashBytes: S.hashBytes, fsync: S.fsync,
    perFile: [...S.perFile.entries()].map(([k, n]) => { const [c, p] = k.split('\u0000'); return [c, p, n]; }),
    spawns: S.spawns, liveChildren: [...S.live.values()], marks: S.marks, samples: S.samples, transitions: S.transitions,
  };
}

function reset() { if (!S) return; S.read = {}; S.write = {}; S.perFile = new Map(); S.readByStage = {}; S.metaWrites = {}; S.metaWriteBytes = {}; S.ops = {}; S.hashes = 0; S.hashBytes = 0; S.fsync = 0; S.spawns = S.spawns.filter(r => r.end === null); S.marks = []; S.samples = []; S.transitions = []; S.last = new Map(); S.t0 = Date.now(); }

module.exports = { install, mark, status, reset, addRoot };

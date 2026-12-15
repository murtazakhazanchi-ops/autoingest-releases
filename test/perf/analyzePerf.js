'use strict';
// Summarises a cardLifecyclePerf result: stage durations, read amplification, hashing, fsync, JSON rewrites,
// process lifecycle, CPU, memory and event-loop delay per stage. Prints paths never — counts and sizes only.
//   node test/perf/analyzePerf.js <result.json> [--json]
const fs = require('fs');
const path = require('path');
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const p = r.probe || {};
const MB = 1024 * 1024;
const mb = (n) => (n / MB).toFixed(1);
const out = { scenario: r.scenario, error: r.error ? r.error.split('\n')[0] : null };

// stage durations between consecutive marks
out.marks = (r.marks || []).map((m, i, a) => ({ n: m.n, t: m.t, dt: i ? m.t - a[i - 1].t : 0 }));

// assessment milestones from the companion transitions
const tr = p.transitions || [];
const firstT = (card, re) => { const x = tr.find(e => e.card === card && re.test(e.tup)); return x ? x.t : null; };
out.assessment = {};
out.importStages = {};
for (const card of Object.keys(r.cards || {})) {
  out.assessment[card] = { firstSeen: firstT(card, /./), countsReady: firstT(card, /counts=true/), datesReady: firstT(card, /dates=true/), paused: firstT(card, /asmt=paused/), complete: firstT(card, /asmt=complete/) };
  const stages = {};
  for (const e of tr.filter(x => x.card === card)) { const m = /op=(\S+)/.exec(e.tup); if (m && m[1] !== '-' && stages[m[1]] === undefined) stages[m[1]] = e.t; const rel = /rel=true/.test(e.tup); if (rel && stages.released === undefined) stages.released = e.t; const md = /meta=(\S+)/.exec(e.tup); if (md && md[1] !== '-' && stages[`meta:${md[1]}`] === undefined) stages[`meta:${md[1]}`] = e.t; }
  out.importStages[card] = stages;
}

// read amplification: bytes read per file / file size (card files by basename; archive copies likewise)
const sizes = {};
for (const c of Object.values(r.cardInfo || {})) Object.assign(sizes, c.sizes || {});
const amp = { card: {}, archive: {}, staging: {} };
// one entry per (location, file name): mount-path, realpath and the card's Trash copy of the same photo add up
const agg = new Map();
for (const [cls, file, n] of p.perFile || []) { const b = path.basename(file).replace(/ \d{2}-\d{2}-\d{2}-\d{3}(\.\w+)$/, '$1'); const k = cls + '\u0000' + b; agg.set(k, (agg.get(k) || 0) + n); }
for (const [k, n] of agg) {
  const [cls, b] = k.split('\u0000');
  const sz = sizes[b];
  if (!sz || !amp[cls]) continue;
  const ext = path.extname(b).toUpperCase();
  (amp[cls][ext] = amp[cls][ext] || []).push(n / sz);
}
const dist = (a) => { if (!a || !a.length) return null; const s = a.slice().sort((x, y) => x - y); const q = (f) => s[Math.min(s.length - 1, Math.floor(f * s.length))]; return { files: s.length, min: +s[0].toFixed(2), median: +q(0.5).toFixed(2), p90: +q(0.9).toFixed(2), max: +s[s.length - 1].toFixed(2), mean: +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(2) }; };
out.readAmplification = Object.fromEntries(Object.entries(amp).map(([c, byExt]) => [c, Object.fromEntries(Object.entries(byExt).map(([e, a]) => [e, dist(a)]))]));
const cardBytes = Object.values(r.cardInfo || {}).reduce((a, c) => a + c.bytes, 0);
out.bytes = { cardMediaMB: mb(cardBytes), readMB: Object.fromEntries(Object.entries(p.read || {}).map(([k, v]) => [k, mb(v)])), writeMB: Object.fromEntries(Object.entries(p.write || {}).map(([k, v]) => [k, mb(v)])), cardReadPerCardByte: cardBytes ? +((p.read || {}).card / cardBytes).toFixed(2) : null };
out.readByStageMB = Object.fromEntries(Object.entries(p.readByStage || {}).map(([k, v]) => [k, mb(v)]));
out.hash = { createHash: p.hashes, hashedMB: mb(p.hashBytes || 0), hashedPerCardByte: cardBytes ? +((p.hashBytes || 0) / cardBytes).toFixed(2) : null };
out.fsync = p.fsync;
out.metaWrites = p.metaWrites; out.metaWriteKB = Object.fromEntries(Object.entries(p.metaWriteBytes || {}).map(([k, v]) => [k, Math.round(v / 1024)]));
out.ops = p.ops;

// processes
const sp = p.spawns || [];
const byCmd = {};
for (const s of sp) { const o = (byCmd[s.cmd] = byCmd[s.cmd] || { spawned: 0, aliveAtEnd: 0, stages: {} }); o.spawned++; if (s.end === null) o.aliveAtEnd++; o.stages[s.stage] = (o.stages[s.stage] || 0) + 1; }
out.processes = byCmd;
const samples = p.samples || [];
out.peakLiveChildren = samples.reduce((m, s) => Math.max(m, (s.liveChildren || []).length), 0);
out.peakElectronProcs = samples.reduce((m, s) => Math.max(m, s.procs || 0), 0);

// per-stage CPU / lag / memory
const st = {};
for (const s of samples) {
  const o = (st[s.stage] = st[s.stage] || { ms: 0, mainCpuMs: 0, lagMax: 0, lagP99Max: 0, rssMaxMB: 0, procCpuAvg: [], memMaxMB: 0 });
  o.ms += 100; o.mainCpuMs += s.mainCpuMs; o.lagMax = Math.max(o.lagMax, s.lagMax); o.lagP99Max = Math.max(o.lagP99Max, s.lagP99); o.rssMaxMB = Math.max(o.rssMaxMB, Math.round(s.rss / MB));
  if (s.procCpu !== undefined) o.procCpuAvg.push(s.procCpu); if (s.procMemKB) o.memMaxMB = Math.max(o.memMaxMB, Math.round(s.procMemKB / 1024));
}
for (const o of Object.values(st)) { o.mainCpuPct = o.ms ? Math.round(o.mainCpuMs / o.ms * 100) : 0; o.procCpuAvg = o.procCpuAvg.length ? Math.round(o.procCpuAvg.reduce((a, b) => a + b, 0) / o.procCpuAvg.length) : null; }
out.perStage = st;
// external process CPU per stage (ExifTool is outside Electron): cumulative cpu-seconds deltas mapped onto marks
if (r.ext && r.ext.length && r.wallStart) {
  const marks = (r.marks || []).map(m => ({ n: m.n, at: r.wallStart + m.t }));
  const extStage = {};
  for (let i = 1; i < r.ext.length; i++) {
    const a = r.ext[i - 1], b = r.ext[i];
    const m = marks.filter(x => x.at <= b.at).pop();
    const k = m ? m.n : 'before';
    const o = (extStage[k] = extStage[k] || { wallS: 0, exiftoolCpuS: 0, electronCpuS: 0, exiftoolMaxProcs: 0, exiftoolMaxRssMB: 0 });
    o.wallS += (b.at - a.at) / 1000;
    for (const kind of ['exiftool', 'electron']) {
      const d = ((b.procs[kind] || {}).cpuS || 0) - ((a.procs[kind] || {}).cpuS || 0);
      if (d > 0) o[kind + 'CpuS'] += d;
    }
    o.exiftoolMaxProcs = Math.max(o.exiftoolMaxProcs, (b.procs.exiftool || {}).n || 0);
    o.exiftoolMaxRssMB = Math.max(o.exiftoolMaxRssMB, Math.round(((b.procs.exiftool || {}).rssKB || 0) / 1024));
  }
  for (const o of Object.values(extStage)) { o.wallS = +o.wallS.toFixed(1); o.exiftoolCpuS = +o.exiftoolCpuS.toFixed(1); o.electronCpuS = +o.electronCpuS.toFixed(1); o.exiftoolCores = o.wallS ? +(o.exiftoolCpuS / o.wallS).toFixed(2) : 0; }
  out.extByStageEndingAtMark = extStage;
  const last = r.ext[r.ext.length - 1];
  out.exiftoolAtEnd = last.procs.exiftool || null;
}
out.integrity = r.integrity; out.archiveFiles = r.archiveFiles;
out.cards = Object.fromEntries(Object.entries(r.cards || {}).map(([k, v]) => [k, { eject: v.eject, op: v.op && { state: v.op.state, meta: v.op.metadata && v.op.metadata.state }, cleanup: v.cleanup && v.cleanup.summary, cacheHits: v.cacheHits }]));
if (process.argv.includes('--json')) console.log(JSON.stringify(out)); else console.log(JSON.stringify(out, null, 1));

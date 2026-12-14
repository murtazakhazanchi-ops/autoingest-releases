'use strict';
/**
 * rc14HotfixCaptureAssessment.test.js — RC.14 hotfix, fast capture-date discovery (cardAssessmentService +
 * captureMetadataCache). Pure: no Electron, no ExifTool (reads are injected).
 *
 *   - batched reads: one batch call per chunk (≤ READ_CHUNK files), results identical to per-file reads;
 *     a file the batch could not read — or a whole failed batch — is read on its own (never lost, never guessed);
 *   - Stage 1: counts by type are published before any capture date is read; no summary until dates are final;
 *   - a large card never holds back the next card's assessment;
 *   - the cache: same volume + same unchanged file only; another card with the same label and file names is
 *     never served; a changed file is a miss; nothing is cached without a volume identity.
 */
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { createCardAssessor, READ_CHUNK } = require('../services/cardAssessmentService');
const { createCaptureMetadataCache } = require('../services/captureMetadataCache');

const exif = (rawValue) => ({ rawValue });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const until = Date.now() + ms;
  while (!fn()) { if (Date.now() > until) throw new Error('timed out'); await sleep(5); }
}

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { failed++; console.log(`  FAIL — ${name}`); console.log(err); }
}

/** n RAW files on mount `mp`, 30 s apart from 23:58 (crosses midnight). */
function card(mp, n, prefix = 'IMG_') {
  const files = [], tags = {};
  for (let i = 0; i < n; i++) {
    const p = `${mp}/DCIM/${prefix}${String(i).padStart(4, '0')}.CR3`;
    files.push({ path: p, name: path.basename(p), type: 'raw', size: 2_000_000, modifiedAt: '2026-01-01T00:00:00.000Z' });
    const s = 58 * 60 + i * 30, h = 23 + Math.floor(s / 3600), d = h >= 24 ? '14' : '13';
    const hh = String(h % 24).padStart(2, '0'), mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0'), ss = String(s % 60).padStart(2, '0');
    tags[p] = { DateTimeOriginal: exif(`2026:12:${d} ${hh}:${mm}:${ss}`) };
  }
  return { files, tags };
}

(async () => {
  console.log('rc14HotfixCaptureAssessment');

  await t('batched reads: ≤ READ_CHUNK files per batch call; evidence identical to per-file reads', async () => {
    const { files, tags } = card('/V', 250);
    const batches = [];
    const run = async (batched) => {
      const a = createCardAssessor({
        listMedia: async () => files, statMount: async () => ({ dev: 1, ino: 1 }),
        readTags: async (p) => tags[p],
        ...(batched ? { readTagsBatch: async (list) => { batches.push(list.length); return list.map(f => ({ ok: true, value: { tags: tags[f.path], id: {}, makerNotesRead: true } })); } } : {}),
      });
      a.sync([{ sourceId: 's', mountpoint: '/V', label: 'EOS_DIGITAL' }]);
      await waitFor(() => a.get('s')?.state === 'complete');
      const j = a.get('s'); a.shutdown(); return j;
    };
    const per = await run(false), bat = await run(true);
    assert.ok(batches.length >= Math.ceil(250 / READ_CHUNK) && batches.every(n => n <= READ_CHUNK), `batches ${batches}`);
    assert.equal(batches.reduce((x, y) => x + y, 0), 250);
    assert.deepEqual(bat.records.map(r => r.evidence), per.records.map(r => r.evidence));
    assert.equal(bat.records.filter(r => r.evidence.date === '2026-12-14').length, per.records.filter(r => r.evidence.date === '2026-12-14').length);
    assert.ok(per.records.some(r => r.evidence.date === '2026-12-14') && per.records.some(r => r.evidence.date === '2026-12-13'), 'crosses midnight');
  });

  await t('a file the batch could not read, and a whole failed batch, are read on their own — never lost', async () => {
    const { files, tags } = card('/V', 150);
    const single = [];
    let call = 0;
    const a = createCardAssessor({
      listMedia: async () => files, statMount: async () => ({ dev: 1, ino: 1 }),
      readTags: async (p) => { single.push(p); return tags[p]; },
      readTagsBatch: async (list) => {
        if (call++ === 1) throw new Error('task failed');           // second chunk: whole batch fails
        return list.map((f, k) => (k === 3 ? { ok: false, error: new Error('unreadable') } : { ok: true, value: { tags: tags[f.path], id: {}, makerNotesRead: true } }));
      },
    });
    a.sync([{ sourceId: 's', mountpoint: '/V', label: 'X' }]);
    await waitFor(() => a.get('s')?.state === 'complete');
    const j = a.get('s'); a.shutdown();
    assert.equal(j.records.length, 150);
    assert.equal(j.records.filter(r => r.evidence.status === 'dated').length, 150, 'every file dated from its own tags');
    assert.equal(single.length, 1 + (150 - READ_CHUNK), 'the failed file + every file of the failed batch were read singly');
  });

  await t('Stage 1: counts by type are published before any date is read; no summary until dates are final', async () => {
    const { files, tags } = card('/V', 20);
    files.push({ path: '/V/DCIM/MVI_0001.MOV', name: 'MVI_0001.MOV', type: 'video', size: 9e6, modifiedAt: '2026-01-01T00:00:00.000Z' });
    let release;
    const gate = new Promise(r => { release = r; });
    const a = createCardAssessor({
      listMedia: async () => files, statMount: async () => ({ dev: 1, ino: 1 }),
      readTags: async (p) => tags[p] || {},
      readTagsBatch: async (list) => { await gate; return list.map(f => ({ ok: true, value: { tags: tags[f.path] || {}, id: {}, makerNotesRead: true } })); },
    });
    a.sync([{ sourceId: 's', mountpoint: '/V', label: 'X' }]);
    await waitFor(() => a.get('s')?.state === 'reading');
    const j = a.get('s');
    assert.deepEqual(j.typeCounts, { raw: 20, video: 1 });
    assert.equal(j.total, 21);
    assert.equal(j.done, 0);
    assert.equal(j.datesReady, false, 'no dates (so no "0 new" summary) while reading');
    release();
    await waitFor(() => a.get('s')?.state === 'complete');
    assert.equal(a.get('s').datesReady, true);
    a.shutdown();
  });

  await t('a large card never holds back the next card: the small card completes while the large one still reads', async () => {
    const big = card('/BIG', 600, 'BIG_'), small = card('/SMALL', 10, 'SML_');
    const tags = { ...big.tags, ...small.tags };
    const a = createCardAssessor({
      listMedia: async (mp) => (mp === '/BIG' ? big.files : small.files), statMount: async () => ({ dev: 1, ino: 1 }),
      readTags: async (p) => tags[p],
      readTagsBatch: async (list) => { if (list[0].path.startsWith('/BIG')) await sleep(60); return list.map(f => ({ ok: true, value: { tags: tags[f.path], id: {}, makerNotesRead: true } })); },
    });
    a.sync([{ sourceId: 'big', mountpoint: '/BIG', label: 'EOS_DIGITAL' }]);
    await waitFor(() => a.get('big')?.state === 'reading');
    a.sync([{ sourceId: 'big', mountpoint: '/BIG', label: 'EOS_DIGITAL' }, { sourceId: 'small', mountpoint: '/SMALL', label: 'EOS_DIGITAL' }]);
    await waitFor(() => a.get('small')?.state === 'complete');
    assert.notEqual(a.get('big').state, 'complete', 'the small card finished first');
    assert.equal(a.get('small').records.length, 10);
    assert.ok(a.get('small').records.every(r => r.path.startsWith('/SMALL')), 'its own files only');
    await waitFor(() => a.get('big')?.state === 'complete', 10000);
    a.shutdown();
  });

  await t('cache: same volume + unchanged file only; same label/names on another card never served; a change is a miss', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-capcache-'));
    try {
      fs.mkdirSync(path.join(dir, 'A', 'DCIM'), { recursive: true });
      const fA = path.join(dir, 'A', 'DCIM', 'IMG_0001.CR3');
      fs.writeFileSync(fA, Buffer.alloc(1000, 1));
      const st = fs.statSync(fA);
      const file = { path: fA, size: 1000, modifiedAt: st.mtime.toISOString() };
      const cache = createCaptureMetadataCache();
      const volA = { id: 'UUID-A', mountpoint: path.join(dir, 'A') };
      const read = { tags: { DateTimeOriginal: exif('2026:12:13 10:00:00') }, id: { 'IFD0:Make': 'Canon' }, makerNotesRead: true };
      await cache.set(volA, file, read, { status: 'dated', date: '2026-12-13', time: '10:00:00', source: 'DateTimeOriginal', confidence: 'high' });
      assert.deepEqual(await cache.get(volA, file), read, 'hit: same volume, same unchanged file');
      // same card re-mounted elsewhere ("EOS_DIGITAL 1"): same volume identity, relative path → hit
      fs.mkdirSync(path.join(dir, 'A1', 'DCIM'), { recursive: true });
      const fA1 = path.join(dir, 'A1', 'DCIM', 'IMG_0001.CR3');
      fs.copyFileSync(fA, fA1); fs.utimesSync(fA1, st.atime, st.mtime);
      const st1 = fs.statSync(fA1);
      // a copy has another inode → a miss (validity includes the inode): never trusted across files
      assert.equal(await cache.get({ id: 'UUID-A', mountpoint: path.join(dir, 'A1') }, { path: fA1, size: 1000, modifiedAt: st1.mtime.toISOString() }), null);
      // ANOTHER card (different volume identity) with the same name, size and time → never served
      await cache.set(volA, file, read, {});
      assert.equal(await cache.get({ id: 'UUID-B', mountpoint: path.join(dir, 'A') }, file), null);
      // no volume identity → nothing cached or served
      assert.equal(await cache.get({ id: null, mountpoint: path.join(dir, 'A') }, file), null);
      // the file changes (rewritten, new mtime) → miss, stale entry dropped
      fs.writeFileSync(fA, Buffer.alloc(1000, 2));
      const later = new Date(st.mtimeMs + 5000); fs.utimesSync(fA, later, later);
      assert.equal(await cache.get(volA, { ...file, modifiedAt: later.toISOString() }), null);
      assert.ok(cache.stats().stale >= 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t('assessor + cache: a re-assessed card is served from the cache; a different volume identity reads again', async () => {
    const { files, tags } = card('/V', 120);
    let batchReads = 0;
    const cache = { m: new Map(), async get(v, f) { return this.m.get(v.id + f.path) || null; }, async set(v, f, read) { this.m.set(v.id + f.path, read); } };
    let vol = { id: 'UUID-1', mountpoint: '/V' };
    const mk = () => createCardAssessor({
      listMedia: async () => files, statMount: async () => ({ dev: 1, ino: 1 }), cache, volumeKey: async () => vol,
      readTags: async (p) => tags[p],
      readTagsBatch: async (list) => { batchReads += list.length; return list.map(f => ({ ok: true, value: { tags: tags[f.path], id: {}, makerNotesRead: true } })); },
    });
    const run = async () => { const a = mk(); a.sync([{ sourceId: 's', mountpoint: '/V', label: 'X' }]); await waitFor(() => a.get('s')?.state === 'complete'); const j = a.get('s'); a.shutdown(); return j; };
    const first = await run();
    assert.equal(batchReads, 120);
    const second = await run();
    assert.equal(batchReads, 120, 'nothing read again');
    assert.equal(second.cacheHits, 120);
    assert.deepEqual(second.records.map(r => r.evidence), first.records.map(r => r.evidence));
    vol = { id: 'UUID-2', mountpoint: '/V' };
    await run();
    assert.equal(batchReads, 240, 'another volume identity is read in full');
  });

  console.log(`rc14HotfixCaptureAssessment: ${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
  process.exit(failed ? 1 : 0);
})();

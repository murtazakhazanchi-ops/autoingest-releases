'use strict';

// Recovery manifest at event scale: 100 → 10,000 imported files across two events (Direct Archive
// multi-component, Local First Event Dump) and two photographers, RAW+JPEG pairs plus video.
//
// For every size the REAL manifest writer (_writeBatchManifest → metadataQueueStore) writes the
// manifests; the test then checks:
//   • size grows linearly (bytes per file roughly constant from 100 to 10,000),
//   • every manifest entry's frozen expectation equals the one the old whole-groups evidence resolved,
//     and RAW/JPEG/video classification + the RAW .xmp sidecar association are intact,
//   • a crash mid-batch (some files complete, some mid-write, some never started) followed by the REAL
//     resumeInterruptedBatches resumes exactly the unfinished non-video files — none missing, none
//     twice, each with its frozen expectation — and a second restart resumes nothing.
//
// Run with the real Electron binary (exifService needs app.getPath):
//   node_modules/.bin/electron --no-sandbox --user-data-dir=<tmp> test/metadataManifestScaleRecovery.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

process.env.AUTOINGEST_METADATA_QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-mq-scale-queue-'));

const queueStore = require('../main/metadataQueueStore');
const exifService = require('../main/exifService');
const recovery = require('../main/metadataQueueRecovery');
const { resolveExpectedMetadata } = require('../services/metadataExpectationService');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

const SIZES = [100, 1000, 2000, 5000, 10000];
const comp = (folderName, location) => ({ folderName, location, city: 'Surat', country: 'India', types: ['Majlis'], additionalKeywords: [] });
const ARCH = '/arch/Coll/1448-05-01 _01-Majlis', STAGE = '/staging/Coll/1448-05-01 _02-Waaz';

/** One import of n files split into 4 batches: 2 events × 2 photographers; RAW+JPEG pairs, every 50th a video. */
function plan(n, tag) {
  const batches = [];
  const per = Math.ceil(n / 4);
  for (const [ev, scope, root] of [['A', 'component', ARCH], ['B', 'dump', STAGE]]) {
    for (const photographer of ['Testali Bhai', 'Testzainab Bai']) {
      const files = [];
      for (let i = 0; i < per && batches.length * per + files.length < n; i++) {
        const stem = `${ev}${photographer[4]}_${String(i).padStart(5, '0')}`;
        const ext = i % 50 === 49 ? '.MP4' : i % 2 ? '.JPG' : '.CR3';
        const src = `/Volumes/CARD_${tag}/DCIM/100CANON/${stem}${ext}`;
        const dest = scope === 'dump' ? `${root}/Dump/${photographer}/${stem}${ext}` : `${root}/${i % 3 ? '01 Majlis' : '02 Majlis'}/${photographer}/${stem}${ext}`;
        files.push({ src, dest });
      }
      const groups = scope === 'dump'
        ? [{ id: 'dump', subEventId: null, files: files.map(f => f.src), metadataTags: [] }]
        : [
          { id: 'g1', subEventId: '01 Majlis', files: files.filter((_, i) => i % 3).map(f => f.src), metadataTags: ['Majlis'] },
          { id: 'g2', subEventId: '02 Majlis', files: files.filter((_, i) => !(i % 3)).map(f => f.src), metadataTags: ['Majlis'] },
        ];
      const context = {
        ...(scope === 'dump' ? { scope: 'dump' } : {}), photographer, hijriDate: '1 Jumada al-Ula 1448',
        eventJsonPath: `${root}/event.json`, eventCity: 'Surat',
        diskComponents: [comp('01 Majlis', 'Hall A'), comp('02 Majlis', 'Hall B')], groups,
      };
      batches.push({ id: `scale-${tag}-${ev}-${photographer[4]}`, files, context });
    }
  }
  return batches;
}

async function writeAll(batches) {
  let bytes = 0;
  for (const b of batches) {
    const resolved = b.files.map(f => ({ file: f, ...exifService._resolveForFile(f, b.context) }));
    const r = await exifService._writeBatchManifest(b.id, resolved, b.context);
    assert.equal(r.ok, true, `manifest written for ${b.id}`);
    bytes += (await fsp.stat(path.join(process.env.AUTOINGEST_METADATA_QUEUE_DIR, `${b.id}.manifest.json`))).size;
  }
  return bytes;
}

(async () => {
  console.log('metadataManifestScaleRecovery');
  const perFile = {};

  for (const n of SIZES) {
    await t(`${n.toLocaleString()} files: manifests written, expectations exact, crash → resume exactly the unfinished files`, async () => {
      const batches = plan(n, n);
      const t0 = Date.now();
      const bytes = await writeAll(batches);
      perFile[n] = bytes / n;
      console.log(`    manifest ${(bytes / 1048576).toFixed(2)} MB total, ${Math.round(bytes / n)} B/file, written in ${Date.now() - t0} ms`);

      // Expectations: every entry equals the whole-groups resolution (sampled above 2,000 — the old
      // resolution is itself O(n) per file).
      const step = n > 2000 ? Math.ceil(n / 800) : 1;
      for (const b of batches) {
        const m = await queueStore.readManifest(b.id);
        assert.equal(m.files.length, b.files.length, 'one entry per file');
        assert.equal(new Set(m.files.map(f => f.dest)).size, b.files.length, 'no duplicate entries');
        for (let i = 0; i < m.files.length; i += step) {
          const e = m.files[i], f = b.files[i];
          assert.equal(e.dest, f.dest);
          const ext = path.extname(f.dest);
          assert.equal(e.isVideo, ext === '.MP4');
          assert.equal(e.isRaw, ext === '.CR3');
          if (e.isVideo) { assert.equal(e.expectation, null); continue; }
          const old = resolveExpectedMetadata({ ...exifService.buildEvidence(f, b.context), groups: b.context.groups });
          assert.deepEqual(e.expectation, old, `expectation for ${path.basename(f.dest)}`);
          assert.equal(e.expectation.status, 'resolved', 'every file resolves');
          if (e.isRaw) assert.equal(exifService.classifyForVerification(e.dest).verifyPath, e.dest.replace(/\.CR3$/, '.xmp'));
        }
      }

      // Crash: per batch, first third complete, next sixth mid-write, rest never started.
      const expected = new Map();
      for (const b of batches) {
        const third = Math.floor(b.files.length / 3), sixth = Math.floor(b.files.length / 6);
        for (let i = 0; i < b.files.length; i++) {
          const f = b.files[i];
          const video = f.dest.endsWith('.MP4');
          if (i < third) await queueStore.appendJournalEntry(b.id, video ? { dest: f.dest, status: 'excluded', classification: 'excluded' } : { dest: f.dest, status: 'complete', classification: 'complete' });
          else {
            if (i < third + sixth) await queueStore.appendJournalEntry(b.id, { dest: f.dest, status: 'writing' });
            if (!video) expected.set(`${b.id}|${f.dest}`, (await queueStore.readManifest(b.id)).files[i].expectation);
          }
        }
      }

      const resumed = [];
      const origResume = exifService.resumeFrozenFile;
      exifService.resumeFrozenFile = async (batchId, entry) => {
        resumed.push(`${batchId}|${entry.dest}`);
        assert.deepEqual(entry.expectation, expected.get(`${batchId}|${entry.dest}`), 'resumed with its frozen expectation');
        await queueStore.appendJournalEntry(batchId, { dest: entry.dest, status: 'complete', classification: 'complete' });
        return { classification: 'complete' };
      };
      try {
        const s1 = await recovery.resumeInterruptedBatches();
        assert.equal(new Set(resumed).size, resumed.length, 'no file resumed twice');
        assert.deepEqual([...resumed].sort(), [...expected.keys()].sort(), 'exactly the unfinished non-video files resumed');
        assert.equal(s1.filesResumed, expected.size);
        for (const b of batches) {
          const m = await queueStore.readManifest(b.id);
          if (!m) continue; // compacted (event.json persisted) — nothing left to resume
          const states = queueStore.computeFileStates(m, await queueStore.readJournal(b.id));
          for (const [dest, st] of states) assert.notEqual(st.status, 'interrupted', `${path.basename(dest)} left interrupted`);
        }
        const before = resumed.length;
        await recovery.resumeInterruptedBatches();
        assert.equal(resumed.length, before, 'a second restart resumes nothing');
      } finally {
        exifService.resumeFrozenFile = origResume;
      }
    });
  }

  await t('manifest size is linear in file count (bytes/file within ±25% from 100 to 10,000)', () => {
    const vals = SIZES.map(n => perFile[n]).filter(Boolean);
    assert.equal(vals.length, SIZES.length, 'every size measured');
    const base = perFile[1000];
    for (const n of SIZES) assert.ok(Math.abs(perFile[n] - base) / base < 0.25, `${n}: ${Math.round(perFile[n])} B/file vs ${Math.round(base)}`);
  });

  console.log(`${passed} passed`);
  await exifService.shutdown().catch(() => {});
  await fsp.rm(process.env.AUTOINGEST_METADATA_QUEUE_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode || 0);
})();

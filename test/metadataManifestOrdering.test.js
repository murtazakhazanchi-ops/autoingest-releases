'use strict';

// Companion stabilization — metadata durability with overlapping imports. Real exifService queue, real
// ExifTool (slowed in THIS process by wrapping ExifTool.prototype.write), isolated temp queue directory.
//
// Before the fix a batch's crash-recovery manifest was written by a job on the SHARED metadata queue, so a
// second batch queued behind an earlier batch's file writes had no durable manifest until those writes had
// drained; a crash in that window left the second import's metadata unrecorded and never resumed.
//
// Run with the real Electron binary (exifService needs app.getPath through logger/settings):
//   node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --no-sandbox \
//     --user-data-dir=<isolated tmp dir> test/metadataManifestOrdering.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

process.env.AUTOINGEST_METADATA_QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-mq-order-queue-'));

const queueStore = require('../main/metadataQueueStore');
const { applyBatch, getBatchStatus, shutdown } = require('../main/exifService');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const ctx = (photographer) => ({ photographer, hijriDate: '1448-02-10', eventDescription: 'Waaz Mubarak', groups: [],
  diskComponents: [{ location: 'Hall B', city: 'Surat', country: 'India', types: ['Majlis'], folderName: null }] });

async function files(dir, prefix, n) {
  await fsp.mkdir(dir, { recursive: true });
  const out = [];
  for (let i = 1; i <= n; i++) {
    const p = path.join(dir, `${prefix}_${String(i).padStart(4, '0')}.cr2`);
    await fsp.writeFile(p, Buffer.from(`raw-bytes-${prefix}-${i}`));
    out.push({ src: p, dest: p });
  }
  return out;
}

(async () => {
  console.log('metadataManifestOrdering (real exifService queue, slowed ExifTool)');
  const { ExifTool } = require('exiftool-vendored');
  const orig = ExifTool.prototype.write;
  ExifTool.prototype.write = async function (...a) { await new Promise(r => setTimeout(r, 400)); return orig.apply(this, a); };
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-mq-order-'));

  await t('a second batch\'s manifest is durable at once — not after the first batch\'s queued file writes', async () => {
    const a = await files(path.join(root, 'A', 'Testali Bhai'), 'A', 12);
    const b = await files(path.join(root, 'B', 'Testzainab Bai'), 'B', 4);
    const idA = `order-a-${Date.now()}`, idB = `order-b-${Date.now()}`;
    applyBatch(idA, a, ctx('Testali Bhai'), null);
    // let batch A start writing (its file jobs now fill the shared queue)
    for (let i = 0; i < 100 && !((getBatchStatus(idA) || {}).done > 0 || (getBatchStatus(idA) || {}).files?.some(f => f.status === 'writing')); i++) await new Promise(r => setTimeout(r, 50));
    applyBatch(idB, b, ctx('Testzainab Bai'), null);
    await new Promise(r => setTimeout(r, 400));
    const stA = getBatchStatus(idA);
    assert.ok(stA.done < stA.total, `batch A is still writing (${stA.done}/${stA.total}) — the window under test`);
    const mB = await queueStore.readManifest(idB);
    assert.ok(mB && mB.files && mB.files.length === 4, 'batch B\'s manifest is on disk while A is still writing');
    assert.ok((await queueStore.listActiveBatchIds()).includes(idB), 'a crash now would find batch B for resume');
    for (let i = 0; i < 400; i++) { const s = getBatchStatus(idB); if (s && s.done + s.failed + s.skipped >= s.total) break; await new Promise(r => setTimeout(r, 50)); }
    const sB = getBatchStatus(idB);
    assert.equal(sB.done, 4, 'batch B still completes normally');
  });

  ExifTool.prototype.write = orig;
  console.log(`${passed} passed`);
  await shutdown().catch(() => {});
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(process.env.AUTOINGEST_METADATA_QUEUE_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode || 0);
})();

'use strict';
/**
 * exifPoolShutdownRead.test.js — a tag read that meets the shared ExifTool pool while it is being shut down
 * (the main window closing → window-all-closed → exifService.shutdown) is retried once on a fresh pool instead
 * of failing. Before the fix, Source Cleanup's image-data verification failed for the files being checked at
 * that moment ("Could not verify against the archive copy") and kept them on the card.
 *
 * Uses the real bundled ExifTool and a synthetic JPEG in a temp folder. Electron is stubbed.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'electron') return { app: { getPath: () => os.tmpdir(), isPackaged: false, getAppPath: () => ROOT }, BrowserWindow: { getAllWindows: () => [] } };
  return origLoad.apply(this, arguments);
};
const exif = require('../main/exifService');
const { noiseJpeg } = require('./support/eventDumpLiveHelpers');

const hashOf = (grouped) => Object.values(grouped || {}).find(v => typeof v === 'string' && /^[0-9a-f]{32,}$/i.test(v)) || null;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-exif-pool-'));
  let failures = 0;
  try {
    const jpg = path.join(dir, 'SYN_0001.JPG');
    fs.writeFileSync(jpg, await noiseJpeg(ROOT, 200, 200));
    const want = hashOf(await exif.readGroupedTags(jpg, ['ImageDataHash']));
    assert.ok(want, 'the synthetic JPEG has an image-data hash');

    // reads in flight while the pool ends, plus one started right after shutdown began
    const inFlight = Array.from({ length: 8 }, () => exif.readGroupedTags(jpg, ['ImageDataHash']).then(hashOf, e => `ERR ${e.message.split('\n')[0]}`));
    const down = exif.shutdown();
    const late = await new Promise(r => setTimeout(() => exif.readGroupedTags(jpg, ['ImageDataHash']).then(hashOf, e => r(`ERR ${e.message.split('\n')[0]}`)).then(r), 5));
    const got = await Promise.all(inFlight);
    await down;
    assert.deepEqual(got, Array(8).fill(want), `every read during shutdown returns the hash (${JSON.stringify(got)})`);
    assert.equal(late, want, 'a read started while the pool is ending gets a fresh pool');
    console.log('  ok — reads that meet an ending ExifTool pool are retried once on a fresh pool');

    // a genuine read error is NOT retried into success
    const missing = await exif.readGroupedTags(path.join(dir, 'NOPE.JPG'), ['ImageDataHash']).then(g => hashOf(g), () => 'error');
    assert.ok(missing === null || missing === 'error', 'a missing file never yields a hash');
    console.log('  ok — a missing file still yields no hash');
  } catch (err) {
    failures++;
    console.error('  FAIL —', err.message);
  } finally {
    await exif.shutdown().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `exifPoolShutdownRead: ${failures} FAILURE(S)` : 'exifPoolShutdownRead: 2 passed');
  process.exit(failures ? 1 : 0);
})();

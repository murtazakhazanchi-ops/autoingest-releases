'use strict';

// RC.16 correction — Sort QMZ Photos orders by the ORIGINAL capture time, through the same resolver as the
// Import Workspace (services/captureTimeResolver.js) and the same comparator (renderer/captureTime.js), never a
// filesystem time. Real ExifTool-tagged RAW (TIFF-structured, Canon make/model) and JPEG fixtures; the real
// main/qmzService.js scanRoot() + resolveCaptureDates(); the renderer comparator loaded as-is.
//
// Run: node test/qmzCaptureChronology.test.js

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
// main/qmzService and main/exifService log through services/logger (Electron's userData) — silent under plain node.
require.cache[require.resolve('../services/logger')] = { id: 'logger', filename: require.resolve('../services/logger'), loaded: true, exports: { log: () => {} } };
const { createFixtureMaker } = require('./support/captureFixtures');

let failures = 0, passes = 0;
const check = (c, m) => { if (c) { passes++; console.log('[qmz-chrono] PASS —', m); } else { failures++; console.log('[qmz-chrono] FAIL —', m); } };

function loadCaptureTime() {
  const sandbox = { window: {}, document: { getElementById: () => null } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer', 'captureTime.js'), 'utf8'), sandbox);
  return sandbox.window.CaptureTime;
}
const CT = loadCaptureTime();
const order = (files, dir = 'asc') => [...files].sort((a, b) => CT.compare(a, b, dir)).map(f => f.name);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-qmz-chrono-'));
  const qmzRoot = path.join(work, 'qmz');
  const fx = await createFixtureMaker(work);
  const qmz = require(path.join(ROOT, 'main', 'qmzService'));
  const resolver = require(path.join(ROOT, 'services', 'captureTimeResolver'));
  const exifService = require(path.join(ROOT, 'main', 'exifService'));
  const LATE = new Date('2026-12-15T21:00:00Z');   // the archive copy's filesystem time (an import, hours later)
  const pg = (name) => path.join(qmzRoot, '_Unsequenced', name);

  try {
    // ── 1. The operator's case: a rapid series; one file's filesystem time is unrelated to its capture ──
    const A = pg('Photographer A');
    const series = [];
    for (let i = 0; i < 11; i++) {
      const n = `IMG_${String(4810 + i)}.CR3`;
      series.push(n);
      // 09:33:11.000 … 11.900 — ~11 frames per second; every copy got a different (later) mtime, one much later still
      await fx.make(path.join(A, n), { dto: '2026:12:15 09:33:11', subsec: String(i * 90).padStart(3, '0'), offset: '+05:30',
        mtime: i === 5 ? new Date('2026-12-15T23:59:00Z') : new Date(LATE.getTime() - (10 - i) * 1000) });
    }
    // A later frame with an EARLIER mtime than the series (mtime order ≠ capture order)
    await fx.make(path.join(A, 'IMG_4830.CR3'), { dto: '2026:12:15 09:40:00', mtime: new Date('2026-12-01T00:00:00Z') });

    const scan = await qmz.scanRoot(qmzRoot);
    const filesA = scan.unsequenced['Photographer A'].files;
    check(filesA.length === 12 && filesA.every(f => f.capture === null && f.capturedAtPending === true && f.capturedAt === undefined),
      'scan marks every file "capture time not read yet" — no filesystem time is offered as capture time');
    const res = await qmz.resolveCaptureDates(filesA);
    for (const f of filesA) f.capture = res[f.path];
    check(filesA.every(f => f.capture && f.capture.status === 'dated'), 'every RAW resolved from its EXIF capture tags');
    const f5 = filesA.find(f => f.name === 'IMG_4815.CR3');
    check(f5 && f5.capture.local === '2026-12-15T09:33:11.450' && f5.capture.source === 'SubSecDateTimeOriginal' && f5.capture.offset === '+05:30',
      `the separated frame resolves to its own capture time with subseconds and offset kept as written (${f5 && JSON.stringify(f5.capture)})`);
    check(eq(order(filesA), [...series, 'IMG_4830.CR3']), `Date order follows capture time, not mtime (${order(filesA).join(',')})`);
    check(eq(order(filesA, 'desc'), ['IMG_4830.CR3', ...[...series].reverse()]), 'descending is the exact reverse chronology');

    // ── 2. Sequential names, genuinely non-chronological capture times → capture time wins ──
    const B = pg('Photographer B');
    await fx.make(path.join(B, 'IMG_0001.CR3'), { dto: '2026:12:15 10:00:05' });
    await fx.make(path.join(B, 'IMG_0002.CR3'), { dto: '2026:12:15 10:00:01' });
    await fx.make(path.join(B, 'IMG_0003.CR3'), { dto: '2026:12:15 10:00:03' });
    // equal timestamps, different names → natural name order (IMG_9 before IMG_10)
    await fx.make(path.join(B, 'IMG_10.CR3'), { dto: '2026:12:15 11:00:00' });
    await fx.make(path.join(B, 'IMG_9.CR3'), { dto: '2026:12:15 11:00:00' });
    // midnight crossing
    await fx.make(path.join(B, 'N_2359.CR3'), { dto: '2026:12:15 23:59:59', subsec: '90' });
    await fx.make(path.join(B, 'N_0000.CR3'), { dto: '2026:12:16 00:00:00', subsec: '10' });
    // missing DateTimeOriginal → CreateDate fallback
    await fx.make(path.join(B, 'CD_ONLY.CR3'), { createDate: '2026:12:15 10:00:02' });
    // no capture metadata at all → explicit "no capture date" group, after the chronology, never by mtime
    await fx.make(path.join(B, 'ZZ_NODATE.CR3'), { mtime: new Date('2020-01-01T00:00:00Z') });
    await fx.make(path.join(B, 'AA_NODATE.CR3'), { mtime: new Date('2030-01-01T00:00:00Z') });
    // a JPEG in the same folder (photo type goes through exifr first)
    await fx.make(path.join(B, 'J_0001.JPG'), { dto: '2026:12:15 10:00:04', subsec: '25' });
    const scanB = await qmz.scanRoot(qmzRoot);
    const filesB = scanB.unsequenced['Photographer B'].files;
    const resB = await qmz.resolveCaptureDates(filesB);
    for (const f of filesB) f.capture = resB[f.path];
    const raws = filesB.filter(f => f.type === 'raw');
    check(eq(order(raws), ['IMG_0002.CR3', 'CD_ONLY.CR3', 'IMG_0003.CR3', 'IMG_0001.CR3', 'IMG_9.CR3', 'IMG_10.CR3', 'N_2359.CR3', 'N_0000.CR3', 'AA_NODATE.CR3', 'ZZ_NODATE.CR3']),
      `capture order with CreateDate fallback, equal-time natural ties, midnight crossing and the no-date group last (${order(raws).join(',')})`);
    const cd = filesB.find(f => f.name === 'CD_ONLY.CR3');
    check(cd.capture.source === 'CreateDate', 'missing DateTimeOriginal → CreateDate is used and named as the source');
    const nd = filesB.find(f => f.name === 'ZZ_NODATE.CR3');
    check(nd.capture.status === 'unavailable' && CT.sortKey(nd).group === 'no-capture-date' && CT.label(nd) === 'Capture date unavailable',
      'a file without capture metadata is "Capture date unavailable" in its own group — its filesystem time is not used');
    check(eq(order(raws, 'desc').slice(-2), ['AA_NODATE.CR3', 'ZZ_NODATE.CR3']), 'undated files stay after the chronology in descending order too');
    const jpg = filesB.find(f => f.name === 'J_0001.JPG');
    check(jpg.capture.status === 'dated' && jpg.capture.local === '2026-12-15T10:00:04.250', `JPEG subseconds kept (${JSON.stringify(jpg.capture)})`);

    // ── 3. Different timezone offsets: wall clock as written, never converted ──
    const off = [
      { name: 'TZ_A.CR3', capture: { status: 'dated', local: '2026-12-15T09:00:00.000', offset: '+05:30' } },
      { name: 'TZ_B.CR3', capture: { status: 'dated', local: '2026-12-15T08:30:00.000', offset: '+03:00' } },
    ];
    check(eq(order(off), ['TZ_B.CR3', 'TZ_A.CR3']), 'times with different offsets order by the camera wall clock as written (no timezone conversion)');

    // ── 4. Pending vs final: files still being read never mix into the chronology ──
    const mixed = [
      { name: 'P_1.CR3', capture: null, modifiedAt: '2000-01-01T00:00:00Z' },
      { name: 'D_2.CR3', capture: { status: 'dated', local: '2026-12-15T10:00:00' } },
      { name: 'U_3.CR3', capture: { status: 'unavailable', reason: 'no-capture-metadata' } },
      { name: 'D_1.CR3', capture: { status: 'dated', local: '2026-12-15T09:00:00' } },
      { name: 'X_4.CR3', capture: { status: 'uncertain', reason: 'tags-disagree' } },
    ];
    check(eq(order(mixed), ['D_1.CR3', 'D_2.CR3', 'P_1.CR3', 'U_3.CR3', 'X_4.CR3']), 'dated → still reading → no usable date; a pending file is never placed by its filesystem time');
    check(CT.label(mixed[0]) === 'Reading capture date…', 'a pending file is labelled as still being read');
    // malformed DateTimeOriginal
    check(resolver.resolveFromTags({ DateTimeOriginal: '0000:00:00 00:00:00' }, 'raw').status === 'unavailable', 'a malformed DateTimeOriginal is "unavailable", never a date');
    // determinism: identical names in two folders (equal time) break on path
    const same = [
      { name: 'IMG_1.CR3', path: '/b/IMG_1.CR3', capture: { status: 'dated', local: '2026-12-15T09:00:00' } },
      { name: 'IMG_1.CR3', path: '/a/IMG_1.CR3', capture: { status: 'dated', local: '2026-12-15T09:00:00' } },
    ];
    check(eq([...same].sort((a, b) => CT.compare(a, b, 'asc')).map(f => f.path), ['/a/IMG_1.CR3', '/b/IMG_1.CR3']), 'equal time and equal name → path breaks the tie (deterministic)');

    // ── 5. Cache identity: a moved file (new path) is read again and resolves the same; a failed read is not remembered ──
    const moved = path.join(qmzRoot, '01Q', 'Photographer A', 'IMG_4815.CR3');
    await fsp.mkdir(path.dirname(moved), { recursive: true });
    await fsp.rename(f5.path, moved);
    const st = await fsp.stat(moved);
    const r2 = await qmz.resolveCaptureDates([{ path: moved, size: st.size, modifiedAt: st.mtime.toISOString(), type: 'raw' }]);
    check(r2[moved] && r2[moved].local === '2026-12-15T09:33:11.450', 'after a move into a sequence the file resolves to the same capture time (read from its bytes)');
    // metadata written (XMP sidecar next to a RAW) does not change the RAW's resolved time
    await fsp.writeFile(moved.replace(/\.CR3$/, '.xmp'), '<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>');
    const r3 = await qmz.resolveCaptureDates([{ path: moved, size: st.size, modifiedAt: st.mtime.toISOString(), type: 'raw' }]);
    check(r3[moved].local === '2026-12-15T09:33:11.450', 'a sidecar written next to the RAW leaves its capture time unchanged');
    // transient failure: a read error is answered "unavailable/unreadable" but not cached
    const orig = exifService.readGroupedTags, origB = exifService.readGroupedTagsBatch;
    const ghost = path.join(A, 'IMG_4816.CR3');
    const gst = await fsp.stat(ghost);
    const gfile = { path: ghost, size: gst.size, modifiedAt: gst.mtime.toISOString(), type: 'raw' };
    resolver._cache.clear();
    exifService.readGroupedTags = async () => { throw new Error('pool busy'); };
    exifService.readGroupedTagsBatch = async () => { throw new Error('pool busy'); };
    const fail = await qmz.resolveCaptureDates([gfile]);
    exifService.readGroupedTags = orig; exifService.readGroupedTagsBatch = origB;
    check(fail[ghost] && fail[ghost].status === 'unavailable' && fail[ghost].reason === 'unreadable', 'a failed read is reported as unreadable (not a date)');
    const ok = await qmz.resolveCaptureDates([gfile]);
    check(ok[ghost] && ok[ghost].status === 'dated' && ok[ghost].local === '2026-12-15T09:33:11.540', 'the next request reads the file again and gets its real time (failures are not cached)');

    // ── 6. Multiple photographers in one workspace: each folder's chronology is its own; switching changes nothing ──
    const again = await qmz.scanRoot(qmzRoot);
    check(Object.keys(again.unsequenced).sort().join('|') === 'Photographer A|Photographer B', 'two photographers listed');
  } catch (err) {
    failures++; console.log('[qmz-chrono] FAIL — fatal:', err.stack || err.message);
  } finally {
    await fx.end().catch(() => {});
    await exifService.shutdown().catch(() => {});
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`qmzCaptureChronology: ${passes} passed${failures ? `, ${failures} FAILED` : ''}`);
  process.exit(failures ? 1 : 0);
})();

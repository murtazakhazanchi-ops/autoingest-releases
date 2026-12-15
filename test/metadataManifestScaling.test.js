'use strict';

// Card lifecycle performance audit — metadata manifest scaling (proven defect).
//
// Every file's frozen evidence carried the import's WHOLE `groups` array (every group with every
// file path in it), and the batch manifest serialises one evidence per file — so the manifest grew
// with the square of the batch: measured 5.3 MB for 200 files and 128 MB for 1,000. Around ~2,000
// files the serialised manifest passes V8's maximum string length, the write throws, and
// _writeBatchManifest only logs it — metadata then proceeds with no durable manifest, exactly the
// crash-recovery gap its own comments rule out. Matching each file against every group's file list
// was also O(n²) main-thread work.
//
// The resolver only ever uses the FIRST group that lists the file (by normalised path). Evidence
// now carries just that group, with just that file, so every expectation is identical — proven
// here against the full-groups evidence for every evidence shape — and size/time are linear.
//
// Run: node test/metadataManifestScaling.test.js

const assert = require('node:assert/strict');
const path = require('node:path');
const exifService = require('../main/exifService');
const { resolveExpectedMetadata } = require('../services/metadataExpectationService');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

const EV = '/arch/Coll/Event Perf';
const comp = (folderName, location, city = 'Surat') => ({ folderName, location, city, country: 'India', types: ['Majlis'], additionalKeywords: [] });
const srcs = (n, prefix = 'IMG') => Array.from({ length: n }, (_, i) => `/Volumes/CARD/DCIM/100CANON/${prefix}_${String(i).padStart(4, '0')}.JPG`);
const full = (file, context) => ({ ...exifService.buildEvidence(file, context), groups: context.groups });

/** Same expectation from the compact evidence as from the old whole-groups evidence. */
function assertSameExpectation(file, context) {
  const compact = resolveExpectedMetadata(exifService.buildEvidence(file, context));
  const before = resolveExpectedMetadata(full(file, context));
  assert.deepEqual(compact, before, `expectation differs for ${path.basename(file.src)}`);
  return compact;
}

(async () => {
  await t('Event Dump: every file resolves exactly as with the whole groups array', () => {
    const files = srcs(60);
    const context = {
      scope: 'dump', photographer: 'P One', eventCity: 'Surat', eventJsonPath: `${EV}/event.json`,
      diskComponents: [comp('01 Majlis', 'Hall A'), comp('02 Majlis', 'Hall B')],
      groups: [{ id: 'dump', subEventId: null, files, metadataTags: [] }],
    };
    for (const src of files) assertSameExpectation({ src, dest: `${EV}/Dump/P One/${path.basename(src)}` }, context);
  });

  await t('Event Dump: a group with an integrity error still marks its files ambiguous', () => {
    const files = srcs(5);
    const context = {
      scope: 'dump', photographer: 'P One', eventJsonPath: `${EV}/event.json`, diskComponents: [comp('01 Majlis', 'Hall A')],
      groups: [{ id: 'dump', subEventId: null, files, intentIntegrityError: 'intent-mismatch' }],
    };
    const e = assertSameExpectation({ src: files[2], dest: `${EV}/Dump/x.JPG` }, context);
    assert.equal(e.status, 'ambiguous');
  });

  await t('multi-component: matched component, first group wins on overlap, unmatched file stays ambiguous', () => {
    const a = srcs(20, 'A'), b = srcs(20, 'B');
    const context = {
      photographer: 'P Two', hijriDate: '1 Muharram 1448', eventJsonPath: `${EV}/event.json`,
      diskComponents: [comp('01 Majlis', 'Hall A'), comp('02 Waaz', 'Hall B')],
      groups: [
        { id: 'g1', subEventId: '01 Majlis', files: a, metadataTags: ['Majlis'] },
        { id: 'g2', subEventId: '02 Waaz', files: [...b, a[3]], metadataTags: ['Waaz'] },   // a[3] also in g2: g1 wins
      ],
    };
    for (const src of [...a, ...b]) assertSameExpectation({ src, dest: `${EV}/x/${path.basename(src)}` }, context);
    const overlap = assertSameExpectation({ src: a[3], dest: `${EV}/x/o.JPG` }, context);
    assert.equal(overlap.component.location, 'Hall A');
    const stray = assertSameExpectation({ src: '/Volumes/CARD/DCIM/100CANON/STRAY.JPG', dest: `${EV}/x/s.JPG` }, context);
    assert.equal(stray.status, 'ambiguous');
  });

  await t('paths match after normalisation, exactly as the resolver compares them', () => {
    const context = {
      photographer: 'P', eventJsonPath: `${EV}/event.json`, diskComponents: [comp('01 Majlis', 'Hall A'), comp('02 Waaz', 'Hall B')],
      groups: [{ id: 'g2', subEventId: '02 Waaz', files: ['/Volumes/CARD//DCIM/./100CANON/N_0001.JPG'] }],
    };
    const e = assertSameExpectation({ src: '/Volumes/CARD/DCIM/100CANON/N_0001.JPG', dest: `${EV}/x/n.JPG` }, context);
    assert.equal(e.component.location, 'Hall B');
  });

  await t('single-component event (fallback) and QMZ evidence are unchanged', () => {
    const files = srcs(4);
    const single = { photographer: 'P', eventJsonPath: `${EV}/event.json`, diskComponents: [comp('01 Majlis', 'Hall A')], groups: [{ id: 'root', subEventId: null, files }] };
    for (const src of [...files, '/elsewhere/Z.JPG']) assertSameExpectation({ src, dest: `${EV}/z.JPG` }, single);
    const qmz = { component: comp('01', 'Hall Q'), explicitTags: ['Qadam'] };
    const ev = exifService.buildEvidence({ src: '/x.JPG', dest: '/y.JPG', photographer: 'P' }, qmz);
    assert.equal(ev.groups, undefined);
    assert.equal(ev.qmzComponent.location, 'Hall Q');
  });

  await t('a group extended after earlier files were resolved is still seen (no stale lookup)', () => {
    const files = srcs(3);
    const context = { photographer: 'P', eventJsonPath: `${EV}/event.json`, diskComponents: [comp('01 Majlis', 'Hall A'), comp('02 Waaz', 'Hall B')],
      groups: [{ id: 'g2', subEventId: '02 Waaz', files }] };
    assertSameExpectation({ src: files[0], dest: '/d0' }, context);
    const late = '/Volumes/CARD/DCIM/100CANON/LATE.JPG';
    context.groups[0].files.push(late);
    assert.equal(assertSameExpectation({ src: late, dest: '/d1' }, context).component.location, 'Hall B');
    context.groups.push({ id: 'g3', subEventId: '01 Majlis', files: ['/Volumes/CARD/NEW.JPG'] });
    assert.equal(assertSameExpectation({ src: '/Volumes/CARD/NEW.JPG', dest: '/d2' }, context).component.location, 'Hall A');
  });

  await t('5,000-file Event Dump: per-file evidence is O(1) and the manifest stays small (was ~3 GB)', () => {
    const files = srcs(5000);
    const context = { scope: 'dump', photographer: 'P', eventJsonPath: `${EV}/event.json`, diskComponents: [comp('01 Majlis', 'Hall A')],
      groups: [{ id: 'dump', subEventId: null, files, metadataTags: [] }] };
    const t0 = Date.now();
    let bytes = 0;
    for (const src of files) {
      const ev = exifService.buildEvidence({ src, dest: `${EV}/Dump/P/${path.basename(src)}` }, context);
      const listed = (ev.groups || []).reduce((n, g) => n + g.files.length, 0);
      assert.ok(listed <= 1, `evidence lists ${listed} files`);
      resolveExpectedMetadata(ev);
      bytes += JSON.stringify(ev, null, 2).length;
    }
    const ms = Date.now() - t0;
    assert.ok(bytes < 20 * 1024 * 1024, `manifest evidence ${Math.round(bytes / 1048576)} MB`);
    assert.ok(ms < 3000, `5,000 evidences took ${ms} ms`);
  });

  console.log(`\n${passed} passed${process.exitCode ? ' — FAILURES above' : ''}`);
})();

// test/rc151DumpMetadataPolicy.test.js — RC.15.1 Event Dump metadata policy ('event-dump', v1).
// Real ExifTool writes on synthetic JPEG / RAW+XMP files (Electron-hosted: exifService needs app.getPath).
// Reproduces the RC.15 defect (a multi-component event's Dump photo received component 0's event-type, location and
// city keywords, Sublocation and Hijri date) and proves the policy: Description, City, Country, Creator only;
// AutoIngest's own premature component values removed; camera data, capture time, copyright and unrelated keywords kept.
// Run: node_modules/.bin/electron test/rc151DumpMetadataPolicy.test.js

'use strict';

const { app, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rc151-meta-ud-')));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { failed++; console.error(`  FAIL — ${name}`); console.error(err); }
}

const COMPONENTS = [
  { id: 1, folderName: '01 Majlis-Masjid Alpha', location: 'Masjid Alpha', city: 'Testcity', country: 'India', types: ['Majlis'], additionalKeywords: [{ label: 'Shaikhadam' }] },
  { id: 2, folderName: '02 Waaz-Hall Beta', location: 'Hall Beta', city: 'Testcity', country: 'India', types: ['Waaz'], additionalKeywords: [] },
  { id: 3, folderName: '03 Ziyafat-Hall Gamma', location: 'Hall Gamma', city: 'Testcity', country: 'India', types: ['Ziyafat'], additionalKeywords: [] },
];
const EVENT = { version: 1, hijriDate: '1448-07-06', eventName: 'Urs Mubarak-Majlis-Waaz-Ziyafat-Testcity', globalCity: 'Testcity', components: COMPONENTS, imports: [] };

app.whenReady().then(async () => {
  const { resolveExpectedMetadata, DUMP_POLICY, DUMP_POLICY_VERSION } = require('../services/metadataExpectationService');
  const exif = require('../main/exifService');
  const audit = require('../services/metadataAuditService');
  const { ExifTool } = require('exiftool-vendored');
  const et = new ExifTool({ maxProcs: 1 });
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rc151-meta-')));
  const eventDir = path.join(work, 'Coll', '1448-07-06 Urs');
  const dumpDir = path.join(eventDir, 'Dump', 'Synthetic Photographer');
  await fsp.mkdir(dumpDir, { recursive: true });
  await fsp.writeFile(path.join(eventDir, 'event.json'), JSON.stringify(EVENT));

  const jpeg = async (name) => {
    const img = nativeImage.createFromBuffer(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC', 'base64')).resize({ width: 64, height: 48 });
    const p = path.join(dumpDir, name);
    await fsp.writeFile(p, img.toJPEG(80));
    // camera data, capture time and the photographer's own copyright + keyword — must all survive
    await et.write(p, { Make: 'Canon', Model: 'EOS R5', DateTimeOriginal: '2026:12:14 09:15:30', 'XMP-dc:Subject': ['Personal Tag'], 'IPTC:Keywords': ['Personal Tag'] }, ['-overwrite_original']);
    return p;
  };
  const evidenceFor = (filePath, { dump }) => ({
    filePath, photographer: 'Synthetic Photographer', hijriDate: EVENT.hijriDate, eventDescription: EVENT.eventName,
    groups: [{ id: 'g1', subEventId: null, files: [filePath] }], diskComponents: COMPONENTS,
    ...(dump ? { scope: 'dump', eventCity: EVENT.globalCity } : {}),
  });
  const read = (p) => et.read(p);
  const list = (v) => (v == null ? [] : (Array.isArray(v) ? v : [v])).map(String);

  try {
    console.log('=== resolver ===');
    await t('Dump photo in a multi-component event: four fields only — no component keyword, Sublocation or Hijri date', async () => {
      const r = resolveExpectedMetadata(evidenceFor(path.join(dumpDir, 'a.jpg'), { dump: true }));
      assert.equal(r.status, 'resolved');
      assert.equal(r.policy, DUMP_POLICY); assert.equal(r.policyVersion, DUMP_POLICY_VERSION);
      assert.deepEqual(r.keywords, []);
      assert.equal(r.component.location, '');
      assert.equal(r.component.city, 'Testcity');
      assert.equal(r.component.country, 'India');
      assert.equal(r.hijriDate, null);
      assert.equal(r.eventDescription, EVENT.eventName);
      for (const k of ['Majlis', 'Waaz', 'Ziyafat', 'Masjid Alpha', 'Hall Beta', 'Shaikhadam']) assert.ok(r.managedKeywords.includes(k), k);
    });
    await t('RC.15 behaviour reproduced without the Dump scope: component 0 is assigned (the defect this policy removes)', async () => {
      const r = resolveExpectedMetadata(evidenceFor(path.join(dumpDir, 'a.jpg'), { dump: false }));
      assert.ok(r.keywords.includes('Majlis') && r.keywords.includes('Masjid Alpha'), JSON.stringify(r.keywords));
    });
    await t('country is left out when the event spans countries it cannot choose between', async () => {
      const comps = [{ ...COMPONENTS[0], city: 'A', country: 'India' }, { ...COMPONENTS[1], city: 'B', country: 'Kenya' }];
      const r = resolveExpectedMetadata({ ...evidenceFor('/x/Dump/P/a.jpg', { dump: true }), diskComponents: comps, eventCity: null });
      assert.equal(r.component.country, '');
      assert.equal(r.component.city, '');
    });
    await t('a final-component photo keeps full component metadata (unchanged)', async () => {
      const f = path.join(eventDir, '02 Waaz-Hall Beta', 'P', 'a.jpg');
      const r = resolveExpectedMetadata({ ...evidenceFor(f, { dump: false }), groups: [{ id: 'g2', subEventId: '02 Waaz-Hall Beta', files: [f] }] });
      assert.notEqual(r.policy, DUMP_POLICY);
      assert.ok(r.keywords.includes('Waaz') && r.keywords.includes('Hall Beta'));
    });

    console.log('=== real ExifTool writes ===');
    await t('JPEG: RC.15 premature component write, then the Dump write → managed values removed, four fields set, camera/time/copyright/personal keyword kept', async () => {
      const p = await jpeg('IMG_0001.JPG');
      const premature = resolveExpectedMetadata(evidenceFor(p, { dump: false }));
      await exif._writeAndVerify({ dest: p }, {}, premature, false);
      // a component write sets the whole keyword list; the photographer's own keyword is added afterwards (e.g. in Bridge)
      const cur = await read(p);
      await et.write(p, { 'XMP-dc:Subject': [...list(cur.Subject), 'Personal Tag'], 'IPTC:Keywords': [...list(cur.Keywords), 'Personal Tag'] }, ['-overwrite_original']);
      const before = await read(p);
      assert.ok(list(before.Subject).includes('Majlis'), 'reproduced: component keyword on the Dump photo');
      assert.equal(before.Location, 'Masjid Alpha');
      assert.equal(String(before.HijriDate), '1448-07-06');
      const status = {};
      const r = await exif._writeAndVerify({ dest: p }, status, resolveExpectedMetadata(evidenceFor(p, { dump: true })), false);
      assert.equal(r.complete, true, JSON.stringify(r));
      const a = await read(p);
      assert.deepEqual(list(a.Subject), ['Personal Tag']);
      assert.deepEqual(list(a.Keywords), ['Personal Tag']);
      assert.equal(a.Location, undefined);
      assert.equal(a.HijriDate, undefined);
      assert.equal(a.Description, EVENT.eventName);
      assert.equal(a.City, 'Testcity'); assert.equal(a.Country, 'India');
      assert.deepEqual(list(a.Creator), ['Synthetic Photographer']);
      assert.equal(a.Artist, 'Synthetic Photographer');
      assert.equal(a.Make, 'Canon'); assert.equal(a.Model, 'EOS R5');
      assert.equal(String(a.DateTimeOriginal && (a.DateTimeOriginal.rawValue || a.DateTimeOriginal)), '2026:12:14 09:15:30', 'capture time unchanged');
      assert.ok(a.Rights, 'copyright kept');
      assert.ok(status.removed && status.removed.keywords.includes('Majlis') && status.removed.location === 'Masjid Alpha', 'removed values journaled');
    });
    await t('JPEG: fresh Dump import → no keyword, Sublocation or Hijri date is ever written; nothing to remove', async () => {
      const p = await jpeg('IMG_0002.JPG');
      const status = {};
      const r = await exif._writeAndVerify({ dest: p }, status, resolveExpectedMetadata(evidenceFor(p, { dump: true })), false);
      assert.equal(r.complete, true);
      const a = await read(p);
      assert.deepEqual(list(a.Subject), ['Personal Tag']);
      assert.equal(a.Location, undefined); assert.equal(a.HijriDate, undefined);
      assert.equal(status.removed, null);
    });
    await t('RAW + XMP: the sidecar gets the four fields only; premature values removed; the RAW bytes untouched', async () => {
      const p = path.join(dumpDir, 'IMG_0003.CR3');
      const rawBytes = Buffer.from('not-a-real-raw-file-just-bytes');
      await fsp.writeFile(p, rawBytes);
      await exif._writeAndVerify({ dest: p }, {}, resolveExpectedMetadata(evidenceFor(p, { dump: false })), true);
      const sidecar = p.replace(/\.CR3$/, '.xmp');
      assert.ok(list((await read(sidecar)).Subject).includes('Majlis'));
      const r = await exif._writeAndVerify({ dest: p }, {}, resolveExpectedMetadata(evidenceFor(p, { dump: true })), true);
      assert.equal(r.complete, true, JSON.stringify(r));
      const a = await read(sidecar);
      assert.deepEqual(list(a.Subject), []);
      assert.equal(a.Location, undefined); assert.equal(a.HijriDate, undefined);
      assert.equal(a.Description, EVENT.eventName); assert.equal(a.City, 'Testcity');
      assert.deepEqual(fs.readFileSync(p), rawBytes);
    });

    await t('a managed keyword spelled in another case on the file ("majlis") is removed too', async () => {
      const p = await jpeg('IMG_0005.JPG');
      await et.write(p, { 'XMP-dc:Subject': ['majlis', 'Personal Tag'], 'IPTC:Keywords': ['majlis', 'Personal Tag'], 'XMP-iptcCore:Location': 'masjid alpha' }, ['-overwrite_original']);
      const r = await exif._writeAndVerify({ dest: p }, {}, resolveExpectedMetadata(evidenceFor(p, { dump: true })), false);
      assert.equal(r.complete, true, JSON.stringify(r));
      const a = await read(p);
      assert.deepEqual(list(a.Subject), ['Personal Tag']);
      assert.equal(a.Location, undefined);
    });

    console.log('=== audit ===');
    await t('Audit: a Dump photo carrying premature component metadata is reported (managed values unexpected, personal keyword preserved)', async () => {
      const p = await jpeg('IMG_0004.JPG');
      await exif._writeAndVerify({ dest: p }, {}, resolveExpectedMetadata(evidenceFor(p, { dump: false })), false);
      const cur = await read(p);
      await et.write(p, { 'XMP-dc:Subject': [...list(cur.Subject), 'Personal Tag'] }, ['-overwrite_original']);
      const rec = await audit.classifyOneFile(eventDir, EVENT, p);
      assert.equal(rec.metadataPolicy, DUMP_POLICY, JSON.stringify(rec).slice(0, 400));
      assert.ok(rec.keywords.unexpected.includes('Majlis'));
      assert.ok(rec.keywords.preserved.includes('Personal Tag'));
      assert.equal(rec.keywords.compliant, false);
      assert.equal(rec.fields.location.status, 'unexpected');
    });
    await t('Audit: after the Dump write the same photo is compliant', async () => {
      const p = path.join(dumpDir, 'IMG_0004.JPG');
      await exif._writeAndVerify({ dest: p }, {}, resolveExpectedMetadata(evidenceFor(p, { dump: true })), false);
      const rec = await audit.classifyOneFile(eventDir, EVENT, p);
      assert.equal(rec.keywords.compliant, true, JSON.stringify(rec.keywords));
    });

    console.log('=== already-imported photos: Audit → preview → explicit Repair (disposable archive) ===');
    await t('Audit only reads; preview lists exactly what is removed and kept; Repair (explicit) fixes the Dump photos; the sorted photo keeps its component tags', async () => {
      const crypto = require('crypto');
      const shaOf = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      const root = path.join(work, 'archive2');
      const evDir = path.join(root, 'Coll', '1448-07-06 Urs');
      const dDir = path.join(evDir, 'Dump', 'Synthetic Photographer');
      const cDir = path.join(evDir, '02 Waaz-Hall Beta', 'Synthetic Photographer');
      await fsp.mkdir(dDir, { recursive: true }); await fsp.mkdir(cDir, { recursive: true });
      await fsp.writeFile(path.join(evDir, 'event.json'), JSON.stringify(EVENT));
      const dumps = [];
      for (let i = 1; i <= 3; i++) {
        const src = await jpeg(`R_${i}.JPG`); const p = path.join(dDir, `R_${i}.JPG`); await fsp.rename(src, p);
        await exif._writeAndVerify({ dest: p }, {}, resolveExpectedMetadata(evidenceFor(p, { dump: false })), false);   // RC.15 import
        const cur = await read(p);
        await et.write(p, { 'XMP-dc:Subject': [...list(cur.Subject), 'Personal Tag'] }, ['-overwrite_original']);
        dumps.push(p);
      }
      const srcC = await jpeg('S_1.JPG'); const sorted = path.join(cDir, 'S_1.JPG'); await fsp.rename(srcC, sorted);
      await exif._writeAndVerify({ dest: sorted }, {}, resolveExpectedMetadata({ ...evidenceFor(sorted, { dump: false }), groups: [{ id: 'g2', subEventId: '02 Waaz-Hall Beta', files: [sorted] }] }), false);
      const before = Object.fromEntries([...dumps, sorted].map(p => [p, shaOf(p)]));

      const repair = require('../main/metadataRepairService');
      const job = await audit.runMetadataAudit({ type: 'archiveRoot', rootPath: root });
      for (let i = 0; i < 400; i++) { const st = await audit.getMetadataAuditStatus(job.jobId); if (st && !st.running) break; await new Promise(r => setTimeout(r, 50)); }
      for (const p of [...dumps, sorted]) assert.equal(shaOf(p), before[p], 'Audit changed nothing');

      const preview = await repair.previewMetadataRepair(job.jobId);
      assert.equal(preview.ok, true);
      const dumpItems = preview.items.filter(it => dumps.includes(it.filePath));
      assert.equal(dumpItems.length, 3, JSON.stringify(preview.items.map(i => path.basename(i.filePath))));
      const kw = dumpItems[0].fieldsToChange.find(f => f.field === 'keywords');
      assert.ok(kw && kw.detail && kw.detail.remove.includes('Majlis') && kw.detail.keep.includes('Personal Tag'), JSON.stringify(dumpItems[0].fieldsToChange));
      for (const p of [...dumps, sorted]) assert.equal(shaOf(p), before[p], 'preview changed nothing');

      const res = await repair.runMetadataRepair(job.jobId);
      assert.equal(res.ok, true, JSON.stringify(res).slice(0, 300));
      for (const p of dumps) {
        const a = await read(p);
        assert.deepEqual(list(a.Subject), ['Personal Tag']);
        assert.equal(a.Location, undefined); assert.equal(a.HijriDate, undefined);
        assert.equal(a.Description, EVENT.eventName); assert.equal(a.Make, 'Canon');
      }
      const s2 = await read(sorted);
      assert.ok(list(s2.Subject).includes('Waaz') && s2.Location === 'Hall Beta', 'sorted photo keeps its component metadata');
    });
  } finally {
    await et.end().catch(() => {});
    try { await exif.shutdown(); } catch { /* */ }
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(`rc151DumpMetadataPolicy: ${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
  app.exit(failed ? 1 : 0);
});

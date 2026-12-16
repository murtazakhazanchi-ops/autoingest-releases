'use strict';

// RC.16 correction — Source Cleanup reuses the card file's SHA-256 taken during the import instead of re-reading
// the card when the operator opens Clean Up (services/sourceCleanupEvidence.hashForEvidence + recordBatch;
// services/sourceCleanupEligibility.assess). Counts every full read per side: card vs archive.
//
// Run: node test/cleanupImportHash.test.js

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const evidence = require('../services/sourceCleanupEvidence');
const eligibility = require('../services/sourceCleanupEligibility');

let passes = 0, failures = 0;
const check = (c, m) => { if (c) { passes++; console.log('[import-hash] PASS —', m); } else { failures++; console.log('[import-hash] FAIL —', m); } };
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

(async () => {
  const work = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-import-hash-')));
  const card = path.join(work, 'card', 'DCIM', '100CANON');
  const arch = path.join(work, 'archive', 'Event', 'PC01-Test');
  const ud = path.join(work, 'ud');
  await fsp.mkdir(card, { recursive: true }); await fsp.mkdir(arch, { recursive: true });
  try {
    // ── hashForEvidence: one read gives the full SHA-256 and the same fingerprint as fingerprint() ──
    for (const size of [10, 64 * 1024, 64 * 1024 + 1, 128 * 1024 + 7, 3 * 1024 * 1024 + 123]) {
      const p = path.join(work, `h${size}.bin`);
      await fsp.writeFile(p, crypto.randomBytes(size));
      const h = await evidence.hashForEvidence(p);
      check(h && h.sha256 === sha(p) && h.fp === await evidence.fingerprint(p) && h.size === size,
        `hashForEvidence(${size} B) = full SHA-256 + the exact fingerprint() value`);
    }
    check(await evidence.hashForEvidence(path.join(work, 'missing.bin')) === null, 'hashForEvidence of a missing file → null (never throws)');

    // ── a small "card": 4 RAWs copied to the archive ──
    const names = ['IMG_0001.CR3', 'IMG_0002.CR3', 'IMG_0003.CR3', 'IMG_0004.CR3'];
    const copied = [];
    for (const n of names) {
      const src = path.join(card, n), dest = path.join(arch, n);
      await fsp.writeFile(src, crypto.randomBytes(2 * 1024 * 1024 + names.indexOf(n)));
      await fsp.copyFile(src, dest);
      copied.push({ src, dest, size: (await fsp.stat(src)).size, srcHash: await evidence.hashForEvidence(src) });
    }
    // IMG_0004 changes on the card AFTER it was hashed but before the import committed → no import hash recorded
    const changed = path.join(card, 'IMG_0004.CR3');
    const buf = await fsp.readFile(changed); buf[buf.length - 1] ^= 0xff; await fsp.writeFile(changed, buf);
    const later = new Date(Date.now() + 5000); await fsp.utimes(changed, later, later);
    const rec = await evidence.recordBatch(ud, { batchId: 'b1', importMode: 'direct', eventPath: path.dirname(arch), destination: arch,
      sourceRoot: path.join(work, 'card'), sourceLabel: 'CARD', sourceType: 'card', files: copied });
    check(rec.ok && rec.recorded === 4, 'evidence recorded for 4 files');
    let ev = await evidence.forSource(ud, path.join(work, 'card'));
    check(names.slice(0, 3).every(n => ev.get(path.join(card, n)).src_sha256 === sha(path.join(card, n))), 'unchanged files keep their import-time SHA-256');
    check(!ev.get(changed).src_sha256, 'a file that changed after it was hashed gets NO import hash (it is verified in full)');

    // Background pre-verification of IMG_0001 only (as sourceCleanupPreverify does)
    const d1 = path.join(arch, 'IMG_0001.CR3'); const st1 = await fsp.stat(d1);
    await evidence.markArchiveVerified(rec.file, new Map([[path.resolve(d1), { sha256: sha(d1), id: { ino: st1.ino, size: st1.size, mtimeMs: Math.round(st1.mtimeMs), dev: st1.dev } }]]));
    // IMG_0003's archive copy is damaged afterwards (same size)
    const d3 = path.join(arch, 'IMG_0003.CR3'); const b3 = await fsp.readFile(d3); b3[1000] ^= 0x01; await fsp.writeFile(d3, b3);
    ev = await evidence.forSource(ud, path.join(work, 'card'));

    // ── assess with counting io ──
    const reads = { card: 0, archive: 0, image: 0 };
    const side = (p) => (p.startsWith(path.join(work, 'card')) ? 'card' : 'archive');
    const io = (full) => ({
      realpath: (p) => fsp.realpath(p), stat: (p) => fsp.stat(p), fingerprint: (p) => evidence.fingerprint(p),
      sha256: async (p) => { reads[side(p)]++; return sha(p); }, imageHash: async () => { reads.image++; return null; },
      canonicalOf: async (e) => ({ path: e.dest }), full,
    });
    const files = names.map(n => ({ path: path.join(card, n), size: fs.statSync(path.join(card, n)).size }));
    const a = await eligibility.assess({ sourceRoot: path.join(work, 'card'), files, evidence: ev, io: io(false) });
    const by = Object.fromEntries(a.files.map(f => [path.basename(f.path), f]));
    check(by['IMG_0001.CR3'].eligible && by['IMG_0001.CR3'].via === 'import-hash+archive-preverified', 'pre-verified archive + import hash → eligible with NO full read');
    check(by['IMG_0002.CR3'].eligible && by['IMG_0002.CR3'].via === 'import-hash', 'not yet pre-verified → eligible after reading the archive copy only');
    check(!by['IMG_0003.CR3'].eligible && /differs/.test(by['IMG_0003.CR3'].reason), `a damaged archive copy is never eligible (${by['IMG_0003.CR3'].reason})`);
    check(!by['IMG_0004.CR3'].eligible && /differs/.test(by['IMG_0004.CR3'].reason), `changed after its copy, before the commit → no import hash, full check finds the archive differs (${by['IMG_0004.CR3'].reason})`);
    // reads: IMG_0001 none; IMG_0002 archive 1; IMG_0003 import-hash attempt archive 1, then the full check compares the
    // import hash (no card read) with archive 1 → image-data comparison; IMG_0004 (no import hash) card 1 + archive 1
    check(reads.card === 1 && reads.archive === 4, `card read only where the import hash could not decide (card=${reads.card}, archive=${reads.archive})`);
    // a card file changed AFTER the commit → excluded before any hashing
    reads.card = 0; reads.archive = 0;
    const p2 = path.join(card, 'IMG_0002.CR3'); const keep = await fsp.readFile(p2); const st2 = await fsp.stat(p2);
    const mod = Buffer.from(keep); mod[0] ^= 0xff; await fsp.writeFile(p2, mod); await fsp.utimes(p2, st2.atime, st2.mtime);
    const ax = await eligibility.assess({ sourceRoot: path.join(work, 'card'), files: [files[1]], evidence: ev, io: io(false) });
    check(!ax.files[0].eligible && /Changed on the source/.test(ax.files[0].reason) && reads.card === 0 && reads.archive === 0, `a card file changed after the import (same size and time) is caught by its fingerprint → excluded (${ax.files[0].reason})`);
    await fsp.writeFile(p2, keep); await fsp.utimes(p2, st2.atime, st2.mtime);

    // ── Delete Permanently (io.full) never uses the import hash: both sides read in full ──
    reads.card = 0; reads.archive = 0;
    const f2 = await eligibility.assess({ sourceRoot: path.join(work, 'card'), files: files.slice(0, 2), evidence: ev, io: io(true) });
    check(f2.files.every(f => f.eligible && f.via !== 'import-hash' && f.via !== 'import-hash+archive-preverified'), 'io.full: verified without the import hash');
    check(reads.card === 2 && reads.archive === 2, `io.full reads card and archive in full (card=${reads.card}, archive=${reads.archive})`);

    // ── recheck (Move to Trash, right before the move) still catches a changed archive copy ──
    const r1 = a.files.find(f => path.basename(f.path) === 'IMG_0002.CR3');
    const ok1 = await eligibility.recheck({ sourceRoot: path.join(work, 'card'), files: [r1], evidence: ev, io: io(false) });
    check(ok1.ok, 'recheck passes for an untouched verified asset');
    await fsp.appendFile(path.join(arch, 'IMG_0002.CR3'), 'x');
    const ok2 = await eligibility.recheck({ sourceRoot: path.join(work, 'card'), files: [r1], evidence: ev, io: io(false) });
    check(!ok2.ok, 'recheck refuses when the archive copy changed after the review');

    // ── evidence from an older version (no src_sha256) → the previous full verification, unchanged ──
    reads.card = 0; reads.archive = 0;
    const old = new Map([...ev].map(([k, v]) => { const { src_sha256, dest_verified, ...rest } = v; void src_sha256; void dest_verified; return [k, rest]; }));
    const f3 = await eligibility.assess({ sourceRoot: path.join(work, 'card'), files: files.slice(0, 1), evidence: old, io: io(false) });
    check(f3.files[0].eligible && reads.card === 1 && reads.archive === 1, 'evidence without an import hash → card and archive read as before');
  } catch (err) {
    failures++; console.log('[import-hash] FAIL — fatal:', err.stack || err.message);
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`cleanupImportHash: ${passes} passed${failures ? `, ${failures} FAILED` : ''}`);
  process.exit(failures ? 1 : 0);
})();

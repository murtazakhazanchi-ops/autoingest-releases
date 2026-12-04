'use strict';

// "Fix the manual-label collision" — a free-typed folder label can be textually IDENTICAL to
// a reserved token this module's own code-format also uses: "AQ" collides with the "-AQ"
// included-Aqeeqa suffix ("02Q" + label "AQ" and "02Q" confirmed-included-Aqeeqa both produce
// the literal folder "02Q-AQ"); "N" collides with the "MZ-N" combined standing-rule choice
// ("01MZ" + label "N" and the confirmed "01MZ-N" choice both produce "01MZ-N"); "AQ-<text>"
// collides the same way at a longer length ("01Q" + label "AQ-Family Visit" and confirmed
// "01Q-AQ" + label "Family Visit" both produce "01Q-AQ-Family Visit"). The operator's own
// choice is never actually ambiguous AT THE TIME it is made — createSequence() already writes
// it into the matching qmz-sequences.json record's own structured fields (`label`,
// `additionalActivities` including 'Aqeeqa' when confirmed), completely separate from the
// directory name string — the bug was that scanRoot()/editSequenceType()/
// removeSequenceNikah() re-derived everything from the STRING alone on every later read,
// discarding that structured truth and reinterpreting the SAME string the SAME way every
// time regardless of which one was actually meant. See qmzService.js's own
// resolveDirMeaning() comment for the full root-cause writeup.
//
// Plain Node, no Electron (see test/qmzMultiRowNikahParsing.test.js's own identical stub for
// why: services/logger.js's log() reaches for Electron's `app` module, a side effect this
// suite never asserts on).
//
// Run: node test/qmzLabelCollisionRoundTrip.test.js

const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === '../services/logger' || request.endsWith('/services/logger')) return { log: () => {} };
  return origLoad.call(this, request, ...args);
};

const qmzService = require('../main/qmzService');

let passed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok —', name);
  } catch (err) {
    console.error('  FAIL —', name);
    console.error(err);
    process.exitCode = 1;
  }
}

async function mkTmpRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'ai-qmz-label-collision-'));
}

function findSeq(scan, code) {
  return (scan.sequences || []).find(s => s.code === code);
}

(async () => {
  console.log('qmzLabelCollisionRoundTrip (real filesystem, no Electron)');

  // ═══════════ Reproduction — the EXACT scenario reported ═══════════
  await t('reproduction: Sr 02, Q, aqeeqaIncluded=false, label "AQ" round-trips as label "AQ", aqeeqaIncluded=false (not the reverse)', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 2, 'Q', '', { aqeeqaIncluded: false, label: 'AQ' });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '02Q-AQ', 'same physical folder name as the confirmed-Aqeeqa case');

    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '02Q-AQ');
    assert.ok(seq, 'the folder is still recognized as a sequence after rescanning');
    assert.equal(seq.label, 'AQ', 'the manual label "AQ" is recovered correctly');
    assert.equal(seq.aqeeqaIncluded, false, 'aqeeqaIncluded must NOT be true — it was never confirmed');
    assert.equal(seq.letter, 'Q');
    assert.equal(seq.number, 2);
  });

  // ═══════════ GROUP A — Q + manual label "AQ" vs. Q + confirmed Aqeeqa (separate workspaces) ═══════════
  await t('A1: Q + label "AQ" (workspace A) recovers label "AQ", aqeeqaIncluded=false', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ' });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '02Q-AQ');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '02Q-AQ');
    assert.equal(seq.label, 'AQ');
    assert.equal(seq.aqeeqaIncluded, false);
  });
  await t('A2: Q + confirmed Aqeeqa (workspace B) — same physical folder name, recovers label "", aqeeqaIncluded=true', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 2, 'Q', '', { aqeeqaIncluded: true });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '02Q-AQ', 'identical string to A1 — the whole point of this collision');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '02Q-AQ');
    assert.equal(seq.label, '');
    assert.equal(seq.aqeeqaIncluded, true);
  });

  // ═══════════ GROUP B — MZ + manual label "N" vs. confirmed combined choice MZ-N ═══════════
  await t('B1: MZ + label "N" (workspace C) recovers letter "MZ", label "N"', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 1, 'MZ', '', { label: 'N' });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '01MZ-N');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '01MZ-N');
    assert.equal(seq.letter, 'MZ');
    assert.equal(seq.label, 'N');
  });
  await t('B2: confirmed combined choice "MZ-N" (workspace D) — same physical folder name, recovers letter "MZ-N", label ""', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 1, 'MZ-N', '', {});
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '01MZ-N', 'identical string to B1');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '01MZ-N');
    assert.equal(seq.letter, 'MZ-N');
    assert.equal(seq.label, '');
  });

  // ═══════════ GROUP C — Q + manual label "AQ-Family Visit" vs. confirmed Q-AQ + label "Family Visit" ═══════════
  await t('C1: Q + label "AQ-Family Visit" (workspace E) recovers letter "Q", label "AQ-Family Visit", aqeeqaIncluded=false', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 3, 'Q', '', { label: 'AQ-Family Visit' });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '03Q-AQ-Family Visit');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '03Q-AQ-Family Visit');
    assert.equal(seq.letter, 'Q');
    assert.equal(seq.label, 'AQ-Family Visit');
    assert.equal(seq.aqeeqaIncluded, false);
  });
  await t('C2: confirmed Q-AQ + label "Family Visit" (workspace F) — same physical folder name, recovers letter "Q", label "Family Visit", aqeeqaIncluded=true', async () => {
    const root = await mkTmpRoot();
    const created = await qmzService.createSequence(root, 3, 'Q', '', { aqeeqaIncluded: true, label: 'Family Visit' });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.code, '03Q-AQ-Family Visit', 'identical string to C1');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '03Q-AQ-Family Visit');
    assert.equal(seq.letter, 'Q');
    assert.equal(seq.label, 'Family Visit');
    assert.equal(seq.aqeeqaIncluded, true);
  });

  // ═══════════ GROUP D — edit/remove preserve the authoritative interpretation ═══════════
  await t('D1: editSequenceType on a Q+label"AQ" sequence preserves the label across the type change', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ' });
    const edited = await qmzService.editSequenceType(root, '02Q-AQ', 'Z');
    assert.equal(edited.ok, true, edited.error);
    assert.equal(edited.code, '02Z-AQ', 'the label "AQ" survives the type edit, never reinterpreted as the included-Aqeeqa suffix');
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '02Z-AQ');
    assert.equal(seq.letter, 'Z');
    assert.equal(seq.label, 'AQ');
    assert.equal(seq.aqeeqaIncluded, false);
  });
  await t('D2: editSequenceType refuses an AQ-typed edit when the visit\'s own Aqeeqa marker is genuinely confirmed (not a label)', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 2, 'Q', '', { aqeeqaIncluded: true });
    const edited = await qmzService.editSequenceType(root, '02Q-AQ', 'AQ');
    assert.equal(edited.ok, false, 'must reject — would otherwise format as the nonsensical "AQ-AQ"');
  });
  await t('D3: removeSequenceNikah on a Q+label"AQ" sequence with Nikah removes Nikah only, leaving the label intact', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ', hasNikah: true });
    const removed = await qmzService.removeSequenceNikah(root, '02Q-AQ');
    assert.equal(removed.ok, true, removed.error);
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '02Q-AQ');
    assert.equal(seq.label, 'AQ', 'the label is untouched by a Nikah removal');
    assert.equal(seq.aqeeqaIncluded, false);
  });
  await t('D4: removeSequence removes an empty Q+label"AQ" sequence correctly', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ' });
    const removed = await qmzService.removeSequence(root, '02Q-AQ');
    assert.equal(removed.ok, true, removed.error);
    const scan = await qmzService.scanRoot(root);
    assert.equal(findSeq(scan, '02Q-AQ'), undefined);
  });

  // ═══════════ GROUP E — re-import with a conflicting interpretation ═══════════
  await t('E1: re-importing the same visit as confirmed Aqeeqa, after it was already created with label "AQ", preserves the existing folder and reports a conflict', async () => {
    const root = await mkTmpRoot();
    const first = await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ' });
    assert.equal(first.ok, true, first.error);
    const reimport = await qmzService.createSequence(root, 2, 'Q', '', { aqeeqaIncluded: true });
    assert.equal(reimport.ok, false);
    assert.equal(reimport.status, 'conflict', `expected a conflict, got ${JSON.stringify(reimport)}`);
    // The existing folder/record must be untouched — still label "AQ", aqeeqaIncluded=false.
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '02Q-AQ');
    assert.equal(seq.label, 'AQ');
    assert.equal(seq.aqeeqaIncluded, false);
  });
  await t('E2: re-importing with the SAME interpretation (idempotent) is reported as already-exists, never a conflict', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ' });
    const reimport = await qmzService.createSequence(root, 2, 'Q', '', { label: 'AQ' });
    assert.equal(reimport.ok, true, reimport.error);
    assert.equal(reimport.status, 'already-exists');
  });
  await t('E3: re-importing the MZ-N combined choice, after MZ+label"N" was already created, preserves the existing folder and reports a conflict', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 1, 'MZ', '', { label: 'N' });
    const reimport = await qmzService.createSequence(root, 1, 'MZ-N', '', {});
    assert.equal(reimport.ok, false);
    assert.equal(reimport.status, 'conflict', `expected a conflict, got ${JSON.stringify(reimport)}`);
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '01MZ-N');
    assert.equal(seq.letter, 'MZ');
    assert.equal(seq.label, 'N');
  });

  // ═══════════ GROUP F — compatibility with an older record (no `label` field at all) ═══════════
  await t('F1: a pre-existing record with no `label` field at all (older-schema compatibility) scans as label ""', async () => {
    const root = await mkTmpRoot();
    await qmzService.createSequence(root, 4, 'Q', '');
    // Simulate an older record written before this field existed by deleting it directly.
    const state = await qmzService.readState(root);
    const rec = state.sequences.find(s => s.code === '04Q');
    delete rec.label;
    await qmzService.saveState(root, state);
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '04Q');
    assert.equal(seq.label, '', 'missing label field defaults to empty, not undefined/null');
    assert.equal(seq.letter, 'Q');
  });

  // ═══════════ GROUP G — genuinely ambiguous: no saved record at all ═══════════
  await t('G1: a bare "NNQ-AQ"-shaped folder with NO qmz-sequences.json record at all is flagged ambiguous, and editSequenceType refuses to guess', async () => {
    const root = await mkTmpRoot();
    await fsp.mkdir(path.join(root, '05Q-AQ'), { recursive: true });
    // No createSequence() call at all — this folder exists with no matching state record,
    // exactly the "qmz-sequences.json was lost, or a folder was created some other way" case.
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '05Q-AQ');
    assert.ok(seq, 'still recognized as a sequence folder — never silently dropped');
    assert.equal(seq.ambiguous, true, 'flagged ambiguous rather than confidently guessing aqeeqaIncluded one way or the other');
    const edited = await qmzService.editSequenceType(root, '05Q-AQ', 'Z');
    assert.equal(edited.ok, false, 'must refuse to reinterpret an ambiguous folder under a different meaning');
  });
  await t('G2: an UNAMBIGUOUS labeled folder with no record (plain text label, no collision) is NOT flagged ambiguous', async () => {
    const root = await mkTmpRoot();
    await fsp.mkdir(path.join(root, '06Z-Evening Session'), { recursive: true });
    const scan = await qmzService.scanRoot(root);
    const seq = findSeq(scan, '06Z-Evening Session');
    assert.ok(seq);
    assert.equal(seq.ambiguous, false, 'no reserved-token collision here — "Evening Session" cannot be confused with "-AQ" or "MZ-N"');
    assert.equal(seq.letter, 'Z');
    assert.equal(seq.label, 'Evening Session');
  });

  console.log(`\n${passed} check(s) passed.`);
  if (process.exitCode) console.log('SOME CHECKS FAILED');
  process.exit(process.exitCode || 0);
})().catch(err => {
  console.error('[qmzLabelCollisionRoundTrip] FATAL:', err);
  process.exit(1);
});

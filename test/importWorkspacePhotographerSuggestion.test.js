'use strict';

// RC.16 correction (Part E) — the main Import Workspace's photographer suggestion: the companion's own
// suggestForCard() + importWorkspaceView() (when the field may be filled for the operator to check).
// Fixtures copied from eqiCompanionHierarchyEQI12 (synthetic serials and names only).
// Run: node test/importWorkspacePhotographerSuggestion.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fileIdentity } = require('../services/cameraIdentityEvidence');
const { assessCameras } = require('../services/cameraAssessmentModel');
const { createKeyring } = require('../services/identityKeyring');
const { createEvent } = require('../services/identityEvents');
const { protectCameraGroups } = require('../services/cameraDeviceIdentity');
const { deriveRegistryState, decisionContext } = require('../services/associationModel');
const { planImportLearning } = require('../services/identityLearningPlan');
const { retiredIds } = require('../services/photographerNameModel');
const P = require('../services/photographerIdentity');
const { suggestForCard, importWorkspaceView } = require('../services/companionPhotographerSuggestion');

let passed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

// ── Fixtures (fake serials, synthetic names) ──────────────────────────────
const F = {
  nikon1: { 'IFD0:Make': 'NIKON CORPORATION', 'IFD0:Model': 'NIKON D750', 'Nikon:SerialNumber': '7000001' },
  nikon2: { 'IFD0:Make': 'NIKON CORPORATION', 'IFD0:Model': 'NIKON D750', 'Nikon:SerialNumber': '7000002' },
  canon1: { 'IFD0:Make': 'Canon', 'IFD0:Model': 'Canon EOS 70D', 'ExifIFD:SerialNumber': 'FAKEC70D0001' },
  modelOnly: { 'IFD0:Make': 'SONY', 'IFD0:Model': 'ILCE-7M3' },
};
const ring = createKeyring([{ keyId: 'local-A', key: Buffer.alloc(32, 0xa1) }]);
const otherRing = createKeyring([{ keyId: 'local-B', key: Buffer.alloc(32, 0xb2) }]);
let idN = 0;
const newId = () => `00000000-0000-4000-8000-${(++idN).toString(16).padStart(12, '0')}`;
let clock = Date.parse('2026-11-01T08:00:00Z');
const tick = () => new Date(clock += 60000).toISOString();
const ev = (type, payload, workflow = 'event-import') => createEvent(type, payload, { origin: { computerId: 'comp-A', operatorId: null, workflow }, at: tick(), newId });
const PH = { alpha: newId(), beta: newId(), gamma: newId() };
const NAMES = { [PH.alpha]: 'Testalpha Bhai', [PH.beta]: 'Testbeta Bhai', [PH.gamma]: 'Testgamma Bhai' };
const LIST = ['Testalpha Bhai', 'Testbeta Bhai', 'Testgamma Bhai', 'Other Person'];

const card = (...tagSets) => {
  const records = tagSets.map((tags, i) => ({ path: `/fake/DCIM/F${i}.JPG`, name: `F${i}.JPG`, type: 'photo', pairKey: null, evidence: null, identity: fileIdentity(tags) }));
  return { records, assessed: assessCameras(records) };
};
const registered = () => Object.entries(NAMES).map(([photographerId, name]) => ev('photographer-registered', { photographerId, name, idOrigin: 'random' }));
function learn(events, tagSets, photographerId, day = '2026-11-01') {
  const c = card(...tagSets);
  const plan = planImportLearning(protectCameraGroups(c.records, c.assessed, ring), deriveRegistryState(events), { photographerId, importId: newId(), day, newDeviceId: newId });
  return [...events, ...plan.events.map(p => ev(p.type, p.payload))];
}
const decide = (events, type, deviceId, photographerId) =>
  [...events, ev(type, { photographerId, deviceId, resolves: decisionContext(deriveRegistryState(events), deviceId, photographerId) }, 'registry')];
const statusSet = (events, photographerId, status) => [...events, ev('photographer-status-set', { photographerId, status, resolves: [] }, 'registry')];
const registry = (events, keyring = ring) => {
  const state = deriveRegistryState(events);
  return { ok: true, keyring, state, retired: retiredIds(events, { state }), shipped: P.bootstrapShippedIds([]), revision: String(events.length) };
};
const onlyDevice = (events) => [...deriveRegistryState(events).devices.keys()][0];
const suggest = (c, reg, listNames = LIST) => suggestForCard({ records: c.records, assessed: c.assessed, registry: reg, listNames });


const view = (c, reg, listNames = LIST) => importWorkspaceView(suggest(c, reg, listNames), c.assessed);
const confirmedAlpha = () => { let e = learn(registered(), [F.nikon1], PH.alpha); return decide(e, 'association-confirmed', onlyDevice(e), PH.alpha); };
console.log('importWorkspacePhotographerSuggestion');

t('E3: confirmed camera, every photo from it → preselect that photographer (to check, not confirmed)', () => {
  const v = view(card(F.nikon1, F.nikon1, F.nikon1), registry(confirmedAlpha()));
  assert.equal(v.preselect, 'Testalpha Bhai'); assert.equal(v.status, 'confirmed'); assert.equal(v.cameras, 1); assert.equal(v.unidentified, 0);
});
t('E3: observed (not confirmed) → shown, never preselected', () => {
  const v = view(card(F.nikon1), registry(learn(registered(), [F.nikon1], PH.alpha)));
  assert.equal(v.status, 'observed'); assert.equal(v.preselect, null); assert.deepEqual(v.candidates, [{ name: 'Testalpha Bhai', basis: 'observed' }]);
});
t('E3: a matching camera MODEL alone never names or preselects anyone', () => {
  const v = view(card(F.modelOnly), registry(learn(registered(), [F.modelOnly], PH.alpha)));
  assert.equal(v.status, 'unknown'); assert.equal(v.reason, 'model-only'); assert.equal(v.preselect, null); assert.deepEqual(v.candidates, []);
});
t('E3: same model, different body (new serial) → unknown, no preselect', () => {
  const v = view(card(F.nikon2), registry(confirmedAlpha()));
  assert.equal(v.status, 'unknown'); assert.equal(v.preselect, null);
});
t('E5: confirmed camera + a second, unregistered camera on the card → no preselect, choice required', () => {
  const v = view(card(F.nikon1, F.canon1), registry(confirmedAlpha()));
  assert.equal(v.preselect, null); assert.equal(v.cameras, 2);
  assert.ok(v.candidates.some(c => c.name === 'Testalpha Bhai'));
});
t('E5: confirmed camera + photos with no camera evidence → no preselect', () => {
  const c = card(F.nikon1, {});
  const v = view(c, registry(confirmedAlpha()));
  assert.equal(v.preselect, null); assert.ok(v.unidentified >= 1 || v.cameras !== 1, 'unidentified files counted');
});
t('E5: two cameras → two photographers → "multiple", both offered, nothing preselected', () => {
  let e = confirmedAlpha(); e = learn(e, [F.canon1], PH.gamma);
  const v = view(card(F.nikon1, F.canon1), registry(e));
  assert.equal(v.status, 'multiple'); assert.equal(v.preselect, null);
  assert.deepEqual(v.candidates.map(c => c.name).sort(), ['Testalpha Bhai', 'Testgamma Bhai']);
});
t('E5: shared camera (two photographers) → "multiple", no preselect', () => {
  let e = learn(registered(), [F.nikon1], PH.alpha, '2026-11-01'); e = learn(e, [F.nikon1], PH.beta, '2026-11-02');
  const v = view(card(F.nikon1), registry(e));
  assert.equal(v.status, 'multiple'); assert.equal(v.preselect, null);
});
t('E3: confirmed photographer not in the photographer list → nothing offered (no new record)', () => {
  const v = view(card(F.nikon1), registry(confirmedAlpha()), ['Other Person']);
  assert.equal(v.status, 'unknown'); assert.equal(v.reason, 'photographer-not-in-list'); assert.equal(v.preselect, null);
});
t('E4: candidate names are the canonical list names (spelling from the photographer list)', () => {
  const v = view(card(F.nikon1), registry(confirmedAlpha()), ['TESTALPHA bhai']);
  assert.equal(v.preselect, 'TESTALPHA bhai');
});
t('E3: retired photographer → never preselected', () => {
  const e = statusSet(confirmedAlpha(), PH.alpha, 'retired');
  const v = view(card(F.nikon1), registry(e));
  assert.equal(v.preselect, null);
});
t('registry not open / no keyring → unknown with a reason, no preselect', () => {
  assert.equal(importWorkspaceView(suggestForCard({ records: card(F.nikon1).records, assessed: card(F.nikon1).assessed, registry: { ok: false, reason: 'registry-not-open' }, listNames: LIST }), null).reason, 'registry-not-open');
  const v = view(card(F.nikon1), registry(confirmedAlpha(), null));
  assert.equal(v.preselect, null); assert.equal(v.status, 'unknown');
});
t('another computer\'s keyring cannot match this registry\'s bodies → unknown', () => {
  const v = view(card(F.nikon1), registry(confirmedAlpha(), otherRing));
  assert.equal(v.preselect, null); assert.notEqual(v.status, 'confirmed');
});
t('importWorkspaceView carries names and counts only — no serial, identifier or path', () => {
  const v = view(card(F.nikon1), registry(confirmedAlpha()));
  const text = JSON.stringify(v);
  for (const bad of ['7000001', '/fake/', 'deviceId', 'photographerId', PH.alpha]) assert.ok(!text.includes(bad), `no ${bad}`);
});
t('malformed input never throws', () => {
  assert.equal(importWorkspaceView(null, null).preselect, null);
  assert.equal(importWorkspaceView({ status: 'confirmed', candidates: [{ name: 'X', basis: 'confirmed' }] }, null).preselect, null);
});

// ── main-process query without a card (EQI-5: cardRecognitionService; companionService delegates to it) ──
t('card recognition not started / no source → state "none" (field untouched)', () => {
  const cs = require('../services/companionService');
  assert.equal(cs.photographerSuggestionForSource('').state, 'none');
  assert.equal(cs.photographerSuggestionForSource('/Volumes/NOCARD/DCIM').state, 'none');
  assert.equal(cs.photographerSuggestionForSource(42).state, 'none');
});

// ── parallel cards: each Import Workspace source gets ITS card's suggestion — the real cardRecognitionService with a
// stubbed card monitor and assessor (two attached cards, one named as a prefix of the other) ──
function recognitionWith(mode, jobs, cards) {
  const rec = require('../services/cardRecognitionService');
  rec.shutdown();
  const synced = [];
  let pollFn = null;
  const monitor = { getLatest: () => ({ cards }), subscribe: (fn) => { pollFn = fn; return () => { pollFn = null; }; }, acquire: () => {}, release: () => {} };
  rec.start({ monitor, mode, assessorFactory: () => ({
    sync: (cs) => synced.push((cs || []).map(c => c.sourceId).sort().join(',')),
    get: (id) => jobs[id] || null, shutdown: () => {}, getDiagnostics: () => ({ jobs: [] }), verify: async () => null,
  }) });
  return { rec, synced, poll: () => pollFn && pollFn() };
}
const confirmedJob = (name) => ({
  state: 'complete', cameras: { groups: [{}], unknown: [], conflicts: [] },
  // suggestionForJob caches on the job by registry state + list size; with no registry open the key is fixed.
  photographerSuggestion: { key: 'registry-not-open|0', value: { status: 'confirmed', candidates: [{ name, basis: 'confirmed' }] } },
});

t('parallel cards keep separate identities — each source resolves to its own card and assessment', () => {
  const cards = [{ sourceId: 'A', mountpoint: '/Volumes/CARD' }, { sourceId: 'B', mountpoint: '/Volumes/CARD 2' }, { sourceId: 'C', mountpoint: '/Volumes/CARD3' }];
  const jobs = { A: confirmedJob('Testalpha Bhai'), B: confirmedJob('Testbeta Bhai'), C: { state: 'running', done: 3, total: 9 } };
  const { rec } = recognitionWith('all', jobs, cards);
  const fn = (p) => rec.photographerSuggestionForSource(p);
  assert.equal(fn('/Volumes/CARD').preselect, 'Testalpha Bhai');
  assert.equal(fn('/Volumes/CARD/DCIM/100CANON').preselect, 'Testalpha Bhai', 'a folder inside the card resolves to that card');
  assert.equal(fn('/Volumes/CARD 2/DCIM').preselect, 'Testbeta Bhai', '"CARD 2" is never mistaken for "CARD" (name prefix)');
  assert.equal(fn('/Volumes/CARD3').state, 'assessing', 'a card still being assessed reports progress, no name');
  assert.deepEqual(fn('/Volumes/CARD3').progress, { done: 3, total: 9 });
  assert.equal(fn('/Volumes/CARDX').state, 'none', 'an unattached path is not a card');
  rec.shutdown();
});

// ── EQI-5 Phase 4: suggestions no longer depend on the menu-bar companion being enabled ──
t('companion off (on-demand): no card is read until the Import Workspace asks, then ONLY that card', () => {
  const cards = [{ sourceId: 'A', mountpoint: '/Volumes/CARD' }, { sourceId: 'B', mountpoint: '/Volumes/CARD 2' }];
  const jobs = {};
  const { rec, synced, poll } = recognitionWith('on-demand', jobs, cards);
  poll();
  assert.ok(synced.every(x => x === ''), 'no background card reads with the companion off');
  assert.equal(rec.photographerSuggestionForSource('/Volumes/CARD 2/DCIM').state, 'assessing', 'the first request starts reading that card');
  assert.equal(synced[synced.length - 1], 'B', 'only the requested card is assessed');
  jobs.B = confirmedJob('Testbeta Bhai');
  poll();
  assert.equal(synced[synced.length - 1], 'B', 'later polls keep only the requested card');
  const r = rec.photographerSuggestionForSource('/Volumes/CARD 2');
  assert.equal(r.preselect, 'Testbeta Bhai', 'confirmed, single camera → preselected for the operator to check');
  cards.splice(1, 1);   // card B removed
  poll();
  assert.equal(synced[synced.length - 1], '', 'a removed card is forgotten');
  rec.shutdown();
});

t('companion off: an uncertain identity is still never preselected (operator confirmation rule unchanged)', () => {
  const cards = [{ sourceId: 'A', mountpoint: '/Volumes/CARD' }];
  const observed = confirmedJob('Testalpha Bhai');
  observed.photographerSuggestion.value = { status: 'observed', candidates: [{ name: 'Testalpha Bhai', basis: 'observed' }] };
  const { rec } = recognitionWith('on-demand', { A: observed }, cards);
  const r = rec.photographerSuggestionForSource('/Volumes/CARD');
  assert.equal(r.state, 'ready');
  assert.equal(r.preselect, null);
  assert.deepEqual(r.candidates.map(c => c.name), ['Testalpha Bhai']);
  rec.shutdown();
});

t('main.js starts card recognition before the companion, in a mode set by the companion setting, and routes the suggestion IPC to it', () => {
  const main = require('fs').readFileSync(require('path').join(__dirname, '..', 'main', 'main.js'), 'utf8');
  assert.ok(main.indexOf('_startCardRecognition();\n  _startCompanion();') > 0, 'recognition starts first');
  assert.match(main, /mode: companionOn \? 'all' : 'on-demand'/);
  assert.match(main, /'photographer:suggestForSource'[^\n]*cardRecognitionService'\)\.photographerSuggestionForSource/);
  const cs = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'companionService.js'), 'utf8');
  assert.doesNotMatch(cs, /createCardAssessor\(/, 'the companion no longer creates its own assessor');
  const learn = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'photographerLearningRuntime.js'), 'utf8');
  assert.match(learn, /cardRecognitionService'\)\.findAssessedRecords/, 'learning reuses the same assessment without the companion');
});

// ── renderer wiring (static): never overrides an operator choice, no auto-create ──
t('renderer: suggestion fills only an untouched, empty field and never calls Add New', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const i = src.indexOf('function _attachPhotographerSuggestion'); assert.ok(i > 0);
  const fn = src.slice(i, src.indexOf('\nasync function showEventImportConfirmModal', i));
  assert.match(fn, /if \(r\.preselect\) \{\s*if \(!touched && !current\)/);
  assert.ok(!/_addNew|addListItem|registerPhotographer/.test(fn), 'never creates a photographer');
  assert.ok(src.includes('_attachPhotographerSuggestion(_eiPhotographerDD') && src.includes('_attachPhotographerSuggestion(_qiPhotographerDD'), 'both photographer fields');
});

console.log(`importWorkspacePhotographerSuggestion: ${passed} passed`);

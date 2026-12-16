'use strict';
// The companion's metadata status bar keeps a batch whose crash-recovery record was not saved as
// "Requires Attention" (persistent, actionable: the bar opens Metadata Management), and says so while it writes.
const assert = require('assert');
const Module = require('module');
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'electron') return { ipcMain: { handle() {}, on() {}, removeListener() {}, removeHandler() {} }, BrowserWindow: function () {}, screen: {}, app: { on() {} }, nativeImage: {}, Tray: function () {}, Menu: {}, shell: {} };
  return origLoad.call(this, req, parent, isMain);
};
const { _test } = require('../services/companionService');
Module._load = origLoad;
let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log('  ok', name); };

const base = { active: 0, queued: 0, done: 0, total: 0, failedBatches: [], batches: 1 };
t('an unprotected batch counts as attention until acknowledged', () => {
  const v = _test.metadataView({ ...base, unprotectedBatches: ['b1'], unprotectedActive: 0 }, new Set());
  assert.equal(v.attention, 1);
  assert.equal(v.unprotected, 0);
  assert.equal(_test.metadataView({ ...base, unprotectedBatches: ['b1'], unprotectedActive: 0 }, new Set(['b1'])).attention, 0);
});
t('while it is still writing the bar knows it is unprotected (even after acknowledgement)', () => {
  const v = _test.metadataView({ ...base, active: 1, done: 2, total: 5, unprotectedBatches: ['b1'], unprotectedActive: 1 }, new Set(['b1']));
  assert.equal(v.unprotected, 1);
});
t('a batch both failed and unprotected counts once', () => {
  assert.equal(_test.metadataView({ ...base, failedBatches: ['b1'], unprotectedBatches: ['b1'] }, new Set()).attention, 1);
});
t('older queue summaries without the field still work', () => {
  assert.equal(_test.metadataView(base, new Set()).attention, 0);
});
t('opening Metadata Management acknowledges unprotected batches too', () => {
  const acked = new Set();
  _test.acknowledge({ ...base, failedBatches: ['f1'], unprotectedBatches: ['u1'] }, acked);
  assert.deepEqual([...acked].sort(), ['f1', 'u1']);
});
t('a batch interrupted without its recovery record (previous session) is attention and is NOT acknowledged by opening Metadata Management', () => {
  const q = { ...base, interruptedUnprotected: [{ batchId: 'c1', eventId: 'E', total: 3 }] };
  const acked = new Set();
  _test.acknowledge(q, acked);
  const v = _test.metadataView(q, acked);
  assert.equal(v.attention, 1);
  assert.deepEqual(v.interrupted, [{ batchId: 'c1', eventId: 'E', total: 3 }]);
});
t('a batch whose restart notice could not be saved stays listed after Metadata Management is opened', () => {
  const q = { ...base, active: 1, done: 1, total: 4, unprotectedBatches: ['n1'], unprotectedActive: 1, markerNotSaved: [{ batchId: 'n1', eventId: 'E', finished: false }] };
  const acked = new Set();
  _test.acknowledge(q, acked);
  const v = _test.metadataView(q, acked);
  assert.deepEqual(v.markerNotSaved, [{ batchId: 'n1', eventId: 'E', finished: false }]);
  assert.equal(v.unprotected, 1, 'the bar still says recovery record not saved while it writes');
  assert.deepEqual(_test.metadataView(base, new Set()).markerNotSaved, [], 'older summaries: empty list');
});
console.log(`companionRecoveryAttention: ${pass} passed`);

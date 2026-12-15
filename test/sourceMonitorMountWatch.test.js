'use strict';

// Card lifecycle performance audit — insertion latency. The shared drive poller runs every
// POLL_INTERVAL_MS (5 s), so a newly inserted card waited 0–5 s (measured 1.6–4.9 s) before
// the companion saw it. An optional mount watcher now asks for an early poll when the mount
// table changes; the interval poll stays as the fallback and remains the only source of truth
// (the watcher never reports drives itself).
//
// Run: node test/sourceMonitorMountWatch.test.js

const assert = require('node:assert/strict');
const { createSourceMonitor } = require('../services/sourceMonitorService');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeWatcher() {
  const w = { listeners: 0, stopped: 0, fire: null };
  w.watch = (onChange) => { w.listeners++; w.fire = onChange; return () => { w.stopped++; w.fire = null; }; };
  return w;
}

function make({ watchMounts, intervalMs = 60000 } = {}) {
  const state = { calls: 0, drives: { dcim: [], removable: [] } };
  const logs = [];
  const monitor = createSourceMonitor({
    listDrives: async () => { state.calls++; return state.drives; },
    getTargets: () => [],
    intervalMs,
    watchMounts,
    log: (m) => logs.push(m),
  });
  return { monitor, state, logs };
}

(async () => {
  await t('a mount change polls well before the interval would', async () => {
    const w = fakeWatcher();
    const { monitor, state } = make({ watchMounts: w.watch });
    await monitor.acquire('companion');
    const before = state.calls;
    state.drives = { dcim: [{ mountpoint: '/Volumes/CARD', label: 'CARD', size: 1 }], removable: [] };
    w.fire();
    await sleep(600);
    assert.ok(state.calls > before, 'no early poll after the mount change');
    assert.equal(monitor.getLatest().cards.length, 1);
    monitor.release('companion');
  });

  await t('a burst of mount events is coalesced (no poll storm)', async () => {
    const w = fakeWatcher();
    const { monitor, state } = make({ watchMounts: w.watch });
    await monitor.acquire('companion');
    const before = state.calls;
    for (let i = 0; i < 25; i++) w.fire();
    await sleep(2200);
    const extra = state.calls - before;
    assert.ok(extra >= 1 && extra <= 2, `expected 1–2 polls for one burst, got ${extra}`);
    monitor.release('companion');
  });

  await t('the watcher starts with the poller and stops when the last consumer releases', async () => {
    const w = fakeWatcher();
    const { monitor, state } = make({ watchMounts: w.watch });
    assert.equal(w.listeners, 0, 'watching before anyone acquired');
    await monitor.acquire('companion');
    await monitor.acquire('main-window');
    assert.equal(w.listeners, 1, 'one watcher regardless of consumers');
    monitor.release('main-window');
    assert.equal(w.stopped, 0, 'stopped while a consumer remains');
    monitor.release('companion');
    assert.equal(w.stopped, 1);
    const calls = state.calls;
    await sleep(1800);
    assert.equal(state.calls, calls, 'a pending early poll ran after the poller stopped');
  });

  await t('a pending early poll is cancelled when the poller stops', async () => {
    const w = fakeWatcher();
    const { monitor, state } = make({ watchMounts: w.watch });
    await monitor.acquire('companion');
    const fire = w.fire;
    fire();
    monitor.release('companion');
    const calls = state.calls;
    fire();              // a late event from the OS after close must not poll either
    await sleep(1800);
    assert.equal(state.calls, calls);
  });

  await t('a watcher that cannot start leaves the interval poller working', async () => {
    const { monitor, state, logs } = make({ watchMounts: () => { throw new Error('EPERM'); }, intervalMs: 100 });
    await monitor.acquire('companion');
    const c0 = state.calls;
    await sleep(350);
    assert.ok(state.calls >= c0 + 2, 'interval polling stopped');
    assert.ok(logs.some(l => /mount watch/i.test(l)), 'failure not logged');
    assert.ok(!logs.some(l => /\/Volumes\/|EPERM/.test(l) && /CARD/.test(l)));
    monitor.release('companion');
  });

  await t('without a watcher the poller behaves exactly as before', async () => {
    const { monitor, state } = make({ intervalMs: 60000 });
    await monitor.acquire('companion');
    const c0 = state.calls;
    await sleep(300);
    assert.equal(state.calls, c0);
    monitor.release('companion');
  });

  console.log(`\n${passed} passed${process.exitCode ? ' — FAILURES above' : ''}`);
})();

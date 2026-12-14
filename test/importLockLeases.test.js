'use strict';
/**
 * importLockLeases.test.js — RC.14 hotfix: this computer's direct-archive import lock is joined by its own next
 * import once it covers only background metadata; never while someone copies under it; never by a job carrying
 * .xmp sidecars; the heartbeat stops every copying holder when the lock is lost; the LAST holder releases it.
 */
const assert = require('node:assert/strict');
const { createImportLockLeases } = require('../services/importLockLeases');

let passed = 0, failed = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log(`  ok — ${name}`); }, (err) => { failed++; console.log(`  FAIL — ${name}`); console.log(err); });
}
function rig({ renew = () => ({ renewed: true }) } = {}) {
  const released = [], timers = [];
  const lockService = { LOCK_HEARTBEAT_INTERVAL_MS: 1000, renewLock: async (...a) => renew(...a), releaseLock: async (p) => { released.push(p); } };
  const leases = createImportLockLeases({ lockService, setIntervalFn: (fn) => { const h = { fn, cleared: false }; timers.push(h); return h; }, clearIntervalFn: (h) => { if (h) h.cleared = true; } });
  const holder = () => { const h = { signal: { aborted: false, reason: null }, aborts: [] }; h.abort = (why) => h.aborts.push(why); return h; };
  const lock = (p) => ({ lockPath: p, lockData: { jobId: 'direct-1', deviceName: 'mac' } });
  const tick = async () => { for (const h of timers) if (!h.cleared) await h.fn(); await new Promise(r => setImmediate(r)); };
  return { leases, released, timers, holder, lock, tick };
}
const P = '/NAS/Coll/Event/Ali Bhai/.lock';

(async () => {
  console.log('importLockLeases');

  await t('a lock with a holder still COPYING is never joined; once every holder is done copying (metadata only) it is', () => {
    const { leases, holder, lock } = rig();
    const a = leases.create(lock(P), holder());
    assert.equal(leases.join(P, holder()), null, 'A is still copying: a second copy into the same folder never overlaps');
    assert.equal(leases.isJoinable(P), false);
    leases.copyDone([a]);
    assert.equal(leases.isJoinable(P), true);
    const b = leases.join(P, holder());
    assert.ok(b, 'B joins the lock A holds for its metadata');
    assert.equal(leases.isJoinable(P), false, 'B is copying now');
  });

  await t('the LAST holder releases the lock; earlier releases (A\'s metadata done first, or B\'s) keep it; release is idempotent', () => {
    const { leases, holder, lock, released, timers } = rig();
    const a = leases.create(lock(P), holder());
    leases.copyDone([a]);
    const b = leases.join(P, holder());
    leases.release(a);                       // A's metadata batch_complete
    leases.release(a);                       // twice: no effect
    assert.deepEqual(released, [], 'B still copies under it');
    assert.equal(leases.isHeld(P), true);
    leases.copyDone([b]);
    leases.release(b);
    assert.deepEqual(released, [P]);
    assert.equal(timers[0].cleared, true, 'heartbeat stopped');
    assert.equal(leases.isHeld(P), false);
  });

  await t('lock lost (heartbeat): every holder still copying is stopped; a holder only writing metadata is not', async () => {
    let renewed = true;
    const { leases, holder, lock, tick } = rig({ renew: () => ({ renewed, reason: 'stolen' }) });
    const ha = holder(), hb = holder();
    const a = leases.create(lock(P), ha);
    leases.copyDone([a]);
    leases.join(P, hb);
    renewed = false;
    await tick();
    assert.deepEqual(hb.aborts, ['lock-lost']);
    assert.equal(hb.signal.aborted, true);
    assert.equal(hb.signal.reason, 'stolen');
    assert.deepEqual(ha.aborts, [], 'A copies nothing any more');
  });

  await t('jobs carrying .xmp sidecars are recognised (they never join); media-only jobs are not', () => {
    const { leases } = rig();
    assert.equal(leases.carriesSidecars([{ src: '/C/IMG_1.CR3', dest: '/N/IMG_1.CR3' }, { src: '/C/IMG_1.XMP', dest: '/N/IMG_1.XMP' }]), true);
    assert.equal(leases.carriesSidecars([{ src: '/C/IMG_1.CR3', dest: '/N/IMG_1.CR3' }, { src: '/C/IMG_1.JPG', dest: '/N/IMG_1.JPG' }]), false);
  });

  await t('a different folder\'s lock is never joined', () => {
    const { leases, holder, lock } = rig();
    const a = leases.create(lock(P), holder());
    leases.copyDone([a]);
    assert.equal(leases.join('/NAS/Coll/Event/Zainab Bai/.lock', holder()), null);
  });

  console.log(`importLockLeases: ${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
  process.exit(failed ? 1 : 0);
})();

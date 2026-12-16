'use strict';

// RC.16: the "metadata may be incomplete" restart marker is written durably — the temporary file is
// flushed before it is renamed into place, and the containing folder is flushed after the rename (on
// macOS Node's fsync is F_FULLFSYNC). A flush failure is reported to the caller, never swallowed, and
// never leaves a half-written marker that would be read as a valid one. Normal imports never write it.
// Run: node test/metadataUnprotectedMarkerDurability.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

process.env.AUTOINGEST_METADATA_QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-mq-durable-'));
const queueStore = require('../main/metadataQueueStore');

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ok — ${name}`); }
  catch (err) { console.error(`  FAIL — ${name}`); console.error(err); process.exitCode = 1; }
}

// Records every open / sync / rename in order (by base name), delegating to the real fs.
function instrument({ failSyncOf = null } = {}) {
  const ops = [];
  const origOpen = fsp.open;
  const origRename = fsp.rename;
  fsp.open = async (p, flags, ...rest) => {
    const fh = await origOpen(p, flags, ...rest);
    const name = path.basename(p);
    ops.push(`open:${name}:${flags || 'r'}`);
    const origSync = fh.sync.bind(fh);
    fh.sync = async () => {
      ops.push(`sync:${name}`);
      if (failSyncOf && name === failSyncOf) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
      return origSync();
    };
    return fh;
  };
  fsp.rename = async (a, b) => { ops.push(`rename:${path.basename(a)}->${path.basename(b)}`); return origRename(a, b); };
  return { ops, restore: () => { fsp.open = origOpen; fsp.rename = origRename; } };
}

(async () => {
  console.log('metadataUnprotectedMarkerDurability');
  const dirName = path.basename(queueStore.unprotectedDir ? queueStore.unprotectedDir() : 'unprotected');

  await t('marker: file flushed before the rename, folder flushed after it', async () => {
    const io = instrument();
    try { await queueStore.markUnprotected('b-1', { total: 5, eventId: 'E1' }); } finally { io.restore(); }
    const i = (s) => io.ops.indexOf(s);
    assert.ok(i('sync:b-1.json.tmp') >= 0, `temporary file flushed (${io.ops.join(' | ')})`);
    assert.ok(i('sync:b-1.json.tmp') < i('rename:b-1.json.tmp->b-1.json'), 'flushed before rename');
    if (process.platform !== 'win32') {
      assert.ok(i(`sync:${dirName}`) > i('rename:b-1.json.tmp->b-1.json'), 'folder flushed after rename');
    }
    const [m] = (await queueStore.listUnprotected()).filter(x => x.batchId === 'b-1');
    assert.equal(m.total, 5); assert.equal(m.eventId, 'E1'); assert.equal(m.outcome, undefined);
  });

  await t('outcome "failed" is written the same durable way and read back', async () => {
    const io = instrument();
    try { await queueStore.markUnprotectedFailed('b-1', { total: 5, eventId: 'E1', failed: 2 }); } finally { io.restore(); }
    assert.ok(io.ops.indexOf('sync:b-1.json.tmp') < io.ops.indexOf('rename:b-1.json.tmp->b-1.json'));
    const [m] = (await queueStore.listUnprotected()).filter(x => x.batchId === 'b-1');
    assert.equal(m.outcome, 'failed'); assert.equal(m.failed, 2);
    await queueStore.clearUnprotected('b-1');
  });

  await t('a file flush failure rejects and leaves no marker that reads as valid', async () => {
    const io = instrument({ failSyncOf: 'b-2.json.tmp' });
    let err = null;
    try { await queueStore.markUnprotected('b-2', { total: 1 }); } catch (e) { err = e; } finally { io.restore(); }
    assert.equal(err && err.code, 'EIO', 'rejected with the flush error');
    assert.ok(!io.ops.some(o => o.startsWith('rename:b-2')), 'never renamed into place');
    assert.equal((await queueStore.listUnprotected()).filter(x => x.batchId === 'b-2').length, 0);
  });

  await t('a folder flush failure rejects (the caller shows "restart notice not saved")', async () => {
    if (process.platform === 'win32') return;
    const io = instrument({ failSyncOf: dirName });
    let err = null;
    try { await queueStore.markUnprotected('b-3', { total: 1 }); } catch (e) { err = e; } finally { io.restore(); }
    assert.equal(err && err.code, 'EIO');
    await queueStore.clearUnprotected('b-3');
  });

  await t('invalid batch ids are refused before anything is written', async () => {
    for (const bad of ['../x', '.', '..', 'a/b', '']) {
      await assert.rejects(() => queueStore.markUnprotected(bad, {}), (e) => e.code === 'EINVAL', bad);
    }
  });

  console.log(`${passed} passed`);
  await fsp.rm(process.env.AUTOINGEST_METADATA_QUEUE_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(process.exitCode || 0);
})();

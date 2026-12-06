/**
 * volumeEjectService.js — safe ejection of ONE selected removable source volume (memory card).
 * Main process only.
 *
 * Order of checks (each refusal is a stated reason; nothing is ejected on a refusal):
 *   1. the platform is supported (macOS; Windows is refused — see below);
 *   2. the volume is still mounted at the selected mount point AND is the same volume that was selected
 *      (the mount point's device id equals the identity captured when the card was selected — a card
 *      ejected and replaced by another card with the same label is never ejected in its place);
 *   3. no AutoIngest operation still needs the card (sourceIoRegistry: import copy/verify, a queued
 *      import for this card, Source Cleanup moving files to the Trash, camera identification reads);
 *   4. the volume is not, and does not hold, an AutoIngest archive / Local Staging / profile folder;
 *   5. macOS says it is an ejectable, non-internal device.
 * Then `diskutil eject <whole disk>` (or `diskutil unmount <mount point>` when another volume of the same
 * disk is mounted, so only the selected volume goes) — through execFile with array arguments, never a
 * shell, never `force`. Success is reported only after the mount point is confirmed gone (or holds a
 * different device). A refusal by macOS (a process has a file open) is reported with the dissenting
 * process's name, and the card stays mounted.
 *
 * Windows: not implemented — the companion disables Eject there and points to "Safely Remove Hardware".
 * No path, label or process path is logged.
 */

'use strict';

const path = require('path');

const EJECT_TIMEOUT_MS = 60000;
const INFO_TIMEOUT_MS = 15000;

/** Minimal XML-plist reader for diskutil's flat <dict> of scalars (strings, integers, booleans). */
function parsePlistDict(xml) {
  const out = {};
  if (typeof xml !== 'string') return out;
  const body = xml.replace(/<array>[\s\S]*?<\/array>/g, '<array/>');   // nested arrays are not needed
  const re = /<key>([^<]+)<\/key>\s*(?:<(string|integer|real)>([^<]*)<\/\2>|<(true|false)\/>|<(string|array|dict)\/>)/g;
  let m;
  while ((m = re.exec(body))) {
    const k = m[1];
    if (m[2] === 'integer' || m[2] === 'real') out[k] = Number(m[3]);
    else if (m[2] === 'string') out[k] = m[3].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&quot;/g, '"');
    else if (m[4]) out[k] = m[4] === 'true';
    else out[k] = m[5] === 'string' ? '' : null;
  }
  return out;
}

/** Mount points of every mounted volume on `wholeDisk` from `mount` output lines ("/dev/disk5s1 on /x (...)"). */
function mountsOnDisk(mountOutput, wholeDisk) {
  const res = [];
  const re = new RegExp(`^/dev/${wholeDisk.replace(/[^a-z0-9]/gi, '')}(?:s\\d+)* on (.+) \\(`, 'i');
  for (const line of String(mountOutput || '').split('\n')) {
    const m = line.match(re);
    if (m) res.push(m[1]);
  }
  return res;
}

/** The dissenting process's NAME only (never its path) from diskutil's refusal text. */
function dissenterName(text) {
  const m = String(text || '').match(/dissented by PID \d+ \(([^)]*)\)/i);
  return m ? path.basename(m[1]).slice(0, 60) : null;
}

const BUSY_REASONS = {
  import: { code: 'import-reading', message: 'Cannot Eject — Import Still Reading Card' },
  queued: { code: 'import-queued', message: 'Cannot Eject — an import for this card is queued' },
  cleanup: { code: 'cleanup-running', message: 'Cannot Eject — Cleanup in Progress' },
  identify: { code: 'identify-reading', message: 'Cannot Eject — AutoIngest is still reading camera details from the card' },
};

/**
 * @param {object} deps
 * @param {(cmd: string, args: string[], opts: object) => Promise<{stdout: string, stderr: string}>} deps.execFile
 *        rejects with err.stdout / err.stderr on a non-zero exit
 * @param {(p: string) => Promise<{dev: number}|null>} deps.statMount
 * @param {{ activeFor: (root: string) => string[] }} deps.sourceIo
 * @param {() => string[]} deps.protectedRoots  archive root(s), Local Staging, userData
 * @param {string} [deps.platform]
 */
function createVolumeEjectService(deps) {
  const platform = deps.platform || process.platform;
  const sep = path.sep;
  const inside = (p, root) => { const a = path.resolve(p); const b = path.resolve(root); return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep); };

  function supported() { return platform === 'darwin'; }

  /**
   * Can this volume be ejected right now? Never changes anything.
   * @param {{ mountpoint: string, volumeDev?: number|null }} vol
   * @returns {Promise<{ ok: boolean, code?: string, message?: string }>}
   */
  async function check(vol) {
    if (!supported()) return { ok: false, code: 'unsupported', message: 'Eject from AutoIngest is not available on this system — use the operating system\'s Safely Remove Hardware' };
    if (!vol || typeof vol.mountpoint !== 'string' || !path.isAbsolute(vol.mountpoint)) return { ok: false, code: 'invalid', message: 'No card selected' };
    const st = await deps.statMount(vol.mountpoint);
    if (!st) return { ok: false, code: 'not-mounted', message: 'The card is no longer mounted' };
    if (Number.isFinite(vol.volumeDev) && st.dev !== vol.volumeDev) return { ok: false, code: 'identity-changed', message: 'A different card is now at this location — select it again' };
    const busy = deps.sourceIo.activeFor(vol.mountpoint);
    for (const k of ['import', 'queued', 'cleanup', 'identify']) if (busy.includes(k)) return { ok: false, ...BUSY_REASONS[k] };
    for (const r of (deps.protectedRoots() || []).filter(Boolean)) {
      if (inside(r, vol.mountpoint)) return { ok: false, code: 'protected', message: 'This volume holds the AutoIngest archive, Local Staging or profile — it is not ejected from here' };
    }
    return { ok: true };
  }

  async function _info(target) {
    const { stdout } = await deps.execFile('diskutil', ['info', '-plist', target], { timeout: INFO_TIMEOUT_MS });
    return parsePlistDict(stdout);
  }

  /**
   * Ejects the selected volume. Resolves { ok, state, code?, message? } — never throws.
   * state: 'ejected' (whole device ejected, safe to remove) | 'unmounted' (only this volume) | 'refused' | 'failed'
   */
  async function eject(vol) {
    try {
      const pre = await check(vol);
      if (!pre.ok) return { ok: false, state: 'refused', code: pre.code, message: pre.message };
      const info = await _info(vol.mountpoint).catch(() => null);
      if (!info || !info.DeviceIdentifier || !info.ParentWholeDisk) return { ok: false, state: 'refused', code: 'unknown-device', message: 'macOS could not identify this card' };
      // diskutil's mount point must be the very volume selected (same device id; /private aliases allowed).
      const stInfo = info.MountPoint ? await deps.statMount(info.MountPoint) : null;
      const stSel = await deps.statMount(vol.mountpoint);
      if (!stInfo || !stSel || stInfo.dev !== stSel.dev) {
        return { ok: false, state: 'refused', code: 'identity-changed', message: 'A different card is now at this location — select it again' };
      }
      if (info.Internal === true && info.Ejectable !== true) return { ok: false, state: 'refused', code: 'internal', message: 'This is an internal disk — it is not ejected from here' };
      if (info.Ejectable === false && info.RemovableMediaOrExternalDevice === false) return { ok: false, state: 'refused', code: 'not-ejectable', message: 'macOS reports this volume as not ejectable' };
      const whole = String(info.ParentWholeDisk).replace(/[^a-z0-9]/gi, '');
      let others = [];
      try { const { stdout } = await deps.execFile('/sbin/mount', [], { timeout: INFO_TIMEOUT_MS }); others = mountsOnDisk(stdout, whole).filter(m => path.resolve(m) !== path.resolve(info.MountPoint || vol.mountpoint)); }
      catch { others = ['?']; }   // unknown: unmount only the selected volume
      // Re-check source I/O immediately before the system call (an import may have started meanwhile).
      const again = await check(vol);
      if (!again.ok) return { ok: false, state: 'refused', code: again.code, message: again.message };
      const wholeEject = others.length === 0;
      try {
        await deps.execFile('diskutil', wholeEject ? ['eject', whole] : ['unmount', vol.mountpoint], { timeout: EJECT_TIMEOUT_MS });
      } catch (err) {
        const text = `${err && err.stderr || ''}\n${err && err.stdout || ''}`;
        const who = dissenterName(text);
        const busy = /dissent|busy|in use/i.test(text);
        return { ok: false, state: 'failed', code: busy ? 'volume-busy' : 'eject-failed',
          message: busy ? `Ejection Failed — Volume Busy${who ? ` (in use by ${who})` : ''}` : 'Ejection Failed — macOS did not eject the card' };
      }
      // Confirm with the system: the selected volume is no longer mounted there.
      const after = await deps.statMount(vol.mountpoint);
      const st0 = Number.isFinite(vol.volumeDev) ? vol.volumeDev : null;
      if (after && (st0 === null || after.dev === st0)) return { ok: false, state: 'failed', code: 'still-mounted', message: 'Ejection Failed — the card is still mounted' };
      return { ok: true, state: wholeEject ? 'ejected' : 'unmounted', message: wholeEject ? 'Safe to Remove' : 'Unmounted — safe to remove this volume (other volumes of the device stay mounted)' };
    } catch {
      return { ok: false, state: 'failed', code: 'eject-failed', message: 'Ejection Failed' };
    }
  }

  return { supported, check, eject };
}

module.exports = { createVolumeEjectService, parsePlistDict, mountsOnDisk, dissenterName };

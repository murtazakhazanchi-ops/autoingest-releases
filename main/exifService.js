'use strict';

/**
 * exifService.js — Post-import EXIF/XMP/IPTC metadata writer.
 *
 * Writes attribution and descriptive tags to every successfully-copied file
 * after an import transaction. Runs behind a bounded queue (maxConcurrency: 2)
 * so it never delays the import response.
 *
 * Metadata context must come from event.json + successful import results
 * (diskComponents, hijriDate). Never from transient renderer UI state.
 *
 * File handling:
 *   - RAW files  → write to .xmp sidecar placed next to the destination RAW.
 *                  Sidecar is created only if the destination RAW exists.
 *   - Images     → write directly (-overwrite_original).
 *   - Videos     → skipped entirely. Logged as "video metadata disabled".
 *                  Skipped files are NOT counted as failures.
 *
 * Tag schema — RAW XMP sidecar (XMP tags only; IPTC/EXIF don't apply to .xmp files):
 *   XMP-dc:Creator                    = [photographer]
 *   XMP-dc:Rights                     = © Aljamea-tus-Saifiyah
 *   XMP-dc:Subject                    = [keywords — see _buildKeywords]
 *   XMP-xmp:CreatorTool               = AutoIngest
 *   XMP-xmpRights:Marked              = True
 *   XMP-iptcCore:Location             = location (sublocation)
 *   XMP-photoshop:City                = city
 *   XMP-photoshop:Country             = country
 *   XMP-ajs:HijriDate                 = hijriDate  (only when present)
 *
 * Tag schema — images (JPEG/TIFF/PNG — all of the above PLUS):
 *   EXIF:Artist                       = photographer
 *   IPTC:By-line                      = photographer
 *   IPTC:CopyrightNotice              = © Aljamea-tus-Saifiyah
 *   IPTC:Credit                       = Aljamea-tus-Saifiyah
 *   IPTC:Sub-location                 = location
 *   IPTC:City                         = city
 *   IPTC:Country-PrimaryLocationName  = country
 *   IPTC:Keywords                     = [keywords]
 *
 * XMP-dc:Subject is written to all targets (sidecar + image). IPTC:Keywords is
 * written to images only. ExifTool silently drops IPTC:* when writing to .xmp
 * files because standalone XMP has no IPTC binary segment.
 *
 * Keyword rules (never collName, eventName, photographer):
 *   Always: location, city, country (when present on the resolved component)
 *   Component type tags (single-component): included only when comma-split
 *     produces exactly 1 tag; 0 or 2+ → suppressed (ambiguous).
 *   Component type tags (multi-component): all tags for that sub-event included;
 *     routing to the sub-event already disambiguates the intent.
 *   All keywords deduplicated (case-insensitive).
 *
 * Videos written to IPTC/EXIF: none.
 * DateTimeOriginal: never written. Camera date fields are never modified.
 */

const path   = require('path');
const fsp    = require('fs').promises;
const config = require('../config/app.config');
const { log } = require('../services/logger');
const { resolveExpectedMetadata } = require('../services/metadataExpectationService');
const queueStore = require('./metadataQueueStore');
const { DUMP_POLICY } = require('../services/metadataExpectationService');

// Absolute path to the ExifTool config file that declares the XMP-ajs namespace.
// When packaged, __dirname resolves inside app.asar which OS-level child processes
// cannot access. electron-builder's asarUnpack places the file at the real path
// app.asar.unpacked/main/exiftool-config.pl — use that path when packaged.
const EXIFTOOL_CONFIG = __dirname.includes('app.asar')
  ? path.join(__dirname.replace(/app\.asar([/\\])/, 'app.asar.unpacked$1'), 'exiftool-config.pl')
  : path.join(__dirname, 'exiftool-config.pl');

// ── ExifTool singleton ────────────────────────────────────────────────────────

let _ExifTool = null;

function _getExifTool() {
  if (!_ExifTool) {
    const { ExifTool } = require('exiftool-vendored');
    // -config must be the very first argument ExifTool sees at spawn time.
    // exiftool-vendored starts one persistent ExifTool process per slot and
    // pipes commands to its stdin. Any -config passed inside per-write args
    // arrives too late (process is already running) and is silently ignored.
    // We must inject -config before the required batch-mode flags
    // (-stay_open True -@ -) so the custom XMP-ajs namespace is registered
    // at startup.
    //
    // -api windowswidefile=1: forces ExifTool's own Perl process (see
    // Image::ExifTool::EncodeFileName / Image::ExifTool::Exists in the vendored
    // exiftool-vendored.pl distribution) to open EVERY file through the Windows
    // wide-character Win32API::File::CreateFileW routines, not just filenames
    // containing non-ASCII bytes. Root-caused from a v0.9.12-rc.10 real-machine
    // audit: fs.stat() on a plain-ASCII UNC sidecar path succeeded (proving the
    // path string itself was correctly formed — see _normalizeArchivePath below)
    // while the exact same path handed to ExifTool's .read() failed with "File
    // not found". Tracing ExifTool.pm confirms Exists()/Open() only route
    // through CreateFileW when EncodeFileName() sees a byte >= 0x80 in the
    // filename OR the WindowsWideFile option forces it — a pure-ASCII UNC path
    // (as in the failing case) falls through to plain Perl -e / open(), which
    // has long-standing limitations with Windows UNC/long paths that Node's own
    // fs module does not share. This is the same option ExifTool added for
    // forum report #15208 or similar UNC/long-path complaints. -charset
    // filename=utf8 (already sent per-task by exiftool-vendored on Windows) is
    // necessary but not sufficient — EncodeFileName() only activates when BOTH
    // CharsetFileName is set AND (non-ASCII bytes present OR force). This flag
    // supplies the "force" so ASCII UNC paths get the same robust file I/O.
    // NOT validated against a real Windows/UNC archive yet — see the fix
    // commit's PR notes / release report before treating this as confirmed.
    _ExifTool = new ExifTool({
      // 4 persistent processes let metadata reads/writes overlap NAS I/O latency
      // (each read is a network round-trip). The metadata-sync classify scan issues
      // reads with matching bounded concurrency to keep these busy without flooding.
      maxProcs: 4,
      taskTimeoutMillis: 30_000,
      exiftoolArgs: [
        '-config', EXIFTOOL_CONFIG,
        '-api', 'windowswidefile=1',
        '-stay_open', 'True', '-@', '-',
      ],
    });
  }
  return _ExifTool;
}

// Tears down a dead cluster and clears the singleton so _getExifTool() spawns
// a fresh instance on the next call. Used when BatchCluster reports it has ended
// (e.g. after an ExifTool process crash or a previous error that terminated the pool).
function _resetExifTool() {
  const old = _ExifTool;
  _ExifTool = null;
  if (old) old.end().catch(() => {});
}

// ── Extension sets ────────────────────────────────────────────────────────────

const RAW_EXTENSIONS = new Set(config.RAW_EXTENSIONS);

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mov', '.avi', '.mkv', '.mts', '.m2ts', '.wmv', '.flv',
]);

// ── Batch state ───────────────────────────────────────────────────────────────

/**
 * `status` is the original three-way write outcome (unchanged, for backward
 * compatibility with existing UI consumers). `classification` is the new,
 * finer-grained result the read-back verification produces — this is what
 * distinguishes a write that actually landed the expected fields from one that
 * merely didn't throw (the exact QMZ blind spot this fix closes).
 * @typedef {{
 *   status:         'pending'|'writing'|'done'|'skipped'|'error',
 *   classification: 'complete'|'partial'|'failed'|'excluded'|'ambiguous'|null,
 *   src:     string,
 *   dest:    string,
 *   sidecar: string|null,
 *   error:   string|null,
 * }} FileStatus
 *
 * @typedef {{
 *   total:     number,
 *   done:      number,
 *   skipped:   number,
 *   failed:    number,
 *   partial:   number,
 *   ambiguous: number,
 *   excluded:  number,
 *   files:     FileStatus[],
 * }} BatchStatus
 */

/** @type {Map<string, BatchStatus>} */
const _batches = new Map();

// ── Queue ─────────────────────────────────────────────────────────────────────

// Files processed at once — one per persistent ExifTool process (maxProcs above). A file's write is a
// chain of short ExifTool tasks (read attribution, read Dump values, write, read back), and on macOS
// every task is held ≥100 ms by batch-cluster's streamFlushMillis — so the queue is latency-bound,
// not CPU- or disk-bound (measured: 0.12 ExifTool cores busy at 2). Each file's own chain stays
// strictly sequential; only independent files overlap. 2 → 4 halved Event Dump metadata time
// (1,000 JPEGs 218 s → 114 s) with Source Cleanup review during metadata unchanged.
const MAX_CONCURRENCY = 4;
let _running = 0;
const _queue = [];

function _enqueue(fn) {
  _queue.push(fn);
  _drain();
}

function _drain() {
  while (_running < MAX_CONCURRENCY && _queue.length > 0) {
    const job = _queue.shift();
    _running++;
    job().finally(() => { _running--; _drain(); });
  }
}

// ── Tag builder ───────────────────────────────────────────────────────────────
// Decision logic (which component/keywords/photographer apply) lives entirely in
// metadataExpectationService — this only turns an already-resolved expectation
// into an ExifTool tag map. See that module for the evidence hierarchy.

/**
 * @param {ReturnType<import('../services/metadataExpectationService').resolveExpectedMetadata>} expectation
 * @param {boolean} isRaw
 * @returns {object}
 */
function _buildTags(expectation, isRaw) {
  if (expectation && expectation.policy === DUMP_POLICY) return _buildDumpTags(expectation, isRaw);
  const { photographer, photographerUnresolved, component, keywords, hijriDate, eventDescription, copyright } = expectation;
  const location = component?.location || '';
  const city     = component?.city     || '';
  const country  = component?.country  || '';

  // XMP tags — valid for both .xmp sidecars and embedded XMP in images.
  const tags = {
    'XMP-dc:Rights':            copyright,
    'XMP-dc:Subject':           keywords,
    'XMP-dc:Description':       eventDescription || '',
    'XMP-xmp:CreatorTool':      'AutoIngest',
    'XMP-xmpRights:Marked':     'True',
    'XMP-iptcCore:Location':    location,
    'XMP-photoshop:City':        city,
    'XMP-photoshop:Country':     country,
  };

  // photographerUnresolved means "don't guess" (e.g. a file directly inside a QMZ
  // sequence container, no photographer sub-folder found) — Creator/Artist/By-line are
  // omitted entirely rather than written empty, so ExifTool leaves whatever attribution
  // already exists on the file untouched instead of clearing it.
  if (!photographerUnresolved) {
    tags['XMP-dc:Creator'] = photographer ? [photographer] : [];
  }

  if (hijriDate) tags['XMP-ajs:HijriDate'] = hijriDate;

  if (!isRaw) {
    // IPTC/EXIF tags for direct image writes. Not sent to .xmp sidecar files.
    Object.assign(tags, {
      'IPTC:CopyrightNotice':              copyright,
      'IPTC:Credit':                       'Aljamea-tus-Saifiyah',
      'IPTC:Caption-Abstract':             eventDescription || '',
      'IPTC:Sub-location':                 location,
      'IPTC:City':                         city,
      'IPTC:Country-PrimaryLocationName':  country,
      'IPTC:Keywords':                     keywords,
    });
    if (!photographerUnresolved) {
      tags['EXIF:Artist']  = photographer || '';
      tags['IPTC:By-line'] = photographer || '';
    }
  }

  return tags;
}

/**
 * Event Dump policy (services/metadataExpectationService.js DUMP_POLICY): newly assigns ONLY Description, City,
 * Country and Creator (EXIF Artist / IPTC By-line on images), plus the rights fields every AutoIngest write already
 * carries. No keywords, no Sublocation and no Hijri date are assigned. The removals (_buildDumpRemovalArgs) take
 * off only values AutoIngest itself manages; anything else already on the file — camera metadata, capture dates,
 * the photographer's own keywords — is left as it is.
 */
function _buildDumpTags(expectation, isRaw) {
  const { photographer, photographerUnresolved, component, eventDescription, copyright } = expectation;
  const city = component?.city || '', country = component?.country || '';
  const tags = {
    'XMP-dc:Rights':          copyright,
    'XMP-dc:Description':     eventDescription || '',
    'XMP-xmp:CreatorTool':    'AutoIngest',
    'XMP-xmpRights:Marked':   'True',
    'XMP-ajs:HijriDate':      '',   // AutoIngest's own field: never on unsorted media (the photo may belong to another event)
  };
  if (city) tags['XMP-photoshop:City'] = city;
  if (country) tags['XMP-photoshop:Country'] = country;
  if (!photographerUnresolved) tags['XMP-dc:Creator'] = photographer ? [photographer] : [];
  if (!isRaw) {
    Object.assign(tags, {
      'IPTC:CopyrightNotice':  copyright,
      'IPTC:Credit':           'Aljamea-tus-Saifiyah',
      'IPTC:Caption-Abstract': eventDescription || '',
    });
    if (city) tags['IPTC:City'] = city;
    if (country) tags['IPTC:Country-PrimaryLocationName'] = country;
    if (!photographerUnresolved) {
      tags['EXIF:Artist']  = photographer || '';
      tags['IPTC:By-line'] = photographer || '';
    }
  }
  return tags;
}

/**
 * ExifTool "-TAG-=VALUE" arguments: a list item is removed only if present; a single-value tag is deleted only if
 * it equals one of the values. So a Dump write removes exactly the managed component keywords / Sublocation and
 * nothing else (an unrelated keyword or location stays).
 */
function _buildDumpRemovalArgs(expectation, isRaw) {
  if (!expectation || expectation.policy !== DUMP_POLICY) return [];
  const { htmlEncode } = require('exiftool-vendored/dist/WriteTask');
  const kws = Array.isArray(expectation.managedKeywords) ? expectation.managedKeywords : [];
  const locs = Array.isArray(expectation.managedLocations) ? expectation.managedLocations : [];
  const out = [];
  for (const k of kws) out.push(`-XMP-dc:Subject-=${htmlEncode(k)}`);
  for (const l of locs) out.push(`-XMP-iptcCore:Location-=${htmlEncode(l)}`);
  if (!isRaw) {
    for (const k of kws) out.push(`-IPTC:Keywords-=${htmlEncode(k)}`);
    for (const l of locs) out.push(`-IPTC:Sub-location-=${htmlEncode(l)}`);
  }
  return out;
}

/**
 * Transaction evidence for a Dump write: the managed values the write is about to take off (keywords, Sublocation,
 * Hijri date), read just before it — journaled with the outcome so a removal can always be reviewed or undone by
 * hand. null when there is nothing to remove (the normal case for a fresh import).
 */
async function _dumpManagedBefore(dest, isRaw, expectation) {
  const target = isRaw ? dest.slice(0, dest.length - path.extname(dest).length) + '.xmp' : _normalizeArchivePath(dest);
  try { await fsp.access(target); } catch { return null; }
  let t;
  try { t = await _getExifTool().read(target); } catch { return { unreadable: true }; }
  const out = {};
  const kw = [...new Set([..._managedPresent(t.Subject ?? t['XMP-dc:Subject'], expectation.managedKeywords), ...(isRaw ? [] : _managedPresent(t.Keywords ?? t['IPTC:Keywords'], expectation.managedKeywords))])];
  if (kw.length) out.keywords = kw;
  const loc = _managedPresent(t.Location ?? t['XMP-iptcCore:Location'], expectation.managedLocations);
  if (loc.length) out.location = loc[0];
  const hijri = _norm(t.HijriDate ?? t['XMP-ajs:HijriDate']);
  if (hijri.length) out.hijriDate = hijri[0];
  return Object.keys(out).length ? out : null;
}

/** Whether `dest` is inside the Dump folder of the event whose event.json is `eventJsonPath`. */
function _isInEventDump(eventJsonPath, dest) {
  if (!eventJsonPath || !dest) return false;
  const rel = path.relative(path.dirname(eventJsonPath), dest);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return require('../services/photographerSequenceService').isEventDumpName(rel.split(path.sep)[0]);
}

// ── Path normalization ────────────────────────────────────────────────────────
// Bug fix (metadata-xmp-write-failure): a forward-slash-shaped UNC path
// ("//server/share/...") reaches this service on Windows/NAS archives —
// `Error creating file: //FQ_PhotoArchive/...` in the tester's Activity Log.
// Node's own fs tolerates that shape on Windows, but ExifTool's Perl child
// process does not, so RAW copy + the pre-write XMP stub both succeed while
// the actual tag write fails — leaving an empty sidecar that looks like
// success in Explorer. path.win32.normalize repairs a UNC-shaped path into
// proper "\\server\share\..." form, but must NOT be applied unconditionally:
// on a POSIX host (tests, or a Mac-mounted archive) it would corrupt an
// ordinary "/..." path by turning every "/" into "\". Only rewrite paths
// that are already UNC-shaped (leading "\\\\" or "//"); local drive-letter
// and POSIX paths pass through untouched on every platform.
function _normalizeArchivePath(filePath) {
  if (typeof filePath !== 'string') return filePath;
  if (/^(\\\\|\/\/)/.test(filePath)) return path.win32.normalize(filePath);
  return filePath;
}

// ── File writer ───────────────────────────────────────────────────────────────

/**
 * Writes tags to a single file or its XMP sidecar (for RAW files).
 *
 * RAW: verifies destination file exists before creating/writing the sidecar.
 *      Never modifies the RAW file directly.
 * Image: writes in place with -overwrite_original.
 *
 * @param {string}  filePath  Absolute dest path.
 * @param {object}  tags      Tag map from _buildTags.
 * @param {boolean} isRaw
 * @returns {Promise<string|null>}  Sidecar path if created, else null.
 */
async function _writeMetadata(filePath, tags, isRaw, extraArgs = []) {
  const et = _getExifTool();
  // -config is now a startup arg (exiftoolArgs in constructor). Only per-write flags here.
  const writeArgs = ['-overwrite_original', ...extraArgs];

  filePath = _normalizeArchivePath(filePath);

  if (isRaw) {
    // Guard: do not create sidecar unless the destination RAW is on disk.
    try { await fsp.access(filePath); } catch {
      throw new Error(`Destination RAW not found, skipping sidecar: ${filePath}`);
    }

    const ext     = path.extname(filePath);
    const sidecar = filePath.slice(0, filePath.length - ext.length) + '.xmp';

    // Create a minimal XMP stub if the sidecar doesn't exist yet.
    let sidecarExists = false;
    try { await fsp.access(sidecar); sidecarExists = true; } catch { /* not found */ }
    let createdStub = false;
    if (!sidecarExists) {
      const stub =
        '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n' +
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">\n' +
        '</x:xmpmeta>\n' +
        '<?xpacket end="w"?>\n';
      await fsp.writeFile(sidecar, stub, 'utf8');
      createdStub = true;
    }

    try {
      await et.write(sidecar, tags, writeArgs);
    } catch (err) {
      // The stub above always lands on disk regardless of whether the real
      // ExifTool write below succeeds — so on failure it's a misleading
      // "sidecar exists but carries none of the intended metadata" artifact.
      // Only remove it when THIS call created it: a sidecar that already
      // existed before this call (real prior content, or a previous
      // successful write) must never be touched on a failed retry. Removing
      // a freshly-created stub also keeps the operation retryable — the next
      // attempt sees no sidecar and goes through the same create-then-write
      // path cleanly, rather than skipping stub creation against a stale
      // empty file.
      if (createdStub) {
        await fsp.unlink(sidecar).catch(() => {});
      }
      throw err;
    }
    return sidecar;
  }

  await et.write(filePath, tags, writeArgs);
  return null;
}

// ── Evidence adapter ──────────────────────────────────────────────────────────
// Translates exifService's existing per-batch context (already the evidence the
// resolver needs) into the resolver's evidence shape. This is a pure translation,
// not decision logic — which shape to use is signaled by the presence of
// `diskComponents` (standard/reapply) vs `component` (QMZ) on the context object.

// Per-file evidence carries only the group the resolver would pick for that file — the FIRST group
// listing it by normalised path (resolveExpectedMetadata never looks past it) — with only that file.
// Carrying the whole groups array made every evidence O(batch) and the batch manifest O(batch²):
// 128 MB at 1,000 files, past V8's string limit (manifest write fails) at ~2,000.
// The lookup is indexed once per groups array and rebuilt whenever a group or its file list changes.
const _groupIndex = new WeakMap();
function _groupShape(groups) {
  return groups.map(g => (g && Array.isArray(g.files) ? `${g.files.length}` : '-')).join(',');
}
function _firstGroupFor(groups, filePath) {
  let idx = _groupIndex.get(groups);
  const shape = _groupShape(groups);
  if (!idx || idx.shape !== shape || idx.refs.some((r, i) => r !== groups[i] || (r && r.files !== idx.lists[i]))) {
    const map = new Map();
    for (const g of groups) {
      if (!g || !Array.isArray(g.files)) continue;
      for (const f of g.files) {
        if (typeof f !== 'string') continue;
        const k = path.normalize(f);
        if (!map.has(k)) map.set(k, [g, f]);
      }
    }
    idx = { shape, map, refs: [...groups], lists: groups.map(g => g && g.files) };
    _groupIndex.set(groups, idx);
  }
  return typeof filePath === 'string' ? idx.map.get(path.normalize(filePath)) || null : null;
}
function _evidenceGroups(groups, filePath) {
  if (!Array.isArray(groups)) return groups;
  const hit = _firstGroupFor(groups, filePath);
  return hit ? [{ ...hit[0], files: [hit[1]] }] : [];
}

function _buildEvidence(file, context) {
  const photographer           = file.photographer != null ? file.photographer : (context.photographer || '');
  const photographerUnresolved = !!file.photographerUnresolved;
  const hijriDate               = context.hijriDate || null;
  const eventDescription        = context.eventDescription || null;

  if (Array.isArray(context.diskComponents)) {
    const ev = { filePath: file.src, photographer, photographerUnresolved, hijriDate, eventDescription, groups: _evidenceGroups(context.groups, file.src), diskComponents: context.diskComponents };
    // Event Dump policy: decided by where the file IS (or lands) — <event>/Dump/… — for every workflow alike.
    if (context.scope === 'dump' || _isInEventDump(context.eventJsonPath, file.dest)) {
      ev.scope = 'dump';
      ev.eventCity = context.eventCity || null;
      if (Array.isArray(context.extraManagedKeywords)) ev.extraManagedKeywords = context.extraManagedKeywords;
      if (Array.isArray(context.extraManagedLocations)) ev.extraManagedLocations = context.extraManagedLocations;
    }
    return ev;
  }
  return {
    filePath: file.src, photographer, photographerUnresolved, hijriDate, eventDescription,
    qmzComponent: context.component ?? null, qmzExplicitTags: context.explicitTags,
  };
}

// ── Read-back comparator ──────────────────────────────────────────────────────
// Normalizes both sides before comparing — exiftool-vendored collapses single-item
// List tags to a plain string on read, so a written array and a read-back string
// must not be treated as a mismatch.

function _norm(v) {
  if (v === undefined || v === null) return [];
  return (Array.isArray(v) ? v : [v]).map(x => String(x).trim()).filter(Boolean);
}

function _arraysEqualUnordered(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort(), sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/**
 * Compares the actually-written tags against the resolved expectation.
 * @returns {{ complete: boolean, mismatches: string[] }}
 */
function _compareReadback(actual, expectation, isRaw) {
  if (expectation && expectation.policy === DUMP_POLICY) return _compareDumpReadback(actual, expectation, isRaw);
  const mismatches = [];
  const check = (field, expected, actualVal, ordered) => {
    const e = _norm(expected), a = _norm(actualVal);
    const match = ordered ? (e.length === a.length && e.every((v, i) => v === a[i])) : _arraysEqualUnordered(e, a);
    if (!match) mismatches.push(field);
  };

  // Skip entirely when unresolved: we deliberately did not write Creator/Artist/By-line
  // this run (see _buildTags), so comparing against whatever pre-existing value the file
  // happens to carry would produce a false "mismatch".
  if (!expectation.photographerUnresolved) {
    check('photographer', expectation.photographer, actual.Creator ?? actual['XMP-dc:Creator'], false);
  }
  check('copyright',    expectation.copyright,     actual.Rights  ?? actual['XMP-dc:Rights'],  false);
  check('keywords',     expectation.keywords,      actual.Subject ?? actual['XMP-dc:Subject'], false);
  check('description',  expectation.eventDescription || '', actual.Description ?? actual['XMP-dc:Description'], false);
  check('location',     expectation.component?.location || '', actual.Location ?? actual['XMP-iptcCore:Location'], false);
  check('city',         expectation.component?.city     || '', actual.City     ?? actual['XMP-photoshop:City'],   false);
  check('country',      expectation.component?.country  || '', actual.Country  ?? actual['XMP-photoshop:Country'], false);
  if (expectation.hijriDate) {
    check('hijriDate', expectation.hijriDate, actual.HijriDate ?? actual['XMP-ajs:HijriDate'], false);
  }
  if (!isRaw) {
    check('copyright(iptc)', expectation.copyright, actual.CopyrightNotice ?? actual['IPTC:CopyrightNotice'], false);
    check('keywords(iptc)',  expectation.keywords,  actual.Keywords ?? actual['IPTC:Keywords'], false);
  }

  return { complete: mismatches.length === 0, mismatches };
}

/** Managed values (case/whitespace-insensitive) present in a read-back list. */
function _managedPresent(actualVal, managed) {
  const m = new Set((managed || []).map(v => String(v).trim().toLowerCase()));
  return _norm(actualVal).filter(v => m.has(v.toLowerCase()));
}

/**
 * Event Dump read-back: the four fields (+ rights) exactly; no managed keyword, no managed Sublocation and no Hijri
 * date present. Unrelated keywords / locations already on the file are not mismatches.
 */
function _compareDumpReadback(actual, expectation, isRaw) {
  const mismatches = [];
  const same = (e, a) => _arraysEqualUnordered(_norm(e), _norm(a));
  if (!expectation.photographerUnresolved && !same(expectation.photographer, actual.Creator ?? actual['XMP-dc:Creator'])) mismatches.push('photographer');
  if (!same(expectation.copyright, actual.Rights ?? actual['XMP-dc:Rights'])) mismatches.push('copyright');
  if (!same(expectation.eventDescription || '', actual.Description ?? actual['XMP-dc:Description'])) mismatches.push('description');
  if (expectation.component?.city && !same(expectation.component.city, actual.City ?? actual['XMP-photoshop:City'])) mismatches.push('city');
  if (expectation.component?.country && !same(expectation.component.country, actual.Country ?? actual['XMP-photoshop:Country'])) mismatches.push('country');
  if (_managedPresent(actual.Subject ?? actual['XMP-dc:Subject'], expectation.managedKeywords).length) mismatches.push('keywords');
  if (_managedPresent(actual.Location ?? actual['XMP-iptcCore:Location'], expectation.managedLocations).length) mismatches.push('location');
  if (_norm(actual.HijriDate ?? actual['XMP-ajs:HijriDate']).length) mismatches.push('hijriDate');
  if (!isRaw) {
    if (!same(expectation.copyright, actual.CopyrightNotice ?? actual['IPTC:CopyrightNotice'])) mismatches.push('copyright(iptc)');
    if (_managedPresent(actual.Keywords ?? actual['IPTC:Keywords'], expectation.managedKeywords).length) mismatches.push('keywords(iptc)');
  }
  return { complete: mismatches.length === 0, mismatches };
}

// ── Durable manifest + journal wiring ─────────────────────────────────────────
// Frozen-snapshot principle (plan §6): every file's expectation is resolved once,
// up front, and recorded in the batch manifest before any write happens. _processFile
// below always writes the frozen expectation it's handed — it never re-resolves.
// Recovery (metadataQueueRecovery.js) may re-resolve as a safety comparison only.

function _classify(file) {
  const ext = path.extname(file.dest).toLowerCase();
  return { isRaw: RAW_EXTENSIONS.has(ext), isVideo: VIDEO_EXTENSIONS.has(ext) };
}

function _resolveForFile(file, context) {
  const { isRaw, isVideo } = _classify(file);
  if (isVideo) return { isRaw, isVideo, evidence: null, expectation: null };
  const evidence = _buildEvidence(file, context);
  const expectation = resolveExpectedMetadata(evidence);
  return { isRaw, isVideo, evidence, expectation };
}

async function _journal(batchId, dest, status, extra = {}) {
  try {
    await queueStore.appendJournalEntry(batchId, { dest, status, ...extra });
  } catch (err) {
    log(`[exifService] journal append failed for batch ${batchId} (${dest}): ${err.message}`);
  }
}

// A manifest that cannot be saved leaves the batch unrecoverable after a crash, so it is never only
// a log line: one transient failure is retried, a persistent one is raised through this handler
// (main.js shows the operator an actionable message) and reported on the batch's progress events.
// Metadata writing still proceeds — refusing to write would not make the archive any safer.
const MANIFEST_RETRY_DELAY_MS = 500;
let _recoveryFailureHandler = null;
function setRecoveryFailureHandler(fn) { _recoveryFailureHandler = typeof fn === 'function' ? fn : null; }

function _unprotectedMarkerFailed(batchId, batch, err) {
  batch.unprotectedMarkerError = (err && err.code) || 'error';
  log(`[exifService] unprotected-batch marker not saved (${batch.unprotectedMarkerError})`);
  return false;
}

/**
 * The batch finished. Cleanly: its unprotected marker is no longer needed (removed after it was
 * written). With failed files: those cannot be retried after a restart, so the marker is kept,
 * rewritten with the outcome, until the operator dismisses the notice at a later launch.
 */
function _settleUnprotectedMarker(batchId, batch) {
  const failed = batch.failed;
  batch.unprotectedCleared = Promise.resolve(batch.unprotectedMarker)
    .then(() => (failed > 0
      ? queueStore.markUnprotectedFailed(batchId, { total: batch.total, eventId: batch.unprotectedEventId, failed })
        .catch((err) => { _unprotectedMarkerFailed(batchId, batch, err); })
      : queueStore.clearUnprotected(batchId)
        .catch((err) => log(`[exifService] unprotected-batch marker not removed (${err.code || 'error'})`))));
}
/** Test hook: resolves once a finished batch's marker has been removed. */
function _unprotectedMarkerSettled(batchId) {
  const b = _batches.get(batchId);
  return Promise.resolve(b && (b.unprotectedCleared || b.unprotectedMarker));
}

// Batches of an EARLIER session that were writing without a recovery record when AutoIngest quit or
// crashed: their metadata may be incomplete and will not resume. Reported until the operator dismisses them.
const _interruptedUnprotected = new Map();
async function loadInterruptedUnprotected() {
  let found = 0;
  for (const m of await queueStore.listUnprotected()) {
    if (_batches.has(m.batchId) || _interruptedUnprotected.has(m.batchId)) continue;
    _interruptedUnprotected.set(m.batchId, { batchId: m.batchId, eventId: m.eventId || null, total: m.total || 0,
      outcome: m.outcome === 'failed' ? 'failed' : 'interrupted', failed: m.failed || 0 });
    found++;
  }
  if (found > 0) {
    log(`[exifService] ${found} metadata batch(es) were interrupted without a recovery record`);
    _raiseRecoveryFailure({ interrupted: true, count: _interruptedUnprotected.size });
  }
  return found;
}
async function dismissInterruptedUnprotected(batchId) {
  if (!_interruptedUnprotected.has(batchId)) return false;
  await queueStore.clearUnprotected(batchId);
  _interruptedUnprotected.delete(batchId);
  return true;
}

function _raiseRecoveryFailure(info) {
  if (!_recoveryFailureHandler) return;
  try { _recoveryFailureHandler(info); } catch (err) { log(`[exifService] recovery-failure handler threw: ${err.message}`); }
}

/**
 * Writes the batch manifest once, before any file is processed, retrying one transient failure.
 * Never throws; a manifest write failure never blocks metadata writing itself.
 * @returns {Promise<{ok:true}|{ok:false, code:string}>}
 */
async function _writeBatchManifest(batchId, resolved, context) {
  try {
    await _writeBatchManifestOnce(batchId, resolved, context);
    return { ok: true };
  } catch (first) {
    log(`[exifService] manifest write failed for batch ${batchId} (${first.code || 'error'}) — retrying once`);
    await new Promise(r => setTimeout(r, MANIFEST_RETRY_DELAY_MS));
    try {
      await _writeBatchManifestOnce(batchId, resolved, context);
      return { ok: true };
    } catch (err) {
      log(`[exifService] manifest write failed for batch ${batchId} (${err.code || 'error'}) — crash recovery unavailable for this batch`);
      return { ok: false, code: err.code || err.name || 'error' };
    }
  }
}

async function _writeBatchManifestOnce(batchId, resolved, context) {
  const settings = require('../services/settings');
  const mainArchiveRoot = settings.getMainArchiveRoot ? settings.getMainArchiveRoot() : null;
  const archiveRootIdentity = mainArchiveRoot
    ? await queueStore.readRootIdentity(path.join(mainArchiveRoot, '.autoingest', 'root', 'archive-root.json'))
    : null;

  const eventDir = context.eventJsonPath ? path.dirname(context.eventJsonPath) : null;
  const files = await Promise.all(resolved.map(async ({ file, isRaw, isVideo, evidence, expectation }) => {
    let size = null;
    try { size = (await fsp.stat(file.dest)).size; } catch { /* not yet on disk / unreadable — non-fatal */ }
    return {
      src: file.src, dest: file.dest,
      relDestPath: eventDir ? path.relative(eventDir, file.dest) : null,
      size, isRaw, isVideo, evidence, expectation,
    };
  }));

  await queueStore.writeManifestOnce(batchId, {
    schemaVersion: 1,
    batchId,
    metadataContractVersion: require('../services/metadataExpectationService').METADATA_CONTRACT_VERSION,
    resolverVersion: require('../services/metadataExpectationService').RESOLVER_VERSION,
    archiveRootIdentity,
    eventJsonPath: context.eventJsonPath || null,
    queuedAt: new Date().toISOString(),
    files,
  });
}

// ── Shared per-file processor ─────────────────────────────────────────────────

/**
 * Writes + read-back-verifies a single already-resolved expectation. Never resolves
 * on its own — callers (normal processing, retry, resume) all hand it a frozen
 * expectation so a resumed/retried write is guaranteed to target the same value
 * the original queue decision recorded.
 */
/**
 * Pure extraction: pulls Creator/Artist/By-line out of an already-read ExifTool tag
 * object. Three independent fields — never assumes they agree with each other.
 * @param {object} tags
 * @returns {{creator: string|null, artist: string|null, byLine: string|null}}
 */
function _extractAttributionFields(tags) {
  const pick = (v) => { const x = Array.isArray(v) ? v[0] : v; return (typeof x === 'string' && x) ? x : null; };
  return {
    creator: pick(tags.Creator ?? tags['XMP-dc:Creator']),
    artist:  pick(tags.Artist ?? tags['EXIF:Artist']),
    byLine:  pick(tags['By-line'] ?? tags.Byline ?? tags['IPTC:By-line']),
  };
}

/**
 * Reads EVERY existing attribution source for a file before any write is allowed to
 * proceed — XMP Creator, EXIF Artist, and IPTC By-line checked individually (never
 * assumed to agree), and for RAW files BOTH the XMP sidecar AND the RAW file's own
 * embedded tags (a RAW is never written to directly, but it can already carry
 * camera- or externally-embedded attribution the sidecar alone wouldn't show).
 *
 * This is the single gate `_writeAndVerify` consults before writing Creator/Artist/
 * By-line — Creator/Artist/By-line is captured ONCE, whenever this returns 'absent',
 * and preserved through EVERY subsequent automatic pass after that: QMZ auto-queue
 * (including reassignment to a different sequence/photographer folder), Reapply,
 * Repair (via resumeFrozenFile), retry, and resume all call _writeAndVerify, so this
 * one gate is what makes "only initial import or an explicitly-approved correction
 * may set/replace attribution" true everywhere at once.
 *
 * Three outcomes besides 'absent' are ALL treated as "do not write" by the caller,
 * for different reasons Audit (metadataAuditService.js) reports differently:
 *   - 'present':    a single, consistent value exists — preserve it.
 *   - 'conflict':   Creator/Artist/By-line disagree — never silently normalize them
 *                    to one value; flag the conflict instead (never guessed here).
 *   - 'readFailed': the file (or an existing sidecar) could not be read — this must
 *                    NEVER be treated as "empty, safe to write": it proves nothing
 *                    about whether attribution exists, so it must block the write
 *                    exactly like a real value would.
 * Deliberately does NOT distinguish a plausible value from a QMZ-corrupted one
 * (e.g. "27Z") at this layer — ANY non-empty/non-absent outcome is preserved, never
 * auto-corrected. Automatic "self-healing" is explicitly NOT allowed: Audit detects
 * and reports suspected corruption, but the actual correction can only happen
 * through applyExplicitAttributionCorrection below, called only after a human has
 * reviewed and approved a specific file via the preview-only repair-plan tool
 * (scripts/qmz-attribution-repair-plan.js) — never from this automatic path, and
 * never from Repair's own write (resumeFrozenFile goes through this same gate, so
 * even an operator-triggered Repair run cannot silently "fix" attribution).
 *
 * @param {string} destPath
 * @param {boolean} isRaw
 * @returns {Promise<{status:'absent'|'present'|'conflict'|'readFailed', value:string|null, values:string[], error:string|null}>}
 */
async function _readCurrentAttribution(destPath, isRaw) {
  const et = _getExifTool();
  const normalized = _normalizeArchivePath(destPath);
  const tagSets = [];

  if (isRaw) {
    // The sidecar may legitimately not exist yet (nothing written via AutoIngest
    // so far) — checked for existence first so that case reads as 'absent', never
    // as a read failure. An existing sidecar that fails to READ is a real failure.
    const { verifyPath: sidecarPath } = classifyForVerification(destPath);
    let sidecarExists = true;
    try { await fsp.access(sidecarPath); } catch { sidecarExists = false; }
    if (sidecarExists) {
      try { tagSets.push(await et.read(sidecarPath)); }
      catch (err) { return { status: 'readFailed', value: null, values: [], error: `sidecar: ${err.message}` }; }
    }
    // The RAW file itself is the already-archived file this write targets — it is
    // expected to exist and be readable; any failure here is a real read failure,
    // never treated as "no embedded attribution".
    try { tagSets.push(await et.read(normalized)); }
    catch (err) { return { status: 'readFailed', value: null, values: [], error: `raw: ${err.message}` }; }
  } else {
    try { tagSets.push(await et.read(normalized)); }
    catch (err) { return { status: 'readFailed', value: null, values: [], error: err.message }; }
  }

  const found = new Set();
  for (const tags of tagSets) {
    const { creator, artist, byLine } = _extractAttributionFields(tags);
    for (const v of [creator, artist, byLine]) if (v) found.add(v);
  }

  if (found.size === 0) return { status: 'absent', value: null, values: [], error: null };
  if (found.size > 1) return { status: 'conflict', value: null, values: [...found], error: null };
  return { status: 'present', value: [...found][0], values: [...found], error: null };
}

async function _writeAndVerify(file, status, expectation, isRaw) {
  let effectiveExpectation = expectation;
  if (!expectation.photographerUnresolved) {
    const current = await _readCurrentAttribution(file.dest, isRaw);
    if (current.status !== 'absent') {
      // 'present', 'conflict', AND 'readFailed' all refuse to write — see
      // _readCurrentAttribution's own header comment for why a read failure must
      // never be treated the same as a genuinely empty/absent value. Reuses the
      // existing "don't guess, don't clear" write path — it already omits Creator/
      // Artist/By-line from the tag map entirely so ExifTool leaves whatever is
      // already there untouched. Only this single write's effective expectation is
      // adjusted; the frozen `expectation` object (what gets persisted/retried/
      // resumed) is never mutated, so staleness comparisons elsewhere keep comparing
      // the same pure, folder-derived value they always have.
      effectiveExpectation = { ...expectation, photographerUnresolved: true };
    }
  }

  const tags    = _buildTags(effectiveExpectation, isRaw);
  let removalExpectation = effectiveExpectation;
  if (effectiveExpectation.policy === DUMP_POLICY) {
    status.removed = await _dumpManagedBefore(file.dest, isRaw, effectiveExpectation);
    // ExifTool's "-TAG-=VALUE" matches exactly: the values found on the file (their own spelling/case) are removed too.
    if (status.removed && !status.removed.unreadable) {
      removalExpectation = {
        ...effectiveExpectation,
        managedKeywords: [...new Set([...(effectiveExpectation.managedKeywords || []), ...(status.removed.keywords || [])])],
        managedLocations: [...new Set([...(effectiveExpectation.managedLocations || []), ...(status.removed.location ? [status.removed.location] : [])])],
      };
    }
  }
  const sidecar = await _writeMetadata(file.dest, tags, isRaw, _buildDumpRemovalArgs(removalExpectation, isRaw));
  status.sidecar = sidecar;

  // Always-on, bounded read-back — only the fields just written, not a full dump.
  // For RAW files this MUST read the sidecar path _writeMetadata returned, never
  // the RAW file's own embedded tags (exiftool-vendored reads embedded RAW tags
  // when pointed at the RAW path directly — proven in test/rawXmpReadback.test.js).
  const verifyPath = sidecar || _normalizeArchivePath(file.dest);
  const et  = _getExifTool();
  const rb  = await et.read(verifyPath);
  return _compareReadback(rb, effectiveExpectation, isRaw);
}

/**
 * The ONLY function in this module that may replace an existing, non-empty Creator/
 * Artist/By-line value. Writes unconditionally — it does not read or preserve the
 * current value, because calling it at all IS the explicit, human-approved
 * correction action. Never call this from routine/automatic processing (QMZ
 * auto-queue, Reapply, Repair, retry, resume all go through _writeAndVerify's
 * preserving check instead) — only from a caller that represents an operator
 * explicitly approving a specific correction.
 *
 * CURRENT STATUS: this is an internal primitive only — nothing in the app calls it
 * yet, and there is no UI/CLI "approve and apply" workflow wired up to it. It exists
 * so the write-side half of "apply it only after explicit approval" is implemented
 * and tested now; a caller (e.g. an "apply this repair-plan item" action reviewing
 * scripts/qmz-attribution-repair-plan.js's preview output) is a separate, not-yet-
 * built follow-up. Do not describe this as a completed approval workflow.
 *
 * Touches ONLY attribution fields — never keywords/location/copyright/etc. — so an
 * attribution correction can never incidentally rewrite other metadata.
 *
 * @param {string} destPath
 * @param {boolean} isRaw
 * @param {string} verifiedPhotographer The human-approved, correct photographer name.
 * @returns {Promise<{ok: boolean, actual: string|null}>}
 */
async function applyExplicitAttributionCorrection(destPath, isRaw, verifiedPhotographer) {
  const tags = { 'XMP-dc:Creator': [verifiedPhotographer] };
  if (!isRaw) {
    tags['EXIF:Artist']  = verifiedPhotographer;
    tags['IPTC:By-line'] = verifiedPhotographer;
  }
  const sidecar = await _writeMetadata(destPath, tags, isRaw);
  const verifyPath = sidecar || _normalizeArchivePath(destPath);
  const rb = await _getExifTool().read(verifyPath);
  const raw = rb.Creator ?? rb['XMP-dc:Creator'];
  const actual = Array.isArray(raw) ? raw[0] : raw;
  return { ok: actual === verifiedPhotographer, actual: actual ?? null };
}

/**
 * Processes a single file entry: skip videos, write the frozen expectation
 * (resolved up front — see _resolveForFile/_writeBatchManifest), and verify.
 * Updates the FileStatus object in place, bumps batch counters, and journals
 * every status transition for durability.
 *
 * @param {string} batchId
 * @param {{ src:string, dest:string, photographer?:string|null }} file
 * @param {FileStatus} status
 * @param {BatchStatus} batch
 * @param {{isRaw:boolean, isVideo:boolean, expectation:object|null}} resolved Frozen
 *   per-file resolution from _resolveForFile, computed once at applyBatch time.
 */
async function _processFile(batchId, file, status, batch, resolved) {
  const { isRaw, isVideo, expectation } = resolved;

  if (isVideo) {
    status.status = 'skipped';
    status.classification = 'excluded';
    batch.skipped++;
    batch.excluded = (batch.excluded || 0) + 1;
    log(`[exifService] Skipped (video metadata disabled): ${path.basename(file.dest)}`);
    await _journal(batchId, file.dest, 'excluded', { classification: 'excluded' });
    return;
  }

  if (expectation.status === 'ambiguous') {
    status.status = 'skipped';
    status.classification = 'ambiguous';
    status.error = expectation.ambiguityReason;
    batch.skipped++;
    batch.ambiguous = (batch.ambiguous || 0) + 1;
    log(`[exifService] Ambiguous — not written: ${path.basename(file.dest)} (${expectation.ambiguityReason})`);
    await _journal(batchId, file.dest, 'ambiguous', { classification: 'ambiguous', error: expectation.ambiguityReason });
    return;
  }

  status.status = 'writing';
  await _journal(batchId, file.dest, 'writing');

  try {
    // Validate before writing: a resolved expectation with no photographer at all
    // is still written (photographer may legitimately be unknown for some sources),
    // but is flagged for the read-back classification below rather than blocked —
    // the write must still happen so Copyright/Description/Keywords land.
    const cmp = await _writeAndVerify(file, status, expectation, isRaw);

    if (cmp.complete) {
      status.status = 'done';
      status.classification = 'complete';
      batch.done++;
      await _journal(batchId, file.dest, 'complete', { classification: 'complete', ...(status.removed ? { removed: status.removed } : {}) });
    } else {
      status.status = 'done';
      status.classification = 'partial';
      status.error  = `Read-back mismatch: ${cmp.mismatches.join(', ')}`;
      batch.done++;
      batch.partial = (batch.partial || 0) + 1;
      log(`[exifService] Partial (read-back mismatch): ${path.basename(file.dest)} — ${cmp.mismatches.join(', ')}`);
      await _journal(batchId, file.dest, 'partial', { classification: 'partial', error: status.error, ...(status.removed ? { removed: status.removed } : {}) });
    }
  } catch (err) {
    if (err.message && err.message.includes('BatchCluster has ended')) {
      _resetExifTool();
    }
    status.status = 'error';
    status.classification = 'failed';
    status.error  = err.message;
    batch.failed++;
    log(`[exifService] Write failed: ${file.dest} | ${err.message}`);
    await _journal(batchId, file.dest, 'failed', { classification: 'failed', error: err.message });
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Applies metadata to all files in a batch. Fire-and-forget; returns immediately.
 * Progress is emitted via emitFn after each file and at batch start/complete.
 *
 * @param {string} batchId
 * @param {Array<{src:string, dest:string}>} copiedFiles
 * @param {{
 *   photographer:   string,
 *   eventName:      string,
 *   collName:       string,
 *   hijriDate:      string|null,
 *   groups:         object[],
 *   diskComponents: object[],
 * }} context
 * @param {((progress:object) => void)|null} emitFn
 */
function applyBatch(batchId, copiedFiles, context, emitFn) {
  if (!Array.isArray(copiedFiles) || copiedFiles.length === 0) return;

  const fileStatuses = copiedFiles.map(f => ({
    // photographer is optional per-file — set by reapply to support multi-photographer events.
    // When null, _processFile falls back to context.photographer.
    status: 'pending', classification: null, src: f.src, dest: f.dest, photographer: f.photographer ?? null, sidecar: null, error: null,
  }));

  // Frozen-snapshot resolution (plan §6): every file's expectation is resolved once,
  // right here, before any write or manifest persistence — _processFile/_writeAndVerify
  // always consume this frozen value, never re-resolve.
  const resolved = copiedFiles.map(f => _resolveForFile(f, context));

  // Store context alongside batch so retries re-use the event.json-derived context,
  // never a stale renderer-side snapshot.
  const batch = {
    total: copiedFiles.length, done: 0, skipped: 0, failed: 0,
    partial: 0, ambiguous: 0, excluded: 0,
    files: fileStatuses, _context: context, _resolved: resolved,
  };
  _batches.set(batchId, batch);

  if (emitFn) emitFn({ batchId, event: 'batch_start', total: batch.total });

  // Preflight: verify ExifTool responds before occupying queue slots with file jobs.
  // A broken binary causes each et.write() to hang for taskTimeoutMillis (30 s) per file,
  // making metadata appear stuck at 0% for the full batch duration.
  //
  // If the cluster has already ended (e.g. from a previous batch error), reset it and
  // retry once with a fresh instance before failing the entire batch.
  //
  // The manifest write is awaited as the FIRST step of this same queued job — never
  // fired unawaited alongside it — because _enqueue runs up to MAX_CONCURRENCY jobs
  // concurrently, not strictly FIFO. Only after the manifest is durably on disk do we
  // even check ExifTool, and file jobs are only ever scheduled from this function's own
  // continuation below — so no file's journal entry can exist before its batch's
  // manifest does, closing the race where a crash mid-batch could leave completed work
  // invisible to both resume and the durable-counts system (no manifest → not found by
  // listActiveBatchIds → never revisited).
  //
  // The manifest write itself STARTS NOW, not when this job reaches the front of the queue: the queue
  // is shared, so behind an earlier batch's file jobs a second batch's manifest would otherwise wait
  // for all of them — and a crash in that window (a second import committed while the first one's
  // metadata is still being written) left the second batch with no durable record, never resumed.
  // The ordering guarantee above is unchanged: this job still awaits the manifest before anything else.
  const manifestWritten = _writeBatchManifest(batchId, resolved.map((r, i) => ({ file: copiedFiles[i], ...r })), context);
  _enqueue(async () => {
    const manifest = await manifestWritten;
    if (!manifest.ok) {
      batch.recoveryUnprotected = true;
      batch.unprotectedEventId = context.eventJsonPath ? path.basename(path.dirname(context.eventJsonPath)) : null;
      // Durable (flushed): if AutoIngest quits before this batch finishes, the next launch still reports it.
      // If even this marker cannot be saved, the companion says so for this batch — never only a log line.
      batch.unprotectedMarker = queueStore.markUnprotected(batchId, { total: batch.total, eventId: batch.unprotectedEventId })
        .then(() => true, (err) => _unprotectedMarkerFailed(batchId, batch, err));
      _raiseRecoveryFailure({ batchId, code: manifest.code, total: batch.total });
      if (emitFn) emitFn({ batchId, event: 'recovery_unprotected', code: manifest.code, total: batch.total });
    }

    let preflightErr = null;
    try {
      await _getExifTool().version();
    } catch (err) {
      if (err.message && err.message.includes('BatchCluster has ended')) {
        log(`[exifService] BatchCluster ended — resetting ExifTool and retrying preflight for batch ${batchId}`);
        _resetExifTool();
        try {
          await _getExifTool().version();
        } catch (retryErr) {
          preflightErr = retryErr;
        }
      } else {
        preflightErr = err;
      }
    }

    if (preflightErr) {
      log(`[exifService] ExifTool preflight failed for batch ${batchId}: ${preflightErr.message}`);
      for (const status of batch.files) {
        status.status = 'error';
        status.classification = 'failed';
        status.error  = `ExifTool unavailable: ${preflightErr.message}`;
        await _journal(batchId, status.dest, 'failed', { classification: 'failed', error: status.error });
      }
      batch.failed = batch.total;
      if (emitFn) {
        emitFn({
          batchId, event: 'batch_complete',
          done: 0, skipped: 0, failed: batch.total, total: batch.total,
          partial: 0, ambiguous: 0, excluded: 0,
        });
        emitFn({
          batchId, event: 'batch_error',
          failed: batch.total,
          errors: batch.files.map(f => ({ file: path.basename(f.dest), error: f.error })),
        });
      }
      return;
    }

    // ExifTool is responsive — enqueue individual file jobs.
    copiedFiles.forEach((file, idx) => {
      _enqueue(async () => {
        const status = batch.files[idx];
        await _processFile(batchId, file, status, batch, resolved[idx]);

        if (emitFn) {
          emitFn({
            batchId, event: 'file_done',
            index: idx, dest: file.dest, status: status.status,
            done: batch.done, skipped: batch.skipped, failed: batch.failed, total: batch.total,
          });
        }

        if (batch.done + batch.skipped + batch.failed === batch.total) {
          if (emitFn) {
            emitFn({
              batchId, event: 'batch_complete',
              done: batch.done, skipped: batch.skipped, failed: batch.failed, total: batch.total,
              partial: batch.partial, ambiguous: batch.ambiguous, excluded: batch.excluded,
              ...(batch.recoveryUnprotected ? { recoveryUnprotected: true } : {}),
            });
          }
          log(`[exifService] Batch ${batchId} complete — ${batch.done} ok, ${batch.skipped} skipped, ${batch.failed} failed`);
          if (batch.recoveryUnprotected) _settleUnprotectedMarker(batchId, batch);

          if (batch.failed > 0) {
            const failedFiles = batch.files.filter(f => f.status === 'error');
            const preview     = failedFiles.slice(0, 10);
            const overflow    = failedFiles.length - preview.length;
            console.error(`[exifService] ${batch.failed} metadata write(s) failed in batch ${batchId}:`);
            for (const f of preview) {
              console.error(`  ✗ ${path.basename(f.dest)}: ${f.error}`);
            }
            if (overflow > 0) {
              console.error(`  ...and ${overflow} more`);
            }
            if (emitFn) {
              emitFn({
                batchId, event: 'batch_error',
                failed: batch.failed,
                errors: failedFiles.map(f => ({ file: path.basename(f.dest), error: f.error })),
              });
            }
          }
        }
      });
    });
  });
}

/**
 * Retries all files in a batch currently in 'error' state.
 * Uses the event.json-derived context stored during applyBatch — never the
 * caller-provided context — to preserve source-of-truth guarantees.
 *
 * @param {string} batchId
 * @param {((progress:object) => void)|null} emitFn
 */
function retryFailed(batchId, emitFn) {
  const batch = _batches.get(batchId);
  if (!batch) {
    log(`[exifService] retryFailed: unknown batchId ${batchId}`);
    return;
  }

  const toRetry = batch.files
    .map((f, idx) => ({ idx, f }))
    .filter(({ f }) => f.status === 'error');

  if (toRetry.length === 0) return;

  for (const { f } of toRetry) {
    batch.failed--;
    f.status = 'pending';
    f.classification = null;
    f.error  = null;
  }

  let remaining = toRetry.length;

  for (const { idx } of toRetry) {
    const file   = batch.files[idx];
    const status = file;

    _enqueue(async () => {
      const fileArg = { src: file.src, dest: file.dest, photographer: file.photographer ?? null };
      await _processFile(batchId, fileArg, status, batch, batch._resolved[idx]);
      remaining--;

      if (emitFn) {
        emitFn({
          batchId, event: 'file_done',
          index: idx, dest: file.dest, status: status.status,
          done: batch.done, skipped: batch.skipped, failed: batch.failed, total: batch.total,
        });
      }

      // Retry has its own completion signal — without this, the renderer's
      // retry-pending flag never clears (it only ever watched batch_complete/
      // batch_error, which applyBatch's original run already fired once).
      if (remaining === 0) {
        const retriedIdx = toRetry.map(t => t.idx);
        const stillFailed = retriedIdx.filter(i => batch.files[i].status === 'error');
        if (emitFn) {
          emitFn({
            batchId, event: 'batch_complete',
            done: batch.done, skipped: batch.skipped, failed: batch.failed, total: batch.total,
            partial: batch.partial, ambiguous: batch.ambiguous, excluded: batch.excluded,
            ...(batch.recoveryUnprotected ? { recoveryUnprotected: true } : {}),
          });
          if (stillFailed.length > 0) {
            emitFn({
              batchId, event: 'batch_error',
              failed: stillFailed.length,
              errors: stillFailed.map(i => ({ file: path.basename(batch.files[i].dest), error: batch.files[i].error })),
            });
          }
        }
      }
    });
  }
}

/**
 * Returns the current status of a batch, or null if not found.
 * @param {string} batchId
 * @returns {BatchStatus|null}
 */
function getBatchStatus(batchId) {
  return _batches.get(batchId) || null;
}

/** EQI-4: true while any metadata batch still has files to write (Source Cleanup waits for none). */
function hasActiveBatch() {
  for (const b of _batches.values()) if (b && (b.done + b.skipped + b.failed) < b.total) return true;
  return false;
}

/**
 * Companion workflow stabilization: true while metadata for this DESTINATION file is queued or being written.
 * RC.14 hotfix: only Delete Permanently uses it (it keeps that source until the copy's metadata is done);
 * verification and Move to Trash never wait on it.
 * @param {string} dest
 */
function isDestinationPending(dest) {
  if (typeof dest !== 'string' || !dest) return false;
  const want = path.resolve(_normalizeArchivePath(dest));
  for (const b of _batches.values()) {
    if (!b || (b.done + b.skipped + b.failed) >= b.total) continue;
    for (const f of b.files) {
      if ((f.status === 'pending' || f.status === 'writing') && path.resolve(_normalizeArchivePath(f.dest)) === want) return true;
    }
  }
  return false;
}

/**
 * Aggregate state of the ONE metadata queue (every batch this session: main window, menu bar, Sort Dump),
 * for the companion's compact status bar. Counts only — never paths or names.
 * unprotectedBatches: batches whose crash-recovery record could not be saved (kept after they finish);
 * unprotectedActive: how many of those are still being written;
 * interruptedUnprotected: such batches of an earlier session that never finished (until dismissed).
 * @returns {{ active: number, queued: number, done: number, total: number, failedBatches: string[],
 *   unprotectedBatches: string[], unprotectedActive: number, batches: number }}
 */
function queueSummary() {
  let active = 0, queued = 0, done = 0, total = 0, unprotectedActive = 0;
  const failedBatches = [];
  const unprotectedBatches = [];
  const markerNotSaved = [];
  for (const [id, b] of _batches) {
    if (!b) continue;
    const handled = b.done + b.skipped + b.failed;
    if (handled < b.total) {
      const started = handled > 0 || (Array.isArray(b.files) && b.files.some(f => f.status === 'writing'));
      if (started) active++; else queued++;
      done += handled;
      total += b.total;
      if (b.recoveryUnprotected) unprotectedActive++;
    }
    if (b.failed > 0) failedBatches.push(id);
    if (b.recoveryUnprotected) unprotectedBatches.push(id);
    if (b.unprotectedMarkerError) markerNotSaved.push({ batchId: id, eventId: b.unprotectedEventId || null, finished: handled >= b.total });
  }
  return { active, queued, done, total, failedBatches, unprotectedBatches, unprotectedActive, markerNotSaved,
    interruptedUnprotected: [..._interruptedUnprotected.values()].map(v => ({ ...v })), batches: _batches.size };
}

/**
 * Gracefully shuts down the ExifTool process pool. Call during app quit.
 * @returns {Promise<void>}
 */
async function shutdown() {
  const et = _ExifTool;
  if (!et) return;
  await et.end();
  // a read that met the ending pool may have started a fresh one meanwhile — that one is NOT dropped here
  if (_ExifTool === et) _ExifTool = null;
}

/**
 * Reads all ExifTool tags from a file or XMP sidecar.
 * Reuses the existing ExifTool process pool — no extra processes spawned.
 * @param {string} filePath
 * @returns {Promise<object>}
 */
function readFileTags(filePath) {
  return _getExifTool().read(_normalizeArchivePath(filePath));
}

/**
 * Reads only the named tags, keyed by family-1 group ("ExifIFD:SerialNumber",
 * "Sony:InternalSerialNumber", …) with duplicates from every group kept (-a), as the
 * original text ExifTool printed. Read-only; same shared process pool and the same
 * `-fast` read as readFileTags (which still finds QuickTime dates after the media data).
 * Used by the companion card assessment (AI-FEAT-061 Q2/Q3), where the group says
 * which metadata block supplied each value.
 * @param {string} filePath
 * @param {string[]} tagNames  bare tag names, e.g. ['Make', 'SerialNumber']
 * @returns {Promise<Record<string, unknown>>}
 */
function readGroupedTags(filePath, tagNames) {
  const args = ['-fast', '-G1', '-a', ...tagNames.map(t => `-${t}`)];
  const p = _normalizeArchivePath(filePath);
  const et = _getExifTool();
  return et.readRaw(p, args).catch((err) => {
    // The pool is ended when the main window closes (window-all-closed → shutdown) while menu-bar work (card
    // assessment, Source Cleanup verification) still reads. That one error means "pool gone", not "file
    // unreadable": retry ONCE on a fresh pool. Any other error is the caller's.
    if (!(err && err.message && err.message.includes('BatchCluster has ended'))) throw err;
    if (_ExifTool === et) _resetExifTool();
    return _getExifTool().readRaw(p, args);
  });
}

/** Most files one batched read asks ExifTool for (one task; bounded so one task never runs for long). */
const READ_BATCH_MAX = 200;
let _BatchReadTask = null;
function _batchReadTask() {
  if (_BatchReadTask) return _BatchReadTask;
  const { ExifToolTask } = require('exiftool-vendored');
  // ONE ExifTool task for many files: `-json` prints one object per file it could read. A file it could not
  // read (missing, unreadable) is simply absent from the array — the caller reads that one on its own.
  _BatchReadTask = class BatchReadTask extends ExifToolTask {
    parse(data, err) {
      let list;
      try { list = JSON.parse(data); } catch (jsonError) { throw err || jsonError; }
      if (!Array.isArray(list)) throw err || new Error('batch read: unexpected output');
      return list;
    }
  };
  return _BatchReadTask;
}

/**
 * readGroupedTags for many files in ONE ExifTool task (same `-fast -G1 -a` read, same tags, same shared pool).
 * Per-file reads cost ~40 ms of task overhead each; a card of 5,000 RAW files spent minutes on overhead alone.
 * Read-only. Never throws for a single bad file: such a file maps to null and the caller reads it on its own.
 * @param {string[]} filePaths  at most READ_BATCH_MAX
 * @param {string[]} tagNames
 * @returns {Promise<Map<string, Record<string, unknown>|null>>}  input path → grouped tags (or null)
 */
async function readGroupedTagsBatch(filePaths, tagNames) {
  const list = (Array.isArray(filePaths) ? filePaths : []).filter(p => typeof p === 'string' && p);
  if (list.length > READ_BATCH_MAX) throw new Error(`readGroupedTagsBatch: at most ${READ_BATCH_MAX} files per task`);
  const out = new Map(list.map(p => [p, null]));
  if (!list.length) return out;
  const { Utf8FilenameCharsetArgs } = require('exiftool-vendored/dist/FilenameCharsetArgs');
  const norm = (p) => path.resolve(_normalizeArchivePath(p));
  const key = (p) => String(p).replace(/\\/g, '/');
  const byKey = new Map(list.map(p => [key(norm(p)), p]));
  const args = [...Utf8FilenameCharsetArgs, '-fast', '-G1', '-a', ...tagNames.map(t => `-${t}`), '-json', ...list.map(norm)];
  const run = (et) => et.enqueueTask(() => new (_batchReadTask())(args, undefined));
  const et = _getExifTool();
  const rows = await run(et).catch((err) => {
    if (!(err && err.message && err.message.includes('BatchCluster has ended'))) throw err;
    if (_ExifTool === et) _resetExifTool();
    return run(_getExifTool());
  });
  for (const row of rows) {
    const orig = row && typeof row.SourceFile === 'string' ? byKey.get(key(row.SourceFile)) : null;
    if (orig && out.get(orig) === null) out.set(orig, row);
  }
  return out;
}

/**
 * Resume-only entry point: writes a single previously-frozen expectation (from a
 * manifest recovered by metadataQueueRecovery.js) without re-resolving it. The
 * caller is responsible for the safety comparison against a fresh resolve (plan
 * §6) — by the time this is called, that decision has already been made.
 * @param {string} batchId The original batch's id (journal entries append to it).
 * @param {{dest:string, isRaw:boolean, expectation:object}} fileEntry
 * @returns {Promise<{classification:'complete'|'partial'|'failed', error?:string}>}
 */
async function resumeFrozenFile(batchId, fileEntry) {
  const { dest, isRaw, expectation } = fileEntry;
  await _journal(batchId, dest, 'writing');
  try {
    const st = { sidecar: null };
    const cmp = await _writeAndVerify({ dest }, st, expectation, isRaw);
    const removed = st.removed ? { removed: st.removed } : {};
    if (cmp.complete) {
      await _journal(batchId, dest, 'complete', { classification: 'complete', ...removed });
      return { classification: 'complete' };
    }
    const error = `Read-back mismatch: ${cmp.mismatches.join(', ')}`;
    await _journal(batchId, dest, 'partial', { classification: 'partial', error, ...removed });
    return { classification: 'partial', error };
  } catch (err) {
    if (err.message && err.message.includes('BatchCluster has ended')) _resetExifTool();
    await _journal(batchId, dest, 'failed', { classification: 'failed', error: err.message });
    return { classification: 'failed', error: err.message };
  }
}

/**
 * Read-only classification + sidecar-path resolution, shared with verification
 * workflows (Transfer Import / same-size-skip) so they never re-derive the RAW/video
 * split or the sidecar-path convention independently of the apply engine.
 * @param {string} destPath
 * @returns {{isRaw:boolean, isVideo:boolean, verifyPath:string}} verifyPath is the
 *   sidecar path for RAW files (whether or not it exists yet) or destPath itself.
 */
function classifyForVerification(destPath) {
  destPath = _normalizeArchivePath(destPath);
  const { isRaw, isVideo } = _classify({ dest: destPath });
  if (!isRaw) return { isRaw, isVideo, verifyPath: destPath };
  const ext = path.extname(destPath);
  return { isRaw, isVideo, verifyPath: destPath.slice(0, destPath.length - ext.length) + '.xmp' };
}

module.exports = {
  setRecoveryFailureHandler, loadInterruptedUnprotected, dismissInterruptedUnprotected, _unprotectedMarkerSettled,
  applyBatch, retryFailed, getBatchStatus, hasActiveBatch, isDestinationPending, queueSummary, shutdown, readFileTags, readGroupedTags, readGroupedTagsBatch, READ_BATCH_MAX, resumeFrozenFile,
  classifyForVerification, compareReadback: _compareReadback, buildEvidence: _buildEvidence,
  RAW_EXTENSIONS, VIDEO_EXTENSIONS,
  // The sanctioned, explicit-approval-only Creator/Artist/By-line correction channel
  // — see its own header comment. Real public API: a caller representing a human's
  // reviewed, approved correction (e.g. a future "apply this repair-plan item" action)
  // calls this directly; it is never wired into any automatic/routine code path.
  applyExplicitAttributionCorrection,
  // Test-only: manifest scale/recovery tests write real manifests without running ExifTool.
  _writeBatchManifest, _resolveForFile,
  // Test-only: exposes the tag builder so test/fieldSpecsConsistency.test.js can
  // behaviorally verify it stays in sync with the resolver's field set (closure item
  // #10's interim guardrail) without hand-copying a duplicate field list into the
  // test itself. Not part of the module's real public API — no other caller should
  // use this directly; go through applyBatch/resumeFrozenFile instead.
  _buildTags,
  // Test-only: exposes the actual write-and-verify step (including the unconditional
  // preserve-existing-attribution read-before-write decision) so a test can exercise
  // it directly against a real temp file + real ExifTool, without needing Electron
  // (this function itself never calls the app-dependent logger) and without needing a
  // full applyBatch()/journal/manifest harness. Not part of the module's real public
  // API — no other caller should use this directly.
  _writeAndVerify,
  // Shared with metadataAuditService.js so Audit's "is there an existing attribution
  // / does it conflict" reporting reads Creator/Artist/By-line (and, for RAW, the
  // embedded-vs-sidecar sources) the exact same way the write-time gate does — never
  // a second, independently-written copy of this logic. Also test-only beyond that.
  extractAttributionFields: _extractAttributionFields,
  readCurrentAttribution: _readCurrentAttribution,
};

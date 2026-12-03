'use strict';

/**
 * qmzProgramPdfParser.js — PDF-Assisted QMZ Workspace Folder Generation, Stage 2.
 *
 * Reads a QMZ "program" PDF (a numbered list of Q/M/Z/MZ/O/AQ appointments, usually produced
 * from a spreadsheet, one or more cities per document) and returns structured, validated
 * sequence data. Completely independent of the UI and of any filesystem operation — this
 * module NEVER creates, renames, moves, or deletes a QMZ folder, and never touches
 * qmz-sequences.json. It reuses main/qmzService.js's own formatCode/parseCode/letterToType
 * for normalization so the folder-name format can never drift between the two modules (no
 * parallel sequence model — same rule Stage 1 followed for the service layer itself).
 *
 * ── Why pdfjs-dist, and why loaded this way ─────────────────────────────────────────────
 * Electron 30.5.1 (this project's pinned version) embeds Node 20.16.0 — verified directly
 * via process.versions.node inside the real Electron binary, not assumed from package
 * metadata. pdfjs-dist's published versions from 5.5.0 onward require Node >=20.19.0/22.13,
 * which this Electron does not meet; 5.4.624 is the newest version whose own package.json
 * states `engines.node: ">=20.16.0 || >=22.3.0"`, satisfied exactly. Every pdfjs-dist build
 * from at least v4 onward — including its Node-targeted "legacy" build — ships ONLY as an
 * ES Module (`legacy/build/pdf.mjs`, no CommonJS entry point at all, confirmed by inspecting
 * the published package's real file listing). This project's own module system is CommonJS
 * (`package.json` has no "type": "module"; every main/*.js file uses require()/module.exports)
 * — rather than convert the project, this module loads pdfjs-dist via Node's standard,
 * fully-supported `import()` expression (dynamic import from CommonJS code), which Node 20
 * supports with no flag. The loaded module is cached after first use. `disableWorker: true`
 * is passed to getDocument() — verified empirically against both real reference PDFs — so no
 * separate worker thread/script needs to be spawned or packaged; parsing runs synchronously
 * within the calling async function, in-process.
 *
 * ── Table reconstruction approach (verified against both real reference PDFs) ───────────
 * PDF text extraction returns positioned fragments, not semantic rows/cells. pdf.js's own
 * getTextContent() already merges same-baseline, closely-spaced runs into one item per cell
 * in practice (a multi-word name like "Taher bs Aamir bs" arrives as ONE text item, not one
 * per word) and emits separate whitespace-only items for the larger gaps BETWEEN cells. This
 * module:
 *   1. Groups items into rows by Y-coordinate with a small tolerance (sub-baseline fragments
 *      of one logical row differ by <0.5 units; distinct rows differ by ~10+ units in both
 *      reference PDFs — verified directly, not assumed).
 *   2. Locates the header row: the row containing a cell whose trimmed text is exactly
 *      "Sharaf" (case-insensitive) — the confirmed product decision (Phase 5). If no page
 *      contains such a cell, parsing fails safely with a document-level warning and zero
 *      sections — this module never guesses a fallback column.
 *   3. Derives column boundaries from the HEADER ROW's own item X-positions (never
 *      hardcoded pixel coordinates) — each column's region is [its own header X, the next
 *      header cell's X). The sequence-number column is whichever column sits immediately to
 *      the LEFT of "Sharaf" — true in both reference PDFs despite their headers using
 *      different literal labels ("No" vs "Sr"), so this module does not hardcode either name.
 *   4. Buckets every later row's items into these same column regions by X-position, then
 *      classifies each reconstructed row (see _classifyRow).
 *
 * ── City/section detection (verified against the real Dhrangadhra/Lakhtar PDF) ──────────
 * Itinerary/activity banner rows (e.g. "Waaz (Dhrangadhra Masjid)", "Isteraahat") appear
 * liberally WITHIN a single city's block in the real reference PDF and must not be mistaken
 * for a city change — confirmed directly: three such banners appear inside Dhrangadhra's own
 * block before the genuine transition to Lakhtar. The reliable, per-ROW signal present on
 * every real data row is the city-prefix of the trailing Code/Safar-Code column (DGD-/LKR-/
 * SGR- in the two reference documents) and the city token embedded in the Address column —
 * both verified directly from the real extracted text. This module partitions by a change in
 * that row-level evidence (code prefix primarily, Address city-token as a second, independent
 * signal), using a bare/short banner row's text only as a LABEL for an already-detected
 * section, and sequence-number resets only as supporting (not deciding) confirmation — never
 * splits or merges a section on banner text or a number-reset alone. See _detectSections.
 */

const fs   = require('fs/promises');
const path = require('path');

// pdfjs-dist can optionally load its bundled standard-14 font metrics (for a PDF referencing
// e.g. Helvetica without embedding it) via a `standardFontDataUrl` option — tried and reverted:
// pdfjs-dist loads that URL through fetch() internally, which does not support `file://` in
// this Node/Electron context (confirmed directly: the lookup fails with "Unable to load font
// data"). Harmless either way — text extraction remains byte-for-byte correct even when this
// metrics lookup fails, only glyph-width-dependent rendering would be affected, and this
// module never renders — but it is not wired in, since a non-functional option is worse than
// none. Neither real reference PDF triggered this path at all (both embed their own fonts).
const { log } = require('../services/logger');
const { formatCode, parseCode, letterToType } = require('./qmzService');

// Supported QMZ types for this feature — confirmed product decision (Phase 5), extended by
// "QMZ Sequence Enhancements" to add O (Olda) and AQ (Aqeeqa) alongside the original Q/M/Z/MZ.
// Each value is the literal abbreviation the Sharaf column cell already contains — this is
// an exact-string match against an explicit field the program's own authors fill in, never a
// free-text keyword/NLP match against a full word like "Olda" or "Aqeeqa", exactly the same
// mechanism already used for Q/M/Z/MZ (no guessing is introduced by this extension).
const SHARAF_TYPES = new Set(['Q', 'M', 'Z', 'MZ', 'O', 'AQ']);
// "N" means Nikah — confirmed product decision ("QMZ Multi-Row PDF Parsing and Nikah
// Recognition Fix") — NOT "Not Applicable" as earlier assumed. Nikah is an ADDITIONAL
// activity within the same numbered sequence as whichever primary Sharaf (Q/M/Z/MZ/O/AQ) the
// sequence already has; it never becomes its own folder and never changes the primary code.
// See _groupClassifiedRows for how an "N" row is associated with its sequence's primary row.
const SHARAF_NIKAH = 'N';
// "A"/"A1"/"A2" (optionally hyphenated — "A-1"/"A-2" — the exact form confirmed directly
// against the real Gandhinagar reference PDF's own Sharaf column) is a deliberately
// ambiguous program shorthand some PDFs use instead of printing "AQ" outright. It is never
// silently treated as Aqeeqa: _normalizeEntry still computes the AQ folder code (so the
// operator can see exactly what confirming would create) but tags the entry
// `needsConfirmation` so the renderer's review UI can require an explicit operator decision
// before the row is selectable/created (see renderer.js's qpr* review code). Scoped to
// exactly A/A1/A2 per the confirmed product decision — never widened to other letters or
// higher digits without a new, separately confirmed decision.
const AQ_CONFIRM_MARKER_RE = /^A(-?[12])?$/;

// Row-clustering tolerance: sub-baseline fragments of one logical PDF row differ by well
// under 1 unit in both reference documents; distinct rows differ by ~10+ units. A generous
// middle value keeps this robust to PDFs with a different row pitch without ever merging two
// real rows together.
const ROW_Y_TOLERANCE = 2.5;

// Header-cell labels this module looks for, matched case-insensitively against a cell's
// trimmed text. "Sharaf" is the confirmed anchor (Phase 5). The sequence-number column is
// NOT located by name (the two reference PDFs call it "No" and "Sr" respectively, and it is
// NOT adjacent to "Sharaf" — the real column order in both is No/Sr, Name, Sharaf, ...) — it
// is instead the table's own leftmost (first) column, true in both reference PDFs and a far
// more defensible structural signal than guessing at header vocabulary. "Address"/"...code"
// are optional, secondary signals for city detection only — their absence never blocks
// sequence extraction.
const SHARAF_HEADER = 'sharaf';
const ADDRESS_HEADER = 'address';
const CODE_HEADER_RE = /code/i; // matches "Code" and "Safar Code" without hardcoding either

const SEQUENCE_RAW_RE = /^(\d{1,2})([a-zA-Z]?)$/;
const CODE_PREFIX_RE  = /^([A-Za-z]{2,6})-\d+/;

let _pdfjsPromise = null;
function _loadPdfjs() {
  if (!_pdfjsPromise) _pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return _pdfjsPromise;
}

// ── Low-level: bytes -> per-page rows of {x, str} cells (whitespace-only items dropped) ───

async function _extractPageRows(page) {
  const tc = await page.getTextContent();
  const clusters = []; // [{y, items: [{x, str}]}], sorted top-to-bottom as encountered
  for (const it of tc.items) {
    const text = it.str;
    if (!text || text.trim() === '') continue; // drop explicit inter-cell whitespace items
    const y = it.transform[5];
    const x = it.transform[4];
    let cluster = clusters.find(c => Math.abs(c.y - y) <= ROW_Y_TOLERANCE);
    if (!cluster) { cluster = { y, items: [] }; clusters.push(cluster); }
    cluster.items.push({ x, width: it.width || 0, str: text });
  }
  // PDF y grows upward — sort rows top-to-bottom (descending y) to match reading order.
  clusters.sort((a, b) => b.y - a.y);
  for (const c of clusters) c.items.sort((a, b) => a.x - b.x);
  return clusters;
}

// ── Column detection — anchored on the header row's own item positions, never hardcoded ──

/**
 * Finds the header row (first row containing a cell whose trimmed text is exactly "Sharaf",
 * case-insensitive) and derives column boundaries from ITS OWN item X-positions. Returns
 * null if no such row exists on this page — callers must treat that as "Sharaf column not
 * found", never guess a substitute.
 *
 * @returns {{ headerRowIndex:number, columns: Array<{label:string, left:number, right:number}>,
 *   sharafIndex:number, sequenceIndex:number, addressIndex:number, codeIndex:number } | null}
 */
function _locateColumns(rows) {
  for (let i = 0; i < rows.length; i++) {
    const items = rows[i].items;
    const sharafIdx = items.findIndex(it => it.str.trim().toLowerCase() === SHARAF_HEADER);
    if (sharafIdx === -1) continue;
    // A real header row has several short column-label cells, not just one matching word —
    // guards against a stray data cell that happens to read "Sharaf" in some other context.
    if (items.length < 4) continue;

    // Columns are anchored on each header cell's own X — _bucketRow assigns every data item
    // to its NEAREST header by distance, not by a fixed left/right range (see that function's
    // own comment for why a range-based boundary is not robust enough here).
    const columns = [...items].sort((a, b) => a.x - b.x).map(it => ({ label: it.str.trim(), x: it.x }));
    const sharafIndex = columns.findIndex(c => c.label.toLowerCase() === SHARAF_HEADER);
    if (sharafIndex <= 0) continue; // "Sharaf" must have at least one column to its left
    const sequenceIndex = 0; // the table's leftmost column — verified true in both reference PDFs, not adjacent to Sharaf
    const addressIndex  = columns.findIndex(c => c.label.toLowerCase() === ADDRESS_HEADER);
    const codeIndex      = (() => {
      for (let c = columns.length - 1; c >= 0; c--) if (CODE_HEADER_RE.test(columns[c].label)) return c;
      return -1;
    })();

    return { headerRowIndex: i, columns, sharafIndex, sequenceIndex, addressIndex, codeIndex };
  }
  return null;
}

/** Buckets one row's items into the column regions derived by _locateColumns. */
// A fixed left/right range per column, derived purely from the gap between adjacent header
// LABELS, is not reliable here: a short header word (e.g. "Name") sits well to the right of
// where its own (longer, sometimes visually centered) data values actually start — verified
// directly against the real reference PDFs, where this misclassified data into the wrong
// column for roughly half of all rows depending on each name's exact length/positioning.
// Assigning each item to whichever header it is numerically CLOSEST to (nearest-neighbor by
// X distance, not containment in a strict range) is far more tolerant of that asymmetry and
// was verified to correctly resolve every case the range-based approach got wrong.
function _bucketRow(row, columns) {
  const cells = columns.map(() => []);
  for (const it of row.items) {
    let bestIdx = 0, bestDist = Infinity;
    for (let i = 0; i < columns.length; i++) {
      const d = Math.abs(it.x - columns[i].x);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    cells[bestIdx].push(it.str);
  }
  return cells.map(parts => parts.join(' ').trim());
}

// ── Row classification ─────────────────────────────────────────────────────────────────

/**
 * @returns one of:
 *   { kind: 'data', sequenceRaw, sharaf, addressText, codeText } — number + primary type together
 *   { kind: 'sharaf-open', sequenceRaw:'', sharaf, addressText, codeText } — primary type, no
 *     number on THIS row; see _groupClassifiedRows, which associates it with whichever row
 *     later supplies the number (and any 'nikah' rows in between) for the same logical sequence
 *   { kind: 'sequence-only', sequenceRaw, sharaf:'', addressText, codeText } — a number with no
 *     type on THIS row; _groupClassifiedRows assigns it to an already-open 'sharaf-open' group
 *   { kind: 'nikah', sequenceRaw, sharaf:'N', addressText, codeText } — an "N" (Nikah) row
 *   { kind: 'excluded', reason: 'unrecognized-sharaf' | 'no-sequence-number', sharaf, sequenceRaw }
 *   { kind: 'banner', text }
 *   { kind: 'continuation' }
 */
// The sequence-number value is extracted from whichever of the ROW's own items geometrically
// belongs to the sequence-number column (nearest-neighbor by X against every column header,
// the same rule _bucketRow already uses) AND whose text itself starts with a sequence-number
// shape — never from a bucketed cell's already-joined text, and never from row.items[0] alone.
// Two real-world failure modes, both confirmed directly against real QMZ program PDFs, forced
// this dual (geometry AND content) rule rather than either signal alone:
//
//  1. Geometry alone is not enough: a real PDF's Name column is visually CENTER-aligned, so a
//     longer name can start further left than a shorter one, in some rows sitting closer to
//     the sequence column's own header X than to "Name"'s — a pure column-bucket lookup can
//     pick up a half-name "cell" that isn't usefully a sequence number, so this still only
//     reads a LEADING digit/letter token off whichever matching item it settles on and ignores
//     the rest (the trailing Name content), exactly like the original design already did.
//  2. Content alone is not enough either: a real PDF's left-margin grouping label (e.g.
//     "Fakhri Heights" or "Same Building", spanning several consecutive rows by shared
//     accommodation) can carry its own text item positioned LEFT of the table's sequence
//     column — confirmed directly: its Y-coordinate happened to cluster with one specific data
//     row, becoming the row's leftmost item. Scanning every item for "the first one whose text
//     starts with digits" is fooled the OTHER way by an unrelated numeric-looking cell
//     elsewhere on the same row (e.g. a "1 min" travel-time cell, far to the right, on an
//     otherwise unnumbered informational row) — confirmed directly to false-positive a
//     "sequence number 1" out of a travel-time annotation when only content was checked.
//
// Requiring BOTH — the item's nearest column is the sequence column, AND its own text starts
// with a digit — resolves both generically, without hardcoding any particular label text,
// travel-time wording, or this specific document's layout: a margin label sits far enough left
// of the sequence column's header to bucket into IT (not Name), but its text never looks like
// a number, so it's skipped in favor of the row's real leading "14"/"31"/etc.; an unrelated
// numeric-looking cell elsewhere (Cards count, travel time, phone number, GPS code) sits near
// ITS OWN column, never nearest to the sequence column, so it's never even considered.
function _extractLeadingSequence(row, columns) {
  // `columns` is optional — callers that only have row.items (e.g. direct unit tests of
  // _classifyRow's Sharaf-type recognition, which construct a minimal stub layout with no
  // real column geometry) still get a usable, if less precise, result: fall back to "first
  // item whose own text starts with a digit shape," skipping this function's real geometric
  // disambiguation. Every actual PDF-parsing call path (via _classifyRow during real
  // document parsing) always supplies real columns from _locateColumns.
  const hasColumns = Array.isArray(columns) && columns.length > 0;
  for (const item of row.items) {
    if (hasColumns) {
      let nearestIdx = 0, nearestDist = Infinity;
      for (let i = 0; i < columns.length; i++) {
        const d = Math.abs(item.x - columns[i].x);
        if (d < nearestDist) { nearestDist = d; nearestIdx = i; }
      }
      if (nearestIdx !== 0) continue; // sequence number is always the table's leftmost column (index 0)
    }
    const m = /^(\d{1,2}[a-zA-Z]?)\b/.exec(item.str.trim());
    if (m) return m[1];
  }
  return null;
}

function _classifyRow(row, cells, layout) {
  const sequenceRaw = _extractLeadingSequence(row, layout.columns) || '';
  const sharaf       = (cells[layout.sharafIndex] || '').trim().toUpperCase();
  const addressText  = layout.addressIndex >= 0 ? (cells[layout.addressIndex] || '').trim() : '';
  const codeText      = layout.codeIndex >= 0 ? (cells[layout.codeIndex] || '').trim() : '';

  const hasSeqShape  = SEQUENCE_RAW_RE.test(sequenceRaw);
  const isPrimaryType = SHARAF_TYPES.has(sharaf) || AQ_CONFIRM_MARKER_RE.test(sharaf);

  if (hasSeqShape && isPrimaryType) {
    return { kind: 'data', sequenceRaw, sharaf, addressText, codeText };
  }
  if (sharaf === SHARAF_NIKAH) {
    // An "N" (Nikah) row — never excluded outright. _groupClassifiedRows associates it with
    // whichever logical sequence is currently open (the common, real-PDF case: Nikah is a
    // row of its own, within a multi-row sequence already opened by a primary-type row
    // elsewhere). If no sequence is open at all, the caller reports it for operator review
    // instead (Phase 8's "Only N, no primary Sharaf" edge case) — this function itself never
    // makes that call, since it sees one row in isolation, not the surrounding group.
    return { kind: 'nikah', sequenceRaw, sharaf, addressText, codeText };
  }
  if (isPrimaryType) {
    // A recognized primary type with NO sequence number on this specific row — confirmed
    // directly against the real Coimbatore reference PDF: a vertically-merged Sr cell for a
    // multi-row sequence (most commonly one that also includes a Nikah) prints its own number
    // on a DIFFERENT physical row than the primary Sharaf type. This OPENS or continues a
    // logical sequence group (see _groupClassifiedRows) — never a plain itinerary banner,
    // even though its own leading text (a name, often) would otherwise look like one.
    return { kind: 'sharaf-open', sequenceRaw: '', sharaf, addressText, codeText };
  }
  if (sharaf && !isPrimaryType) {
    return { kind: 'excluded', reason: 'unrecognized-sharaf', sharaf, sequenceRaw };
  }
  if (hasSeqShape && !sharaf) {
    // A numbered row with no Sharaf value of its own. Per the real reference PDF, this is
    // routinely the row supplying a MULTI-ROW sequence's number (see _groupClassifiedRows,
    // which consumes this to complete an already-open 'sharaf-open' group) — never assumed
    // to be an error here, where no surrounding-group context exists yet.
    return { kind: 'sequence-only', sequenceRaw, sharaf: '', addressText, codeText };
  }
  // No sequence number and no Sharaf value. If the leading (sequence/sharaf/and anything
  // between them) region is otherwise non-blank, treat it as a section/activity banner —
  // real reference-PDF banners commonly spill text leftward into these columns ("Ziyarat -
  // ...", "Waaz (...)"). A row with NOTHING in that leading region (only later columns like
  // Bs Incharge/Travel Time/Address populated) is an ordinary continuation row for the
  // person above — the common case, intentionally low-noise.
  const leadingText = cells.slice(0, layout.sharafIndex + 1).join(' ').trim();
  if (leadingText) return { kind: 'banner', text: leadingText, ambiguous: _isAmbiguousBanner(leadingText) };
  return { kind: 'continuation' };
}

// ── Multi-row sequence grouping ───────────────────────────────────────────────────────────
//
// A numbered QMZ sequence is a logical unit, not necessarily one physical table row (see this
// file's own header comment and the fix brief's worked example). Confirmed directly against
// the real Coimbatore reference PDF: a vertically-merged Sr cell for a multi-person sequence
// spreads its own content across several physical rows — the primary Sharaf type on one row
// (sometimes carrying a name, sometimes bare), the bare sequence number on a DIFFERENT row
// (often further down, not at the top of the group), and any Nikah ("N") rows and plain
// name/continuation rows interspersed between and after.
//
// Rule, derived entirely from that evidence (never hardcoded to this one document's layout):
// a new group OPENS at any row carrying a recognized primary Sharaf type ('data' — which also
// supplies its own number — or 'sharaf-open', which does not). Opening a new group closes
// whichever group was previously pending. While a group is open:
//   - 'sequence-only' supplies the group's number, if it doesn't have one yet.
//   - 'nikah' is recorded as an additional Nikah activity for the group — never its own entry,
//     never changes the primary type, never consumes the group's number slot, and a group may
//     collect more than one (duplicate "N" rows are still just one Nikah activity each, not
//     separately reported — see nikahCount).
//   - 'banner' / 'continuation' / 'excluded' (unrecognized-sharaf) rows pass straight through
//     untouched, exactly as before grouping existed — they never participate in a group and
//     still reach _detectSections for its own banner-labeling / ambiguous-banner reporting.
//   - A second 'data'/'sharaf-open' row with a DIFFERENT primary type than the currently-open,
//     still-numberless group is a genuine conflict (Phase 8's "conflicting primary types") —
//     the stale group is closed and reported for review rather than silently overwritten; the
//     new row then opens its own group as usual.
// A group that closes (either because a new one opened, or the page ended) without ever
// getting a number is reported for operator review ('no-sequence-number-in-group') — a number
// is never guessed. A bare 'sequence-only' or 'nikah' row with NO group open at all (Phase 8's
// "only N, no primary Sharaf") is likewise reported, never silently dropped and never
// mistaken for an invented primary type.
// Handles BOTH physical orderings a multi-row sequence can print its number and its primary
// type in: "type first, number later" (the original, Coimbatore-reference-PDF-derived rule —
// a vertically-merged Sr cell whose number lands on a later row) AND, symmetrically, "number
// first, type later" — confirmed directly against the real Kandivali reference PDF's own "On
// Chance" stops, where the bare Sr number prints on its OWN line, with the Sharaf value only
// arriving on the NEXT physical row (which also carries the stop's name/address/etc.). Every
// pending group here therefore has two independent, nullable halves — `sharaf` and
// `sequenceRaw` — either of which may arrive first; closePending() reports whichever half
// never arrived, exactly as before, and never guesses the missing one.
function _groupClassifiedRows(classifiedRows) {
  const resolved = [];
  let pending = null;

  function closePending() {
    if (!pending) return;
    if (pending.sequenceRaw && pending.sharaf) {
      resolved.push({
        classified: {
          kind: 'data', sequenceRaw: pending.sequenceRaw, sharaf: pending.sharaf,
          addressText: pending.addressText, codeText: pending.codeText, nikahCount: pending.nikahCount,
        },
        sourcePage: pending.sourcePage, sourceRow: pending.sourceRow,
      });
    } else if (pending.sharaf) {
      resolved.push({ classified: { kind: 'excluded', reason: 'no-sequence-number-in-group', sharaf: pending.sharaf, sequenceRaw: '' }, sourcePage: pending.sourcePage, sourceRow: pending.sourceRow });
    } else {
      // The mirror image of the case above: a bare Sr number that opened its own pending
      // group (see the 'sequence-only' branch below) but never had a type arrive before the
      // group closed — reported for review exactly like any other orphaned number.
      resolved.push({ classified: { kind: 'excluded', reason: 'no-sequence-number', sharaf: '', sequenceRaw: pending.sequenceRaw }, sourcePage: pending.sourcePage, sourceRow: pending.sourceRow });
    }
    pending = null;
  }

  function openPending(classified, sourcePage, sourceRow) {
    pending = {
      sharaf: classified.sharaf || '',
      sequenceRaw: classified.sequenceRaw || '',
      addressText: classified.addressText,
      codeText: classified.codeText,
      nikahCount: 0,
      sourcePage, sourceRow,
    };
  }

  for (const rec of classifiedRows) {
    const { classified, sourcePage, sourceRow } = rec;

    if (classified.kind === 'data' || classified.kind === 'sharaf-open') {
      // Merge into the still-open pending group ONLY while it has no number of its own yet
      // AND the type matches — once a group has its number, it is a fully resolved, CLOSED
      // unit in every way that matters here, and the next primary-type row always starts a
      // brand new group even if its type happens to be the same letter (two consecutive real
      // sequences are routinely both e.g. "Z" — confirmed directly: sequences 2 and 3 in the
      // Coimbatore reference PDF are both Z, immediately adjacent, each with its own Nikah).
      if (pending && !pending.sequenceRaw && pending.sharaf && pending.sharaf === classified.sharaf) {
        if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
        if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
        if (classified.sequenceRaw) pending.sequenceRaw = classified.sequenceRaw;
      } else if (pending && pending.sequenceRaw && !pending.sharaf && classified.kind === 'sharaf-open') {
        // NEW — the number-first case: a still-open, numberless-no-more... rather, typeless
        // group (it already has its Sr number, just not yet a type) receiving its type.
        if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
        if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
        pending.sharaf = classified.sharaf;
      } else {
        closePending(); // a resolved, a differently-typed, or an absent pending group never silently merges
        openPending(classified, sourcePage, sourceRow);
      }
      if (classified.kind === 'data') closePending(); // number + type together — self-contained, closes immediately
      continue;
    }

    if (classified.kind === 'sequence-only') {
      if (pending && !pending.sequenceRaw) { pending.sequenceRaw = classified.sequenceRaw; continue; }
      // No type-first group is waiting on a number right now (whatever IS pending, if
      // anything, already has its own number — e.g. a still-open, fully resolved group
      // collecting trailing Nikah/address fragments). Rather than discard this bare number
      // outright, close that unrelated pending and open THIS number as its own new group —
      // the number-first mirror of the type-first case above — so a type arriving on a LATER
      // row (the real Kandivali "On Chance" layout) can still complete it. If no type ever
      // follows, closePending() reports it for review exactly as the old immediate-exclude
      // behavior did for the truly orphaned case — never silently dropped either way.
      closePending();
      openPending(classified, sourcePage, sourceRow);
      continue;
    }

    if (classified.kind === 'nikah') {
      if (pending) {
        pending.nikahCount += 1;
        if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
        if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
        continue;
      }
      resolved.push({ classified: { kind: 'excluded', reason: 'nikah-without-primary-sharaf', sharaf: 'N', sequenceRaw: classified.sequenceRaw || '' }, sourcePage, sourceRow });
      continue;
    }

    // banner / continuation / excluded(unrecognized-sharaf) — untouched passthrough. These
    // commonly occur WHILE a group is open (address-label banners, blank continuation rows)
    // and must never close it themselves.
    resolved.push({ classified, sourcePage, sourceRow });
  }
  closePending();
  return resolved;
}

// A banner is flagged ambiguous — reported to the operator rather than silently dropped —
// when its own leading text contains BOTH a standalone sequence-number-shaped token and a
// standalone recognized Sharaf-type token, as SEPARATE words. A genuine itinerary/activity
// banner ("Waaz (Dhrangadhra Masjid)", "Ziyarat - Syedi...") never happens to contain both of
// those together; a real numbered data row that still ends up misclassified as a banner for
// some reason this module's own geometry/content checks did not anticipate (a different PDF
// layout quirk than the ones already fixed) very plausibly still does, since its own number
// and type text are still present somewhere in the row. Defense in depth, not the primary
// fix — never hardcodes a specific label string or document layout.
function _isAmbiguousBanner(text) {
  const words = text.split(/\s+/);
  const hasSeqToken = words.some(w => SEQUENCE_RAW_RE.test(w));
  const hasTypeToken = words.some(w => SHARAF_TYPES.has(w.toUpperCase()));
  return hasSeqToken && hasTypeToken;
}

// ── Sequence normalization — delegates to qmzService.js, never reimplements the model ────

/** Parses a raw sequence string like "5", "27", "5a" into { number, suffix } or null. */
function _parseSequenceRaw(raw) {
  const m = SEQUENCE_RAW_RE.exec(raw);
  if (!m) return null;
  return { number: parseInt(m[1], 10), suffix: m[2] ? m[2].toLowerCase() : '' };
}

/**
 * Builds a normalized entry from a classified data row, or a warning if the identifier is
 * one qmzService.js's own model would reject (e.g. a 3-digit number) — this module never
 * accepts a shape that createSequence() would later refuse; it mirrors the real model via
 * formatCode/parseCode rather than re-deriving the rules.
 */
function _normalizeEntry(dataRow, sourcePage, sourceRow) {
  const parsedSeq = _parseSequenceRaw(dataRow.sequenceRaw);
  if (!parsedSeq) {
    return { entry: null, warning: { sourcePage, sourceRow, reason: 'malformed-sequence-number', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf } };
  }
  // An A/A1/A2 marker (see AQ_CONFIRM_MARKER_RE's own comment) still resolves to the real AQ
  // folder code here — the digit, if any, belongs to the SOURCE LABEL only, never the
  // sequence number/suffix — but is never treated as an ordinary, already-decided AQ entry:
  // `needsConfirmation`/`sourceMarker` below are what keep it out of default
  // selection/Select All/preview/creation until the operator explicitly confirms it.
  const aqConfirmMarker = AQ_CONFIRM_MARKER_RE.test(dataRow.sharaf) ? dataRow.sharaf : null;
  const letterForCode = aqConfirmMarker ? 'AQ' : dataRow.sharaf;
  const folderName = formatCode(parsedSeq.number, letterForCode, parsedSeq.suffix);
  const reparsed = parseCode(folderName); // round-trip through the real model — the single source of truth for validity
  if (!reparsed) {
    return { entry: null, warning: { sourcePage, sourceRow, reason: 'rejected-by-sequence-model', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf, attemptedFolderName: folderName } };
  }
  return {
    entry: {
      sequence: parsedSeq.suffix ? `${parsedSeq.number}${parsedSeq.suffix}` : String(parsedSeq.number),
      number: reparsed.number,
      suffix: reparsed.suffix,
      letter: reparsed.letter,
      type: reparsed.type || letterToType(reparsed.letter),
      folderName: reparsed.folderName,
      sourcePage,
      sourceRow,
      // Additive fields — every existing caller reading only .number/.letter/.type/
      // .folderName/.sequence is unaffected, same pattern as createSequence()'s own
      // `status` field. Nikah is additional information about this sequence, never part of
      // its folder code (dataRow.sharaf alone — the primary type — already determined that
      // above, via formatCode/parseCode, completely unchanged).
      nikahCount: dataRow.nikahCount || 0,
      hasNikah: !!dataRow.nikahCount,
      ...(aqConfirmMarker ? { needsConfirmation: true, sourceMarker: aqConfirmMarker } : {}),
      warnings: [],
    },
    warning: null,
  };
}

// ── Section (city) detection ──────────────────────────────────────────────────────────────

/**
 * Partitions a document-ordered list of classified rows into sections, using (in order of
 * authority): a change in the Code-column's city prefix; failing that, a change in the
 * Address-column's city token; a bare, short banner row is used only to LABEL whichever
 * section it immediately precedes, never to itself decide a boundary; a sequence-number reset
 * is recorded only as supporting corroboration in a section's evidence, never as the sole
 * reason to split. A single-city document (no prefix/address change at all) correctly yields
 * exactly one section. This function never assigns a row to a section with unjustified
 * confidence — see each section's own `cityConfidence`.
 */
function _detectSections(rowRecords) {
  // Column-boundary estimation (derived purely from header-label gaps — see _locateColumns)
  // is necessarily imprecise for a column whose real data is wider than its own short header
  // word; verified directly against the real reference PDFs, the "Mode" column's travel-mode
  // word (Car/Walk/Bike/Auto/Bus) can spill into the start of the adjacent Address cell's
  // bucketed text. Address is only ever a SECONDARY, supporting city signal (never required),
  // so rather than build a heavier content-aware column-width algorithm, this strips the
  // small, closed set of mode words in addition to digit-bearing plus-code tokens.
  const MODE_WORDS = new Set(['car', 'walk', 'bike', 'auto', 'bus', 'rickshaw']);
  const addressCity = (text) => {
    if (!text) return null;
    // Address cells observed in both reference PDFs end in "<City>, <State>" (e.g.
    // "XFX5+793 Dhrangadhra, Gujarat") after a plus-code; take the token before the comma,
    // stripping any leading plus-code/word run that contains a digit (plus-codes always do)
    // and any spilled-over mode-of-transport word.
    const parts = text.split(',');
    const beforeComma = parts[0].trim();
    const words = beforeComma.split(/\s+/).filter(w => !/\d/.test(w) && !MODE_WORDS.has(w.toLowerCase()));
    return words.length ? words.join(' ') : null;
  };
  const codePrefix = (text) => {
    const m = CODE_PREFIX_RE.exec(text || '');
    return m ? m[1].toUpperCase() : null;
  };
  // A bare banner is a short run of text with no itinerary punctuation — "Lakhtar" qualifies,
  // "Waaz (Dhrangadhra Masjid)" and "Ziyarat - Syedi Shaikh..." do not. Conservative by design:
  // only used as a LABEL, so a false negative here only means a section keeps a less specific
  // auto-label — the operator corrects it either way.
  const isBareBannerLabel = (text) => !!text && text.length <= 40 && !/[()\-]/.test(text) && text.split(/\s+/).length <= 4;

  const sections = [];
  let current = null;
  let lastPrefix = null, lastAddressCity = null, pendingLabel = null, prevNumber = null;

  const startSection = () => {
    current = { entries: [], excludedRows: [], prefixes: new Set(), addressCities: new Map(), bannerLabel: pendingLabel, numberResetAt: null };
    sections.push(current);
    pendingLabel = null;
  };

  for (const rec of rowRecords) {
    if (rec.row.kind === 'banner') {
      // An ambiguous banner (see _isAmbiguousBanner) is reported to the operator instead of
      // being silently absorbed as a label or dropped — it may be a real numbered row this
      // module's own checks still failed to recognize on some PDF layout not yet seen.
      if (rec.row.ambiguous) {
        if (!current) startSection();
        current.excludedRows.push({ sourcePage: rec.sourcePage, sourceRow: rec.sourceRow, reason: 'ambiguous-banner', text: rec.row.text });
      } else if (isBareBannerLabel(rec.row.text)) {
        pendingLabel = rec.row.text;
      }
      continue;
    }
    if (rec.row.kind === 'continuation') continue;

    const prefix = rec.row.kind === 'data' ? codePrefix(rec.row.codeText) : (rec.row.reason ? null : null);
    const city   = rec.row.kind === 'data' ? addressCity(rec.row.addressText) : null;

    if (!current) {
      startSection();
    } else if (rec.row.kind === 'data') {
      const prefixChanged = prefix && lastPrefix && prefix !== lastPrefix;
      const cityChanged   = !prefix && city && lastAddressCity && city.toLowerCase() !== lastAddressCity.toLowerCase();
      if (prefixChanged || cityChanged) startSection();
    }

    if (rec.row.kind === 'data') {
      if (prefix) { current.prefixes.add(prefix); lastPrefix = prefix; }
      if (city) { current.addressCities.set(city.toLowerCase(), (current.addressCities.get(city.toLowerCase()) || 0) + 1); lastAddressCity = city; }
      if (rec.entry) {
        if (prevNumber != null && rec.entry.number < prevNumber && !current.numberResetAt) current.numberResetAt = rec.entry.sourceRow;
        prevNumber = rec.entry.number;
        current.entries.push(rec.entry);
      } else if (rec.warning) {
        current.excludedRows.push({ ...rec.warning, kind: 'malformed' });
      }
    } else if (rec.row.kind === 'excluded') {
      if (!current) startSection();
      current.excludedRows.push({ sourcePage: rec.sourcePage, sourceRow: rec.sourceRow, reason: rec.row.reason, sharaf: rec.row.sharaf, sequenceRaw: rec.row.sequenceRaw });
    }
  }

  return sections.map((s, idx) => {
    const topAddressCity = [...s.addressCities.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    const codePrefixLabel = s.prefixes.size === 1 ? [...s.prefixes][0] : null;
    let cityLabel = s.bannerLabel || (topAddressCity ? topAddressCity.replace(/\b\w/g, c => c.toUpperCase()) : null) || codePrefixLabel;
    let cityConfidence = s.bannerLabel ? 'high' : topAddressCity ? 'medium' : codePrefixLabel ? 'low' : 'low';
    const warnings = [];
    if (!cityLabel) warnings.push({ reason: 'city-undetermined' });
    if (s.prefixes.size > 1) warnings.push({ reason: 'mixed-code-prefixes', prefixes: [...s.prefixes] });

    // Duplicate folderName detection WITHIN this section only — never across sections.
    const byFolder = new Map();
    for (const e of s.entries) byFolder.set(e.folderName, [...(byFolder.get(e.folderName) || []), e.sourceRow]);
    const duplicates = [...byFolder.entries()].filter(([, rows]) => rows.length > 1).map(([folderName, rows]) => ({ folderName, occurrences: rows }));

    // Numbering-gap detection — reported for operator review, never auto-"filled" or treated
    // as an error on its own (a real program can legitimately skip a number). Computed over
    // the DISTINCT whole numbers actually seen (a suffixed entry like "3a" shares its base
    // number with "3" and is never itself a gap), only within this section's own min..max
    // range, and only reported when entries were genuinely seen on both sides of the gap —
    // never for numbers above the section's own highest entry (that's just where the list
    // ends, not a gap) or below its lowest (the program may legitimately start at a number
    // other than 1, e.g. a later day's continuation).
    const seenNumbers = new Set(s.entries.map(e => e.number));
    const gaps = [];
    if (seenNumbers.size) {
      const nums = [...seenNumbers].sort((a, b) => a - b);
      for (let n = nums[0]; n <= nums[nums.length - 1]; n++) {
        if (!seenNumbers.has(n)) gaps.push(n);
      }
    }
    if (gaps.length) warnings.push({ reason: 'numbering-gap', missingNumbers: gaps });

    return {
      id: `section-${idx + 1}`,
      cityLabel,
      cityConfidence,
      cityEvidence: { codePrefix: codePrefixLabel, addressCity: topAddressCity, bannerText: s.bannerLabel || null, numberResetAt: s.numberResetAt },
      entries: s.entries,
      excludedRows: s.excludedRows,
      duplicates,
      numberingGaps: gaps,
      warnings,
    };
  });
}

// ── Public entry point ─────────────────────────────────────────────────────────────────────

/**
 * Parses a QMZ program PDF. `input` is either a file path (string) or raw PDF bytes
 * (Buffer/Uint8Array) — accepting bytes directly keeps this function usable from tests
 * without touching disk. Read-only: never writes, moves, or deletes anything, and never
 * touches qmz-sequences.json or any QMZ folder.
 *
 * @returns {Promise<{source, sections, warnings, fatal}>} — see this file's own header
 *   comment and docs for the full output contract; fatal is non-null only for a condition
 *   that prevented ANY extraction (missing/corrupted/password-protected/image-only file).
 */
async function parseProgramPdf(input) {
  const fileName = typeof input === 'string' ? path.basename(input) : 'inline-buffer';
  const result = { source: { fileName, pageCount: 0 }, sections: [], warnings: [], fatal: null };

  let data;
  try {
    data = typeof input === 'string' ? new Uint8Array(await fs.readFile(input)) : new Uint8Array(input);
  } catch (err) {
    result.fatal = { code: 'unreadable-file', message: err.message };
    return result;
  }
  if (data.length === 0) {
    result.fatal = { code: 'empty-file', message: 'The file is empty.' };
    return result;
  }

  let pdfjsLib, doc;
  try {
    pdfjsLib = await _loadPdfjs();
    doc = await pdfjsLib.getDocument({ data, disableWorker: true, isEvalSupported: false }).promise;
  } catch (err) {
    // pdfjs-dist's PasswordException is not part of its exported public API surface (verified
    // against the installed package — only AbortException/InvalidPDFException/
    // RenderingCancelledException/ResponseException are exported) — detected by error name,
    // the only mechanism pdfjs-dist itself makes available for this case.
    if (err && err.name === 'PasswordException') {
      result.fatal = { code: 'password-protected', message: 'This PDF is password-protected and cannot be read.' };
    } else {
      result.fatal = { code: 'invalid-pdf', message: (err && err.message) || 'The PDF could not be parsed.' };
    }
    log(`[qmz-pdf-parser] ${result.fatal.code}: ${result.fatal.message}`);
    return result;
  }

  result.source.pageCount = doc.numPages;

  let layout = null;
  let totalTextItems = 0;
  const rowRecords = [];
  let globalRowIndex = 0;

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const rows = await _extractPageRows(page);
    totalTextItems += rows.reduce((n, r) => n + r.items.length, 0);

    // A combined-route PDF can print MORE THAN ONE table on the same page, each with its own
    // repeated header row at DIFFERENT column X-positions — confirmed directly against the
    // real Kandivali reference PDF: a "Mumbai departure" table's header precedes a "Kandivali
    // appointment" table's own header, further down the SAME page, at visibly different X
    // coordinates for the very same column names (and even a different column SET — the
    // Kandivali header adds "Bs Incharge 1/2", absent from Mumbai's). The original design
    // located columns ONCE per page (locking in whichever header was found FIRST for the rest
    // of the page, and the rest of the document) — every later table's rows, INCLUDING that
    // later table's own header row, then got bucketed against the wrong X-positions, since a
    // header word's own X can land closer to an adjacent WRONG column than to its own real
    // one at the stale positions (verified directly: the real Kandivali header row itself was
    // misclassified as an "unrecognized Sharaf" data row reading "Sharaf Floor", Floor's own
    // X having bucketed into Sharaf under the Mumbai table's stale anchors). Re-locating
    // columns at EVERY header-shaped row fixes this while staying harmless for every
    // already-supported single-header-per-page/document PDF, including one that repeats its
    // header on later pages at the SAME positions (Sr/Dhrangadhra-Lakhtar, Coimbatore, and
    // this real Kandivali PDF's own later pages) — re-detecting an identical layout is a
    // no-op. A multi-row sequence group is still never assumed to span a page break (Phase 4:
    // "handle page-boundary continuation only when supported by reliable evidence") — each
    // table SEGMENT (bounded by its own header, or the page edge) is grouped independently.
    const pageClassified = [];
    let segmentBatch = [];
    for (let r = 0; r < rows.length; r++) {
      const rowLayout = _locateColumns([rows[r]]);
      if (rowLayout) {
        pageClassified.push(..._groupClassifiedRows(segmentBatch));
        segmentBatch = [];
        layout = rowLayout; // this table segment's own columns, from here until the next header (or page end)
        continue; // the header row itself is never classified as data
      }
      if (!layout) continue; // no header seen yet anywhere in the document — nothing to classify until one is
      globalRowIndex++;
      const cells = _bucketRow(rows[r], layout.columns);
      segmentBatch.push({ classified: _classifyRow(rows[r], cells, layout), sourcePage: p, sourceRow: globalRowIndex });
    }
    pageClassified.push(..._groupClassifiedRows(segmentBatch));

    for (const g of pageClassified) {
      if (g.classified.kind === 'data') {
        const { entry, warning } = _normalizeEntry(g.classified, g.sourcePage, g.sourceRow);
        rowRecords.push({ row: g.classified, entry, warning, sourcePage: g.sourcePage, sourceRow: g.sourceRow });
      } else {
        rowRecords.push({ row: g.classified, entry: null, warning: null, sourcePage: g.sourcePage, sourceRow: g.sourceRow });
      }
    }
  }

  if (!layout) {
    if (totalTextItems === 0) {
      result.fatal = { code: 'no-extractable-text', message: 'No text could be extracted from this PDF. It may be a scanned/image-only document — OCR is not supported.' };
    } else {
      result.warnings.push({ reason: 'sharaf-column-not-found', message: 'No "Sharaf" column header was found on any page — nothing was extracted.' });
    }
    log(`[qmz-pdf-parser] ${fileName}: ${result.fatal ? result.fatal.code : 'sharaf-column-not-found'}`);
    return result;
  }

  result.sections = _detectSections(rowRecords);
  if (result.sections.every(s => s.entries.length === 0)) {
    result.warnings.push({ reason: 'no-valid-qmz-entries', message: 'No numbered rows with a recognized QMZ type (Q/M/Z/MZ/O/AQ) were found.' });
  }

  log(`[qmz-pdf-parser] ${fileName}: ${result.sections.length} section(s), ${result.sections.reduce((n, s) => n + s.entries.length, 0)} entrie(s)`);
  return result;
}

module.exports = {
  parseProgramPdf,
  // Exported for focused unit testing only — not part of the module's conceptual public API.
  _extractPageRows,
  _locateColumns,
  _bucketRow,
  _classifyRow,
  _groupClassifiedRows,
  _detectSections,
  _normalizeEntry,
};

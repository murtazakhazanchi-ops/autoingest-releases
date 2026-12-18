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
// "Recognize numbered Nikah markers" — confirmed directly against the real Kandivali evening
// reference PDF ("Mon Eve Kan.pdf"): page 3 prints "N-1" (code KAN-0096) as its own row
// within Sr 28's merged cell, alongside the Sr's own primary "Z" row — a SECOND, separately
// identified Nikah (never "Not Applicable" — see this constant's own comment), not an
// unrecognized Sharaf value. Matches the complete marker: plain "N", or "N"/"N-" followed by
// a positive integer (no leading zero — a bare "N0" is not a real Nikah index and is left to
// fall through to unrecognized-sharaf, same as any other malformed marker). The hyphen is
// optional on either side, mirroring AQ_CONFIRM_MARKER_RE's own precedent for A-1/A-2.
const NIKAH_RE = /^N(?:-?([1-9]\d*))?$/;
// "Recognize MZ followed by any positive integer, with or without a hyphen" — confirmed
// directly against the real Tuesday-evening-Kandivali reference PDF ("Tue Eve Kan.pdf"): page
// 1 prints "MZ-1" (code KAN-0151) as one of four rows making up Sr 01's merged cell, alongside
// three numbered Nikah rows and no other primary type at all. The attached digit identifies
// the OCCURRENCE within this visit (mirrors NIKAH_RE's own precedent exactly) — it is never
// part of the folder code itself ("01MZ", never "01MZ-1"). Matched and normalized back to the
// plain primary type "MZ" at the very top of _classifyRow (see that function's own comment)
// so every existing isPrimaryType/grouping rule for "MZ" keeps working completely unchanged;
// the occurrence number is carried separately (`mzOccurrence`) for the renderer's own
// "Majmui Ziyafat N" chip, exactly like `nikahNumber` already is for Nikah.
const MZ_RE = /^MZ(?:-?([1-9]\d*))?$/;
// "A"/"A1"/"A2" (optionally hyphenated — "A-1"/"A-2" — the exact form confirmed directly
// against the real Gandhinagar reference PDF's own Sharaf column) is a deliberately
// ambiguous program shorthand some PDFs use instead of printing "AQ" outright. It is NEVER
// itself a primary type (see SHARAF_TYPES) — a dedicated marker category classified
// separately by _classifyRow (kind 'aq-marker-numbered'/'aq-marker-open') and merged by
// _groupClassifiedRows into whichever visit is open when it appears, never competing with a
// real Q/M/Z/MZ/O/explicit-AQ primary type for the same visit. Two real shapes, both
// confirmed directly:
//   - GROUPED ("QMZ Included Aqeeqa"): the real Gandhinagar reference PDF's own Sr 01 prints
//     a primary "Q" (Qadam) on one physical row and "A-1"/"A-2" on other rows of the SAME
//     merged Sr cell — one visit, one folder, confirming appends "-AQ" to the PRIMARY code
//     (e.g. "01Q-AQ"); declining leaves the primary code eligible on its own ("01Q").
//   - STANDALONE: a visit whose Sharaf is the marker ALONE, with no primary type anywhere in
//     its own span (e.g. "Sequence 07 has Sharaf 'A-2'") — confirming makes the WHOLE code
//     "AQ" (e.g. "07AQ"); declining excludes the entry entirely (no folder at all).
// _normalizeEntry tells the two apart from whether the resolved visit also carries a real
// primary type; see that function's own comment. Scoped to exactly A/A1/A2 per the confirmed
// product decision — never widened to other letters or higher digits without a new,
// separately confirmed decision.
const AQ_CONFIRM_MARKER_RE = /^A(-?[12])?$/;

// "On"/"Chance"/standalone "OC" (any case) — confirmed directly against the real Kandivali
// evening reference PDF ("Mon Eve Kan.pdf"): "On" prints on the row immediately above a
// fully self-contained numbered stop, "Chance" immediately below it, as PURE annotation —
// unlike the real Kandivali MORNING reference PDF's own "On Chance" layout (where "On"
// shares a row with the Sharaf type itself, as part of reconstructing a split Sr/type pair —
// see _groupClassifiedRows's own comment), this never affects how the visit's own number/type
// are read; it only flags the visit as conditional ("did it take place?") for the renderer's
// own separate occurrence-confirmation question. Matched as an EXACT, whole-item, trimmed
// token — never a substring — so a legend sentence ("On Chance — not confirmed; may be
// visited or skipped") or the letters "oc" inside an unrelated word never match (see
// _onChanceTokenFor's own comment).
const ON_CHANCE_TOKENS = new Set(['on', 'chance', 'oc']);

// Route-heading city detection ("Fetch the correct city for every PDF section") — confirmed
// directly against THREE real reference PDFs' own title/route-heading line, in TWO distinct
// physical shapes:
//   - LEADING  (Kandivali/Gandhinagar morning PDFs): "<City> MORNING ... <A> → <B> –
//     Combined Route · part N of M" — the governing city is the run of words immediately
//     BEFORE the day-period word.
//   - TRAILING (Kandivali evening PDF): "Monday - 22mi Raat, ... 1448H. - Kandivali -
//     Evening Route · Version N" — the governing city sits between the last two hyphens,
//     immediately BEFORE "<day-period> Route".
// Either shape is a far stronger, more specific signal than the generic short-bare-banner
// heuristic already used for a plain city label (e.g. a synthetic "TestCityB" fixture, or a
// real PDF with no day-period wording at all) — seeing this pattern locks in the city for the
// CURRENT section and is never overridden by a later, unrelated short banner like "Same
// Building"/"On Chance"/"OC"/a column label (see _detectSections's own routeHeading-vs-
// genericLabel priority). Neither regex hardcodes any city or file name — only the
// structural day-period vocabulary, which is not a city name in any language this module
// targets.
const DAY_PERIOD_RE = '(?:MORNING|AFTERNOON|EVENING|NIGHT)';
const ROUTE_HEADING_LEADING_RE  = new RegExp(`^([\\p{L}][\\p{L} .'-]*?)\\s+${DAY_PERIOD_RE}\\b`, 'iu');
const ROUTE_HEADING_TRAILING_RE = new RegExp(`-\\s*([\\p{L}][\\p{L} .']*?)\\s*-\\s*${DAY_PERIOD_RE}\\s+ROUTE\\b`, 'iu');

/** Returns the captured city text (trimmed) if `text` matches either route-heading shape,
 *  else null. Tried LEADING first (both real morning PDFs use it); TRAILING is tried only
 *  when LEADING doesn't match (the real evening PDF's own shape, confirmed directly — it has
 *  no "<City> <period>" leading run at all, only the trailing "- City - period Route" one). */
function _matchRouteHeading(text) {
  if (!text) return null;
  const leading = ROUTE_HEADING_LEADING_RE.exec(text);
  if (leading) return leading[1].trim();
  const trailing = ROUTE_HEADING_TRAILING_RE.exec(text);
  if (trailing) return trailing[1].trim();
  return null;
}

/** The exact (not substring) on-chance token this row's items carry, if any — checked across
 *  EVERY item on the row (not just the one nearest the sequence column), since the real
 *  Kandivali evening PDF's own bare "On"/"Chance" banner rows sometimes print noticeably
 *  LEFT of the sequence column's own header X (a layout quirk of that specific annotation,
 *  not a different column) while the real Kandivali MORNING PDF's own embedded "On" instead
 *  shares a row with the Sharaf type. Whole-item exact match only (never a substring) is what
 *  keeps a flowing legend sentence or the letters "oc" inside an unrelated word from ever
 *  matching — see ON_CHANCE_TOKENS's own comment. */
function _onChanceTokenFor(row) {
  for (const item of row.items) {
    const t = item.str.trim().toLowerCase();
    if (ON_CHANCE_TOKENS.has(t)) return t;
  }
  return null;
}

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
  let sharaf         = (cells[layout.sharafIndex] || '').trim().toUpperCase();
  const addressText  = layout.addressIndex >= 0 ? (cells[layout.addressIndex] || '').trim() : '';
  const codeText      = layout.codeIndex >= 0 ? (cells[layout.codeIndex] || '').trim() : '';
  // Numbered Majmui Ziyafat occurrences ("MZ-1"/"MZ2"/"MZ-12"/...) normalize to the plain
  // primary type "MZ" right here, before any of the isPrimaryType/isAqMarker/nikah checks
  // below run, so every one of them keeps treating this row exactly like a bare "MZ" row
  // always has — see MZ_RE's own comment for why the occurrence number is tracked separately.
  let mzOccurrence;
  const mzMatch = MZ_RE.exec(sharaf);
  if (mzMatch) { mzOccurrence = mzMatch[1] ? parseInt(mzMatch[1], 10) : null; sharaf = 'MZ'; }
  // Computed for EVERY row regardless of kind — an on-chance token can land on a row that is
  // ALSO a genuine data/sharaf-open/aq-marker row (the real Kandivali MORNING PDF's own
  // embedded "On", sharing a row with the Sharaf type) or on a row that is otherwise a bare
  // banner/continuation (the real Kandivali EVENING PDF's own separate "On"/"Chance" lines).
  // _groupClassifiedRows propagates it into whichever visit absorbs this row; a bare-banner
  // sighting that never gets absorbed is instead picked up by _attachBareOnChanceBanners
  // after grouping. See ON_CHANCE_TOKENS's own comment for why this is a whole-item exact
  // match, never a substring.
  const onChanceToken = _onChanceTokenFor(row);

  const hasSeqShape  = SEQUENCE_RAW_RE.test(sequenceRaw);
  const isPrimaryType = SHARAF_TYPES.has(sharaf);
  const isAqMarker    = AQ_CONFIRM_MARKER_RE.test(sharaf);

  if (hasSeqShape && isPrimaryType) {
    return { kind: 'data', sequenceRaw, sharaf, mzOccurrence, addressText, codeText, onChanceToken };
  }
  if (hasSeqShape && isAqMarker) {
    // The real Gandhinagar reference PDF's own Sr 01: the merged Sr cell's number can print
    // on the SAME physical row as an A/A1/A2 marker (e.g. Danyal's own row carries both "1"
    // and "A-1") — never itself a competing primary type (see AQ_CONFIRM_MARKER_RE's own
    // comment); _groupClassifiedRows merges it into whichever visit is open, or opens its own
    // standalone one if none is.
    return { kind: 'aq-marker-numbered', sequenceRaw, sharaf, addressText, codeText, onChanceToken };
  }
  const nikahMatch = NIKAH_RE.exec(sharaf);
  if (nikahMatch) {
    // An "N"/"N1"/"N-1"/etc. (Nikah) row — never excluded outright. _groupClassifiedRows
    // associates it with whichever logical sequence is currently open (the common, real-PDF
    // case: Nikah is a row of its own, within a multi-row sequence already opened by a
    // primary-type row elsewhere). If no sequence is open at all, the caller reports it for
    // operator review instead (Phase 8's "Only N, no primary Sharaf" edge case) — this
    // function itself never makes that call, since it sees one row in isolation, not the
    // surrounding group. `nikahNumber` is null for a plain "N" (shown as a bare "Nikah" chip)
    // or the parsed positive integer for a numbered marker (shown as "Nikah <n>") — see
    // _normalizeEntry's own comment for how multiple distinct markers on one visit each get
    // their own chip.
    return { kind: 'nikah', sequenceRaw, sharaf, nikahNumber: nikahMatch[1] ? parseInt(nikahMatch[1], 10) : null, addressText, codeText, onChanceToken };
  }
  if (isPrimaryType) {
    // A recognized primary type with NO sequence number on this specific row — confirmed
    // directly against the real Coimbatore reference PDF: a vertically-merged Sr cell for a
    // multi-row sequence (most commonly one that also includes a Nikah) prints its own number
    // on a DIFFERENT physical row than the primary Sharaf type. This OPENS or continues a
    // logical sequence group (see _groupClassifiedRows) — never a plain itinerary banner,
    // even though its own leading text (a name, often) would otherwise look like one.
    return { kind: 'sharaf-open', sequenceRaw: '', sharaf, mzOccurrence, addressText, codeText, onChanceToken };
  }
  if (isAqMarker) {
    // The real Gandhinagar reference PDF's own Mulla Huzaifa row ("A-2", no number of its
    // own) — the mirror of 'aq-marker-numbered' above, for a marker printed alone.
    return { kind: 'aq-marker-open', sequenceRaw: '', sharaf, addressText, codeText, onChanceToken };
  }
  if (sharaf && !isPrimaryType) {
    return { kind: 'excluded', reason: 'unrecognized-sharaf', sharaf, sequenceRaw, codeText };
  }
  if (hasSeqShape && !sharaf) {
    // A numbered row with no Sharaf value of its own. Per the real reference PDF, this is
    // routinely the row supplying a MULTI-ROW sequence's number (see _groupClassifiedRows,
    // which consumes this to complete an already-open 'sharaf-open' group) — never assumed
    // to be an error here, where no surrounding-group context exists yet.
    return { kind: 'sequence-only', sequenceRaw, sharaf: '', addressText, codeText, onChanceToken };
  }
  // No sequence number and no Sharaf value. If the leading (sequence/sharaf/and anything
  // between them) region is otherwise non-blank, treat it as a section/activity banner —
  // real reference-PDF banners commonly spill text leftward into these columns ("Ziyarat -
  // ...", "Waaz (...)"). A row with NOTHING in that leading region (only later columns like
  // Bs Incharge/Travel Time/Address populated) is an ordinary continuation row for the
  // person above — the common case, intentionally low-noise.
  const leadingText = cells.slice(0, layout.sharafIndex + 1).join(' ').trim();
  if (leadingText) return { kind: 'banner', text: leadingText, ambiguous: _isAmbiguousBanner(leadingText), onChanceToken };
  return { kind: 'continuation', onChanceToken };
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
//
// "QMZ Included Aqeeqa" additionally gives every pending visit a THIRD, independent
// accumulator — `aqMarkers` — for any A/A1/A2 marker encountered while it is open (see
// AQ_CONFIRM_MARKER_RE's own comment for the two real shapes this covers: GROUPED, where the
// visit already has a real primary type, and STANDALONE, where the marker IS the visit).
// An 'aq-marker-numbered'/'aq-marker-open' row NEVER competes with or overwrites the
// pending's own primary type/number — it only ever adds to `aqMarkers` and fills in
// `sequenceRaw` if that is still empty. The one guard this requires: once a pending visit has
// been opened BY a marker alone (no real primary type yet — the standalone case, `aqMarkers`
// non-empty while `sharaf` is still ''), a later, unrelated real-type row must NOT be allowed
// to silently "complete" it as if it were an ordinary number-first visit (see the `sharaf-
// open`/`data` branch's own comment) — that would wrongly attach a real type to what was
// already a self-contained standalone Aqeeqa visit.
function _groupClassifiedRows(classifiedRows) {
  const resolved = [];
  let pending = null;

  function closePending() {
    if (!pending) return;
    const hasType = !!pending.sharaf || pending.aqMarkers.length > 0;
    // "Standing rule: automatic folder name only for an explicit Q/M/Z primary" — a visit
    // whose ONLY recognized content is Nikah and/or numbered-MZ markers (no real primary type
    // at all, `hasType` false, `pending.sharaf` still '') is NOT an unresolvable row anymore:
    // it is a legitimate visit needing the operator's own folder-name CHOICE (see
    // _normalizeEntry's own needsFolderNameChoice comment) — the real Tuesday-evening-
    // Kandivali reference PDF's own Sr 01 (three numbered Nikahs plus one numbered Majmui
    // Ziyafat, no Q/M/Z anywhere in the visit). `pending.mzMarkers` is ALWAYS empty here (an
    // MZ row always sets `pending.sharaf = 'MZ'` the moment it is absorbed — see the
    // 'data'/'sharaf-open' branch below — so a non-empty `mzMarkers` already implies
    // `hasType`); this branch therefore only ever fires for Nikah-only markers in practice,
    // but is written generically against both fields rather than hardcoded to just one.
    const hasNameableMarkers = pending.nikahMarkers.length > 0 || pending.mzMarkers.length > 0;
    if (pending.sequenceRaw && (hasType || hasNameableMarkers)) {
      resolved.push({
        classified: {
          kind: 'data', sequenceRaw: pending.sequenceRaw, sharaf: pending.sharaf,
          aqMarkers: pending.aqMarkers, onChance: pending.onChance,
          addressText: pending.addressText, codeText: pending.codeText,
          nikahMarkers: pending.nikahMarkers, mzMarkers: pending.mzMarkers,
          unnumberedNikahRows: pending.unnumberedNikahRows,
        },
        sourcePage: pending.sourcePage, sourceRow: pending.sourceRow,
      });
    } else if (hasType) {
      resolved.push({ classified: { kind: 'excluded', reason: 'no-sequence-number-in-group', sharaf: pending.sharaf, aqMarkers: pending.aqMarkers, sequenceRaw: '', codeText: pending.codeText }, sourcePage: pending.sourcePage, sourceRow: pending.sourceRow });
    } else if (hasNameableMarkers) {
      // A Nikah (or numbered-MZ) marker that opened its own tentative pending (see the
      // 'nikah' branch below, mirroring the pre-existing aq-marker-open precedent) but never
      // received a Sr number before the group closed — a genuine orphan, reported with the
      // EXACT printed marker text (never the hardcoded literal "N") and codeText, exactly as
      // "A recognized marker whose parent genuinely cannot be determined gets a specific
      // association warning with source details" already required before this feature.
      resolved.push({ classified: { kind: 'excluded', reason: 'nikah-without-primary-sharaf', sharaf: pending.markerSharafForWarning || '', sequenceRaw: '', codeText: pending.codeText }, sourcePage: pending.sourcePage, sourceRow: pending.sourceRow });
    } else {
      // The mirror image of the case above: a bare Sr number that opened its own pending
      // group (see the 'sequence-only' branch below) but never had a type arrive before the
      // group closed — reported for review exactly like any other orphaned number.
      resolved.push({ classified: { kind: 'excluded', reason: 'no-sequence-number', sharaf: '', sequenceRaw: pending.sequenceRaw, codeText: pending.codeText }, sourcePage: pending.sourcePage, sourceRow: pending.sourceRow });
    }
    pending = null;
  }

  function openPending(classified, sourcePage, sourceRow) {
    pending = {
      sharaf: classified.sharaf || '',
      sequenceRaw: classified.sequenceRaw || '',
      aqMarkers: [],
      onChance: false,
      addressText: classified.addressText,
      codeText: classified.codeText,
      // One entry per DISTINCT Nikah marker on this visit — null for a bare "N" (deduped: a
      // second bare "N" row is still just one plain "Nikah" activity, matching the pre-
      // existing single-badge behavior), or the parsed positive integer for a numbered one
      // ("N1"/"N-1"/...). See the 'nikah' branch below for how a row is added to this array.
      nikahMarkers: [],
      // EQI-5 "Revised QMZ Nikah Marker Confirmation Rule" — nikahMarkers above stays one
      // entry per DISTINCT marker, but a repeated bare "N" is no longer silently collapsed:
      // every unnumbered "N" row absorbed into this visit is COUNTED here, so the review can
      // ask the operator how many separate Nikahs those rows represent (never auto-collapsed
      // to one, never auto-expanded to one-per-row).
      unnumberedNikahRows: 0,
      // Mirrors nikahMarkers exactly, for numbered Majmui Ziyafat occurrences (see MZ_RE's own
      // comment) — populated by the 'data'/'sharaf-open' branch below whenever the absorbed
      // row's own (already-normalized) sharaf is 'MZ'.
      mzMarkers: [],
      // Set ONLY when this pending was opened by a bare Nikah marker row with no type and no
      // number yet (see the 'nikah' branch below) — the exact printed marker text (e.g.
      // "N-1"), kept purely so closePending() can still name it precisely if this pending
      // closes having never received either. Left null for every other way a pending opens.
      markerSharafForWarning: null,
      sourcePage, sourceRow,
    };
  }

  // Shared by every branch below — an on-chance token sighted on ANY row that ends up
  // absorbed into a visit (embedded case) marks the whole visit, regardless of which
  // physical row within it carried the token.
  function absorbOnChance(classified) {
    if (pending && classified.onChanceToken) pending.onChance = true;
  }

  // Mirrors absorbOnChance — records a numbered Majmui Ziyafat occurrence onto the currently
  // open pending (see MZ_RE's own comment). `classified.sharaf` is already normalized to the
  // plain 'MZ' type by this point (done once, at the very top of _classifyRow), so this check
  // is a simple equality test, not a second regex.
  function absorbMz(classified) {
    if (pending && classified.sharaf === 'MZ' && !pending.mzMarkers.includes(classified.mzOccurrence)) {
      pending.mzMarkers.push(classified.mzOccurrence);
    }
  }

  for (const rec of classifiedRows) {
    const { classified, sourcePage, sourceRow } = rec;

    if (classified.kind === 'data' || classified.kind === 'sharaf-open') {
      // Merge into the still-open pending group ONLY while it has no number of its own yet,
      // the type matches, AND it was not opened by a marker alone (see this function's own
      // header comment for why a standalone-Aqeeqa pending must never silently absorb an
      // unrelated real type) — once a group has its number, it is a fully resolved, CLOSED
      // unit in every way that matters here, and the next primary-type row always starts a
      // brand new group even if its type happens to be the same letter (two consecutive real
      // sequences are routinely both e.g. "Z" — confirmed directly: sequences 2 and 3 in the
      // Coimbatore reference PDF are both Z, immediately adjacent, each with its own Nikah).
      if (pending && !pending.sequenceRaw && pending.sharaf && pending.sharaf === classified.sharaf) {
        if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
        if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
        if (classified.sequenceRaw) pending.sequenceRaw = classified.sequenceRaw;
        absorbOnChance(classified);
        absorbMz(classified);
      } else if (pending && pending.sequenceRaw && !pending.sharaf && pending.aqMarkers.length === 0 && classified.kind === 'sharaf-open') {
        // The number-first case: a still-open, typeless group (it already has its Sr number,
        // just not yet a type) receiving its type. Excludes a marker-opened pending (see
        // this function's own header comment) by requiring `aqMarkers.length === 0`. Also the
        // real Tuesday-evening-Kandivali reference PDF's own Sr 01 shape: a bare number row
        // (opened by the 'sequence-only' branch below, or by a Nikah marker row arriving
        // FIRST — see the 'nikah' branch's own comment) later receiving its numbered-MZ type.
        if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
        if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
        pending.sharaf = classified.sharaf;
        absorbOnChance(classified);
        absorbMz(classified);
      } else {
        closePending(); // a resolved, a differently-typed, a marker-only, or an absent pending group never silently merges
        openPending(classified, sourcePage, sourceRow);
        absorbOnChance(classified);
        absorbMz(classified);
      }
      if (classified.kind === 'data') closePending(); // number + type together — self-contained, closes immediately
      continue;
    }

    if (classified.kind === 'aq-marker-numbered' || classified.kind === 'aq-marker-open') {
      // An A/A1/A2 marker is ALWAYS an annotation on whichever visit is currently open — the
      // real Gandhinagar reference PDF's own Sr 01: a primary "Q" opens the visit, then
      // "A-1" (carrying the visit's own number, if the pending doesn't have it yet) and
      // "A-2" (bare) both merge into the SAME still-open visit as additional markers, never
      // as competing primary types and never closing/reopening anything. With no visit open
      // at all, the marker IS the whole visit on its own (the standalone case — e.g. "Sequence
      // 07 has Sharaf 'A-2'"), opened here exactly like any other first row of a group — but
      // `openPending()` itself is a generic helper that would otherwise copy the MARKER text
      // into `pending.sharaf` (as if it were a real primary type, since it only ever expects
      // a 'data'/'sharaf-open'/'sequence-only' row); cleared back to '' immediately so a
      // standalone marker visit never looks like it already has a primary type.
      if (pending && pending.sequenceRaw && classified.kind === 'aq-marker-numbered') {
        // This marker carries its OWN Sr number, different from whatever is already pending
        // (which already has its own number too — an 'aq-marker-open'/'sharaf-open' marker
        // never does) — unambiguously a NEW, separate visit, never silently merged into the
        // old one (which is closed/resolved here first, exactly like any other primary-type
        // row would do in the branch above).
        closePending();
      }
      if (!pending) { openPending(classified, sourcePage, sourceRow); pending.sharaf = ''; }
      if (classified.sequenceRaw && !pending.sequenceRaw) pending.sequenceRaw = classified.sequenceRaw;
      pending.aqMarkers.push(classified.sharaf);
      if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
      if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
      absorbOnChance(classified);
      continue;
    }

    if (classified.kind === 'sequence-only') {
      if (pending && !pending.sequenceRaw) { pending.sequenceRaw = classified.sequenceRaw; absorbOnChance(classified); continue; }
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
      absorbOnChance(classified);
      continue;
    }

    if (classified.kind === 'nikah') {
      // With no visit open at all, a Nikah marker now opens its OWN tentative pending — the
      // mirror image of 'aq-marker-open'/'aq-marker-numbered' just above (same reasoning: a
      // marker that happens to print BEFORE the row that would otherwise open its visit must
      // not be discarded on sight). Confirmed directly against the real Tuesday-evening-
      // Kandivali reference PDF's own Sr 01: its merged cell's own two N rows ("N-1"/"N-2")
      // print FIRST, before even the bare Sr-number row that supplies "1" — the OLD design
      // excluded both immediately, since nothing was open yet when they were seen. Pending
      // still has NO primary type at this point (`pending.sharaf` stays '' — see
      // openPending()'s own comment for `markerSharafForWarning`) — a REAL type/number
      // arriving later (via the 'data'/'sharaf-open'/'sequence-only' branches above) still
      // completes it exactly as before; closePending() itself now also recognizes a
      // Nikah/numbered-MZ-only group as a legitimately resolvable visit (see its own comment)
      // rather than always requiring `pending.sharaf` to be set — the genuinely orphaned case
      // (closes with no number AND no type/markers to attach it to anything) still reports
      // the SAME specific "nikah-without-primary-sharaf" warning as before, via
      // `markerSharafForWarning`.
      if (!pending) { openPending(classified, sourcePage, sourceRow); pending.sharaf = ''; }
      if (!pending.sharaf && !pending.markerSharafForWarning) pending.markerSharafForWarning = classified.sharaf;
      if (!pending.nikahMarkers.includes(classified.nikahNumber)) pending.nikahMarkers.push(classified.nikahNumber);
      if (classified.nikahNumber == null) pending.unnumberedNikahRows += 1;
      if (classified.addressText && !pending.addressText) pending.addressText = classified.addressText;
      if (classified.codeText && !pending.codeText) pending.codeText = classified.codeText;
      absorbOnChance(classified);
      continue;
    }

    // banner / continuation / excluded(unrecognized-sharaf) — untouched passthrough EXCEPT
    // for an on-chance token (the real Kandivali EVENING PDF's own bare "On"/"Chance" banner
    // rows, never otherwise part of a visit) — still absorbed into whatever visit is
    // currently open, so a bare-banner sighting adjacent to an ALREADY-open/merging visit is
    // not left for the separate post-grouping pass (_attachBareOnChanceBanners) to guess at;
    // that pass only needs to handle a sighting with NO visit open at the moment it occurs.
    absorbOnChance(classified);
    resolved.push({ classified, sourcePage, sourceRow });
  }
  closePending();
  return resolved;
}

// Second-pass companion to _groupClassifiedRows, for the one on-chance shape that function's
// own absorbOnChance() cannot see: a bare "On"/"Chance"/"OC" banner row with NO visit open at
// the moment it occurs (the real Kandivali EVENING PDF's own layout — "On" prints on the row
// BEFORE a fully self-contained, already-closed numbered stop). Walks the page's own resolved
// records once, in document order; for each unconsumed on-chance banner, looks at the
// single NEAREST resolved 'data' record on either side (skipping only 'continuation' records,
// which carry no evidence either way) and marks it onChance — "oc" alone is sufficient on
// either side; "on" requires a later "chance" on the other side (or vice versa), the one
// pairing rule a single linear scan cannot get backwards-compatible for free. Never crosses
// a 'banner' (a real section boundary or itinerary note) or 'excluded' record — those mark
// the edge of what "adjacent" means here, so an annotation is never misattributed across an
// unrelated gap.
function _attachBareOnChanceBanners(pageClassified) {
  for (let i = 0; i < pageClassified.length; i++) {
    const rec = pageClassified[i];
    if (rec.classified.kind !== 'banner' || !rec.classified.onChanceToken) continue;
    const token = rec.classified.onChanceToken;

    const nextData = (from, dir) => {
      for (let j = from; j >= 0 && j < pageClassified.length; j += dir) {
        const k = pageClassified[j].classified.kind;
        if (k === 'continuation') continue;
        if (k === 'data') return pageClassified[j];
        return null; // a banner/excluded/nikah/etc. in between — not genuinely adjacent
      }
      return null;
    };

    if (token === 'oc') {
      const after = nextData(i + 1, 1);
      const before = nextData(i - 1, -1);
      if (after) after.classified.onChance = true;
      else if (before) before.classified.onChance = true;
      continue;
    }
    if (token === 'on') {
      const after = nextData(i + 1, 1);
      if (!after) continue;
      // "On" must be followed (immediately after the data row itself) by a matching "Chance"
      // banner — never marks the row conditional from "On" alone (see ON_CHANCE_TOKENS's own
      // comment: the phrase, not either word alone, is the real signal).
      const afterIdx = pageClassified.indexOf(after);
      let chanceAfter = false;
      for (let j = afterIdx + 1; j < pageClassified.length; j++) {
        const k = pageClassified[j].classified.kind;
        if (k === 'continuation') continue;
        chanceAfter = (k === 'banner' && pageClassified[j].classified.onChanceToken === 'chance');
        break;
      }
      if (chanceAfter) after.classified.onChance = true;
      continue;
    }
    if (token === 'chance') {
      const before = nextData(i - 1, -1);
      if (!before) continue;
      const beforeIdx = pageClassified.indexOf(before);
      let onBefore = false;
      for (let j = beforeIdx - 1; j >= 0; j--) {
        const k = pageClassified[j].classified.kind;
        if (k === 'continuation') continue;
        if (k === 'banner' && pageClassified[j].classified.onChanceToken === 'on') onBefore = true;
        break;
      }
      if (onBefore) before.classified.onChance = true;
      continue;
    }
  }
  return pageClassified;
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
// "QMZ Included Aqeeqa" — a resolved visit's `dataRow.sharaf` is either a real primary type
// (GROUPED: the visit also carries one or more AQ markers as an addition — e.g. the real
// Gandhinagar reference PDF's own Sr 01, "Q" plus "A-1"/"A-2") or empty (STANDALONE: the
// visit's ONLY content is one or more AQ markers themselves — e.g. "Sequence 07 has Sharaf
// 'A-2'"). Either way `dataRow.aqMarkers` (never both empty and needing confirmation) is what
// decides `needsAqConfirmation`; an explicit "AQ" already printed as the primary type, with
// no markers at all, is unaffected (aqMarkers.length === 0 for it, same as any ordinary
// Q/M/Z/MZ/O entry). The two outcomes genuinely differ, and the renderer's own review UI
// needs to tell them apart (see `isGroupedAq` below):
//   - GROUPED:     confirming appends "-AQ" to the real primary code ("01Q" -> "01Q-AQ");
//                  declining leaves the primary code itself eligible ("01Q").
//   - STANDALONE:  confirming makes the whole code "AQ" ("07" -> "07AQ"); declining excludes
//                  the entry entirely (no folder at all) — there is no primary code to fall
//                  back to.
// `entry.folderName` always shows the CONFIRMED candidate (what an explicit "Yes" would
// create) — the renderer gates everything else (default selection, Select All, preview,
// creation) on `needsAqConfirmation` until the operator actually decides, exactly as the
// standalone-only version of this feature already did.
// "Standing rule: automatic folder name only for an explicit Q/M/Z primary" — confirmed
// directly: an operator must explicitly choose the folder name for every OTHER visit shape,
// even a single-option one (e.g. a lone "MZ-1" visit still requires confirming "07MZ" — never
// silently applied just because it is the only sensible choice). Q/M/Z alone are "default" in
// the sense this module's very first (pre-"QMZ Sequence Enhancements") design already treated
// every recognized Sharaf as automatic; every type ADDED since then (MZ, O, AQ) — plus Nikah,
// newly nameable on its own — now requires the operator's own action before a folder exists.
const DEFAULT_AUTO_TYPES = new Set(['Q', 'M', 'Z']);

// Human-readable labels for each folder-name-CHOICE candidate — deliberately separate from
// qmzService.js's own LETTER_TYPE (which also covers Q/M/Z and the "-AQ"/aqeeqaIncluded
// suffix mechanism this module's choice options never use) so a future change to one can
// never silently affect the other's wording.
const FOLDER_NAME_CHOICE_LABELS = { O: 'Olda', AQ: 'Aqeeqa', MZ: 'Majmui Ziyafat', N: 'Nikah' };

// ── EQI-5 "Revised QMZ Nikah Marker Confirmation Rule" ───────────────────────────────────
// Supersedes the earlier rule that collapsed repeated unnumbered "N" markers into one chip.
//   - one bare "N" (and no numbered marker)  -> one "Nikah" chip, no question asked;
//   - two or more bare "N" rows, no numbered -> ask: how many separate Nikahs (1..rows);
//   - numbered markers only (N1/N-1/N2/...)  -> each keeps its own numbered chip, no question;
//   - numbered + one or more bare "N" rows   -> ask: how many ADDITIONAL Nikahs the bare rows
//     represent (0 = they duplicate an already-numbered Nikah, up to the bare row count).
// The answer only ever changes the CHIPS shown and the Nikah count recorded for the
// sequence — never the sequence folder itself (every Nikah of one visit stays under that
// visit's single sequence folder). Older parses without the row count fall back to the
// distinct-marker count, i.e. the earlier behaviour.
function _unnumberedNikahRows(dataRow) {
  const markers = dataRow.nikahMarkers || [];
  if (Number.isInteger(dataRow.unnumberedNikahRows)) return dataRow.unnumberedNikahRows;
  return markers.includes(null) ? 1 : 0;
}

function _nikahConfirmationFor(dataRow) {
  const numbered = (dataRow.nikahMarkers || []).filter(n => n != null).sort((a, b) => a - b);
  const bare = _unnumberedNikahRows(dataRow);
  if (bare === 0) return null;
  if (numbered.length === 0) {
    if (bare === 1) return null;
    return { mode: 'unnumbered', unnumberedRows: bare, numbered, minCount: 1, maxCount: bare };
  }
  return { mode: 'mixed', unnumberedRows: bare, numbered, minCount: 0, maxCount: bare };
}

// Chip labels for a confirmed count: see nikahChipLabels in renderer/qmzSequenceFormat.js
// (shared with the renderer so review and tests use the same definition).

function _normalizeEntry(dataRow, sourcePage, sourceRow) {
  const parsedSeq = _parseSequenceRaw(dataRow.sequenceRaw);
  if (!parsedSeq) {
    return { entry: null, warning: { sourcePage, sourceRow, reason: 'malformed-sequence-number', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf } };
  }
  const aqMarkers = dataRow.aqMarkers || [];
  const nikahMarkers = dataRow.nikahMarkers || [];
  const mzMarkers = dataRow.mzMarkers || [];
  const isGroupedAq = !!dataRow.sharaf && aqMarkers.length > 0;
  const isStandaloneAq = !dataRow.sharaf && aqMarkers.length > 0;
  // A grouped or standalone AQ visit's own confirm/decline action ALREADY produces the exact
  // final folder name in one single operator action ("where an existing confirmation already
  // names the exact folder, let that single action satisfy the [standing] rule") — never a
  // second, separate folder-name-choice prompt on top of it, regardless of which base primary
  // (Q/M/Z/O) the grouped case happens to carry.
  const needsAqConfirmation = isGroupedAq || isStandaloneAq;
  const hasDefaultPrimary = DEFAULT_AUTO_TYPES.has(dataRow.sharaf);

  const commonFields = {
    sequence: parsedSeq.suffix ? `${parsedSeq.number}${parsedSeq.suffix}` : String(parsedSeq.number),
    sourcePage, sourceRow,
    // Nikah is additional information about this sequence, never part of its folder code on
    // a visit that already has a real Q/M/Z (or AQ-confirmed) primary — `nikahMarkers` is one
    // entry per DISTINCT marker (null for a bare "N", a positive integer for a numbered one —
    // e.g. [null] for a single plain Nikah, [1, 2] for "N-1" and "N-2" on the same visit) so
    // the renderer can show one chip per marker ("Nikah" / "Nikah 1" / "Nikah 2"); `nikahCount`/
    // `hasNikah` stay derived from it for every existing caller that only needs the total.
    // `nikahCount` is null while the operator still has to confirm the multiplicity (see
    // _nikahConfirmationFor) — no caller may treat an unresolved visit as having a final count.
    nikahMarkers, nikahCount: _nikahConfirmationFor(dataRow) ? null : nikahMarkers.length, hasNikah: nikahMarkers.length > 0,
    // Mirrors nikahMarkers exactly, for numbered Majmui Ziyafat occurrences — see MZ_RE's own
    // comment. Present on EVERY entry (not just ones needing a folder-name choice) so a
    // Q/M/Z-primary visit that somehow also carries an MZ marker still shows its chip,
    // mirroring Nikah's own unconditional precedent.
    mzMarkers, mzCount: mzMarkers.length, hasMz: mzMarkers.length > 0,
    // EQI-5 revised Nikah rule — see _nikahConfirmationFor. `nikahConfirmation` is null when
    // the PDF alone already determines the Nikah chips; otherwise the review must ask.
    unnumberedNikahRows: _unnumberedNikahRows(dataRow),
    nikahConfirmation: _nikahConfirmationFor(dataRow),
    onChance: !!dataRow.onChance,
    warnings: [],
  };

  if (!hasDefaultPrimary && !needsAqConfirmation) {
    // Generalized folder-name-CHOICE path — see this function's own DEFAULT_AUTO_TYPES
    // comment. Builds the ordered set of candidate types actually present on this visit: at
    // most one of O/AQ/MZ (dataRow.sharaf already resolved to exactly one of those, or ''),
    // plus "N" whenever Nikah markers are present with no real primary at all. Exactly two
    // candidates additionally offer their hyphenated combination (the real Tuesday-evening-
    // Kandivali reference PDF's own Sr 01 acceptance case: "MZ"/"N"/"MZ-N") — three or more
    // simultaneous candidates have no evidenced combined form in this product and are offered
    // only individually, a deliberately conservative fallback rather than guessing a shape
    // nothing has confirmed.
    const candidates = [];
    if (FOLDER_NAME_CHOICE_LABELS[dataRow.sharaf]) candidates.push({ key: dataRow.sharaf, label: FOLDER_NAME_CHOICE_LABELS[dataRow.sharaf] });
    if (nikahMarkers.length > 0) candidates.push({ key: 'N', label: FOLDER_NAME_CHOICE_LABELS.N });
    if (candidates.length === 0) {
      // Nothing recognizable at all attached to this Sr (should not normally occur —
      // _groupClassifiedRows only ever resolves a 'data' record once it has SOME type or
      // marker — but never silently guessed if it somehow does).
      return { entry: null, warning: { sourcePage, sourceRow, reason: 'sharaf-undetermined', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf } };
    }
    const optionSpecs = candidates.map(c => ({ key: c.key, label: c.label, letters: c.key }));
    if (candidates.length === 2) {
      optionSpecs.push({ key: `${candidates[0].key}-${candidates[1].key}`, label: `${candidates[0].label} and ${candidates[1].label}`, letters: `${candidates[0].key}-${candidates[1].key}` });
    }
    const folderNameOptions = [];
    for (const opt of optionSpecs) {
      const code = formatCode(parsedSeq.number, opt.letters, parsedSeq.suffix, false);
      const parsed = parseCode(code); // round-trip through the real model — never offer a choice createSequence() would reject
      if (parsed) folderNameOptions.push({ key: opt.key, label: opt.label, letters: opt.letters, folderName: code });
    }
    if (folderNameOptions.length === 0) {
      return { entry: null, warning: { sourcePage, sourceRow, reason: 'rejected-by-sequence-model', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf } };
    }
    return {
      entry: {
        ...commonFields,
        number: parsedSeq.number,
        suffix: parsedSeq.suffix,
        letter: null,
        type: null,
        folderName: null, // no automatic name — the operator has not chosen yet
        needsFolderNameChoice: true,
        folderNameOptions,
      },
      warning: null,
    };
  }

  // "QMZ Included Aqeeqa" — a resolved visit's `dataRow.sharaf` is either a real primary type
  // (GROUPED: the visit also carries one or more AQ markers as an addition — e.g. the real
  // Gandhinagar reference PDF's own Sr 01, "Q" plus "A-1"/"A-2") or empty (STANDALONE: the
  // visit's ONLY content is one or more AQ markers themselves — e.g. "Sequence 07 has Sharaf
  // 'A-2'"). Either way `dataRow.aqMarkers` (never both empty and needing confirmation) is what
  // decides `needsAqConfirmation`; an explicit "AQ" already printed as the primary type, with
  // no markers at all, is unaffected (aqMarkers.length === 0 for it — that shape instead takes
  // the folder-name-CHOICE path above, per the standing rule). The two outcomes genuinely
  // differ, and the renderer's own review UI needs to tell them apart (see `isGroupedAq`
  // below):
  //   - GROUPED:     confirming appends "-AQ" to the real primary code ("01Q" -> "01Q-AQ");
  //                  declining leaves the primary code itself eligible ("01Q").
  //   - STANDALONE:  confirming makes the whole code "AQ" ("07" -> "07AQ"); declining excludes
  //                  the entry entirely (no folder at all) — there is no primary code to fall
  //                  back to.
  // `entry.folderName` always shows the CONFIRMED candidate (what an explicit "Yes" would
  // create) — the renderer gates everything else (default selection, Select All, preview,
  // creation) on `needsAqConfirmation` until the operator actually decides, exactly as the
  // standalone-only version of this feature already did.
  const baseLetter = isStandaloneAq ? 'AQ' : dataRow.sharaf;

  const declinedCode = formatCode(parsedSeq.number, baseLetter, parsedSeq.suffix, false);
  const declinedParsed = parseCode(declinedCode); // round-trip through the real model — the single source of truth for validity
  if (!declinedParsed) {
    return { entry: null, warning: { sourcePage, sourceRow, reason: 'rejected-by-sequence-model', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf, attemptedFolderName: declinedCode } };
  }
  // GROUPED confirming appends "-AQ" to the real primary code; STANDALONE confirming is
  // already fully expressed by baseLetter='AQ' alone (never a redundant "AQ-AQ" — see
  // formatCode's own guard against that combination).
  const confirmedCode = isGroupedAq ? formatCode(parsedSeq.number, baseLetter, parsedSeq.suffix, true) : declinedCode;
  const folderName = needsAqConfirmation ? confirmedCode : declinedCode;
  const reparsed = needsAqConfirmation ? parseCode(confirmedCode) : declinedParsed;
  if (!reparsed) {
    return { entry: null, warning: { sourcePage, sourceRow, reason: 'rejected-by-sequence-model', sequenceRaw: dataRow.sequenceRaw, sharaf: dataRow.sharaf, attemptedFolderName: confirmedCode } };
  }

  return {
    entry: {
      ...commonFields,
      number: declinedParsed.number,
      suffix: declinedParsed.suffix,
      letter: declinedParsed.letter,
      type: declinedParsed.type || letterToType(declinedParsed.letter),
      folderName,
      ...(needsAqConfirmation ? {
        needsAqConfirmation: true,
        isGroupedAq,
        sourceMarkers: aqMarkers,
        declinedFolderName: isGroupedAq ? declinedCode : null, // standalone decline has no fallback code — it is excluded entirely
      } : {}),
    },
    warning: null,
  };
}

// ── Section (city) detection ──────────────────────────────────────────────────────────────

/**
 * Partitions a document-ordered list of classified rows into sections, using (in order of
 * authority): a change in the Code-column's city prefix; failing that, a change in the
 * Address-column's city token; a ROUTE-HEADING banner (see _matchRouteHeading's own comment —
 * "<City> MORNING ..." or "... - <City> - Evening Route") is the single highest-confidence
 * LABEL signal and, once seen for a section, can never be overridden by a later unrelated
 * bare banner within that same section; a plain bare/short banner is the weaker fallback
 * label used only when no route-heading was ever seen; a sequence-number reset is recorded
 * only as supporting corroboration in a section's evidence, never as the sole reason to
 * split. A single-city document (no prefix/address change at all) correctly yields exactly
 * one section. This function never assigns a row to a section with unjustified confidence —
 * see each section's own `cityConfidence`.
 *
 * "Fetch the correct city for every PDF section" — confirmed directly against the real
 * Gandhinagar reference PDF: a "Same" (building-grouping) annotation sits, in document
 * order, between that section's own genuine route-heading banner ("Gandhinagar MORNING...")
 * and the first row that actually opens the section — the OLD design let whichever bare
 * banner was seen LAST before a section opened win, silently overwriting the real city with
 * "Same". Tracking the route-heading and generic-fallback labels as two SEPARATE,
 * independently-overwritable slots (only ever combined at the moment a section is finally
 * created) fixes this generically — never a blocklist of specific banner words (a blocklist
 * would still let some OTHER unrelated annotation win next time; see this feature's own
 * instruction) — while leaving every already-passing synthetic fixture with no day-period
 * wording at all (e.g. a plain "TestCityB" banner) exactly as well served by the fallback.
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
  let lastPrefix = null, lastAddressCity = null, pendingRouteHeadingLabel = null, pendingGenericLabel = null, prevNumber = null;

  const startSection = () => {
    current = {
      entries: [], excludedRows: [], prefixes: new Set(), addressCities: new Map(),
      bannerLabel: pendingRouteHeadingLabel || pendingGenericLabel, numberResetAt: null,
    };
    sections.push(current);
    pendingRouteHeadingLabel = null;
    pendingGenericLabel = null;
  };

  for (const rec of rowRecords) {
    if (rec.row.kind === 'banner') {
      // An ambiguous banner (see _isAmbiguousBanner) is reported to the operator instead of
      // being silently absorbed as a label or dropped — it may be a real numbered row this
      // module's own checks still failed to recognize on some PDF layout not yet seen.
      if (rec.row.ambiguous) {
        if (!current) startSection();
        current.excludedRows.push({ sourcePage: rec.sourcePage, sourceRow: rec.sourceRow, reason: 'ambiguous-banner', text: rec.row.text });
      } else if (rec.row.onChanceToken) {
        // "On"/"Chance"/"OC" is never a city-label candidate, bare or otherwise — it is pure
        // occurrence annotation (see _attachBareOnChanceBanners, which already consumed it
        // for that purpose before this function ever sees it).
      } else {
        const routeHeadingCity = rec.row.routeHeading ? rec.row.text : _matchRouteHeading(rec.row.text);
        if (routeHeadingCity) {
          pendingRouteHeadingLabel = routeHeadingCity; // highest-confidence — never overwritten by a later generic banner (see this function's own header comment)
        } else if (isBareBannerLabel(rec.row.text)) {
          pendingGenericLabel = rec.row.text;
        }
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
      // "Identify the exact row behind every warning" — page/codeText carried through so the
      // renderer can show a specific, actionable line (not just a reason+count) for each
      // affected row; nearSrBefore/nearSrAfter are filled in below, once this section's own
      // entries are fully known.
      current.excludedRows.push({ sourcePage: rec.sourcePage, sourceRow: rec.sourceRow, reason: rec.row.reason, sharaf: rec.row.sharaf, sequenceRaw: rec.row.sequenceRaw, codeText: rec.row.codeText || null });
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

    // Duplicate folderName detection WITHIN this section only — never across sections. A
    // folder-name-CHOICE entry has `folderName: null` until the operator picks one (see
    // _normalizeEntry's own needsFolderNameChoice comment) — skipped here so two or more such
    // unresolved entries are never themselves flagged as duplicates of each other.
    const byFolder = new Map();
    for (const e of s.entries) { if (e.folderName == null) continue; byFolder.set(e.folderName, [...(byFolder.get(e.folderName) || []), e.sourceRow]); }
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

    // "Identify the exact row behind every warning" / "Use nearby printed sequence numbers
    // as context when helpful" — for each excluded row, the nearest genuinely-resolved entry
    // immediately before and after it IN DOCUMENT ORDER (s.entries is already built in that
    // order), giving the operator the same "between Sr X and Sr Y" context a human reading
    // the source PDF would use, without ever inventing a Sr for the excluded row itself.
    const excludedRowsWithContext = s.excludedRows.map((row) => {
      let nearSrBefore = null, nearSrAfter = null;
      for (const e of s.entries) {
        if (e.sourceRow < row.sourceRow) nearSrBefore = e.number;
        else if (e.sourceRow > row.sourceRow && nearSrAfter === null) nearSrAfter = e.number;
      }
      return { ...row, nearSrBefore, nearSrAfter };
    });

    return {
      id: `section-${idx + 1}`,
      cityLabel,
      cityConfidence,
      cityEvidence: { codePrefix: codePrefixLabel, addressCity: topAddressCity, bannerText: s.bannerLabel || null, numberResetAt: s.numberResetAt },
      entries: s.entries,
      excludedRows: excludedRowsWithContext,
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
      // "Fetch the correct city for every PDF section" — a route-heading title line (see
      // _matchRouteHeading's own comment) is checked FIRST, independent of whether a header
      // has been located yet: confirmed directly against the real Kandivali EVENING PDF, the
      // title line always precedes that page's own header, so the original design's "nothing
      // seen before the first header is ever classified at all" rule silently discarded this
      // evidence entirely on every page of that document. Pushed into segmentBatch (not
      // straight into pageClassified) so its position in the eventual, correctly-ordered
      // output is exactly where it occurred in the source document, regardless of whatever
      // else is still accumulating in the batch. Never also a header or a data/Sharaf row —
      // confirmed directly against all three real reference PDFs' own title lines, none of
      // which contain a Sr-shaped leading token or a "Sharaf" cell.
      const routeHeadingCity = _matchRouteHeading(rows[r].items.map(it => it.str).join(' ').trim());
      if (routeHeadingCity) {
        globalRowIndex++;
        segmentBatch.push({ classified: { kind: 'banner', text: routeHeadingCity, routeHeading: true, ambiguous: false, onChanceToken: null }, sourcePage: p, sourceRow: globalRowIndex });
        continue;
      }
      const rowLayout = _locateColumns([rows[r]]);
      if (rowLayout) {
        pageClassified.push(..._attachBareOnChanceBanners(_groupClassifiedRows(segmentBatch)));
        segmentBatch = [];
        layout = rowLayout; // this table segment's own columns, from here until the next header (or page end)
        continue; // the header row itself is never classified as data
      }
      if (!layout) continue; // no header seen yet anywhere in the document, and not a route-heading row either — nothing to classify until one is
      globalRowIndex++;
      const cells = _bucketRow(rows[r], layout.columns);
      segmentBatch.push({ classified: _classifyRow(rows[r], cells, layout), sourcePage: p, sourceRow: globalRowIndex });
    }
    pageClassified.push(..._attachBareOnChanceBanners(_groupClassifiedRows(segmentBatch)));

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
  _attachBareOnChanceBanners,
  _detectSections,
  _normalizeEntry,
  _nikahConfirmationFor,
  _matchRouteHeading,
};

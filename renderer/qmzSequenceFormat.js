'use strict';

// The ONE definition of what a QMZ sequence CODE string looks like syntactically — shared by
// main/qmzService.js (the authoritative creation/parsing/scanning logic) and
// renderer/commandManager.js (the Logitech MX Creative Console command-shape pre-check), so
// the two can never drift the way they already had: commandManager.js's own independently
// copied regex (/^\d{2}[QMZ]$/) kept rejecting "05aMZ"/"06MZ" even after Stage 1 of
// "PDF-Assisted QMZ Workspace Folder Generation" added lowercase-suffix and combined-MZ
// support to qmzService.js's own SEQ_RE — a real MX Console regression, found and fixed in
// Stage 5's independent review. Dual-exported (CJS module.exports for main.js/
// qmzService.js's own require(), window.QmzSequenceFormat for the renderer's own <script>-tag
// load) using the exact pattern renderer/pathUtils.js and
// renderer/photographerSequenceUtils.js already established for this same main/renderer
// sharing problem.
//
// Wrapped in an IIFE (no top-level let/const) for the same reason those two files are — safe
// to load more than once in the same JS realm, so a classic-script renderer reload never
// throws "already declared".
(function () {
  // Sequence code shape: 2 zero-padded digits, an optional single lowercase alphabetic suffix
  // (a slot split across multiple honorees — e.g. a single numbered appointment subdivided
  // into "5a"/"5b"), then the QMZ type letter — Q/M/Z/O, or a combined/two-letter type
  // (MZ/AQ). See qmzService.js's own SEQ_RE comment (its former definition site, before this
  // extraction) for the full rationale. "QMZ Sequence Enhancements" added O (Olda) and AQ
  // (Aqeeqa) to the original Q/M/Z/MZ set — the two-letter alternatives are listed first
  // purely for readability (matching the existing MZ convention); neither ordering nor
  // alternative shares a leading character that would make the other prefix-match first, so
  // this is not a correctness concern.
  // "QMZ Included Aqeeqa" — a 4th, optional trailing group for a primary Qadam/Majlis/
  // Ziyafat/Majmui-Ziyafat/Olda visit that ALSO includes a confirmed Aqeeqa event (e.g. a
  // Gandhinagar-style Sr printing a primary "Q" plus "A-1"/"A-2" markers within the SAME
  // visit — see main/qmzProgramPdfParser.js's own AQ-grouping comment). Appended with a
  // literal hyphen, never a second un-separated letter run, so "01Q-AQ" stays unambiguous
  // from a combined two-letter PRIMARY type like "05aMZ". Never valid on an explicit AQ
  // primary type itself ("01AQ-AQ" is nonsensical — would mean "Aqeeqa that also includes
  // Aqeeqa") — SEQ_RE's own shape does not reject that combination (a single regex cannot
  // express "this group excludes that alternative" cleanly); qmzService.js's parseCode()
  // is the authoritative place that rejects it, exactly like it already is for every other
  // semantic (not just shape) rule this module doesn't itself enforce.
  //
  // "Standing rule: automatic folder name only for an explicit Q/M/Z primary" added two more
  // PRIMARY-type alternatives, both operator-CHOSEN (never auto-applied) by the PDF review
  // workflow's own "which folder name should be used" question — see
  // main/qmzProgramPdfParser.js's own needsFolderNameChoice comment:
  //   - "N" — a visit whose ONLY recognized content is one or more Nikah markers (no real
  //     Q/M/Z/O/AQ primary at all), the operator chooses to name the folder after Nikah alone
  //     (e.g. "01N"). Distinct from the ordinary case where Nikah is just an ADDITIONAL chip
  //     on a visit that already has a real Q/M/Z primary — there, Nikah never changes the
  //     folder name at all (unchanged, pre-existing behavior).
  //   - "MZ-N" — the SAME visit also carries one or more numbered Majmui Ziyafat markers, and
  //     the operator chooses to name the folder after BOTH (e.g. "01MZ-N" — the real Tuesday-
  //     evening-Kandivali reference PDF's own Sr 01 acceptance case: N-1/N-2/N-3 and MZ-1,
  //     with no other primary type anywhere in the visit). Listed as its own literal
  //     alternative (not reusing the "-AQ" trailing-group mechanism above) because it means
  //     something different — a CHOSEN compound name, not an additive "also includes" marker
  //     — and because "MZ-N-AQ" (combining both mechanisms) is not a combination any evidenced
  //     real visit needs; qmzProgramPdfParser.js's own folder-name-choice logic never offers
  //     that combination. Listed before plain "MZ" in the alternation purely so a future
  //     reader scanning top-to-bottom sees the longer, more specific form first — current
  //     alternation order (bare "MZ" already precedes "AQ"/"Q"/etc.) means this placement
  //     doesn't actually change which alternative wins for any input: "MZ-N" and "MZ" differ
  //     from their very first character after "MZ" (a literal hyphen vs. end-of-type), so a
  //     regex engine's natural left-to-right alternation already tries the right one for any
  //     given input — verified directly against both "01MZ" and "01MZ-N" round-tripping
  //     through isValidSequenceCode() correctly.
  const SEQ_RE = /^(\d{2})([a-z]?)(MZ-N|MZ|AQ|Q|M|Z|O|N)(-AQ)?$/;

  function isValidSequenceCode(code) {
    return typeof code === 'string' && SEQ_RE.test(code);
  }

  // The SINGLE source of truth for per-letter numeric ceilings, shared by
  // main/qmzService.js (via require) and renderer/renderer.js (via window.QmzSequenceFormat)
  // so the renderer's own pre-flight range checks can never drift from the authoritative
  // server-side rule the way three now-fixed hardcoded "52" literals in renderer.js
  // previously did. Q/M/Z's specific ceilings (50/51/52) predate this feature and have no
  // discoverable rationale (see qmzService.js's own comment on this same constant) — left
  // completely untouched. MZ, O, and AQ deliberately have NO entry here: there is no product
  // rationale to invent one for any of them, so all three fall back to MAX_SEQUENCE_NUMBER —
  // exactly the precedent already established for MZ in Stage 1 of "PDF-Assisted QMZ
  // Workspace Folder Generation" (confirmed via AskUserQuestion at the time). O/AQ are a
  // direct continuation of that same decision, not a new ambiguity.
  const LETTER_MAX = { Q: 50, M: 51, Z: 52 };
  const MAX_SEQUENCE_NUMBER = 99;

  // Pure, synchronous suggestion helper for the "Additional Sequence" UI: given the full list
  // of existing sequences (any shape with .number/.suffix — e.g. qmzService.js's
  // state.sequences or the renderer's own _qmzData.sequences) and a base sequence number,
  // returns the next unused lowercase suffix letter for THAT number — independent of event
  // type, per the feature's own requirement ("if 03aAQ exists, the next suggested suffix is
  // 03b regardless of what type is chosen next"). Returns null once a-z are exhausted. A pure
  // suggestion only, never enforced — the operator may always type a different,
  // non-contiguous suffix instead (manual override requirement).
  function nextAvailableSuffix(sequences, number) {
    const used = new Set(
      (sequences || [])
        .filter(s => s && s.number === number && s.suffix)
        .map(s => String(s.suffix).toLowerCase())
    );
    for (let c = 97; c <= 122; c++) { // 'a'..'z'
      const letter = String.fromCharCode(c);
      if (!used.has(letter)) return letter;
    }
    return null;
  }

  // "Add an optional, free-typing Folder label field" — the SAME path-separator/identity
  // check main/qmzService.js's own validatePhotographerName() already established (a label is
  // exactly one directory-name component, never a path), extracted here so the renderer's own
  // LIVE inline-error check (as the operator types, with no IPC round-trip — a round-trip per
  // keystroke risks a stale response landing after further typing, exactly the kind of race
  // this module's own "preserve caret while typing" requirement must avoid) and
  // qmzService.js's own server-side creation-time check can never drift apart. An empty label
  // is always valid here — ordinary space/hyphen/Unicode text is untouched; this is strictly a
  // path-safety check, not a character-set whitelist.
  const UNSAFE_PATH_CHARS_RE = /[\\/\0]/;
  const DRIVE_LETTER_RE      = /^[a-zA-Z]:$/;
  function validateFolderLabel(label) {
    const trimmed = String(label ?? '').trim();
    if (!trimmed) return { ok: true, label: '' };
    if (trimmed === '.' || trimmed === '..') return { ok: false, error: `Invalid folder label: ${JSON.stringify(trimmed)}` };
    if (UNSAFE_PATH_CHARS_RE.test(trimmed)) return { ok: false, error: `Folder label cannot contain a path separator: ${JSON.stringify(trimmed)}` };
    if (DRIVE_LETTER_RE.test(trimmed)) return { ok: false, error: `Invalid folder label: ${JSON.stringify(trimmed)}` };
    return { ok: true, label: trimmed };
  }

  // EQI-5 "Revised QMZ Nikah Marker Confirmation Rule" — `entry.nikahConfirmation` comes from
  // main/qmzProgramPdfParser.js (_nikahConfirmationFor).
  /** The Nikah chip labels for an entry given the operator's confirmed count (`count` is the
   *  TOTAL for 'unnumbered' mode, the number of ADDITIONAL Nikahs for 'mixed' mode, and ignored
   *  when no confirmation applies). Returns null while a required confirmation is unresolved —
   *  callers must never invent a chip count. Numbered markers always keep their own identity
   *  and are never duplicated. */
  function nikahChipLabels(entry, count) {
    const conf = entry.nikahConfirmation || null;
    const numbered = (entry.nikahMarkers || []).filter(n => n != null).sort((a, b) => a - b);
    if (!conf) {
      const labels = numbered.map(n => `Nikah ${n}`);
      if ((entry.nikahMarkers || []).includes(null)) labels.unshift('Nikah');
      return labels;
    }
    if (!Number.isInteger(count) || count < conf.minCount || count > conf.maxCount) return null;
    if (conf.mode === 'unnumbered') {
      return count === 1 ? ['Nikah'] : Array.from({ length: count }, (_, i) => `Nikah ${i + 1}`);
    }
    const extra = count === 1 ? ['Additional Nikah'] : Array.from({ length: count }, (_, i) => `Additional Nikah ${i + 1}`);
    return [...numbered.map(n => `Nikah ${n}`), ...extra];
  }

  const exportsObj = { SEQ_RE, isValidSequenceCode, LETTER_MAX, MAX_SEQUENCE_NUMBER, nextAvailableSuffix, validateFolderLabel, nikahChipLabels };

  if (typeof module === 'object' && module.exports) {
    module.exports = exportsObj;
  } else {
    window.QmzSequenceFormat = exportsObj;
  }
})();

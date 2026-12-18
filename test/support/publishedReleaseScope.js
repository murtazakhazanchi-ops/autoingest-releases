'use strict';
// EQI-5: shared "published release" scope for the cumulative Q5/EQI stage-boundary guards.
//
// The Q5c / Q5e-2a guards keep an explicit allowlist that every authorized stage extends. The stages
// published as v0.9.18-rc.12 … v0.9.18-rc.17 (QMZ Review Sequences, RC.13–RC.17 companion/metadata
// work) were released and accepted without extending them, so the guards failed on RC.17 itself.
//
// This does NOT relax the guards for new work. A change is exempt only if it is ALREADY INSIDE the
// published tag PUBLISHED_THROUGH (which must exist and be an ancestor of HEAD — otherwise nothing is
// exempt and the guards fail). Any file touched after that tag — committed, uncommitted or untracked —
// must still be listed explicitly, and removed lines are exempt only with multiplicity, exactly as the
// published tag removed them.
const { execFileSync } = require('child_process');

const PUBLISHED_THROUGH = 'v0.9.18-rc.17';

function _git(root, args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\n'); }

function _publishedCommit(root) {
  try {
    const tag = _git(root, ['rev-parse', '--verify', `${PUBLISHED_THROUGH}^{commit}`])[0];
    execFileSync('git', ['merge-base', '--is-ancestor', tag, 'HEAD'], { cwd: root });
    return tag;
  } catch { return null; }
}

/** Files the stage line changed between `base` and the published tag that are UNCHANGED since it. */
function publishedOnlyFiles(root, base) {
  const tag = _publishedCommit(root);
  if (!tag) return new Set();
  const before = _git(root, ['log', '--first-parent', '--no-merges', '--format=', '--name-only', `${base}..${tag}`]).filter(Boolean);
  const after = new Set([
    ..._git(root, ['log', '--first-parent', '--no-merges', '--format=', '--name-only', `${tag}..HEAD`]),
    ..._git(root, ['diff', '--name-only', 'HEAD']),
    ..._git(root, ['ls-files', '--others', '--exclude-standard']),
  ].filter(Boolean));
  return new Set(before.filter(f => !after.has(f)));
}

/** Removed lines ('-…') of `file` between `base` and the published tag — exempt once each. */
function publishedRemovedLines(root, base, file) {
  const tag = _publishedCommit(root);
  if (!tag) return [];
  return _git(root, ['diff', '-U0', base, tag, '--', file]).filter(l => l.startsWith('-') && !l.startsWith('--- '));
}

/** Multiset subtraction: drop each line of `exempt` from `lines` at most as many times as it occurs. */
function withoutLines(lines, exempt) {
  const left = new Map();
  for (const l of exempt) left.set(l, (left.get(l) || 0) + 1);
  return lines.filter((l) => { if (!left.get(l)) return true; left.set(l, left.get(l) - 1); return false; });
}

// EQI-5 (owner brief "Begin EQI-5: Integration, Reliability and Stable Readiness") — the files it changes after
// the published tag: recovery durability, card recognition independent of the companion, test corrections.
const EQI5_FILES = [
  'main/main.js', 'main/metadataQueueStore.js', 'main/metadataQueueRecovery.js', 'main/metadataSyncService.js',
  'services/cardRecognitionService.js', 'services/companionService.js', 'services/photographerLearningRuntime.js',
  'test/eqi5RecoveryDurability.test.js', 'test/importWorkspacePhotographerSuggestion.test.js', 'test/support/publishedReleaseScope.js',
  'test/eventPhotographerFoldersQ5e2a.test.js', 'test/photographerRegistryQ5c.test.js', 'test/companionQ1UiFreeze.test.js',
  'test/companionQ1Live.test.js', 'test/companionQ3Live.test.js', 'test/companionAutoPopupLive.test.js', 'test/companionQ2HandoffLive.test.js',
  'test/cam001StartupRecognitionLive.test.js', 'test/eventDumpRoundTripRecoveryLive.test.js', 'test/eqi2MultiEventAssignmentLive.test.js',
  'test/eqi21IndependentCompanionLive.test.js',
];

// EQI-5 "Revised QMZ Nikah Marker Confirmation Rule" (owner brief, explicitly scoped: "a change to the Nikah
// multiplicity confirmation rule, not authorization for unrelated QMZ changes"). The QMZ-only modules are listed
// outright; the two shared renderer files are exempt only while EVERY line changed since the published tag (working
// tree included) sits inside a QMZ PDF-review function (or the shared nikahChipLabels helper) — see eqi5NikahLines.
const EQI5_NIKAH_QMZ_FILES = [
  'main/qmzProgramPdfParser.js', 'main/qmzService.js',
  'test/qmzNikahConfirmationRule.test.js', 'test/qmzNikahConfirmationLiveE2E.test.js', 'test/qmzMultiRowNikahParsing.test.js',
  'test/qmzProgramPdfParser.test.js', 'test/qmzExpandedTypesRegression.test.js',
];
const EQI5_NIKAH_SCOPED = {
  // top-level declarations at column 0 — the QMZ PDF review (_qpr*) and the QMZ workspace sequence list
  'renderer/renderer.js': { decl: /^(?:async\s+)?function\s+([\w$]+)|^(?:let|const)\s+([\w$]+)/, ok: /^(_qpr[A-Z]\w*|_renderQMZRight)$/ },
  // declarations inside the module's IIFE (two-space indent) — only the Nikah chip helper and the export line
  'renderer/qmzSequenceFormat.js': { decl: /^ {2}(?:async\s+)?function\s+([\w$]+)|^ {2}(?:let|const)\s+([\w$]+)/, ok: /^(nikahChipLabels|exportsObj)$/ },
};

/** Lines ('+…'/'-…') of `file` changed since PUBLISHED_THROUGH (working tree included) when ALL of them are inside
 *  the allowed QMZ declarations — otherwise [] (nothing exempt, so any stray change is still reported). */
function eqi5NikahLines(root, file) {
  const spec = EQI5_NIKAH_SCOPED[file];
  const tag = _publishedCommit(root);
  if (!spec || !tag) return [];
  const diff = _git(root, ['diff', '-U0', tag, '--', file]);
  const src = require('fs').readFileSync(require('path').join(root, file), 'utf8').split('\n');
  for (const l of diff) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (!m) continue;
    const start = +m[1], n = m[2] === undefined ? 1 : +m[2];
    for (let ln = Math.max(start, 1); ln <= Math.max(start, start + n - 1); ln++) {
      let up = null, down = null;
      for (let i = ln - 1; i >= 0 && !up; i--) { const d = spec.decl.exec(src[i]); if (d) up = d[1] || d[2]; }
      if (up && spec.ok.test(up)) continue;
      // A comment or blank line may instead be the leading comment of the NEXT declaration (comments run no code).
      if (!/^\s*(\/\/|\/\*\*?|\*|$)/.test(src[ln - 1] || '')) return [];
      for (let i = ln - 1; i < src.length && !down; i++) { const d = spec.decl.exec(src[i]); if (d) down = d[1] || d[2]; }
      if (!down || !spec.ok.test(down)) return [];
    }
  }
  return diff.filter(l => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
}

/** Files the Nikah confirmation change may touch, given the current tree (scoped files only while in scope). */
function eqi5NikahFiles(root) {
  return [...EQI5_NIKAH_QMZ_FILES, ...Object.keys(EQI5_NIKAH_SCOPED).filter(f => eqi5NikahLines(root, f).length > 0)];
}

module.exports = { EQI5_FILES, PUBLISHED_THROUGH, publishedOnlyFiles, publishedRemovedLines, withoutLines, eqi5NikahLines, eqi5NikahFiles, EQI5_NIKAH_SCOPED };

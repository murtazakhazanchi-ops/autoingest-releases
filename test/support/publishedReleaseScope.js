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

module.exports = { EQI5_FILES, PUBLISHED_THROUGH, publishedOnlyFiles, publishedRemovedLines, withoutLines };

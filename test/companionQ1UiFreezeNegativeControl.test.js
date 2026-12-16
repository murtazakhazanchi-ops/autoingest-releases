'use strict';

// RC.17 negative control for the main-window UI-freeze guard (test/companionQ1UiFreeze.test.js).
// The guard was widened for exactly the approved RC.17 lines (QMZ capture order + Import Workspace photographer
// suggestion). This proves it still catches what it must: in a disposable git worktree of HEAD it plants one
// unauthorized main-window change at a time, runs the guard, and requires that a check that passed on the clean
// copy now fails. The repository's own working tree is never modified.
//
// Run: node test/companionQ1UiFreezeNegativeControl.test.js

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GUARD = 'test/companionQ1UiFreeze.test.js';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

const RC16_CHECK = 'main window vs published RC.16 (v0.9.18-rc.16): only the approved RC.17 lines';
const RC17_CHECK = 'renderer.js / index.html / preload (RC.17): exactly the QMZ capture-order and photographer-suggestion changes';
const PRELOAD_CHECK = 'main-window preload: only the companion handoff channels were added';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-uifreeze-neg-'));
const wt = path.join(tmp, 'wt');
git(ROOT, 'worktree', 'add', '--detach', '--quiet', wt, 'HEAD');

function runGuard() {
  // The guard under test is the CURRENT one (copied in, so an uncommitted edit is exercised too).
  fs.copyFileSync(path.join(ROOT, GUARD), path.join(wt, GUARD));
  const r = spawnSync(process.execPath, [GUARD], { cwd: wt, encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const fails = new Set([...out.matchAll(/^\s*FAIL — (.+)$/gm)].map(m => m[1].trim()));
  const oks = new Set([...out.matchAll(/^\s*ok — (.+)$/gm)].map(m => m[1].trim()));
  return { code: r.status, fails, oks, out };
}
function restore() {
  git(wt, 'checkout', '--quiet', '--', '.');
  git(wt, 'clean', '-fdq', '--', 'renderer', 'main');
}
function edit(rel, fn) {
  const p = path.join(wt, rel);
  const before = fs.readFileSync(p, 'utf8');
  const after = fn(before);
  assert.notEqual(after, before, `the planted change to ${rel} must apply`);
  fs.writeFileSync(p, after);
}

let passed = 0;
let failed = 0;
const clean = runGuard();

const CASES = [
  {
    name: 'unrelated main-window DOM drawing added to renderer.js',
    plant: () => edit('renderer/renderer.js', s => s + "\ndocument.body.appendChild(document.createElement('div'));\n"),
    expect: [RC16_CHECK],
  },
  {
    name: 'unscoped main-window style added to index.html',
    plant: () => edit('renderer/index.html', s => s.replace('    .pg-suggest-use:focus-visible {', '    .file-tile { opacity: 0.5; }\n    .pg-suggest-use:focus-visible {')),
    expect: [RC16_CHECK],
  },
  {
    name: 'new IPC channel exposed to the main window',
    plant: () => edit('main/preload.js', s => s.replace("  photographerSuggestForSource:", "  rogueChannel: () => ipcRenderer.invoke('main:rogueChannel'),\n  photographerSuggestForSource:")),
    expect: [PRELOAD_CHECK, RC16_CHECK],
  },
  {
    name: 'approved suggestion line weakened so a background result could replace the operator\'s choice',
    plant: () => edit('renderer/renderer.js', s => s.replace('if (!touched && !current) { dd.setValue', 'if (!current || touched) { dd.setValue')),
    expect: [RC17_CHECK, RC16_CHECK],
  },
  {
    name: 'a non-allowlisted main-window file (splash.js) changed',
    plant: () => edit('renderer/splash.js', s => s + '\n// unauthorized edit\n'),
    expect: [RC16_CHECK],
  },
  {
    name: 'captureTime.js falls back to the filesystem modification time',
    plant: () => edit('renderer/captureTime.js', s => s + '\nconst _rogueFallback = (f) => f.modifiedAt;\n'),
    expect: [RC16_CHECK],
  },
  {
    name: 'a new main-window module file added',
    plant: () => fs.writeFileSync(path.join(wt, 'renderer/rogueWidget.js'), "document.body.appendChild(document.createElement('div'));\n"),
    expect: [RC16_CHECK],
  },
];

try {
  // Clean copy: every check the cases rely on passes, so a failure below is caused by the planted change.
  const needed = new Set(CASES.flatMap(c => c.expect));
  for (const name of needed) {
    try { assert.ok(clean.oks.has(name), `clean HEAD: "${name}" passes`); passed++; console.log(`  ok — clean HEAD passes: ${name}`); }
    catch (err) { failed++; console.error(`  FAIL — ${err.message}`); }
  }
  for (const c of CASES) {
    restore();
    c.plant();
    const r = runGuard();
    try {
      assert.notEqual(r.code, 0, 'guard exits non-zero');
      for (const name of c.expect) assert.ok(r.fails.has(name), `"${name}" now fails`);
      const newly = [...r.fails].filter(f => !clean.fails.has(f));
      assert.ok(newly.length > 0, 'at least one check that passed on clean HEAD now fails');
      passed++;
      console.log(`  ok — detected: ${c.name} (newly failing: ${newly.length})`);
    } catch (err) {
      failed++;
      console.error(`  FAIL — not detected: ${c.name}\n${err.message}`);
    }
  }
} finally {
  try { git(ROOT, 'worktree', 'remove', '--force', wt); } catch { /* reported below */ }
  try { fs.rmdirSync(tmp); } catch { /* leave an empty temp dir rather than fail */ }
}

console.log(`${passed} passed, ${failed} failed (clean HEAD guard: ${clean.oks.size} ok, ${clean.fails.size} inherited failures)`);
if (failed) process.exitCode = 1;

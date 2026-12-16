'use strict';

// Launches the app for a live test: the dev tree by default, or — when AI_PKG_EXE names a packaged TEST-identity
// build (AI_PKG_NAME its app name) — that packaged app, isolated by the scratch test patch (drive list stubbed,
// quit guard, temp profile). In packaged mode the isolation is verified and the test exits 98 (fail closed) when it
// cannot be proven. Never launches a real-identity build: AI_PKG_NAME must be a test identity.

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_NAME = /PkgTest$/;

async function launchApp(electron, { projectRoot, userDataDir, extraArgs = [] }) {
  const exe = process.env.AI_PKG_EXE || '';
  if (!exe) {
    return electron.launch({ args: [projectRoot, `--user-data-dir=${userDataDir}`, '--no-sandbox', ...extraArgs], cwd: projectRoot, timeout: 60000 });
  }
  const name = process.env.AI_PKG_NAME || '';
  if (!TEST_NAME.test(name) || !TEST_NAME.test(path.basename(path.dirname(path.dirname(path.dirname(exe)))).replace(/\.app$/, ''))) {
    console.error('REFUSED: AI_PKG_EXE / AI_PKG_NAME must name a packaged TEST-identity build');
    process.exit(98);
  }
  const drivesFile = path.join(os.tmpdir(), `ai-pkg-drives-${process.pid}.json`);
  const isoLog = path.join(os.tmpdir(), `ai-pkg-iso-${process.pid}.jsonl`);
  fs.writeFileSync(drivesFile, '[]');
  const app = await electron.launch({ executablePath: exe, args: [`--user-data-dir=${userDataDir}`, '--no-sandbox', ...extraArgs], timeout: 60000,
    env: { ...process.env, AI_TEST_DRIVES_FILE: drivesFile, AI_TEST_ISO_LOG: isoLog, AI_TEST_USERDATA: userDataDir } });
  const g = await app.evaluate(() => global.__aiLiveIso || null);
  const ud = await app.evaluate(({ app: a }) => a.getPath('userData'));
  const ok = !!g && g.packaged && g.stubbed && g.guard && g.name === name && fs.realpathSync(ud) === fs.realpathSync(userDataDir);
  if (!ok) { console.error('PACKAGED ISOLATION NOT ESTABLISHED', JSON.stringify(g)); await app.close().catch(() => {}); process.exit(98); }
  console.log('[pkg] isolation:', JSON.stringify({ name: g.name, packaged: g.packaged, stubbed: g.stubbed, guard: g.guard }));
  return app;
}

module.exports = { launchApp };

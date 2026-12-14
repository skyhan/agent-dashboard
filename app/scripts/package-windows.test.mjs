import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { assertViewerInputs, minimalPackage, manifestForInstaller, RENDERER_FILES } from './package-windows.mjs';

test('viewer package has no collector dependencies and a separate identity', () => {
  const pkg = minimalPackage('0.1.22'); assert.deepEqual(pkg.dependencies, {}); assert.equal(pkg.name, 'agent-dashboard-viewer');
  const config = JSON.parse(readFileSync(new URL('../electron-builder.win.json', import.meta.url)));
  assert.equal(config.appId, 'io.github.skyhan.agent-dashboard-viewer');
  assert.equal(config.nsis.perMachine, false); assert.equal(config.nsis.runAfterFinish, true);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false); assert.equal(config.publish, null);
  assert.equal(config.npmRebuild, false);
  for (const file of RENDERER_FILES) assert.ok(config.files.includes(`renderer/${file}`));
  assert.ok(config.files.includes('!node_modules/**/*'));
});
test('input dependency gate permits only viewer files and shared protocol constants', () => {
  assert.doesNotThrow(() => assertViewerInputs(['src/main/viewer.ts', 'src/main/pet-state.ts', '../shared/types.ts', 'src/preload/pet.ts']));
  for (const input of ['../collector/src/main.ts', '../server/src/index.ts', '../shared/catpaw.ts', 'node_modules/serialport/index.js', 'src/main/index.ts', 'src/main/hooks.ts', 'src/main/updater.ts']) {
    assert.throws(() => assertViewerInputs([input]), /dependency|module/);
  }
});
test('manifest matches executable basename bytes and cannot collide with legacy mac assets', () => {
  const bytes = Buffer.from('MZ fixture'); const name = 'Agent-Dashboard-Viewer-0.1.22-win-x64-Setup.exe';
  const m = manifestForInstaller('0.1.22', name, bytes);
  assert.equal(m.size, bytes.length); assert.equal(m.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(m.platform, 'win32'); assert.equal(m.arch, 'x64'); assert.equal(m.installerName, name);
  assert.equal(name.startsWith('Agent-Dashboard-Collector-'), false);
  assert.throws(() => manifestForInstaller('0.1.22', '../evil.exe', bytes));
  assert.throws(() => manifestForInstaller('0.1.22', name, Buffer.from('<html>')));
});
test('renderer has no collection UI or browser network access', () => {
  const html = readFileSync(new URL('../src/renderer/viewer.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/renderer/viewer.js', import.meta.url), 'utf8');
  assert.match(html, /connect-src 'none'/); assert.match(html, /script-src 'self'/);
  assert.doesNotMatch(html, /id="(?:installHooks|startLocal|port|deviceName)"/);
  assert.doesNotMatch(js, /innerHTML\s*=|fetch\(|EventSource\(/);
});

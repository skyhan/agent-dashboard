import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, mkdtempSync, readdirSync, unlinkSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(APP_DIR, 'package.json'));
export const RENDERER_FILES = ['viewer.html', 'viewer.css', 'viewer.js', 'pet.html', 'pet.css', 'pet.js', 'session-view.js'];
export const BUNDLE_FILES = ['main.cjs', 'viewer-preload.cjs', 'pet-preload.cjs'];
export function minimalPackage(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version');
  return { name: 'agent-dashboard-viewer', version, private: true, main: 'main.cjs',
    description: 'Read-only Agent Dashboard tray and desktop pet viewer', author: 'Agent Dashboard', dependencies: {} };
}
export function assertViewerInputs(inputs) {
  for (const input of inputs) {
    const key = input.replaceAll('\\', '/');
    if (!(key.startsWith('src/main/') || key.startsWith('src/preload/') || key === '../shared/types.ts')) {
      throw new Error(`Unexpected viewer dependency: ${input}`);
    }
    if (/\/(index|hooks|server-manager|config-store|updater)\.ts$/.test(key)) throw new Error(`Collector module in viewer: ${input}`);
  }
}
export async function buildViewer(destination = join(APP_DIR, 'dist-viewer')) {
  const output = resolve(destination);
  const rel = relative(APP_DIR, output);
  if (isAbsolute(rel) || rel.startsWith('..') || !rel) throw new Error('Build output must be inside app');
  mkdirSync(join(output, 'renderer'), { recursive: true });
  for (const [entry, name] of [['viewer', 'main'], ['../preload/viewer', 'viewer-preload'], ['../preload/pet', 'pet-preload']]) {
    const result = await build({ absWorkingDir: APP_DIR, entryPoints: [`src/main/${entry}.ts`],
      outfile: join(output, `${name}.cjs`), bundle: true, platform: 'node', format: 'cjs', target: 'node22',
      external: ['electron', 'node:*'], sourcemap: false, metafile: true, logLevel: 'warning' });
    assertViewerInputs(Object.keys(result.metafile.inputs));
  }
  for (const file of RENDERER_FILES) {
    const source = file === 'session-view.js' ? join(APP_DIR, '../server/public', file) : join(APP_DIR, 'src/renderer', file);
    copyFileSync(source, join(output, 'renderer', file));
  }
  const pkg = minimalPackage(JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version);
  writeFileSync(join(output, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`Viewer build verified: ${output} (no collector, hooks, server or native dependencies)`);
  return output;
}
export function manifestForInstaller(version, installerName, content) {
  const expected = `Agent-Dashboard-Viewer-${version}-win-x64-Setup.exe`;
  if (installerName !== expected || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Unexpected installer name');
  if (content.length < 2 || content[0] !== 0x4d || content[1] !== 0x5a) throw new Error('Installer is not a Windows executable');
  return { version, platform: 'win32', arch: 'x64', installerName,
    size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
    notes: process.env.RELEASE_NOTES || '', pubDate: new Date().toISOString() };
}
// Remove only regular staging files we created; retain empty directories, never follow symlinks.
function clearStagingFiles(path) {
  for (const item of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, item.name);
    if (item.isDirectory()) clearStagingFiles(file);
    else if (lstatSync(file).isFile()) unlinkSync(file);
  }
}
export async function packageWindows() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 Windows x64 上运行 package:win；macOS 可运行 build:viewer 和测试。');
  const releaseRoot = join(APP_DIR, 'release');
  mkdirSync(releaseRoot, { recursive: true });
  const staging = mkdtempSync(join(releaseRoot, 'viewer-staging-'));
  const output = mkdtempSync(join(releaseRoot, 'viewer-win-x64-'));
  await buildViewer(staging);
  const config = JSON.parse(readFileSync(join(APP_DIR, 'electron-builder.win.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'));
  const builder = require('electron-builder');
  await builder.build({ projectDir: staging, targets: builder.Platform.WINDOWS.createTarget(['nsis'], builder.Arch.x64), publish: 'never',
    config: { ...config, directories: { output }, electronVersion: require('electron/package.json').version } });
  const installerName = `Agent-Dashboard-Viewer-${pkg.version}-win-x64-Setup.exe`;
  const manifest = manifestForInstaller(pkg.version, installerName, readFileSync(join(output, installerName)));
  const asar = require('@electron/asar');
  const entries = asar.listPackage(join(output, 'win-unpacked/resources/app.asar'));
  const allowed = new Set(['package.json', ...BUNDLE_FILES, ...RENDERER_FILES.map(name => `renderer/${name}`)]);
  for (const entry of entries) {
    const name = entry.replaceAll('\\', '/').replace(/^\//, '');
    if (name !== 'renderer' && !allowed.has(name)) throw new Error(`Unexpected packaged file: ${entry}`);
  }
  writeFileSync(join(output, 'latest-viewer-win32-x64.json'), JSON.stringify(manifest, null, 2) + '\n');
  clearStagingFiles(staging);
  console.log(`Windows installer: ${join(output, installerName)}`);
  console.log(`Windows update manifest: ${join(output, 'latest-viewer-win32-x64.json')}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await packageWindows();

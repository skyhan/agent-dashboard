import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, realpathSync, readFileSync, readdirSync, mkdirSync,
  mkdtempSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { allowedPayload, dependencyGraph, stageDependencies, copyPayload,
  clearStagingFiles, promoteRelease, archiveKeep, moveToTrash, pruneArchives } from './package-manual.mjs';

const release = fileURLToPath(new URL('../release/', import.meta.url));
const source = readFileSync(new URL('./package-manual.mjs', import.meta.url), 'utf8');
function put(path, data = 'fixture') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
}
function cleanup(path) {
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) cleanup(join(path, name));
  else unlinkSync(path);
}
function fixture(t) {
  assert.ok(lstatSync(release).isDirectory());
  assert.equal(lstatSync(release).isSymbolicLink(), false);
  const root = mkdtempSync(join(release, '.package-test-'));
  t.after(() => cleanup(root));
  return root;
}
function pkg(app, name, version = '1.0.0', extra = {}) {
  const dir = join(app, 'node_modules', name);
  put(join(dir, 'package.json'), JSON.stringify({ name, version, ...extra }));
  put(join(dir, 'index.js'), `module.exports = ${JSON.stringify(version)};`);
  return dir;
}
const A = '@package-fixture/a', B = '@package-fixture/b', C = '@package-fixture/c';
const MISSING = '@package-fixture/absent-native-dependency';

test('payload filters private, map, log and test files but keeps runtime resources', () => {
  for (const name of ['.env', '.DS_Store', 'skills', 'SKILLS', 'node_modules', 'tests', '__tests__',
    'coverage', 'logs', 'pet-preview-data', 'preview-data', 'main.cjs.map', 'run.log', 'a.tsbuildinfo', 'a.test.mjs', 'b.spec.js']) {
    assert.equal(allowedPayload(name), false, name);
  }
  for (const name of ['main.cjs', 'pet-preload.cjs', 'renderer', 'pet.html', 'index.html',
    'package.json', 'prebuilds', 'binding.node', 'index.js', 'LICENSE']) assert.equal(allowedPayload(name), true, name);
});

test('dependency graph and staging preserve nested versions and dereference package links', t => {
  const root = fixture(t), app = join(root, 'app'), out = join(root, 'staged');
  const a = pkg(app, A, '1.0.0', { dependencies: { [B]: '1', [C]: '1' }, devDependencies: { [MISSING]: '1' } });
  const c = pkg(app, C, '1.0.0', { dependencies: { [B]: '2' } });
  pkg(app, B, '1.0.0'); pkg(c, B, '2.0.0');
  const linked = '@package-fixture/linked';
  const stored = pkg(join(app, 'node_modules/.store'), linked);
  symlinkSync(stored, join(app, 'node_modules', linked));
  put(join(a, 'package.json'), JSON.stringify({ name: A, version: '1.0.0',
    dependencies: { [B]: '1', [C]: '1', [linked]: '1' }, devDependencies: { [MISSING]: '1' } }));
  put(join(a, 'tests', 'private.test.js')); put(join(a, 'index.js.map')); put(join(a, 'trace.log'));
  const plan = dependencyGraph(app, [A]);
  assert.deepEqual([...plan.graph.values()].filter(n => n.pkg.name === B).map(n => n.pkg.version).sort(), ['1.0.0', '2.0.0']);
  stageDependencies(plan, out);
  const stagedA = join(out, 'node_modules', A);
  const version = p => JSON.parse(readFileSync(join(p, 'package.json'))).version;
  assert.equal(version(join(stagedA, 'node_modules', B)), '1.0.0');
  assert.equal(version(join(stagedA, 'node_modules', C, 'node_modules', B)), '2.0.0');
  assert.equal(lstatSync(join(stagedA, 'node_modules', linked)).isSymbolicLink(), false);
  for (const name of ['tests', 'index.js.map', 'trace.log']) assert.equal(existsSync(join(stagedA, name)), false);
  assert.ok([...plan.graph.keys()].every(p => p.startsWith(realpathSync(join(app, 'node_modules')))));
});

test('required dependency missing fails; optional missing warns; installed optional closure remains required', t => {
  const app = join(fixture(t), 'app');
  const a = pkg(app, A, '1.0.0', { dependencies: { [MISSING]: '1' } });
  assert.throws(() => dependencyGraph(app, [A]), /本地依赖缺失/);
  put(join(a, 'package.json'), JSON.stringify({ name: A, peerDependenciesMeta: { [B]: { optional: true } } }));
  const warnings = [];
  assert.equal(dependencyGraph(app, [A], message => warnings.push(message)).graph.size, 1);
  assert.equal(warnings.length, 1);
  pkg(app, B, '1.0.0', { dependencies: { [MISSING]: '1' } });
  assert.throws(() => dependencyGraph(app, [A]), /本地依赖缺失/);
  pkg(app, MISSING);
  assert.equal(dependencyGraph(app, [A]).graph.size, 3);
});

test('copy dereferences internal links and rejects source escape and link cycles', t => {
  const root = fixture(t), src = join(root, 'src');
  put(join(src, 'asset.png')); symlinkSync('asset.png', join(src, 'alias.png'));
  copyPayload(src, join(root, 'copied'));
  assert.equal(lstatSync(join(root, 'copied/alias.png')).isSymbolicLink(), false);
  put(join(root, 'outside.txt'), 'keep'); symlinkSync('../outside.txt', join(src, 'escape'));
  assert.throws(() => copyPayload(src, join(root, 'rejected')), /源链接越界/);
  unlinkSync(join(src, 'escape')); symlinkSync('.', join(src, 'cycle'));
  assert.throws(() => copyPayload(src, join(root, 'cycle-rejected')), /源链接形成环/);
});

test('staging cleanup leaves directories and never follows file, directory or broken links', t => {
  const root = fixture(t), staging = join(root, 'staging');
  const sentinel = put(join(root, 'outside/keep.txt'), 'keep');
  put(join(staging, 'nested/file.txt'));
  symlinkSync('../outside', join(staging, 'directory-link'));
  symlinkSync(sentinel, join(staging, 'file-link'));
  symlinkSync('../missing', join(staging, 'broken-link'));
  clearStagingFiles(staging);
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  assert.deepEqual(readdirSync(staging), ['nested']);
  assert.deepEqual(readdirSync(join(staging, 'nested')), []);
  assert.throws(() => clearStagingFiles(sentinel, staging), /清理路径越界/);
  assert.throws(() => clearStagingFiles(sentinel), /拒绝清理非目录/);
});

test('promotion archives prior release uniquely and rollback restores it on rename failure', t => {
  const root = fixture(t), target = join(root, 'mac-arm64');
  put(join(target, 'old.txt'), 'old');
  const candidate = mkdtempSync(join(root, 'candidate-')); put(join(candidate, 'new.txt'), 'new');
  const first = promoteRelease(candidate, root);
  assert.equal(dirname(dirname(first.archive)), join(root, 'archive.noindex'));
  assert.match(first.archive, /archive\.noindex\/unknown-[^/]+\/mac-arm64$/);
  assert.equal(readFileSync(join(first.archive, 'old.txt'), 'utf8'), 'old');
  assert.equal(readFileSync(join(target, 'new.txt'), 'utf8'), 'new');
  assert.throws(() => promoteRelease(join(root, 'missing-candidate'), root), { code: 'ENOENT' });
  assert.equal(readFileSync(join(target, 'new.txt'), 'utf8'), 'new');
  put(join(target, 'latest.json'), JSON.stringify({ version: '1.2.3' }));
  const next = mkdtempSync(join(root, 'candidate-')); put(join(next, 'last.txt'));
  const second = promoteRelease(next, root);
  assert.notEqual(second.archive, first.archive);
  assert.match(second.archive, /archive\.noindex\/1\.2\.3-[^/]+\/mac-arm64$/);
  assert.equal(readFileSync(join(first.archive, 'old.txt'), 'utf8'), 'old');
  assert.equal(readFileSync(join(second.archive, 'new.txt'), 'utf8'), 'new');
});

test('archive retention keeps newest N, moves the rest to trash and never deletes', async t => {
  const root = fixture(t), archives = join(root, 'archive.noindex'), trash = join(root, 'trash');
  mkdirSync(trash);
  for (const name of ['0.1.1-a', '0.1.2-b', '0.1.3-c', '0.1.4-d']) {
    put(join(archives, name, 'mac-arm64/app.txt'), name);
    await new Promise(r => setTimeout(r, 15));
  }
  symlinkSync(join(root, 'trash'), join(archives, 'linked'));
  const moved = pruneArchives(root, 2, path => moveToTrash(path, trash));
  assert.deepEqual(moved.map(m => m.path.split('/').pop()).sort(), ['0.1.1-a', '0.1.2-b']);
  assert.deepEqual(readdirSync(archives).sort(), ['0.1.3-c', '0.1.4-d', 'linked']);
  assert.equal(readFileSync(join(trash, '0.1.1-a/mac-arm64/app.txt'), 'utf8'), '0.1.1-a');
  put(join(archives, '0.1.0-z/x.txt'));
  await new Promise(r => setTimeout(r, 15));
  put(join(archives, '0.1.0-z-dup/x.txt'));
  mkdirSync(join(trash, '0.1.0-z'));
  const renamed = pruneArchives(root, 1, path => moveToTrash(path, trash));
  assert.ok(renamed.some(m => m.destination === join(trash, '0.1.0-z 2')));
  assert.deepEqual(readdirSync(archives).sort(), ['0.1.0-z-dup', 'linked']);
  const warnings = [];
  assert.deepEqual(pruneArchives(root, 0, () => { throw new Error('denied'); }, w => warnings.push(w)), []);
  assert.equal(warnings.length, readdirSync(archives).length - 1);
  assert.deepEqual(pruneArchives(join(root, 'none'), 0), []);
});

test('archive keep count parses non-negative integers and falls back on invalid input', () => {
  const warnings = [];
  assert.equal(archiveKeep(undefined), 2);
  assert.equal(archiveKeep(''), 2);
  assert.equal(archiveKeep('0'), 0);
  assert.equal(archiveKeep('5'), 5);
  assert.equal(archiveKeep('-1', w => warnings.push(w)), 2);
  assert.equal(archiveKeep('abc', w => warnings.push(w)), 2);
  assert.equal(warnings.length, 2);
});

test('lipo CLI places input file before -verify_arch arm64 for Electron and native addon', () => {
  const calls = source.match(/^\s*run\('\/usr\/bin\/lipo',.*$/gm) || [];
  assert.equal(calls.length, 2);
  const observed = [];
  vm.runInNewContext(calls.join('\n'), { join, template: '/fixture/Electron.app', native: '/fixture/binding.node',
    appDir: '/fixture', run: (command, args, cwd) => observed.push([command, Array.from(args), cwd]) });
  assert.deepEqual(observed, [
    ['/usr/bin/lipo', ['/fixture/Electron.app/Contents/MacOS/Electron', '-verify_arch', 'arm64'], '/fixture'],
    ['/usr/bin/lipo', ['/fixture/binding.node', '-verify_arch', 'arm64'], '/fixture'],
  ]);
});

test('static packaging guard keeps local asar, whitelist builds and signing before ZIP', () => {
  assert.match(source, /sourcemap:\s*false/);
  assert.match(source, /absWorkingDir:\s*appDir/);
  assert.match(source, /localRequire\('@electron\/asar'\)/);
  assert.match(source, /unpack:\s*'\*\.node'/);
  const sign = source.indexOf("['--force', '--deep', '--sign', '-'");
  const verify = source.indexOf("['--verify', '--deep', '--strict'");
  const zip = source.indexOf("['-c', '-k', '--keepParent'");
  assert.ok(sign >= 0 && verify > sign && zip > verify);
  assert.doesNotMatch(source, /\b(?:rmSync|rmdirSync)\s*\(|\brm\s+-[^\n]*r|\/tmp\/_app_staging|\bnpx\b/);
});

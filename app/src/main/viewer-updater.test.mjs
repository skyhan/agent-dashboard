import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const { transformSync } = require('esbuild');
const source = readFileSync(new URL('./viewer-updater.ts', import.meta.url), 'utf8');
const compiled = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
const apiUrl = 'https://api.github.com/repos/skyhan/agent-dashboard/releases/assets/123';
const bytes = Buffer.from('MZ installer fixture');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const manifest = { version: '0.1.23', platform: 'win32', arch: 'x64', installerName: 'Agent-Dashboard-Viewer-0.1.23-win-x64-Setup.exe', size: bytes.length, sha256 };
const assets = [{ name: manifest.installerName, size: bytes.length, url: apiUrl }];
const plain = value => JSON.parse(JSON.stringify(value));
function harness(options = {}) {
  const requests = [], spawns = [], deleted = [], writes = [];
  let version = options.version || '0.1.22';
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, Buffer, URL, AbortSignal,
    process: { platform: options.platform || 'win32', arch: options.arch || 'x64' },
    fetch: async (url, init) => {
      requests.push({ url, ...init });
      if (options.fetch) return options.fetch(url, init);
      if (url.endsWith('/latest')) return new Response(JSON.stringify({ tag_name: 'v0.1.23', assets: [...assets, { name: 'latest-viewer-win32-x64.json', url: apiUrl + '4', size: 250 }] }));
      if (url === apiUrl + '4') return new Response(JSON.stringify(manifest));
      return new Response(options.bytes || bytes);
    },
    require(name) {
      if (name === 'electron') return {
        app: { getVersion: () => version, getPath: () => '/fixture/viewer', isPackaged: options.packaged !== false },
        safeStorage: { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(`encrypted:${s}`), decryptString: b => b.toString().replace('encrypted:', '') },
      };
      if (name === 'node:fs') return { createWriteStream: () => new Writable({ write(chunk, _encoding, callback) { writes.push(chunk); callback(options.writeError ? new Error('disk full') : undefined); } }) };
      if (name === 'node:fs/promises') return { mkdir: async () => {}, readFile: async () => { throw new Error('missing'); }, writeFile: async (...args) => writes.push(args), rename: async () => {}, unlink: async path => deleted.push(path) };
      if (name === 'node:child_process') return { spawn: (...args) => {
        spawns.push(args);
        const child = Object.assign(new EventEmitter(), { unref() { child.unreffed = true; } });
        queueMicrotask(() => options.spawnError ? child.emit('error', new Error('launch failed')) : child.emit('spawn'));
        return child;
      } };
      return require(name);
    },
  });
  return { ...module.exports, requests, spawns, deleted, writes, setVersion: next => { version = next; } };
}

test('exact viewer manifest never selects Mac ZIP assets', () => {
  const h = harness();
  const info = h.validateViewerManifest(manifest, '0.1.23', [{ name: 'Agent-Dashboard-Collector-0.1.23.zip', url: apiUrl, size: bytes.length }, ...assets]);
  assert.equal(info.installerName, manifest.installerName); assert.equal(info.assetUrl, apiUrl);
  for (const patch of [{ platform: 'darwin' }, { arch: 'arm64' }, { version: '0.1.24' }, { installerName: '../evil.exe' }, { sha256: 'x'.repeat(64) }, { size: -1 }, { size: 1.5 }]) {
    assert.throws(() => h.validateViewerManifest({ ...manifest, ...patch }, '0.1.23', assets));
  }
  assert.throws(() => h.validateViewerManifest(manifest, '0.1.23', [...assets, ...assets]));
  assert.throws(() => h.validateViewerManifest(manifest, '0.1.23', [{ ...assets[0], url: 'https://evil.test/package.exe' }]));
});
test('numeric semantic versions reject pre-release and compare correctly', () => {
  const h = harness();
  assert.equal(h.isNewerViewerVersion('0.1.23', '0.1.22'), true);
  assert.equal(h.isNewerViewerVersion('0.2.0', '0.1.99'), true);
  assert.equal(h.isNewerViewerVersion('0.1.22', '0.1.22'), false);
  assert.equal(h.isNewerViewerVersion('0.1.21', '0.1.22'), false);
  assert.throws(() => h.isNewerViewerVersion('0.1.23-beta', '0.1.22'));
});
test('checks authenticated private release and exact platform manifest', async () => {
  const h = harness(); const info = await h.checkViewerUpdate('token');
  assert.equal(info.version, '0.1.23'); assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0].headers.Authorization, 'Bearer token');
  assert.equal(h.requests[1].headers.Accept, 'application/octet-stream');
});
test('no update does not download manifest, missing Windows release is explicit', async () => {
  const h = harness({ version: '0.1.23' }); assert.equal(await h.checkViewerUpdate('token'), null); assert.equal(h.requests.length, 1);
  const missing = harness({ fetch: async () => new Response(JSON.stringify({ tag_name: 'v0.1.23', assets: [] })) });
  await assert.rejects(missing.checkViewerUpdate('token'), /Windows/);
});
test('unsupported platform, architecture and dev install are rejected while a blank token is allowed', async () => {
  for (const options of [{ platform: 'darwin' }, { arch: 'arm64' }]) {
    const h = harness(options); await assert.rejects(h.checkViewerUpdate('token')); assert.equal(h.requests.length, 0);
  }
  const anonymous = harness();
  const outcome = await anonymous.checkViewerUpdate('').catch(error => String(error));
  assert.doesNotMatch(String(outcome), /令牌/, 'blank token must not be rejected as a token problem');
  const h = harness({ packaged: false });
  await assert.rejects(h.installViewerUpdate('token', h.validateViewerManifest(manifest, '0.1.23', assets), () => {}));
  assert.equal(h.spawns.length, 0);
});
test('successful download validates bytes and launches NSIS with restart flag, without shell', async () => {
  const h = harness(); const progress = [];
  await h.installViewerUpdate('token', h.validateViewerManifest(manifest, '0.1.23', assets), value => progress.push(value));
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(plain(h.spawns[0][1]), ['--updated', '/S', '--force-run']);
  assert.equal(h.spawns[0][2].shell, undefined);
  assert.equal(h.spawns[0][2].detached, true);
  assert.equal(progress.at(-1), 100); assert.equal(h.deleted.length, 0);
  await assert.rejects(h.installViewerUpdate('token', h.validateViewerManifest(manifest, '0.1.23', assets), () => {}), /更新正在进行/);
});
test('hash, size and disk errors never launch installer and remove only downloaded file', async () => {
  for (const options of [{ bytes: Buffer.alloc(bytes.length, 0) }, { bytes: Buffer.alloc(bytes.length + 1, 0) }, { bytes: Buffer.from('short') }, { writeError: true }]) {
    const h = harness(options);
    await assert.rejects(h.installViewerUpdate('token', h.validateViewerManifest(manifest, '0.1.23', assets), () => {}));
    assert.equal(h.spawns.length, 0); assert.equal(h.deleted.length, 1);
    assert.match(h.deleted[0].replaceAll('\\', '/'), /\/updates\/[a-f0-9-]+-Agent-Dashboard-Viewer-/);
  }
});
test('failed spawn leaves caller alive and permits retry', async () => {
  const h = harness({ spawnError: true }); const info = h.validateViewerManifest(manifest, '0.1.23', assets);
  await assert.rejects(h.installViewerUpdate('token', info, () => {}), /launch failed/);
  await assert.rejects(h.installViewerUpdate('token', info, () => {}), /launch failed/);
  assert.equal(h.spawns.length, 2); assert.equal(h.deleted.length, 2);
});
test('asset redirect strips PAT and rejects untrusted download hosts', async () => {
  const h = harness({ fetch: async url => url === apiUrl ? new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/fixture' } }) : new Response(bytes) });
  await h.installViewerUpdate('secret', h.validateViewerManifest(manifest, '0.1.23', assets), () => {});
  assert.equal(h.requests[0].headers.Authorization, 'Bearer secret');
  assert.equal(h.requests[1].headers.Authorization, undefined);
  const bad = harness({ fetch: async () => new Response(null, { status: 302, headers: { location: 'https://evil.test/file.exe' } }) });
  await assert.rejects(bad.installViewerUpdate('secret', bad.validateViewerManifest(manifest, '0.1.23', assets), () => {}), /重定向/);
  assert.equal(bad.requests.length, 1); assert.equal(bad.spawns.length, 0);
});
test('stored update token uses OS encryption and is never put in settings state', async () => {
  const h = harness(); await h.writeViewerUpdateToken('secret');
  assert.equal(h.writes.length, 1);
  const stored = JSON.parse(h.writes[0][1]);
  assert.equal(stored.format, 'safeStorage'); assert.equal(stored.token, undefined);
  assert.equal(Buffer.from(stored.encrypted, 'base64').toString(), 'encrypted:secret');
  assert.doesNotMatch(readFileSync(new URL('./viewer.ts', import.meta.url), 'utf8').match(/function viewState\(\)[\s\S]*?\n\}/)[0], /config\.token|updateToken/);
});

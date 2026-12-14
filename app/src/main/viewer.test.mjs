import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
const require = createRequire(import.meta.url);
const { transformSync } = require('esbuild');
const compile = file => transformSync(readFileSync(new URL(file, import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
const plain = value => JSON.parse(JSON.stringify(value));
function configHarness() {
  const module = { exports: {} }, writes = [];
  vm.runInNewContext(compile('./viewer-config.ts'), { module, exports: module.exports, URL,
    require: name => name === 'node:fs/promises' ? {
      readFile: async () => { throw new Error('missing'); }, mkdir: async () => {},
      writeFile: async (...args) => writes.push(args), rename: async () => {},
    } : require(name),
  });
  return { ...module.exports, writes };
}
test('viewer config accepts only an explicit root HTTP(S) center', async () => {
  const h = configHarness();
  assert.deepEqual(plain(h.normalizeViewerConfig({ centerUrl: ' https://example.com/ ', token: ' value ' })), { centerUrl: 'https://example.com', token: 'value' });
  assert.deepEqual(plain(await h.readViewerConfig('/fixture')), { centerUrl: '', token: '' });
  for (const url of ['', 'file:///etc/passwd', 'https://user:pass@host', 'https://host/path', 'https://host?token=x', 'https://host/#a', 'localhost:8787']) {
    assert.throws(() => h.normalizeViewerConfig({ centerUrl: url, token: '' }));
  }
  assert.throws(() => h.normalizeViewerConfig({ centerUrl: 'https://host', token: 'bad\r\nheader' }));
  assert.equal(h.writes.length, 0);
  const saved = await h.writeViewerConfig('/fixture/config.json', { centerUrl: 'http://192.168.1.1:8787', token: '', enabled: { claude: true } });
  assert.equal(saved.enabled, undefined); assert.equal(h.writes.length, 1);
});

async function harness(t, configured = true) {
  const windows = [], bridges = [], handlers = new Map(), pets = [], trays = [], changes = [];
  let quit = 0, configWrites = 0;
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setPath() {}, setAppUserModelId() {}, getPath: () => '/fixture', getVersion: () => '0.1.22',
    requestSingleInstanceLock: () => true, isReady: () => true, whenReady: () => Promise.resolve(),
    quit() { quit++; app.emit('before-quit'); },
  });
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.destroyed = false; this.shown = 0; this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: {},
        setWindowOpenHandler: () => {}, send: (...args) => this.messages.push(args),
      }); windows.push(this);
    }
    loadFile(file, options) { this.file = file; this.loadOptions = options; return Promise.resolve(); }
    show() { this.shown++; } focus() {} hide() {} isDestroyed() { return this.destroyed; }
    isMinimized() { return !!this.minimized; } restore() { this.minimized = false; this.restored = true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  class Tray extends EventEmitter {
    constructor() { super(); trays.push(this); }
    setImage() {} setToolTip(value) { this.tooltip = value; } popUpContextMenu() {} destroy() {}
    getBounds() { return { x: 900, y: 700, width: 32, height: 32 }; }
  }
  class Bridge {
    constructor(callback) { this.callback = callback; this.starts = []; this.stops = 0; bridges.push(this); }
    start(value) { this.starts.push(value); } stop() { this.stops++; }
  }
  class Pet {
    constructor(options) { this.options = options; this.enabled = true; pets.push(this); }
    start() { this.started = true; } setSnapshot(value) { this.snapshot = value; }
    setEnabled(value) { this.enabled = value; } dispose() { this.disposed = true; }
  }
  const config = configured ? { centerUrl: 'https://center.test', token: 'secret' } : { centerUrl: '', token: '' };
  const power = new EventEmitter();
  const module = { exports: {} };
  vm.runInNewContext(compile('./viewer.ts'), { module, exports: module.exports, Buffer, console, setTimeout, clearTimeout,
    process: { platform: 'win32' }, __dirname: '/fixture/dist',
    require(name) {
      if (name === 'electron') return { app, BrowserWindow: Window, Tray,
        Menu: { buildFromTemplate: value => value }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        nativeImage: { createFromBitmap: () => ({}) }, powerMonitor: power,
        screen: Object.assign(new EventEmitter(), { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) }),
      };
      if (name === './viewer-config.ts') return { EMPTY_VIEWER_CONFIG: { centerUrl: '', token: '' }, readViewerConfig: async () => config,
        writeViewerConfig: async (_path, value) => { configWrites++; return value; } };
      if (name === './viewer-updater.ts') return { readViewerUpdateToken: async () => '', writeViewerUpdateToken: async () => {},
        checkViewerUpdate: async () => ({ version: '0.1.23' }), installViewerUpdate: async () => changes.push('installer-spawned') };
      if (name === './pet-window.ts') return { PetWindow: Pet };
      if (name === './pet-state.ts') return { PetStateBridge: Bridge };
      if (name === './tray-dashboard.ts') return { trayDashboardBounds: () => ({ x: 500, y: 300, width: 504, height: 384 }) };
      if (name === 'node:path') return require(name);
      throw new Error(`Unexpected runtime import: ${name}`);
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  t.after(() => app.emit('before-quit'));
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  return { windows, bridges, handlers, pets, trays, app, power, changes, event,
    get quit() { return quit; }, get configWrites() { return configWrites; } };
}
test('first launch opens settings without localhost listener, scan or stream', async t => {
  const h = await harness(t, false);
  assert.equal(h.windows.length, 1); assert.match(h.windows[0].file, /viewer.html$/);
  assert.equal(h.bridges.length, 1); assert.equal(h.bridges[0].starts.length, 0);
  assert.equal(h.pets[0].started, undefined);
  for (const name of h.handlers.keys()) assert.match(name, /^viewer:/);
  assert.equal(h.pets[0].options.lockedScope, 'all'); assert.equal(h.pets[0].options.externalState, true);
});
test('configured viewer uses one all-device stream, updates tray and shares snapshot with pet', async t => {
  const h = await harness(t);
  assert.equal(h.bridges.length, 1); assert.equal(h.bridges[0].starts.length, 1);
  assert.deepEqual(plain(h.bridges[0].starts[0]), { centerUrl: 'https://center.test', token: 'secret', scope: 'all', deviceId: '' });
  assert.equal(h.pets[0].started, true);
  const s = { connection: 'online', state: 'WAITING', scope: 'all', deviceId: '', total: 2, activeCount: 1, counts: { busy: 0, waiting: 1, error: 0, idle: 1 }, sessions: [] };
  h.bridges[0].callback(s); assert.equal(h.pets[0].snapshot, s); assert.match(h.trays[0].tooltip, /2 个会话/);
  h.power.emit('suspend'); assert.equal(h.pets[0].snapshot.connection, 'offline');
  h.power.emit('resume'); assert.equal(h.bridges[0].starts.length, 2);
});
test('popup cannot read credentials or change configuration; main IPC rejects foreign frames', async t => {
  const h = await harness(t);
  h.trays[0].emit('click'); const popup = h.windows[0];
  assert.equal(popup.loadOptions.hash, 'tray');
  assert.throws(() => h.handlers.get('viewer:config')(h.event(popup)));
  assert.throws(() => h.handlers.get('viewer:save')(h.event(popup), {}));
  assert.throws(() => h.handlers.get('viewer:state')({ sender: {}, senderFrame: {} }));
  h.handlers.get('viewer:open')(h.event(popup), 'settings'); const main = h.windows.at(-1);
  assert.equal(popup.destroyed, true);
  assert.equal(h.handlers.get('viewer:config')(h.event(main)).token, 'secret');
  assert.throws(() => h.handlers.get('viewer:config')({ sender: main.webContents, senderFrame: {} }));
  const state = h.handlers.get('viewer:state')(h.event(main)); assert.ok(!JSON.stringify(state).includes('secret'));
  await h.handlers.get('viewer:save')(h.event(main), { centerUrl: 'https://new.test', token: 'new' });
  assert.equal(h.configWrites, 1); assert.equal(h.bridges[0].starts.at(-1).centerUrl, 'https://new.test');
});
test('second launch restores a minimized main window', async t => {
  const h = await harness(t, false); const main = h.windows[0];
  main.minimized = true;
  h.app.emit('second-instance');
  assert.equal(main.restored, true); assert.equal(main.minimized, false);
});

test('update quits only after installer starts and closes shared stream and pet', async t => {
  const h = await harness(t, false); const event = h.event(h.windows[0]);
  await h.handlers.get('viewer:check-update')(event);
  await h.handlers.get('viewer:install-update')(event);
  assert.deepEqual(h.changes, ['installer-spawned']); assert.equal(h.quit, 1); assert.equal(h.pets[0].disposed, true);
});

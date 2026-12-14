import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { transformSync } = require('esbuild');
const sourcePath = fileURLToPath(new URL('./tray-dashboard.ts', import.meta.url));
const compiled = transformSync(readFileSync(sourcePath, 'utf8'), {
  loader: 'ts', format: 'cjs', target: 'node22', sourcefile: sourcePath,
}).code;
const plain = value => JSON.parse(JSON.stringify(value));
const flushPromises = () => new Promise(resolve => setImmediate(resolve));
const defaultAnchor = { x: 700, y: 0, width: 24, height: 24 };
const defaultWorkArea = { x: 0, y: 24, width: 1440, height: 876 };
const dashboardUrl = 'https://dashboard.example/?token=test&tray=1';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function event() {
  return { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
}

// Only the VM's timers are virtual: real Promise rejection detection stays active.
function clock() {
  let now = 0, id = 0;
  const timers = new Map();
  return {
    setTimeout(fn, delay) { const key = ++id; timers.set(key, { fn, at: now + delay }); return key; },
    clearTimeout(key) { timers.delete(key); },
    get size() { return timers.size; },
    tick(ms) {
      const end = now + ms;
      while (true) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
      }
      now = end;
    },
  };
}

function harness(t, options = {}) {
  const time = clock();
  const windows = [], views = [], errors = [], operations = [];
  const state = { anchor: defaultAnchor, url: dashboardUrl, workArea: defaultWorkArea, ...options };
  const screen = new EventEmitter();
  screen.matches = [];
  screen.getDisplayMatching = anchor => {
    screen.matches.push(anchor);
    return { workArea: state.workArea };
  };

  class Contents extends EventEmitter {
    constructor(kind) {
      super();
      this.kind = kind;
      this.destroyed = false;
      this.closeCalls = 0;
      this.focusCalls = 0;
      this.loads = [];
      this.scripts = [];
      this.styles = [];
      this.scriptResult = false;
    }
    isDestroyed() { return this.destroyed; }
    setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
    setAudioMuted(value) { this.audioMuted = value; }
    focus() { assert.equal(this.destroyed, false); this.focusCalls++; }
    executeJavaScript(script) {
      this.scripts.push(script);
      return this.scriptImpl ? this.scriptImpl(script) : Promise.resolve(this.scriptResult);
    }
    insertCSS(css) {
      this.styles.push(css);
      return this.cssImpl ? this.cssImpl(css) : Promise.resolve('test-css-key');
    }
    loadURL(url) {
      assert.equal(this.destroyed, false);
      const load = { url, ...deferred() };
      this.loads.push(load);
      // Intentionally do not attach a catch here: production must handle cancellation.
      return load.promise;
    }
    close() {
      this.closeCalls++;
      operations.push(`${this.kind}:close`);
      this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      for (const load of this.loads) load.reject(new Error('ERR_ABORTED'));
      this.emit('destroyed');
    }
  }

  class Window extends EventEmitter {
    constructor(config) {
      super();
      this.options = config;
      this.webContents = new Contents('toolbar');
      this.destroyed = false;
      this.visible = false;
      this.showCalls = 0;
      this.focusCalls = 0;
      this.destroyCalls = 0;
      this.children = [];
      this.contentView = { addChildView: view => this.children.push(view) };
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setVisibleOnAllWorkspaces(...args) { this.workspaceArgs = args; }
    loadFile(path) { this.filePath = path; this.fileLoad = deferred(); return this.fileLoad.promise; }
    show() { assert.equal(this.destroyed, false); this.visible = true; this.showCalls++; }
    focus() { assert.equal(this.destroyed, false); this.focusCalls++; this.emit('focus'); }
    close() { const e = event(); this.emit('close', e); if (!e.defaultPrevented) this.destroy(); return e; }
    destroy() {
      if (this.destroyed) return;
      this.destroyCalls++;
      operations.push('window:destroy');
      this.destroyed = true;
      this.visible = false;
      this.fileLoad?.reject(new Error('ERR_ABORTED'));
      this.webContents.destroy();
      // Electron does not own/destroy the remote WebContentsView's webContents.
      this.emit('closed');
    }
  }

  class View {
    constructor(config) {
      this.options = config;
      this.webContents = new Contents('remote');
      this.visible = true;
      this.visibility = [];
      views.push(this);
    }
    setBackgroundColor(color) { this.background = color; }
    setBounds(bounds) { this.bounds = plain(bounds); }
    setVisible(value) { assert.equal(this.webContents.isDestroyed(), false); this.visible = value; this.visibility.push(value); }
    getVisible() { return this.visible; }
  }

  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require(name) {
      assert.equal(name, 'electron', 'No real Electron or extra dependencies may be loaded');
      return { BrowserWindow: Window, WebContentsView: View, screen };
    },
    process: { platform: options.platform ?? 'darwin' },
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
  }, { filename: sourcePath });
  const { TrayDashboard, trayDashboardBounds } = module.exports;
  const dashboard = new TrayDashboard({
    anchor: () => state.anchor,
    url: () => state.url,
    preloadPath: '/fixture/dist/tray-preload.cjs',
    pagePath: '/fixture/dist/renderer/tray.html',
    showError: (...args) => errors.push(args),
  });
  t.after(async () => { dashboard.dispose(); await flushPromises(); });
  return {
    dashboard, trayDashboardBounds, state, windows, views, errors, operations, screen, time,
    open() { dashboard.toggle(); return { win: windows.at(-1), view: views.at(-1) }; },
  };
}

const boundsCases = [
  ['top tray', defaultAnchor, defaultWorkArea, { x: 460, y: 32, width: 504, height: 384 }],
  ['right edge', { x: 1420, y: 0, width: 20, height: 24 }, defaultWorkArea, { x: 928, y: 32, width: 504, height: 384 }],
  ['left edge', { x: 0, y: 0, width: 24, height: 24 }, defaultWorkArea, { x: 8, y: 32, width: 504, height: 384 }],
  ['negative-coordinate display', { x: -800, y: -900, width: 24, height: 24 }, { x: -1440, y: -876, width: 1440, height: 876 }, { x: -1040, y: -868, width: 504, height: 384 }],
  ['bottom tray opens above', { x: 700, y: 880, width: 24, height: 20 }, { x: 0, y: 0, width: 1440, height: 880 }, { x: 460, y: 488, width: 504, height: 384 }],
  ['small work area', { x: 150, y: 0, width: 24, height: 24 }, { x: 0, y: 24, width: 320, height: 240 }, { x: 8, y: 32, width: 304, height: 224 }],
  ['fractional anchor rounds DIP position', { x: 700.5, y: 0, width: 24, height: 24 }, defaultWorkArea, { x: 461, y: 32, width: 504, height: 384 }],
];
for (const [name, anchor, area, expected] of boundsCases) {
  test(`bounds: ${name}`, t => {
    const h = harness(t);
    const before = plain({ anchor, area });
    const actual = plain(h.trayDashboardBounds(anchor, area));
    assert.deepEqual(actual, expected);
    assert.ok(actual.x >= area.x + 8 && actual.x + actual.width <= area.x + area.width - 8);
    assert.ok(actual.y >= area.y + 8 && actual.y + actual.height <= area.y + area.height - 8);
    assert.deepEqual({ anchor, area }, before, 'input rectangles must not be mutated');
  });
}

test('opening creates frameless host, isolated remote view and a 40 DIP toolbar', t => {
  const h = harness(t);
  const { win, view } = h.open();
  assert.deepEqual(h.screen.matches, [defaultAnchor]);
  assert.equal(win.options.frame, false);
  for (const key of ['show', 'resizable', 'movable', 'minimizable', 'maximizable', 'fullscreenable']) assert.equal(win.options[key], false, key);
  for (const key of ['skipTaskbar', 'alwaysOnTop', 'hasShadow']) assert.equal(win.options[key], true, key);
  assert.deepEqual(plain(win.options.webPreferences), { preload: '/fixture/dist/tray-preload.cjs', contextIsolation: true, nodeIntegration: false, sandbox: true });
  assert.deepEqual(plain(view.options.webPreferences), { contextIsolation: true, nodeIntegration: false, sandbox: true });
  assert.equal(Object.hasOwn(view.options.webPreferences, 'preload'), false);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 504, height: 344 });
  assert.equal(view.background, '#0d0d0f');
  assert.equal(view.webContents.audioMuted, true);
  assert.equal(view.getVisible(), false);
  assert.deepEqual(win.children, [view]);
  assert.equal(win.filePath, '/fixture/dist/renderer/tray.html');
  assert.equal(view.webContents.loads[0].url, dashboardUrl);
  assert.deepEqual(plain(win.workspaceArgs), [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
});

test('missing tray anchor creates no window', t => {
  const h = harness(t, { anchor: null }); h.dashboard.toggle();
  assert.equal(h.windows.length, 0); assert.equal(h.screen.matches.length, 0);
});

test('non-macOS avoids macOS workspace API', t => {
  const h = harness(t, { platform: 'win32' });
  assert.equal(h.open().win.workspaceArgs, undefined);
});

test('toggle closes visible window, explicitly closes remote contents, and creates fresh next session', t => {
  const h = harness(t); const { win, view } = h.open();
  win.emit('ready-to-show');
  assert.equal(win.showCalls, 1); assert.equal(win.focusCalls, 1);
  h.dashboard.toggle();
  assert.equal(h.windows.length, 1);
  assert.equal(view.webContents.closeCalls, 1); assert.equal(win.destroyCalls, 1);
  assert.deepEqual(h.operations, ['remote:close', 'window:destroy']);
  h.state.url = 'https://new.example/?tray=1';
  const next = h.open();
  assert.notEqual(next.win, win); assert.notEqual(next.view, view);
  assert.equal(next.view.webContents.loads[0].url, h.state.url);
});

test('second click before ready cancels opening; stale ready cannot reopen or affect replacement', t => {
  const h = harness(t); const old = h.open();
  h.dashboard.toggle(); old.win.emit('ready-to-show');
  assert.equal(old.win.showCalls, 0); assert.equal(h.windows.length, 1);
  const next = h.open(); old.win.emit('closed');
  assert.equal(next.win.isDestroyed(), false);
  next.win.emit('ready-to-show'); assert.equal(next.win.showCalls, 1);
});

test('blur waits exactly 150ms before destroying connection', t => {
  const h = harness(t); const { win, view } = h.open(); win.emit('ready-to-show'); win.emit('blur');
  h.time.tick(149); assert.equal(win.isDestroyed(), false); assert.equal(view.webContents.closeCalls, 0);
  h.time.tick(1); assert.equal(win.isDestroyed(), true); assert.equal(view.webContents.closeCalls, 1);
  assert.equal(h.time.size, 0);
});

test('immediate toggle after blur closes rather than reopens and cancels stale timer', t => {
  const h = harness(t); const first = h.open(); first.win.emit('ready-to-show'); first.win.emit('blur');
  h.dashboard.toggle(); assert.equal(h.windows.length, 1); assert.equal(h.time.size, 0);
  const second = h.open(); h.time.tick(200);
  assert.equal(second.win.isDestroyed(), false); assert.equal(first.view.webContents.closeCalls, 1);
});

test('focus cancels blur and repeated blur restarts the delay', t => {
  const h = harness(t); const { win } = h.open();
  win.emit('blur'); h.time.tick(100); win.emit('focus'); h.time.tick(200);
  assert.equal(win.isDestroyed(), false); assert.equal(h.time.size, 0);
  win.emit('blur'); h.time.tick(100); win.emit('blur'); h.time.tick(149);
  assert.equal(win.isDestroyed(), false); h.time.tick(1); assert.equal(win.isDestroyed(), true);
});

for (const target of ['toolbar', 'remote']) {
  test(`Escape keyDown in ${target} closes both webContents; other keys do not`, t => {
    const h = harness(t); const { win, view } = h.open();
    const contents = target === 'toolbar' ? win.webContents : view.webContents;
    for (const input of [{ type: 'keyUp', key: 'Escape' }, { type: 'keyDown', key: 'ArrowRight' }]) {
      const e = event(); contents.emit('before-input-event', e, input);
      assert.equal(e.defaultPrevented, false); assert.equal(win.isDestroyed(), false);
    }
    const e = event(); contents.emit('before-input-event', e, { type: 'keyDown', key: 'Escape' });
    assert.equal(e.defaultPrevented, true); assert.equal(win.webContents.isDestroyed(), true);
    assert.equal(view.webContents.isDestroyed(), true); assert.equal(view.webContents.closeCalls, 1);
  });
}

for (const method of ['close', 'destroy']) {
  test(`host ${method} releases remote view explicitly; repeated hide/dispose is safe`, t => {
    const h = harness(t); const { win, view } = h.open(); win[method]();
    assert.equal(view.webContents.closeCalls, 1); assert.equal(win.isDestroyed(), true);
    h.dashboard.hide(); h.dashboard.dispose(); h.dashboard.dispose();
    assert.equal(view.webContents.closeCalls, 1); assert.equal(win.destroyCalls, 1);
  });
}

test('hide tolerates already destroyed remote contents', t => {
  const h = harness(t); const { win, view } = h.open(); view.webContents.destroy();
  h.dashboard.hide(); assert.equal(view.webContents.closeCalls, 0); assert.equal(win.isDestroyed(), true);
});

test('closing pending loads handles both rejections without unhandledRejection', async t => {
  const h = harness(t); const unhandled = [];
  const listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.removeListener('unhandledRejection', listener));
  const { win, view } = h.open(); h.dashboard.hide();
  await flushPromises(); await flushPromises();
  assert.deepEqual(unhandled, []);
  assert.equal(win.isDestroyed(), true); assert.equal(view.webContents.closeCalls, 1);
});

test('toolbar load failure closes current session but stale failure cannot close replacement', async t => {
  const h = harness(t); const first = h.open();
  first.win.fileLoad.reject(new Error('missing tray.html')); await flushPromises();
  assert.equal(first.win.isDestroyed(), true); assert.equal(first.view.webContents.closeCalls, 1);
  const second = h.open(); h.dashboard.hide(); const third = h.open();
  second.win.fileLoad.reject(new Error('late failure')); await flushPromises();
  assert.equal(third.win.isDestroyed(), false);
});

for (const loadFirst of [true, false]) {
  test(`remote focus works when ${loadFirst ? 'remote load' : 'host ready'} arrives first`, async t => {
    const h = harness(t); const { win, view } = h.open(); const contents = view.webContents;
    if (!loadFirst) win.emit('ready-to-show');
    assert.equal(contents.focusCalls, 0);
    contents.emit('did-finish-load'); await flushPromises();
    assert.equal(view.getVisible(), true); assert.equal(contents.styles.length, 0);
    assert.equal(contents.focusCalls, loadFirst ? 0 : 1);
    if (loadFirst) win.emit('ready-to-show');
    assert.equal(contents.focusCalls, 1);
  });
}

test('legacy center inserts CSS before displaying and focusing view', async t => {
  const h = harness(t); const { win, view } = h.open();
  const css = deferred(); view.webContents.scriptResult = true; view.webContents.cssImpl = () => css.promise;
  win.emit('ready-to-show'); view.webContents.emit('did-finish-load'); await flushPromises();
  assert.equal(view.webContents.styles.length, 1);
  assert.match(view.webContents.styles[0], /html\.tray-mode/);
  assert.equal(view.getVisible(), false); assert.equal(view.webContents.focusCalls, 0);
  css.resolve('legacy-css'); await flushPromises();
  assert.equal(view.getVisible(), true); assert.equal(view.webContents.focusCalls, 1);
});

for (const stage of ['executeJavaScript', 'insertCSS']) {
  test(`${stage} rejection still reveals current view without unhandled errors`, async t => {
    const h = harness(t); const { win, view } = h.open(); win.emit('ready-to-show');
    if (stage === 'executeJavaScript') view.webContents.scriptImpl = () => Promise.reject(new Error('navigation cancelled'));
    else { view.webContents.scriptResult = true; view.webContents.cssImpl = () => Promise.reject(new Error('CSS cancelled')); }
    view.webContents.emit('did-finish-load'); await flushPromises();
    assert.equal(view.getVisible(), true); assert.equal(view.webContents.focusCalls, 1);
  });
}

for (const stage of ['executeJavaScript', 'insertCSS']) {
  test(`dismiss during pending ${stage} does not resurrect or focus stale view`, async t => {
    const h = harness(t); const old = h.open(); const pending = deferred();
    if (stage === 'executeJavaScript') old.view.webContents.scriptImpl = () => pending.promise;
    else { old.view.webContents.scriptResult = true; old.view.webContents.cssImpl = () => pending.promise; }
    old.view.webContents.emit('did-finish-load'); await flushPromises();
    h.dashboard.hide(); const next = h.open(); pending.resolve(true); await flushPromises();
    assert.deepEqual(old.view.visibility, [false]); assert.equal(old.view.webContents.focusCalls, 0);
    assert.equal(next.win.isDestroyed(), false); assert.equal(next.view.getVisible(), false);
    if (stage === 'executeJavaScript') assert.equal(old.view.webContents.styles.length, 0);
  });
}

test('late did-finish-load from a closed view does not execute scripts', async t => {
  const h = harness(t); const { view } = h.open(); h.dashboard.hide();
  view.webContents.emit('did-finish-load'); await flushPromises();
  assert.equal(view.webContents.scripts.length, 0); assert.deepEqual(view.visibility, [false]);
});

test('toolbar sender ownership excludes remote, foreign and stale contents', t => {
  const h = harness(t); assert.equal(h.dashboard.owns({}), false);
  const first = h.open(); assert.equal(h.dashboard.owns(first.win.webContents), true);
  assert.equal(h.dashboard.owns(first.view.webContents), false); assert.equal(h.dashboard.owns({}), false);
  h.dashboard.hide(); assert.equal(h.dashboard.owns(first.win.webContents), false);
  const next = h.open(); assert.equal(h.dashboard.owns(first.win.webContents), false);
  assert.equal(h.dashboard.owns(next.win.webContents), true);
});

test('both contents deny window.open for all URL schemes', t => {
  const h = harness(t); const { win, view } = h.open();
  for (const contents of [win.webContents, view.webContents]) {
    assert.equal(typeof contents.windowOpenHandler, 'function');
    for (const url of [dashboardUrl, 'https://evil.example/', 'file:///tmp/private', 'javascript:alert(1)', 'data:text/html,test']) {
      assert.deepEqual(plain(contents.windowOpenHandler({ url })), { action: 'deny' });
    }
  }
});

test('toolbar blocks all navigation; remote allows only exact retry URL', t => {
  const h = harness(t); const { win, view } = h.open();
  for (const url of [dashboardUrl, `${dashboardUrl}#hash`, 'https://dashboard.example/other', 'https://evil.example/', 'file:///tmp/private', 'javascript:alert(1)', 'data:text/html,test']) {
    const toolbarEvent = event(); win.webContents.emit('will-navigate', toolbarEvent, url);
    assert.equal(toolbarEvent.defaultPrevented, true);
    const remoteEvent = event(); view.webContents.emit('will-navigate', remoteEvent, url);
    assert.equal(remoteEvent.defaultPrevented, url !== dashboardUrl, url);
  }
});

test('main-frame load failure provides retry fallback; aborted, subframe and stale failures are ignored', async t => {
  const h = harness(t); const { win, view } = h.open(); const contents = view.webContents;
  contents.emit('did-fail-load', event(), -3, 'ERR_ABORTED', dashboardUrl, true);
  contents.emit('did-fail-load', event(), -105, 'ERR_NAME_NOT_RESOLVED', dashboardUrl, false);
  assert.equal(h.errors.length, 0);
  contents.emit('did-fail-load', event(), -105, 'ERR_NAME_NOT_RESOLVED', 'https://failed.example/', true);
  contents.loads[0].reject(new Error('ERR_NAME_NOT_RESOLVED')); await flushPromises();
  assert.deepEqual(h.errors, [[view, dashboardUrl, '-105 ERR_NAME_NOT_RESOLVED']]);
  assert.equal(win.isDestroyed(), false);
  contents.emit('did-finish-load'); await flushPromises(); assert.equal(view.getVisible(), true);
  h.dashboard.hide(); h.open();
  contents.emit('did-fail-load', event(), -105, 'late error', dashboardUrl, true);
  assert.equal(h.errors.length, 1);
});

for (const name of ['display-metrics-changed', 'display-removed']) {
  test(`${name} closes session; dispose removes only owned listeners`, t => {
    const h = harness(t); const unrelated = () => {}; h.screen.on(name, unrelated);
    const { win, view } = h.open(); win.emit('blur'); h.screen.emit(name, {}, {});
    assert.equal(win.isDestroyed(), true); assert.equal(view.webContents.closeCalls, 1); assert.equal(h.time.size, 0);
    h.dashboard.dispose(); assert.deepEqual(h.screen.listeners(name), [unrelated]);
    const other = name === 'display-removed' ? 'display-metrics-changed' : 'display-removed';
    assert.equal(h.screen.listenerCount(other), 0);
  });
}

test('packaging wires tray preload entry/output and includes renderer resources', () => {
  const builder = JSON.parse(readFileSync(new URL('../../electron-builder.json', import.meta.url), 'utf8'));
  assert.ok(builder.files.includes('dist/tray-preload.cjs'));
  assert.ok(builder.files.includes('dist/renderer/**/*'));
  const build = readFileSync(new URL('../../esbuild.config.mjs', import.meta.url), 'utf8');
  assert.match(build, /build\(\{\s*\.\.\.shared,\s*entryPoints:\s*\['src\/preload\/tray\.ts'\],\s*outfile:\s*'dist\/tray-preload\.cjs'/);
  assert.match(build, /format:\s*'cjs'/);
  assert.match(build, /cpSync\(join\(__dirname, 'src', 'renderer'\), join\(__dirname, 'dist', 'renderer'\),\s*\{\s*recursive:\s*true/);
});

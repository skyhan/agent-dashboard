import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const { transformSync } = require('esbuild');
const compiled = transformSync(readFileSync(new URL('./pet-window.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
const plain = v => JSON.parse(JSON.stringify(v));
const area = { x: 0, y: 24, width: 1440, height: 876 };
function harness(t, stored, options = {}) {
  const windows = [], bridges = [], writes = [], logs = [], handlers = new Map(), timers = new Map(), timerMeta = new Map();
  let timerId = 0, opened = 0, changed = 0;
  const state = { cursor: { x: 100, y: 100 }, area: { ...area }, cursorReads: 0, config: { centerUrl: 'http://localhost:8787', token: 'secret', deviceId: 'mac' } };
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({ workArea: state.area }), getDisplayMatching: () => ({ workArea: state.area }),
    getDisplayNearestPoint: () => ({ workArea: state.area }), getCursorScreenPoint: () => { state.cursorReads++; return state.cursor; },
  });
  const powerMonitor = new EventEmitter();
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.destroyed = false; this.showCount = 0; this.ignored = []; this.messages = []; this.boundsCalls = [];
      this.hidden = !options.show; this.topmost = options.alwaysOnTop; this.topmostCalls = []; this.moveTopCount = 0; this.focusCount = 0;
      this.covered = false;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, isDestroyed: () => this.destroyed, send: (...args) => this.messages.push(args),
        setWindowOpenHandler: handler => { this.openHandler = handler; },
      });
      windows.push(this);
    }
    getBounds() { assert.equal(this.destroyed, false, 'never read geometry after native destruction'); return this.bounds; }
    setBounds(bounds) { assert.equal(this.destroyed, false); this.bounds = plain(bounds); this.boundsCalls.push(this.bounds); }
    setVisibleOnAllWorkspaces(...args) { this.workspace = args; }
    setIgnoreMouseEvents(...args) { this.ignored.push(args); }
    setAlwaysOnTop(...args) {
      assert.equal(this.destroyed, false);
      this.topmostCalls.push(args);
      // Updating the flag alone does not repair ordering among topmost windows.
      this.topmost = args[0];
    }
    moveTop() {
      assert.equal(this.destroyed, false); assert.equal(this.hidden, false, 'never resurrect a hidden pet');
      assert.equal(this.topmost, true, 'restore the topmost flag before raising');
      this.moveTopCount++; this.covered = false;
    }
    isVisible() { assert.equal(this.destroyed, false); return !this.hidden; }
    showInactive() { this.showCount++; this.hidden = false; this.emit('show'); }
    hide() { this.hidden = true; this.emit('hide'); }
    focus() { this.focusCount++; this.focused = true; }
    loadFile(path) { this.page = path; return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  class Bridge {
    constructor(fn) { this.callback = fn; this.starts = []; this.stops = 0; bridges.push(this); }
    start(config) { this.starts.push(config); }
    stop() { this.stops++; }
  }
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require(name) {
      if (name === 'electron') return { BrowserWindow: Window, ipcMain: { handle: (c, fn) => handlers.set(c, fn), removeHandler: c => handlers.delete(c) }, screen, powerMonitor };
      if (name === 'node:fs') return { readFileSync: () => { if (stored === undefined) throw new Error(); return stored; }, mkdirSync() {}, writeFileSync: (...args) => writes.push(args), renameSync() {} };
      if (name === 'node:path') return require('node:path');
      if (name === './pet-state.ts') return { PetStateBridge: Bridge };
      throw new Error(name);
    },
    process: { platform: options.platform ?? 'darwin' },
    setInterval: (fn, ms) => { const id = ++timerId; timers.set(id, fn); timerMeta.set(id, { kind: 'interval', ms }); return id; },
    clearInterval: id => { timers.delete(id); timerMeta.delete(id); },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, fn); timerMeta.set(id, { kind: 'timeout', ms }); return id; },
    clearTimeout: id => { timers.delete(id); timerMeta.delete(id); },
  });
  const exports = module.exports;
  const pet = new exports.PetWindow({
    pagePath: '/app/pet.html', preloadPath: '/app/pet-preload.cjs', preferencesPath: '/app/preferences.json',
    config: () => state.config, openDashboard: () => opened++, onEnabledChange: () => changed++, log: text => logs.push(text),
    ...options,
  });
  t.after(() => pet.dispose());
  return {
    pet, state, screen, powerMonitor, windows, bridges, writes, logs, timers, timerMeta, handlers, ...exports,
    get opened() { return opened; }, get changed() { return changed; },
    tick(kind = 'interval') {
      for (const [id, fn] of [...timers]) {
        if (timerMeta.get(id)?.kind !== kind || !timers.has(id)) continue;
        if (kind === 'timeout') { timers.delete(id); timerMeta.delete(id); }
        fn();
      }
    },
    call(channel, ...args) { const win = windows.at(-1); return handlers.get(channel)({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args); },
  };
}

test('Windows viewer locks all-device scope, uses external snapshots and never starts pet stream', t => {
  const h = harness(t, '{"scope":"local"}', { platform: 'win32', lockedScope: 'all', externalState: true });
  h.pet.start();
  assert.equal(h.windows[0].options.type, undefined);
  assert.equal(h.windows[0].workspace, undefined);
  assert.equal(h.bridges[0].starts.length, 0);
  assert.equal(h.call('pet:get-state').scopeLocked, true);
  h.call('pet:scope', 'local');
  assert.equal(h.call('pet:get-state').snapshot.scope, 'all');
  const snapshot = { ...h.call('pet:get-state').snapshot, connection: 'online', total: 3 };
  h.pet.setSnapshot(snapshot);
  assert.equal(h.call('pet:get-state').snapshot.total, 3);
  h.pet.setEnabled(false); h.pet.setEnabled(true);
  assert.equal(h.call('pet:get-state').snapshot.total, 3);
  h.powerMonitor.emit('suspend'); h.powerMonitor.emit('resume');
  assert.equal(h.bridges[0].starts.length, 0);
});

test('Windows pet restores topmost ordering on show, blur and inactive ticks without focus or state work', t => {
  const h = harness(t, undefined, { platform: 'win32', lockedScope: 'all', externalState: true });
  h.pet.start(); const win = h.windows[0];
  assert.equal(h.timers.size, 0, 'no guard while initial window is hidden');
  assert.equal(win.moveTopCount, 0);
  win.emit('ready-to-show');
  assert.deepEqual(plain(win.topmostCalls), [[true, 'screen-saver']]);
  assert.equal(win.moveTopCount, 1);
  assert.deepEqual([...h.timerMeta.values()], [{ kind: 'interval', ms: 1000 }]);
  h.pet.start(); h.pet.setEnabled(true);
  assert.equal(h.timers.size, 1, 'repeated show never duplicates the guard');
  h.call('pet:interactive', false);
  const messages = win.messages.length, ignored = win.ignored.length;
  const bounds = plain(win.bounds), activity = bridgeActivity(h), shows = win.showCount;
  for (const topmost of [true, false]) {
    win.topmost = topmost; win.covered = true;
    const raised = win.moveTopCount;
    h.tick();
    assert.equal(win.topmost, true); assert.equal(win.covered, false);
    assert.equal(win.moveTopCount, raised + 1, 'repair even if no blur fires and the flag remains true');
  }
  assert.equal(win.focusCount, 0); assert.equal(win.showCount, shows);
  assert.equal(win.messages.length, messages); assert.equal(win.ignored.length, ignored);
  assert.deepEqual(plain(win.bounds), bounds); assert.equal(h.writes.length, 0);
  assert.deepEqual(bridgeActivity(h), activity);
  h.call('pet:expanded', true); assert.equal(win.focusCount, 1);
  win.focused = false; win.covered = true;
  win.emit('blur');
  assert.equal(h.call('pet:get-state').expanded, false); assert.equal(win.covered, false);
  assert.equal(win.focusCount, 1); assert.equal(win.focused, false);
  win.covered = true; h.screen.emit('display-metrics-changed');
  assert.equal(win.covered, false); assert.equal(win.focusCount, 1);
});

for (const event of ['suspend', 'lock-screen', 'hide']) {
  test(`Windows topmost guard pauses on ${event} and ignores queued ticks after restoration`, t => {
    const h = harness(t, undefined, { platform: 'win32', externalState: true });
    h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show');
    const stale = [...h.timers.values()];
    if (event === 'hide') win.hide(); else h.powerMonitor.emit(event);
    assert.equal(h.timers.size, 0); assert.equal(win.hidden, true);
    const raised = win.moveTopCount, shows = win.showCount;
    stale.forEach(fn => fn()); win.emit('blur'); h.screen.emit('display-metrics-changed');
    assert.equal(win.moveTopCount, raised); assert.equal(win.showCount, shows);
    if (event !== 'hide') {
      win.emit('show'); h.pet.start();
      assert.equal(win.moveTopCount, raised); assert.equal(h.timers.size, 0);
    }
    if (event === 'hide') h.pet.start();
    else h.powerMonitor.emit(event === 'suspend' ? 'resume' : 'unlock-screen');
    assert.equal(win.hidden, false); assert.equal(win.moveTopCount, raised + 1); assert.equal(h.timers.size, 1);
    stale.forEach(fn => fn()); assert.equal(win.moveTopCount, raised + 1, 'old generation stays inert');
    h.tick(); assert.equal(win.moveTopCount, raised + 2); assert.equal(win.focusCount, 0);
  });
}

for (const finish of ['disable', 'dispose', 'native-close', 'closed', 'renderer-gone']) {
  test(`Windows topmost guard releases on ${finish} and old callbacks cannot affect replacement`, t => {
    const h = harness(t, undefined, { platform: 'win32', externalState: true });
    h.pet.start(); const old = h.windows[0]; old.emit('ready-to-show');
    const stale = [...h.timers.values()];
    if (finish === 'disable') h.pet.setEnabled(false);
    else if (finish === 'dispose') h.pet.dispose();
    else if (finish === 'native-close') old.emit('close', { preventDefault() {} });
    else if (finish === 'closed') old.destroy();
    else old.webContents.emit('render-process-gone');
    assert.equal(h.timers.size, 0); assert.equal(old.destroyed, true);
    if (finish !== 'dispose') { h.pet.setEnabled(true); h.windows[1].emit('ready-to-show'); }
    const current = h.windows.at(-1), raised = current.moveTopCount;
    stale.forEach(fn => fn());
    for (const event of ['show', 'hide', 'blur', 'closed', 'ready-to-show']) old.emit(event);
    assert.equal(current.moveTopCount, raised);
    assert.equal(h.timers.size, finish === 'dispose' ? 0 : 1);
    h.pet.dispose(); assert.equal(h.timers.size, 0);
  });
}

test('macOS keeps panel/workspace behavior with no topmost polling or reordering', t => {
  const h = harness(t); h.pet.start(); const win = h.windows[0];
  win.emit('ready-to-show'); win.emit('blur'); h.pet.start();
  h.screen.emit('display-metrics-changed');
  h.powerMonitor.emit('lock-screen'); h.powerMonitor.emit('unlock-screen');
  assert.equal(win.options.type, 'panel');
  assert.deepEqual(plain(win.workspace), [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
  assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.topmostCalls.length, 0); assert.equal(win.moveTopCount, 0);
  assert.equal(h.timers.size, 0); assert.equal(win.focusCount, 0);
});

test('compact and expanded windows preserve bottom-right pet position; screen bounds clamp', t => {
  const h = harness(t);
  const compact = { x: 1000, y: 600, width: 184, height: 168 };
  const expanded = plain(h.resizePetBounds(compact, true));
  assert.deepEqual(expanded, { x: 664, y: 116, width: 520, height: 652 });
  assert.deepEqual(plain(h.resizePetBounds(expanded, false)), compact);
  assert.deepEqual(plain(h.clampPetBounds({ x: -3000, y: -900, width: 520, height: 652 }, { x: -1440, y: 0, width: 1440, height: 900 })), { x: -1440, y: 0, width: 520, height: 652 });
  assert.deepEqual(plain(h.clampPetBounds({ x: 5000, y: 5000, width: 520, height: 652 }, area)), { x: 920, y: 248, width: 520, height: 652 });
});
test('starts a transparent isolated window with one state bridge; credentials stay out of UI', t => {
  const h = harness(t); h.pet.start();
  const win = h.windows[0];
  assert.equal(win.options.transparent, true); assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.options.webPreferences.sandbox, true); assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  win.emit('ready-to-show');
  assert.equal(win.showCount, 1);
  assert.equal(h.bridges[0].starts.length, 1);
  assert.equal(h.bridges[0].starts[0].token, 'secret');
  assert.ok(!JSON.stringify(h.call('pet:get-state')).includes('secret'));
  h.pet.start(); assert.equal(h.windows.length, 1);
});
test('disabled preferences do not allocate window or connection; invalid preferences fall back safely', t => {
  const h = harness(t, '{"enabled":false}'); h.pet.start();
  assert.equal(h.windows.length, 0); assert.equal(h.bridges[0].starts.length, 0);
  h.pet.setEnabled(true); assert.equal(h.windows.length, 1); assert.equal(h.changed, 1);
  const bad = harness(t, '{broken'); bad.pet.start(); assert.equal(bad.windows.length, 1);
});
test('IPC rejects foreign senders and subframes, checks values and sends only to pet', t => {
  const h = harness(t); h.pet.start(); const win = h.windows[0];
  h.handlers.get('pet:hide')({ sender: {}, senderFrame: {} }); assert.equal(h.pet.enabled, true);
  h.handlers.get('pet:hide')({ sender: win.webContents, senderFrame: {} }); assert.equal(h.pet.enabled, true);
  h.call('pet:expanded', 'true'); assert.equal(h.call('pet:get-state').expanded, false);
  h.call('pet:scope', 'evil'); assert.equal(h.bridges[0].starts.length, 1);
  assert.deepEqual(plain(win.openHandler({ url: 'https://evil.test' })), { action: 'deny' });
  let prevented = false; win.webContents.emit('will-navigate', { preventDefault() { prevented = true; } }); assert.ok(prevented);
});
test('scope, static mode and reconnect update state without collector restart', t => {
  const h = harness(t); h.pet.start();
  h.call('pet:scope', 'all'); assert.equal(h.bridges[0].starts.at(-1).scope, 'all');
  h.call('pet:scope', 'all'); assert.equal(h.bridges[0].starts.length, 2);
  h.call('pet:motion', true); assert.equal(h.call('pet:get-state').reducedMotion, true);
  assert.equal(h.call('pet:get-state').sound, true);
  h.call('pet:sound', 'off'); assert.equal(h.call('pet:get-state').sound, true);
  h.call('pet:sound', false); assert.equal(h.call('pet:get-state').sound, false); assert.equal(savedPrefs(h).sound, false);
  const writes = h.writes.length; h.call('pet:sound', false); assert.equal(h.writes.length, writes);
  const restored = harness(t, h.writes.at(-1)[1]); restored.pet.start();
  assert.equal(restored.call('pet:get-state').sound, false);
  h.call('pet:sound', true);
  h.state.config = { centerUrl: 'https://new.test', token: 'new-token', deviceId: 'other' };
  h.pet.refreshConnection(); assert.equal(h.bridges[0].starts.at(-1).deviceId, 'other');
  assert.equal(h.call('pet:get-state').snapshot.connection, 'connecting');
  assert.equal(h.call('pet:get-state').snapshot.total, 0);
});
test('expanding, escape and dashboard actions resize safely', t => {
  const h = harness(t); h.pet.start(); const win = h.windows[0]; const compact = plain(win.bounds);
  h.call('pet:expanded', true); assert.equal(win.bounds.width, 520); assert.equal(win.focused, true);
  h.call('pet:open-dashboard'); assert.equal(h.opened, 1); assert.deepEqual(win.bounds, compact);
  h.call('pet:expanded', true); let prevented = false;
  win.webContents.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
  assert.ok(prevented); assert.deepEqual(win.bounds, compact);
});
test('drag uses screen DIP delta, persists only at end, and has no idle interval', t => {
  const h = harness(t); h.pet.start(); const win = h.windows[0];
  assert.equal(h.timers.size, 0);
  h.call('pet:drag-start'); assert.equal(h.timers.size, 2);
  h.state.cursor = { x: 102, y: 100 }; assert.equal(h.call('pet:drag-end'), false); assert.equal(h.writes.length, 0);
  const before = plain(win.bounds); h.call('pet:drag-start'); h.state.cursor = { x: 42, y: 60 };
  assert.equal(h.call('pet:drag-end'), true); assert.equal(win.bounds.x, before.x - 60); assert.equal(win.bounds.y, before.y - 40);
  assert.equal(h.writes.length, 1); assert.equal(h.timers.size, 0);
});
test('mouse-through is changed only on transitions and never during drag', t => {
  const h = harness(t); h.pet.start(); const win = h.windows[0];
  h.call('pet:interactive', false); h.call('pet:interactive', false); assert.equal(win.ignored.length, 1);
  h.call('pet:drag-start'); h.call('pet:interactive', false); assert.equal(win.ignored.length, 2);
  h.call('pet:drag-end'); assert.equal(h.timers.size, 0);
});
test('suspend stops stream, resume reconnects, hide destroys window, and disposal removes listeners', t => {
  const h = harness(t); h.pet.start(); const win = h.windows[0];
  h.powerMonitor.emit('suspend'); assert.equal(win.hidden, true); assert.equal(h.bridges[0].stops, 1);
  h.powerMonitor.emit('resume'); assert.equal(h.bridges[0].starts.length, 2);
  h.call('pet:hide'); assert.equal(win.destroyed, true); assert.equal(h.pet.enabled, false);
  win.emit('ready-to-show'); assert.equal(win.showCount, 1, 'stale ready must not resurrect');
  h.pet.setEnabled(true); assert.equal(h.windows.length, 2);
  h.pet.dispose(); h.pet.dispose(); assert.equal(h.handlers.size, 0); assert.equal(h.timers.size, 0);
  assert.equal(h.screen.listenerCount('display-removed'), 0); assert.equal(h.powerMonitor.listenerCount('resume'), 0);
});
test('build includes pet preload and local UI assets', () => {
  const builder = JSON.parse(readFileSync(new URL('../../electron-builder.json', import.meta.url)));
  assert.ok(builder.files.includes('dist/pet-preload.cjs')); assert.ok(builder.files.includes('dist/renderer/**/*'));
  const html = readFileSync(new URL('../renderer/pet.html', import.meta.url), 'utf8');
  assert.match(html, /Content-Security-Policy/); assert.match(html, /script-src 'self'/);
  const js = readFileSync(new URL('../renderer/pet.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /innerHTML\s*=/); assert.doesNotMatch(js, /setInterval\(|requestAnimationFrame\(/);
});
test('single inline scarf cat keeps status, animation anchors and pointer contracts', () => {
  const html = readFileSync(new URL('../renderer/pet.html', import.meta.url), 'utf8');
  const pet = html.match(/<button\b[^>]*\bid="pet"[^>]*>[\s\S]*?<\/button>/)?.[0] || '';
  assert.match(pet, /\sdata-interactive(?:\s|=|>)/);
  const cat = pet.match(/<svg\b[^>]*\bid="pet-cat"[^>]*>[\s\S]*?<\/svg>/)?.[0] || '';
  assert.ok(cat, 'the cat is an inline SVG inside the pet button');
  assert.doesNotMatch(cat.slice(0, cat.indexOf('>') + 1), /\shidden(?:\s|=|>)/, 'the only appearance is always visible');
  for (const id of ['cat-body', 'cat-eyes', 'cat-sleepy-eyes', 'cat-tail']) assert.ok(cat.includes(`id="${id}"`), `cat animation anchor ${id}`);
  for (const id of ['pet', 'pet-cat', 'status-mark', 'mark-text', 'badge']) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} must be unique`);
    assert.ok(pet.includes(`id="${id}"`), `${id} shares the same pointer target`);
  }
  assert.doesNotMatch(html, /<img\b/, 'no bitmap appearances remain');
  assert.doesNotMatch(html, /appearance-(?:cat|child|girl)/, 'appearance chooser is gone');
  const css = readFileSync(new URL('../renderer/pet.css', import.meta.url), 'utf8');
  assert.match(css, /#pet-cat\{[^}]*pointer-events:\s*none/);
  assert.match(css, /body\.animate #cat-body\{[^}]*animation:\s*look-up/);
  assert.match(css, /body\.static \*,body\.page-hidden \*/);
  assert.doesNotMatch(css, /appearance|pet-character|pet-girl/);
});
test('tray show-pet entry only accepts trusted toolbar main frame and restores hidden pet', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const handler = source.match(/ipcMain\.on\('tray:show-pet', event => \{[\s\S]*?\n\}\);/)[0];
  let callback;
  const sender = { mainFrame: {} };
  const calls = [];
  vm.runInNewContext(handler, {
    ipcMain: { on: (_name, fn) => { callback = fn; } },
    trayDashboard: { owns: value => value === sender, hide: () => calls.push('hide-tray') },
    petWindow: { setEnabled: value => calls.push(value) },
  });
  callback({ sender: {}, senderFrame: {} });
  callback({ sender, senderFrame: {} });
  assert.deepEqual(calls, []);
  callback({ sender, senderFrame: sender.mainFrame });
  assert.deepEqual(calls, ['hide-tray', true]);
  const html = readFileSync(new URL('../renderer/tray.html', import.meta.url), 'utf8');
  assert.match(html, /id="pet-show"/);
  assert.match(html, /window\.trayDashboard\.showPet\(\)/);
  const preload = readFileSync(new URL('../preload/tray.ts', import.meta.url), 'utf8');
  assert.match(preload, /showPet:.*ipcRenderer\.send\('tray:show-pet'\)/);
});

const middlePrefs = (size = 124) => JSON.stringify({ enabled: true, scope: 'local', reducedMotion: false, size, position: { x: 400, y: 550 } });
const layoutMessages = win => win.messages.filter(([channel]) => channel === 'pet:layout').map(([, value]) => plain(value));
const savedPrefs = h => JSON.parse(h.writes.at(-1)[1]);
const bridgeActivity = h => ({ instances: h.bridges.length, starts: h.bridges[0].starts.length, stops: h.bridges[0].stops });

for (const platform of ['darwin', 'win32']) {
  test(`completion only extends native top and restores default geometry without side effects on ${platform}`, t => {
    const h = harness(t, undefined, { platform }); h.pet.start(); const win = h.windows[0];
    win.emit('ready-to-show'); win.messages.length = 0;
    const compact = plain(win.bounds), snapshot = h.call('pet:get-state').snapshot;
    const activity = bridgeActivity(h), timers = h.timers.size, shows = win.showCount, raised = win.moveTopCount;
    assert.deepEqual(compact, { x: 1228, y: 708, width: 184, height: 168 });
    assert.equal(h.call('pet:get-state').completionInset, 0);
    h.call('pet:completion-visible', false);
    assert.equal(win.messages.length, 0); assert.equal(win.boundsCalls.length, 0);
    h.call('pet:completion-visible', true); h.call('pet:completion-visible', true);
    assert.deepEqual(win.bounds, { ...compact, y: compact.y - 88, height: compact.height + 88 });
    assert.equal(win.bounds.y + win.bounds.height, compact.y + compact.height, 'pet bottom stays on screen');
    assert.deepEqual(layoutMessages(win), [{ size: 124, expanded: false, completionInset: 88 }]);
    assert.equal(win.messages.length, 1); assert.equal(win.boundsCalls.length, 1);
    assert.equal(h.call('pet:get-state').completionInset, 88);
    win.webContents.emit('did-finish-load');
    assert.equal(win.messages.at(-1)[0], 'pet:state'); assert.equal(win.messages.at(-1)[1].completionInset, 88);
    win.messages.length = 0;
    h.call('pet:completion-visible', false); h.call('pet:completion-visible', false);
    assert.deepEqual(win.bounds, compact); assert.equal(win.boundsCalls.length, 2);
    assert.deepEqual(layoutMessages(win), [{ size: 124, expanded: false, completionInset: 0 }]);
    assert.equal(win.messages.length, 1); assert.equal(h.call('pet:get-state').snapshot, snapshot);
    assert.equal(h.writes.length, 0); assert.equal(h.windows.length, 1); assert.equal(h.timers.size, timers);
    assert.equal(win.focusCount, 0); assert.equal(win.showCount, shows); assert.equal(win.moveTopCount, raised);
    assert.deepEqual(bridgeActivity(h), activity);
  });
}

test('completion clips inset at work-area top, including negative displays, without moving or widening pet', t => {
  for (const top of [24, -876]) {
    for (const available of [0, 1, 47, 88, 120]) {
      const prefs = { ...JSON.parse(middlePrefs()), position: { x: -700, y: top + available } };
      const h = harness(t, JSON.stringify(prefs)); h.state.area = { x: -1440, y: top, width: 1440, height: 876 };
      h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show'); win.messages.length = 0;
      const compact = plain(win.bounds), inset = Math.min(available, 88);
      h.call('pet:completion-visible', true);
      assert.deepEqual(win.bounds, { ...compact, y: compact.y - inset, height: compact.height + inset });
      assert.equal(h.call('pet:get-state').completionInset, inset);
      assert.equal(layoutMessages(win).at(-1).completionInset, inset);
      h.call('pet:completion-visible', false);
      assert.deepEqual(win.bounds, compact); assert.equal(h.writes.length, 0);
      assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
    }
  }
});

for (const gesture of ['drag', 'resize']) {
  test(`completion dismisses before ${gesture}, rejects late visibility and saves logical geometry once`, t => {
    const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show');
    const compact = plain(win.bounds);
    h.call('pet:completion-visible', true); win.messages.length = 0;
    h.call(`pet:${gesture}-start`);
    assert.deepEqual(win.bounds, compact); assert.equal(h.call('pet:get-state').completionInset, 0);
    const messages = win.messages.length;
    h.call('pet:completion-visible', true); h.call('pet:completion-visible', false);
    assert.equal(win.messages.length, messages, 'late requests do not change an active gesture');
    h.state.cursor = { x: 140, y: 120 }; h.tick();
    assert.equal(h.writes.length, 0);
    h.call(`pet:${gesture}-end`);
    const expected = gesture === 'drag' ? { x: 440, y: 570, width: 184, height: 168 }
      : { x: 400, y: 550, width: 214, height: 198 };
    assert.deepEqual(win.bounds, expected); assert.equal(h.writes.length, 1);
    assert.deepEqual(savedPrefs(h).position, { x: expected.x, y: expected.y });
    assert.equal(savedPrefs(h).size, gesture === 'drag' ? 124 : 154);
    assert.equal('completionInset' in savedPrefs(h), false); assert.equal('completionVisible' in savedPrefs(h), false);
    h.call('pet:completion-visible', true); h.call('pet:completion-visible', false);
    assert.deepEqual(win.bounds, expected); assert.equal(h.writes.length, 1);
    assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
  });
}

test('completion never feeds native padding into keyboard resize or display reposition persistence', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show');
  h.call('pet:completion-visible', true); win.messages.length = 0;
  h.call('pet:set-size', 132);
  assert.deepEqual(win.bounds, { x: 400, y: 462, width: 192, height: 264 });
  assert.deepEqual(savedPrefs(h).position, { x: 400, y: 550 }); assert.equal(savedPrefs(h).size, 132);
  h.state.area = { ...area, y: 520, height: 380 }; h.screen.emit('display-metrics-changed');
  assert.deepEqual(win.bounds, { x: 400, y: 520, width: 192, height: 206 });
  assert.equal(layoutMessages(win).at(-1).completionInset, 30); assert.equal(h.writes.length, 1);
  h.call('pet:completion-visible', false);
  assert.deepEqual(win.bounds, { x: 400, y: 550, width: 192, height: 176 });
  assert.equal(h.writes.length, 1); assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
});

test('expanded completion has no padding and collapse cannot revive the previous inset', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show');
  const compact = plain(win.bounds);
  h.call('pet:completion-visible', true); h.call('pet:expanded', true);
  assert.deepEqual(win.bounds, plain(h.resizePetBounds(compact, true)));
  assert.equal(h.call('pet:get-state').completionInset, 0);
  assert.equal(layoutMessages(win).at(-1).completionInset, 0);
  const messages = win.messages.length, calls = win.boundsCalls.length, focused = win.focusCount;
  h.call('pet:completion-visible', true); h.call('pet:completion-visible', false);
  assert.equal(win.messages.length, messages); assert.equal(win.boundsCalls.length, calls); assert.equal(win.focusCount, focused);
  h.call('pet:expanded', false);
  assert.deepEqual(win.bounds, compact); assert.equal(h.call('pet:get-state').completionInset, 0);
  assert.equal(h.writes.length, 0);
});

test('completion IPC accepts only primitive booleans from current trusted main frame', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show');
  const compact = plain(win.bounds); win.messages.length = 0;
  for (const value of ['true', 'false', 1, 0, null, undefined, {}, [], new Boolean(true),
    { [Symbol.toPrimitive]() { throw new Error('never coerce IPC input'); } }]) h.call('pet:completion-visible', value);
  const handler = h.handlers.get('pet:completion-visible');
  for (const event of [{ sender: {}, senderFrame: win.webContents.mainFrame },
    { sender: win.webContents, senderFrame: {} }, { sender: win.webContents },
    { sender: win.webContents, senderFrame: null }]) handler(event, true);
  assert.deepEqual(win.bounds, compact); assert.equal(win.messages.length, 0); assert.equal(h.writes.length, 0);
  h.call('pet:completion-visible', true); assert.equal(h.call('pet:get-state').completionInset, 88);
  const stale = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  h.pet.setEnabled(false); assert.doesNotThrow(() => handler(stale, true));
  h.pet.setEnabled(true); const replacement = h.windows.at(-1); replacement.emit('ready-to-show');
  handler(stale, true); assert.equal(h.call('pet:get-state').completionInset, 0);
  assert.deepEqual(replacement.bounds, compact);
  h.pet.dispose(); assert.equal(h.handlers.has('pet:completion-visible'), false);
});

test('completion inset is ephemeral across hidden, locked, suspended and closed windows', t => {
  for (const event of ['hide', 'lock-screen', 'suspend', 'closed']) {
    const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.emit('ready-to-show');
    const compact = plain(win.bounds); h.call('pet:completion-visible', true);
    if (event === 'hide') win.hide();
    else if (event === 'closed') win.destroy();
    else h.powerMonitor.emit(event);
    if (event !== 'closed') {
      assert.deepEqual(win.bounds, compact); assert.equal(h.call('pet:get-state').completionInset, 0);
      h.call('pet:completion-visible', true); assert.equal(h.call('pet:get-state').completionInset, 0);
    }
    if (event === 'lock-screen' || event === 'suspend') h.powerMonitor.emit(event === 'lock-screen' ? 'unlock-screen' : 'resume');
    else h.pet.start();
    assert.equal(h.call('pet:get-state').completionInset, 0); assert.deepEqual(h.windows.at(-1).bounds, compact);
    assert.equal(h.writes.length, 0);
  }
});

test('size helpers preserve default geometry and bottom-right anchors at all sizes', t => {
  const h = harness(t);
  for (const size of [80, 124, 200, 280]) {
    assert.deepEqual(plain(h.petWindowSize(false, size)), { width: size + 60, height: size + 44 });
    assert.deepEqual(plain(h.petWindowSize(true, size)), { width: 520, height: size + 528 });
    const compact = { x: -700, y: 300, ...h.petWindowSize(false, size) };
    const expanded = h.resizePetBounds(compact, true, size);
    assert.equal(expanded.x + expanded.width, compact.x + compact.width);
    assert.equal(expanded.y + expanded.height, compact.y + compact.height);
    assert.deepEqual(plain(h.resizePetBounds(expanded, false, size)), plain(compact));
  }
  assert.deepEqual(plain(h.petWindowSize(false)), { width: 184, height: 168 });
  assert.equal(h.petWindowSize(true, 280).height, 808);
});

test('saved size restores with compact position and old preferences default without writing', t => {
  const h = harness(t, middlePrefs(208)); h.pet.start();
  assert.deepEqual(plain(h.windows[0].bounds), { x: 400, y: 550, width: 268, height: 252 });
  assert.equal(h.call('pet:get-state').size, 208);
  assert.equal(h.windows[0].options.resizable, false);
  assert.equal(h.writes.length, 0);
  for (const stored of [undefined, '{"enabled":true}', '{"size":"200"}', '{"size":null}', 'null']) {
    const old = harness(t, stored); old.pet.start();
    assert.equal(old.call('pet:get-state').size, 124);
    assert.equal(old.windows[0].bounds.width, 184);
    assert.equal(old.writes.length, 0);
  }
  for (const [size, expected] of [[-5, 80], [281, 280], [200.7, 201]]) {
    const normalized = harness(t, middlePrefs(size)); normalized.pet.start();
    assert.equal(normalized.call('pet:get-state').size, expected);
  }
});

test('keyboard/reset sizing anchors compact top-left and emits layout only', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0];
  win.messages.length = 0;
  h.call('pet:set-size', 132);
  assert.deepEqual(win.bounds, { x: 400, y: 550, width: 192, height: 176 });
  assert.deepEqual(layoutMessages(win), [{ size: 132, expanded: false, completionInset: 0 }]);
  assert.equal(win.messages.length, 1);
  assert.equal(h.writes.length, 1);
  assert.equal(savedPrefs(h).size, 132);
  assert.deepEqual(savedPrefs(h).position, { x: 400, y: 550 });
  h.call('pet:set-size', 132); h.call('pet:set-size', 132.1);
  assert.equal(h.writes.length, 1); assert.equal(win.boundsCalls.length, 1); assert.equal(win.messages.length, 1);
  h.call('pet:set-size', 124);
  assert.equal(h.writes.length, 2); assert.equal(win.bounds.width, 184);
  assert.equal(h.timers.size, 0); assert.equal(h.state.cursorReads, 0);
  const restored = harness(t, h.writes.at(-1)[1]); restored.pet.start();
  assert.deepEqual(plain(restored.windows[0].bounds), win.bounds);
});

test('resize projects both cursor axes, locks top-left, and only updates changed layout', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.messages.length = 0;
  h.call('pet:resize-start'); h.call('pet:resize-start');
  assert.equal(h.timers.size, 2);
  assert.deepEqual([...h.timerMeta.values()], [{ kind: 'interval', ms: 32 }, { kind: 'timeout', ms: 30000 }]);
  assert.deepEqual(layoutMessages(win), [{ size: 124, expanded: false, completionInset: 0, resizing: true }]);
  h.state.cursor = { x: 140, y: 120 }; h.tick();
  assert.equal(h.call('pet:get-state').size, 154);
  assert.deepEqual(win.bounds, { x: 400, y: 550, width: 214, height: 198 });
  h.tick(); h.tick();
  assert.equal(win.boundsCalls.length, 1); assert.equal(win.messages.length, 2);
  h.state.cursor = { x: 60, y: 120 }; h.tick();
  assert.equal(h.call('pet:get-state').size, 114);
  assert.equal(h.writes.length, 0, 'no disk writes during gesture');
  assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
  assert.equal(h.call('pet:resize-end'), true);
  assert.equal(h.call('pet:resize-end'), false);
  assert.equal(h.writes.length, 1); assert.equal(savedPrefs(h).size, 114); assert.equal(h.timers.size, 0);
  assert.deepEqual(layoutMessages(win).at(-1), { size: 114, expanded: false, completionInset: 0, resizing: false });
  const count = win.messages.length; h.tick(); assert.equal(win.messages.length, count);
});

for (const [cursor, expected] of [[{ x: 9000, y: 9000 }, 280], [{ x: -9000, y: -9000 }, 80], [{ x: 140, y: 60 }, 124]]) {
  test(`resize cursor ${JSON.stringify(cursor)} clamps/projects to ${expected}`, t => {
    const h = harness(t, middlePrefs()); h.pet.start(); h.call('pet:resize-start');
    h.state.cursor = cursor; h.tick(); h.call('pet:resize-end');
    assert.equal(h.call('pet:get-state').size, expected);
    assert.equal(h.writes.length, expected === 124 ? 0 : 1);
    assert.equal(h.timers.size, 0);
  });
}

test('unchanged and round-trip gestures do not save or send whole snapshots', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.messages.length = 0;
  h.call('pet:resize-start'); h.tick(); h.call('pet:resize-end');
  assert.equal(h.writes.length, 0); assert.equal(win.boundsCalls.length, 0);
  assert.deepEqual(layoutMessages(win).map(v => v.resizing), [true, false]);
  h.call('pet:resize-start'); h.state.cursor = { x: 120, y: 120 }; h.tick();
  h.state.cursor = { x: 100, y: 100 }; h.tick(); h.call('pet:resize-end');
  assert.equal(h.writes.length, 0);
  assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
});

test('expanded resize preserves compact origin and collapses to the new size', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0];
  h.call('pet:expanded', true); win.messages.length = 0;
  h.call('pet:resize-start'); h.state.cursor = { x: 176, y: 176 }; h.tick(); h.call('pet:resize-end');
  assert.equal(h.call('pet:get-state').size, 200);
  assert.deepEqual(win.bounds, { x: 140, y: 66, width: 520, height: 728 });
  assert.deepEqual(savedPrefs(h).position, { x: 400, y: 550 });
  assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
  h.call('pet:expanded', false);
  assert.deepEqual(win.bounds, { x: 400, y: 550, width: 260, height: 244 });
  h.call('pet:expanded', true); h.call('pet:set-size', 208); h.call('pet:expanded', false);
  assert.deepEqual(win.bounds, { x: 400, y: 550, width: 268, height: 252 });
});

test('expanded movement persists the compact position using saved size', t => {
  const h = harness(t, middlePrefs(200)); h.pet.start(); const win = h.windows[0];
  h.call('pet:expanded', true); h.call('pet:drag-start'); h.state.cursor = { x: 130, y: 130 };
  h.call('pet:drag-end');
  assert.equal(savedPrefs(h).size, 200);
  assert.deepEqual(savedPrefs(h).position, { x: 430, y: 580 });
  h.call('pet:expanded', false);
  assert.deepEqual(win.bounds, { x: 430, y: 580, width: 260, height: 244 });
});

test('drag and resize are exclusive, mouse-through is ignored until gestures finish', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0];
  h.call('pet:interactive', false); h.call('pet:drag-start');
  h.state.cursor = { x: 110, y: 110 }; h.call('pet:resize-start');
  assert.equal(h.timers.size, 2); assert.equal(h.writes.length, 1);
  h.call('pet:interactive', false); assert.deepEqual(plain(win.ignored.at(-1)), [false, { forward: true }]);
  h.state.cursor = { x: 130, y: 130 }; h.tick();
  h.call('pet:drag-end'); assert.equal(h.timers.size, 2, 'stale drag-end cannot stop resize');
  h.call('pet:drag-start'); assert.equal(h.writes.length, 2); assert.equal(h.timers.size, 2);
  assert.deepEqual(layoutMessages(win).at(-1), { size: 144, expanded: false, completionInset: 0, resizing: false });
  h.call('pet:resize-end'); assert.equal(h.timers.size, 2, 'stale resize-end cannot stop drag');
  h.call('pet:drag-end'); h.call('pet:interactive', false);
  assert.equal(h.timers.size, 0); assert.deepEqual(plain(win.ignored.at(-1)), [true, { forward: true }]);
});

test('set-size rejects untrusted/invalid input, normalizes finite input and closes gesture once', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0]; win.messages.length = 0;
  for (const channel of ['pet:resize-start', 'pet:resize-end', 'pet:set-size']) {
    h.handlers.get(channel)({ sender: {}, senderFrame: {} }, 200);
    h.handlers.get(channel)({ sender: win.webContents, senderFrame: {} }, 200);
  }
  for (const value of [NaN, Infinity, -Infinity, '200', null, undefined, {}, []]) h.call('pet:set-size', value);
  assert.equal(h.timers.size, 0); assert.equal(h.writes.length, 0); assert.equal(win.messages.length, 0);
  h.call('pet:resize-start'); h.state.cursor = { x: 120, y: 120 }; h.tick();
  h.call('pet:set-size', 200.7);
  assert.equal(h.call('pet:get-state').size, 201); assert.equal(h.timers.size, 0); assert.equal(h.writes.length, 1);
  assert.equal(layoutMessages(win).filter(v => v.resizing === false).length, 1);
  h.call('pet:set-size', -1); assert.equal(h.call('pet:get-state').size, 80);
  h.call('pet:set-size', 9999); assert.equal(h.call('pet:get-state').size, 280);
  assert.ok(win.messages.every(([channel]) => channel === 'pet:layout'));
});

test('work area limits only compact size and clamps the expanded panel, including negative coordinates', t => {
  const h = harness(t, middlePrefs(280));
  h.state.area = { x: -1200, y: -800, width: 800, height: 600 }; h.pet.start();
  const win = h.windows[0], compact = plain(win.bounds); h.writes.length = 0;
  h.call('pet:expanded', true);
  assert.equal(h.call('pet:get-state').size, 280);
  assert.equal(win.bounds.height, 600);
  assert.ok(win.bounds.x >= -1200 && win.bounds.x + win.bounds.width <= -400);
  assert.equal(win.bounds.y, -800); assert.equal(h.writes.length, 0);
  h.call('pet:expanded', false);
  assert.deepEqual(win.bounds, compact);
  assert.equal(win.bounds.width, 340); assert.equal(win.bounds.height, 324);
  const small = harness(t, middlePrefs(280)); small.state.area = { x: -500, y: -200, width: 300, height: 240 }; small.pet.start();
  assert.equal(small.call('pet:get-state').size, 196);
  assert.equal(small.windows[0].bounds.height, 240);
  assert.equal(savedPrefs(small).size, 196);
  small.call('pet:expanded', true);
  assert.equal(small.call('pet:get-state').size, 196);
  assert.ok(small.windows[0].bounds.height <= 240 && small.windows[0].bounds.width <= 300);
  small.call('pet:expanded', false);
  assert.equal(small.call('pet:get-state').size, 196);
  assert.equal(small.windows[0].bounds.width, 256);
});

for (const size of [80, 124, 200, 280]) {
  test(`full panel toggles preserve size ${size}, bottom-right position and preferences when space permits`, t => {
    const h = harness(t, middlePrefs(size)); h.pet.start(); const win = h.windows[0];
    const compact = plain(win.bounds), activity = bridgeActivity(h);
    for (let i = 0; i < 3; i++) {
      h.call('pet:expanded', true);
      assert.deepEqual(win.bounds, { x: compact.x + compact.width - 520, y: compact.y - 484, width: 520, height: size + 528 });
      assert.equal(h.call('pet:get-state').size, size);
      assert.equal(win.bounds.y + win.bounds.height, compact.y + compact.height);
      h.call('pet:expanded', false); assert.deepEqual(win.bounds, compact);
    }
    assert.equal(h.writes.length, 0); assert.equal(h.windows.length, 1); assert.equal(h.timers.size, 0);
    assert.deepEqual(bridgeActivity(h), activity);
  });
}

for (const platform of ['darwin', 'win32']) {
  test(`720px work area clips the 808px panel without persisting a smaller avatar on ${platform}`, t => {
    const options = platform === 'win32' ? { platform, lockedScope: 'all', externalState: true } : { platform };
    const initial = { ...JSON.parse(middlePrefs(280)), position: { x: 900, y: 350 } };
    const h = harness(t, JSON.stringify(initial), options);
    h.state.area = { x: 0, y: 24, width: 1280, height: 720 }; h.pet.start();
    const win = h.windows[0], activity = bridgeActivity(h);
    for (const event of [{ sender: {}, senderFrame: {} }, { sender: win.webContents, senderFrame: {} }]) {
      h.handlers.get('pet:expanded')(event, true);
    }
    assert.equal(h.call('pet:get-state').expanded, false); assert.equal(win.bounds.width, 340);
    if (platform === 'win32') h.pet.setSnapshot({ ...h.call('pet:get-state').snapshot, connection: 'online', total: 7 });
    for (let i = 0; i < 3; i++) {
      h.call('pet:expanded', true);
      assert.deepEqual(win.bounds, { x: 720, y: 24, width: 520, height: 720 });
      assert.equal(h.call('pet:get-state').size, 280);
      assert.equal(h.petWindowSize(true, 280).height, 808);
      assert.ok(win.bounds.height - (280 + 44) < 484, 'native clamp leaves a smaller panel, not a smaller avatar');
      assert.equal(savedPrefs(h).size, 280);
      assert.deepEqual(savedPrefs(h).position, { x: 900, y: 420 });
      const writes = h.writes.length, updates = win.boundsCalls.length;
      h.call('pet:set-size', 280); h.call('pet:resize-start'); h.tick(); h.call('pet:resize-end');
      assert.equal(win.boundsCalls.length, updates); assert.equal(h.writes.length, writes);
      h.call('pet:expanded', false);
      assert.deepEqual(win.bounds, { x: 900, y: 420, width: 340, height: 324 });
    }
    assert.equal(h.writes.length, 1); assert.equal(h.timers.size, 0); assert.equal(h.windows.length, 1);
    assert.deepEqual(bridgeActivity(h), activity);
    if (platform === 'win32') {
      h.call('pet:scope', 'local');
      assert.equal(h.call('pet:get-state').scopeLocked, true);
      assert.equal(h.call('pet:get-state').snapshot.scope, 'all');
      assert.equal(h.call('pet:get-state').snapshot.total, 7); assert.equal(h.bridges[0].starts.length, 0);
    }
    const restored = harness(t, h.writes.at(-1)[1], options); restored.state.area = h.state.area; restored.pet.start();
    assert.equal(restored.call('pet:get-state').size, 280);
    assert.deepEqual(plain(restored.windows[0].bounds), plain(win.bounds));
  });
}

test('resize clamps screen edges without oscillating layout or writing every tick', t => {
  const h = harness(t, JSON.stringify({ size: 124, position: { x: -200, y: -190 } }));
  h.state.area = { x: -1000, y: -700, width: 1000, height: 700 }; h.pet.start(); const win = h.windows[0];
  h.call('pet:resize-start'); h.state.cursor = { x: 256, y: 256 }; h.tick();
  assert.deepEqual(win.bounds, { x: -340, y: -324, width: 340, height: 324 });
  const updates = win.boundsCalls.length; h.tick(); h.tick(); assert.equal(win.boundsCalls.length, updates);
  assert.equal(h.writes.length, 0); h.call('pet:resize-end');
  assert.equal(h.writes.length, 1); assert.deepEqual(savedPrefs(h).position, { x: -340, y: -324 });
});

test('display changes finish resize without cursor warp, clamp panel and preserve avatar size', t => {
  const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0];
  h.call('pet:expanded', true); h.call('pet:resize-start'); h.state.cursor = { x: 176, y: 176 }; h.tick();
  h.state.area = { x: -800, y: -500, width: 800, height: 500 };
  h.state.cursor = { x: -5000, y: -5000 }; const reads = h.state.cursorReads;
  h.screen.emit('display-removed');
  assert.equal(h.state.cursorReads, reads); assert.equal(h.timers.size, 0);
  assert.equal(h.call('pet:get-state').size, 200); assert.equal(win.bounds.height, 500);
  assert.equal(h.writes.length, 1); assert.equal(savedPrefs(h).size, 200);
  assert.equal(layoutMessages(win).filter(v => v.resizing === false).length, 1);
  h.screen.emit('display-metrics-changed'); assert.equal(h.writes.length, 1);
});

for (const finish of ['resize-end', 'blur', 'Escape', 'suspend', 'lock-screen', 'disable', 'dispose', 'deadline', 'native-close', 'closed', 'renderer-gone']) {
  test(`${finish} finishes resize, saves once and clears timers and stale callbacks`, t => {
    const h = harness(t, middlePrefs()); h.pet.start(); const win = h.windows[0];
    h.call('pet:resize-start'); h.state.cursor = { x: 132, y: 132 }; h.tick();
    const callbacks = [...h.timers.values()];
    if (finish === 'resize-end') h.call('pet:resize-end');
    else if (finish === 'blur') win.emit('blur');
    else if (finish === 'Escape') win.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
    else if (finish === 'suspend' || finish === 'lock-screen') h.powerMonitor.emit(finish);
    else if (finish === 'disable') h.pet.setEnabled(false);
    else if (finish === 'dispose') h.pet.dispose();
    else if (finish === 'deadline') h.tick('timeout');
    else if (finish === 'native-close') win.emit('close', { preventDefault() {} });
    else if (finish === 'closed') win.destroy();
    else win.webContents.emit('render-process-gone');
    assert.equal(h.timers.size, 0); assert.equal(h.writes.length, 1); assert.equal(savedPrefs(h).size, 156);
    assert.deepEqual(savedPrefs(h).position, { x: 400, y: 550 });
    if (finish !== 'closed') assert.equal(layoutMessages(win).filter(v => v.resizing === false).length, 1);
    const updates = win.boundsCalls.length, messages = win.messages.length, reads = h.state.cursorReads;
    h.state.cursor = { x: 900, y: 900 }; callbacks.forEach(fn => fn());
    assert.equal(win.boundsCalls.length, updates); assert.equal(win.messages.length, messages);
    assert.equal(h.state.cursorReads, reads); assert.equal(h.writes.length, 1);
    if (finish === 'suspend' || finish === 'lock-screen') {
      h.call('pet:resize-start'); h.call('pet:drag-start'); h.call('pet:set-size', 200);
      assert.equal(h.timers.size, 0); assert.equal(h.writes.length, 1);
    }
  });
}

test('initial/reloaded renderer receives size and stale window events cannot affect replacement', t => {
  const h = harness(t, middlePrefs(200)); h.pet.start(); const old = h.windows[0];
  old.messages.length = 0; old.webContents.emit('did-finish-load');
  assert.equal(old.messages.at(-1)[0], 'pet:state'); assert.equal(old.messages.at(-1)[1].size, 200);
  h.pet.setEnabled(false); h.pet.setEnabled(true); const win = h.windows[1];
  assert.equal(win.bounds.width, 260);
  h.call('pet:resize-start'); h.state.cursor = { x: 120, y: 120 }; h.tick();
  const writes = h.writes.length, messages = win.messages.length;
  old.emit('blur'); old.emit('close', { preventDefault() {} }); old.emit('closed'); old.emit('ready-to-show');
  old.webContents.emit('did-finish-load');
  old.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
  h.handlers.get('pet:set-size')({ sender: old.webContents, senderFrame: old.webContents.mainFrame }, 80);
  assert.equal(h.pet.enabled, true); assert.equal(h.timers.size, 2);
  assert.equal(h.writes.length, writes); assert.equal(win.messages.length, messages);
  assert.equal(h.call('pet:get-state').size, 220);
});

for (const gesture of ['resize', 'drag']) {
  test(`queued old ${gesture} callbacks cannot sample or end a replacement gesture`, t => {
    const h = harness(t, middlePrefs()); h.pet.start();
    h.call(`pet:${gesture}-start`); const callbacks = [...h.timers.values()];
    h.call(`pet:${gesture}-end`); h.call(`pet:${gesture}-start`);
    const reads = h.state.cursorReads, messages = h.windows[0].messages.length;
    h.state.cursor = { x: 140, y: 140 }; callbacks.forEach(fn => fn());
    assert.equal(h.timers.size, 2); assert.equal(h.state.cursorReads, reads);
    assert.equal(h.windows[0].messages.length, messages); assert.equal(h.writes.length, 0);
    h.tick(); h.call(`pet:${gesture}-end`);
    assert.equal(h.writes.length, 1); assert.equal(h.timers.size, 0);
  });
}

test('expand, collapse and compact Escape finalize changed resize with one final preference write', t => {
  for (const expanded of [false, true]) {
    const h = harness(t, middlePrefs()); h.pet.start(); h.call('pet:expanded', expanded);
    h.call('pet:resize-start'); h.state.cursor = { x: 116, y: 116 }; h.tick();
    h.call('pet:expanded', !expanded);
    assert.equal(h.timers.size, 0); assert.equal(h.writes.length, 1); assert.equal(savedPrefs(h).size, 140);
    assert.deepEqual(savedPrefs(h).position, { x: 400, y: 550 });
    assert.equal(h.call('pet:get-state').expanded, !expanded);
  }
});

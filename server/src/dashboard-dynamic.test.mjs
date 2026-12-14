import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as flushPromises } from 'node:timers/promises';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const sharedScript = readFileSync(new URL('../public/session-view.js', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);

const session = (agent, label, overrides = {}) => ({
  agent, label, sessionId: `${agent}-1`, state: 'BUSY', sinceSec: 3,
  project: 'demo', title: 'Example session', ...overrides,
});
const summary = (id, label, overrides = {}) => ({
  id, label, state: 'BUSY', sessionCount: 1, ...overrides,
});
const snapshot = (sessions = [], agents = []) => ({ sessions, agents, ts: 12345 });
const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

// Run the shared view before both production scripts. No real timers, network or browser.
async function dashboard(initial = snapshot(), { search = '', hash = '', beep = null } = {}) {
  const canvasCalls = [];
  const canvas = Object.fromEntries([
    'save', 'restore', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'stroke',
    'fill', 'ellipse', 'arc', 'fillRect', 'fillText',
  ].map(name => [name, (...args) => canvasCalls.push([name, ...args])]));
  canvas.measureText = text => ({ width: String(text).length * 8 });
  class Element {
    constructor(id = '') {
      this.id = id;
      this.value = '';
      this.innerHTML = '';
      this.textContent = '';
      this.style = {};
      this.dataset = {};
      this.children = [];
      this.checked = true;
      const classes = new Set();
      this.classList = {
        toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); },
      };
      this.listeners = new Map();
      this.width = 480;
      this.height = 320;
    }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    getBoundingClientRect() { return { x: 12, y: 12, left: 12, top: 12, width: 480, height: 320 }; }
    getContext() { return canvas; }
    replaceChildren(...children) { this.children = children; }
  }
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)]
    .map(([, id]) => [id, new Element(id)]));
  elements.get('agent').value = 'claude';
  elements.get('sess').value = 's1';
  elements.get('proj').value = '/Users/me/demo';
  const buttons = [...html.matchAll(/<button data-st="([^"]+)"/g)].map(([, st]) => {
    const element = new Element();
    element.dataset.st = st;
    return element;
  });
  const tabs = ['sim', 'agents', 'server'].map(tab => {
    const element = new Element();
    element.dataset.tab = tab;
    return element;
  });
  const responses = new Map([
    ['/api/snapshot', initial],
    ['/api/raw?limit=60', { stats: { total: 0, parsed: 0, failed: 0 }, events: [] }],
    ['/api/diag/backfill', { found: 0, counts: {}, sessions: [] }],
    ['/debug/emit', { ok: true }],
  ]);
  const streams = [];
  const requests = [];
  const timers = new Map();
  let nextTimer = 0;
  const listeners = new Map();
  const context = vm.createContext({
    document: {
      documentElement: new Element('html'),
      getElementById(id) {
        assert.ok(elements.has(id), `Unexpected DOM element: ${id}`);
        return elements.get(id);
      },
      createElement(tag) { assert.equal(tag, 'option'); return new Element(); },
      querySelectorAll(selector) {
        if (selector === '[data-st]') return buttons;
        if (selector === '#tabs button') return tabs;
        if (selector === '.tabpane') return ['sim', 'agents', 'server'].map(tab => elements.get(`pane-${tab}`));
        throw new Error(`Unexpected selector: ${selector}`);
      },
    },
    location: { origin: 'http://example.invalid', hostname: 'localhost', pathname: '/', search, hash },
    history: { replaceState() {} },
    URLSearchParams,
    localStorage: { getItem() { return beep; }, setItem() {} },
    addEventListener(name, listener) { listeners.set(name, listener); },
    setInterval(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearInterval(id) { timers.delete(id); },
    fetch: async (path, options) => {
      requests.push({ path, options });
      const url = new URL(path, 'http://example.invalid');
      url.searchParams.delete('token');
      const key = url.pathname + url.search;
      assert.ok(responses.has(key), `Unexpected request: ${path}`);
      return { ok: true, json: async () => structuredClone(responses.get(key)) };
    },
    EventSource: class {
      constructor(path) { this.path = path; streams.push(this); }
    },
  });
  context.window = context;
  assert.equal(scripts.length, 2);
  assert.match(html, /<script src="\.\/session-view\.js"><\/script>\s*<script>/);
  vm.runInContext(sharedScript, context, { filename: 'session-view.js' });
  for (const [index, script] of scripts.entries()) {
    vm.runInContext(script, context, { filename: `index.html#script-${index + 1}` });
  }
  // Drain cross-context promise chains without invoking the mocked intervals.
  await flushPromises();
  assert.equal(streams.length, 1);
  return {
    context, elements, streams, responses, requests, canvasCalls, buttons, timers, listeners,
    send(data) { streams[0].onmessage({ data: JSON.stringify(data) }); },
    options() { return Array.from(elements.get('agentOptions').children, option => ({ id: option.value, label: option.label })); },
    showAgents() { context.switchTab('agents'); },
  };
}

test('snapshot + SSE discover and rename agents immediately, without replacing the input or opening another stream', async () => {
  const page = await dashboard(snapshot([], [summary('claude', 'Claude Code', { state: 'OFFLINE', sessionCount: 0 })]));
  assert.match(html, /<input[^>]+id="agent"[^>]+list="agentOptions"/);
  assert.deepEqual(page.options(), [{ id: 'claude', label: 'Claude Code' }]);
  page.showAgents();
  page.elements.get('agent').value = 'new-custom-agent';
  page.send(snapshot([session('nova', 'Nova 插件')], [summary('nova', 'Nova 插件')]));
  assert.deepEqual(page.options(), [{ id: 'nova', label: 'Nova 插件' }]);
  assert.equal(page.elements.get('agent').value, 'new-custom-agent');
  assert.match(page.elements.get('agAgg').innerHTML, /Nova 插件/);
  assert.match(page.elements.get('agRows').innerHTML, /Nova 插件/);
  assert.doesNotMatch(page.elements.get('agAgg').innerHTML, /claude|codex|pi|workbuddy/);
  assert.ok(page.canvasCalls.some(([method, text]) => method === 'fillText' && text === 'Example session'));
  page.send(snapshot([session('nova', 'Nova 已改名')], [summary('nova', 'Nova 已改名')]));
  assert.equal(page.options()[0].label, 'Nova 已改名');
  assert.match(page.elements.get('agRows').innerHTML, /Nova 已改名/);
  assert.match(page.elements.get('agAgg').innerHTML, /Nova 已改名/);
  assert.equal(page.streams.length, 1);
  // Debug controls send the typed ID, not a product whitelist or display label.
  await page.buttons[0].onclick();
  const emitted = page.requests.find(request => request.path === '/debug/emit');
  assert.equal(JSON.parse(emitted.options.body).agent, 'new-custom-agent');
  page.elements.get('agent').value = 'nova';
  page.send(snapshot());
  assert.equal(page.elements.get('agent').value, 'nova');
  assert.deepEqual(page.options(), []);
  assert.match(page.elements.get('agAgg').innerHTML, /暂无 Agent/);
});

test('HTTP fallback, summary-only frames and session-only frames all refresh dynamic options and cards', async () => {
  const page = await dashboard();
  page.showAgents();
  page.responses.set('/api/snapshot', snapshot([], [summary('remote', 'Remote 插件', { state: 'OFFLINE', sessionCount: 0 })]));
  await page.context.pullSnapshot();
  assert.equal(page.options()[0].id, 'remote');
  assert.match(page.elements.get('agAgg').innerHTML, /Remote 插件/);
  page.send({ agents: [summary('remote', 'Remote 新名称', { state: 'OFFLINE', sessionCount: 0 })], ts: 2 });
  assert.equal(page.options()[0].label, 'Remote 新名称');
  assert.match(page.elements.get('agAgg').innerHTML, /Remote 新名称/);
  assert.equal(page.context.__sim.getSessions().length, 0);
  page.send({ sessions: [session('session-only', '会话插件'), session('no-label', undefined)], ts: 3 });
  assert.deepEqual(page.options(), [
    { id: 'session-only', label: '会话插件' }, { id: 'no-label', label: 'no-label' },
  ]);
  assert.match(page.elements.get('agAgg').innerHTML, /会话插件/);
  assert.match(page.elements.get('agRows').innerHTML, />no-label</);
  const previous = page.elements.get('agAgg').innerHTML;
  page.streams[0].onmessage({ data: '{not json' });
  page.send({ ts: 4 });
  assert.equal(page.elements.get('agAgg').innerHTML, previous);
});

test('aggregation uses actual union, preserves labels and counts all sessions including IDLE', async () => {
  const page = await dashboard();
  page.showAgents();
  page.send(snapshot([
    session('mixed', 'Mixed', { state: 'BUSY' }),
    session('mixed', 'Mixed', { sessionId: 'two', state: 'WAITING' }),
    session('mixed', 'Mixed', { sessionId: 'three', state: 'IDLE' }),
    session('session-only', 'From session'),
  ], [summary('mixed', 'Plugin label', { state: 'ERROR', sessionCount: 2 }), summary('offline', 'Offline', { state: 'OFFLINE', sessionCount: 0 })]));
  const views = Array.from(page.context.__sim.getAgents());
  assert.deepEqual(views.map(view => view.id), ['mixed', 'offline', 'session-only']);
  assert.equal(views[0].state, 'ERROR', 'Use aggregate state supplied by the center');
  assert.equal(views[0].label, 'Plugin label');
  assert.equal(views[0].sessionCount, 3);
  assert.match(page.elements.get('agAgg').innerHTML, /3 会话/);
  page.send({ sessions: [session('mixed', 'Mixed'), session('mixed', 'Mixed', { sessionId: 'two', state: 'WAITING' })] });
  assert.equal(page.context.__sim.getAgents()[0].state, 'WAITING');
});

test('prototype-like IDs are grouped safely and use a generic icon; built-in icon paths still work', async () => {
  const page = await dashboard();
  page.showAgents();
  const ids = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'new-plugin'];
  page.send(snapshot(ids.map(id => session(id, undefined))));
  assert.deepEqual(page.options().map(option => option.id), ids);
  for (const id of ids) {
    assert.match(page.elements.get('agAgg').innerHTML, new RegExp(`>${id}<`));
    page.canvasCalls.length = 0;
    page.context.drawAgentIcon(page.elements.get('c320').getContext(), id, 10, 10, 5);
    assert.equal(page.canvasCalls.filter(([name]) => name === 'arc').length, 1, id);
  }
  for (const id of ['claude', 'codex', 'pi', 'workbuddy']) {
    page.canvasCalls.length = 0;
    page.context.drawAgentIcon(page.elements.get('c320').getContext(), id, 10, 10, 5);
    assert.equal(page.canvasCalls.filter(([name]) => name === 'arc').length, 0, id);
    assert.ok(page.canvasCalls.some(([name]) => name === 'stroke' || name === 'fill'), id);
  }
  assert.equal(vm.runInContext('Object.prototype.total', page.context), undefined);
  assert.equal(vm.runInContext('Object.prototype.states', page.context), undefined);
});

test('all Agent HTML surfaces escape labels and IDs, including dynamic counts and raw events', async () => {
  const page = await dashboard();
  page.showAgents();
  const id = `id"'><img src=x onerror=alert(1)>&`;
  const label = `插件 & "'<svg onload=alert(1)>`;
  const list = [session(id, label), session('constructor', undefined), session('__proto__', undefined)];
  page.send(snapshot(list, [summary(id, label)]));
  assert.equal(page.options()[0].id, id);
  assert.equal(page.options()[0].label, label);
  for (const name of ['agAgg', 'agRows']) {
    const markup = page.elements.get(name).innerHTML;
    assert.ok(markup.includes(escape(id)), name);
    assert.ok(markup.includes(escape(label)), name);
    assert.doesNotMatch(markup, /<svg|<img/);
  }
  const counts = Object.fromEntries(list.map(s => [s.agent, 1]));
  page.responses.set('/api/diag/backfill', { found: list.length, counts, sessions: list });
  await page.context.refreshDiag();
  for (const name of ['diagBackfill']) {
    const markup = page.elements.get(name).innerHTML;
    assert.ok(markup.includes(escape(label)), name);
    assert.ok(markup.includes(escape(id)), name);
    assert.doesNotMatch(markup, /<svg|<img|undefined|transcript/);
  }
  assert.match(page.elements.get('diagBackfill').innerHTML, /constructor 1|constructor<\/span>/);
  assert.match(page.elements.get('diagBackfill').innerHTML, /__proto__ 1/);
  page.responses.set('/api/raw?limit=60', {
    stats: { total: 1, parsed: 1, failed: 0 },
    events: [{ agent: id, ts: 1, parsed: true, preview: 'payload', event: { agentLabel: label, state: 'BUSY' } }],
  });
  await page.context.refreshRaw();
  assert.ok(page.elements.get('agRaw').innerHTML.includes(escape(label)));
  assert.ok(page.elements.get('agRaw').innerHTML.includes(escape(id)));
  assert.doesNotMatch(page.elements.get('agRaw').innerHTML, /<svg|<img/);
  page.responses.set('/api/collectors', {
    collectors: [{ deviceId: 'test-device', status: 'active', ageSec: 1, agents: [{ id, label, present: false }], sessionCount: 1 }],
  });
  await page.context.refreshCollectors();
  assert.ok(page.elements.get('svCollectors').innerHTML.includes(escape(label)));
  assert.doesNotMatch(page.elements.get('svCollectors').innerHTML, /<svg|<img/);
});

test('empty diagnostics render cleanly and large lists disclose their preview limit', async () => {
  const page = await dashboard();
  await page.context.refreshDiag();
  assert.match(page.elements.get('diagBackfill').innerHTML, /已汇聚 0 个会话/);
  assert.doesNotMatch(page.elements.get('diagBackfill').innerHTML, /claude|undefined|NaN/);
  const list = Array.from({ length: 13 }, (_, i) => session(`plugin-${i}`, `插件 ${i}`));
  page.responses.set('/api/diag/backfill', { found: 13, counts: Object.fromEntries(list.map(s => [s.agent, 1])), sessions: list });
  await page.context.refreshDiag();
  const markup = page.elements.get('diagBackfill').innerHTML;
  assert.match(markup, /插件 12 1/);
  assert.match(markup, /仅展示前 12 个会话/);
});

test('diagnostic counts refresh automatically while the Agent tab stays open', async () => {
  const page = await dashboard();
  page.showAgents();
  await flushPromises();
  const timer = [...page.timers.values()].find(timer => timer.delay === 2000);
  assert.ok(timer);
  const list = [session('arrived-later', '后接入插件')];
  page.responses.set('/api/diag/backfill', { found: 1, counts: { 'arrived-later': 1 }, sessions: list });
  timer.callback();
  await flushPromises();
  assert.match(page.elements.get('diagBackfill').innerHTML, /后接入插件 1/);
  page.requests.length = 0;
  page.elements.get('agAuto').checked = false;
  timer.callback();
  assert.equal(page.requests.length, 0);
  page.context.switchTab('sim');
  assert.equal([...page.timers.values()].some(timer => timer.delay === 2000), false);
});

test('diagnostics prefer counts and fall back to legacy byAgent with escaped dynamic keys', async () => {
  const page = await dashboard();
  const id = `legacy"<agent>&`;
  const label = `<插件 & "名称">`;
  const sessions = [session(id, label)];
  const byAgent = Object.fromEntries([[id, 7], ['__proto__', 1]]);
  page.responses.set('/api/diag/backfill', { found: 8, byAgent, sessions });
  await page.context.refreshDiag();
  const legacy = page.elements.get('diagBackfill').innerHTML;
  assert.ok(legacy.includes(`${escape(label)} 7`));
  assert.ok(legacy.includes(`title="${escape(id)}"`));
  assert.match(legacy, /__proto__ 1/);
  assert.doesNotMatch(legacy, /<插件|<agent>|undefined/);

  page.responses.set('/api/diag/backfill', { found: 2, counts: { current: 2 }, byAgent, sessions });
  await page.context.refreshDiag();
  assert.match(page.elements.get('diagBackfill').innerHTML, /current 2/);
  assert.ok(!page.elements.get('diagBackfill').innerHTML.includes(`${escape(label)} 7`));

  // An explicitly empty counts object must not revive stale legacy counts.
  page.responses.set('/api/diag/backfill', { found: 0, counts: {}, byAgent, sessions: [] });
  await page.context.refreshDiag();
  assert.match(page.elements.get('diagBackfill').innerHTML, /已汇聚 0 个会话/);
  assert.doesNotMatch(page.elements.get('diagBackfill').innerHTML, /__proto__|legacy/);
});

test('tray mode preserves canvas, authenticated snapshot/SSE, and disables hidden tabs and duplicate audio', async () => {
  const page = await dashboard(snapshot([session('nova', 'Nova')]), {
    search: '?tray=1&token=a%26b%20c', hash: '#agents', beep: '1',
  });
  assert.equal(page.context.document.documentElement.classList.contains('tray-mode'), true);
  assert.equal(page.elements.get('c320').width, 480);
  assert.equal(page.elements.get('c320').height, 320);
  assert.equal(page.elements.get('c320').style.width, '480px');
  assert.equal(page.elements.get('c320').style.height, '320px');
  assert.equal(page.streams[0].path, '/stream?token=a%26b%20c');
  assert.deepEqual(page.requests.map(r => r.path), ['/api/snapshot?token=a%26b%20c']);
  page.showAgents();
  page.context.switchTab('server');
  assert.deepEqual([...page.timers.values()].map(timer => timer.delay), [1000, 5000]);
  assert.equal(page.context.__sim.onUpdate, null);
  assert.equal(vm.runInContext('activeTab', page.context), 'sim');
  assert.equal(vm.runInContext('beepOn', page.context), false);
  assert.match(html, /html\.tray-mode \.tabpane:not\(#pane-sim\) \{ display:none; \}/);
  page.send(snapshot([session('nova', 'Nova', { state: 'WAITING' })]));
  assert.equal(page.context.__sim.getSessions()[0].state, 'WAITING');
  page.streams[0].onerror();
  assert.equal(page.context.freshness().label, 'offline');
  page.streams[0].onopen();
  assert.equal(page.context.freshness().ok, true);
});

test('tray mode retains pointer and keyboard pagination and clamps the page after sessions disappear', async () => {
  const list = Array.from({ length: 7 }, (_, index) => session('nova', 'Nova', { sessionId: String(index), title: `Session ${index}` }));
  const page = await dashboard(snapshot(list), { search: '?tray=1' });
  const hit = vm.runInContext('hits.pageNext', page.context);
  page.elements.get('c320').listeners.get('click')({ clientX: 12 + hit.x + 1, clientY: 12 + hit.y + 1 });
  assert.equal(vm.runInContext('page', page.context), 1);
  assert.ok(page.canvasCalls.some(([name, text]) => name === 'fillText' && text === 'Session 6'));
  page.listeners.get('keydown')({ key: 'ArrowLeft' });
  assert.equal(vm.runInContext('page', page.context), 0);
  page.listeners.get('keydown')({ key: 'ArrowRight' });
  assert.equal(vm.runInContext('page', page.context), 1);
  page.send(snapshot(list.slice(0, 1)));
  assert.equal(vm.runInContext('page', page.context), 0);
});

test('ordinary dashboard keeps saved audio and hash navigation; tray=0 is not compact mode', async () => {
  const page = await dashboard(snapshot(), { search: '?tray=0', hash: '#agents', beep: '1' });
  assert.equal(page.context.document.documentElement.classList.contains('tray-mode'), false);
  assert.equal(vm.runInContext('beepOn', page.context), true);
  assert.equal(vm.runInContext('activeTab', page.context), 'agents');
  assert.ok([...page.timers.values()].some(timer => timer.delay === 2000));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../renderer/pet.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('../renderer/pet.js', import.meta.url), 'utf8');
const shared = () => readFileSync(new URL('../../../server/public/session-view.js', import.meta.url), 'utf8');
const session = (id, state = 'BUSY') => ({ key: id, agent: 'codex', label: 'Codex', title: id,
  project: 'repository', device: 'mac', state, tokens: 45000, sinceAt: 1000 });
const snapshot = (sessions = []) => ({ connection: 'online', state: sessions[0]?.state || 'IDLE', scope: 'all',
  deviceId: '', total: sessions.length, activeCount: sessions.length, counts: { busy: sessions.length, waiting: 0, error: 0, idle: 0 }, sessions });
async function harness(initial = {}) {
  let now = 10000, id = 0, onState, onLayout, closed = 0;
  const chimes = [];
  const timers = new Map(), globalListeners = new Map(), docListeners = new Map(), draws = [], actions = [];
  const calls = [];
  const ctx = Object.fromEntries(['save', 'restore', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'stroke',
    'fill', 'ellipse', 'arc', 'fillRect', 'fillText'].map(method => [method, (...args) => calls.push([method, ...args])]));
  ctx.measureText = text => ({ width: String(text).length * 6 });
  class Element {
    constructor(id) {
      this.id = id; this.hidden = false; this.attributes = {}; this.listeners = new Map(); this.textContent = '';
      this.style = { setProperty(key, value) { this[key] = value; } }; this.dataset = {}; this.width = 480; this.height = 320;
      const classes = new Set();
      this.classList = { add: k => classes.add(k), remove: k => classes.delete(k), contains: k => classes.has(k),
        toggle: (k, enabled) => enabled ? classes.add(k) : classes.delete(k) };
    }
    addEventListener(key, fn) { this.listeners.set(key, fn); }
    setAttribute(key, value) { this.attributes[key] = value; }
    toggleAttribute(key, value) { if (value) this.attributes[key] = ''; else delete this.attributes[key]; }
    getAttribute(key) { return this.attributes[key]; }
    getContext() { return ctx; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 480, height: 320 }; }
    hasPointerCapture() { return false; }
    releasePointerCapture() {}
    setPointerCapture() {}
  }
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element(id)]));
  elements.get('completion-notice').hidden = true;
  const document = { hidden: false, documentElement: new Element('root'), body: new Element('body'),
    getElementById: id => { assert.ok(elements.has(id), id); return elements.get(id); },
    addEventListener: (event, fn) => docListeners.set(event, fn) };
  const state = { snapshot: snapshot([session('one'), session('two'), session('three')]), expanded: false,
    reducedMotion: true, size: 180, scopeLocked: true, ...initial };
  const context = vm.createContext({ document, console, URLSearchParams, location: { search: '' },
    Date: class extends Date { constructor(value = now) { super(value); } static now() { return now; } },
    setTimeout(fn, delay) { const key = ++id; timers.set(key, { fn, delay, at: now + delay }); return key; },
    clearTimeout: key => timers.delete(key),
    addEventListener: (event, fn) => globalListeners.set(event, fn),
    AudioContext: class { constructor() { chimes.push(this); this.notes = []; this.state = 'running'; this.currentTime = 0; this.destination = {}; }
      createOscillator() { const ctx = this; return { type: '', frequency: { setValueAtTime: f => ctx.notes.push(f) }, connect: g => g, start() {}, stop() {} }; }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: d => d }; }
      createBiquadFilter() { return { type: '', frequency: { setValueAtTime() {} }, Q: { setValueAtTime() {} }, connect: d => d }; }
      async resume() {} close() { return Promise.resolve(); } },
    matchMedia: () => ({ matches: initial.systemReduced === true, addEventListener() {} }),
    fetch() { throw new Error('Renderer must not fetch'); }, EventSource: class { constructor() { throw new Error('Renderer must not open SSE'); } },
    pet: {
      onState(fn) { onState = fn; return () => closed++; }, onLayout(fn) { onLayout = fn; return () => closed++; },
      getState: async () => ({ ...state }),
      setCompletionVisible: value => actions.push(['completion', value]),
      openDashboard: () => actions.push('open'), setExpanded: value => actions.push(['expanded', value]),
      setScope: value => actions.push(['scope', value]),
      setReducedMotion: value => actions.push(['motion', value]), setSound: value => actions.push(['sound', value]), hide: () => actions.push('hide'),
      setInteractive() {}, startDrag() {}, endDrag: async () => false, startResize() {}, endResize: async () => {}, setSize() {},
    },
  });
  context.window = context;
  vm.runInContext(shared(), context);
  const original = context.AgentSessionView;
  context.AgentSessionView = { ...original, createRenderer(canvas, options) {
    const renderer = original.createRenderer(canvas, options);
    return { ...renderer, draw(model) { draws.push(JSON.parse(JSON.stringify(model))); renderer.draw(model); } };
  } };
  vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  return { context, document, elements, draws, calls, timers, actions, chimes,
    get notes() { return chimes.flatMap(c => c.notes); },
    get closed() { return closed; },
    state: next => { Object.assign(state, next); onState({ ...state }); },
    layout: next => onLayout(next),
    advance(ms) {
      const end = now + ms;
      while (true) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].fn();
      }
      now = end;
    },
    click: (id, event = {}) => elements.get(id).listeners.get('click')(event),
    visibility(value) { document.hidden = value; docListeners.get('visibilitychange')(); },
    tick() { now += 1000; const entry = [...timers].find(([, t]) => t.delay === 1000); assert.ok(entry); timers.delete(entry[0]); entry[1].fn(); },
    close: () => globalListeners.get('pagehide')(),
  };
}

test('pet shares the dashboard renderer, draws only on expansion, and stops its clock when hidden', async () => {
  const h = await harness();
  assert.equal(h.draws.length, 0); assert.equal(h.timers.size, 0);
  h.state({ expanded: true }); assert.equal(h.draws.length, 1);
  assert.equal(h.draws[0].sessions[0].sinceSec, 9);
  assert.ok(h.calls.some(([method, text]) => method === 'fillText' && text === 'one'));
  assert.ok(h.calls.some(([method, text]) => method === 'fillText' && text === 'repository'));
  h.tick(); assert.equal(h.draws.at(-1).sessions[0].sinceSec, 10);
  h.visibility(true); assert.equal(h.timers.size, 0);
  h.visibility(false); assert.equal(h.timers.size, 1);
  h.state({ expanded: false }); assert.equal(h.timers.size, 0);
  const draws = h.draws.length; h.state({ snapshot: snapshot([session('new')]) }); assert.equal(h.draws.length, draws);
  h.close(); assert.equal(h.closed, 2);
});
test('pagination clamps on removal and disconnect and keeps all sessions reachable', async () => {
  const h = await harness({ expanded: true, snapshot: snapshot(Array.from({ length: 7 }, (_, i) => session(`session-${i + 1}`))) });
  h.click('session-canvas', { clientX: 270, clientY: 310 });
  assert.equal(h.actions.length, 0, 'canvas pagination must not open dashboard');
  assert.equal(h.draws.at(-1).page, 1); assert.equal(h.elements.get('page-next').disabled, true);
  h.click('session-canvas', { clientX: 2, clientY: 315 });
  assert.equal(h.actions.length, 0, 'footer is not a session click target');
  assert.match(h.elements.get('session-canvas').getAttribute('aria-label'), /session-7/);
  h.state({ snapshot: snapshot([session('only')]) }); assert.equal(h.draws.at(-1).page, 0);
  h.state({ snapshot: { ...snapshot([session('stale')]), connection: 'offline', state: 'OFFLINE' } });
  assert.deepEqual(h.draws.at(-1).sessions, []); assert.equal(h.timers.size, 0);
  assert.equal(h.draws.at(-1).fresh.label, 'offline'); assert.match(h.elements.get('session-a11y').textContent, /连接断开/);
  h.close();
});
test('scope locks and geometry changes do not redraw sessions or create connections', async () => {
  const h = await harness({ expanded: true }); const count = h.draws.length;
  assert.equal(h.elements.get('scope-local').hidden, true);
  h.layout({ size: 220, expanded: true, resizing: true });
  assert.equal(h.document.documentElement.style['--pet-size'], '220px');
  assert.equal(h.draws.length, count);
  h.close(); assert.equal(h.timers.size, 0);
});
test('canvas uses text-safe descriptions and does not add a timer for unknown durations', async () => {
  const s = session('<img src=x onerror=alert(1)>'); delete s.sinceAt;
  const h = await harness({ expanded: true, snapshot: snapshot([s]) });
  assert.ok(h.elements.get('session-a11y').textContent.includes(s.title));
  assert.equal(h.timers.size, 0);
  h.click('session-canvas', { clientX: 30, clientY: 30 }); assert.equal(h.actions[0], 'open');
  h.close();
});
test('unified dashboard grid shows six sessions per page in two columns and three rows', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => session(`title-${i + 1}`));
  const h = await harness({ expanded: true, snapshot: snapshot(rows) });
  const titles = h.calls.filter(([method, text]) => method === 'fillText' && /^title-/.test(text));
  assert.equal(titles.length, 6);
  assert.equal(new Set(titles.map(([, , x]) => x)).size, 2);
  assert.equal(new Set(titles.map(([, , , y]) => y)).size, 3);
  assert.equal(h.elements.get('session-canvas').width, 480);
  assert.equal(h.elements.get('session-canvas').height, 320);
  assert.equal(h.elements.get('page-label').textContent, '1/2');
  h.click('page-next');
  assert.equal(h.elements.get('page-label').textContent, '2/2');
  assert.match(h.elements.get('session-a11y').textContent, /title-7/);
  assert.doesNotMatch(h.elements.get('session-a11y').textContent, /title-6/);
  h.state({ snapshot: snapshot(rows.slice(0, 6)) });
  assert.equal(h.elements.get('page-label').textContent, '1/1');
  assert.equal(h.elements.get('page-next').disabled, true);
  h.close();
});
test('all packaging paths include the single shared source without a maintained renderer duplicate', () => {
  assert.match(html, /<script src="session-view\.js"><\/script>\s*<script src="pet\.js"/);
  assert.doesNotMatch(source, /function (?:drawCell|drawAgentIcon|renderSessions)\(/);
  assert.doesNotMatch(source, /fetch\(|EventSource\(/);
  for (const file of ['../../esbuild.config.mjs', '../../scripts/package-manual.mjs', '../../scripts/package-windows.mjs']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /session-view\.js/);
  }
});

const completion = (id, outcome = 'completed', key = id) => ({ id, key, title: `完成 ${id}`, outcome });
const withCompletions = (...events) => ({ ...snapshot([session('still-working')]), completions: events });

test('single completion reacts even while aggregate remains BUSY, expires after four seconds and never replays', async () => {
  const h = await harness({ reducedMotion: false });
  h.state({ snapshot: withCompletions(completion('one')) });
  assert.equal(h.elements.get('completion-notice').hidden, false);
  assert.equal(h.elements.get('completion-heading').textContent, '已完成');
  assert.equal(h.elements.get('completion-title').textContent, '完成 one');
  assert.equal(h.elements.get('badge').textContent, '1');
  assert.equal(h.elements.get('status-text').textContent, '1 个会话工作中');
  assert.equal(h.document.body.classList.contains('celebrate'), true);
  assert.equal(h.document.body.classList.contains('animate'), false);
  assert.deepEqual(h.actions, [['completion', true]]);
  h.advance(800); assert.equal(h.document.body.classList.contains('celebrate'), false);
  h.state({ snapshot: withCompletions(completion('one')) });
  h.advance(3199); assert.equal(h.elements.get('completion-notice').hidden, false);
  h.advance(1); assert.equal(h.elements.get('completion-notice').hidden, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.elements.get('completion-notice').hidden, true);
  h.close(); assert.equal(h.timers.size, 0);
});

test('two-second completion burst shares one notice and one jump, then expires four seconds after last event', async () => {
  const h = await harness({ reducedMotion: false });
  h.state({ snapshot: withCompletions(completion('one')) });
  h.advance(600);
  h.state({ snapshot: withCompletions(completion('one'), completion('two')) });
  assert.equal(h.elements.get('completion-heading').textContent, '2 个任务已完成');
  h.advance(200); assert.equal(h.document.body.classList.contains('celebrate'), false);
  h.advance(400);
  h.state({ snapshot: withCompletions(completion('one'), completion('two'), completion('three')) });
  assert.equal(h.elements.get('completion-heading').textContent, '3 个任务已完成');
  assert.equal(h.document.body.classList.contains('celebrate'), false);
  assert.deepEqual(h.actions, [['completion', true]]);
  h.advance(3999); assert.equal(h.elements.get('completion-notice').hidden, false);
  h.advance(1); assert.equal(h.elements.get('completion-notice').hidden, true);
  h.close();
});

test('a later completion starts a fresh burst rather than accumulating old counts', async () => {
  const h = await harness();
  h.state({ snapshot: withCompletions(completion('one')) }); h.advance(2001);
  h.state({ snapshot: withCompletions(completion('one'), completion('two')) });
  assert.equal(h.elements.get('completion-heading').textContent, '已完成');
  assert.equal(h.elements.get('completion-title').textContent, '完成 two');
  h.close();
});

test('first snapshot, disconnect, reconnect, scope/device replacement and removed sessions cannot celebrate', async () => {
  const h = await harness({ snapshot: withCompletions(completion('historical')) });
  assert.equal(h.elements.get('completion-notice').hidden, true);
  h.state({ snapshot: { ...snapshot(), connection: 'offline' } });
  h.state({ snapshot: withCompletions(completion('reconnect')) });
  assert.equal(h.elements.get('completion-notice').hidden, true);
  h.state({ snapshot: { ...withCompletions(completion('scope')), scope: 'local' } });
  h.state({ snapshot: { ...withCompletions(completion('device')), scope: 'local', deviceId: 'other' } });
  assert.equal(h.elements.get('completion-notice').hidden, true);
  h.state({ snapshot: { ...snapshot(), scope: 'local', deviceId: 'other' } });
  assert.equal(h.elements.get('completion-notice').hidden, true);
  assert.equal(h.actions.length, 0);
  h.close();
});

test('static mode keeps text feedback and waiting/error information, uses cautious wording for unknown outcomes', async () => {
  const h = await harness();
  h.state({ snapshot: { ...withCompletions(completion('one', 'ended')), state: 'WAITING', activeCount: 3,
    counts: { busy: 1, waiting: 1, error: 1, idle: 1 } } });
  assert.equal(h.elements.get('completion-heading').textContent, '本轮已结束');
  assert.equal(h.elements.get('mark-text').textContent, '?');
  assert.equal(h.elements.get('status-text').textContent, '1 个会话等你');
  assert.equal(h.elements.get('completion-context').textContent, '1 个等你处理 · 1 个异常 · 1 个进行中');
  assert.equal(h.document.body.classList.contains('celebrate'), false);
  h.state({ snapshot: { ...withCompletions(completion('one', 'ended')), state: 'ERROR', counts: { busy: 0, waiting: 0, error: 1, idle: 1 } } });
  assert.equal(h.elements.get('completion-context').textContent, '1 个异常');
  h.close(); assert.equal(h.timers.size, 0);
});

test('clicking a completion opens the page containing that session without opening the dashboard', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => session(`s${i}`));
  const h = await harness({ snapshot: snapshot(rows) });
  const next = { ...snapshot(rows), completions: [completion('one', 'completed', 's6')] };
  h.state({ snapshot: next }); h.click('completion-notice');
  assert.equal(h.elements.get('completion-notice').hidden, true);
  assert.deepEqual(h.actions.at(-1), ['expanded', true]);
  assert.ok(!h.actions.includes('open'));
  h.state({ expanded: true }); assert.equal(h.draws.at(-1).page, 1);
  h.state({ expanded: false }); assert.equal(h.elements.get('completion-notice').hidden, true);
  h.close();
});

test('hidden or expanded pets consume completions silently and clear pending feedback', async () => {
  const h = await harness();
  h.state({ snapshot: withCompletions(completion('one')) });
  h.visibility(true); assert.equal(h.elements.get('completion-notice').hidden, true); assert.equal(h.timers.size, 0);
  h.state({ snapshot: withCompletions(completion('two')) }); h.visibility(false);
  h.state({ reducedMotion: false }); assert.equal(h.elements.get('completion-notice').hidden, true);
  h.state({ expanded: true, snapshot: withCompletions(completion('three')) });
  h.state({ expanded: false }); assert.equal(h.elements.get('completion-notice').hidden, true);
  h.close(); assert.equal(h.timers.size, 0);
});

test('completion titles remain text-safe and missing titles have a readable fallback', async () => {
  const h = await harness();
  h.state({ snapshot: withCompletions({ ...completion('one'), title: '<img src=x onerror=alert(1)>' }) });
  assert.equal(h.elements.get('completion-title').textContent, '<img src=x onerror=alert(1)>');
  h.advance(4000);
  h.state({ snapshot: withCompletions({ ...completion('two'), title: '' }) });
  assert.equal(h.elements.get('completion-title').textContent, '未命名会话');
  h.close();
});

test('completion feedback is one-shot and respects system reduced motion', async () => {
  const h = await harness({ reducedMotion: false, systemReduced: true });
  h.state({ snapshot: withCompletions(completion('one')) });
  assert.equal(h.elements.get('completion-notice').hidden, false);
  assert.equal(h.document.body.classList.contains('static'), true);
  assert.equal(h.document.body.classList.contains('celebrate'), false);
  h.advance(4000); assert.equal(h.elements.get('completion-notice').hidden, true);
  h.close(); assert.equal(h.timers.size, 0);
});

for (const target of ['pet', 'resize-handle']) {
  test(`${target} gesture dismisses completion and never replays notifications received during the gesture`, async () => {
    const h = await harness({ reducedMotion: false });
    h.state({ snapshot: withCompletions(completion('one')) });
    const event = { button: 0, pointerId: 1, screenX: 0, screenY: 0, preventDefault() {}, stopPropagation() {} };
    h.elements.get(target).listeners.get('pointerdown')(event);
    assert.equal(h.elements.get('completion-notice').hidden, true);
    assert.equal(h.document.body.classList.contains('celebrate'), false);
    h.state({ snapshot: withCompletions(completion('two')) });
    assert.equal(h.elements.get('completion-notice').hidden, true);
    await h.elements.get(target).listeners.get('pointercancel')({ ...event, type: 'pointercancel' });
    assert.equal(h.elements.get('completion-notice').hidden, true);
    h.close(); assert.equal(h.timers.size, 0);
  });
}

test('completion chime plays once per burst, respects the sound switch and stays silent for history', async () => {
  const h = await harness({ snapshot: withCompletions(completion('historical')) });
  assert.equal(h.notes.length, 0);
  assert.equal(h.elements.get('sound').getAttribute('aria-pressed'), 'true');
  h.state({ snapshot: withCompletions(completion('one')) });
  assert.equal(h.notes.length, 5, 'completed plays a five-note arpeggio');
  h.advance(600); h.state({ snapshot: withCompletions(completion('one'), completion('two')) });
  assert.equal(h.notes.length, 5, 'merged burst stays quiet');
  h.advance(4000); h.state({ snapshot: withCompletions(completion('three', 'ended')) });
  assert.equal(h.notes.length, 7, 'ended plays a short two-note blip');
  h.advance(4000); h.state({ sound: false });
  assert.equal(h.elements.get('sound').getAttribute('aria-pressed'), 'false');
  h.state({ snapshot: withCompletions(completion('four')) });
  assert.equal(h.notes.length, 7, 'muted pets only show visual feedback');
  assert.equal(h.elements.get('completion-notice').hidden, false);
  h.click('sound'); assert.deepEqual(h.actions.at(-1), ['sound', true]); assert.equal(h.notes.length, 12, 'enabling previews the chime');
  h.state({ sound: true }); h.click('sound'); assert.deepEqual(h.actions.at(-1), ['sound', false]); assert.equal(h.notes.length, 12);
  h.close(); assert.equal(h.chimes.length, 1);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/session-view.js', import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const now = new Date(2026, 0, 2, 3, 4, 5);
function load() {
  const sandbox = {};
  for (const key of ['window', 'document', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource',
    'setTimeout', 'setInterval', 'requestAnimationFrame', 'addEventListener', 'localStorage']) {
    Object.defineProperty(sandbox, key, { get() { throw new Error(`Forbidden global: ${key}`); } });
  }
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(source, context, { filename: 'session-view.js' });
  return { api: context.AgentSessionView, context };
}
function canvas(width = 480, height = 320) {
  const commands = [], measured = [], stack = [];
  let state = {};
  const methods = Object.fromEntries(['beginPath', 'closePath', 'moveTo', 'lineTo', 'stroke', 'fill', 'ellipse', 'arc', 'fillRect', 'fillText']
    .map(name => [name, (...args) => commands.push([name, ...args])]));
  methods.save = () => { commands.push(['save']); stack.push({ ...state }); };
  methods.restore = () => { commands.push(['restore']); state = stack.pop(); };
  methods.measureText = value => {
    measured.push(value);
    return { width: Array.from(String(value)).length * Number(/([\d.]+)px/.exec(state.font || '')?.[1] || 16) / 2 };
  };
  const ctx = new Proxy(methods, {
    get(target, key) { return key in target ? target[key] : state[key]; },
    set(_target, key, value) { commands.push(['set', key, value]); state[key] = value; return true; },
  });
  return { width, height, commands, measured, getContext: () => ctx };
}
const session = (agent = 'claude', overrides = {}) => ({ agent, title: 'Example session', project: 'demo', state: 'BUSY', sinceSec: 3, ...overrides });
const model = (sessions = [], overrides = {}) => ({ sessions, page: 0, pages: Math.max(1, Math.ceil(sessions.length / 6)),
  fresh: { ok: true, label: 'ok · wifi', text: '' }, now, ...overrides });

// Frozen JSON {commands,hits} digests captured from the pre-extraction renderer.
// Exclude measureText probes: only drawing/styles and clickable geometry define the visual contract.
const BASELINES = Object.freeze([
  '060bc94ae7fb0bbeea0203217e0ebf9702dc2368555e18c876493b994f79c6ee', // empty online
  'b748cdb893e2796e45dd54c0d9b608f8824698768bea2f0051e5bae5c4c3e4d4', // empty offline
  '74e6a96bd9ec6985ca36e401a0e1cb9685cf23ebc0f317dc2c55d7b90747a46e', // four built-ins
  'aabaa9b2a3867d262f5f5615bf49cf4a7b35c17604de42e9004b7d0db5489629', // unknown agent
  '240bdbfabe8a12e45e76278cc69766aab44ccb21ce1b02742b05127055c29aed', // page 1/3
  'c969557e82a88998776758c7f8a571dd1f722936d3cdf61531532f5fc44e5dc1', // page 2/3
  '7f95e3b092c61f58205b88bfe97c01fae0ab9ebaa4ffe48c85003db20aa96a00', // page 3/3
]);
const BASELINE_2X = '16285a9a9e1989779366e540005603ed743a3d386459fcc2cc73d70b6b710a20';
const digest = (commands, hits) => createHash('sha256').update(JSON.stringify({ commands, hits })).digest('hex');

test('classic script exposes a frozen canvas-only API and creates no subscriptions or global helpers', () => {
  const { api, context } = load();
  assert.equal(Object.isFrozen(api), true); assert.equal(Object.isFrozen(api.COLOR), true);
  assert.deepEqual(Object.keys(api).sort(), ['COLOR', 'BG', 'FG', 'FG_DIM', 'FG_PROJ', 'RULE', 'RULE_DIM', 'STALE_FG',
    'CELLS', 'drawAgentIcon', 'clip', 'dur', 'hhmm', 'drawCell', 'layout', 'hitTest', 'createRenderer'].sort());
  const view = api.createRenderer(canvas()); assert.equal(Object.isFrozen(view), true);
  view.draw(model([session()]));
  assert.deepEqual(Object.keys(context), ['AgentSessionView']);
  const compact = api.createRenderer(canvas(320, 148), { cols: 1, rows: 2, scale: 0.75, showClock: false });
  compact.draw(model([session()]));
});

test('default draw commands, colors, font assignments and hit regions match fixed SHA256 baselines', () => {
  const { api } = load();
  const builtins = ['claude', 'codex', 'pi', 'workbuddy'];
  const cases = [model(), model([], { fresh: { ok: false, label: 'offline', text: 'last 2m ago' } }),
    model(builtins.map((agent, i) => session(agent, { state: ['BUSY', 'WAITING', 'ERROR', 'IDLE', 'OFFLINE', 'BUSY'][i],
      title: i === 3 ? '' : `Session ${i} 中文标题很长需要截断文字`, device: 'mac-laptop', tokens: 148000, sinceSec: 122, detail: 'Error summary' }))),
    model([session('new-plugin', { title: '<tag> & "quoted"', device: 'remote', tokens: 0, sinceSec: 0 })])];
  const many = Array.from({ length: 13 }, (_, i) => session(builtins[i % 4], { title: `Session ${i}`, sinceSec: 3601 }));
  for (const page of [0, 1, 2]) cases.push(model(many, { page, pages: 3 }));
  assert.equal(cases.length, BASELINES.length);
  for (const [index, input] of cases.entries()) {
    const after = canvas();
    const renderer = api.createRenderer(after); renderer.draw(input);
    assert.equal(digest(after.commands, renderer.hits), BASELINES[index], `drawing baseline case ${index}`);
    assert.equal(after.measured.some(t => typeof t !== 'string'), false);
  }
});

test('layout preserves 480x320 pixel geometry and explicit compact scale does not follow canvas height', () => {
  const { api } = load(), L = api.layout(480, 320);
  assert.equal(api.CELLS, 6);
  assert.deepEqual([L.padX, L.footerH, L.bodyH, L.gap, L.cols, L.rows, L.colW, L.rowH, L.iconR], [2, 22, 298, 6, 2, 3, 235, 298 / 3, 11]);
  assert.equal(L.fProj, 'bold 16px ui-monospace, Menlo, monospace');
  assert.equal(L.fSub, '16px ui-monospace, Menlo, monospace');
  const C = api.layout(320, 148, { cols: 1, rows: 2, scale: 0.75 });
  assert.deepEqual([C.footerH, C.bodyH, C.colW, C.rowH, C.iconR], [16.5, 131.5, 316, 65.75, 8]);
  assert.equal(C.fSub, '12px ui-monospace, Menlo, monospace');
  assert.equal(api.layout(320, 200, { scale: 0.75 }).fSub, C.fSub);
  assert.deepEqual(plain(api.COLOR), { BUSY: '#00c853', WAITING: '#ffd600', ERROR: '#ff1744', IDLE: '#666666', OFFLINE: '#333333' });
  assert.deepEqual([api.BG, api.FG, api.FG_DIM, api.FG_PROJ, api.RULE, api.RULE_DIM, api.STALE_FG],
    ['#000000', '#ffffff', '#8a8a8a', '#5b9dd9', '#1e1e1e', '#3a3a3a', '#ff9100']);
});

test('compact rows paginate the same cells in upstream order, without clock or phantom vertical rule', () => {
  const { api } = load(), c = canvas(320, 148);
  const options = { cols: 1, rows: 2, scale: 0.75, showClock: false };
  const view = api.createRenderer(c, options);
  options.cols = 2; // Per-renderer settings are copied, not shared with caller mutations.
  const sessions = ['z', 'b', 'a', 'd', 'c'].map(title => Object.freeze(session('pi', { title })));
  Object.freeze(sessions);
  for (let page = 0; page < 3; page++) {
    c.commands.length = 0;
    view.draw(model(sessions, { page, pages: 3 }));
    const texts = c.commands.filter(c => c[0] === 'fillText').map(c => c[1]);
    assert.deepEqual(texts.filter(t => sessions.some(s => s.title === t)), sessions.slice(page * 2, page * 2 + 2).map(s => s.title));
    assert.ok(texts.includes(`${page + 1}/3`)); assert.equal(texts.includes('03:04'), false);
    assert.equal(c.commands.some(c => c[0] === 'fillRect' && c[3] === 1 && c[4] > 1), false);
    assert.equal(Boolean(view.hits.pagePrev), page > 0); assert.equal(Boolean(view.hits.pageNext), page < 2);
  }
  const direct = canvas(320, 148), L = api.layout(320, 148, { cols: 1, rows: 2, scale: 0.75 });
  api.drawCell(direct.getContext(), L, sessions[4], L.padX, 0, L.colW, L.rowH);
  const start = c.commands.findIndex(command => command[0] === 'set' && command[1] === 'textAlign');
  assert.deepEqual(c.commands.slice(start, start + direct.commands.length), direct.commands);
});

test('each draw resets only its own renderer hits, including failed layout validation', () => {
  const { api } = load(), ca = canvas(), cb = canvas(320, 148);
  const a = api.createRenderer(ca), b = api.createRenderer(cb, { cols: 1, rows: 2, scale: 0.75 });
  a.draw(model(Array.from({ length: 8 }, () => session()), { pages: 2 }));
  const first = plain(a.hits); b.draw(model()); assert.deepEqual(plain(a.hits), first);
  b.draw(model([session(), session(), session()], { pages: 2, page: 1 }));
  assert.equal(a.hits.pagePrev, null); assert.ok(b.hits.pagePrev); assert.notEqual(a.hits, b.hits);
  const box = a.hits.pageNext;
  assert.equal(api.hitTest(box, box.x, box.y), true); assert.equal(api.hitTest(box, box.x + box.w, box.y + box.h), true);
  assert.equal(api.hitTest(box, box.x - 1, box.y), false); assert.equal(api.hitTest(box, NaN, 0), false);
  a.draw(model()); assert.deepEqual(plain(a.hits), { pagePrev: null, pageNext: null }); assert.ok(b.hits.pagePrev);
  cb.width = 0; assert.throws(() => b.draw(model()), /Invalid canvas/);
  assert.deepEqual(plain(b.hits), { pagePrev: null, pageNext: null });
});

test('unknown/prototype agent and state labels stay generic, text is literal, and clipping is bounded', () => {
  const { api, context } = load();
  for (const id of ['constructor', '__proto__', 'toString', 'unknown']) {
    const c = canvas(); api.createRenderer(c).draw(model([session(id, { state: id, title: '<img>&"', project: '项目', device: '设备' })]));
    assert.equal(c.commands.filter(c => c[0] === 'arc').length, 1);
    assert.ok(c.commands.some(c => c[0] === 'fillText' && c[1] === '<img>&"'));
    assert.ok(c.commands.filter(c => c[0] === 'set' && c[1] === 'fillStyle').every(c => typeof c[2] === 'string'));
  }
  assert.equal(vm.runInContext('Object.prototype.polluted', context), undefined);
  const c = canvas(), ctx = c.getContext(); ctx.font = '16px monospace';
  assert.equal(api.clip(ctx, '😀😀a', 8), '😀'); assert.equal(api.clip(ctx, 'abc', 0), '');
  assert.equal(api.clip(ctx, 'abc', 3), ''); assert.equal(api.clip(ctx, 'abc', NaN), '');
  assert.equal(api.clip(ctx, { toString() { throw new Error('coercion'); } }, 30), '');
  c.measured.length = 0; assert.equal(api.clip(ctx, 'x'.repeat(10000), 40), 'xxxxx'); assert.ok(c.measured.length < 20);
  assert.equal(api.dur(Infinity), ''); assert.equal(api.dur(-1), '');
  assert.equal(api.dur(122), '2m 02s'); assert.equal(api.dur(3601), '1h 00m'); assert.equal(api.hhmm(now), '03:04');
  for (const options of [{ rows: 0 }, { cols: -1 }, { cols: 1.5 }, { scale: Infinity }, { scale: 0 }]) {
    assert.throws(() => api.layout(480, 320, options), /Invalid canvas layout/);
  }
});

test('default geometry matches fixed 2x baseline and hidden clock never reads Date', () => {
  const { api, context } = load();
  const input = model([session('codex', { title: '', project: 'project', tokens: 123000, sinceSec: 122 })]);
  const after = canvas(960, 640), renderer = api.createRenderer(after);
  renderer.draw(input);
  assert.equal(digest(after.commands, renderer.hits), BASELINE_2X);
  const c = canvas(320, 148);
  context.Date = class { constructor() { throw new Error('unexpected clock'); } };
  api.createRenderer(c, { cols: 1, rows: 2, scale: 0.75, showClock: false }).draw({ ...input, now: undefined });
  const texts = c.commands.filter(c => c[0] === 'fillText').map(c => c[1]);
  assert.ok(texts.includes('Untitled')); assert.ok(texts.includes('project')); assert.ok(texts.includes('2m 02s|123k'));
  assert.doesNotMatch(source, /ctx\.(?:scale|translate|setTransform|transform)\s*\(/);
});

test('compact offline empty text keeps only the left footer label, with no clock or stale hit boxes', () => {
  const { api, context } = load(), c = canvas(320, 148);
  context.Date = class { constructor() { throw new Error('unexpected clock'); } };
  const renderer = api.createRenderer(c, { cols: 1, rows: 2, scale: 0.75, showClock: false });
  const fresh = { ok: false, label: 'offline', text: '' };
  const input = model([session(), session(), session()], { pages: 2, fresh });
  Object.defineProperty(input, 'now', { get() { throw new Error('hidden clock must not read model.now'); } });
  renderer.draw(input);
  assert.ok(renderer.hits.pageNext);
  assert.ok(c.commands.some(command => command[0] === 'fillText' && command[1] === '1/2'));
  c.commands.length = 0;
  renderer.draw({ ...model([], { fresh }), now: undefined });
  const labels = c.commands.filter(command => command[0] === 'fillText' && command[1] !== '');
  assert.deepEqual(labels, [
    ['fillText', 'no active sessions', 160, 65.75],
    ['fillText', '▲ offline', 5, 139.75],
  ]);
  assert.deepEqual(plain(renderer.hits), { pagePrev: null, pageNext: null });
  assert.deepEqual(fresh, { ok: false, label: 'offline', text: '' });
});

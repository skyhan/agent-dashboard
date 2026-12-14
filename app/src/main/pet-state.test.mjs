import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const code = buildSync({ entryPoints: [new URL('./pet-state.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
const config = { centerUrl: 'https://center.test/', token: 'test-token', deviceId: 'mac', scope: 'local' };
const row = (state, id = state, device = 'mac') => ({ agent: 'claude', label: 'Claude', sessionId: id, device, title: 'Test', detail: '', state });
function harness(t) {
  const snapshots = [], requests = [], timers = new Map();
  let now = 0, sequence = 0;
  const clock = {
    later(fn, delay) { const id = ++sequence; timers.set(id, { fn, at: now + delay }); return id; },
    clear: id => timers.delete(id),
    tick(ms) { const end = now + ms; while (true) { const next = [...timers].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].fn(); } now = end; },
  };
  const get = (url, options, callback) => {
    const req = Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true; } });
    const item = { url: String(url), options, req,
      respond(status = 200, type = 'text/event-stream') {
        const res = Object.assign(new EventEmitter(), { statusCode: status, headers: { 'content-type': type }, destroyed: false, destroy() { this.destroyed = true; } });
        item.res = res; callback(res); return res;
      },
    };
    requests.push(item); return req;
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, URL, Buffer,
    require: name => name === 'node:http' || name === 'node:https' ? { get } : require(name),
    setTimeout: clock.later, clearTimeout: clock.clear,
  });
  const bridge = new module.exports.PetStateBridge(s => snapshots.push(JSON.parse(JSON.stringify(s))));
  t.after(() => bridge.stop());
  return {
    bridge, snapshots, requests, timers, clock,
    start(cfg = config) { bridge.start(cfg); return requests.at(-1); },
    data(res, rows) { res.emit('data', Buffer.from(`data: ${JSON.stringify({ sessions: rows })}\n\n`)); },
    get last() { return snapshots.at(-1); },
  };
}

test('aggregates all sessions with WAITING > ERROR > BUSY > IDLE and no screen cap', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [row('BUSY'), row('ERROR'), row('WAITING'), ...Array.from({ length: 30 }, (_, i) => row('IDLE', String(i)))]);
  h.clock.tick(150);
  assert.equal(h.last.connection, 'online'); assert.equal(h.last.state, 'WAITING'); assert.equal(h.last.total, 33); assert.equal(h.last.activeCount, 3);
  assert.deepEqual(h.last.counts, { busy: 1, waiting: 1, error: 1, idle: 30 });
  assert.deepEqual(h.last.sessions.slice(0, 3).map(s => s.state), ['WAITING', 'ERROR', 'BUSY']);
});
test('local scope excludes unknown and remote devices; all accepts dynamic agents', t => {
  const h = harness(t); let res = h.start().respond();
  const rows = [row('BUSY'), row('WAITING', 'remote', 'other'), row('ERROR', 'legacy', undefined)];
  delete rows[2].device;
  h.data(res, rows); h.clock.tick(150); assert.equal(h.last.total, 1); assert.equal(h.last.state, 'BUSY');
  res = h.start({ ...config, scope: 'all' }).respond();
  rows.push({ ...row('IDLE', 'new'), agent: 'custom-agent', label: 'Custom Agent' });
  h.data(res, rows); h.clock.tick(150); assert.equal(h.last.total, 4); assert.equal(h.last.state, 'WAITING');
  assert.ok(h.last.sessions.some(s => s.label === 'Custom Agent'));
});
test('deduplicates composite keys and ignores OFFLINE rows', t => {
  const h = harness(t); const res = h.start({ ...config, scope: 'all' }).respond();
  h.data(res, [row('BUSY', 'same'), row('WAITING', 'same'), row('ERROR', 'same', 'other'), row('OFFLINE', 'gone')]);
  h.clock.tick(150); assert.equal(h.last.total, 2); assert.equal(h.last.state, 'WAITING');
});
test('empty and scoped-empty snapshots are idle, not completed notifications', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, []); h.clock.tick(150); assert.equal(h.last.state, 'IDLE'); assert.equal(h.last.activeCount, 0);
  h.data(res, [row('WAITING', 'remote', 'other')]); h.clock.tick(150); assert.equal(h.last.total, 0);
  assert.ok(!JSON.stringify(h.last).includes('review'));
});
test('ignores elapsed-time/order-only updates and coalesces changing bursts', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [{ ...row('BUSY'), sinceSec: 2 }, { ...row('IDLE'), sinceSec: 20 }]); h.clock.tick(150); const sent = h.snapshots.length;
  h.data(res, [{ ...row('IDLE'), sinceSec: 99 }, { ...row('BUSY'), sinceSec: 81 }]); h.clock.tick(150);
  assert.equal(h.snapshots.length, sent);
  for (let i = 0; i < 100; i++) h.data(res, [{ ...row('BUSY'), detail: String(i) }]);
  assert.equal(h.snapshots.length, sent); h.clock.tick(150); assert.equal(h.snapshots.length, sent + 1); assert.equal(h.last.sessions[0].detail, '99');
});
test('parses fragmented UTF-8, CRLF, comments and multiline SSE data', t => {
  const h = harness(t); const res = h.start().respond();
  const frame = Buffer.from(': heartbeat\r\nevent: snapshot\r\ndata: {"sessions":\r\ndata: ' + JSON.stringify([{ ...row('WAITING'), title: '中文猫咪' }]) + '}\r\n\r\n');
  for (let i = 0; i < frame.length; i++) res.emit('data', frame.subarray(i, i + 1));
  h.clock.tick(150); assert.equal(h.last.connection, 'online'); assert.equal(h.last.sessions[0].title, '中文猫咪');
});
for (const payload of ['not-json', '{}', '{"sessions":[{}]}', '{"sessions":[{"agent":"constructor","sessionId":"x","state":"BUSY"}]}']) {
  test(`rejects malformed snapshot: ${payload}`, t => {
    const h = harness(t); const res = h.start().respond(); res.emit('data', Buffer.from(`data: ${payload}\n\n`));
    h.clock.tick(150); assert.equal(h.last.connection, 'offline'); assert.equal(res.destroyed, true);
    assert.ok(h.snapshots.every(s => s.connection !== 'online'));
  });
}
test('partial malformed rows are excluded and display strings are bounded', t => {
  const h = harness(t); const res = h.start().respond(); h.data(res, [{}, { ...row('BUSY'), title: 'a'.repeat(1000), detail: 'b'.repeat(1000) }]);
  h.clock.tick(150); assert.equal(h.last.total, 1); assert.equal(h.last.sessions[0].title.length, 160); assert.equal(h.last.sessions[0].detail.length, 320);
});
test('disconnect clears sessions immediately; retries with backoff and valid snapshot restores state', t => {
  const h = harness(t); let res = h.start().respond(); h.data(res, [row('BUSY')]); h.clock.tick(150);
  res.emit('close'); assert.equal(h.last.connection, 'offline'); assert.equal(h.last.total, 0);
  h.clock.tick(999); assert.equal(h.requests.length, 1); h.clock.tick(1); assert.equal(h.requests.length, 2);
  h.requests[1].req.emit('error', new Error()); h.clock.tick(1999); assert.equal(h.requests.length, 2); h.clock.tick(1); assert.equal(h.requests.length, 3);
  res = h.requests[2].respond(); h.data(res, [row('WAITING')]); h.clock.tick(150); assert.equal(h.last.state, 'WAITING');
});
test('stop cancels pending publications, requests, timers and late responses', t => {
  const h = harness(t); const request = h.start(); const res = request.respond(); h.data(res, [row('BUSY')]);
  const sent = h.snapshots.length; h.bridge.stop(); assert.equal(request.req.destroyed, true); assert.equal(res.destroyed, true); assert.equal(h.timers.size, 0);
  h.clock.tick(100000); h.data(res, [row('ERROR')]); request.req.emit('error', new Error());
  assert.equal(h.snapshots.length, sent); assert.equal(h.requests.length, 1);
  assert.equal(request.respond().destroyed, true);
});
test('config replacement discards old connection and ignores late data', t => {
  const h = harness(t); const old = h.start().respond(); h.data(old, [row('BUSY')]); h.clock.tick(150);
  const next = h.start({ ...config, deviceId: 'other', token: 'replacement', centerUrl: 'http://next.test' });
  assert.equal(h.last.connection, 'connecting'); assert.equal(h.last.total, 0); assert.equal(old.destroyed, true);
  h.data(old, [row('ERROR')]); const res = next.respond(); h.data(res, [row('WAITING', 'other', 'other')]); h.clock.tick(150);
  assert.equal(h.last.deviceId, 'other'); assert.equal(h.last.state, 'WAITING');
});
test('credentials stay in headers, non-HTTP URLs and redirects are rejected', t => {
  const h = harness(t); const request = h.start({ ...config, centerUrl: 'https://center.test/?token=old' });
  assert.equal(request.url, 'https://center.test/stream'); assert.equal(request.options.headers.Authorization, 'Bearer test-token');
  assert.ok(!JSON.stringify(h.snapshots).includes('test-token'));
  request.respond(302, 'text/html'); assert.equal(h.last.connection, 'offline'); assert.equal(h.requests.length, 1);
  h.bridge.start({ ...config, centerUrl: 'file:///private/file' }); assert.equal(h.requests.length, 1); assert.equal(h.timers.size, 0);
});
test('response timeout, first snapshot timeout and heartbeat silence timeout release connections', t => {
  const h = harness(t); h.start(); h.clock.tick(10000); assert.equal(h.last.connection, 'offline');
  const first = h.start().respond(); first.emit('data', Buffer.from(': ping\n\n')); h.clock.tick(10000); assert.equal(first.destroyed, true);
  const online = h.start().respond(); h.data(online, [row('BUSY')]); h.clock.tick(150); assert.equal(h.last.connection, 'online');
  h.clock.tick(20000); online.emit('data', Buffer.from(': ping\n\n')); h.clock.tick(20000); assert.equal(h.last.connection, 'online');
  h.clock.tick(25000); assert.equal(h.last.connection, 'offline'); assert.equal(h.last.total, 0);
});
test('oversized SSE frame disconnects rather than silently truncating sessions', t => {
  const h = harness(t); const res = h.start().respond(); res.emit('data', Buffer.from('data: ' + 'x'.repeat(2 * 1024 * 1024)));
  assert.equal(h.last.connection, 'offline'); assert.equal(res.destroyed, true);
});
test('screen metadata preserves untitled fallback, tokens and project; priority ties follow center update order', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [{ ...row('BUSY', 'older'), title: '', project: 'repository', tokens: 0, updatedAt: 100, sinceSec: 12 },
    { ...row('BUSY', 'newer'), updatedAt: 200, tokens: 45000 }]); h.clock.tick(150);
  assert.match(h.last.sessions[0].key, /newer/);
  const older = h.last.sessions[1];
  assert.equal(older.title, ''); assert.equal(older.project, 'repository'); assert.equal(older.tokens, 0);
  assert.equal(typeof older.sinceAt, 'number');
  const count = h.snapshots.length;
  h.data(res, [{ ...row('BUSY', 'older'), title: '', project: 'renamed', tokens: 1000, updatedAt: 300, sinceSec: 30 }]); h.clock.tick(150);
  assert.equal(h.snapshots.length, count + 1); assert.equal(h.last.sessions[0].sinceAt, older.sinceAt);
  assert.equal(h.last.sessions[0].tokens, 1000); assert.equal(h.last.sessions[0].project, 'renamed');
});
test('invalid optional metadata is not passed to shared screen and state changes reanchor duration', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [{ ...row('BUSY'), project: {}, tokens: -1, sinceSec: '12', updatedAt: -1 }]); h.clock.tick(150);
  assert.equal(h.last.sessions[0].tokens, undefined); assert.equal(h.last.sessions[0].sinceAt, undefined);
  assert.equal(h.last.sessions[0].project, ''); assert.equal(h.last.sessions[0].updatedAt, undefined);
  h.data(res, [{ ...row('BUSY'), sinceSec: 99 }]); h.clock.tick(150);
  const old = h.last.sessions[0].sinceAt;
  h.data(res, [{ ...row('WAITING', 'BUSY'), sinceSec: 0 }]); h.clock.tick(150);
  assert.ok(h.last.sessions[0].sinceAt > old); assert.equal(h.last.state, 'WAITING');
});

const finished = (id = 'task', turn = 'turn-1', outcome = 'completed') => ({
  ...row('IDLE', id), turnEnd: { id: turn, outcome },
});
test('explicit per-session endings survive coalescing while another session remains busy', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [row('BUSY', 'task'), row('BUSY', 'other')]);
  assert.equal(h.last.connection, 'online', 'publish initial baseline immediately');
  assert.equal(h.last.completions, undefined);
  h.data(res, [finished(), row('BUSY', 'other')]);
  h.data(res, [row('BUSY', 'task'), row('BUSY', 'other')]);
  h.clock.tick(150);
  assert.equal(h.last.state, 'BUSY'); assert.equal(h.last.completions.length, 1);
  assert.equal(h.last.completions[0].outcome, 'completed');
  h.data(res, [finished('task', 'turn-2', 'ended'), row('BUSY', 'other')]); h.clock.tick(150);
  assert.equal(h.last.completions.length, 2);
  assert.notEqual(h.last.completions[0].id, h.last.completions[1].id);
  assert.equal(h.last.completions[1].outcome, 'ended');
  h.data(res, [finished('task', 'turn-3'), row('BUSY', 'other')]); h.clock.tick(150);
  assert.equal(h.last.completions.length, 2, 'duplicate Stop without a new BUSY round is ignored');
});
test('initial historical endings, ordinary idle, errors, removals and reconnects cannot notify', t => {
  const h = harness(t); let res = h.start().respond();
  h.data(res, [finished()]); assert.equal(h.last.completions, undefined);
  h.data(res, [row('BUSY', 'task')]); h.data(res, [row('IDLE', 'task')]); h.clock.tick(150);
  assert.equal(h.last.completions, undefined, 'TTL/backfill/legacy IDLE carries no end evidence');
  h.data(res, [row('ERROR', 'task')]); h.data(res, [finished()]); h.clock.tick(150);
  assert.equal(h.last.completions, undefined);
  h.data(res, [row('BUSY', 'task')]); h.data(res, []); h.data(res, [finished()]); h.clock.tick(150);
  assert.equal(h.last.completions, undefined);
  h.data(res, [row('BUSY', 'task')]); res.emit('close'); h.clock.tick(1000);
  res = h.requests.at(-1).respond(); h.data(res, [finished()]);
  assert.equal(h.last.completions, undefined);
});
test('qualified terminal evidence after TTL idle notifies once, enrich/reorders do not replay it', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [row('BUSY', 'task')]); h.data(res, [row('IDLE', 'task')]); h.clock.tick(150);
  h.data(res, [finished()]); h.clock.tick(150); assert.equal(h.last.completions.length, 1);
  h.data(res, [{ ...finished(), title: 'enriched', tokens: 300 }]); h.clock.tick(150);
  assert.equal(h.last.completions.length, 1);
});
test('invalid end metadata is ignored without disrupting normal session state', t => {
  const h = harness(t); const res = h.start().respond(); h.data(res, [row('BUSY', 'task')]);
  for (const turnEnd of [null, [], {}, { id: '', outcome: 'completed' }, { id: 'x', outcome: 'cancelled' },
    { id: 'x\n', outcome: 'ended' }, { id: 'x'.repeat(257), outcome: 'completed' }]) {
    h.data(res, [{ ...finished(), turnEnd }]); h.clock.tick(150);
    assert.equal(h.last.completions, undefined); assert.equal(h.last.sessions[0].turnEnd, undefined);
  }
});
test('scope is applied before completion detection and fresh connection ids never reuse old notification ids', t => {
  const h = harness(t); let res = h.start().respond();
  h.data(res, [row('BUSY', 'task'), row('BUSY', 'remote', 'other')]);
  h.data(res, [finished(), { ...finished('remote'), device: 'other' }]); h.clock.tick(150);
  assert.equal(h.last.completions.length, 1); const id = h.last.completions[0].id;
  res = h.start().respond(); h.data(res, [row('BUSY', 'task')]); h.data(res, [finished()]); h.clock.tick(150);
  assert.equal(h.last.completions.length, 1); assert.notEqual(h.last.completions[0].id, id);
});
test('bursts larger than the retained history deliver all new completions before trimming', t => {
  const h = harness(t); const res = h.start().respond();
  const rows = Array.from({ length: 70 }, (_, i) => row('BUSY', `task-${i}`));
  h.data(res, rows); h.data(res, rows.map(r => ({ ...r, state: 'IDLE', turnEnd: { id: 't', outcome: 'completed' } })));
  h.clock.tick(150); assert.equal(h.last.completions.length, 70);
  assert.equal(new Set(h.last.completions.map(e => e.id)).size, 70);
  h.data(res, rows.map(r => ({ ...r, state: 'IDLE', title: 'new metadata' }))); h.clock.tick(150);
  assert.equal(h.last.completions.length, 64);
});
test('a received end is published before immediate disconnect and never replays on reconnect', t => {
  const h = harness(t); let res = h.start().respond();
  h.data(res, [row('BUSY', 'task')]); h.data(res, [finished()]);
  assert.equal(h.last.completions.length, 1);
  res.emit('close'); h.clock.tick(1000); res = h.requests.at(-1).respond(); h.data(res, [finished()]);
  assert.equal(h.last.completions, undefined);
  assert.equal(h.snapshots.filter(s => s.completions?.length).length, 1);
});
test('same terminal id repeated after a BUSY snapshot cannot finish the next turn', t => {
  const h = harness(t); const res = h.start().respond();
  h.data(res, [row('BUSY', 'task')]); h.data(res, [finished()]);
  h.data(res, [row('BUSY', 'task')]); h.data(res, [finished()]); h.clock.tick(150);
  assert.equal(h.last.completions.length, 1);
  h.data(res, [finished('task', 'next-turn')]); assert.equal(h.last.completions.length, 2);
});
test('parser to wire decoder to center snapshots to pet produces exactly one real completion', async t => {
  const { AgentStore } = await import('../../../server/src/store.ts');
  const { decodeEvent } = await import('../../../shared/event-protocol.ts');
  const { parseClaudeEvent } = await import('../../../shared/claude.ts');
  const { WorkbuddyTracker } = await import('../../../shared/workbuddy.ts');
  const store = new AgentStore(); const h = harness(t); const res = h.start().respond();
  h.data(res, store.sessionSnapshot());
  store.on('change', () => h.data(res, store.sessionSnapshot()));
  const deliver = event => {
    const decoded = decodeEvent({ ...event, deviceId: 'mac' }); assert.ok('event' in decoded);
    store.receive(decoded.event);
  };
  for (const hook_event_name of ['UserPromptSubmit', 'Stop']) {
    deliver(parseClaudeEvent({ hook_event_name, session_id: 'task', cwd: '/project' }));
  }
  assert.equal(h.last.completions.length, 1); assert.equal(h.last.completions[0].outcome, 'completed');
  deliver(parseClaudeEvent({ hook_event_name: 'Stop', session_id: 'task' }));
  const tracker = new WorkbuddyTracker();
  const session_id = 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
  deliver(tracker.parse({ hook_event_name: 'UserPromptSubmit', session_id }));
  deliver(tracker.parse({ hook_event_name: 'FinalStop', final_stop_reason: 'cancelled', session_id }));
  h.clock.tick(150); assert.equal(h.last.completions.length, 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { registerApi } from './routes/api.ts';
import { store } from './store.ts';
import type { AgentView, SessionView } from '../../shared/types.ts';

function session(agent: string, label = agent, overrides: Partial<SessionView> = {}): SessionView {
  return {
    agent, label, short: agent, sessionId: `${agent}-1`, state: 'BUSY',
    project: 'demo', title: 'Example', sinceSec: 2, updatedAt: 12345, ...overrides,
  };
}

// Register only the read API and use Fastify injection: no listen(), service startup,
// collectors, timers, HOME configuration or transcript access. Mock the store boundary
// so UI/API tests do not depend on Agent ID validation or concurrent store changes.
test('backfill counts all current agents and sessions dynamically on every request', async t => {
  const app = Fastify();
  registerApi(app);
  t.after(() => app.close());
  let sessions: SessionView[] = [
    session('nova', 'Nova 插件'),
    session('nova', 'Nova 插件', { sessionId: 'nova-idle', state: 'IDLE' }),
    session('claude', 'Claude Code'),
    session('codex', 'Codex'),
    session('pi', 'Pi'),
    session('workbuddy', 'WorkBuddy'),
    session('without-label', ''),
  ];
  t.mock.method(store, 'sessionSnapshot', () => sessions);
  const response = await app.inject({ method: 'GET', url: '/api/diag/backfill' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const body = response.json();
  assert.deepEqual(Object.keys(body).sort(), ['byAgent', 'counts', 'found', 'sessions']);
  assert.deepEqual(body.counts, { nova: 2, claude: 1, codex: 1, pi: 1, workbuddy: 1, 'without-label': 1 });
  assert.deepEqual(body.byAgent, body.counts);
  assert.equal(body.found, sessions.length);
  assert.equal(body.sessions[0].label, 'Nova 插件');
  assert.equal(body.sessions[6].label, 'without-label');
  assert.deepEqual(body.sessions.map((s: SessionView) => s.sessionId), sessions.map(s => s.sessionId));
  sessions = [session('arrived-later', '新接入插件')];
  const updated = (await app.inject('/api/diag/backfill')).json();
  assert.deepEqual(updated.counts, { 'arrived-later': 1 });
  assert.deepEqual(updated.byAgent, { 'arrived-later': 1 });
  assert.equal(updated.sessions[0].label, '新接入插件');
  sessions = [];
  assert.deepEqual((await app.inject('/api/diag/backfill')).json(), { found: 0, counts: {}, byAgent: {}, sessions: [] });
});

test('backfill counts special object keys safely and does not apply screen limits', async t => {
  const app = Fastify();
  registerApi(app);
  t.after(() => app.close());
  const sessions = [
    session('constructor'), session('__proto__'), session('toString'),
    session('__proto__', '__proto__', { sessionId: 'second' }),
    ...Array.from({ length: 30 }, (_, i) => session(`plugin-${i}`)),
  ];
  t.mock.method(store, 'sessionSnapshot', () => sessions);
  const response = await app.inject('/api/diag/backfill');
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.found, sessions.length);
  assert.equal(body.sessions.length, sessions.length);
  assert.equal(body.counts.constructor, 1);
  assert.equal(body.counts.__proto__, 2);
  assert.equal(body.counts.toString, 1);
  assert.ok(Object.hasOwn(body.counts, '__proto__'));
  assert.deepEqual(body.byAgent, body.counts);
  assert.ok(Object.hasOwn(body.byAgent, '__proto__'));
  assert.equal(Object.values(body.counts).reduce<number>((sum, count) => sum + Number(count), 0), sessions.length);
  assert.equal(Object.hasOwn(Object.prototype, 'plugin-0'), false);
});

test('snapshot retains sessions/agents/ts and diagnostics include labels without filesystem scanning', async t => {
  const app = Fastify();
  registerApi(app);
  t.after(() => app.close());
  const label = `<plugin & "label">`;
  const sessions = [session('dynamic-plugin', label, { detail: 'Read' })];
  const agents: AgentView[] = [{
    id: 'dynamic-plugin', label, state: 'BUSY', sessionCount: 1, sinceSec: 2, updatedAt: 12345,
  }];
  t.mock.method(store, 'sessionSnapshot', () => sessions);
  t.mock.method(store, 'snapshot', () => agents);
  const snapshot = (await app.inject('/api/snapshot')).json();
  assert.deepEqual(Object.keys(snapshot).sort(), ['agents', 'sessions', 'ts']);
  assert.deepEqual(snapshot.sessions, sessions);
  assert.deepEqual(snapshot.agents, agents);
  assert.equal(typeof snapshot.ts, 'number');
});

test('health advertises protocol v2 capabilities while preserving ok and integer uptime', async t => {
  const app = Fastify();
  registerApi(app);
  t.after(() => app.close());
  t.mock.method(process, 'uptime', () => 123.75);
  const response = await app.inject('/health');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    ok: true,
    uptime: 123,
    protocolVersion: 2,
    capabilities: { dynamicAgents: true, eventReceipts: true },
  });
});

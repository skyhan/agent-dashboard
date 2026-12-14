import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AGENT_IDS, agentLabelOf, isAgentId, type AgentEvent } from '../../shared/types.ts';
import { decodeEvent, parseEventReceipt } from '../../shared/event-protocol.ts';
import { rawStats } from './control/events.ts';
import { parseClaudeEvent } from '../../shared/claude.ts';
import { parseCodexEvent } from '../../shared/codex.ts';
import { parseWorkbuddyEvent } from '../../shared/workbuddy.ts';

const originalProbe = process.env.PROBE;
process.env.PROBE = '0';
const { AgentStore, STORE_LIMITS, store } = await import('./store.ts');
const { config } = await import('./config.ts');
const { registerEvents } = await import('./routes/events.ts');
const { registerEnrich } = await import('./routes/enrich.ts');
const { registerIngest } = await import('./routes/ingest.ts');
const { registerApi } = await import('./routes/api.ts');
if (originalProbe === undefined) delete process.env.PROBE; else process.env.PROBE = originalProbe;

function event(agent = 'future-agent', overrides: Partial<AgentEvent> = {}): AgentEvent {
  return { agent, sessionId: 'session-1', state: 'BUSY', ts: Date.now(), ...overrides };
}

test('agent identities are extensible but safe for paths, object keys and bounded memory', () => {
  for (const id of [...AGENT_IDS, 'future-agent', 'a', 'a_123', 'a'.repeat(48)]) assert.equal(isAgentId(id), true, id);
  for (const id of ['', 'a'.repeat(49), '__proto__', 'constructor', 'prototype', '../x', 'a/b', 'a\\b', 'A', 'a\n', 'a\0', 'é', '0abc', null]) {
    assert.equal(isAgentId(id), false, String(id));
  }
  assert.equal(agentLabelOf('future-agent'), 'future-agent');
  assert.equal(agentLabelOf('constructor'), 'constructor');
  const decoded = decodeEvent({ ...event(), agentLabel: '  New\nPlugin  ', title: '# title\nignored' });
  assert.ok('event' in decoded);
  assert.equal(decoded.event.agentLabel, 'New Plugin');
  assert.equal(decoded.event.title, 'title');
  for (const fields of [{ sessionId: '' }, { sessionId: ' ' }, { ts: Infinity }, { ts: -1 }, { state: 'other' }]) {
    assert.ok('reason' in decodeEvent({ ...event(), ...fields }));
  }
});

test('one running store discovers future agents, labels, metadata, lifecycle and compact views', () => {
  const s = new AgentStore();
  assert.equal(s.snapshot().some((a) => a.id === 'future-agent'), false);
  let changes = 0;
  s.on('change', () => changes++);
  const first = event();
  assert.deepEqual(s.receive(first), { accepted: true, changed: true });
  assert.equal(s.snapshot().find((a) => a.id === first.agent)?.label, first.agent);
  assert.equal(s.receive({ ...first, agentLabel: 'Future Agent' }).accepted, true);
  assert.equal(changes, 2, 'label-only changes must reach SSE');
  assert.equal(s.snapshot().find((a) => a.id === first.agent)?.label, 'Future Agent');
  s.receive({ ...first, state: 'WAITING', ts: first.ts + 1000 });
  assert.equal(s.applyEnrich({ agent: first.agent, sessionId: first.sessionId, tokens: 0, title: 'A task' }), true);
  const view = s.sessionSnapshot()[0]!;
  assert.equal(view.label, 'Future Agent');
  assert.equal(view.tokens, 0);
  assert.equal(s.screen([view]).s[0]?.a, 'future-agent');
  assert.equal(s.compact().agents[0]?.n, 'Future Agent');
  assert.deepEqual(s.receive({ ...first, ts: first.ts - 2000 }), { accepted: true, changed: false });
  assert.equal(s.sessionSnapshot()[0]?.state, 'WAITING');
  s.receive({ ...first, state: 'ENDED', ts: first.ts + 2000 });
  assert.equal(s.hasSession(first.agent, first.sessionId), false);
  assert.equal(s.snapshot().find((a) => a.id === first.agent)?.state, 'OFFLINE');
  s.sweep(Date.now() + config.ttl.idleMs + 10);
  assert.equal(s.snapshot().some((a) => a.id === first.agent), false);
  s.receive(event('another-agent'));
  s.reset();
  assert.deepEqual(s.snapshot().map((a) => a.id), [...AGENT_IDS]);
  assert.equal(s.sessionSnapshot().length, 0);
});

test('same-state screen order follows state entry time, not keepalive refreshes', () => {
  const s = new AgentStore();
  const t0 = Date.now() - 60_000;
  const ids = () => s.sessionSnapshot().map((v) => v.sessionId);
  s.receive(event('plugin-a', { sessionId: 'old-idle', state: 'IDLE', ts: t0 }));
  s.receive(event('plugin-a', { sessionId: 'new-idle', state: 'IDLE', ts: t0 + 10_000 }));
  s.receive(event('plugin-a', { sessionId: 'busy', state: 'BUSY', ts: t0 + 1_000 }));
  assert.deepEqual(ids(), ['busy', 'new-idle', 'old-idle']);
  // Same-state heartbeats refresh updatedAt but must not reorder the screen.
  s.receive(event('plugin-a', { sessionId: 'old-idle', state: 'IDLE', ts: t0 + 20_000 }));
  assert.deepEqual(ids(), ['busy', 'new-idle', 'old-idle']);
  // A real state transition moves the row to the front of its new group.
  s.receive(event('plugin-a', { sessionId: 'busy', state: 'IDLE', ts: t0 + 30_000 }));
  assert.deepEqual(ids(), ['busy', 'new-idle', 'old-idle']);
  // Equal entry times fall back to a deterministic sessionId order.
  s.receive(event('plugin-a', { sessionId: 'b-tie', state: 'BUSY', ts: t0 + 40_000 }));
  s.receive(event('plugin-a', { sessionId: 'a-tie', state: 'BUSY', ts: t0 + 40_000 }));
  assert.deepEqual(ids().slice(0, 2), ['a-tie', 'b-tie']);
});

test('dynamic agent and session limits do not evict active data or block existing updates', () => {
  const s = new AgentStore();
  for (let i = AGENT_IDS.length; i < STORE_LIMITS.agents; i++) {
    assert.equal(s.receive(event(`agent-${i}`)).accepted, true);
  }
  assert.deepEqual(s.receive(event('one-too-many')), { accepted: false, reason: 'agent-limit', retryable: true });
  assert.equal(s.receive(event('agent-6', { state: 'IDLE' })).accepted, true);
  assert.deepEqual(s.receive(event('unseen-ended', { state: 'ENDED' })), { accepted: true, changed: false });
  const full = new AgentStore();
  for (let i = 0; i < STORE_LIMITS.sessionsPerAgent; i++) {
    assert.equal(full.receive(event('future-agent', { sessionId: `s${i}` })).accepted, true);
  }
  assert.deepEqual(full.receive(event('future-agent', { sessionId: 'overflow' })), {
    accepted: false, reason: 'session-limit', retryable: true,
  });
  assert.equal(full.receive(event('future-agent', { sessionId: 's0', state: 'ENDED' })).accepted, true);
  assert.equal(full.receive(event('future-agent', { sessionId: 'overflow' })).accepted, true);
  for (const bad of [event('../x'), event('valid', { sessionId: '' }), event('valid', { ts: NaN })]) {
    assert.equal(full.receive(bad).accepted, false);
  }
});

test('capacity-rejected events cannot resurrect sessions after terminal acknowledgement', () => {
  const s = new AgentStore();
  for (let i = AGENT_IDS.length; i < STORE_LIMITS.agents; i++) s.receive(event(`agent-${i}`));
  const queued = event('rejected-then-ended', { ts: Date.now() });
  assert.equal(s.receive(queued).accepted, false);
  assert.equal(s.receive({ ...queued, state: 'ENDED', ts: queued.ts + 1 }).accepted, true);
  assert.deepEqual(s.receive(queued), { accepted: true, changed: false });
  assert.equal(s.hasSession(queued.agent, queued.sessionId), false);
  const fresh = new AgentStore();
  fresh.receive({ ...queued, state: 'ENDED', ts: queued.ts + 1 });
  assert.deepEqual(fresh.receive(queued), { accepted: true, changed: false });
  assert.equal(fresh.receive({ ...queued, ts: queued.ts + 2 }).accepted, true);
  assert.equal(fresh.hasSession(queued.agent, queued.sessionId), true);
  fresh.reset();
  assert.equal(fresh.receive(queued).accepted, true);
});

test('live HTTP routes accept unknown agents and return truthful mixed-batch receipts', async (t) => {
  store.reset();
  const app = Fastify();
  registerEvents(app);
  registerEnrich(app);
  registerIngest(app);
  registerApi(app);
  t.after(async () => { await app.close(); store.reset(); });
  const first = event('unbundled-plugin', { agentLabel: 'Unbundled Plugin' });
  assert.equal((await app.inject('/api/snapshot')).json().agents.some((a: { id: string }) => a.id === first.agent), false);
  const result = await app.inject({ method: 'POST', url: '/events', payload: { events: [
    first, { ...first, agent: '__proto__' }, null, { ...first, sessionId: ' ' },
  ] } });
  assert.equal(result.statusCode, 202);
  const receipt = parseEventReceipt(result.json(), 4)!;
  assert.ok(receipt);
  assert.equal(receipt.accepted, 1);
  assert.equal(receipt.applied, 1);
  assert.deepEqual(receipt.rejected.map((r) => r.index), [1, 2, 3]);
  assert.equal(rawStats().byAgent.__proto__?.failed, 1);
  const duplicate = (await app.inject({ method: 'POST', url: '/events', payload: first })).json();
  assert.equal(duplicate.accepted, 1);
  assert.equal(duplicate.applied, 0);
  const enrich = (sessionId: string) => app.inject({ method: 'POST', url: '/enrich', payload: {
    agent: first.agent, sessionId, tokens: 100, title: '# Accepted metadata',
  } });
  const missing = (await enrich('missing')).json();
  assert.equal(missing.accepted, false);
  assert.equal(missing.reason, 'missing-session');
  assert.equal(missing.retryable, true);
  assert.equal((await enrich(first.sessionId)).json().accepted, true);
  assert.equal((await enrich(first.sessionId)).json().accepted, true, 'unchanged metadata is still accepted');
  const snapshot = (await app.inject('/api/snapshot')).json();
  assert.equal(snapshot.sessions[0].label, first.agentLabel);
  assert.equal(snapshot.sessions[0].tokens, 100);
  assert.equal((await app.inject('/api/diag/backfill')).json().byAgent[first.agent], 1);
  assert.equal((await app.inject('/api/screen')).json().s[0].a, first.agent);
  const alias = (await app.inject({ method: 'POST', url: '/ingest/another-new', payload: event('another-new') })).json();
  assert.equal(alias.accepted, 1);
  const invalidAlias = (await app.inject({ method: 'POST', url: '/ingest/Invalid', payload: { events: [first, first] } })).json();
  assert.ok(parseEventReceipt(invalidAlias, 2));
  assert.deepEqual(invalidAlias.rejected.map((r: { index: number }) => r.index), [0, 1]);
  const debug = await app.inject({ method: 'POST', url: '/debug/emit', payload: { agent: 'debug-new', state: 'WAITING' } });
  assert.equal(debug.statusCode, 200);
  const health = (await app.inject('/health')).json();
  assert.equal(health.capabilities.dynamicAgents, true);
  assert.equal(health.capabilities.eventReceipts, true);
});

test('receipt validation rejects mismatched counts, duplicate indices and unversioned ACKs', () => {
  const receipt = { protocolVersion: 2, ok: false, received: 2, accepted: 1, applied: 1,
    rejected: [{ index: 1, reason: 'agent-limit', retryable: true }] };
  assert.ok(parseEventReceipt(receipt, 2));
  assert.equal(parseEventReceipt({ ...receipt, received: 3 }, 2), undefined);
  assert.equal(parseEventReceipt({ ...receipt, accepted: 0, rejected: [...receipt.rejected, ...receipt.rejected] }, 2), undefined);
  assert.equal(parseEventReceipt({ ...receipt, ok: true }, 2), undefined);
  assert.equal(parseEventReceipt({ ok: true }, 2), undefined);
});

test('qualified parser endings survive wire decoding and store snapshots; cancellation is never success', () => {
  const claude = parseClaudeEvent({ hook_event_name: 'Stop', session_id: 's' })!;
  assert.equal(claude.turnEnd?.outcome, 'completed');
  assert.equal(parseClaudeEvent({ hook_event_name: 'Stop', stop_hook_active: true }), null);
  for (const hook_event_name of ['SessionStart', 'SessionEnd', 'Notification', 'StopFailure', 'SubagentStop']) {
    assert.equal(parseClaudeEvent({ hook_event_name })?.turnEnd, undefined);
  }
  const codex = parseCodexEvent({ hook_event_name: 'Stop', session_id: 's', turn_id: 't1' })!;
  assert.deepEqual(codex.turnEnd, { id: 'turn:t1', outcome: 'ended' });
  assert.equal(parseCodexEvent({ hook_event_name: 'Stop', stop_hook_active: true }), null);
  assert.deepEqual(parseCodexEvent({ type: 'agent-turn-complete', 'thread-id': 's', 'turn-id': 't1' })?.turnEnd, codex.turnEnd);
  const wb = (reason: string) => parseWorkbuddyEvent({ hook_event_name: 'FinalStop',
    session_id: 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2', final_stop_reason: reason });
  assert.equal(wb('completed')?.turnEnd?.outcome, 'completed');
  for (const reason of ['cancelled', 'interrupted', 'failed', 'unknown']) assert.equal(wb(reason)?.turnEnd, undefined);
  for (const terminal of [claude, codex, wb('completed')!]) {
    const decoded = decodeEvent(terminal); assert.ok('event' in decoded);
    assert.deepEqual(decoded.event.turnEnd, terminal.turnEnd);
    const s = new AgentStore(); s.receive({ ...terminal, state: 'BUSY', turnEnd: undefined, ts: terminal.ts - 1 });
    s.receive(decoded.event); assert.deepEqual(s.sessionSnapshot()[0]?.turnEnd, terminal.turnEnd);
  }
});

test('end metadata is validated, only IDLE can carry it and stale endings cannot celebrate', () => {
  for (const turnEnd of [null, [], {}, { id: '', outcome: 'completed' }, { id: 'x', outcome: 'cancelled' },
    { id: 'x\n', outcome: 'ended' }, { id: 'x'.repeat(257), outcome: 'completed' }]) {
    const decoded = decodeEvent({ ...event(), state: 'IDLE', turnEnd }); assert.ok('event' in decoded);
    assert.equal(decoded.event.turnEnd, undefined);
  }
  const turnEnd = { id: 't1', outcome: 'completed' as const };
  const decoded = decodeEvent({ ...event(), turnEnd }); assert.ok('event' in decoded); assert.equal(decoded.event.turnEnd, undefined);
  const s = new AgentStore(); const e = event(); s.receive(e);
  s.receive({ ...e, ts: e.ts - 500, state: 'IDLE', turnEnd });
  assert.equal(s.sessionSnapshot()[0]?.turnEnd, undefined);
});

test('terminal metadata pushes an SSE change even after TTL idle, is immutable to clients and clears on new state', () => {
  const s = new AgentStore(); const e = event(); let changes = 0; s.on('change', () => changes++);
  s.receive(e); const expiredAt = e.ts + config.ttl.busyMs + 1;
  s.sweep(expiredAt); assert.equal(s.sessionSnapshot()[0]?.state, 'IDLE');
  assert.equal(s.sessionSnapshot()[0]?.turnEnd, undefined);
  const turnEnd = { id: 't1', outcome: 'completed' as const };
  // Stop was emitted just before sweep but arrived after the collector's batching window.
  const terminal = { ...e, state: 'IDLE' as const, ts: expiredAt - 100, turnEnd };
  assert.equal(s.apply(terminal), true); assert.equal(changes, 3);
  assert.equal(s.apply(terminal), false); assert.equal(changes, 3);
  s.sessionSnapshot()[0]!.turnEnd!.id = 'tampered';
  assert.equal(s.sessionSnapshot()[0]?.turnEnd?.id, 't1');
  s.applyEnrich({ agent: e.agent, sessionId: e.sessionId, title: 'enriched' });
  assert.equal(s.sessionSnapshot()[0]?.turnEnd?.id, 't1');
  s.receive({ ...e, ts: expiredAt + 2 }); assert.equal(s.sessionSnapshot()[0]?.turnEnd, undefined);
  s.receive({ ...terminal, ts: expiredAt + 3 });
  s.receive({ ...e, state: 'IDLE', rawEvent: 'backfill:IDLE', ts: expiredAt + 4 });
  assert.equal(s.sessionSnapshot()[0]?.turnEnd, undefined);
});

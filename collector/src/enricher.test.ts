import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentEvent } from '../../shared/types.ts';
import { parseCodexHook } from '../../shared/codex.ts';
import { reconcileWaiting } from './enricher.ts';
import { Registry } from './registry.ts';

function setup() {
  const registry = new Registry();
  registry.watchWaiting('codex', 'session', 'rollout.jsonl', 'call_wait', 100);
  const events: AgentEvent[] = [];
  return { registry, events, emit: (event: AgentEvent) => { events.push(event); } };
}

test('Resolved Codex wait emits BUSY once, without a turnEnd celebration', async () => {
  const deps = setup();
  await reconcileWaiting(deps, async () => 'BUSY');
  assert.equal(deps.events.length, 1);
  assert.equal(deps.events[0]?.state, 'BUSY');
  assert.equal(deps.events[0]?.turnEnd, undefined);
  assert.equal(deps.registry.waitingWatch().length, 0);
  await reconcileWaiting(deps, async () => 'BUSY');
  assert.equal(deps.events.length, 1);
});

test('Unresolved waits remain registered', async () => {
  const deps = setup();
  await reconcileWaiting(deps, async () => undefined);
  assert.equal(deps.events.length, 0);
  assert.equal(deps.registry.waitingWatch().length, 1);
});

test('Never approval policy cannot create a human wait or clear an existing question', () => {
  const deps = setup();
  const previous = deps.registry.waitingWatch()[0];
  for (const hook_event_name of ['PermissionRequest', 'permission_request']) {
    const event = parseCodexHook({ hook_event_name, session_id: 'session', permission_mode: 'bypassPermissions' });
    assert.equal(event, null);
    if (event) deps.registry.updateWaiting(event);
  }
  assert.strictEqual(deps.registry.waitingWatch()[0], previous);
});

test('Manual/unknown permission modes and actual questions retain WAITING', () => {
  for (const permission_mode of [undefined, 'default', 'dontAsk', 'auto', 'future-mode']) {
    assert.equal(parseCodexHook({ hook_event_name: 'PermissionRequest', permission_mode })?.state, 'WAITING');
  }
  for (const tool_name of ['request_user_input', 'request_permissions']) {
    assert.equal(parseCodexHook({ hook_event_name: 'PreToolUse', tool_name, permission_mode: 'bypassPermissions' })?.state, 'WAITING');
    assert.equal(parseCodexHook({ hook_event_name: 'PostToolUse', tool_name, permission_mode: 'bypassPermissions' })?.state, 'BUSY');
  }
  assert.equal(parseCodexHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', permission_mode: 'bypassPermissions' })?.state, 'BUSY');
});

for (const terminal of ['task_complete', 'turn_aborted', 'task_started']) {
  test(`PermissionRequest without tool_use_id resolves via ${terminal}, not arbitrary output`, async () => {
    const deps = setup();
    const file = fileURLToPath(new URL(`.enricher-test-${randomUUID()}.jsonl`, import.meta.url));
    const hook = parseCodexHook({ hook_event_name: 'PermissionRequest', session_id: 'session', transcript_path: file })!;
    deps.registry.updateWaiting(hook);
    assert.equal(deps.registry.waitingWatch()[0]?.toolUseId, undefined);
    await writeFile(file, JSON.stringify({ type: 'response_item', timestamp: new Date(hook.ts + 1).toISOString(),
      payload: { type: 'function_call_output', output: 'uncorrelated' } }) + '\n');
    try {
      await reconcileWaiting(deps);
      assert.equal(deps.events.length, 0);
      await writeFile(file, JSON.stringify({ type: 'event_msg', timestamp: new Date(hook.ts + 1).toISOString(),
        payload: { type: terminal } }) + '\n');
      await reconcileWaiting(deps);
      assert.equal(deps.events.length, 1);
      assert.equal(deps.events[0]?.state, terminal === 'task_started' ? 'BUSY' : 'IDLE');
    } finally { await unlink(file); }
  });
}

test('Registry removes watches on activity and does not invent Claude tool ids', () => {
  const deps = setup();
  deps.registry.updateWaiting({ agent: 'codex', sessionId: 'session', state: 'BUSY', ts: 200 });
  assert.equal(deps.registry.waitingWatch().length, 0);
  deps.registry.updateWaiting({ agent: 'claude', sessionId: 'session', state: 'WAITING', transcriptPath: 'file', ts: 200 });
  assert.equal(deps.registry.waitingWatch().length, 0);
});

for (const change of ['BUSY', 'ENDED', 'NEW_WAIT_SAME_ID', 'NEW_WAIT_OTHER_ID']) {
  test(`Disk completion cannot overwrite ${change} received during the read`, async () => {
    const deps = setup();
    await reconcileWaiting(deps, async () => {
      await Promise.resolve();
      if (change === 'ENDED') deps.registry.untrack('codex', 'session');
      else if (change === 'BUSY') deps.registry.unwatchWaiting('codex', 'session');
      else deps.registry.watchWaiting('codex', 'session', 'rollout.jsonl', change === 'NEW_WAIT_SAME_ID' ? 'call_wait' : 'new', 200);
      return 'IDLE';
    });
    assert.equal(deps.events.length, 0);
    if (change.startsWith('NEW_WAIT')) assert.equal(deps.registry.waitingWatch()[0]?.sinceMs, 200);
  });
}

test('Stopping during a read suppresses fallback events', async () => {
  const deps = setup();
  let stopped = false;
  await reconcileWaiting(deps, async () => { stopped = true; return 'BUSY'; }, () => stopped);
  assert.equal(deps.events.length, 0);
});

test('Concurrent reconciliations only consume a watch once', async () => {
  const deps = setup();
  await Promise.all([reconcileWaiting(deps, async () => 'BUSY'), reconcileWaiting(deps, async () => 'BUSY')]);
  assert.equal(deps.events.length, 1);
});

test('Removing the old watch before emit preserves a new wait created by the callback', async () => {
  const deps = setup();
  await reconcileWaiting({ registry: deps.registry, emit: () => {
    deps.registry.watchWaiting('codex', 'session', 'rollout.jsonl', 'new', 200);
  } }, async () => 'BUSY');
  assert.equal(deps.registry.waitingWatch()[0]?.toolUseId, 'new');
});

test('Default resolver routes real Codex output to BUSY and Claude output to IDLE', async () => {
  const file = fileURLToPath(new URL(`.enricher-test-${randomUUID()}.jsonl`, import.meta.url));
  await writeFile(file, JSON.stringify({ type: 'response_item', timestamp: new Date(1000).toISOString(),
    payload: { type: 'function_call_output', call_id: 'call_wait', output: 'answered' } }) + '\n'
    + JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool_wait' }] } }) + '\n');
  try {
    const deps = setup();
    deps.registry.watchWaiting('codex', 'session', file, 'call_wait', 100);
    deps.registry.watchWaiting('claude', 'claude-session', file, 'tool_wait', 100);
    await reconcileWaiting(deps);
    assert.equal(deps.events.find((e) => e.agent === 'codex')?.state, 'BUSY');
    assert.equal(deps.events.find((e) => e.agent === 'claude')?.state, 'IDLE');
  } finally { await unlink(file); }
});

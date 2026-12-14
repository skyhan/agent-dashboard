import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkbuddyTracker, parseWorkbuddyEvent } from './workbuddy.ts';

const sessionId = 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
const hook = (name: string, fields: Record<string, unknown> = {}) => ({
  hook_event_name: name, session_id: sessionId, ...fields,
});

test('WorkBuddy accepts only known events and real session IDs', () => {
  for (const raw of [null, [], 'text', {}, hook('Stop'), hook('SubagentStop'),
    hook('FinalStop', { final_stop_reason: 'unknown' }),
    hook('UserPromptSubmit', { session_id: 'prewarm-123' }),
    hook('UserPromptSubmit', { session_id: '../../secret' })]) {
    assert.equal(parseWorkbuddyEvent(raw), null);
  }
});

test('FinalStop, not Stop, completes a turn and distinguishes cancellation from failure', () => {
  const tracker = new WorkbuddyTracker();
  assert.equal(tracker.parse(hook('SessionStart'), 1)?.state, 'IDLE');
  assert.equal(tracker.parse(hook('UserPromptSubmit', { cwd: '/tmp/project' }), 2)?.state, 'BUSY');
  assert.equal(tracker.parse(hook('Stop'), 3), null);
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'completed' }), 4)?.state, 'IDLE');
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'failed' }), 5)?.state, 'ERROR');
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'cancelled' }), 6)?.state, 'IDLE');
  const end = tracker.parse(hook('SessionEnd'), 7);
  assert.equal(end?.state, 'ENDED');
  assert.equal(end?.cwd, '/tmp/project');
  assert.deepEqual(tracker.active(), []);
});

test('question waiting survives unrelated parallel tools and compaction', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('UserPromptSubmit'), 1);
  assert.equal(tracker.parse(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'ask-1' }), 2)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'bash-1' }), 3)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'bash-1' }), 4)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('SessionStart', { source: 'compact' }), 6), null);
  assert.equal(tracker.parse(hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'ask-1' }), 7)?.state, 'BUSY');
});

test('permission prompts wait, informational notifications do not change state', () => {
  const tracker = new WorkbuddyTracker();
  assert.equal(tracker.parse(hook('PermissionRequest', { tool_name: 'Bash' }), 1)?.state, 'WAITING');
  for (const notification_type of ['idle_prompt', 'auth_success', 'unknown']) {
    assert.equal(tracker.parse(hook('Notification', { notification_type }), 2), null);
  }
  assert.equal(tracker.active()[0]?.state, 'WAITING');
  assert.equal(tracker.parse(hook('Notification', { notification_type: 'permission_prompt' }), 3)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('PostToolUseFailure', { tool_name: 'Bash', error: 'not a run failure' }), 4)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'cancelled' }), 5)?.state, 'IDLE');
});

test('uncorrelated permission waits survive parallel completions and exact result recovery', () => {
  for (const fields of [{ tool_name: 'Bash' }, {}]) {
    const tracker = new WorkbuddyTracker();
    tracker.parse(hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'b1' }), 1);
    tracker.parse(hook('PermissionRequest', fields), 2);
    assert.equal(tracker.parse(hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'b1' }), 3)?.state, 'WAITING');
    tracker.parse(hook('PermissionRequest', { tool_name: 'Bash', tool_use_id: 'b2' }), 4);
    const waiting = tracker.active()[0]!;
    assert.equal(tracker.resolveTools(waiting, [{ callId: 'b2', timestamp: 5 }]), null);
    assert.equal(tracker.active()[0]?.state, 'WAITING');
    assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'completed' }), 6)?.state, 'IDLE');
  }
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('PermissionRequest', { tool_name: 'Bash', tool_use_id: 'b1' }), 1);
  assert.equal(tracker.parse(hook('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 'b2' }), 2)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 'b1' }), 3)?.state, 'BUSY');
});

test('a name-only question completion cannot clear an unrelated parallel question', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('PreToolUse', { tool_name: 'AskUserQuestion' }), 1);
  assert.equal(tracker.parse(hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'other' }), 2)?.state, 'WAITING');
  assert.equal(tracker.parse(hook('UserPromptSubmit'), 3)?.state, 'BUSY');
});

test('a new user turn clears stale waiting and child events cannot finish the parent', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('PermissionRequest'), 1);
  assert.equal(tracker.parse(hook('UserPromptSubmit'), 2)?.state, 'BUSY');
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'completed', agent_id: 'child-1',
    transcript_path: `/home/projects/${sessionId}/subagents/agent-child-1.jsonl` }), 3), null);
  assert.equal(tracker.parse(hook('SessionEnd', { parent_session_id: 'parent' }), 4), null);
  assert.equal(tracker.active()[0]?.state, 'BUSY');
});

test('main session storage identity is not mistaken for a subagent', () => {
  assert.equal(parseWorkbuddyEvent(hook('UserPromptSubmit', { agent_id: 'restored-store', agent_type: 'work' }))?.state, 'BUSY');
});

test('interrupted FinalStop clears a denied or cancelled question', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q1' }), 1);
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'interrupted' }), 2)?.state, 'IDLE');
  assert.deepEqual(tracker.active(), []);
});

test('transcript tool results clear only matching pending requests', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q1' }), 10);
  const event = tracker.parse(hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'b1' }), 20)!;
  assert.equal(tracker.resolveTools(event, [{ callId: 'q1', timestamp: 9 }]), null);
  assert.equal(tracker.resolveTools(event, [{ callId: 'b1', timestamp: 21 }]), null);
  assert.equal(tracker.resolveTools(event, [{ callId: 'q1', timestamp: 22 }])?.state, 'BUSY');
});

test('tool recovery never moves the timestamp behind a later waiting hook', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q1' }), 1000);
  const waiting = tracker.parse(hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'b1' }), 5000)!;
  const recovered = tracker.resolveTools(waiting, [{ callId: 'q1', timestamp: 2000 }]);
  assert.equal(recovered?.state, 'BUSY');
  assert.equal(recovered?.ts, 5000);
  assert.equal(tracker.resolveTools(waiting, [{ callId: 'q1', timestamp: 6000 }]), null);
});

test('parser emits metadata only and never accepts caller controlled timestamps', () => {
  const tracker = new WorkbuddyTracker();
  const e = tracker.parse(hook('PreToolUse', {
    tool_name: 'Bash', prompt: 'private prompt', tool_input: { command: 'secret' },
    transcript_path: '/private/session.jsonl', error: 'sensitive', ts: Infinity,
  }), 123);
  assert.deepEqual(e, { agent: 'workbuddy', sessionId, state: 'BUSY', cwd: undefined,
    detail: 'Bash', ts: 123, rawEvent: 'PreToolUse' });
});

test('slow reconciliation cannot overwrite a newer hook', () => {
  const tracker = new WorkbuddyTracker();
  const previous = tracker.parse(hook('PermissionRequest'), 1)!;
  tracker.parse(hook('UserPromptSubmit'), 2);
  assert.equal(tracker.reconcile(previous, 'IDLE', 3), null);
  const current = tracker.active()[0]!;
  assert.equal(tracker.reconcile(current, 'IDLE', 4)?.state, 'IDLE');
  assert.deepEqual(tracker.active(), []);
});

function desktopQuestion(tracker: WorkbuddyTracker, name: string, ts: number, id?: string) {
  return tracker.parse(hook(name, name === 'Notification'
    ? { notification_type: 'permission_prompt' }
    : { tool_name: 'AskUserQuestion', tool_use_id: id }), ts);
}

test('desktop notification before answered question resolves before FinalStop', () => {
  const tracker = new WorkbuddyTracker();
  tracker.parse(hook('UserPromptSubmit'), 1);
  assert.equal(desktopQuestion(tracker, 'Notification', 2)?.state, 'WAITING');
  assert.equal(desktopQuestion(tracker, 'PreToolUse', 3, 'q1')?.state, 'WAITING');
  assert.equal(desktopQuestion(tracker, 'PostToolUse', 4, 'q1')?.state, 'BUSY');
  assert.equal(tracker.parse(hook('FinalStop', { final_stop_reason: 'completed' }), 5)?.state, 'IDLE');
});

test('desktop notification transfers to the question ID for transcript recovery', () => {
  const tracker = new WorkbuddyTracker();
  desktopQuestion(tracker, 'Notification', 10);
  const waiting = desktopQuestion(tracker, 'PreToolUse', 20, 'q1')!;
  assert.equal(tracker.resolveTools(waiting, [{ callId: 'other', timestamp: 30 }]), null);
  assert.equal(tracker.resolveTools(waiting, [{ callId: 'q1', timestamp: 31 }])?.state, 'BUSY');
});

test('duplicate starts cannot reopen questions completed by hooks or transcript', () => {
  for (const viaTranscript of [false, true]) {
    const tracker = new WorkbuddyTracker();
    desktopQuestion(tracker, 'Notification', 1);
    const waiting = desktopQuestion(tracker, 'PreToolUse', 2, 'q1')!;
    if (viaTranscript) tracker.resolveTools(waiting, [{ callId: 'q1', timestamp: 3 }]);
    else desktopQuestion(tracker, 'PostToolUse', 3, 'q1');
    assert.equal(desktopQuestion(tracker, 'PreToolUse', 4, 'q1')?.state, 'BUSY');
    desktopQuestion(tracker, 'Notification', 5);
    assert.equal(desktopQuestion(tracker, 'PreToolUse', 6, 'q1')?.state, 'WAITING');
    desktopQuestion(tracker, 'PreToolUse', 7, 'q2');
    assert.equal(desktopQuestion(tracker, 'PostToolUse', 8, 'q2')?.state, 'BUSY');
  }
});

test('transcript recovery cannot consume another anonymous notification', () => {
  const tracker = new WorkbuddyTracker();
  desktopQuestion(tracker, 'Notification', 1);
  desktopQuestion(tracker, 'Notification', 2);
  const first = desktopQuestion(tracker, 'PreToolUse', 3, 'q1')!;
  assert.equal(tracker.resolveTools(first, [{ callId: 'q1', timestamp: 4 }]), null);
  assert.equal(tracker.active()[0]?.state, 'WAITING');
  const second = desktopQuestion(tracker, 'PreToolUse', 5, 'q2')!;
  assert.equal(tracker.resolveTools(second, [{ callId: 'q2', timestamp: 6 }])?.state, 'BUSY');
});

test('each fresh question consumes only one anonymous notification', () => {
  const tracker = new WorkbuddyTracker();
  desktopQuestion(tracker, 'Notification', 1);
  desktopQuestion(tracker, 'Notification', 2);
  desktopQuestion(tracker, 'PreToolUse', 3, 'q1');
  assert.equal(desktopQuestion(tracker, 'PostToolUse', 4, 'q1')?.state, 'WAITING');
  desktopQuestion(tracker, 'PreToolUse', 5, 'q2');
  assert.equal(desktopQuestion(tracker, 'PostToolUse', 6, 'q2')?.state, 'BUSY');
});

test('duplicate question starts cannot consume another queued notification', () => {
  for (const completedFirst of [false, true]) {
    const tracker = new WorkbuddyTracker();
    desktopQuestion(tracker, 'Notification', 1);
    desktopQuestion(tracker, 'PreToolUse', 2, 'q1');
    if (completedFirst) desktopQuestion(tracker, 'PostToolUse', 3, 'q1');
    desktopQuestion(tracker, 'Notification', 4);
    desktopQuestion(tracker, 'PreToolUse', 5, 'q1');
    assert.equal(desktopQuestion(tracker, 'PostToolUse', 6, 'q1')?.state, 'WAITING');
    desktopQuestion(tracker, 'PreToolUse', 7, 'q2');
    assert.equal(desktopQuestion(tracker, 'PostToolUse', 8, 'q2')?.state, 'BUSY');
  }
});

test('notifications arriving after a question start survive its hook or transcript result', () => {
  for (const viaTranscript of [false, true]) {
    const tracker = new WorkbuddyTracker();
    desktopQuestion(tracker, 'PreToolUse', 1, 'q1');
    const waiting = desktopQuestion(tracker, 'Notification', 2)!;
    if (viaTranscript) {
      assert.equal(tracker.resolveTools(waiting, [{ callId: 'q1', timestamp: 3 }]), null);
    } else {
      assert.equal(desktopQuestion(tracker, 'PostToolUse', 3, 'q1')?.state, 'WAITING');
    }
    desktopQuestion(tracker, 'PreToolUse', 4, 'q2');
    assert.equal(desktopQuestion(tracker, 'PostToolUse', 5, 'q2')?.state, 'BUSY');
  }
});

test('notification handoff preserves unrelated questions and permissions', () => {
  const tracker = new WorkbuddyTracker();
  desktopQuestion(tracker, 'PreToolUse', 1, 'other-question');
  tracker.parse(hook('PermissionRequest', { tool_name: 'Bash', tool_use_id: 'p1' }), 2);
  desktopQuestion(tracker, 'Notification', 3);
  desktopQuestion(tracker, 'PreToolUse', 4, 'q1');
  assert.equal(desktopQuestion(tracker, 'PostToolUse', 5, 'q1')?.state, 'WAITING');
  assert.equal(desktopQuestion(tracker, 'PostToolUse', 6, 'other-question')?.state, 'WAITING');
  assert.equal(tracker.parse(hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'p1' }), 7)?.state, 'BUSY');
});

test('ordinary tools and unidentifiable questions cannot consume anonymous notifications', () => {
  const tracker = new WorkbuddyTracker();
  desktopQuestion(tracker, 'Notification', 1);
  tracker.parse(hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'b1' }), 2);
  assert.equal(tracker.parse(hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'b1' }), 3)?.state, 'WAITING');
  const waiting = desktopQuestion(tracker, 'PreToolUse', 4)!;
  assert.equal(tracker.resolveTools(waiting, [{ callId: 'q1', timestamp: 5 }]), null);
  assert.equal(desktopQuestion(tracker, 'PostToolUse', 6, 'q1')?.state, 'WAITING');
});

test('new turns and reconciliation discard anonymous notification bookkeeping', () => {
  for (const reset of ['UserPromptSubmit', 'FinalStop', 'SessionEnd', 'reconcile']) {
    const tracker = new WorkbuddyTracker();
    desktopQuestion(tracker, 'Notification', 1);
    desktopQuestion(tracker, 'PreToolUse', 2, 'q1');
    const waiting = desktopQuestion(tracker, 'Notification', 3)!;
    if (reset === 'reconcile') tracker.reconcile(waiting, 'IDLE', 4);
    else tracker.parse(hook(reset, { final_stop_reason: 'completed' }), 4);
    desktopQuestion(tracker, 'Notification', 5);
    desktopQuestion(tracker, 'PreToolUse', 6, 'q1');
    assert.equal(desktopQuestion(tracker, 'PostToolUse', 7, 'q1')?.state, 'BUSY', reset);
  }
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { codexWaitingState, hasToolResult } from './verify-waiting.ts';

const since = Date.parse('2026-10-05T10:00:00Z');
const output = (id = 'call_wait', type = 'function_call_output', at = since + 100) => ({
  type: 'response_item', timestamp: new Date(at).toISOString(),
  payload: { type, call_id: id, output: 'answered' },
});
const event = (type: string, at = since + 200) => ({
  type: 'event_msg', timestamp: new Date(at).toISOString(), payload: { type },
});
async function fixture(rows: unknown[], check: (file: string) => Promise<void>) {
  const file = fileURLToPath(new URL(`.waiting-test-${randomUUID()}.jsonl`, import.meta.url));
  await writeFile(file, rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
  try { await check(file); } finally { await unlink(file); }
}

test('Codex exact function result releases WAITING to BUSY', async () => {
  await fixture([output()], async (file) => {
    assert.equal(await hasToolResult(file, 'call_wait'), false);
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('Codex custom tool results use the same call-id matching', async () => {
  await fixture([output('call_wait', 'custom_tool_call_output')], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('Codex calls, other results, reasoning and token updates do not resolve a genuine wait', async () => {
  await fixture([
    output('call_wait', 'function_call'), output('other'), event('token_count'),
    { type: 'response_item', payload: { type: 'reasoning', call_id: 'call_wait' } },
    { type: 'response_item', payload: { type: 'message', content: [output()] } },
  ], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), undefined);
  });
});

for (const type of ['task_complete', 'turn_aborted']) {
  test(`Codex ${type} clears the wait to IDLE without a matching hook id`, async () => {
    await fixture([output(), event(type)], async (file) => {
      assert.equal(await codexWaitingState(file, 'exec-hook-id', since), 'IDLE');
    });
  });
}

test('A new task supersedes an old wait after termination', async () => {
  await fixture([event('task_complete'), event('task_started', since + 300)], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('Older completed turns/results cannot clear the current wait', async () => {
  await fixture([event('task_complete', since - 100), output('call_wait', 'function_call_output', since - 50)], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), undefined);
  });
});

test('Lifecycle payload types inside response items are not terminal evidence', async () => {
  await fixture([{ ...event('task_complete'), type: 'response_item' }], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), undefined);
  });
});

test('Codex safely skips malformed/null/truncated records', async () => {
  await fixture(['broken', null, 7, '{"type":"event_msg",', output(), '{"payload":'], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('A large output beyond the old 64KB limit is parsed', async () => {
  const result = output();
  result.payload.output = 'x'.repeat(100 * 1024);
  await fixture([result], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('Bounded reads skip a cut first line without accepting partial evidence', async () => {
  await fixture(['x'.repeat(2 * 1024 * 1024 + 1), output()], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('Legacy exact call results without timestamps can resolve; undated lifecycle cannot', async () => {
  await fixture([{ type: 'event_msg', payload: { type: 'task_complete' } }], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), undefined);
  });
  await fixture([{ type: 'response_item', payload: output().payload }], async (file) => {
    assert.equal(await codexWaitingState(file, 'call_wait', since), 'BUSY');
  });
});

test('Unreadable files preserve WAITING', async () => {
  const missing = fileURLToPath(new URL(`.missing-${randomUUID()}`, import.meta.url));
  assert.equal(await codexWaitingState(missing, 'call_wait', since), undefined);
  assert.equal(await hasToolResult(missing, 'tool_1'), false);
});

test('Claude results still resolve, including regex metacharacters in ids', async () => {
  const id = 'tool_[a].+?';
  await fixture([{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } }], async (file) => {
    assert.equal(await hasToolResult(file, id), true);
    assert.equal(await hasToolResult(file, 'other'), false);
  });
  await fixture([{ type: 'tool_use', id }], async (file) => {
    assert.equal(await hasToolResult(file, id), false);
  });
});

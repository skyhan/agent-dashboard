import assert from 'node:assert/strict';
import { appendFile, lstat, mkdir, mkdtemp, open, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { collectBackfillEvents, scanBackfill } from './backfill.ts';
import { resolveTitle } from './titles.ts';
import { resolveTokens } from './tokens.ts';
import {
  clearWorkbuddySessionCache,
  readWorkbuddySession,
  scanWorkbuddySessions,
  workbuddyConfigDir,
  workbuddySessionFile,
} from './workbuddy-sessions.ts';

const SID = 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
const OTHER = 'abacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
const NOW = 1_800_000_000_000;
const CWD = '/Users/example/WorkBuddy-project';
const ENV_KEYS = ['HOME', 'WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR', 'PI_CODING_AGENT_DIR'] as const;

async function fixture(t: TestContext) {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const home = await mkdtemp(join(tmpdir(), 'wb-sessions-'));
  const dirs = [home];
  const files = new Set<string>();
  const root = join(home, '.workbuddy');
  process.env.HOME = home;
  process.env.WORKBUDDY_CONFIG_DIR = root;
  process.env.PI_CODING_AGENT_DIR = join(home, '.pi', 'agent');
  delete process.env.CODEBUDDY_CONFIG_DIR;
  clearWorkbuddySessionCache();
  t.after(async () => {
    clearWorkbuddySessionCache();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // 只逐个 unlink 本测试显式创建的文件；保留临时目录，绝不递归删除。
    for (const file of files) {
      try { await unlink(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  });
  async function directory(dir: string): Promise<void> {
    if (dirs.includes(dir)) return;
    await directory(dirname(dir));
    await mkdir(dir);
    dirs.push(dir);
  }
  async function put(file: string, data: string): Promise<string> {
    await directory(dirname(file));
    files.add(file);
    await writeFile(file, data);
    return file;
  }
  const sessionPath = (id = SID, project = 'Users-example-WorkBuddy-project') => join(root, 'projects', project, `${id}.jsonl`);
  return {
    home, root, files, directory, put, sessionPath,
    session: (records: unknown[], id = SID, project?: string) => put(sessionPath(id, project), lines(records)),
  };
}

function lines(records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}
function message(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message', role: 'user', sessionId: SID, cwd: CWD,
    timestamp: NOW - 1_000, status: 'completed', content: 'Synthetic user request', ...extra,
  };
}
function assistant(usage: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return message({ role: 'assistant', message: { usage }, timestamp: NOW - 500, ...extra });
}

test('config precedence: WB > CodeBuddy > temporary HOME, including empty values', async (t) => {
  const f = await fixture(t);
  assert.equal(workbuddyConfigDir(), f.root);
  process.env.WORKBUDDY_CONFIG_DIR = '';
  process.env.CODEBUDDY_CONFIG_DIR = join(f.home, 'legacy');
  assert.equal(workbuddyConfigDir(), join(f.home, 'legacy'));
  process.env.CODEBUDDY_CONFIG_DIR = '';
  assert.equal(workbuddyConfigDir(), join(f.home, '.workbuddy'));
});

test('real message/ai-title shape: latest title, timestamp, total usage without double cache counting', async (t) => {
  const f = await fixture(t);
  const file = await f.session([
    message(),
    { type: 'ai-title', sessionId: SID, aiTitle: 'Old title', timestamp: NOW },
    assistant({ input_tokens: 31682, output_tokens: 415, total_tokens: 32097, cache_read_input_tokens: 7360 }),
    { type: 'ai-title', sessionId: SID, aiTitle: '# Synthetic renamed title\nnot displayed', timestamp: NOW + 100_000 },
    { type: 'ai-title', sessionId: SID, aiTitle: '', timestamp: NOW + 200_000 },
  ]);
  const result = await readWorkbuddySession(file);
  assert.deepEqual(result, {
    sessionId: SID, cwd: CWD, title: 'Synthetic renamed title', tokens: 32097,
    state: 'IDLE', activeAtMs: NOW - 500, terminalAtMs: NOW - 500,
    mtimeMs: (await lstat(file)).mtimeMs, file,
  });
  assert.equal(await resolveTitle('workbuddy', SID, CWD), result.title);
  assert.deepEqual(await resolveTokens('workbuddy', SID, CWD), { used: 32097 });
});

test('fallback title uses only first real user text, skips injected/non-text blocks', async (t) => {
  const f = await fixture(t);
  const file = await f.session([
    message({ content: '<system_reminder>injected</system_reminder>' }),
    message({ content: [{ type: 'image', text: 'Not a title' }, { type: 'text', text: '# First user title\nrest' }] }),
    message({ content: 'Later user title' }),
  ]);
  assert.equal((await readWorkbuddySession(file))?.title, 'First user title');
});

test('latest valid assistant usage wins, input+output fallback ignores caches and malformed numbers', async (t) => {
  const f = await fixture(t);
  const file = await f.session([
    assistant({ total_tokens: 400 }),
    assistant({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 300 }),
    message({ message: { usage: { total_tokens: 9999 } } }),
    assistant({ total_tokens: '9000', input_tokens: -1, output_tokens: 20 }),
    assistant({ total_tokens: 1.5 }),
    assistant({ input_tokens: 20 }),
    assistant({ total_tokens: Number.MAX_VALUE }),
    assistant(null),
  ]);
  assert.equal((await readWorkbuddySession(file))?.tokens, 120);
  await appendFile(file, lines([assistant({ total_tokens: 0, input_tokens: 100, output_tokens: 20 })]));
  assert.equal((await readWorkbuddySession(file))?.tokens, 0);
  assert.deepEqual(await resolveTokens('workbuddy', SID, undefined), { used: 0 });
});

test('tokens skip failed/cancelled/error assistant usage but accept absent status', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message()]);
  for (const status of ['failed', 'cancelled', 'error']) {
    await appendFile(file, lines([assistant({ total_tokens: 99999 }, { status })]));
    assert.equal((await readWorkbuddySession(file))?.tokens, undefined);
  }
  await appendFile(file, lines([assistant({ total_tokens: 32097 })]));
  for (const [index, status] of ['failed', 'cancelled', 'error'].entries()) {
    await appendFile(file, lines([
      assistant({ total_tokens: 99999 }, { status, timestamp: NOW + index }),
      assistant({ input_tokens: 99990, output_tokens: 9 }, { status, timestamp: NOW + index }),
    ]));
    const result = await readWorkbuddySession(file);
    assert.equal(result?.tokens, 32097);
    assert.equal(result?.activeAtMs, NOW + index);
    assert.equal(result?.state, status === 'cancelled' ? 'IDLE' : 'ERROR');
    assert.equal(result?.terminalAtMs, status === 'error' ? undefined : NOW + index);
    assert.deepEqual(await resolveTokens('workbuddy', SID, undefined), { used: 32097 });
  }
  await appendFile(file, lines([
    assistant({ input_tokens: 100, output_tokens: 20 }, { status: undefined, timestamp: NOW + 3 }),
  ]));
  assert.equal((await readWorkbuddySession(file))?.tokens, 120);
  await appendFile(file, lines([assistant({ total_tokens: 0 }, { status: undefined, timestamp: NOW + 4 })]));
  assert.equal((await readWorkbuddySession(file))?.tokens, 0);
});

test('explicit assistant failure is ERROR; newer unknown/completed states are IDLE, never BUSY/WAITING', async (t) => {
  const f = await fixture(t);
  const file = await f.session([assistant({}, { status: 'failed' })]);
  assert.equal((await readWorkbuddySession(file))?.state, 'ERROR');
  for (const [index, status] of ['streaming', 'waiting', 'completed', 'unrecognized'].entries()) {
    await appendFile(file, lines([assistant({}, { status, timestamp: NOW + index })]));
    assert.equal((await readWorkbuddySession(file))?.state, 'IDLE');
  }
});

test('activity uses maximum message/reasoning epoch ms, not title/tool/metadata/mtime', async (t) => {
  const f = await fixture(t);
  const file = await f.session([
    message(),
    { type: 'reasoning', sessionId: SID, timestamp: NOW - 200 },
    assistant({}, { timestamp: NOW - 500, status: 'failed' }),
    { type: 'tool', sessionId: SID, timestamp: NOW + 1 },
    { type: 'metadata', sessionId: SID, timestamp: NOW + 2 },
    { type: 'ai-title', sessionId: SID, aiTitle: 'Title', timestamp: NOW + 3 },
  ]);
  await utimes(file, new Date(NOW + 9999), new Date(NOW + 9999));
  const session = await readWorkbuddySession(file);
  assert.equal(session?.activeAtMs, NOW - 200);
  assert.equal(session?.state, 'IDLE');
  // 终结信号取文件顺序，活动时间仍取最大值；未知 type=tool 不猜测其语义。
  assert.equal(session?.terminalAtMs, NOW - 500);
});

test('terminal timestamp follows last actual record, not maximum timestamp or default IDLE', async (t) => {
  const f = await fixture(t);
  const file = await f.session([assistant({}, { timestamp: NOW - 500 })]);
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, NOW - 500);
  await appendFile(file, lines([message({ timestamp: NOW - 400 })]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, undefined);
  await appendFile(file, lines([assistant({}, { timestamp: NOW - 300, status: 'failed' })]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, NOW - 300);
  await appendFile(file, lines([assistant({}, { timestamp: NOW - 200, status: 'streaming' })]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, undefined);
  await appendFile(file, lines([assistant({}, { timestamp: NOW - 250, status: 'completed' })]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, NOW - 250);
  await appendFile(file, lines([assistant({}, { timestamp: NOW - 100, status: 'cancelled' })]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, NOW - 100);
  await appendFile(file, lines([{ type: 'ai-title', sessionId: SID, timestamp: NOW, aiTitle: 'Renamed' }]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, NOW - 100);
  await appendFile(file, lines([assistant({}, { timestamp: NOW, status: 'error' })]));
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, undefined);
});

test('later user/reasoning/tool records clear terminal even with absent or older timestamps', async (t) => {
  const f = await fixture(t);
  for (const record of [
    message({ timestamp: NOW - 999 }),
    message({ timestamp: undefined }),
    { type: 'reasoning', timestamp: NOW - 999 },
    { type: 'reasoning' },
    { type: 'function_call', name: 'AskUserQuestion', callId: 'ask', status: 'completed', timestamp: NOW },
    { type: 'function_call_result', callId: 'ask', status: 'in_progress', timestamp: NOW },
    { type: 'function_call_result', callId: 'ask', status: 'completed', timestamp: NOW },
    { type: 'function_call_result', callId: 'ask', status: 'incomplete' },
  ]) {
    clearWorkbuddySessionCache();
    const file = await f.session([assistant({}), record]);
    const result = await readWorkbuddySession(file);
    assert.equal(result?.terminalAtMs, undefined);
    assert.notEqual(result?.state, 'WAITING');
    assert.notEqual(result?.state, 'BUSY');
  }
  const file = await f.session([assistant({})]);
  await appendFile(file, '{"type":"message","role":"user"');
  assert.equal((await readWorkbuddySession(file))?.terminalAtMs, undefined);
});

test('confirmed tool results expose only callId/timestamp and include both call types in activity', async (t) => {
  const f = await fixture(t);
  const tool = (extra: Record<string, unknown> = {}) => ({
    type: 'function_call_result', sessionId: SID, callId: 'ask', name: 'AskUserQuestion',
    status: 'completed', timestamp: NOW - 100, output: 'Synthetic output must not be returned', ...extra,
  });
  const file = await f.session([
    message(), assistant({}),
    tool({ type: 'function_call', timestamp: NOW - 400 }),
    tool({ status: 'in_progress', timestamp: NOW - 300 }),
  ]);
  assert.equal((await readWorkbuddySession(file))?.toolResults, undefined);
  assert.equal((await readWorkbuddySession(file))?.activeAtMs, NOW - 300);
  await appendFile(file, lines([
    tool(), tool({ callId: 'cancelled-ask', status: 'incomplete', timestamp: NOW - 50 }),
    tool({ sessionId: OTHER, callId: 'foreign', timestamp: NOW + 1 }),
    tool({ callId: '', timestamp: NOW - 20 }), tool({ callId: 42 }),
    tool({ callId: 'bad-ts', timestamp: 'invalid' }),
    tool({ callId: 'unknown-status', status: 'cancelled' }),
    tool({ type: 'function_call', callId: 'still-pending', timestamp: NOW }),
  ]));
  const result = await readWorkbuddySession(file);
  assert.deepEqual(result?.toolResults, [
    { callId: 'ask', timestamp: NOW - 100 },
    { callId: 'cancelled-ask', timestamp: NOW - 50 },
  ]);
  assert.equal(result?.activeAtMs, NOW);
  assert.equal(result?.terminalAtMs, undefined);
  assert.equal(result?.state, 'IDLE');
  assert.equal(JSON.stringify(result).includes('Synthetic output'), false);
  result!.toolResults![0]!.callId = 'mutated';
  assert.equal((await readWorkbuddySession(file))?.toolResults?.[0]?.callId, 'ask');
});

test('no valid activity means no session: title-only shells, missing timestamp, seconds/string/invalid values', async (t) => {
  const f = await fixture(t);
  const file = f.sessionPath();
  for (const records of [
    [{ type: 'ai-title', sessionId: SID, aiTitle: 'Shell', timestamp: NOW }],
    [message({ timestamp: undefined })], [message({ timestamp: String(NOW) })],
    [message({ timestamp: -1 })], [message({ timestamp: null })],
    [message({ timestamp: 1e30 })], [message({ role: 'system' })],
  ]) {
    clearWorkbuddySessionCache();
    await f.put(file, lines(records));
    assert.equal(await readWorkbuddySession(file), undefined);
  }
  await f.put(file, lines([message({ timestamp: NOW / 1000 })]));
  // 秒值不转换为毫秒，按 epoch ms 解释后自然不在近期窗口内。
  assert.deepEqual(await scanWorkbuddySessions(NOW, 60_000), []);
});

test('mismatched record IDs cannot contaminate identity, cwd, title, tokens or activity', async (t) => {
  const f = await fixture(t);
  const file = await f.session([
    message(),
    message({ sessionId: OTHER, cwd: '/wrong', content: 'Wrong', timestamp: NOW + 1 }),
    assistant({ total_tokens: 123 }, { sessionId: null, timestamp: NOW + 2 }),
    { type: 'ai-title', sessionId: OTHER, aiTitle: 'Wrong title', timestamp: NOW },
  ]);
  const result = await readWorkbuddySession(file);
  assert.equal(result?.sessionId, SID);
  assert.equal(result?.cwd, CWD);
  assert.equal(result?.title, 'Synthetic user request');
  assert.equal(result?.tokens, undefined);
  assert.equal(result?.activeAtMs, NOW - 1000);
  const other = await f.session([message()], OTHER);
  assert.equal(await readWorkbuddySession(other), undefined);
  await appendFile(file, lines([assistant({ total_tokens: 25 }, { sessionId: undefined })]));
  assert.equal((await readWorkbuddySession(file))?.tokens, 25);
});

test('lookup falls back from drifting cwd, does not cache misses, and namespaces cache by config root', async (t) => {
  const f = await fixture(t);
  assert.equal(await workbuddySessionFile(SID, '/missing'), undefined);
  const file = await f.session([message()]);
  assert.equal(await workbuddySessionFile(SID, '/different/cwd'), file);
  process.env.WORKBUDDY_CONFIG_DIR = join(f.home, 'second-root');
  assert.equal(await workbuddySessionFile(SID, CWD), undefined);
  const second = join(workbuddyConfigDir(), 'projects', 'different', `${SID}.jsonl`);
  await f.put(second, lines([message({ content: 'Second configuration' })]));
  assert.equal(await workbuddySessionFile(SID, CWD), second);
  assert.equal((await readWorkbuddySession(second))?.title, 'Second configuration');
  process.env.WORKBUDDY_CONFIG_DIR = f.root;
  assert.equal(await workbuddySessionFile(SID), file);
  await unlink(file);
  assert.equal(await workbuddySessionFile(SID), undefined);
  assert.equal(await readWorkbuddySession(file), undefined);
});

test('only projects/<project>/<UUID>.jsonl: no auth/logs/sessions/skills recursion or symlinks', async (t) => {
  const f = await fixture(t);
  const valid = await f.session([message()]);
  for (const id of ['warmup', 'prewarm-session', 'unknown', '00000000-0000-0000-0000-000000000000', '../escape']) {
    assert.equal(await workbuddySessionFile(id), undefined);
  }
  for (const file of [
    join(f.root, 'sessions', 'project', `${OTHER}.jsonl`),
    join(f.root, 'projects', 'project', 'skills', `${OTHER}.jsonl`),
    join(f.root, 'logs', `${OTHER}.jsonl`), join(f.root, 'auth.json'),
    join(f.root, 'projects', 'project', 'warmup.jsonl'),
  ]) {
    await f.put(file, lines([message({ sessionId: OTHER })]));
    assert.equal(await readWorkbuddySession(file), undefined);
  }
  const link = f.sessionPath(OTHER);
  await symlink(valid, link);
  f.files.add(link);
  assert.equal(await readWorkbuddySession(link), undefined);
  assert.equal(await workbuddySessionFile(OTHER), undefined);
  const linkedDir = join(f.root, 'projects', 'linked-project');
  await symlink(dirname(valid), linkedDir);
  f.files.add(linkedDir);
  assert.equal(await readWorkbuddySession(join(linkedDir, `${SID}.jsonl`)), undefined);
  assert.deepEqual((await scanWorkbuddySessions(NOW, 60_000)).map((s) => s.sessionId), [SID]);
});

test('mtime+size cache invalidation, corrupt lines and incomplete EOF are safe', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message()]);
  await utimes(file, new Date(NOW), new Date(NOW));
  const before = await lstat(file);
  assert.equal((await readWorkbuddySession(file))?.tokens, undefined);
  await appendFile(file, 'null\n[]\ninvalid\n' + lines([assistant({ total_tokens: 42 })]) + '{"type":"message",');
  await utimes(file, before.atime, before.mtime);
  assert.equal((await lstat(file)).mtimeMs, before.mtimeMs);
  assert.equal((await readWorkbuddySession(file))?.tokens, 42);
  await writeFile(file, lines([message({ content: 'Changed user request' })]));
  await utimes(file, new Date(NOW + 100), new Date(NOW + 100));
  assert.equal((await readWorkbuddySession(file))?.title, 'Changed user request');
  const result = await readWorkbuddySession(file);
  result!.title = 'External mutation';
  assert.equal((await readWorkbuddySession(file))?.title, 'Changed user request');
});

test('unchanged stat reuses summary and bounded file cache evicts old entries', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message({ content: 'Cached title' })]);
  await utimes(file, new Date(NOW), new Date(NOW));
  const before = await lstat(file);
  assert.equal((await readWorkbuddySession(file))?.title, 'Cached title');
  await writeFile(file, lines([message({ content: 'Edited title' })]));
  await utimes(file, before.atime, before.mtime);
  assert.equal((await lstat(file)).size, before.size);
  assert.equal((await readWorkbuddySession(file))?.title, 'Cached title');
  for (let i = 0; i < 512; i++) {
    const id = `${i.toString(16).padStart(8, '0')}-1234-4234-8234-123456789abc`;
    const another = await f.session([message({ sessionId: id })], id);
    await readWorkbuddySession(another);
  }
  assert.equal((await readWorkbuddySession(file))?.title, 'Edited title');
});

test('bounded head/tail scanning skips unseen middle and truncated line boundaries in large sparse files', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message()]);
  const handle = await open(file, 'r+');
  const size = 32 * 1024 * 1024;
  const middle = lines([{ type: 'ai-title', sessionId: SID, aiTitle: 'Unseen middle title' }]);
  const end = '\n' + lines([assistant({ total_tokens: 77 }), { type: 'ai-title', sessionId: SID, aiTitle: 'Tail title' }]);
  try {
    await handle.truncate(size);
    await handle.write('\n' + middle, 16 * 1024 * 1024, 'utf8');
    await handle.write(end, size - Buffer.byteLength(end), 'utf8');
  } finally { await handle.close(); }
  const result = await readWorkbuddySession(file);
  assert.equal(result?.title, 'Tail title');
  assert.equal(result?.tokens, 77);
  assert.equal(result?.activeAtMs, NOW - 500);

  // tail 的第一行即使看起来是完整 JSON，只要前一字节不是换行，也必须丢弃。
  const h = await open(file, 'r+');
  const truncated = lines([assistant({ total_tokens: 999 }, { timestamp: NOW + 1 })]);
  try { await h.write(truncated, size - 1024 * 1024, 'utf8'); } finally { await h.close(); }
  clearWorkbuddySessionCache();
  assert.equal((await readWorkbuddySession(file))?.activeAtMs, NOW - 500);
});

test('tool results are tail-bounded and unseen middle cannot preserve a head terminal signal', async (t) => {
  const f = await fixture(t);
  const tool = (callId: string) => ({
    type: 'function_call_result', sessionId: SID, callId, status: 'completed', timestamp: NOW,
  });
  const file = await f.session([message(), tool('head'), assistant({})]);
  const size = 4 * 1024 * 1024;
  const handle = await open(file, 'r+');
  try { await handle.truncate(size); } finally { await handle.close(); }
  let result = await readWorkbuddySession(file);
  assert.equal(result?.terminalAtMs, undefined);
  assert.equal(result?.toolResults, undefined);
  const end = '\n' + lines([tool('tail')]);
  const h = await open(file, 'r+');
  try {
    await h.write('\n' + lines([tool('middle')]), 2 * 1024 * 1024, 'utf8');
    await h.write(end, size - Buffer.byteLength(end), 'utf8');
  } finally { await h.close(); }
  clearWorkbuddySessionCache();
  result = await readWorkbuddySession(file);
  assert.deepEqual(result?.toolResults, [{ callId: 'tail', timestamp: NOW }]);
  assert.equal(result?.terminalAtMs, undefined);
});

test('large file does not mislabel a tail user message as the first user title', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message({ content: '<injected>skip</injected>' })]);
  const h = await open(file, 'r+');
  const end = '\n' + lines([message({ content: 'Not the first user', timestamp: NOW - 100 })]);
  const size = 4 * 1024 * 1024;
  try {
    await h.truncate(size);
    await h.write(end, size - Buffer.byteLength(end), 'utf8');
  } finally { await h.close(); }
  assert.equal((await readWorkbuddySession(file))?.title, undefined);
});

test('backfill uses actual activity/window even if recent file is touched or valid recent data has old mtime', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message({ timestamp: NOW - 60_000 })]);
  await utimes(file, new Date(NOW - 999_999), new Date(NOW - 999_999));
  const stale = await f.session([
    message({ sessionId: OTHER, timestamp: NOW - 60_001 }),
    { type: 'ai-title', sessionId: OTHER, aiTitle: 'Renamed old session', timestamp: NOW },
  ], OTHER);
  await utimes(stale, new Date(NOW), new Date(NOW));
  const sessions = await scanWorkbuddySessions(NOW, 60_000);
  assert.deepEqual(sessions.map((s) => s.sessionId), [SID]);
  assert.equal(sessions[0]?.activeAtMs, NOW - 60_000);
  const backfill = await scanBackfill(NOW, 60_000);
  assert.deepEqual(backfill.map((s) => s.agent), ['workbuddy']);
  const events = await collectBackfillEvents(NOW, 60_000);
  assert.equal(events[0]?.ts, NOW - 60_000);
  assert.equal(events[0]?.rawEvent, 'backfill:IDLE');
  assert.deepEqual(await scanWorkbuddySessions(NOW, -1), []);
  assert.deepEqual(await scanWorkbuddySessions(NaN, 60_000), []);
  assert.deepEqual(await scanWorkbuddySessions(NOW - 60_002, 60_000), []);
});

async function optionalSqlite(t: TestContext) {
  try { return (await import('node:sqlite')).DatabaseSync; } catch {
    t.skip('node:sqlite unavailable on this Node version; JSONL tests still run');
    return undefined;
  }
}

test('optional readonly DB: custom title > title > JSONL; 2s TTL observes rename/deletion without JSONL changes', async (t) => {
  const f = await fixture(t);
  const Ctor = await optionalSqlite(t);
  if (!Ctor) return;
  const file = await f.session([message(), assistant({ total_tokens: 42 })]);
  const dbPath = join(f.root, 'workbuddy.db');
  f.files.add(dbPath);
  const db = new Ctor(dbPath);
  t.after(() => db.close());
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, custom_title TEXT, title TEXT, deleted_at INTEGER, used INTEGER)');
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, NULL, ?)').run(SID, 'Custom title', 'DB title', 999999);
  let clock = NOW;
  t.mock.method(Date, 'now', () => clock);
  const before = await lstat(file);
  assert.equal(await resolveTitle('workbuddy', SID, undefined), 'Custom title');
  assert.deepEqual(await resolveTokens('workbuddy', SID, undefined), { used: 42 });
  db.prepare('UPDATE sessions SET custom_title = ? WHERE id = ?').run('New custom title', SID);
  clock += 1999;
  assert.equal(await resolveTitle('workbuddy', SID, undefined), 'Custom title');
  clock += 1;
  assert.equal(await resolveTitle('workbuddy', SID, undefined), 'New custom title');
  db.exec('UPDATE sessions SET custom_title = NULL');
  clock += 2000;
  assert.equal(await resolveTitle('workbuddy', SID, undefined), 'DB title');
  db.exec('UPDATE sessions SET title = NULL');
  clock += 2000;
  assert.equal(await resolveTitle('workbuddy', SID, undefined), 'Synthetic user request');
  db.exec('UPDATE sessions SET deleted_at = 1');
  clock += 2000;
  assert.equal(await resolveTitle('workbuddy', SID, undefined), undefined);
  assert.equal(await resolveTokens('workbuddy', SID, undefined), undefined);
  assert.deepEqual(await scanWorkbuddySessions(NOW, 60_000), []);
  assert.equal((await lstat(file)).mtimeMs, before.mtimeMs);
  assert.equal((await lstat(file)).size, before.size);
  db.exec('UPDATE sessions SET deleted_at = NULL');
  clock += 2000;
  assert.equal((await readWorkbuddySession(file))?.tokens, 42);
});

test('missing DB/table/optional columns degrade gracefully and never create a DB', async (t) => {
  const f = await fixture(t);
  const file = await f.session([message()]);
  assert.equal((await readWorkbuddySession(file))?.title, 'Synthetic user request');
  const dbPath = join(f.root, 'workbuddy.db');
  await assert.rejects(lstat(dbPath), { code: 'ENOENT' });
  const Ctor = await optionalSqlite(t);
  if (!Ctor) return;
  f.files.add(dbPath);
  const db = new Ctor(dbPath);
  t.after(() => db.close());
  clearWorkbuddySessionCache();
  assert.equal((await readWorkbuddySession(file))?.title, 'Synthetic user request');
  db.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO sessions VALUES (?, ?)').run(SID, 'Compatible schema title');
  clearWorkbuddySessionCache();
  assert.equal((await readWorkbuddySession(file))?.title, 'Compatible schema title');
});

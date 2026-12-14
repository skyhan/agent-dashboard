import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { AgentEvent } from '../../../shared/types.ts';
import type { AgentPluginContext, IngestParser } from './types.ts';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((ok) => server.close(() => ok()));
  return port;
}

interface Session { agent: string; sessionId: string; state: string; title?: string; tokens?: number }

test('WorkBuddy hooks reach center, enrich, recover missed completion, and honor disable', { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agent-dashboard-workbuddy-'));
  const root = join(home, '.workbuddy');
  const dir = join(root, 'projects', 'test-project');
  await mkdir(dir, { recursive: true });
  const sessionId = 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
  const file = join(dir, `${sessionId}.jsonl`);
  const env = { ...process.env };
  const centerPort = await freePort();
  Object.assign(process.env, {
    HOME: home, WORKBUDDY_CONFIG_DIR: root, PI_CODING_AGENT_DIR: join(home, '.pi'),
    PORT: String(centerPort), HOST: '127.0.0.1', AUTH_TOKEN: '', PROBE: '0',
    CONTROL_ENABLED: '0', MDNS_ENABLED: '0',
  });
  let server: { stop(): Promise<void> } | undefined;
  let collector: Awaited<ReturnType<typeof import('../collector.ts').startCollector>> | undefined;
  t.after(async () => {
    try { await collector?.stop(); }
    finally {
      try { await server?.stop(); }
      finally {
        process.env = env;
        await unlink(file).catch(() => {});
      }
    }
  });
  const before = Date.now() - 10_000;
  const rows: Record<string, unknown>[] = [
    { type: 'message', role: 'user', sessionId, cwd: '/test/project', timestamp: before, content: 'Test task' },
    { type: 'message', role: 'assistant', sessionId, cwd: '/test/project', timestamp: before + 1,
      status: 'completed', message: { usage: { input_tokens: 31682, output_tokens: 415, total_tokens: 32097 } } },
    { type: 'ai-title', sessionId, timestamp: before + 2, aiTitle: 'WorkBuddy integration test' },
  ];
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  // Import after HOME is isolated: neither backfill nor the forwarder touches user data.
  const { startLocalServer } = await import('../../../server/src/server.ts');
  const { startCollector } = await import('../collector.ts');
  const { loadConfig } = await import('../config.ts');
  const { store } = await import('../../../server/src/store.ts');
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const staticRoot = fileURLToPath(new URL('../../../server/public', import.meta.url));
  server = await startLocalServer({ staticRoot, log });
  const port = await freePort();
  const cfg = { ...loadConfig(), port, centerUrl: `http://127.0.0.1:${centerPort}`,
    token: '', serial: { enabled: false }, probe: false,
    enabled: { claude: false, codex: false, pi: false, workbuddy: true } };
  collector = await startCollector(cfg, { log });
  assert.ok(collector.getStatus().agents.some((a) => a.label === 'WorkBuddy' && a.present && a.enabled));

  const sessions = async (): Promise<Session[]> => {
    const data = await (await fetch(`${cfg.centerUrl}/api/snapshot`)).json() as { sessions: Session[] };
    return data.sessions;
  };
  const waitFor = async (predicate: (session: Session | undefined) => boolean): Promise<void> => {
    const deadline = Date.now() + 6500;
    while (Date.now() < deadline) {
      if (predicate((await sessions()).find((s) => s.sessionId === sessionId))) return;
      await delay(30);
    }
    assert.fail(`WorkBuddy state did not converge: ${JSON.stringify(await sessions())}`);
  };
  const send = async (hook_event_name: string, fields: Record<string, unknown> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/ingest/workbuddy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hook_event_name, session_id: sessionId, cwd: '/test/project', ...fields }),
    });
    assert.equal(response.status, 202);
  };

  await waitFor((s) => s?.state === 'IDLE' && s.title === 'WorkBuddy integration test' && s.tokens === 32097);
  // Simulate enrichment racing ahead of session recovery after center memory is cleared.
  // A missing-session receipt must not mark the changed tokens as already delivered.
  store.reset();
  rows.push({ ...rows[1]!, timestamp: before + 3,
    message: { usage: { total_tokens: 32100 } } });
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  await delay(2300);
  assert.equal((await sessions()).length, 0);
  await send('SessionStart');
  await waitFor((s) => s?.state === 'IDLE' && s.tokens === 32100);
  await send('UserPromptSubmit');
  await waitFor((s) => s?.state === 'BUSY');
  // Desktop asks through an ID-less notification, then runs Pre/Post after the answer.
  await send('Notification', { notification_type: 'permission_prompt' });
  await waitFor((s) => s?.state === 'WAITING');
  await send('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'desktop-answer' });
  await send('PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'desktop-answer' });
  await waitFor((s) => s?.state === 'BUSY');
  await send('FinalStop', { final_stop_reason: 'completed' });
  await waitFor((s) => s?.state === 'IDLE');
  await send('UserPromptSubmit');
  await send('Notification', { notification_type: 'permission_prompt' });
  await send('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q1' });
  await waitFor((s) => s?.state === 'WAITING');
  // A delayed transcript read must not send a result older than the latest waiting hook.
  const answeredAt = Date.now();
  await delay(1100);
  await send('PostToolUse', { tool_name: 'Bash', tool_use_id: 'parallel-bash' });
  rows.push({ type: 'function_call_result', sessionId, name: 'AskUserQuestion',
    callId: 'q1', status: 'completed', timestamp: answeredAt });
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  await waitFor((s) => s?.state === 'BUSY');
  await send('FinalStop', { final_stop_reason: 'failed' });
  await waitFor((s) => s?.state === 'ERROR');
  await send('UserPromptSubmit');
  await send('FinalStop', { final_stop_reason: 'cancelled' });
  await waitFor((s) => s?.state === 'IDLE');

  // A missed FinalStop is recovered from a newer completed transcript record.
  await send('PermissionRequest', { tool_name: 'Bash' });
  await waitFor((s) => s?.state === 'WAITING');
  rows.push({ ...rows[1]!, timestamp: Date.now(), message: { usage: { total_tokens: 32100 } } });
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  await waitFor((s) => s?.state === 'IDLE');
  await send('SessionEnd');
  await waitFor((s) => s === undefined);

  // Restart backfill restores the completed session and its metadata.
  await collector.stop();
  store.reset();
  collector = await startCollector(cfg, { log });
  await waitFor((s) => s?.state === 'IDLE' && s.tokens === 32100);
  await collector.stop();
  store.reset();
  collector = await startCollector({ ...cfg, enabled: { ...cfg.enabled, workbuddy: false } }, { log });
  await send('UserPromptSubmit');
  assert.equal((await sessions()).some((s) => s.agent === 'workbuddy'), false);
});

test('process evidence is turn-scoped and stale reconciliation cannot discard it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-workbuddy-process-'));
  const priorRoot = process.env.WORKBUDDY_CONFIG_DIR;
  process.env.WORKBUDDY_CONFIG_DIR = root;
  const { WorkBuddyPlugin } = await import('./workbuddy.ts');
  const plugin = new WorkBuddyPlugin();
  t.after(() => {
    plugin.stop();
    if (priorRoot === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
    else process.env.WORKBUDDY_CONFIG_DIR = priorRoot;
  });
  // Drive the timer callback deterministically without probing or killing real workers.
  const internal = plugin as unknown as {
    generation: number;
    seenProcesses: Set<string>;
    liveSessions(): Promise<Set<string> | undefined>;
    reconcile(ctx: AgentPluginContext, generation: number): Promise<void>;
  };
  let parse: IngestParser = () => null;
  const emitted: AgentEvent[] = [];
  const ctx: AgentPluginContext = {
    deviceId: 'test', emit: (event) => { emitted.push(event); },
    registerIngest: (_agent, parser) => { parse = parser; },
    scan: { recentWindowMs: 60_000 },
    log: { warn: () => {}, info: () => {} },
  };
  plugin.start(ctx);
  const sessionId = 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
  const send = (hook_event_name: string, fields: Record<string, unknown> = {}) =>
    parse({ hook_event_name, session_id: sessionId, ...fields });
  const tick = () => internal.reconcile(ctx, internal.generation);
  const present = async () => new Set([sessionId]);
  const absent = async () => new Set<string>();

  for (const terminal of [
    { name: 'FinalStop', reason: 'completed' },
    { name: 'FinalStop', reason: 'failed' },
    { name: 'SessionEnd', reason: undefined },
    { name: 'UserPromptSubmit', reason: undefined },
  ]) {
    send('UserPromptSubmit');
    internal.liveSessions = present;
    await tick();
    assert.equal(internal.seenProcesses.has(sessionId), true);
    send(terminal.name, { final_stop_reason: terminal.reason });
    assert.equal(internal.seenProcesses.has(sessionId), false);
    send('UserPromptSubmit');
    internal.liveSessions = absent;
    await tick();
    assert.equal(emitted.length, 0, 'a new turn cannot inherit the old worker exit');
  }

  internal.liveSessions = present;
  await tick();
  internal.liveSessions = async () => {
    queueMicrotask(() => send('PreToolUse', { tool_name: 'Bash', tool_use_id: 'new-hook' }));
    return new Set();
  };
  await tick();
  assert.equal(emitted.length, 0);
  assert.equal(internal.seenProcesses.has(sessionId), true, 'stale callbacks must preserve exit evidence');
  internal.liveSessions = absent;
  await tick();
  assert.equal(emitted.at(-1)?.state, 'IDLE');
  assert.equal(internal.seenProcesses.has(sessionId), false);

  send('UserPromptSubmit');
  internal.liveSessions = async () => {
    queueMicrotask(() => send('UserPromptSubmit'));
    return new Set([sessionId]);
  };
  await tick();
  assert.equal(internal.seenProcesses.has(sessionId), false, 'old probes cannot repopulate a new turn');
  internal.seenProcesses.add('evicted-session');
  internal.liveSessions = absent;
  await tick();
  assert.equal(internal.seenProcesses.has('evicted-session'), false);
});

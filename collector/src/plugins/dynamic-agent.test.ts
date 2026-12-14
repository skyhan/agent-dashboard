import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { AgentEvent, AgentView, SessionView } from '../../../shared/types.ts';
import type { AgentPlugin } from './types.ts';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test('a running center accepts a newly supplied collector plugin without registry edits or restart', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-dynamic-'));
  const centerPort = await freePort();
  const collectorPort = await freePort();
  const env = {
    HOME: root, WORKBUDDY_CONFIG_DIR: join(root, 'workbuddy'), PI_CODING_AGENT_DIR: join(root, 'pi'),
    PORT: String(centerPort), HOST: '127.0.0.1', AUTH_TOKEN: '', PROBE: '0',
    CONTROL_ENABLED: '0', MDNS_ENABLED: '0',
  };
  const prior = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let center: { stop(): Promise<void> } | undefined;
  let collector: { stop(): Promise<void> } | undefined;
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    try { await collector?.stop(); } finally {
      try { await center?.stop(); } finally {
        for (const [key, value] of prior) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }
  });
  const { startLocalServer } = await import('../../../server/src/server.ts');
  const { startCollector } = await import('../collector.ts');
  const { AGENT_IDS } = await import('../../../shared/types.ts');
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  center = await startLocalServer({ staticRoot: fileURLToPath(new URL('../../../server/public', import.meta.url)), log });
  const centerUrl = `http://127.0.0.1:${centerPort}`;
  const snapshot = async () => (await (await fetch(`${centerUrl}/api/snapshot`)).json()) as {
    agents: AgentView[]; sessions: SessionView[];
  };
  const name = 'plugin-added-after-boot';
  assert.equal((AGENT_IDS as readonly string[]).includes(name), false);
  assert.equal((await snapshot()).agents.some((a) => a.id === name), false);
  const uptime = ((await (await fetch(`${centerUrl}/health`)).json()) as { uptime: number }).uptime;
  const frames: Array<{ agents: AgentView[]; sessions: SessionView[] }> = [];
  const stream = await fetch(`${centerUrl}/stream`, { signal: abort.signal });
  const reading = (async () => {
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data:'));
          if (data) frames.push(JSON.parse(data.slice(5)));
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    } finally { reader.releaseLock(); }
  })();
  const plugin: AgentPlugin = {
    id: name, label: 'Runtime Plugin <safe>', mode: 'push', discover: async () => true,
    start(ctx) {
      ctx.registerIngest(name, (raw) => {
        const value = raw as Partial<AgentEvent>;
        return { agent: name, agentLabel: 'untrusted hook label', sessionId: 'dynamic-session',
          state: value.state === 'WAITING' ? 'WAITING' : 'BUSY', ts: Date.now() };
      });
    },
    stop() {},
  };
  collector = await startCollector({
    centerUrl, token: '', deviceName: 'dynamic-device', port: collectorPort,
    scan: { recentWindowMs: 60000 },
    enabled: { claude: false, codex: false, pi: false, workbuddy: false },
    serial: { enabled: false }, probe: false, probeDir: join(root, 'probe'), firmwareDir: root,
  }, { log, plugins: [plugin] });
  const send = async (state: 'BUSY' | 'WAITING') => {
    const response = await fetch(`http://127.0.0.1:${collectorPort}/ingest/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state }),
    });
    assert.equal(response.status, 202);
  };
  async function waitFor(check: () => Promise<boolean> | boolean): Promise<void> {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) { if (await check()) return; await delay(30); }
    assert.fail('dynamic agent did not reach the running center / SSE');
  }
  await send('BUSY');
  await waitFor(async () => (await snapshot()).sessions.some((s) => s.agent === name));
  assert.equal((await snapshot()).sessions[0]?.label, plugin.label, 'plugin descriptor overrides native hook label');
  await send('WAITING');
  await waitFor(() => frames.some((f) => f.sessions.some((s) => s.agent === name && s.state === 'WAITING')));
  const latest = await snapshot();
  assert.equal(latest.sessions[0]?.device, 'dynamic-device');
  assert.equal(latest.agents.find((a) => a.id === name)?.label, plugin.label);
  assert.ok((((await (await fetch(`${centerUrl}/health`)).json()) as { uptime: number }).uptime) >= uptime);
  assert.equal((AGENT_IDS as readonly string[]).includes(name), false, 'compiled defaults remain unchanged');
  abort.abort();
  await reading;
});

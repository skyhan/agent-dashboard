import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { AgentEvent } from '../../shared/types.ts';
import type { EventReceipt } from '../../shared/event-protocol.ts';
import type { CollectorConfig } from './config.ts';
import type { Forwarder } from './forwarder.ts';

const LEGACY_WARNING = '旧中心不提供接收回执，无法确认事件是否被接受';

function event(index: number, agent = 'claude'): AgentEvent {
  return {
    agent, sessionId: `session-${index}`, state: 'BUSY', ts: 1_700_000_000_000 + index,
    deviceId: 'test-device', title: `private-payload-${index}`, cwd: '/private/project',
    rawEvent: 'test-hook',
  };
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000;
  do {
    if (await check()) return;
    await nextTurn();
  } while (Date.now() < deadline);
  assert.fail('forwarder did not finish within 2s');
}

test('forwarder receipt handling (isolated HOME)', { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agent-dashboard-forwarder-'));
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    // Intentionally retain the temporary directory; never recursively remove it.
  });
  assert.equal(homedir(), home);
  t.diagnostic(`Retained temporary HOME: ${home}`);

  // All project runtime imports happen AFTER HOME isolation: QUEUE_PATH is module-scoped.
  const { createForwarder } = await import('./forwarder.ts');
  const { EVENT_PROTOCOL_VERSION } = await import('../../shared/event-protocol.ts');
  const queueDir = join(home, '.agent-dashboard-collector');
  const queuePath = join(queueDir, 'queue.jsonl');
  await mkdir(queueDir, { recursive: true });

  function receipt(received: number, rejected: EventReceipt['rejected'] = [], applied = received - rejected.length): EventReceipt {
    return {
      protocolVersion: EVENT_PROTOCOL_VERSION, ok: rejected.length === 0,
      received, accepted: received - rejected.length, applied, rejected,
    };
  }
  const json = (raw: unknown, status = 202) => new Response(JSON.stringify(raw), { status });
  const queued = async (): Promise<AgentEvent[]> => {
    try {
      return (await readFile(queuePath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  };
  const seed = (events: AgentEvent[]) => writeFile(queuePath, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

  type Respond = (events: AgentEvent[]) => Response | Promise<Response>;
  async function fixture(sub: TestContext, respond: Respond = (events) => json(receipt(events.length))) {
    // Subtests are awaited serially. Reset only this test HOME's queue, never the real one.
    await writeFile(queuePath, '');
    sub.mock.timers.enable({ apis: ['setTimeout'] });
    const requests: Array<{ url: string; init: RequestInit; events: AgentEvent[] }> = [];
    sub.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      assert.ok(init);
      assert.equal(typeof init.body, 'string');
      const body = JSON.parse(init.body as string) as { events: AgentEvent[] };
      assert.deepEqual(Object.keys(body), ['events']);
      requests.push({ url: String(input), init, events: body.events });
      return respond(body.events);
    });
    const warnings: string[] = [];
    const infos: string[] = [];
    const log = { warn: (message: string) => { warnings.push(message); }, info: (message: string) => { infos.push(message); } };
    const config: CollectorConfig = {
      centerUrl: 'http://center.test/', token: 'test-token', deviceName: 'test-device', port: 8788,
      enabled: { claude: true, codex: true, pi: true, workbuddy: true },
      serial: { enabled: false }, probe: false, probeDir: join(home, 'probe'), firmwareDir: '',
      scan: { recentWindowMs: 60_000 },
    };
    const forwarders: Forwarder[] = [];
    const create = (overrides: Partial<CollectorConfig> = {}) => {
      const forwarder = createForwarder({ ...config, ...overrides }, log);
      forwarders.push(forwarder);
      return forwarder;
    };
    sub.after(() => { for (const forwarder of forwarders) forwarder.stop(); });
    const forwarder = create();
    const send = async (events: AgentEvent[], target = forwarder) => {
      for (const e of events) target.emit(e);
      await target.flush();
    };
    const replayCompletions = () => infos.filter((m) => m.startsWith('回放处理积压事件')).length
      + warnings.filter((m) => m.endsWith('条事件留在队列重试')).length;
    const replay = async (start: () => void = () => forwarder.startReplay()) => {
      const before = replayCompletions();
      start();
      // The completion log follows queue persistence; no real 5-second timer is left running.
      await waitFor(() => replayCompletions() > before);
    };
    return { forwarder, create, requests, warnings, infos, send, replay, config };
  }

  await t.test('v2 success acknowledges accepted events even when applied is zero', async (sub) => {
    const h = await fixture(sub, (events) => json(receipt(events.length, [], 0)));
    const events = [event(0), event(1)];
    await h.send(events);
    assert.deepEqual(await queued(), []);
    assert.equal(h.requests.length, 1);
    const request = h.requests[0]!;
    assert.equal(request.url, 'http://center.test/events');
    assert.equal(request.init.method, 'POST');
    assert.deepEqual(request.init.headers, { 'content-type': 'application/json', authorization: 'Bearer test-token' });
    assert.deepEqual(request.events, events, 'preserve deviceId and the original event payload');
    assert.ok(request.init.signal instanceof AbortSignal);
    assert.deepEqual(h.warnings, []);
    await h.forwarder.flush();
    assert.equal(h.requests.length, 1, 'an empty flush sends nothing');
  });

  await t.test('live terminal evidence is forwarded but offline replay strips completion markers', async (sub) => {
    const h = await fixture(sub);
    const terminal: AgentEvent = { ...event(1), state: 'IDLE', turnEnd: { id: 'turn-1', outcome: 'completed' } };
    await h.send([terminal]);
    assert.deepEqual(h.requests[0]!.events[0]!.turnEnd, terminal.turnEnd);
    await seed([terminal]); await h.replay();
    assert.equal(h.requests[1]!.events[0]!.turnEnd, undefined);
    assert.equal(h.requests[1]!.events[0]!.state, 'IDLE');
    assert.equal(h.requests[1]!.events[0]!.ts, terminal.ts);
  });

  const mixed = [
    { index: 4, reason: 'agent-limit', retryable: true },
    { index: 2, reason: 'invalid-agent', retryable: false },
    { index: 3, reason: 'session-limit', retryable: true },
    { index: 1, reason: 'invalid-agent', retryable: false },
  ] satisfies EventReceipt['rejected'];

  for (const mode of ['online', 'replay'] as const) {
    await t.test(`${mode}: mixed receipt retains only retryable indices in event order`, async (sub) => {
      let calls = 0;
      const h = await fixture(sub, (events) => json(++calls === 1 ? receipt(events.length, mixed) : receipt(events.length)));
      const events = Array.from({ length: 6 }, (_, index) => event(index));
      if (mode === 'online') await h.send(events);
      else {
        await seed([...events].reverse());
        await h.replay();
      }
      assert.deepEqual(h.requests[0]!.events, events, 'replay sorts by timestamp');
      assert.deepEqual(await queued(), [events[3], events[4]]);
      const permanentWarnings = h.warnings.filter((message) => message.includes('永久拒绝'));
      assert.equal(permanentWarnings.length, 1);
      assert.match(permanentWarnings[0]!, /2 条事件.*invalid-agent/);
      assert.ok(h.warnings.every((message) => !message.includes('private-payload') && !message.includes('/private/project') && !message.includes('session-1')));
      assert.ok(!h.warnings.includes(LEGACY_WARNING));
      await h.replay(mode === 'online' ? undefined : () => sub.mock.timers.tick(5_000));
      assert.deepEqual(h.requests[1]!.events, [events[3], events[4]], 'accepted/permanent events are never resent');
      assert.deepEqual(await queued(), []);
      assert.equal(h.requests.length, 2);
    });

    await t.test(`${mode}: permanently rejected batch is discarded with a reason/count warning`, async (sub) => {
      const h = await fixture(sub, (events) => json(receipt(events.length,
        events.map((_, index) => ({ index, reason: 'invalid-event', retryable: false })))));
      const events = [event(0), event(1)];
      if (mode === 'online') await h.send(events);
      else { await seed(events); await h.replay(); }
      assert.deepEqual(await queued(), []);
      assert.equal(h.warnings.length, 1);
      assert.match(h.warnings[0]!, /2 条事件.*invalid-event/);
      assert.ok(!h.warnings[0]!.includes('private-payload'));
    });
  }

  const invalidResponses: Array<[string, () => Response | Promise<Response>]> = [
    ['network failure', () => { throw new TypeError('fetch failed'); }],
    ['response body failure', async () => {
      const response = json(receipt(2));
      await response.text(); // A consumed body makes the subsequent json() reject.
      return response;
    }],
    ['HTTP 503 despite a valid receipt', () => json(receipt(2), 503)],
    ['empty HTTP 202', () => new Response(null, { status: 202 })],
    ['malformed JSON', () => new Response('{', { status: 202 })],
    ['missing fields', () => json({})],
    ['null', () => json(null)],
    ['array', () => json([])],
    ['boolean', () => json(true)],
    ['legacy ok false', () => json({ ok: false })],
    ['legacy ok string', () => json({ ok: 'true' })],
    ['unknown protocol with ok true', () => json({ ...receipt(2), protocolVersion: 3 })],
    ['null protocol with ok true', () => json({ ok: true, protocolVersion: null })],
    ['incomplete v2 with ok true', () => json({ protocolVersion: 2, ok: true })],
    ['received mismatch', () => json(receipt(1))],
    ['negative accepted', () => json({ ...receipt(2), accepted: -1 })],
    ['fractional accepted', () => json({ ...receipt(2), accepted: 1.5 })],
    ['applied exceeds accepted', () => json({ ...receipt(2), applied: 3 })],
    ['negative applied', () => json({ ...receipt(2), applied: -1 })],
    ['rejected count mismatch', () => json({ ...receipt(2), accepted: 1 })],
    ['duplicate indices', () => json(receipt(2, [
      { index: 0, reason: 'invalid-event', retryable: false },
      { index: 0, reason: 'session-limit', retryable: true },
    ]))],
    ['out-of-range index', () => json(receipt(2, [{ index: 2, reason: 'session-limit', retryable: true }]))],
    ['negative index', () => json(receipt(2, [{ index: -1, reason: 'invalid-agent', retryable: false }]))],
    ['non-boolean retryable', () => json({ ...receipt(2), ok: false, accepted: 1, applied: 1,
      rejected: [{ index: 0, reason: 'session-limit', retryable: 'true' }] })],
    ['non-string reason', () => json({ ...receipt(2), ok: false, accepted: 1, applied: 1,
      rejected: [{ index: 0, reason: null, retryable: false }] })],
    ['ok inconsistent with rejections', () => json({ ...receipt(2, [{ index: 0, reason: 'invalid-agent', retryable: false }]), ok: true })],
  ];
  for (const mode of ['online', 'replay'] as const) {
    for (const [name, respond] of invalidResponses) {
      await t.test(`${mode}: ${name} retries the entire batch`, async (sub) => {
        const h = await fixture(sub, respond);
        const events = [event(0), event(1)];
        if (mode === 'online') await h.send(events);
        else { await seed(events); await h.replay(); }
        assert.equal(h.requests.length, 1);
        assert.deepEqual(await queued(), events);
        assert.ok(!h.warnings.includes(LEGACY_WARNING), 'invalid receipts must not downgrade to legacy success');
        assert.ok(h.warnings.every((message) => !message.includes('永久拒绝')));
      });
    }
  }

  await t.test('legacy success warns once per forwarder, shared across online and replay', async (sub) => {
    const h = await fixture(sub, () => json({ ok: true }));
    await h.send([event(0)]);
    await h.send([event(1)]);
    await seed([event(2)]);
    await h.replay();
    assert.deepEqual(await queued(), []);
    assert.deepEqual(h.warnings, [LEGACY_WARNING]);
    const second = h.create();
    await h.send([event(3)], second);
    await h.send([event(4)], second);
    assert.deepEqual(await queued(), []);
    assert.deepEqual(h.warnings, [LEGACY_WARNING, LEGACY_WARNING]);
    assert.equal(h.requests.length, 5);
  });

  await t.test('legacy replay emits the warning even without an earlier online send', async (sub) => {
    const h = await fixture(sub, () => json({ ok: true }));
    await seed([event(0)]);
    await h.replay();
    await h.send([event(1)]);
    assert.deepEqual(await queued(), []);
    assert.deepEqual(h.warnings, [LEGACY_WARNING]);
  });

  for (const mode of ['online', 'replay'] as const) {
    await t.test(`${mode}: large queues use bounded requests and batch-local receipt indices`, async (sub) => {
      let calls = 0;
      const h = await fixture(sub, (events) => json(receipt(events.length, ++calls <= 3 ? [
        { index: 0, reason: 'invalid-event', retryable: false },
        { index: events.length - 1, reason: 'session-limit', retryable: true },
      ] : [])));
      const events = Array.from({ length: 600 }, (_, index) => event(index));
      if (mode === 'online') await h.send(events);
      else { await seed([...events].reverse()); await h.replay(); }
      assert.deepEqual(h.requests.map((request) => request.events.length), [256, 256, 88]);
      assert.deepEqual(h.requests.flatMap((request) => request.events), events);
      const retry = [events[255], events[511], events[599]];
      assert.deepEqual(await queued(), retry);
      await h.replay(mode === 'online' ? undefined : () => sub.mock.timers.tick(5_000));
      assert.deepEqual(h.requests[3]!.events, retry);
      assert.deepEqual(await queued(), []);
    });
  }

  await t.test('normal online emit uses the 100ms batching window and writes accepted probes', async (sub) => {
    const h = await fixture(sub);
    const probeDir = join(home, 'online-probe');
    const forwarder = h.create({ probe: true, probeDir, token: '' });
    const events = [event(0, 'custom-agent_2'), event(1, 'custom-agent_2')];
    for (const e of events) assert.equal(forwarder.emit(e), undefined);
    assert.equal(h.requests.length, 0, 'emit is non-blocking and initially buffered');
    sub.mock.timers.tick(99);
    assert.equal(h.requests.length, 0);
    sub.mock.timers.tick(1);
    const file = join(probeDir, 'custom-agent_2-forwarded.jsonl');
    await waitFor(async () => {
      try { return (await readFile(file, 'utf8')).trim().split('\n').length === 2; }
      catch { return false; }
    });
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0]!.events, events);
    assert.deepEqual(h.requests[0]!.init.headers, { 'content-type': 'application/json' });
    const probes = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).event as AgentEvent);
    assert.deepEqual(probes.sort((a, b) => a.ts - b.ts), events);
    assert.deepEqual(await queued(), []);
    assert.deepEqual(h.warnings, []);
  });

  await t.test('probe filenames reject unsafe agent IDs even for legacy acknowledgements', async (sub) => {
    const h = await fixture(sub, () => json({ ok: true }));
    const probeDir = join(home, 'safe-probe');
    const forwarder = h.create({ probe: true, probeDir });
    const unsafe = ['../escaped', 'bad/name', 'bad\\name', 'bad\nname', 'constructor', 'prototype', 'Uppercase', '', 'a'.repeat(49)];
    const safe = event(99, 'safe-plugin_1');
    await h.send([...unsafe.map((agent, index) => event(index, agent)), safe], forwarder);
    const file = join(probeDir, 'safe-plugin_1-forwarded.jsonl');
    await waitFor(async () => {
      try { return (await readFile(file, 'utf8')).endsWith('\n'); }
      catch { return false; }
    });
    // Drain async probe writes without starting real timers.
    for (let i = 0; i < 20; i++) await nextTurn();
    assert.deepEqual(await readdir(probeDir), ['safe-plugin_1-forwarded.jsonl']);
    await assert.rejects(readFile(join(home, 'escaped-forwarded.jsonl')), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse((await readFile(file, 'utf8')).trim()).event, safe);
    assert.deepEqual(await queued(), []);
    assert.deepEqual(h.warnings, [LEGACY_WARNING]);
  });

  await t.test('v2 rejected events do not produce forwarded probes', async (sub) => {
    const h = await fixture(sub, (events) => json(receipt(events.length, [
      { index: 0, reason: 'invalid-event', retryable: false },
      { index: 1, reason: 'session-limit', retryable: true },
    ])));
    const probeDir = join(home, 'mixed-probe');
    const forwarder = h.create({ probe: true, probeDir });
    const events = [event(0, 'permanent'), event(1, 'retryable'), event(2, 'accepted')];
    await h.send(events, forwarder);
    await waitFor(async () => {
      try { return (await readFile(join(probeDir, 'accepted-forwarded.jsonl'), 'utf8')).endsWith('\n'); }
      catch { return false; }
    });
    for (let i = 0; i < 20; i++) await nextTurn();
    assert.deepEqual(await readdir(probeDir), ['accepted-forwarded.jsonl']);
    assert.deepEqual(await queued(), [events[1]]);
  });
});

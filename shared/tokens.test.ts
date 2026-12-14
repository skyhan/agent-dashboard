import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearTokenCache, fmtTokens, resolveTokens } from './tokens.ts';

const WORKSPACE = fileURLToPath(new URL('../', import.meta.url));
const SID = 'eeacc02b-05a4-403e-b3dc-6d0e1a4a05b2';
const NOW = 1_800_000_000_000;
const MAX = 272_000;
const TTL = 2_000;
const ENV_KEYS = ['HOME', 'USERPROFILE', 'CODEX_HOME'] as const;
const INFINITY = '__test_infinity__';

function line(record: unknown): string {
  // JSON.stringify(Infinity) becomes null; parse a valid JSON number that overflows instead.
  return JSON.stringify(record).replaceAll(`"${INFINITY}"`, '1e400');
}

function lines(records: unknown[]): string {
  return records.map(line).join('\n') + '\n';
}

function info(used: unknown, cumulative = 3_119_000): Record<string, unknown> {
  return {
    last_token_usage: { total_tokens: used },
    total_token_usage: { total_tokens: cumulative },
    model_context_window: MAX,
  };
}

function tokenCount(value: unknown): Record<string, unknown> {
  return { type: 'event_msg', payload: { type: 'token_count', info: value } };
}

async function fixture(t: TestContext) {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const home = await mkdtemp(join(WORKSPACE, '.tokens-test-'));
  const file = join(home, '.codex', 'sessions', '2027', '01', '15',
    `rollout-2027-01-15T00-00-00-${SID}.jsonl`);
  let created = false;
  let mtime = NOW;

  t.after(async () => {
    clearTokenCache();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Delete only this test's file; leave empty directories rather than deleting recursively.
    if (created) await unlink(file);
  });

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = join(home, '.codex');
  clearTokenCache();
  await mkdir(dirname(file), { recursive: true });

  async function touch(): Promise<void> {
    mtime += 10_000;
    await utimes(file, new Date(mtime), new Date(mtime));
  }

  async function putRaw(data: string): Promise<void> {
    await writeFile(file, data, 'utf8');
    created = true;
    await touch();
  }

  return {
    putRaw,
    put: (records: unknown[]) => putRaw(lines(records)),
    append: async (records: unknown[]): Promise<void> => {
      await appendFile(file, lines(records), 'utf8');
      created = true;
      await touch();
    },
    read: (now = NOW) => resolveTokens('codex', SID, undefined, now),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function assertIgnored(f: Fixture, records: string[]): Promise<void> {
  for (const record of records) {
    await f.putRaw(record + '\n');
    clearTokenCache();
    assert.equal(await f.read(), undefined, `must ignore: ${record}`);

    await f.putRaw(lines([tokenCount(info(321))]) + record + '\n');
    clearTokenCache();
    assert.deepEqual(await f.read(), { used: 321, max: MAX },
      `must preserve last valid usage after: ${record}`);
  }
}

// HOME and the module cache are process-wide, so run subtests sequentially.
test('Codex context tokens through public resolveTokens', { concurrency: false }, async (t) => {
  await t.test('cumulative growth cannot prevent last usage decreasing after compaction', async (t) => {
    const f = await fixture(t);
    await f.put([tokenCount(info(210_000, 3_119_000)), tokenCount(info(64_000, 6_438_000))]);
    assert.deepEqual(await f.read(), { used: 64_000, max: MAX });
    assert.equal(fmtTokens((await f.read())!.used), '64k');
  });

  await t.test('zero last usage replaces an earlier positive value', async (t) => {
    const f = await fixture(t);
    await f.put([tokenCount(info(210_000)), tokenCount(info(0, 6_438_000))]);
    assert.deepEqual(await f.read(), { used: 0, max: MAX });
    assert.equal(fmtTokens((await f.read())!.used), '0k');
  });

  await t.test('missing last total never falls back to cumulative or component sums', async (t) => {
    const f = await fixture(t);
    const cumulativeOnly = {
      total_token_usage: { input_tokens: 6_000_000, output_tokens: 438_000, total_tokens: 6_438_000 },
      model_context_window: MAX,
    };
    await assertIgnored(f, [
      line(tokenCount(cumulativeOnly)),
      line(tokenCount({ ...cumulativeOnly, last_token_usage: null })),
      line(tokenCount({ ...cumulativeOnly, last_token_usage: {} })),
      line(tokenCount({ ...cumulativeOnly, last_token_usage: { input_tokens: 100, output_tokens: 20 } })),
    ]);
  });

  await t.test('null info, damaged JSON and partial EOF retain the last valid record', async (t) => {
    const f = await fixture(t);
    const partial = '{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":';
    await assertIgnored(f, [
      line(tokenCount(null)), line(tokenCount(undefined)), line(tokenCount({})),
      'null', '[]', 'invalid last_token_usage JSON', partial,
    ]);
    await f.putRaw(lines([tokenCount(info(123))]) + partial);
    clearTokenCache();
    assert.deepEqual(await f.read(), { used: 123, max: MAX });
  });

  await t.test('only event_msg/token_count is accepted', async (t) => {
    const f = await fixture(t);
    const payload = { type: 'token_count', info: info(999_999) };
    await assertIgnored(f, [
      line({ type: 'response_item', payload }), line({ type: 'session_meta', payload }), line({ payload }),
      line({ type: 'event_msg', payload: { type: 'other', info: info(999_999) } }),
      line({ type: 'event_msg', payload: { info: info(999_999) } }),
      line({ type: 'event_msg', payload: null, last_token_usage: { total_tokens: 999_999 } }),
      line({ type: 'event_msg', payload: { type: 'token_count' }, info: info(999_999) }),
    ]);
  });

  await t.test('used must be finite and nonnegative; invalid values do not overwrite', async (t) => {
    const f = await fixture(t);
    await assertIgnored(f, [undefined, null, '', '42', true, {}, [], -1, INFINITY]
      .map((used) => line(tokenCount(info(used)))));
  });

  await t.test('invalid or absent max is omitted without discarding valid used', async (t) => {
    const f = await fixture(t);
    for (const max of [undefined, null, 0, -1, '272000', true, {}, [], INFINITY]) {
      await f.put([tokenCount(info(100)), tokenCount({ ...info(64), model_context_window: max })]);
      clearTokenCache();
      assert.deepEqual(await f.read(), { used: 64 }, `invalid max must be omitted: ${String(max)}`);
    }
  });

  await t.test('cached input and reasoning are not added again to last total', async (t) => {
    const f = await fixture(t);
    await f.put([tokenCount({
      ...info(120),
      last_token_usage: {
        input_tokens: 100, cached_input_tokens: 80, output_tokens: 20,
        reasoning_output_tokens: 15, total_tokens: 120,
      },
    })]);
    assert.deepEqual(await f.read(), { used: 120, max: MAX });
  });

  await t.test('TTL caches snapshots, then observes appended lower usage and file updates', async (t) => {
    const f = await fixture(t);
    await f.put([tokenCount(info(210_000, 3_119_000))]);
    assert.deepEqual(await f.read(NOW), { used: 210_000, max: MAX });
    await f.append([tokenCount(info(64_000, 6_438_000))]);
    assert.deepEqual(await f.read(NOW + TTL - 1), { used: 210_000, max: MAX });
    assert.deepEqual(await f.read(NOW + TTL), { used: 64_000, max: MAX });
    assert.deepEqual(await f.read(NOW + TTL * 2), { used: 64_000, max: MAX });
    await f.append([tokenCount(info(32_000, 7_000_000))]);
    assert.deepEqual(await f.read(NOW + TTL * 3 - 1), { used: 64_000, max: MAX });
    assert.deepEqual(await f.read(NOW + TTL * 3), { used: 32_000, max: MAX });
    await f.append([tokenCount(null), tokenCount({ total_token_usage: { total_tokens: 8_000_000 } })]);
    assert.deepEqual(await f.read(NOW + TTL * 4), { used: 32_000, max: MAX });
  });

  await t.test('clearTokenCache forces a fresh read even before TTL expires', async (t) => {
    const f = await fixture(t);
    await f.put([tokenCount(info(100))]);
    assert.deepEqual(await f.read(NOW), { used: 100, max: MAX });
    await f.append([tokenCount(info(40))]);
    assert.deepEqual(await f.read(NOW), { used: 100, max: MAX });
    clearTokenCache();
    assert.deepEqual(await f.read(NOW), { used: 40, max: MAX });
  });
});

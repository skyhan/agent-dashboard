import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises, { appendFile, mkdir, mkdtemp, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeSlug, clearTitleCache, codexTitle, codexTitleIndex, resolveTitle } from './titles.ts';

const WORKSPACE = fileURLToPath(new URL('../', import.meta.url));
const SID = '12345678-1234-4234-8234-123456789abc';
const OTHER = '87654321-4321-4321-8321-cba987654321';
const NOW = 1_800_000_000_000;
const TTL = 2_000;
const ENV_KEYS = ['HOME', 'USERPROFILE', 'CODEX_HOME'] as const;

function lines(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function named(title: unknown, id = SID) {
  return { id, thread_name: title, updated_at: '2027-01-15T00:00:00Z' };
}

function user(content: unknown) {
  return { type: 'response_item', payload: { type: 'message', role: 'user', content } };
}

async function fixture(t: TestContext) {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const home = await mkdtemp(join(WORKSPACE, '.titles-test-'));
  const root = join(home, '.codex');
  const index = join(root, 'session_index.jsonl');
  const rollout = join(root, 'sessions', '2027', '01', '15', `rollout-2027-01-15T00-00-00-${SID}.jsonl`);
  const files = new Set<string>();
  const dirs = new Set<string>();
  let now = NOW;
  let mtime = NOW;

  t.after(async () => {
    clearTitleCache();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Remove only files created by this fixture; leave empty directories for manual cleanup.
    for (const file of files) {
      try { await unlink(file); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CODEX_HOME;
  clearTitleCache();
  t.mock.method(Date, 'now', () => now);

  async function ensureDir(dir: string): Promise<void> {
    if (dir === home || dirs.has(dir)) return;
    assert.ok(dir.startsWith(home + sep));
    await ensureDir(dirname(dir));
    await mkdir(dir);
    dirs.add(dir);
  }

  async function put(file: string, data: string, append = false): Promise<void> {
    await ensureDir(dirname(file));
    files.add(file);
    if (append) await appendFile(file, data, 'utf8');
    else await writeFile(file, data, 'utf8');
    mtime += 10_000;
    await utimes(file, new Date(mtime), new Date(mtime));
  }

  return {
    home, root, index, rollout, put,
    indexRows: (records: unknown[], append = false) => put(index, lines(records), append),
    rolloutRows: (records: unknown[]) => put(rollout, lines(records)),
    advance: (ms = TTL) => { now += ms; },
    read: (id = SID) => resolveTitle('codex', id, undefined),
  };
}

// HOME, builtin mocks and caches are process-wide; subtests intentionally run sequentially.
test('Codex titles through public resolveTitle', { concurrency: false }, async (t) => {
  await t.test('latest index name wins over the raw prompt and is cleaned', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Synthetic original prompt')]);
    await f.indexRows([named('Old name'), named('Other session name', OTHER), named('\n# Renamed title\nMore text')]);
    assert.equal(await f.read(), 'Renamed title');
    assert.equal(await f.read(OTHER), 'Other session name');
    assert.equal(await codexTitle(SID), 'Renamed title');
  });

  await t.test('index-only sessions need no rollout or database', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('Index-only name')]);
    assert.equal(await f.read(), 'Index-only name');
  });

  await t.test('exported index helper shares snapshots and accepts an explicit config root', async (t) => {
    const f = await fixture(t);
    assert.equal((await codexTitleIndex()).size, 0);
    await f.indexRows([named('Default indexed name')]);
    const alternate = join(f.home, 'alternate-index');
    await f.put(join(alternate, 'session_index.jsonl'), lines([named('Explicit root name')]));
    assert.equal((await codexTitleIndex(alternate)).get(SID), 'Explicit root name');
    f.advance();
    const snapshot = await codexTitleIndex();
    assert.equal(snapshot.get(SID), 'Default indexed name');
    assert.strictEqual(await codexTitleIndex(f.root), snapshot);
    await f.indexRows([named('Updated indexed name')]);
    f.advance();
    assert.equal(await f.read(), 'Updated indexed name');
    assert.equal((await codexTitleIndex()).get(SID), 'Updated indexed name');
    assert.equal(snapshot.get(SID), 'Default indexed name');
  });

  await t.test('rename refreshes at TTL while rollout remains completely unchanged', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Original fallback')]);
    await f.indexRows([named('First name')]);
    const before = await stat(f.rollout);
    assert.equal(await f.read(), 'First name');
    await f.indexRows([named('Renamed without activity')], true);
    f.advance(TTL - 1);
    assert.equal(await f.read(), 'First name');
    f.advance(1);
    assert.equal(await f.read(), 'Renamed without activity');
    assert.equal((await stat(f.rollout)).mtimeMs, before.mtimeMs);
    assert.equal((await stat(f.rollout)).size, before.size);
  });

  await t.test('an index created after a cached fallback is discovered at TTL', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Prompt fallback')]);
    assert.equal(await f.read(), 'Prompt fallback');
    await f.indexRows([named('Real name')]);
    f.advance();
    assert.equal(await f.read(), 'Real name');
  });

  await t.test('new index entries are discovered after a cached total miss', async (t) => {
    const f = await fixture(t);
    assert.equal(await f.read(), undefined);
    await f.indexRows([named('Late metadata')]);
    f.advance();
    assert.equal(await f.read(), 'Late metadata');
  });

  await t.test('bad rows, invalid names and partial EOF preserve the last valid name', async (t) => {
    const f = await fixture(t);
    const partial = '{"id":"' + SID + '","thread_name":"New';
    await f.put(f.index, lines([
      named('Good name'), null, [], 42, { id: null, thread_name: 'Wrong ID' },
      { id: SID, title: 'Wrong field' }, ...[null, 42, true, [], {}, ' ', '\n```\n'].map((v) => named(v)),
    ]) + 'bad JSON\n' + partial);
    assert.equal(await f.read(), 'Good name');
    await f.put(f.index, ' complete name","updated_at":"2027-01-15T00:00:01Z"}\n', true);
    f.advance();
    assert.equal(await f.read(), 'New complete name');
  });

  await t.test('complete final record without newline and long names are supported', async (t) => {
    const f = await fixture(t);
    await f.put(f.index, JSON.stringify(named('a'.repeat(120))));
    assert.equal(await f.read(), 'a'.repeat(80));
  });

  await t.test('index deletion clears old metadata and recreation is discovered', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Fallback after deletion')]);
    await f.indexRows([named('Will disappear')]);
    assert.equal(await f.read(), 'Will disappear');
    await unlink(f.index);
    f.advance();
    assert.equal(await f.read(), 'Fallback after deletion');
    await f.indexRows([named('Recreated index')]);
    f.advance();
    assert.equal(await f.read(), 'Recreated index');
  });

  await t.test('truncation and replacement remove stale per-session names', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Truncation fallback')]);
    await f.indexRows([named('Old name'), named('Other name', OTHER)]);
    assert.equal(await f.read(), 'Old name');
    await f.indexRows([named('Only other remains', OTHER)]);
    f.advance();
    assert.equal(await f.read(), 'Truncation fallback');
    assert.equal(await f.read(OTHER), 'Only other remains');
    await f.put(f.index, '');
    f.advance();
    assert.equal(await f.read(OTHER), undefined);
    const replacement = join(f.root, 'replacement.jsonl');
    await f.put(replacement, lines([named('After replacement')]));
    await rename(replacement, f.index);
    f.advance();
    assert.equal(await f.read(), 'After replacement');
  });

  await t.test('same-size rewrite with preserved mtime cannot freeze the index', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('Before')]);
    assert.equal(await f.read(), 'Before');
    const before = await stat(f.index);
    await f.indexRows([named('After!')]);
    await utimes(f.index, before.atime, before.mtime);
    assert.equal((await stat(f.index)).size, before.size);
    assert.equal((await stat(f.index)).mtimeMs, before.mtimeMs);
    f.advance();
    assert.equal(await f.read(), 'After!');
  });

  await t.test('invalid index falls back, skips injected rollout text and accepts text blocks', async (t) => {
    const f = await fixture(t);
    await f.put(f.index, 'null\n{broken');
    await f.put(f.rollout, lines([
      null, user('# AGENTS.md instructions\nSynthetic instruction'),
      user('<environment_context>synthetic</environment_context>'),
      { type: 'response_item', payload: { role: 'assistant', content: 'Not a user title' } },
      user([{ type: 'input_text', text: '<system_reminder>synthetic</system_reminder>' },
        { type: 'input_text', text: 'Real fallback\nMore synthetic text' }]),
    ]));
    assert.equal(await f.read(), 'Real fallback');
  });

  await t.test('rollout misses, truncation, deletion and relocation are not cached forever', async (t) => {
    const f = await fixture(t);
    assert.equal(await f.read(), undefined);
    await f.rolloutRows([user('First fallback')]);
    f.advance();
    assert.equal(await f.read(), 'First fallback');
    await f.put(f.rollout, '');
    f.advance();
    assert.equal(await f.read(), undefined);
    await f.rolloutRows([user('After truncation')]);
    f.advance();
    assert.equal(await f.read(), 'After truncation');
    await unlink(f.rollout);
    f.advance();
    assert.equal(await f.read(), undefined);
    const moved = join(f.root, 'sessions', '2027', '01', '16', `rollout-2027-01-16T00-00-00-${SID}.jsonl`);
    await f.put(moved, lines([user('Relocated fallback')]));
    f.advance();
    assert.equal(await f.read(), 'Relocated fallback');
  });

  await t.test('rollout lookup ignores incidental files and matches the full session ID', async (t) => {
    const f = await fixture(t);
    await f.put(join(f.root, 'sessions', 'z-unrelated-file'), 'synthetic');
    await f.rolloutRows([user('Correct session')]);
    assert.equal(await f.read(), 'Correct session');
    assert.equal(await f.read(SID.slice(1)), undefined);
  });

  await t.test('CODEX_HOME isolates both index and rollout caches without clearing', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Default root fallback')]);
    assert.equal(await f.read(), 'Default root fallback');
    const alternate = join(f.home, 'custom-codex');
    const alternateRollout = join(alternate, 'sessions', '2027', '01', '15', `rollout-test-${SID}.jsonl`);
    await f.put(alternateRollout, lines([user('Custom root fallback')]));
    process.env.CODEX_HOME = alternate;
    assert.equal(await f.read(), 'Custom root fallback');
    await f.put(join(alternate, 'session_index.jsonl'), lines([named('Custom indexed name')]));
    f.advance();
    assert.equal(await f.read(), 'Custom indexed name');
    delete process.env.CODEX_HOME;
    assert.equal(await f.read(), 'Default root fallback');
  });

  await t.test('clearTitleCache forces fresh index and fallback reads before TTL', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('Cached name')]);
    assert.equal(await f.read(), 'Cached name');
    await f.indexRows([named('Fresh name')]);
    clearTitleCache();
    assert.equal(await f.read(), 'Fresh name');
    await unlink(f.index);
    await f.rolloutRows([user('First fallback')]);
    clearTitleCache();
    assert.equal(await f.read(), 'First fallback');
    await f.rolloutRows([user('Fresh fallback')]);
    clearTitleCache();
    assert.equal(await f.read(), 'Fresh fallback');
  });

  await t.test('a backward clock does not leave names stuck in a future TTL', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('Before clock adjustment')]);
    assert.equal(await f.read(), 'Before clock adjustment');
    await f.indexRows([named('After clock adjustment')]);
    f.advance(-1);
    assert.equal(await f.read(), 'After clock adjustment');
  });

  await t.test('read failures discard stale names and retry even when file metadata is unchanged', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('Cached indexed name')]);
    await f.rolloutRows([user('Readable fallback')]);
    assert.equal(await f.read(), 'Cached indexed name');
    await f.indexRows([named('New indexed name')]);
    const original = fs.createReadStream;
    let failIndex = true;
    let failRollout = false;
    const mocked = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof original>) => {
      if ((failIndex && args[0] === f.index) || (failRollout && args[0] === f.rollout)) {
        throw new Error('Synthetic read failure');
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
    f.advance();
    assert.equal(await f.read(), 'Readable fallback');
    failIndex = false;
    f.advance();
    assert.equal(await f.read(), 'New indexed name');
    await unlink(f.index);
    clearTitleCache();
    failRollout = true;
    assert.equal(await f.read(), undefined);
    failRollout = false;
    f.advance();
    assert.equal(await f.read(), 'Readable fallback');
  });

  await t.test('updates made while streaming are noticed at the next TTL', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('First streamed name')]);
    const addition = lines([named('Appended during read')]);
    const original = fs.createReadStream;
    let changed = false;
    const mocked = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof original>) => {
      if (args[0] === f.index && !changed) {
        changed = true;
        fs.appendFileSync(f.index, addition);
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
    // The current read stays inside its stat-time byte range.
    assert.equal(await f.read(), 'First streamed name');
    f.advance();
    assert.equal(await f.read(), 'Appended during read');
  });

  await t.test('unchanged fallback is not reread but a growing rollout refreshes', async (t) => {
    const f = await fixture(t);
    await f.rolloutRows([user('Cached fallback')]);
    const original = fs.createReadStream;
    let reads = 0;
    const mocked = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof original>) => {
      if (args[0] === f.rollout) reads++;
      return original(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
    assert.equal(await f.read(), 'Cached fallback');
    f.advance();
    assert.equal(await f.read(), 'Cached fallback');
    assert.equal(reads, 1);
    await f.rolloutRows([user('Updated fallback')]);
    f.advance();
    assert.equal(await f.read(), 'Updated fallback');
    assert.equal(reads, 2);
  });

  await t.test('concurrent sessions share one index scan; unchanged files are not reread', async (t) => {
    const f = await fixture(t);
    await f.indexRows([named('One'), named('Two', OTHER)]);
    const originalStream = fs.createReadStream;
    const originalStat = fsPromises.stat;
    let indexReads = 0;
    let indexStats = 0;
    const streamMock = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof originalStream>) => {
      if (args[0] === f.index) indexReads++;
      return originalStream(...args);
    });
    const statMock = t.mock.method(fsPromises, 'stat', (...args: Parameters<typeof originalStat>) => {
      if (args[0] === f.index) indexStats++;
      return originalStat(...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      streamMock.mock.restore();
      statMock.mock.restore();
      syncBuiltinESMExports();
    });
    const reads = () => Promise.all(Array.from({ length: 24 }, (_, i) => f.read(i % 2 ? OTHER : SID)));
    assert.deepEqual(await reads(), Array.from({ length: 24 }, (_, i) => i % 2 ? 'Two' : 'One'));
    assert.equal(indexReads, 1);
    assert.equal(indexStats, 1);
    await reads();
    assert.equal(indexStats, 1);
    f.advance();
    await reads();
    assert.equal(indexReads, 1);
    assert.equal(indexStats, 2);
    await f.indexRows([named('Three')], true);
    f.advance();
    await reads();
    assert.equal(indexReads, 2);
    assert.equal(indexStats, 3);
  });

  await t.test('Claude stored titles and rename priority win over fallbacks', async (t) => {
    const f = await fixture(t);
    const cwd = '/synthetic-title-project';
    const file = join(f.home, '.claude', 'projects', claudeSlug(cwd), `${SID}.jsonl`);
    await f.put(file, lines([
      { type: 'user', message: { content: 'Claude fallback' } },
      { type: 'ai-title', aiTitle: 'Orca generated title' },
    ]));
    assert.equal(await resolveTitle('claude', SID, cwd), 'Orca generated title');
    await f.put(file, lines([
      { type: 'ai-title', aiTitle: 'Orca regenerated title' },
      { type: 'ai-title', aiTitle: '' },
    ]), true);
    f.advance();
    assert.equal(await resolveTitle('claude', SID, cwd), 'Orca regenerated title');
    await f.put(file, lines([{ type: 'custom-title', customTitle: 'Claude custom title' }]), true);
    f.advance();
    assert.equal(await resolveTitle('claude', SID, cwd), 'Claude custom title');
    await f.put(file, lines([
      { type: 'ai-title', aiTitle: 'Later automatic title' },
      { type: 'custom-title', customTitle: 'Claude renamed' },
    ]), true);
    f.advance();
    assert.equal(await resolveTitle('claude', SID, cwd), 'Claude renamed');
  });
});

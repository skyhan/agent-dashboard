// Run: node --test scripts/install-hooks.test.mjs
// All writes use a temporary HOME / repository copy. No application is started,
// no real user config is touched, and fixtures are retained (no recursive delete).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, statSync, writeFileSync,
} from 'node:fs';
import { after, test } from 'node:test';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'agent-dashboard-hooks-'));
const events = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PostToolUseFailure', 'PermissionRequest', 'Notification', 'FinalStop', 'SessionEnd',
];
const quote = value => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)
  ? value : "'" + value.replace(/'/g, "'\"'\"'") + "'";
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const text = file => readFileSync(file, 'utf8');
function put(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
}
function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]).sort();
}
function fixture() {
  const base = mkdtempSync(join(root, 'case-'));
  const home = join(base, "home user's 空间");
  const checkout = join(base, "checkout user's 空间");
  mkdirSync(home);
  mkdirSync(join(checkout, 'scripts'), { recursive: true });
  for (const name of ['install-hooks.sh', 'uninstall-hooks.sh', 'report-event.sh']) {
    copyFileSync(join(repo, 'scripts', name), join(checkout, 'scripts', name));
  }
  // Inert extension fixture; the installer only copies it, never executes it.
  put(join(checkout, 'collector/assets/pi-extension.ts'), 'export {};\n');
  put(join(checkout, 'scripts/pi-extension.ts'), 'export {};\n');
  const env = { ...process.env, HOME: home };
  for (const key of [
    'WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR', 'PI_CODING_AGENT_DIR',
    'BASH_ENV', 'ENV', 'AGENT_DASHBOARD_PORT',
  ]) delete env[key];
  return { base, home, checkout, env, settings: join(home, '.workbuddy/settings.json') };
}
function shell(f, script, args = [], options = {}) {
  const result = spawnSync('/bin/bash', [join(f.checkout, 'scripts', script), ...args], {
    env: f.env, encoding: 'utf8', timeout: 10000, ...options,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result;
}
const install = (f, args = ['--only', 'workbuddy']) => shell(f, 'install-hooks.sh', args);
const uninstall = (f, args = ['--only', 'workbuddy']) => shell(f, 'uninstall-hooks.sh', args);
const userHook = { type: 'command', command: 'user-notifier --keep', timeout: 19 };
const seed = () => ({
  model: 'keep-model', permissions: { allow: ['Read'] },
  hooks: {
    PreToolUse: [{ matcher: 'Read', hooks: [userHook], note: 'preserve group' }],
    Stop: [{ matcher: '*', hooks: [userHook] }],
    SubagentStop: [{ matcher: '*', hooks: [userHook] }],
    Unrelated: [],
  },
});
function checkRegistration(cfg, command) {
  for (const ev of events) {
    const managed = cfg.hooks[ev].filter(g => g?.hooks?.some(h => h.command === command));
    assert.equal(managed.length, 1, ev);
    assert.ok(['', '*'].includes(managed[0].matcher));
    assert.deepEqual(managed[0].hooks.find(h => h.command === command), {
      type: 'command', command, timeout: 5,
    });
    assert.equal('async' in managed[0], false);
  }
}
function addMixedHooks(cfg, command) {
  const group = cfg.hooks.PreToolUse.find(g => g.hooks.some(h => h.command === command));
  group.hooks.push(userHook);
  group.note = 'mixed group';
  cfg.hooks.PreToolUse.push({ matcher: '*', hooks: [
    { type: 'command', command: 'echo report-event.sh workbuddy' },
    { type: 'command', command: command + '-other' },
    { type: 'command', command: command + ' && user-notifier' },
    { type: 'command', command: command.replace(' workbuddy', ' claude') },
  ] });
  return cfg;
}
function assertOnlyManagedRemoved(before, afterCfg, command) {
  for (const [ev, groups] of Object.entries(before.hooks)) {
    const expected = groups.map(g => ({ ...g, hooks: g.hooks.filter(h => h.command !== command) }))
      .filter(g => g.hooks.length);
    if (!groups.length) assert.deepEqual(afterCfg.hooks[ev], []);
    else if (expected.length) assert.deepEqual(afterCfg.hooks[ev], expected);
    else assert.equal(ev in afterCfg.hooks, false);
  }
  assert.equal(afterCfg.model, before.model);
  assert.deepEqual(afterCfg.permissions, before.permissions);
}

after(() => console.log(`Isolated fixtures retained (no recursive deletion): ${root}`));

test('shell: dry run, exact events, idempotence, backup, mixed-hook uninstall', () => {
  const f = fixture();
  put(f.settings, seed());
  const original = text(f.settings);
  install(f, ['--only', 'workbuddy', '--dry-run']);
  assert.equal(text(f.settings), original);
  assert.equal(existsSync(join(f.home, '.agent-dashboard-backup')), false);
  install(f);
  const command = quote(join(f.checkout, 'scripts/report-event.sh')) + ' workbuddy';
  checkRegistration(json(f.settings), command);
  assert.deepEqual(json(f.settings).hooks.Stop, seed().hooks.Stop);
  assert.deepEqual(json(f.settings).hooks.SubagentStop, seed().hooks.SubagentStop);
  const backups = files(join(f.home, '.agent-dashboard-backup'));
  assert.equal(backups.length, 1);
  assert.equal(text(backups[0]), original);
  const first = text(f.settings);
  const mtime = statSync(f.settings).mtimeMs;
  install(f);
  assert.equal(text(f.settings), first);
  assert.equal(statSync(f.settings).mtimeMs, mtime);
  assert.deepEqual(files(join(f.home, '.agent-dashboard-backup')), backups);
  const mixed = addMixedHooks(json(f.settings), command);
  put(f.settings, mixed);
  uninstall(f);
  assertOnlyManagedRemoved(mixed, json(f.settings), command);
  const removed = text(f.settings);
  const removedTime = statSync(f.settings).mtimeMs;
  uninstall(f);
  assert.equal(text(f.settings), removed);
  assert.equal(statSync(f.settings).mtimeMs, removedTime);
});

test('shell: all agents coexist; WorkBuddy-only removal and restore do not touch others', () => {
  const f = fixture();
  put(f.settings, seed());
  const originalWB = text(f.settings);
  const claude = join(f.home, '.claude/settings.json');
  const codex = join(f.home, '.codex/config.toml');
  put(claude, { model: 'claude-keep' });
  put(codex, 'model = "codex-keep"\nnotify = ["original-notify"]\n');
  const originalClaude = text(claude);
  const originalCodex = text(codex);
  install(f, []);
  const pi = join(f.home, '.pi/agent/extensions/agent-dashboard.ts');
  const installedOthers = [claude, codex, pi].map(text);
  const backups = files(join(f.home, '.agent-dashboard-backup'));
  assert.ok(backups.some(p => p.endsWith('/workbuddy/settings.json') && text(p) === originalWB));
  assert.ok(backups.some(p => !p.includes('/workbuddy/') && p.endsWith('/settings.json') && text(p) === originalClaude));
  uninstall(f);
  assert.deepEqual([claude, codex, pi].map(text), installedOthers);
  uninstall(f, ['--restore', '--only', 'workbuddy']);
  assert.equal(text(f.settings), originalWB);
  assert.deepEqual([claude, codex, pi].map(text), installedOthers);
  uninstall(f, []);
  assert.deepEqual(json(claude), JSON.parse(originalClaude));
  assert.equal(text(codex), originalCodex);
  assert.equal(existsSync(pi), false);
});

test('shell: config overrides, empty fallback and missing-app handling', () => {
  for (const mode of ['workbuddy', 'codebuddy', 'empty']) {
    const f = fixture();
    const wb = join(f.home, 'custom WB/settings.json');
    const cb = join(f.home, 'custom CB/settings.json');
    for (const p of [f.settings, wb, cb]) put(p, { untouched: p });
    f.env.CODEBUDDY_CONFIG_DIR = dirname(cb);
    f.env.WORKBUDDY_CONFIG_DIR = mode === 'workbuddy' ? dirname(wb) : '';
    if (mode === 'empty') f.env.CODEBUDDY_CONFIG_DIR = '';
    const target = mode === 'workbuddy' ? wb : mode === 'codebuddy' ? cb : f.settings;
    install(f);
    assert.ok(json(target).hooks.FinalStop);
    for (const p of [f.settings, wb, cb].filter(p => p !== target)) assert.equal(json(p).hooks, undefined);
    uninstall(f);
    assert.equal(json(target).hooks, undefined);
    uninstall(f, ['--only', 'workbuddy', '--restore']);
    assert.deepEqual(json(target), { untouched: target });
  }
  const f = fixture();
  install(f);
  uninstall(f);
  assert.equal(existsSync(join(f.home, '.workbuddy')), false);
});

test('shell: malformed JSON and hook structures are never overwritten', () => {
  for (const invalid of ['{bad json', '[]', '{"hooks":null}', '{"hooks":[]}', '{"hooks":{"SessionEnd":{}}}']) {
    const f = fixture();
    put(f.settings, invalid);
    const result = spawnSync('/bin/bash', [join(f.checkout, 'scripts/install-hooks.sh'), '--only', 'workbuddy'], {
      env: f.env, encoding: 'utf8', timeout: 10000,
    });
    assert.notEqual(result.status, 0);
    assert.equal(text(f.settings), invalid);
    assert.equal(existsSync(join(f.home, '.agent-dashboard-backup')), false);
    uninstall(f);
    assert.equal(text(f.settings), invalid);
  }
});

test('shell: same-timestamp backups are preserved and restore chooses the latest', () => {
  const f = fixture();
  const bin = join(f.base, 'bin');
  const date = join(bin, 'date');
  put(date, '#!/bin/bash\nprintf "20000101-000000\\n"\n');
  chmodSync(date, 0o755);
  f.env.PATH = bin + ':' + f.env.PATH;
  put(f.settings, seed());
  const original = text(f.settings);
  install(f);
  const partial = json(f.settings);
  delete partial.hooks.FinalStop;
  partial.model = 'edited-between-installs';
  put(f.settings, partial);
  const beforeSecond = text(f.settings);
  install(f);
  const backups = join(f.home, '.agent-dashboard-backup/20000101-000000/workbuddy');
  assert.equal(text(join(backups, 'settings.json')), original);
  assert.equal(text(join(backups, 'settings.1.json')), beforeSecond);
  uninstall(f, ['--only', 'workbuddy', '--restore']);
  assert.equal(text(f.settings), beforeSecond);
});

// Transpile in memory using the app's existing dev dependency. Electron is mocked,
// homedir and process.env are isolated, and ensureReporter still runs unchanged.
const require = createRequire(join(repo, 'app/package.json'));
let appCode;
async function appInstaller(f) {
  appCode ??= (await require('esbuild').transform(text(join(repo, 'app/src/main/hooks.ts')), {
    loader: 'ts', format: 'cjs', target: 'node20',
  })).code;
  const module = { exports: {} };
  runInNewContext(appCode, {
    module, exports: module.exports,
    process: { env: f.env, resourcesPath: join(f.checkout, 'scripts') },
    __dirname: join(f.checkout, 'app/dist'),
    require: id => id === 'electron' ? { app: {} }
      : id === './is-dev.ts' ? { isDevMode: () => false }
      : id === 'node:os' ? { homedir: () => f.home } : require(id),
  });
  return module.exports.installHooks;
}

test('app: shared reporter, idempotence, backup, shell interoperability and mixed removal', async () => {
  const f = fixture();
  put(f.settings, seed());
  const original = text(f.settings);
  const claude = join(f.home, '.claude/settings.json');
  put(claude, { model: 'claude-app' });
  const originalClaude = text(claude);
  const run = await appInstaller(f);
  const first = await run();
  assert.equal(first.workbuddy.action, 'installed');
  assert.equal(first.reporter.refreshed, true);
  assert.equal(text(first.reporter.path), text(join(f.checkout, 'scripts/report-event.sh')));
  assert.equal(statSync(first.reporter.path).mode & 0o111, 0o111);
  assert.equal(text(join(first.backupDir, 'settings.json')), originalClaude);
  assert.equal(text(join(first.backupDir, 'workbuddy/settings.json')), original);
  const command = quote(first.reporter.path) + ' workbuddy';
  checkRegistration(json(f.settings), command);
  const second = await run();
  assert.equal(second.workbuddy.action, 'exists');
  assert.equal(second.reporter.refreshed, false);
  assert.equal(second.backupDir, null);
  const beforeShell = text(f.settings);
  install(f);
  assert.equal(text(f.settings), beforeShell);
  const mixed = addMixedHooks(json(f.settings), command);
  put(f.settings, mixed);
  uninstall(f);
  assertOnlyManagedRemoved(mixed, json(f.settings), command);
  uninstall(f, ['--only', 'workbuddy', '--restore']);
  assert.equal(text(f.settings), original);
  install(f);
  assert.equal((await run()).workbuddy.action, 'exists');
});

test('app: config precedence, malformed settings and missing app', async () => {
  for (const mode of ['workbuddy', 'codebuddy', 'empty']) {
    const f = fixture();
    const wb = join(f.home, 'app WB/settings.json');
    const cb = join(f.home, 'app CB/settings.json');
    for (const p of [f.settings, wb, cb]) put(p, {});
    f.env.WORKBUDDY_CONFIG_DIR = mode === 'workbuddy' ? dirname(wb) : '';
    f.env.CODEBUDDY_CONFIG_DIR = mode === 'empty' ? '' : dirname(cb);
    const target = mode === 'workbuddy' ? wb : mode === 'codebuddy' ? cb : f.settings;
    assert.equal((await (await appInstaller(f))()).workbuddy.action, 'installed');
    assert.ok(json(target).hooks.FinalStop);
    for (const p of [f.settings, wb, cb].filter(p => p !== target)) assert.deepEqual(json(p), {});
  }
  for (const invalid of ['{bad', 'null', '{"hooks":null}', '{"hooks":{"PreToolUse":{}}}']) {
    const f = fixture();
    put(f.settings, invalid);
    const result = await (await appInstaller(f))();
    assert.equal(result.workbuddy.action, 'error');
    assert.equal(result.backupDir, null);
    assert.equal(text(f.settings), invalid);
  }
  const f = fixture();
  assert.equal((await (await appInstaller(f))()).workbuddy.action, 'missing-app');
  assert.equal(existsSync(join(f.home, '.workbuddy')), false);
  const broken = fixture();
  put(broken.settings, {});
  mkdirSync(join(broken.home, '.agent-dashboard-collector/report-event.sh'), { recursive: true });
  const failed = await (await appInstaller(broken))();
  assert.equal(failed.workbuddy.action, 'error');
  assert.match(failed.workbuddy.detail, /reporter/);
  assert.deepEqual(json(broken.settings), {});
});

async function endpoint(t, respond = (_req, res) => res.end()) {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, body });
      respond(req, res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, received, port: String(server.address().port) };
}
async function report(f, agent, input, extraEnv = {}, holdOpen = false) {
  const child = spawn('/bin/bash', [join(f.checkout, 'scripts/report-event.sh'), agent], {
    env: { ...f.env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  child.stdin.on('error', e => { if (e.code !== 'EPIPE') throw e; });
  const completed = once(child, 'close');
  const deadline = setTimeout(() => child.kill('SIGKILL'), 6000);
  try {
    if (holdOpen) child.stdin.write(input);
    else child.stdin.end(input);
    const [code, signal] = await completed;
    assert.equal(code, 0, stderr || signal);
    assert.equal(stdout, '');
    assert.equal(stderr, '');
  } finally {
    clearTimeout(deadline);
    child.stdin.destroy();
  }
}

test('reporter: whitelist only, all FinalStop reasons, no ts/raw log/proxy/curlrc', async t => {
  const f = fixture();
  const local = await endpoint(t);
  const proxy = await endpoint(t);
  put(join(f.home, '.curlrc'), `proxy = "http://127.0.0.1:${proxy.port}"\ntrace-ascii = "${join(f.home, 'forbidden-trace')}"\n`);
  const before = files(f.home);
  for (const reason of ['completed', 'interrupted', 'cancelled', 'failed']) {
    const safe = {
      hook_event_name: 'FinalStop', session_id: 'session-test', cwd: '/fixture/project',
      transcript_path: '/fixture/transcript.jsonl', tool_name: 'Bash', tool_use_id: 'tool-1',
      notification_type: 'permission_prompt', final_stop_reason: reason, source: 'startup',
      agent_id: 'child-1', agent_type: 'worker', parent_session_id: 'parent-1',
    };
    // Sensitive test content is created in memory, never saved in a fixture/log.
    const secret = 'private-' + Math.random();
    await report(f, 'workbuddy', JSON.stringify({
      ...safe, prompt: secret, tool_input: { command: secret }, tool_response: secret,
      ts: 123, nested: { prompt: secret },
    }), {
      AGENT_DASHBOARD_PORT: local.port, AGENT_DASHBOARD_DEBUG: '1',
      AGENT_DASHBOARD_RAW_LOG: join(f.home, 'forbidden-raw'),
      ALL_PROXY: `http://127.0.0.1:${proxy.port}`, http_proxy: `http://127.0.0.1:${proxy.port}`,
      NO_PROXY: '', no_proxy: '',
    });
    const got = local.received.at(-1);
    assert.equal(got.url, '/ingest/workbuddy');
    assert.deepEqual(JSON.parse(got.body), safe);
    assert.equal(got.body.includes(secret), false);
  }
  assert.equal(local.received.length, 4);
  assert.equal(proxy.received.length, 0);
  assert.deepEqual(files(f.home), before);
});

test('reporter: invalid/oversized input, nested values and missing Python fail open', async t => {
  const f = fixture();
  const local = await endpoint(t);
  const env = { AGENT_DASHBOARD_PORT: local.port };
  for (const input of ['{bad', 'null', '[]', '{}', '{"hook_event_name":{}}', 'x'.repeat(1024 * 1024 + 1)]) {
    await report(f, 'workbuddy', input, env);
  }
  for (const port of ['0', '65536', '8788/path', `8788@127.0.0.1:${local.port}`, '-1']) {
    await report(f, 'workbuddy', '{"hook_event_name":"SessionStart"}', { AGENT_DASHBOARD_PORT: port });
  }
  const noPython = join(f.base, 'empty-bin');
  mkdirSync(noPython);
  await report(f, 'workbuddy', '{"hook_event_name":"SessionStart"}', { ...env, PATH: noPython });
  assert.equal(local.received.length, 0);
  await report(f, 'workbuddy', JSON.stringify({
    hook_event_name: 'PostToolUse', session_id: { prompt: 'not-a-string' },
    cwd: 'x'.repeat(4097), tool_use_id: 42,
  }), env);
  assert.deepEqual(JSON.parse(local.received[0].body), { hook_event_name: 'PostToolUse' });
  assert.deepEqual(files(f.home), []);
});

test('reporter: unavailable, slow and redirecting collector; stdin budget', async t => {
  const f = fixture();
  const input = '{"hook_event_name":"SessionStart"}';
  const sink = await endpoint(t);
  const redirect = await endpoint(t, (_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${sink.port}/should-not-follow` });
    res.end();
  });
  await report(f, 'workbuddy', input, { AGENT_DASHBOARD_PORT: redirect.port });
  assert.equal(sink.received.length, 0);
  const slow = await endpoint(t, () => {});
  let start = performance.now();
  await report(f, 'workbuddy', input, { AGENT_DASHBOARD_PORT: slow.port });
  assert.ok(performance.now() - start < 3000);
  const closed = await endpoint(t);
  await new Promise(resolve => closed.server.close(resolve));
  await report(f, 'workbuddy', input, { AGENT_DASHBOARD_PORT: closed.port });
  start = performance.now();
  await report(f, 'workbuddy', '{', { AGENT_DASHBOARD_PORT: sink.port }, true);
  assert.ok(performance.now() - start < 4500);
  assert.deepEqual(files(f.home), []);
});

test('reporter: non-WorkBuddy agents retain original forwarding', async t => {
  const f = fixture();
  const local = await endpoint(t);
  for (const agent of ['claude', 'codex', 'pi']) {
    const input = JSON.stringify({ hook_event_name: 'Stop', extra: 'legacy-compatible' });
    await report(f, agent, input, { AGENT_DASHBOARD_PORT: local.port, NO_PROXY: '*', no_proxy: '*' });
    assert.deepEqual(local.received.at(-1), { url: `/ingest/${agent}`, body: input });
  }
});

// 冒烟测试：用动态 import 验证 env 先于 config 求值
async function main() {
  // 设 env —— 必须在 import server 模块之前
  process.env.PORT = '8789';  // 用不同端口避免冲突
  process.env.HOST = '127.0.0.1';
  process.env.PROBE_DIR = '/tmp/agent-dashboard-probe';
  delete process.env.AUTH_TOKEN;
  delete process.env.CONTROL_ENABLED;
  delete process.env.MDNS_ENABLED;

  const log = {
    info: (m: string) => console.log(`[INFO] ${m}`),
    warn: (m: string) => console.log(`[WARN] ${m}`),
    error: (m: string) => console.log(`[ERR ] ${m}`),
  };

  // 动态 import：首次加载 server 模块，config 此时从 env 读值
  const { startLocalServer } = await import('./src/server.ts');
  const handle = await startLocalServer({
    staticRoot: new URL('./public/', import.meta.url).pathname,
    log,
  });
  console.log(`✅ server started on port ${handle.port}`);

  const base = `http://127.0.0.1:${handle.port}`;

  const health = await fetch(`${base}/health`);
  console.log(`  /health → ${health.status}`);

  const screen = await fetch(`${base}/api/screen`);
  const screenBody = await screen.json();
  console.log(`  /api/screen → ${screen.status}, agents=${screenBody.agents?.length ?? '?'}, n=${screenBody.n ?? '?'}`);

  const sysinfo = await fetch(`${base}/api/sysinfo`);
  const sysBody = await sysinfo.json();
  console.log(`  /api/sysinfo → ${sysinfo.status}, has process=${!!sysBody.process}, has config=${!!sysBody.config}, host=${sysBody.config?.host}`);

  const raw = await fetch(`${base}/api/raw`);
  const rawBody = await raw.json();
  console.log(`  /api/raw → ${raw.status}, stats=${JSON.stringify(rawBody.stats)}`);

  const eventRes = await fetch(`${base}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ agent: 'claude', sessionId: 'test-1', state: 'BUSY', cwd: '/tmp', ts: Date.now() }] }),
  });
  console.log(`  POST /events → ${eventRes.status}`);

  const screen2 = await fetch(`${base}/api/screen`);
  const screen2Body = await screen2.json();
  console.log(`  /api/screen after event → n=${screen2Body.n}`);

  const index = await fetch(`${base}/`);
  console.log(`  GET / → ${index.status}, has-html=${(await index.text()).includes('<html')}`);

  await handle.stop();
  console.log(`✅ server stopped`);

  try {
    await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
    console.log(`❌ port still in use!`);
  } catch {
    console.log(`✅ port released`);
  }
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });

/**
 * collector 本地控制路由 —— 串口桥接 + 固件烧录。
 *
 * ★ 本文件对应 server/src/routes/control.ts，但做了一处根本性简化：
 *   不用 denyRemote() 守卫。因为 collector 的 http server 只绑 127.0.0.1
 *   （见 http.ts:76 host:'127.0.0.1'），根本不监听公网，远程访问连不上，
 *   守卫是多余的。这也省掉了 server 版 guard.ts 的 req.ip 判定（反代会失效）。
 *
 * ★ 串口桥接路由直接操作 collector 进程内的常驻桥（bridge.ts 的 handle），
 *   不像 server 版那样 spawn 子进程。暂停/恢复 = handle.pause/resume，
 *   状态 = handle.state()。一个桥、一份状态，没有子进程协调。
 *
 * ★ 固件烧录路由复用移植来的 flash.ts，spawn pio。
 *   串口协调：startFlash 时传 isSerialBusy = bridge.isSerialBusy()，
 *   桥在跑就拒绝并提示先暂停。烧录不需要再 acquire serial-lock（已移除）。
 */

import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LogBuffer } from './logbuf.ts';
import { moduleDir } from '../paths.ts';
import type { SerialBridgeHandle } from '../serial/bridge.ts';
import {
  cancelFlash,
  flashLog,
  flashState,
  FLASH_ENVS,
  isFlashEnv,
  isFlashTarget,
  setFlashLogger,
  setFirmwareDir,
  startFlash,
  TARGET_INFO,
} from './flash.ts';
import { collectSysInfo } from './sysinfo.ts';
import type { CollectorLogger } from '../collector.ts';

export interface ControlDeps {
  /** 进程内常驻桥的 handle（可能为 null：serial.enabled=false 时没起桥） */
  bridge: SerialBridgeHandle | null;
  log: CollectorLogger;
  /**
   * 固件工程目录（含 platformio.ini 的 firmware/）。
   * 打包安装版退不到仓库固件目录，由 config.firmwareDir 指路，这里注入 flash.ts。
   * 空则保留 flash.ts 初始解析（env FIRMWARE_DIR / 开发态候选路径）。
   */
  firmwareDir: string;
  /**
   * 串口桥接日志缓冲（设备管理页「串口桥接」tab 的 SSE 源）。
   * collector.ts 起桥时用双写 logger 把 bridge 的 info/warn 同步写入此 LogBuffer，
   * 板子透传的串口输出也在其中。对应 server 版 bridge-proc.ts 的 bridgeLog
   * （server 那版是子进程 stdout 途径，collector 是进程内双写）。
   */
  bridgeLog: LogBuffer;
}

/**
 * 注册控制路由。挂在 collector 的本地 http server（127.0.0.1:PORT）上。
 *
 * 页面路径：
 *   GET /control           → 设备管理页（control.html）
 *   GET /api/control/bridge, /flash, /sysinfo  → 状态查询
 *   POST /api/control/bridge/start|stop        → 暂停/恢复（语义见下）
 *   POST /api/control/flash/start|cancel       → 烧录
 *   GET /api/control/bridge/log, /flash/log    → SSE 日志流
 */
export async function registerControlRoutes(
  app: FastifyInstance,
  deps: ControlDeps,
): Promise<void> {
  const { bridge, log, firmwareDir, bridgeLog } = deps;
  setFlashLogger(log);
  setFirmwareDir(firmwareDir || null);

  /* ─────────────────────── 设备管理页 ─────────────────────── */
  /*
   * ★ 不用 fastify-static 的 reply.sendFile：安装版 app 被打成 asar，
   *   fastify-static 注册时的 existsSync(publicDir) 对 asar 内虚拟路径返回 false
   *   （Electron 的 asar 拦截对 existsSync 在目录上不可靠），导致 publicDir=null、
 *   static 没注册、reply.sendFile 不存在、页面退化成占位符。
 *   直接 readFileSync + send 彻底绕开：Electron 进程内 readFileSync 对 asar 内
 *   文件有效（asar 拦截对读操作可靠）。tsx 直跑也走真实文件系统。两环境一致。
 *   moduleDir() 在 tsx 下指向 collector/src/control/，退 2 层到 collector/public/；
 *   bundle 下指向 app/dist/，public 候选命中（cpSync 复制过去的 dist/public/）。
 */
  app.get('/control', async (_req, reply) => {
    const html = readControlHtml();
    return html
      ? reply.type('text/html').send(html)
      : reply.code(500).send('control.html 未找到');
  });
  // 兼容带 .html 后缀的直接访问（浏览器地址栏自动补全 / 手动输入）
  app.get('/control.html', async (_req, reply) => {
    const html = readControlHtml();
    return html
      ? reply.type('text/html').send(html)
      : reply.code(500).send('control.html 未找到');
  });

  /* ─────────────────────── 串口桥接 ─────────────────────── */

  app.get('/api/control/bridge', async () => {
    if (!bridge) return { status: 'disabled', lock: null };
    return {
      ...bridge.state(),
      busy: bridge.isSerialBusy(),
    };
  });

  /*
   * ★ 语义映射：server 版的 start/stop 是「起/杀子进程」。
   *   collector 版桥是常驻的，start/stop 改为「恢复/暂停推送」：
   *     POST /bridge/start → bridge.resume()（恢复推送）
   *     POST /bridge/stop  → bridge.pause()（暂停，释放串口给烧录）
   *   路由名沿用 server 版（前端不用改），语义在页面文案上说明。
   */
  app.post('/api/control/bridge/start', async (_req, reply) => {
    if (!bridge) return reply.code(409).send({ error: '串口桥接未启用（SERIAL_ENABLED=0）' });
    bridge.resume();
    return { ok: true, ...bridge.state() };
  });

  app.post('/api/control/bridge/stop', async (_req, reply) => {
    if (!bridge) return reply.code(409).send({ error: '串口桥接未启用（SERIAL_ENABLED=0）' });
    bridge.pause();
    return { ok: true, ...bridge.state() };
  });

  attachLogStream(app, '/api/control/bridge/log', bridgeLog);

  /* ─────────────────────── 固件烧录 ─────────────────────── */

  app.get('/api/control/flash', async () => {
    return {
      ...flashState(),
      targets: TARGET_INFO,
      envs: FLASH_ENVS,
      lastSeq: flashLog.lastSeq(),
    };
  });

  app.post('/api/control/flash/start', async (req, reply) => {
    const b = req.body as { target?: unknown; env?: unknown; confirm?: unknown } | undefined;

    if (!isFlashTarget(b?.target)) {
      return reply.code(400).send({ error: `target 必须是 ${Object.keys(TARGET_INFO).join(' / ')}` });
    }
    const env = b?.env ?? 'cyd35';
    if (!isFlashEnv(env)) {
      return reply.code(400).send({ error: `env 必须是 ${FLASH_ENVS.join(' / ')}` });
    }

    // 危险操作的二次确认放服务端校验（不只靠前端弹窗，见 server 版注释）
    if (TARGET_INFO[b.target].danger && b?.confirm !== true) {
      return reply.code(400).send({
        error: `「${TARGET_INFO[b.target].label}」是危险操作，需要在请求体里带 confirm: true`,
        detail: TARGET_INFO[b.target].desc,
      });
    }

    // 串口协调：桥在跑就拒绝。build 不碰串口，放行。
    const isSerialBusy = () => bridge?.isSerialBusy() ?? false;
    const r = startFlash(b.target, env, isSerialBusy);
    if ('error' in r) return reply.code(409).send({ error: r.error });
    return { ok: true, job: r.job };
  });

  app.post('/api/control/flash/cancel', async (_req, reply) => {
    const err = cancelFlash();
    if (err) return reply.code(409).send({ error: err });
    return { ok: true };
  });

  attachLogStream(app, '/api/control/flash/log', flashLog);

  /* ─────────────────────── 本机状态 ─────────────────────── */

  // ★ 与云端 server 的 /api/sysinfo 分工：那个只返回「中心 server 自身」的
  //   可移植字段（进程/监听鉴权/TTL）；本端点补【本机这一侧】——板子、连中心、
  //   扫描配置、网卡、launchd。这些云端看不到，正是从云端「服务端」页
  //   迁下来的一半。兑现本文件头部注释里早列出的 /sysinfo 路由。
  app.get('/api/control/sysinfo', async () => collectSysInfo());
}

/**
 * 把一个 LogBuffer 挂成 SSE 流。
 * 从 server 版 control.ts 移植，去掉 denyRemote（本地 server 不需要）。
 */
function attachLogStream(app: FastifyInstance, path: string, buf: LogBuffer): void {
  app.get(path, (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const q = req.query as Record<string, unknown> | undefined;
    const afterRaw = typeof q?.after === 'string' ? Number(q.after) : Number.NaN;
    const after = Number.isFinite(afterRaw) ? afterRaw : undefined;

    const write = (payload: unknown): void => {
      try {
        reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        /* 连接已断 */
      }
    };

    write({ type: 'backlog', lines: buf.tail(300, after) });
    const unsub = buf.subscribe((line) => write({ type: 'line', line }));

    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        /* noop */
      }
    }, 20_000);
    heartbeat.unref?.();

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsub();
    });
  });
}

/*
 * 读 control.html 内容。按 host 顺序试候选相对路径，readFileSync 而非 existsSync
 * 判断（见 /control 路由注释：asar 内 existsSync 不可靠，readFileSync 可靠）。
 * 缓存结果（页面内容不变）。
 */
let cachedControlHtml: string | null | undefined;
function readControlHtml(): string | null {
  if (cachedControlHtml !== undefined) return cachedControlHtml;
  const base = moduleDir();
  // tsx: collector/src/control/ → ../public/control.html
  // bundle(dev): app/dist/ → public/control.html（cpSync 复制）
  for (const rel of ['../public/control.html', 'public/control.html']) {
    try {
      cachedControlHtml = readFileSync(resolve(base, rel), 'utf8');
      return cachedControlHtml;
    } catch {
      /* 试下一个候选 */
    }
  }
  cachedControlHtml = null;
  return null;
}

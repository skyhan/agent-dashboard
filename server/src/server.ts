/**
 * 进程内本地 server 生命周期管理。
 *
 * 从 index.ts 抽出的可复用启动/关闭逻辑，供 Electron app 在云端不可达时
 * 进程内启动兜底 server。与 index.ts（CLI 入口）的区别：
 *   · 不注册信号处理器（Electron 管理进程生命周期）
 *   · 不启动 mDNS（本地兜底不需要局域网发现）
 *   · 不注册 control 路由（collector 有自己的 /api/control/*）
 *   · 不启动 pino-pretty（Electron 上下文用自定义 log）
 *   · 静态文件根目录由调用方传入（bundled 路径与源码路径不同）
 *
 * ★ 模块求值时机
 * config.ts 在模块求值时读取 process.env。本文件被 esbuild 打进 CJS bundle
 * 后，其模块工厂在首次 require() 时才执行——即调用方动态 import 本文件时。
 * 调用方（app/src/main/server-manager.ts）在 import 之前设置好 process.env，
 * 确保 config 读到正确的本地兜底值。
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { FastifyError } from 'fastify';
import { registerAuth } from './auth.ts';
import { collectorRegistry } from './collector-registry.ts';
import { config } from './config.ts';
import { registerCollectors } from './routes/collectors.ts';
import { registerApi } from './routes/api.ts';
import { registerSysInfo } from './routes/sysinfo.ts';
import { registerEnrich } from './routes/enrich.ts';
import { registerEvents } from './routes/events.ts';
import { registerIngest } from './routes/ingest.ts';
import { registerStream } from './routes/stream.ts';
import { store } from './store.ts';

export interface LocalServerHandle {
  /** 优雅关闭：停 sweeping + close fastify。不调 process.exit。 */
  stop(): Promise<void>;
  /** 监听端口。 */
  port: number;
}

export interface LocalServerLogger {
  info: (m: string) => void;
  warn: (m: string) => void;
  error: (m: string) => void;
}

/**
 * 启动一个进程内本地 server 实例。
 *
 * 与 collector 的 startCollector 同模式：返回 handle，调用方持有并 stop()。
 * 同一进程内不要并发启动两个实例——会抢同一个 :8787 端口。
 *
 * ★ 为什么不用 config.host/config.port 而是直接读 config
 * 本模块的 config 是 server/src/config.ts 的单例，在模块求值时从 env 读取。
 * 调用方在 import 前设置 PORT=8787、HOST=127.0.0.1，这里读到的就是本地兜底值。
 */
export async function startLocalServer(opts: {
  /** 静态文件根目录（server/public 的 bundled 副本路径）。 */
  staticRoot?: string;
  /** 日志出口。缺省走 console。 */
  log?: LocalServerLogger;
}): Promise<LocalServerHandle> {
  const log: LocalServerLogger = opts.log ?? {
    info: (m: string): void => console.log(`[local-server] ${m}`),
    warn: (m: string): void => console.warn(`[local-server] ${m}`),
    error: (m: string): void => console.error(`[local-server] ${m}`),
  };

  // ── 每次启动清空上轮残留状态 ──
  // store / collectorRegistry 是模块级单例，stop 后内存数据不自动清。
  // 兜底场景下每次启动都应该是一张白纸——旧的会话状态没有意义。
  store.reset();
  collectorRegistry.reset();

  // ── Fastify 实例 ──
  // logger: false → 不启动 pino（app 有自己的日志面板）。
  // auth.ts 里的 app.log.warn / 错误处理器的 req.log.error 会走 Fastify
  // 的 no-op logger，静默丢弃——不影响功能，只是这些日志不在 app 面板里。
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
  });

  // 显式错误处理器：logger:false 下未捕获异常的 500 会静默失败，
  // 至少把 5xx 信息送到 app 日志面板。
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      log.error(`请求处理失败：${err.message} ${req.url}`);
    }
    void reply.status(status).send({ error: status >= 500 ? 'Internal Server Error' : err.message });
  });

  // 宽容 body 解析（与 index.ts 同逻辑）。
  const lenientParser = (
    _req: unknown,
    body: string,
    done: (err: Error | null, value?: unknown) => void,
  ): void => {
    if (typeof body !== 'string' || body.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(body));
    } catch {
      done(null, { _raw: body });
    }
  };
  app.addContentTypeParser('application/json', { parseAs: 'string' }, lenientParser);
  app.addContentTypeParser('*', { parseAs: 'string' }, lenientParser);

  // ── 鉴权必须在路由之前 ──
  registerAuth(app);

  // ── 路由注册（与 index.ts 同顺序，跳过 control）──
  registerApi(app);
  registerCollectors(app);
  registerSysInfo(app);
  registerEnrich(app);
  registerEvents(app);
  registerIngest(app);
  registerStream(app);

  // ── 静态文件（模拟器 index.html）──
  // 调用方传入 bundled 路径；未传则回退到 cwd/public。
  // 不用 import.meta.url：CJS bundle 下不可用，且调用方始终传入 staticRoot。
  const staticRoot =
    opts.staticRoot && existsSync(opts.staticRoot)
      ? opts.staticRoot
      : resolve(process.cwd(), 'public');

  await app.register(fastifyStatic, {
    root: staticRoot,
    prefix: '/',
  });

  // ── 状态清扫 ──
  store.startSweeping();
  collectorRegistry.startSweeping();

  // ── 监听 ──
  await app.listen({ port: config.port, host: config.host });
  log.info(`本地兜底 server 已启动：http://${config.host}:${config.port}`);
  log.info(`鉴权    ${config.authToken ? '已启用（AUTH_TOKEN）' : '未启用（本地兜底免鉴权）'}`);

  let stopped = false;

  return {
    port: config.port,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      store.stopSweeping();
      collectorRegistry.stopSweeping();
      await app.close();
      log.info('本地兜底 server 已关闭');
    },
  };
}

/**
 * 本地兜底 server 管理器 —— 在 Electron 主进程内启停一个 server 实例。
 *
 * 当云端 center 不可达时，用户在设置 tab 点「启动本地兜底」，
 * 本模块在进程内起一个 server（与 CLI 入口同一套路由，但不带 mDNS / control）。
 * 起好后自动把 collector 的 centerUrl 切到 127.0.0.1:8787 并热重启 collector，
 * 看板页随之加载本地 server 的模拟器。
 *
 * ★ env 泄漏陷阱（曾导致 collector 启动失败 EADDRINUSE）
 * collector 的 loadConfig() 优先级是 env > json > 默认（与 server config 同风格）。
 * 如果为本模块设 process.env.PORT='8787' 后不还原，collector 热重启时
 * loadConfig() 会读到 env PORT=8787，让 collector 也绑 8787 —— 与本进程内 server
 * 抢同一端口 → EADDRINUSE。
 *
 * 解法：在动态 import server 模块前 save env，import 后（server config 已缓存
 * 了正确值）立即 restore。这样 collector 的 loadConfig() 看到的是还原后的 env，
 * 走 config.json 的 port（8788），不冲突。
 *
 * ★ 外部 server 复用（常驻进程场景）
 * 用户历史上本地跑过 server（pnpm start / launchd），8787 上有常驻进程。
 * 启动本进程内 server 前先探 /health：若已有 server 响应，直接复用、不抢端口，
 * 状态标记为 external。用户可点「重启」杀掉外部进程 + 起本进程内 server。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type { LocalServerHandle, LocalServerLogger } from '../../../server/src/server.ts';
import type { EditableConfig } from './config-store.ts';

const execAsync = promisify(exec);

// ── 常量 ──

export const LOCAL_SERVER_URL = 'http://127.0.0.1:8787';
export const LOCAL_SERVER_PORT = 8787;

// ── 状态 ──

/** 当前运行的本进程内 server handle，null = 未起本进程内 server。 */
let localServer: LocalServerHandle | null = null;

/** 是否检测到外部 server（非本进程内）。 */
let externalMode = false;

/** 启动本地兜底前的云端 centerUrl，关闭时恢复。 */
let savedCenterUrl = '';

export type ServerMode = 'in-process' | 'external';
export interface LocalServerStatus {
  running: boolean;
  mode: ServerMode | null;
}

/** 本进程内 server 是否在跑（不含外部）。 */
export function isLocalServerRunning(): boolean {
  return localServer !== null;
}

/** 取内存态状态（快，无网络探测）。 */
export function getLocalServerStatus(): LocalServerStatus {
  if (localServer) return { running: true, mode: 'in-process' };
  if (externalMode) return { running: true, mode: 'external' };
  return { running: false, mode: null };
}

/**
 * 探测 8787 端口是否已有 server 响应。
 * 用 /health（免鉴权）。500ms 超时——够本机回环。
 */
async function probeLocalServer(): Promise<boolean> {
  try {
    const res = await fetch(`${LOCAL_SERVER_URL}/health`, {
      signal: AbortSignal.timeout(500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 探测并返回实时状态（含网络探测）。
 * 内存态优先：本进程内 server 在跑就直接返回，不探。
 * 否则探 8787：有响应 = external，无 = stopped。
 */
export async function probeLocalServerStatus(): Promise<LocalServerStatus> {
  if (localServer) return { running: true, mode: 'in-process' };
  // 本进程内没起，但可能外部有——live probe
  const alive = await probeLocalServer();
  externalMode = alive;
  return { running: alive, mode: alive ? 'external' : null };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 杀掉占用指定端口的进程（不含自己）。
 * 先 SIGTERM，等最多 3s；仍未释放再 SIGKILL。
 */
async function killPort(port: number, log: LocalServerLogger): Promise<void> {
  try {
    const { stdout } = await execAsync(`lsof -ti tcp:${port} 2>/dev/null || true`);
    const pids = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((p) => Number(p))
      .filter((p) => Number.isFinite(p) && p > 0 && p !== process.pid);
    if (pids.length === 0) return;

    log.info(`杀死端口 ${port} 上的进程：${pids.join(', ')}`);
    await execAsync(`kill -TERM ${pids.join(' ')} 2>/dev/null || true`);

    // 等端口释放（最多 3s）
    for (let i = 0; i < 15; i++) {
      await sleep(200);
      const { stdout: still } = await execAsync(`lsof -ti tcp:${port} 2>/dev/null || true`);
      if (!still.trim()) return;
    }

    log.warn(`端口 ${port} 仍未释放，强制 SIGKILL`);
    await execAsync(`kill -9 ${pids.join(' ')} 2>/dev/null || true`);
    await sleep(500);
  } catch (err) {
    log.warn(`killPort(${port}) 异常：${String(err)}`);
  }
}

/**
 * 启动本地兜底 server。
 *
 * 步骤：
 *   1. Pre-flight 探测：8787 已有 server → 复用（external 模式），不抢端口
 *   2. 设 env → 动态 import server 模块 → config 读到正确值
 *   3. import 后立即 restore env（防 PORT 泄漏到 collector）
 *   4. startLocalServer → 返回 handle
 *
 * 不负责切 centerUrl 和重启 collector——调用方（index.ts）做。
 */
export async function startLocalServer(
  log: LocalServerLogger,
): Promise<{ port: number; url: string; mode: ServerMode }> {
  // 已有本进程内 server
  if (localServer) {
    return { port: localServer.port, url: LOCAL_SERVER_URL, mode: 'in-process' };
  }

  // ── Pre-flight：8787 是否已有 server ──
  if (await probeLocalServer()) {
    externalMode = true;
    log.info('检测到 8787 端口已有 server 运行（外部进程），直接复用');
    return { port: LOCAL_SERVER_PORT, url: LOCAL_SERVER_URL, mode: 'external' };
  }
  externalMode = false;

  // ── Save env：import 后还原，防止 PORT 泄漏到 collector loadConfig ──
  const savedEnv: Record<string, string | undefined> = {
    PORT: process.env.PORT,
    HOST: process.env.HOST,
    PROBE_DIR: process.env.PROBE_DIR,
    AUTH_TOKEN: process.env.AUTH_TOKEN,
    CONTROL_ENABLED: process.env.CONTROL_ENABLED,
    MDNS_ENABLED: process.env.MDNS_ENABLED,
  };

  // ── 设 env：必须在 import server 模块之前 ──
  process.env.PORT = String(LOCAL_SERVER_PORT);
  process.env.HOST = '127.0.0.1';
  // PROBE_DIR 设 dummy，避免 config.ts 里 new URL(..., import.meta.url) 求值。
  process.env.PROBE_DIR = '/tmp/agent-dashboard-probe';
  delete process.env.AUTH_TOKEN;
  delete process.env.CONTROL_ENABLED;
  delete process.env.MDNS_ENABLED;

  // ── 静态文件根目录 ──
  // esbuild CJS bundle 中 __dirname = dist/（main.cjs 所在目录）。
  // esbuild.config.mjs 把 server/public 复制到 dist/server-public/。
  // app 的 package.json main = dist/main.cjs，所以 __dirname 始终可用。
  let staticRoot: string;
  if (typeof __dirname !== 'undefined') {
    staticRoot = join(__dirname, 'server-public');
    if (!existsSync(staticRoot)) {
      // dev 模式回退：server/public 相对于 app 源码
      staticRoot = join(__dirname, '..', '..', '..', 'server', 'public');
    }
  } else {
    // 极端 fallback（理论上不会到达——CJS bundle 始终提供 __dirname）
    staticRoot = join(process.cwd(), 'server', 'public');
  }

  try {
    // ── 动态 import：首次加载 server 模块，config 此时从 env 读值 ──
    // server config 是模块级单例，import 时求值一次并缓存。之后改 env 不影响它。
    const { startLocalServer: doStart } = await import('../../../server/src/server.ts');
    localServer = await doStart({ staticRoot, log });
    return { port: localServer.port, url: LOCAL_SERVER_URL, mode: 'in-process' };
  } catch (err) {
    if (String(err).includes('EADDRINUSE')) {
      log.error(
        '端口 8787 已被占用（探测 /health 无响应——非 server 进程或刚启动中）。点击「重启」可杀掉占用进程并启动新 server。',
      );
    }
    throw err;
  } finally {
    // ── Restore env：让 collector 的 loadConfig() 走 config.json，不受 server env 影响 ──
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

/**
 * 重启本地兜底 server：杀掉 8787 上的所有进程（外部 + 本进程内），起全新的本进程内 server。
 *
 * 用于：外部常驻 server 版本过旧 / 本进程内 server 卡住 / 端口被非 server 进程占用。
 */
export async function restartLocalServer(
  log: LocalServerLogger,
): Promise<{ port: number; url: string; mode: ServerMode }> {
  // 1. 停本进程内 server（如果在跑）
  if (localServer) {
    const handle = localServer;
    localServer = null;
    await handle.stop();
  }
  externalMode = false;

  // 2. 杀掉 8787 上的外部进程
  await killPort(LOCAL_SERVER_PORT, log);

  // 3. 起全新本进程内 server
  const result = await startLocalServer(log);
  // startLocalServer 内部已 probe（端口已清，应走 in-process 分支）
  return result;
}

/**
 * 关闭本地兜底（本进程内 server）。
 * 外部常驻 server 不杀——那是用户自己的进程，由「重启」管理。
 * centerUrl 恢复由调用方处理。
 */
export async function stopLocalServer(log: LocalServerLogger): Promise<void> {
  externalMode = false;
  if (!localServer) return;
  const handle = localServer;
  localServer = null;
  await handle.stop();
  log.info('本地兜底 server 已关闭');
}

// ── centerUrl 切换辅助 ──

export function patchConfigForLocal(prev: EditableConfig): EditableConfig {
  return { ...prev, centerUrl: LOCAL_SERVER_URL };
}

export function patchConfigForCloud(prev: EditableConfig, cloudUrl: string): EditableConfig {
  return { ...prev, centerUrl: cloudUrl };
}

export function saveCloudUrl(url: string): void {
  savedCenterUrl = url;
}

export function getSavedCloudUrl(): string {
  return savedCenterUrl;
}
